import {integrationInvocationContext} from '../../integrations/audit/integration-invocation-context';
import {IntegrationInvocationService} from '../../integrations/audit/integration-invocation.service';
import {TeamAccessService} from '../users/team-access.service';
import {IntegrationOAuthTargetSchema, type IntegrationOAuthTarget} from './integration-oauth-target';
import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {
    IntegrationConnectionPackageBindingSchema,
    IntegrationConnectionRefSchema,
    IntegrationConnectionReferenceSchema,
    IntegrationProviderIdSchema,
    type IntegrationAuthType,
    type IntegrationConnectionPackageBinding,
    type IntegrationConnectionRef,
    type IntegrationConnectionReference,
    type IntegrationPatHints,
    type IntegrationProviderId as IntegrationProvider,
} from '@sprout/sdk';
import {z} from 'zod';
import {
    IntegrationConnectionService,
    IntegrationConnectionServiceError,
    type IntegrationConnectionAccessContext,
} from '../users/integration-connection.service';
import type {
    IntegrationConnectorConfig,
    IntegrationSavedCredential,
    IntegrationSavedTokenCredential,
    IntegrationSetupCredentialInput,
} from '../../integrations/core';
import {
    IntegrationConnectionConfigSchema,
    normalizeConnectionAlias,
} from '../users/integration-connection.repository';
import type {IntegrationCredentialMaterial} from '../users/integration-connection.repository';
import type {IntegrationStartAuthResult} from './integration-oauth.types';
import {IntegrationOAuthService} from './integration-oauth.service';
import {IntegrationOAuthStateRepository} from './integration-oauth-state.repository';
import {describeError} from '../../../shared/utils/error-format';
import {RefreshSingleFlight} from './refresh-single-flight';
import {isInvalidGrantError} from './oauth-token-error';
import {IntegrationRegistryService} from '../../integrations/core';
import {userContext} from './user-context';
import {TeamCredentialService} from './team-credential.service';
import type {CredentialAuditRef, WorkflowCredentialSelection} from './team-credential.types';

const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

type StoredIntegrationCredentialMetadata = {
    connectionId: string;
    connectionAlias: string | null;
    integrationConfig: IntegrationConnectorConfig;
    reference: IntegrationConnectionReference;
    packageBinding: IntegrationConnectionPackageBinding;
    updatedAt: Date;
};

export type ListedIntegrationConnection = Readonly<{
    provider: IntegrationProvider;
    connectionRef: IntegrationConnectionRef;
    connectionAlias: string;
    authType: IntegrationAuthType;
    accountId: string | null;
    expiresAt: Date | null;
}>;

type StoredIntegrationCredential = StoredIntegrationCredentialMetadata
    & IntegrationSavedCredential;
type StoredTokenIntegrationCredential = StoredIntegrationCredentialMetadata
    & IntegrationSavedTokenCredential;
type IntegrationCredentialInput = IntegrationSavedCredential;

const StoredTokenCredentialMaterialSchema = z.object({
    authType: z.enum(['oauth', 'pat_bearer', 'pat_basic']),
    accessToken: z.string().min(1),
    refreshToken: z.string().nullable(),
    expiresAt: z.iso.datetime().nullable(),
    accountId: z.string().nullable(),
    scopes: z.string().nullable(),
}).strict();

const StoredUsernamePasswordCredentialMaterialSchema = z.object({
    authType: z.literal('username_password'),
    username: z.string().min(1),
    password: z.string().min(1),
}).strict();

const StoredCredentialMaterialSchema = z.discriminatedUnion('authType', [
    StoredTokenCredentialMaterialSchema,
    StoredUsernamePasswordCredentialMaterialSchema,
]);

type ResolvedIntegrationCredentialBase = {
    scopes: string | null;
    isUserOwned: boolean;
    accountId: string | null;
    audit: CredentialAuditRef;
    // The connection that produced this credential also owns the integration
    // config, so both travel together to whoever calls the integration.
    integrationConfig: IntegrationConnectorConfig;
};

export type ResolvedIntegrationCredential = ResolvedIntegrationCredentialBase & (
    | Readonly<{
        authType: Exclude<IntegrationAuthType, 'username_password'>;
        accessToken: string;
        username?: never;
        password?: never;
    }>
    | Readonly<{
        authType: 'username_password';
        accessToken?: never;
        username: string;
        password: string;
    }>
);

export const ImmutableIntegrationCredentialBindingSchema = z.object({
    provider: IntegrationProviderIdSchema,
    connectionId: z.string().trim().min(1).max(128),
    connectionReference: IntegrationConnectionReferenceSchema,
    packageBinding: IntegrationConnectionPackageBindingSchema,
    credentialRevision: z.iso.datetime({offset: true}),
    credentialDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    credentialOwnerUserId: z.string().trim().min(1).max(256),
    audit: z.object({
        source: z.enum(['user', 'team']),
        provider: IntegrationProviderIdSchema,
        alias: z.string().optional(),
        scope: z.string().optional(),
        ownerUserId: z.string().optional(),
        teamId: z.string().optional(),
        fallback: z.enum(['none', 'user']).optional(),
    }).strict(),
}).strict().superRefine((binding, ctx) => {
    if (binding.provider !== binding.connectionReference.provider) {
        ctx.addIssue({
            code: 'custom',
            path: ['connectionReference', 'provider'],
            message: 'Connection reference provider does not match binding provider.',
        });
    }
    if (binding.provider !== binding.audit.provider) {
        ctx.addIssue({
            code: 'custom',
            path: ['audit', 'provider'],
            message: 'Credential audit provider does not match binding provider.',
        });
    }
});

