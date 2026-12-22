import {createHash} from 'node:crypto';
import {ConflictException, ForbiddenException, HttpException, Injectable, UnauthorizedException} from '@nestjs/common';
import {DataSource, In, LessThanOrEqual, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {UserEntity} from '../../identity/users/user.entity';
import {UserRoleSchema} from '../../identity/users/team-settings';
import {PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelSessionEntity} from './panel-auth.entities';
import {PanelPasswordBootstrapSchema, PanelSetPasswordSchema, PanelUsernameSchema} from './panel-auth.contracts';
import {PanelPasswordHasher} from './panel-password-hasher';
import type {PanelPrincipal} from './panel-auth.service';

const WINDOW_MS = 15 * 60_000;
const FRESH_MAGIC_MS = 5 * 60_000;
export const PANEL_PASSWORD_FAILURE = 'Invalid username or password.';

@Injectable()
export class PanelPasswordService {
    constructor(private readonly dataSource: DataSource, private readonly hasher: PanelPasswordHasher) {}

    async login(username: string, password: string, remoteAddress: string): Promise<{userId: string; revision: number}> {
        const normalized = username.trim().toLowerCase();
        await this.reserveAttempts(`username:${normalized}`, `address:${remoteAddress}`);
        const validUsername = PanelUsernameSchema.safeParse(normalized);
        const credential = validUsername.success ? await this.dataSource.getRepository(PanelPasswordCredentialEntity).findOneBy({username: validUsername.data}) : null;
        const validPassword = await this.hasher.verify(password, credential?.passwordHash ?? null);
        const user = credential === null ? null : await this.dataSource.getRepository(UserEntity).findOneBy({userId: credential.userId});
        if (!validPassword || credential === null || user === null || !user.active || !UserRoleSchema.safeParse(user.role).success) throw new UnauthorizedException({code: 'invalid_credentials', message: PANEL_PASSWORD_FAILURE});
        await this.dataSource.getRepository(PanelPasswordThrottleEntity).delete({keyHash: hashKey(`username:${normalized}`)});
        return {userId: user.userId, revision: credential.revision};
    }

    async settings(principal: PanelPrincipal) {
        const credential = await this.dataSource.getRepository(PanelPasswordCredentialEntity).findOneBy({userId: principal.userId});
        return {username: credential?.username ?? null, configured: credential !== null, canInitialize: credential === null && this.isFreshMagic(principal)};
    }

    async setOwn(principal: PanelPrincipal, input: z.infer<typeof PanelSetPasswordSchema>): Promise<void> {
        const parsed = PanelSetPasswordSchema.parse(input);
        const existing = await this.dataSource.getRepository(PanelPasswordCredentialEntity).findOneBy({userId: principal.userId});
        if (existing === null && !this.isFreshMagic(principal)) throw new ConflictException({code: 'fresh_magic_session_required', message: 'Open a fresh bot login link before setting your first password.'});
        if (existing !== null) {
            await this.reserveAttempts(`change:${principal.userId}`, `session:${principal.sessionId}`);
            if (!await this.hasher.verify(parsed.currentPassword ?? '', existing.passwordHash)) throw new UnauthorizedException({code: 'invalid_credentials', message: PANEL_PASSWORD_FAILURE});
            await this.dataSource.getRepository(PanelPasswordThrottleEntity).delete({keyHash: hashKey(`change:${principal.userId}`)});
        }
        const passwordHash = await this.hasher.hash(parsed.password);
        await this.dataSource.transaction((manager) => this.store(manager, principal.userId, parsed.username, passwordHash, existing?.revision ?? 0, principal.sessionId));
    }

    async bootstrap(input: z.infer<typeof PanelPasswordBootstrapSchema>): Promise<void> {
        const parsed = PanelPasswordBootstrapSchema.parse(input);
        const user = await this.dataSource.getRepository(UserEntity).findOneBy({userId: parsed.userId});
        if (user?.role !== 'admin' || !user.active) throw new ForbiddenException('The selected existing Sprout user must already be an active administrator.');
        const existing = await this.dataSource.getRepository(PanelPasswordCredentialEntity).findOneBy({userId: parsed.userId});
        const passwordHash = await this.hasher.hash(parsed.password);
        await this.dataSource.transaction(async (manager) => {
            const current = await manager.getRepository(UserEntity).findOneBy({userId: parsed.userId});
            if (current?.role !== 'admin' || !current.active) throw new ForbiddenException('The bootstrap target must remain an active administrator.');
            await this.store(manager, parsed.userId, parsed.username, passwordHash, existing?.revision ?? 0);
        });
    }

    private async store(manager: EntityManager, userId: string, username: string, passwordHash: string, expectedRevision: number, keepSessionId?: string): Promise<void> {
        const user = await manager.getRepository(UserEntity).findOneBy({userId});
        if (user === null || !user.active || !UserRoleSchema.safeParse(user.role).success) throw new ForbiddenException('Active team membership is required.');
        const repository = manager.getRepository(PanelPasswordCredentialEntity);
        const previous = await repository.findOneBy({userId});
        const collision = await repository.findOneBy({username});
        if (collision !== null && collision.userId !== userId) throw new ConflictException({code: 'username_unavailable', message: 'This username is unavailable.'});
        const revision = expectedRevision + 1;
        const values = {username, passwordHash, revision, changedAt: new Date()};
        if (expectedRevision === 0) {
            await repository.createQueryBuilder().insert().values({userId, ...values}).orIgnore().execute();
            const stored = await repository.findOneBy({userId});
            if (stored?.passwordHash !== passwordHash) throw new ConflictException({code: 'password_changed', message: 'Password settings changed. Reload and try again.'});
        } else if ((await repository.update({userId, revision: expectedRevision}, values)).affected !== 1) throw new ConflictException({code: 'password_changed', message: 'Password settings changed. Reload and try again.'});
        const sessions = manager.getRepository(PanelSessionEntity).createQueryBuilder().delete().where('userId = :userId', {userId});
        if (keepSessionId !== undefined) sessions.andWhere('id != :id', {id: keepSessionId});
        await sessions.execute();
        if (keepSessionId !== undefined) await manager.getRepository(PanelSessionEntity).update({id: keepSessionId, userId, authMethod: 'password'}, {passwordRevision: revision});
        const resetKeys = [...new Set([`username:${username}`, `username:${previous?.username ?? username}`, `change:${userId}`])].map(hashKey);
        await manager.getRepository(PanelPasswordThrottleEntity).delete({keyHash: In(resetKeys)});
    }

    private isFreshMagic(principal: PanelPrincipal): boolean {
        const age = Date.now() - principal.sessionCreatedAt.getTime();
        return principal.authMethod === 'magic_link' && age >= 0 && age <= FRESH_MAGIC_MS;
    }

    private async reserveAttempts(identity: string, address: string): Promise<void> {
        const now = new Date();
        const allowed = await this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(PanelPasswordThrottleEntity);
            await repository.delete({expiresAt: LessThanOrEqual(now)});
            const keys = [{keyHash: hashKey(identity), limit: 5}, {keyHash: hashKey(address), limit: 30}];
            const rows = await Promise.all(keys.map(({keyHash}) => repository.findOneBy({keyHash})));
            if (rows.some((row, index) => row !== null && row.attempts >= keys[index].limit)) return false;
            for (let index = 0; index < keys.length; index++) {
                const current = rows[index];
                if (current === null) await repository.insert({keyHash: keys[index].keyHash, attempts: 1, expiresAt: new Date(now.getTime() + WINDOW_MS)});
                else await repository.increment({keyHash: keys[index].keyHash}, 'attempts', 1);
            }
            return true;
        });
        if (!allowed) throw new HttpException({code: 'invalid_credentials', message: PANEL_PASSWORD_FAILURE}, 429);
    }
}

function hashKey(value: string): string { return createHash('sha256').update(`sprout-panel-password:${value}`).digest('hex'); }
