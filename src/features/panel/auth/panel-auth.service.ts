import {createHash, createHmac, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException} from '@nestjs/common';
import {DataSource, IsNull, LessThanOrEqual} from 'typeorm';
import type {Request} from 'express';
import {AppConfig} from '../../../platform/config/app.config';
import {UserService} from '../../identity/users/user.service';
import {UserEntity} from '../../identity/users/user.entity';
import {UserRoleSchema} from '../../identity/users/team-settings';
import type {ChatContext} from '../../channels/core/contracts/chat.types';
import {WorkflowChannelDeliveryDestinationSchema, type WorkflowChannelDeliveryDestination} from '../../channels/core/workflow-question-delivery';
import {PanelLoginTokenEntity, PanelPasswordCredentialEntity, PanelSessionEntity, PanelVerifiedBotContextEntity} from './panel-auth.entities';
import {PanelSessionResponseSchema} from './panel-auth.contracts';
import {PanelPasswordService, PANEL_PASSWORD_FAILURE} from './panel-password.service';

const LOGIN_TTL_MS = 5 * 60_000;
export const PANEL_SESSION_TTL_MS = 12 * 60 * 60_000;
export const PANEL_SESSION_COOKIE = 'sprout_panel_session';

export type PanelPrincipal = {
    userId: string;
    teamId: string;
    channel: 'slack' | 'telegram' | null;
    externalUserId: string | null;
    destination: WorkflowChannelDeliveryDestination | null;
    user: UserEntity;
    sessionId: string;
    expiresAt: Date;
    csrfToken: string;
    authMethod: 'magic_link' | 'password';
    sessionCreatedAt: Date;
};

export type PanelBotPrincipal = PanelPrincipal & {channel: 'slack' | 'telegram'; externalUserId: string; destination: WorkflowChannelDeliveryDestination};

export function requirePanelBotContext(principal: PanelPrincipal): asserts principal is PanelBotPrincipal {
    if (principal.destination === null || principal.channel === null || principal.externalUserId === null) throw new ConflictException({code: 'requires_bot_context', message: 'Open a bot login link from a private Slack or Telegram conversation to perform this action.'});
}

export type PanelRequest = Request & {panelPrincipal?: PanelPrincipal};

export function requirePanelPrincipal(request: PanelRequest): PanelPrincipal {
    if (request.panelPrincipal === undefined) throw new UnauthorizedException();
    return request.panelPrincipal;
}

@Injectable()
export class PanelAuthService {
    constructor(private readonly config: AppConfig, private readonly dataSource: DataSource, private readonly users: UserService, private readonly passwords: PanelPasswordService) {}

