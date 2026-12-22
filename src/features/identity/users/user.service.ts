import {ForbiddenException, Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {z} from 'zod';
import {UserEntity, type UserRole} from './user.entity';
import {AppConfig} from '../../../platform/config/app.config';
import {UserIdentityService, type ChannelName} from './user-identity.service';
import {TeamService, UserTeamRequiredError} from './team.service';
import {IanaTimeZoneSchema} from '../../../shared/contracts/iana-time-zone';

export const UserProfileSchema = z.strictObject({
    name: z.string().trim().min(1).max(500).nullable().optional(),
    email: z.string().trim().min(1).max(320).nullable().optional(),
    timezone: IanaTimeZoneSchema.nullable().optional(),
});

export type UserProfile = z.infer<typeof UserProfileSchema>;

@Injectable()
export class UserService implements OnModuleInit {
    private readonly logger = new Logger(UserService.name);
    private adminSlackUserIds: Set<string> = new Set();

    constructor(
        @InjectRepository(UserEntity)
        private readonly repo: Repository<UserEntity>,
        private readonly configService: AppConfig,
        private readonly identities: UserIdentityService,
        @Optional() private readonly teams?: TeamService,
    ) {}

    onModuleInit(): void {
        const ids = this.configService.adminSlackUserIds.reveal();
        this.adminSlackUserIds = new Set(ids);
        if (this.adminSlackUserIds.size > 0) {
            this.logger.log(`Configured ${this.adminSlackUserIds.size} admin Slack user IDs`);
        }
    }

    async getOrCreateForChannel(
        channel: ChannelName,
        externalId: string,
        profile?: UserProfile,
        teamId?: string,
    ): Promise<UserEntity> {
        const parsedProfile = profile === undefined ? undefined : UserProfileSchema.parse(profile);
        const userId = await this.identities.ensureIdentity(channel, externalId);
        const existing = await this.repo.findOne({where: {userId: userId}});
        const expectedRole = this.resolveRoleForIdentity(channel, externalId, existing?.role);

        if (existing) {
            if (!existing.active) throw new ForbiddenException('Team membership has been revoked.');
            if (teamId !== undefined && existing.teamId !== teamId.trim()) {
                throw new UserTeamRequiredError(
                    `Canonical user ${userId} already belongs to team ${existing.teamId}.`,
                );
            }
            const profileChanged = applyProfile(existing, parsedProfile);
            if (profileChanged) await this.repo.update({userId, active: true}, {name: existing.name, email: existing.email, timezone: existing.timezone});
            return existing;
        }

        if (expectedRole !== 'admin') throw new UserTeamRequiredError('Ask a team owner or administrator to add your membership before signing in.');
        const team = await this.resolveRegistrationTeam(teamId);
        if (team === null) throw new UserTeamRequiredError();
        const created = this.repo.create({
            userId: userId,
            teamId: team.teamId,
            role: expectedRole,
            name: parsedProfile?.name ?? null,
            email: parsedProfile?.email ?? null,
            timezone: parsedProfile?.timezone ?? null,
        });
        const saved = await this.repo.save(created);
        this.logger.log(`Registered new user ${userId} (channel=${channel}, externalId=${externalId}) as ${expectedRole}`);
        return saved;
    }

    async findByIdentity(channel: ChannelName, externalId: string): Promise<UserEntity | null> {
        const userId = await this.identities.resolveUserId(channel, externalId);
        if (!userId) return null;
        return this.findByUserId(userId);
    }

    async getOrCreate(userId: string, profile?: UserProfile, teamId?: string): Promise<UserEntity> {
        return this.getOrCreateForChannel('slack', userId, profile, teamId);
    }

    async getOrCreateCanonical(userId: string, profile?: UserProfile, teamId?: string): Promise<UserEntity> {
        const parsedProfile = profile === undefined ? undefined : UserProfileSchema.parse(profile);
        const existing = await this.repo.findOneBy({userId});
        if (existing) {
            if (!existing.active) throw new ForbiddenException('Team membership has been revoked.');
            if (teamId !== undefined && existing.teamId !== teamId.trim()) {
                throw new UserTeamRequiredError(
                    `Canonical user ${userId} already belongs to team ${existing.teamId}.`,
                );
            }
            if (applyProfile(existing, parsedProfile)) await this.repo.update({userId, active: true}, {name: existing.name, email: existing.email, timezone: existing.timezone});
            return existing;
        }

        if (teamId === undefined) throw new UserTeamRequiredError('Team membership must be provisioned before executing actions.');
        const team = await this.resolveRegistrationTeam(teamId);
        if (team === null) throw new UserTeamRequiredError();
        const created = this.repo.create({
            userId: userId,
            teamId: team.teamId,
            role: 'user',
            name: parsedProfile?.name ?? null,
            email: parsedProfile?.email ?? null,
            timezone: parsedProfile?.timezone ?? null,
        });
        const saved = await this.repo.save(created);
        this.logger.log(`Registered new canonical user ${userId}`);
        return saved;
    }

    async findByUserId(userId: string): Promise<UserEntity | null> {
        const user = await this.repo.findOne({where: {userId: userId}});
        return user === null || !user.active ? null : user;
    }

    isAdmin(user: UserEntity | null): boolean {
        return user?.role === 'admin' && user.active;
    }

    private resolveRoleForIdentity(channel: ChannelName, externalId: string, currentRole: UserRole | undefined): UserRole {
        if (currentRole !== undefined) return currentRole;
        if (channel !== 'slack') return 'user';
        return this.adminSlackUserIds.has(externalId) ? 'admin' : 'user';
    }

    async setCustomPrompt(userId: string, prompt: string | null): Promise<void> {
        const user = await this.getOrCreate(userId);
        user.customPrompt = prompt && prompt.trim().length > 0 ? prompt.trim() : null;
        await this.repo.update({userId: user.userId, active: true}, {customPrompt: user.customPrompt});
        this.logger.log(`User ${userId} customPrompt ${user.customPrompt ? `set (${user.customPrompt.length} chars)` : 'cleared'}`);
    }

    async getCustomPrompt(userId: string): Promise<string | null> {
        const user = await this.findByIdentity('slack', userId) ?? await this.findByUserId(userId);
        return user?.customPrompt ?? null;
    }

    async markOnboardingCompleted(slackUserId: string): Promise<void> {
        const user = await this.getOrCreate(slackUserId);
        user.onboardingCompletedAt = new Date();
        await this.repo.update({userId: user.userId, active: true}, {onboardingCompletedAt: user.onboardingCompletedAt});
        this.logger.log(`User ${user.userId} completed Slack onboarding`);
    }

    async setTeam(userId: string, teamId: string): Promise<void> {
        if (this.teams === undefined) throw new UserTeamRequiredError();
        const team = await this.teams.require(teamId);
        const existing = await this.findByIdentity('slack', userId) ?? await this.findByUserId(userId);
        if (existing !== null && existing.teamId !== team.teamId) {
            throw new UserTeamRequiredError('Changing an existing user team requires an administrative reassignment.');
        }
        const user = existing ?? await this.getOrCreate(userId, undefined, team.teamId);
        user.teamId = team.teamId;
        await this.repo.update({userId: user.userId, active: true, teamId: user.teamId}, {teamId: user.teamId});
        this.logger.log(`User ${userId} team set to ${user.teamId}`);
    }

    async setLlmApiKeySharing(userId: string, enabled: boolean): Promise<void> {
        const user = await this.getOrCreate(userId);
        user.shareLlmApiKey = enabled;
        await this.repo.update({userId: user.userId, active: true}, {shareLlmApiKey: enabled});
        this.logger.log(`User ${userId} LLM API key sharing ${enabled ? 'enabled' : 'disabled'}`);
    }

    async setUseTeamLlmQuota(userId: string, enabled: boolean): Promise<void> {
        const user = await this.getOrCreate(userId);
        user.useTeamLlmQuota = enabled;
        await this.repo.update({userId: user.userId, active: true}, {useTeamLlmQuota: enabled});
        this.logger.log(`User ${userId} team LLM quota usage ${enabled ? 'enabled' : 'disabled'}`);
    }

    async listLlmApiKeySharers(teamId: string): Promise<UserEntity[]> {
        const normalized = teamId.trim();
        if (!normalized) return [];
        return this.repo
            .createQueryBuilder('user')
            .where('user.shareLlmApiKey = :share', {share: true})
            .andWhere('user.teamId = :teamId', {teamId: normalized})
            .andWhere('user.active = :active', {active: true})
            .orderBy('user.updatedAt', 'ASC')
            .addOrderBy('user.userId', 'ASC')
            .getMany();
    }

    private async resolveRegistrationTeam(teamId: string | undefined): Promise<Readonly<{teamId: string}> | null> {
        if (this.teams === undefined) return null;
        return teamId === undefined ? this.teams.onlyTeam() : this.teams.require(teamId);
    }
}

function applyProfile(user: UserEntity, profile: UserProfile | undefined): boolean {
    if (profile === undefined) return false;
    let changed = false;
    for (const field of ['name', 'email', 'timezone'] as const) {
        if (!Object.prototype.hasOwnProperty.call(profile, field)) continue;
        const value = profile[field] ?? null;
        if (user[field] === value) continue;
        user[field] = value;
        changed = true;
    }
    return changed;
}