export type ImmutableIntegrationCredentialBinding =
    z.infer<typeof ImmutableIntegrationCredentialBindingSchema>;

export type ResolvedIntegrationCredentialBinding =
    ResolvedIntegrationCredential & ImmutableIntegrationCredentialBinding;

const ResolveBoundIntegrationCredentialSchema = z.object({
    callerUserId: z.string().trim().min(1).max(256),
    workflowName: z.string().trim().min(1).max(256),
    binding: z.record(z.string(), z.unknown()),
}).strict();

@Injectable()
export class IntegrationCredentialService {
    private readonly logger = new Logger(IntegrationCredentialService.name);
    constructor(
        private readonly oauth: IntegrationOAuthService,
        private readonly connections: IntegrationConnectionService,
        private readonly stateStore: IntegrationOAuthStateRepository,
        private readonly registry: IntegrationRegistryService,
        private readonly singleFlight: RefreshSingleFlight,
        private readonly teamCredentials: TeamCredentialService,
        @Optional() private readonly teamAccess?: TeamAccessService,
        @Optional() private readonly invocationHistory?: IntegrationInvocationService,
    ) {}

    isProviderAvailable(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): boolean {
        return this.oauth.isProviderConfigured(provider, integrationConfig);
    }

    isProviderConnectable(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): boolean {
        return this.isProviderAvailable(provider, integrationConfig)
            || this.isPatAvailable(provider, integrationConfig)
            || this.isUsernamePasswordAvailable(provider, integrationConfig);
    }

    listKnownProviders(): IntegrationProvider[] {
        return this.registry.listProviderIds();
    }

    getProviderLabel(provider: IntegrationProvider): string {
        return this.registry.labelFor(provider);
    }

    async startAuth(
        userId: string,
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): Promise<IntegrationStartAuthResult> {
        if (!userId) throw new Error('userId is required to start integration auth.');
        const state = this.oauth.newState();
        const result = this.oauth.buildAuthUrl(provider, state, integrationConfig);
        await this.stateStore.create(state, userId, provider, integrationConfig);
        return result;
    }

    async completeAuth(state: string, code: string): Promise<{userId: string; provider: IntegrationProvider}> {
        const pending = await this.stateStore.consume(state);
        if (!pending) {
            throw new Error('Unknown or expired OAuth state. Please start /connect again.');
        }
        if (pending.target) await this.requireTeamAccess().requireTeam(pending.userId, pending.target.teamId, 'manage');
        const tokens = await this.oauth.exchangeCode(
            pending.provider,
            code,
            pending.integrationConfig,
        );
        const credential: IntegrationCredentialInput = {
            authType: 'oauth',
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            scopes: tokens.scope,
            accountId: tokens.accountId,
        };
        if (pending.target) await this.storeTeamCredential(pending.userId, pending.provider, credential, pending.integrationConfig, pending.target, `oauth:${state}`);
        else await this.storeCredential(pending.userId, pending.provider, credential, pending.integrationConfig);
        this.logger.log(`Saved ${pending.provider} OAuth credentials for user ${pending.userId}`);
        return {userId: pending.userId, provider: pending.provider};
    }

    /**
     * One entry point for connecting an integration: the caller has already
     * collected the whole setup, so an entered credential connects immediately
     * and its absence means the user finishes through OAuth with that same config.
     */
    async connect(
        userId: string,
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
        credential: IntegrationSetupCredentialInput,
        connectionAlias: string,
    ): Promise<{kind: 'connected'; accountId: string | null} | {kind: 'oauth'; authUrl: string}> {
        if (credential?.kind === 'pat') {
            const {accountId} = await this.savePat(
                userId,
                provider,
                credential.token,
                integrationConfig,
                connectionAlias,
            );
            return {kind: 'connected', accountId};
        }
        if (credential?.kind === 'username_password') {
            const {accountId} = await this.saveUsernamePassword(
                userId,
                provider,
                credential,
                integrationConfig,
                connectionAlias,
            );
            return {kind: 'connected', accountId};
        }
        if (!this.isProviderAvailable(provider, integrationConfig)) {
            throw new Error(
                `Integration "${provider}" requires credentials and has no OAuth configuration.`,
            );
        }
        const {authUrl} = await this.startAuth(userId, provider, integrationConfig);
        return {kind: 'oauth', authUrl};
    }

    private requireTeamAccess(): TeamAccessService {
        if (!this.teamAccess) throw new Error('Team authorization is unavailable.');
        return this.teamAccess;
    }