    publicUrl(): URL {
        if (!this.config.panelEnabled || !this.config.panelPublicUrl) throw new NotFoundException('Panel login is not configured.');
        let url: URL;
        try { url = new URL(this.config.panelPublicUrl); } catch { throw new NotFoundException('Panel URL is invalid.'); }
        if (url.username || url.password || url.search || url.hash
            || !['https:', 'http:'].includes(url.protocol)
            || (url.protocol === 'http:' && !this.config.panelAllowHttp
                && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
            throw new NotFoundException('Panel requires HTTPS, except on localhost.');
        }
        return url;
    }

    assertSameOrigin(request: Request): void {
        const origin = request.get('origin');
        if (origin !== this.publicUrl().origin) throw new ForbiddenException('A same-origin browser request is required.');
    }

    async issueLoginLink(chat: ChatContext): Promise<string> {
        const url = this.publicUrl();
        if (!chat.isDirectMessage) throw new ForbiddenException('Request a panel login link in a private conversation with the bot.');
        const user = await this.users.findByIdentity(chat.channel, chat.externalUserId);
        if (user === null || user.userId !== chat.userId || !isActivePanelUser(user)) throw new ForbiddenException('Panel access requires active team membership.');
        const destination = WorkflowChannelDeliveryDestinationSchema.parse({channel: chat.channel, context: {...chat, threadId: null}});
        const now = new Date();
        const token = randomBytes(32).toString('hex');
        await this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(PanelLoginTokenEntity);
            await repository.delete({expiresAt: LessThanOrEqual(now)});
            await repository.delete({userId: user.userId, consumedAt: IsNull()});
            await repository.insert({tokenHash: digest(token), userId: user.userId, destinationJson: JSON.stringify(destination), createdAt: now, expiresAt: new Date(now.getTime() + LOGIN_TTL_MS), consumedAt: null});
            await manager.getRepository(PanelVerifiedBotContextEntity).upsert({userId: user.userId, destinationJson: JSON.stringify(destination), verifiedAt: now}, ['userId']);
            await manager.getRepository(PanelSessionEntity).delete({expiresAt: LessThanOrEqual(now)});
        });
        url.pathname = '/panel/login';
        url.hash = `token=${token}`;
        return url.toString();
    }

    async exchange(token: string): Promise<{token: string; principal: PanelPrincipal}> {
        this.publicUrl();
        const now = new Date();
        const sessionToken = randomBytes(32).toString('hex');
        const session = await this.dataSource.transaction(async (manager) => {
            const tokens = manager.getRepository(PanelLoginTokenEntity);
            const login = await tokens.findOneBy({tokenHash: digest(token), consumedAt: IsNull()});
            if (login === null || login.expiresAt <= now) throw new UnauthorizedException('The login link has expired or was already used.');
            const user = await manager.getRepository(UserEntity).findOneBy({userId: login.userId});
            if (user === null || !isActivePanelUser(user)) throw new ForbiddenException('Active team membership is required.');
            const consumed = await tokens.update({tokenHash: login.tokenHash, consumedAt: IsNull()}, {consumedAt: now});
            if (consumed.affected !== 1) throw new UnauthorizedException('The login link was already used.');
            const entity = manager.getRepository(PanelSessionEntity).create({id: randomUUID(), tokenHash: digest(sessionToken), userId: login.userId, destinationJson: login.destinationJson, authMethod: 'magic_link', passwordRevision: null, createdAt: now, expiresAt: new Date(now.getTime() + PANEL_SESSION_TTL_MS)});
            return manager.getRepository(PanelSessionEntity).save(entity);
        });
        return {token: sessionToken, principal: await this.principal(session, sessionToken)};
    }

    async passwordLogin(username: string, password: string, remoteAddress: string): Promise<{token: string; principal: PanelPrincipal}> {
        this.publicUrl();
        const verified = await this.passwords.login(username, password, remoteAddress);
        const token = randomBytes(32).toString('hex');
        const now = new Date();
        const destination = await this.findVerifiedDestination(verified.userId);
        const session = await this.dataSource.transaction(async (manager) => {
            const credential = await manager.getRepository(PanelPasswordCredentialEntity).findOneBy({userId: verified.userId, revision: verified.revision});
            const user = await manager.getRepository(UserEntity).findOneBy({userId: verified.userId});
            if (credential === null || user === null || !isActivePanelUser(user)) throw new UnauthorizedException({code: 'invalid_credentials', message: PANEL_PASSWORD_FAILURE});
            const repository = manager.getRepository(PanelSessionEntity);
            await repository.delete({expiresAt: LessThanOrEqual(now)});
            return repository.save(repository.create({id: randomUUID(), tokenHash: digest(token), userId: verified.userId,
                destinationJson: JSON.stringify(destination), authMethod: 'password', passwordRevision: verified.revision,
                createdAt: now, expiresAt: new Date(now.getTime() + PANEL_SESSION_TTL_MS)}));
        });
        return {token, principal: await this.principal(session, token)};
    }

    async authenticate(request: Request): Promise<PanelPrincipal> {
        this.publicUrl();
        const rawCookie = request.get('cookie') ?? '';
        const matches = rawCookie.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${PANEL_SESSION_COOKIE}=`));
        if (matches.length !== 1) throw new UnauthorizedException();
        const token = matches[0].slice(PANEL_SESSION_COOKIE.length + 1);
        if (!/^[a-f0-9]{64}$/u.test(token)) throw new UnauthorizedException();
        const session = await this.dataSource.getRepository(PanelSessionEntity).findOneBy({tokenHash: digest(token)});
        if (session === null || session.expiresAt <= new Date()) throw new UnauthorizedException();
        const principal = await this.principal(session, token);
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
            this.assertSameOrigin(request);
            const supplied = request.get('x-panel-csrf') ?? '';
            if (!equalSecret(supplied, principal.csrfToken)) throw new ForbiddenException('The session confirmation token is invalid.');
        }
        return principal;
    }

    sessionView(principal: PanelPrincipal) {
        return PanelSessionResponseSchema.parse({user: {userId: principal.userId, teamId: principal.teamId, name: principal.user.name, role: principal.user.role}, channel: principal.channel, authMethod: principal.authMethod, csrfToken: principal.csrfToken, expiresAt: principal.expiresAt.toISOString()});
    }

    async listSessions(principal: PanelPrincipal) {
        const sessions = await this.dataSource.getRepository(PanelSessionEntity).find({where: {userId: principal.userId}, order: {createdAt: 'DESC'}, take: 100});
        const active = sessions.filter((session) => session.expiresAt > new Date());
        return {items: active.map((session) => ({id: session.id, createdAt: session.createdAt.toISOString(), expiresAt: session.expiresAt.toISOString(), current: session.id === principal.sessionId})), total: active.length};
    }

    async revoke(principal: PanelPrincipal, id: string): Promise<void> {
        await this.dataSource.getRepository(PanelSessionEntity).delete({id, userId: principal.userId});
    }

    private async principal(session: PanelSessionEntity, token: string): Promise<PanelPrincipal> {
        const user = await this.users.findByUserId(session.userId);
        if (user === null || !isActivePanelUser(user)) throw new ForbiddenException('Active team membership is required.');
        const authMethod = session.authMethod;
        if (authMethod === 'password') {
            const credential = await this.dataSource.getRepository(PanelPasswordCredentialEntity).findOneBy({userId: user.userId});
            if (credential === null || credential.revision !== session.passwordRevision) throw new UnauthorizedException();
        }
        let destination = await this.validateDestination(user.userId, session.destinationJson);
        if (destination === null && authMethod === 'magic_link') throw new UnauthorizedException();
        if (destination === null && authMethod === 'password') destination = await this.findVerifiedDestination(user.userId);
        return {userId: user.userId, teamId: user.teamId, channel: destination?.channel ?? null, externalUserId: destination?.context.externalUserId ?? null, destination, user, sessionId: session.id,
            authMethod, sessionCreatedAt: session.createdAt, expiresAt: session.expiresAt, csrfToken: createHmac('sha256', token).update('sprout-panel-csrf-v1').digest('hex')};
    }

    private async validateDestination(userId: string, raw: string): Promise<WorkflowChannelDeliveryDestination | null> {
        let candidate: unknown;
        try { candidate = JSON.parse(raw); } catch { return null; }
        const parsed = WorkflowChannelDeliveryDestinationSchema.safeParse(candidate);
        if (!parsed.success || !parsed.data.context.isDirectMessage || parsed.data.context.userId !== userId) return null;
        const identity = await this.users.findByIdentity(parsed.data.channel, parsed.data.context.externalUserId);
        return identity?.userId === userId ? parsed.data : null;
    }

    private async findVerifiedDestination(userId: string): Promise<WorkflowChannelDeliveryDestination | null> {
        const retained = await this.dataSource.getRepository(PanelVerifiedBotContextEntity).findOneBy({userId});
        if (retained !== null) return this.validateDestination(userId, retained.destinationJson);
        const previous = await this.dataSource.getRepository(PanelSessionEntity).findOne({where: {userId, authMethod: 'magic_link'}, order: {createdAt: 'DESC'}});
        const token = previous === null ? await this.dataSource.getRepository(PanelLoginTokenEntity).findOne({where: {userId}, order: {createdAt: 'DESC'}}) : null;
        const raw = previous?.destinationJson ?? token?.destinationJson;
        if (raw === undefined) return null;
        const destination = await this.validateDestination(userId, raw);
        if (destination !== null) await this.dataSource.getRepository(PanelVerifiedBotContextEntity).upsert({userId, destinationJson: JSON.stringify(destination), verifiedAt: previous?.createdAt ?? token?.createdAt ?? new Date()}, ['userId']);
        return destination;
    }
}

function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function equalSecret(left: string, right: string): boolean {
    const a = Buffer.from(left); const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
}

function isActivePanelUser(user: UserEntity): boolean { return user.active && UserRoleSchema.safeParse(user.role).success; }
