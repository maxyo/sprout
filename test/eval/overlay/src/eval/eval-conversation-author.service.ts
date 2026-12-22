import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {z} from 'zod';
import {UserIdentityEntity} from '../features/identity/users/entities/user-identity.entity';
import {TeamService} from '../features/identity/users/team.service';
import {UserEntity, type UserRole} from '../features/identity/users/user.entity';
import {UserService} from '../features/identity/users/user.service';
import {IanaTimeZoneSchema} from '../shared/contracts/iana-time-zone';

export const EvalConversationIdentityProviderSchema = z.enum([
    'slack',
    'telegram',
    'jira',
    'webhook',
    'internal',
]);
export type EvalConversationIdentityProvider = z.infer<
    typeof EvalConversationIdentityProviderSchema
>;

const EvalConversationAuthorIdentitySchema = z.object({
    provider: EvalConversationIdentityProviderSchema,
    externalId: z.string().trim().min(1).max(512),
}).strict();

export const EvalConversationAuthorSchema = z.object({
    userId: z.string().trim().min(1).max(256)
        .regex(/^eval:/u, 'eval authors must be prefixed with "eval:"'),
    teamId: z.string().trim().min(1).max(256)
        .regex(/^eval(?::|$)/u, 'eval author teams must be "eval" or prefixed with "eval:"'),
    displayName: z.string().trim().min(1).max(256).nullable().default(null),
    timezone: IanaTimeZoneSchema.nullable().default(null),
    admin: z.boolean().default(false),
    identities: z.array(EvalConversationAuthorIdentitySchema).max(16).default([]),
}).strict().superRefine((author, context) => {
    const providers = new Set<string>();
    for (const [index, identity] of author.identities.entries()) {
        if (providers.has(identity.provider)) {
            context.addIssue({
                code: 'custom',
                path: ['identities', index, 'provider'],
                message: `duplicate ${identity.provider} identity`,
            });
        }
        providers.add(identity.provider);
    }
});

export type EvalConversationAuthor = z.infer<typeof EvalConversationAuthorSchema>;

export const EvalConversationAuthorsProvisionRequestSchema = z.object({
    authors: z.array(EvalConversationAuthorSchema).min(1).max(64),
}).strict().superRefine((request, context) => {
    const userIds = new Set<string>();
    const identities = new Set<string>();
    for (const [authorIndex, author] of request.authors.entries()) {
        if (userIds.has(author.userId)) {
            context.addIssue({
                code: 'custom',
                path: ['authors', authorIndex, 'userId'],
                message: `duplicate author ${author.userId}`,
            });
        }
        userIds.add(author.userId);
        for (const [identityIndex, identity] of author.identities.entries()) {
            const key = `${identity.provider}\u0000${identity.externalId}`;
            if (identities.has(key)) {
                context.addIssue({
                    code: 'custom',
                    path: ['authors', authorIndex, 'identities', identityIndex],
                    message: `identity ${identity.provider}:${identity.externalId} is not unique`,
                });
            }
            identities.add(key);
        }
    }
});

export type EvalConversationAuthorsProvisionRequest = z.infer<
    typeof EvalConversationAuthorsProvisionRequestSchema
>;

export type EvalConversationAuthorsProvisionResponse = Readonly<{
    authors: readonly EvalConversationAuthor[];
}>;

@Injectable()
export class EvalConversationAuthorRegistry {
    private readonly authors = new Map<string, EvalConversationAuthor>();

    register(input: EvalConversationAuthor): EvalConversationAuthor {
        const author = EvalConversationAuthorSchema.parse(input);
        const existing = this.authors.get(author.userId);
        if (existing !== undefined && !sameAuthor(existing, author)) {
            throw new Error(`Eval conversation author ${author.userId} has conflicting metadata.`);
        }
        this.authors.set(author.userId, author);
        return author;
    }

    find(userId: string): EvalConversationAuthor | null {
        return this.authors.get(userId) ?? null;
    }