    async connectTeam(
        actorUserId: string,
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
        credential: IntegrationSetupCredentialInput,
        targetInput: IntegrationOAuthTarget,
        idempotencyKey: string,
    ): Promise<{kind: 'connected'; accountId: string | null} | {kind: 'oauth'; authUrl: string}> {
        const target = IntegrationOAuthTargetSchema.parse(targetInput);
        await this.requireTeamAccess().requireTeam(actorUserId, target.teamId, 'manage');
        const connector = this.registry.getConnector(provider);
        let stored: IntegrationSavedCredential;
        if (credential?.kind === 'pat' && connector?.validatePat) {
            stored = await connector.validatePat(credential.token, integrationConfig);
        } else if (credential?.kind === 'username_password' && connector?.validateUsernamePassword) {
            stored = await connector.validateUsernamePassword(credential, integrationConfig);
        } else if (credential === null && this.isProviderAvailable(provider, integrationConfig)) {
            const state = this.oauth.newState();
            const result = this.oauth.buildAuthUrl(provider, state, integrationConfig);
            await this.stateStore.create(state, actorUserId, provider, integrationConfig, target);
            return {kind: 'oauth', authUrl: result.authUrl};
        } else {
            throw new Error('The selected authentication method is not available.');
        }
        await this.storeTeamCredential(actorUserId, provider, stored, integrationConfig, target, idempotencyKey);
        return {kind: 'connected', accountId: stored.authType === 'username_password' ? null : stored.accountId};
    }

    private async storeTeamCredential(
        actorUserId: string,
        provider: IntegrationProvider,
        credential: IntegrationCredentialInput,
        config: IntegrationConnectorConfig,
        target: IntegrationOAuthTarget,
        idempotencyKey: string,
    ): Promise<void> {
        const actor = await this.requireTeamAccess().requireTeam(actorUserId, target.teamId, 'manage');
        const access = {callerUserId: actor.userId, callerTeamId: actor.teamId, callerRole: actor.role, isGlobalAdmin: actor.role === 'admin'};
        const scope = {kind: 'team' as const, id: target.teamId};
        if (target.connectionRef && target.expectedUpdatedAt) {
            await this.connections.update({provider, scope, connectionRef: target.connectionRef}, new Date(target.expectedUpdatedAt), {
                connectionAlias: target.connectionAlias, credential: toCredentialMaterial(credential),
                config: IntegrationConnectionConfigSchema.parse(config), capabilities: target.capabilities, grants: target.grants,
            }, access);
        } else {
            await this.connections.create({provider, scope, packageBinding: this.packageBindingForProvider(provider),
                connectionAlias: target.connectionAlias, credential: toCredentialMaterial(credential),
                config: IntegrationConnectionConfigSchema.parse(config), capabilities: target.capabilities, grants: target.grants, idempotencyKey,
            }, access);
        }
    }

    getPatHints(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): IntegrationPatHints {
        const hints = this.registry.getConnector(provider)?.getPatHints?.(integrationConfig);
        if (hints) return hints;
        throw new Error(`PAT is not supported for integration provider "${provider}".`);
    }

    async savePat(
        userId: string,
        provider: IntegrationProvider,
        input: string,
        integrationConfig: IntegrationConnectorConfig,
        connectionAlias = 'primary',
    ): Promise<{accountId: string | null}> {
        if (!userId) throw new Error('userId is required to save PAT.');
        const connector = this.registry.getConnector(provider);
        if (!connector?.validatePat) {
            throw new Error(`PAT is not supported for integration provider "${provider}".`);
        }
        const record = await connector.validatePat(input, integrationConfig);
        await this.storeCredential(
            userId,
            provider,
            record,
            integrationConfig,
            connectionAlias,
        );
        this.logger.log(`Saved ${provider} ${record.authType} credentials for user ${userId}`);
        return {accountId: record.accountId};
    }

    async saveUsernamePassword(
        userId: string,
        provider: IntegrationProvider,
        input: Readonly<{username: string; password: string}>,
        integrationConfig: IntegrationConnectorConfig,
        connectionAlias = 'primary',
    ): Promise<{accountId: string}> {
        if (!userId) throw new Error('userId is required to save username/password credentials.');
        const connector = this.registry.getConnector(provider);
        if (!connector?.validateUsernamePassword) {
            throw new Error(
                `Username/password authentication is not supported for integration provider "${provider}".`,
            );
        }
        const record = await connector.validateUsernamePassword(input, integrationConfig);
        await this.storeCredential(
            userId,
            provider,
            record,
            integrationConfig,
            connectionAlias,
        );
        this.logger.log(`Saved ${provider} username/password credentials for user ${userId}`);
        return {accountId: record.username};
    }

    async disconnect(userId: string, provider: IntegrationProvider): Promise<void> {
        const access = accessForUser(userId);
        const rows = await this.connections.listForProvider({kind: 'user', id: userId}, provider, access);
        if (rows.length > 1) {
            throw new Error(`Multiple ${provider} connections are active for this user; select one explicitly.`);
        }
        const existing = rows.at(0);
        if (!existing) return;
        await this.connections.remove(existing.reference, access);
    }

    async listConnections(userId: string): Promise<ListedIntegrationConnection[]> {
        const access = await this.teamCredentials.connectionAccess(userId, userContext.get()?.workflowName ?? null);
        const rows = await this.connections.listOwnedActiveForUser(userId, access);
        if (access.callerTeamId) {
            for (const provider of this.registry.listProviderIds()) {
                rows.push(...await this.connections.listOwnedForProvider({kind: 'team', id: access.callerTeamId}, provider, access));
            }
        }
        const listed = await Promise.all(rows.map(async (row) => {
            const stored = await this.findCredentialByReference(userId, row.reference, access.workflowName);
            return stored ? {
                provider: row.reference.provider,
                connectionRef: row.reference.connectionRef,
                connectionAlias: row.connectionAlias,
                authType: stored.authType,
                accountId: credentialAccountId(stored),
                expiresAt: credentialExpiresAt(stored),
            } : null;
        }));
        return listed.filter((row): row is NonNullable<typeof row> => row !== null);
    }

    async resolveUserCredentialBindingByRef(
        userId: string,
        provider: IntegrationProvider,
        connectionRef: string,
    ): Promise<ResolvedIntegrationCredentialBinding | null> {
        if (!userId) return null;
        const parsedProvider = IntegrationProviderIdSchema.safeParse(provider);
        const parsedRef = IntegrationConnectionRefSchema.safeParse(connectionRef);
        if (!parsedProvider.success || !parsedRef.success) return null;
        const stored = await this.findCredentialByReference(userId, {
            provider: parsedProvider.data,
            scope: {kind: 'user', id: userId},
            connectionRef: parsedRef.data,
        });
        if (stored === null) return null;
        if (!await this.ensureFresh(userId, parsedProvider.data, stored)) return null;
        const current = await this.findCredentialByReference(userId, stored.reference);
        if (current === null) return null;
        const audit: CredentialAuditRef = {
            source: 'user',
            provider: parsedProvider.data,
            fallback: 'none',
        };
        return {
            ...resolvedCredentialFields(current),
            isUserOwned: true,
            integrationConfig: current.integrationConfig,
            audit,
            ...integrationCredentialBinding(current, userId),
        };
    }

    async resolveCredentialBindingByRef(
        userId: string,
        provider: IntegrationProvider,
        connectionRef: string,
        workflowName: string | null = null,
    ): Promise<ResolvedIntegrationCredentialBinding | null> {
        const personal = await this.resolveUserCredentialBindingByRef(userId, provider, connectionRef);
        if (personal !== null) return personal;
        const access = await this.teamCredentials.connectionAccess(userId, workflowName);
        if (!access.callerTeamId) return null;
        const reference = IntegrationConnectionReferenceSchema.safeParse({
            provider, connectionRef, scope: {kind: 'team', id: access.callerTeamId},
        });
        if (!reference.success) return null;
        const stored = await this.findCredentialByReference(userId, reference.data, workflowName);
        if (stored === null || !await this.ensureFresh(userId, provider, stored, workflowName)) return null;
        const current = await this.findCredentialByReference(userId, reference.data, workflowName);
        if (current === null) return null;
        return {
            ...resolvedCredentialFields(current),
            isUserOwned: false,
            integrationConfig: current.integrationConfig,
            audit: {source: 'team', provider, teamId: access.callerTeamId, fallback: 'none'},
            ...integrationCredentialBinding(current, userId),
        };
    }

    private async resolveDefaultTeamConnection(userId: string, provider: IntegrationProvider, workflowName: string | null) {
        const access = await this.teamCredentials.connectionAccess(userId, workflowName);
        if (!access.callerTeamId) return null;
        const candidates = await this.connections.listOwnedForProvider(
            {kind: 'team', id: access.callerTeamId}, provider, access,
        );
        if (candidates.length > 1) throw new Error('Multiple team connections are available; select one explicitly.');
        if (candidates.length === 0) return null;
        const candidate = candidates[0];
        return this.resolveCredentialBindingByRef(
            userId, provider, candidate.reference.connectionRef, workflowName,
        );
    }

    async resolveCredential(
        userId: string | null,
        provider: IntegrationProvider,
        selection?: WorkflowCredentialSelection,
        workflowName?: string | null,
    ): Promise<ResolvedIntegrationCredential | null> {
        return this.resolveCredentialBinding(userId, provider, selection, workflowName);
    }