    requireExternalId(
        userId: string,
        provider: EvalConversationIdentityProvider,
    ): string {
        const author = this.find(userId);
        if (author === null) {
            throw new Error(`Eval channel author ${userId} was not provisioned.`);
        }
        const identity = author.identities.find((item) => item.provider === provider);
        if (identity === undefined) {
            throw new Error(`Eval channel author ${userId} has no ${provider} identity.`);
        }
        return identity.externalId;
    }
}

@Injectable()
export class EvalConversationAuthorProvisioningService {
    constructor(
        private readonly registry: EvalConversationAuthorRegistry,
        private readonly teams: TeamService,
        private readonly users: UserService,
        @InjectRepository(UserEntity)
        private readonly userRepository: Repository<UserEntity>,
        @InjectRepository(UserIdentityEntity)
        private readonly identityRepository: Repository<UserIdentityEntity>,
    ) {}

    async provision(
        request: EvalConversationAuthorsProvisionRequest,
    ): Promise<EvalConversationAuthorsProvisionResponse> {
        const parsed = EvalConversationAuthorsProvisionRequestSchema.parse(request);
        for (const author of parsed.authors) {
            for (const identity of author.identities) {
                await this.assertIdentityAvailable(author.userId, identity);
            }
        }
        const authors: EvalConversationAuthor[] = [];
        for (const author of parsed.authors) {
            await this.teams.ensureSystemTeam(author.teamId);
            const registered = this.registry.register(author);
            await this.applyRegisteredProfile(author.userId);
            for (const identity of author.identities) {
                await this.provisionIdentity(author.userId, identity);
            }
            authors.push(registered);
        }
        return {authors};
    }

    async applyRegisteredProfile(userId: string): Promise<void> {
        const author = this.registry.find(userId);
        if (author === null) return;
        const user = await this.users.getOrCreateCanonical(
            author.userId,
            {name: author.displayName, timezone: author.timezone},
            author.teamId,
        );
        user.name = author.displayName;
        user.timezone = author.timezone;
        user.role = roleFor(author.admin);
        await this.userRepository.save(user);
    }

    async ensureAgentTelegramIdentity(userId: string): Promise<void> {
        await this.provisionIdentity(userId, EvalConversationAuthorIdentitySchema.parse({
            provider: 'telegram',
            externalId: userId,
        }));
    }

    private async provisionIdentity(
        userId: string,
        identity: z.infer<typeof EvalConversationAuthorIdentitySchema>,
    ): Promise<void> {
        await this.assertIdentityAvailable(userId, identity);
        const existing = await this.identityRepository.findOne({
            where: {channel: identity.provider, externalId: identity.externalId},
        });
        if (existing !== null) return;
        await this.identityRepository.save(this.identityRepository.create({
            channel: identity.provider,
            externalId: identity.externalId,
            userId,
        }));
    }

    private async assertIdentityAvailable(
        userId: string,
        identity: z.infer<typeof EvalConversationAuthorIdentitySchema>,
    ): Promise<void> {
        const existing = await this.identityRepository.findOne({
            where: {channel: identity.provider, externalId: identity.externalId},
        });
        if (existing !== null && existing.userId !== userId) {
            throw new Error(
                `Eval identity ${identity.provider}:${identity.externalId} belongs to another user.`,
            );
        }
    }
}

function roleFor(admin: boolean): UserRole {
    return admin ? 'admin' : 'user';
}

function sameAuthor(left: EvalConversationAuthor, right: EvalConversationAuthor): boolean {
    if (
        left.userId !== right.userId
        || left.teamId !== right.teamId
        || left.displayName !== right.displayName
        || left.timezone !== right.timezone
        || left.admin !== right.admin
        || left.identities.length !== right.identities.length
    ) return false;
    const rightIdentities = new Map(
        right.identities.map((identity) => [identity.provider, identity.externalId]),
    );
    return left.identities.every((identity) => (
        rightIdentities.get(identity.provider) === identity.externalId
    ));
}