    async resolveCredentialBinding(
        userId: string | null,
        provider: IntegrationProvider,
        selection?: WorkflowCredentialSelection,
        workflowName?: string | null,
    ): Promise<ResolvedIntegrationCredentialBinding | null> {
        const context = userContext.get();
        if (context?.boundIntegrationCredentials !== undefined) {
            const effectiveWorkflowName = workflowName ?? context.workflowName ?? null;
            if (userId === null
                || userId !== context.userId
                || effectiveWorkflowName !== (context.workflowName ?? null)) {
                return null;
            }
            return context.boundIntegrationCredentials.get(provider) ?? null;
        }
        if (!userId) return null;
        const effectiveSelection = selection ?? context?.credentials;
        const team = await this.teamCredentials.resolveTeamCredential({
            userId,
            provider,
            selection: effectiveSelection,
            workflowName: workflowName ?? context?.workflowName ?? null,
        });
        if (team && !team.ok && !team.fallbackToUser) {
            this.logger.warn(
                `Denied team credential use provider=${provider} `
                + `selectorAlias=${team.audit.alias ?? 'none'} scope=${team.audit.scope ?? 'none'} `
                + `team=${team.audit.teamId ?? 'none'} user=${userId}: ${team.error}`,
            );
            throw new Error(team.error);
        }
        let credentialUserId = team?.ok ? team.ownerUserId : userId;
        let stored = await this.findCredential(credentialUserId, provider);
        if (!stored && team?.ok && team.audit.fallback === 'user') {
            credentialUserId = userId;
            stored = await this.findCredential(userId, provider);
        }
        if (!stored) return team === null
            ? this.resolveDefaultTeamConnection(userId, provider, workflowName ?? context?.workflowName ?? null)
            : null;
        const fresh = await this.ensureFresh(credentialUserId, provider, stored);
        if (!fresh && team?.ok && credentialUserId === team.ownerUserId && team.audit.fallback === 'user') {
            const ownerStillStored = await this.findCredential(team.ownerUserId, provider);
            if (!ownerStillStored) {
                credentialUserId = userId;
                stored = await this.findCredential(userId, provider);
                if (!stored) return null;
                const userFresh = await this.ensureFresh(userId, provider, stored);
                if (!userFresh) return null;
                const current = await this.findCredentialByReference(userId, stored.reference);
                if (!current) return null;
                const audit: CredentialAuditRef = {
                    source: 'user',
                    provider,
                    ...(team.audit.alias ? {alias: team.audit.alias} : {}),
                    ...(team.audit.scope ? {scope: team.audit.scope} : {}),
                    fallback: team.audit.fallback,
                };
                this.logger.log(
                    `Resolved ${provider} credentials source=${audit.source} `
                    + `connectionAlias=${current.connectionAlias ?? 'none'} selectorAlias=${audit.alias ?? 'none'} `
                    + `scope=${audit.scope ?? 'none'} owner=${credentialUserId}`,
                );
                return {
                    ...resolvedCredentialFields(current),
                    isUserOwned: true,
                    integrationConfig: current.integrationConfig,
                    audit,
                    ...integrationCredentialBinding(current, credentialUserId),
                };
            }
        }
        if (!fresh) return null;
        const current = await this.findCredentialByReference(
            credentialUserId,
            stored.reference,
        );
        if (!current) return null;
        const audit = team?.ok && credentialUserId === team.ownerUserId
            ? team.audit
            : {
                source: 'user' as const,
                provider,
                ...(team?.audit.alias ? {alias: team.audit.alias} : {}),
                ...(team?.audit.scope ? {scope: team.audit.scope} : {}),
                fallback: team?.audit.fallback ?? 'none',
            };
        this.logger.log(
            `Resolved ${provider} credentials source=${audit.source} `
            + `connectionAlias=${current.connectionAlias ?? 'none'} selectorAlias=${audit.alias ?? 'none'} `
            + `scope=${audit.scope ?? 'none'} owner=${audit.ownerUserId ?? credentialUserId}`,
        );
        return {
            ...resolvedCredentialFields(current),
            isUserOwned: audit.source === 'user',
            integrationConfig: current.integrationConfig,
            audit,
            ...integrationCredentialBinding(current, credentialUserId),
        };
    }

    async resolveBoundCredential(
        input: z.input<typeof ResolveBoundIntegrationCredentialSchema>,
    ): Promise<ResolvedIntegrationCredentialBinding | null> {
        const parsed = ResolveBoundIntegrationCredentialSchema.parse(input);
        const binding = parseImmutableIntegrationCredentialBinding(parsed.binding);
        if (!await this.isBindingStillAuthorized(
            parsed.callerUserId,
            parsed.workflowName,
            binding,
        )) {
            return null;
        }
        const stored = await this.findCredentialByReference(
            binding.credentialOwnerUserId,
            binding.connectionReference,
            parsed.workflowName,
        );
        if (stored === null
            || stored.connectionId !== binding.connectionId
            || stored.updatedAt.toISOString() !== binding.credentialRevision
            || digestStoredIntegrationCredential(stored) !== binding.credentialDigest
            || this.isExpiringSoon(credentialExpiresAt(stored))) {
            return null;
        }
        return {
            ...resolvedCredentialFields(stored),
            isUserOwned: binding.audit.source === 'user',
            integrationConfig: stored.integrationConfig,
            ...binding,
        };
    }

    private async isBindingStillAuthorized(
        callerUserId: string,
        workflowName: string,
        binding: ImmutableIntegrationCredentialBinding,
    ): Promise<boolean> {
        if (binding.connectionReference.scope.kind === 'team') {
            const access = await this.teamCredentials.connectionAccess(callerUserId, workflowName);
            if (binding.audit.source !== 'team' || binding.credentialOwnerUserId !== callerUserId
                || binding.audit.teamId !== binding.connectionReference.scope.id
                || access.callerTeamId !== binding.connectionReference.scope.id) return false;
            const resolved = await this.connections.findByRef(binding.connectionReference, access);
            return resolved.ok;
        }
        if (binding.connectionReference.scope.id !== binding.credentialOwnerUserId) {
            return false;
        }
        if (binding.audit.source === 'user') {
            return callerUserId === binding.credentialOwnerUserId;
        }
        const teamResolution = await this.teamCredentials.resolveTeamCredential({
            userId: callerUserId,
            provider: binding.provider,
            selection: {
                [binding.provider]: {
                    source: 'team',
                    ...(binding.audit.alias === undefined ? {} : {alias: binding.audit.alias}),
                    ...(binding.audit.scope === undefined ? {} : {scope: binding.audit.scope}),
                    fallback: 'none',
                },
            },
            workflowName,
        });
        return teamResolution?.ok === true
            && teamResolution.ownerUserId === binding.credentialOwnerUserId
            && teamResolution.audit.teamId === binding.audit.teamId;
    }

    private async ensureFresh(
        userId: string,
        provider: IntegrationProvider,
        stored: StoredIntegrationCredential,
        workflowName: string | null = null,
    ): Promise<boolean> {
        if (stored.authType !== 'oauth') {
            return true;
        }
        if (!this.isExpiringSoon(stored.expiresAt)) {
            return true;
        }
        if (!stored.refreshToken) {
            this.logger.warn(`${provider} OAuth credentials for user ${userId} expired and have no refresh token — disconnecting.`);
            await this.removeCurrent(userId, stored);
            return false;
        }

        return (await this.singleFlight.run(
            integrationRefreshKey(provider, userId, stored.reference.connectionRef),
            () => this.refreshWithRetry(userId, provider, stored, workflowName),
        )) !== null;
    }

    private async refreshWithRetry(
        userId: string,
        provider: IntegrationProvider,
        stored: StoredTokenIntegrationCredential,
        workflowName: string | null = null,
    ): Promise<{accessToken: string; scopes: string | null; accountId: string | null} | null> {
        try {
            return await this.refreshAndPersist(userId, provider, stored, workflowName);
        } catch (error) {
            if (isIntegrationRevocationError(error)) {
                const latest = await this.findCredentialByReference(
                    userId,
                    stored.reference,
                    workflowName,
                );
                if (latest?.authType === 'oauth' && latest.refreshToken !== stored.refreshToken) {
                    if (latest.refreshToken) {
                        this.logger.log(
                            `Refresh token for ${provider} integration (user=${userId}) was rotated by a concurrent actor `
                            + '— retrying with the persisted token.',
                        );
                        try {
                            return await this.refreshAndPersist(userId, provider, latest, workflowName);
                        } catch (retryError) {
                            if (isIntegrationRevocationError(retryError)) {
                                this.logger.warn(
                                    `Confirmed revocation for ${provider} integration (user=${userId}) after retry — disconnecting: `
                                    + describeError(retryError),
                                );
                                await this.removeCurrent(userId, latest);
                                return null;
                            }
                            this.logger.warn(
                                `Transient refresh failure for ${provider} integration (user=${userId}) after retry — keeping credential: `
                                + describeError(retryError),
                            );
                            return null;
                        }
                    }
                    this.logger.log(
                        `${provider} integration credential for user ${userId} changed during refresh failure — keeping latest credential.`,
                    );
                    return null;
                }
                this.logger.warn(
                    `Confirmed revocation for ${provider} integration (user=${userId}) — disconnecting: `
                    + describeError(error),
                );
                await this.removeCurrent(userId, stored);
                return null;
            }
            this.logger.warn(
                `Transient refresh failure for ${provider} integration (user=${userId}) — keeping credential: `
                + describeError(error),
            );
            return null;
        }
    }

    private async refreshAndPersist(
        userId: string,
        provider: IntegrationProvider,
        stored: StoredTokenIntegrationCredential,
        workflowName: string | null = null,
    ): Promise<{accessToken: string; scopes: string | null; accountId: string | null} | null> {
        const refreshToken = stored.refreshToken;
        if (!refreshToken) return null;
        const refresh = () => this.oauth.refreshToken(provider, refreshToken, stored.integrationConfig);
        const refreshed = this.invocationHistory
            ? await this.invocationHistory.invoke({operation: `${provider}.oauth_refresh`, source: 'service', mutating: true,
                connections: [{...stored.reference, packageBinding: stored.packageBinding}],
                attribution: {...integrationInvocationContext.get(), actorUserId: userId, workflowName,
                    teamId: stored.reference.scope.kind === 'team' ? stored.reference.scope.id : (await this.teamCredentials.connectionAccess(userId)).callerTeamId},
            }, refresh)
            : await refresh();
        const accountId = refreshed.accountId ?? stored.accountId;
        const next: IntegrationCredentialInput = {
            authType: 'oauth',
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken ?? refreshToken,
            expiresAt: refreshed.expiresAt,
            scopes: refreshed.scope ?? stored.scopes,
            accountId,
        };
        const refreshAccess = stored.reference.scope.kind === 'team'
            ? await this.teamCredentials.connectionAccess(userId, workflowName) : accessForUser(userId);
        const replaced = await this.connections.refreshRuntimeCredential(
            stored.reference,
            stored.updatedAt,
            toCredentialMaterial(next),
            refreshAccess,
        );
        if (!replaced) {
            const latest = await this.findCredentialByReference(
                userId,
                stored.reference,
                workflowName,
            );
            if (latest?.authType !== 'oauth') return null;
            return {
                accessToken: latest.accessToken,
                scopes: latest.scopes,
                accountId: latest.accountId,
            };
        }
        this.logger.log(`Refreshed ${provider} OAuth credentials for user ${userId}`);
        return {accessToken: refreshed.accessToken, scopes: refreshed.scope ?? stored.scopes, accountId};
    }

    // The connection owns the integration config, so connecting has to supply it.
    // Callers that only carry a credential pass an empty config, and the connector
    // rejects it when the integration's own schema needs more.
    private async storeCredential(
        userId: string,
        provider: IntegrationProvider,
        credential: IntegrationCredentialInput,
        integrationConfig: IntegrationConnectorConfig = {},
        connectionAlias = 'primary',
    ): Promise<void> {
        const config = IntegrationConnectionConfigSchema.parse(integrationConfig);
        const access = accessForUser(userId);
        const scope = {kind: 'user' as const, id: userId};
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const rows = await this.connections.listOwnedForProvider(scope, provider, access);
            if (rows.length > 1) {
                throw new Error(`Multiple ${provider} connections are active for this user; select one explicitly.`);
            }
            const existing = rows.at(0);
            if (existing) {
                if (existing.state !== 'enabled') {
                    throw new Error(`The ${provider} connection is ${existing.state}; disconnect it before reconnecting.`);
                }
                if (!samePackageBinding(
                    existing.packageBinding,
                    this.packageBindingForProvider(provider),
                )) {
                    await this.connections.removeIfCurrent(
                        existing.reference,
                        existing.updatedAt,
                        access,
                    );
                    continue;
                }
                if (existing.connectionAlias !== normalizeConnectionAlias(connectionAlias)) {
                    throw new Error(
                        `The ${provider} connection already exists as "${existing.connectionAlias}"; `
                        + 'disconnect it before connecting under another name.',
                    );
                }
                const replaced = await this.connections.replaceCredential(
                    existing.reference,
                    existing.updatedAt,
                    toCredentialMaterial(credential),
                    access,
                );
                if (replaced) return;
                continue;
            }
            try {
                await this.connections.create({
                    provider,
                    packageBinding: this.packageBindingForProvider(provider),
                    scope,
                    connectionAlias,
                    state: 'enabled',
                    capabilities: [],
                    grants: {allowedUserIds: [], allowedWorkflowNames: []},
                    credential: toCredentialMaterial(credential),
                    config,
                    idempotencyKey: `connect:${randomUUID()}`,
                }, access);
                return;
            } catch (error) {
                if (!(error instanceof IntegrationConnectionServiceError)
                    || error.code !== 'connection_conflict') {
                    throw error;
                }
            }
        }
        throw new Error(`Failed to save ${provider} connection because it changed concurrently.`);
    }

    private async findCredential(
        userId: string,
        provider: IntegrationProvider,
    ): Promise<StoredIntegrationCredential | null> {
        const result = await this.connections.resolveCredentialMaterial({
            origin: 'canonical',
            selector: {provider, scope: {kind: 'user', id: userId}},
            requiredCapabilities: [],
            requireExplicitSelection: false,
        }, accessForUser(userId), this.packageBindingForProvider(provider));
        if (!result.ok) {
            if (result.error.code === 'connection_ambiguous') {
                throw new Error(`Multiple ${provider} connections are active for this user; select one explicitly.`);
            }
            if (result.error.code === 'connection_unavailable') {
                const rows = await this.connections.listForProvider(
                    {kind: 'user', id: userId},
                    provider,
                    accessForUser(userId),
                );
                if (rows.length > 1) {
                    throw new Error(`Multiple ${provider} connections are active for this user; select one explicitly.`);
                }
                if (rows[0]?.state === 'enabled') {
                    throw new Error(`The ${provider} connection credential is unavailable.`);
                }
            }
            return null;
        }
        const parsed = parseStoredCredential(
            result.connection.connection.connectionId,
            result.connection.connection.connectionAlias ?? null,
            result.connection.connection.reference,
            result.packageBinding,
            result.credentialUpdatedAt,
            result.credential,
            result.connection.connection.config,
        );
        if (!parsed) throw new Error(`The ${provider} connection credential is unavailable.`);
        return parsed;
    }

    private async findCredentialByReference(
        userId: string,
        reference: IntegrationConnectionReference,
        workflowName: string | null = null,
    ): Promise<StoredIntegrationCredential | null> {
        const result = await this.connections.resolveCredentialMaterial({
            origin: 'canonical',
            selector: reference,
            requiredCapabilities: [],
            requireExplicitSelection: false,
        }, reference.scope.kind === 'team'
            ? await this.teamCredentials.connectionAccess(userId, workflowName)
            : accessForUser(userId), this.packageBindingForProvider(reference.provider));
        if (!result.ok) return null;
        return parseStoredCredential(
            result.connection.connection.connectionId,
            result.connection.connection.connectionAlias ?? null,
            result.connection.connection.reference,
            result.packageBinding,
            result.credentialUpdatedAt,
            result.credential,
            result.connection.connection.config,
        );
    }

    private async removeCurrent(userId: string, stored: StoredIntegrationCredential): Promise<void> {
        if (stored.reference.scope.kind === 'team') return;
        await this.connections.removeIfCurrent(
            stored.reference,
            stored.updatedAt,
            accessForUser(userId),
        );
    }

    private isExpiringSoon(expiresAt: Date | null): boolean {
        if (!expiresAt) return false;
        return expiresAt.getTime() - Date.now() < TOKEN_EXPIRY_BUFFER_MS;
    }

    private packageBindingForProvider(
        provider: IntegrationProvider,
    ): IntegrationConnectionPackageBinding {
        const packageBinding = this.registry.get(provider)?.packageBinding;
        if (packageBinding === undefined) {
            throw new Error(
                `Integration provider "${provider}" has no package connection binding.`,
            );
        }
        return IntegrationConnectionPackageBindingSchema.parse(packageBinding);
    }

    private isPatAvailable(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): boolean {
        return this.registry.getConnector(provider)
            ?.isPatAvailable?.(integrationConfig) === true;
    }

    private isUsernamePasswordAvailable(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): boolean {
        return this.registry.getConnector(provider)
            ?.isUsernamePasswordAvailable?.(integrationConfig) === true;
    }
}

function integrationRefreshKey(
    provider: IntegrationProvider,
    userId: string,
    connectionRef: IntegrationConnectionRef,
): string {
    return `integration:${provider}:${userId}:${connectionRef}`;
}

function samePackageBinding(
    left: IntegrationConnectionPackageBinding,
    right: IntegrationConnectionPackageBinding,
): boolean {
    return left.packageName === right.packageName
        && left.packageVersion === right.packageVersion
        && left.credentialSchemaVersion === right.credentialSchemaVersion
        && left.configRevision === right.configRevision;
}

function accessForUser(userId: string): IntegrationConnectionAccessContext {
    return {
        callerUserId: userId,
        callerTeamId: null,
        workflowName: null,
        allowedCapabilities: [],
        isGlobalAdmin: false,
    };
}

function toCredentialMaterial(
    credential: IntegrationCredentialInput,
): Record<string, IntegrationCredentialMaterial> {
    if (credential.authType === 'username_password') {
        return {
            authType: credential.authType,
            username: credential.username,
            password: credential.password,
        };
    }
    return {
        authType: credential.authType,
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: credential.expiresAt?.toISOString() ?? null,
        scopes: credential.scopes,
        accountId: credential.accountId,
    };
}

function parseStoredCredential(
    connectionId: string,
    connectionAlias: string | null,
    reference: IntegrationConnectionReference,
    packageBinding: IntegrationConnectionPackageBinding,
    updatedAt: Date,
    material: IntegrationCredentialMaterial,
    integrationConfig: IntegrationConnectorConfig,
): StoredIntegrationCredential | null {
    const parsed = StoredCredentialMaterialSchema.safeParse(material);
    if (!parsed.success) return null;
    const metadata = {
        connectionId,
        connectionAlias,
        reference,
        packageBinding,
        updatedAt,
        integrationConfig,
    };
    if (parsed.data.authType === 'username_password') {
        return {
            ...metadata,
            authType: parsed.data.authType,
            username: parsed.data.username,
            password: parsed.data.password,
        };
    }
    return {
        ...metadata,
        authType: parsed.data.authType,
        accessToken: parsed.data.accessToken,
        refreshToken: parsed.data.refreshToken,
        expiresAt: parsed.data.expiresAt === null ? null : new Date(parsed.data.expiresAt),
        scopes: parsed.data.scopes,
        accountId: parsed.data.accountId,
    };
}

function parseImmutableIntegrationCredentialBinding(
    value: Readonly<Record<string, unknown>>,
): ImmutableIntegrationCredentialBinding {
    return ImmutableIntegrationCredentialBindingSchema.parse({
        provider: value.provider,
        connectionId: value.connectionId,
        connectionReference: value.connectionReference,
        packageBinding: value.packageBinding,
        credentialRevision: value.credentialRevision,
        credentialDigest: value.credentialDigest,
        credentialOwnerUserId: value.credentialOwnerUserId,
        audit: value.audit,
    });
}

function integrationCredentialBinding(
    stored: StoredIntegrationCredential,
    credentialOwnerUserId: string,
): Pick<
    ResolvedIntegrationCredentialBinding,
    | 'connectionId'
    | 'connectionReference'
    | 'packageBinding'
    | 'credentialRevision'
    | 'credentialDigest'
    | 'credentialOwnerUserId'
    | 'provider'
> {
    return {
        provider: stored.reference.provider,
        connectionId: stored.connectionId,
        connectionReference: stored.reference,
        packageBinding: stored.packageBinding,
        credentialRevision: stored.updatedAt.toISOString(),
        credentialDigest: digestStoredIntegrationCredential(stored),
        credentialOwnerUserId,
    };
}

function digestStoredIntegrationCredential(stored: StoredIntegrationCredential): string {
    const serialized = JSON.stringify(toCredentialMaterial(stored));
    return `sha256:${createHash('sha256').update(serialized, 'utf8').digest('hex')}`;
}

function credentialAccountId(stored: StoredIntegrationCredential): string | null {
    return stored.authType === 'username_password' ? stored.username : stored.accountId;
}

function credentialExpiresAt(stored: StoredIntegrationCredential): Date | null {
    return stored.authType === 'username_password' ? null : stored.expiresAt;
}

function resolvedCredentialFields(stored: StoredIntegrationCredential):
    | Readonly<{
        authType: Exclude<IntegrationAuthType, 'username_password'>;
        accessToken: string;
        username?: never;
        password?: never;
        scopes: string | null;
        accountId: string | null;
    }>
    | Readonly<{
        authType: 'username_password';
        accessToken?: never;
        username: string;
        password: string;
        scopes: null;
        accountId: string;
    }> {
    if (stored.authType === 'username_password') {
        return {
            authType: stored.authType,
            username: stored.username,
            password: stored.password,
            scopes: null,
            accountId: stored.username,
        };
    }
    return {
        authType: stored.authType,
        accessToken: stored.accessToken,
        scopes: stored.scopes,
        accountId: stored.accountId,
    };
}

function isIntegrationRevocationError(error: unknown): boolean {
    return isInvalidGrantError(error);
}
