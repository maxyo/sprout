import {UserService} from './user.service';
import {Injectable, Optional} from '@nestjs/common';
import {
    IntegrationConnectionCapabilitySchema,
    IntegrationConnectionReferenceSchema,
    IntegrationConnectionScopeSchema,
    IntegrationConnectionSelectionErrorSchema,
    IntegrationProviderIdSchema,
    type IntegrationConnectionReference,
    type IntegrationConnectionSelectionError,
    type IntegrationConnectionSelectionErrorCode,
    type IntegrationConnectionScope,
} from '@sprout/sdk';
import {z} from 'zod';
import {
    IntegrationConnectionResolutionRequestSchema,
    resolveIntegrationConnectionCandidates,
    type IntegrationConnectionResolution,
    type IntegrationConnectionResolutionRequest,
    type InternalIntegrationConnectionCandidate,
} from '../../integrations/core';
import {
    IntegrationConnectionCreateInputSchema,
    IntegrationConnectionRepository,
    IntegrationConnectionRepositoryError,
    normalizeConnectionAlias,
    type IntegrationConnectionCreateInput,
    type IntegrationCredentialMaterial,
    type IntegrationConnectionPackageBinding,
    type IntegrationConnectionConfigMaterial,
    type IntegrationConnectionUpdateInput,
    type InternalIntegrationConnectionRecord,
} from './integration-connection.repository';
import {
    DeclaredIntegrationConnectionsService,
} from '../../integrations/core/declared-integration-connections.service';
const AccessContextSchema = z.object({
    callerUserId: z.string().trim().min(1).max(128),
    callerTeamId: z.string().trim().min(1).max(128).nullable().default(null),
    workflowName: z.string().trim().min(1).max(200).nullable().default(null),
    allowedCapabilities: z.array(IntegrationConnectionCapabilitySchema).max(128).default([]),
    isGlobalAdmin: z.boolean().default(false),
    callerRole: z.enum(['admin', 'owner', 'user']).default('user'),
}).strict();

export type IntegrationConnectionAccessContext = z.input<typeof AccessContextSchema>;

export type IntegrationConnectionSummary = {
    reference: IntegrationConnectionReference;
    packageBinding: IntegrationConnectionPackageBinding;
    config: IntegrationConnectionConfigMaterial;
    state: InternalIntegrationConnectionRecord['state'];
    capabilities: readonly string[];
    createdAt: Date;
    updatedAt: Date;
};

type IntegrationConnectionOwnedSummary = IntegrationConnectionSummary & {
    connectionAlias: string;
};

export type IntegrationConnectionCredentialResolution =
    | {
        ok: true;
        connection: IntegrationConnectionResolution & {ok: true};
        credential: IntegrationCredentialMaterial;
        credentialUpdatedAt: Date;
        packageBinding: IntegrationConnectionPackageBinding;
    }
    | {ok: false; error: IntegrationConnectionSelectionError};

export class IntegrationConnectionServiceError extends Error {
    constructor(
        readonly code: IntegrationConnectionSelectionErrorCode | 'connection_conflict',
    ) {
        super(code === 'connection_conflict'
            ? 'The integration connection conflicts with an existing reserved identity.'
            : 'The integration connection operation is not allowed.');
        this.name = 'IntegrationConnectionServiceError';
    }
}

@Injectable()
export class IntegrationConnectionService {
    constructor(
        private readonly connections: IntegrationConnectionRepository,
        @Optional() _declared?: DeclaredIntegrationConnectionsService,
        @Optional() private readonly users?: UserService,
    ) {}

    async create(
        input: IntegrationConnectionCreateInput,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionSummary> {
        const parsedInput = IntegrationConnectionCreateInputSchema.parse(input);
        const parsedAccess = await this.currentAccess(access);
        if (!canManageConnection(parsedInput.scope, parsedAccess)) {
            throw new IntegrationConnectionServiceError('connection_not_allowed');
        }
        try {
            const created = await this.connections.create(parsedInput, {userId: parsedAccess.callerUserId, teamId: parsedAccess.callerTeamId});
            return toSummary(toOwnedSummary(created, effectiveCapabilities(created, parsedAccess)));
        } catch (error) {
            if (error instanceof IntegrationConnectionRepositoryError) {
                throw new IntegrationConnectionServiceError(error.code);
            }
            throw error;
        }
    }

    async listTeamMetadata(teamId: string, access: IntegrationConnectionAccessContext) {
        const parsed = await this.currentAccess(access);
        if (parsed.callerTeamId !== teamId && parsed.callerRole !== 'admin') throw new IntegrationConnectionServiceError('connection_not_allowed');
        return this.connections.listForScope({kind: 'team', id: teamId});
    }

    async listManaged(scope: IntegrationConnectionScope, access: IntegrationConnectionAccessContext) {
        const parsedScope = IntegrationConnectionScopeSchema.parse(scope);
        const parsedAccess = await this.currentAccess(access);
        if (!canManageConnection(parsedScope, parsedAccess)) {
            throw new IntegrationConnectionServiceError('connection_not_allowed');
        }
        return this.connections.listForScope(parsedScope);
    }

    async update(
        reference: IntegrationConnectionReference,
        expectedUpdatedAt: Date,
        input: IntegrationConnectionUpdateInput,
        access: IntegrationConnectionAccessContext,
    ): Promise<InternalIntegrationConnectionRecord> {
        const parsed = IntegrationConnectionReferenceSchema.parse(reference);
        const existing = await this.connections.findByRef(parsed.connectionRef);
        if (!existing || existing.provider !== parsed.provider || !sameScope(existing.scope, parsed.scope)
            || !canManageConnection(existing.scope, await this.currentAccess(access))) {
            throw new IntegrationConnectionServiceError('connection_not_allowed');
        }
        const updated = await this.connections.update(parsed.connectionRef, expectedUpdatedAt, input, {userId: access.callerUserId, teamId: access.callerTeamId ?? null});
        if (!updated) throw new IntegrationConnectionServiceError('connection_conflict');
        return updated;
    }

    async findByRef(
        reference: IntegrationConnectionReference,
        access: IntegrationConnectionAccessContext,
        requiredCapabilities: readonly string[] = [],
    ): Promise<IntegrationConnectionResolution> {
        const parsedReference = IntegrationConnectionReferenceSchema.parse(reference);
        return this.resolve({
            origin: 'canonical',
            selector: parsedReference,
            requiredCapabilities: [...requiredCapabilities],
            requireExplicitSelection: false,
        }, access);
    }

    async listActive(
        scope: IntegrationConnectionScope,
        provider: string,
        access: IntegrationConnectionAccessContext,
        requiredCapabilities: readonly string[] = [],
    ): Promise<IntegrationConnectionSummary[]> {
        const parsedScope = IntegrationConnectionScopeSchema.parse(scope);
        const parsedProvider = IntegrationProviderIdSchema.parse(provider);
        const parsedAccess = await this.currentAccess(access);
        const required = z.array(IntegrationConnectionCapabilitySchema).max(128).parse(requiredCapabilities);
        let rows: InternalIntegrationConnectionRecord[];
        try {
            rows = [
                ...await this.connections.listActive(parsedScope, parsedProvider),
            ];
        } catch {
            return [];
        }
        return rows
            .filter((row) => row.state === 'enabled')
            .filter((row) => isAuthorized(row, parsedAccess))
            .map((row) => toOwnedSummary(row, effectiveCapabilities(row, parsedAccess)))
            .map((row) => ({row, capabilities: row.capabilities}))
            .filter(({capabilities}) => required.every((capability) => capabilities.includes(capability)))
            .map(({row}) => toSummary(row));
    }

    async listForProvider(
        scope: IntegrationConnectionScope,
        provider: string,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionSummary[]> {
        const rows = await this.listOwnedForProvider(scope, provider, access);
        return rows.map(toSummary);
    }

    async listOwnedForProvider(
        scope: IntegrationConnectionScope,
        provider: string,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionOwnedSummary[]> {
        const parsedScope = IntegrationConnectionScopeSchema.parse(scope);
        const parsedProvider = IntegrationProviderIdSchema.parse(provider);
        const parsedAccess = await this.currentAccess(access);
        const rows = [
            ...await this.connections.listActive(parsedScope, parsedProvider),
        ];
        return rows
            .filter((row) => isAuthorized(row, parsedAccess))
            .map((row) => toOwnedSummary(row, effectiveCapabilities(row, parsedAccess)));
    }

    async listActiveForUser(
        userId: string,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionSummary[]> {
        const rows = await this.listOwnedActiveForUser(userId, access);
        return rows.map(toSummary);
    }

    async listOwnedActiveForUser(
        userId: string,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionOwnedSummary[]> {
        const scope = IntegrationConnectionScopeSchema.parse({kind: 'user', id: userId});
        const parsedAccess = await this.currentAccess(access);
        let rows: InternalIntegrationConnectionRecord[];
        try {
            rows = mergeConnectionRecords(
                await this.connections.listActiveForUser(scope.id),
            );
        } catch {
            return [];
        }
        return rows
            .filter((row) => row.state === 'enabled' && isAuthorized(row, parsedAccess))
            .map((row) => toOwnedSummary(row, effectiveCapabilities(row, parsedAccess)));
    }

    async listConnectedProvidersForUser(
        userId: string,
        access: IntegrationConnectionAccessContext,
    ): Promise<string[]> {
        const scope = IntegrationConnectionScopeSchema.parse({kind: 'user', id: userId});
        const parsedAccess = await this.currentAccess(access);
        const rows = mergeConnectionRecords(
            ...(parsedAccess.callerTeamId === null ? [] : [await this.connections.listForScope({kind: 'team', id: parsedAccess.callerTeamId})]),
            await this.connections.listActiveForUser(scope.id),
        );
        const byProvider = new Map<string, InternalIntegrationConnectionRecord[]>();
        for (const row of rows) {
            if (!isAuthorized(row, parsedAccess)) continue;
            const existing = byProvider.get(row.provider) ?? [];
            existing.push(row);
            byProvider.set(row.provider, existing);
        }
        return [...byProvider.entries()]
            .filter(([, candidates]) => {
                const personal = candidates.filter(candidate => candidate.scope.kind === 'user');
                const preferred = personal.length > 0 ? personal : candidates;
                return preferred.length === 1 && preferred[0]?.state === 'enabled';
            })
            .map(([provider]) => provider)
            .sort();
    }

    async remove(
        reference: IntegrationConnectionReference,
        access: IntegrationConnectionAccessContext,
        expectedUpdatedAt?: Date,
    ): Promise<IntegrationConnectionSummary> {
        const parsedReference = IntegrationConnectionReferenceSchema.parse(reference);
        const parsedAccess = await this.currentAccess(access);
        let existing: InternalIntegrationConnectionRecord | null;
        try {
            existing = await this.connections.findByRef(parsedReference.connectionRef);
        } catch {
            throw new IntegrationConnectionServiceError('connection_unavailable');
        }
        if (!existing
            || existing.provider !== parsedReference.provider
            || !sameScope(existing.scope, parsedReference.scope)
            || !canManageConnection(existing.scope, parsedAccess)) {
            throw new IntegrationConnectionServiceError('connection_not_allowed');
        }
        let removed: InternalIntegrationConnectionRecord | null;
        try {
            removed = await this.connections.remove(parsedReference.connectionRef, expectedUpdatedAt, {userId: parsedAccess.callerUserId, teamId: parsedAccess.callerTeamId});
        } catch {
            throw new IntegrationConnectionServiceError('connection_unavailable');
        }
        if (!removed) throw new IntegrationConnectionServiceError('connection_unavailable');
        return toSummary(toOwnedSummary(removed, []));
    }

    async removeIfCurrent(
        reference: IntegrationConnectionReference,
        expectedUpdatedAt: Date,
        access: IntegrationConnectionAccessContext,
    ): Promise<boolean> {
        const parsedReference = IntegrationConnectionReferenceSchema.parse(reference);
        const parsedAccess = await this.currentAccess(access);
        const existing = await this.connections.findByRef(parsedReference.connectionRef);
        if (!existing
            || existing.provider !== parsedReference.provider
            || !sameScope(existing.scope, parsedReference.scope)
            || !canManageConnection(existing.scope, parsedAccess)) {
            return false;
        }
        return await this.connections.remove(
            parsedReference.connectionRef,
            expectedUpdatedAt,
        ) !== null;
    }

    // An inbound webhook has no caller to authorize: the delivery names a connection
    // and is then authenticated by that connection's own secret, so this lookup is
    // deliberately caller-free and returns nothing but the config needed to verify it.
    async findWebhookConnectionConfig(
        provider: string,
        connectionRef: string,
    ): Promise<IntegrationConnectionConfigMaterial | null> {
        let existing: InternalIntegrationConnectionRecord | null;
        try {
            existing = await this.connections.findByRef(connectionRef);
        } catch {
            return null;
        }
        if (!existing || existing.provider !== provider || existing.state !== 'enabled') {
            return null;
        }
        return existing.config;
    }

    async resolve(
        request: IntegrationConnectionResolutionRequest,
        access: IntegrationConnectionAccessContext,
    ): Promise<IntegrationConnectionResolution> {
        const parsedRequest = normalizeRequest(IntegrationConnectionResolutionRequestSchema.parse(request));
        const parsedAccess = await this.currentAccess(access);
        try {
            const candidates = await this.loadCandidates(parsedRequest, parsedAccess);
            return resolveIntegrationConnectionCandidates(parsedRequest, candidates);
        } catch {
            return unavailable(parsedRequest);
        }
    }

    async resolveCredentialMaterial(
        request: IntegrationConnectionResolutionRequest,
        access: IntegrationConnectionAccessContext,
        expectedPackageBinding?: IntegrationConnectionPackageBinding,
    ): Promise<IntegrationConnectionCredentialResolution> {
        const parsedRequest = IntegrationConnectionResolutionRequestSchema.parse(request);
        const resolution = await this.resolve(parsedRequest, access);
        if (!resolution.ok) return resolution;
        try {
            const snapshot = await this.connections.readCredentialSnapshot(
                resolution.connection.connectionId,
                expectedPackageBinding ?? resolution.connection.packageBinding,
            );
            return {
                ok: true,
                connection: resolution,
                credential: snapshot.credential,
                credentialUpdatedAt: snapshot.updatedAt,
                packageBinding: resolution.connection.packageBinding,
            };
        } catch {
            return unavailable(parsedRequest);
        }
    }

    async replaceCredential(
        reference: IntegrationConnectionReference,
        expectedUpdatedAt: Date,
        credential: IntegrationCredentialMaterial,
        access: IntegrationConnectionAccessContext,
    ): Promise<boolean> {
        const parsedReference = IntegrationConnectionReferenceSchema.parse(reference);
        const parsedAccess = await this.currentAccess(access);
        const existing = await this.connections.findByRef(parsedReference.connectionRef);
        if (!existing
            || existing.provider !== parsedReference.provider
            || !sameScope(existing.scope, parsedReference.scope)
            || existing.state !== 'enabled'
            || !canManageConnection(existing.scope, parsedAccess)) {
            return false;
        }
        return await this.connections.replaceCredential(
            existing.connectionId,
            expectedUpdatedAt,
            credential,
            {userId: parsedAccess.callerUserId, teamId: parsedAccess.callerTeamId},
        ) !== null;
    }

    async refreshRuntimeCredential(
        reference: IntegrationConnectionReference,
        expectedUpdatedAt: Date,
        credential: IntegrationCredentialMaterial,
        access: IntegrationConnectionAccessContext,
    ): Promise<boolean> {
        const parsedReference = IntegrationConnectionReferenceSchema.parse(reference);
        const parsedAccess = await this.currentAccess(access);
        const existing = await this.connections.findByRef(parsedReference.connectionRef);
        if (!existing || existing.provider !== parsedReference.provider || !sameScope(existing.scope, parsedReference.scope)
            || existing.state !== 'enabled' || !canUseConnection(existing.scope, existing.grants, parsedAccess)) return false;
        return await this.connections.replaceCredential(existing.connectionId, expectedUpdatedAt, credential,
            {userId: parsedAccess.callerUserId, teamId: parsedAccess.callerTeamId}) !== null;
    }

    private async currentAccess(access: IntegrationConnectionAccessContext): Promise<z.output<typeof AccessContextSchema>> {
        const parsed = AccessContextSchema.parse(access);
        if (!this.users) return parsed;
        const user = await this.users.findByUserId(parsed.callerUserId);
        if (!user || !user.active) throw new IntegrationConnectionServiceError('connection_not_allowed');
        return {...parsed, callerTeamId: user.teamId, callerRole: user.role, isGlobalAdmin: user.role === 'admin'};
    }

    private async loadCandidates(
        request: IntegrationConnectionResolutionRequest,
        access: z.output<typeof AccessContextSchema>,
    ): Promise<InternalIntegrationConnectionCandidate[]> {
        if (request.selector.connectionRef) {
            const row = await this.connections.findByRef(request.selector.connectionRef);
            return row ? [toCandidate(row, access)] : [];
        }

        const scope = request.selector.scope;
        const provider = request.selector.provider;
        const rows = [
            ...await this.connections.listActive(scope, provider),
        ];
        return rows.map((row) => toCandidate(row, access));
    }
}

function toCandidate(
    row: InternalIntegrationConnectionRecord,
    access: z.output<typeof AccessContextSchema>,
): InternalIntegrationConnectionCandidate {
    return {
        connectionId: row.connectionId,
        config: row.config,
        reference: {
            provider: row.provider,
            scope: row.scope,
            connectionRef: row.connectionRef,
        },
        connectionAlias: row.normalizedAlias,
        state: row.state,
        capabilities: effectiveCapabilities(row, access),
        packageBinding: row.packageBinding,
        allowed: isAuthorized(row, access),
    };
}

function effectiveCapabilities(
    row: InternalIntegrationConnectionRecord,
    access: z.output<typeof AccessContextSchema>,
): string[] {
    const allowed = new Set(access.allowedCapabilities);
    return row.capabilities.filter((capability) => allowed.has(capability));
}

function isAuthorized(
    row: InternalIntegrationConnectionRecord,
    access: z.output<typeof AccessContextSchema>,
): boolean {
    return canUseConnection(row.scope, row.grants, access);
}

export function canUseConnection(
    scope: IntegrationConnectionScope,
    grants: {allowedUserIds: readonly string[]; allowedWorkflowNames: readonly string[]},
    access: z.output<typeof AccessContextSchema>,
): boolean {
    if (scope.kind === 'user') return access.callerUserId === scope.id;
    if (access.callerTeamId !== scope.id) return false;
    if (!grants.allowedUserIds.includes(access.callerUserId)) return false;
    if (grants.allowedWorkflowNames.length === 0) return true;
    return access.workflowName !== null && grants.allowedWorkflowNames.includes(access.workflowName);
}

export function canManageConnection(
    scope: IntegrationConnectionScope,
    access: IntegrationConnectionAccessContext,
): boolean {
    if (access.callerRole === 'admin' || access.isGlobalAdmin === true) return true;
    if (scope.kind === 'user') return scope.id === access.callerUserId;
    return access.callerRole === 'owner' && scope.id === access.callerTeamId;
}

function normalizeRequest(
    request: IntegrationConnectionResolutionRequest,
): IntegrationConnectionResolutionRequest {
    if (request.origin !== 'trusted_interactive' || !request.selector.connectionAlias) return request;
    return IntegrationConnectionResolutionRequestSchema.parse({
        ...request,
        selector: {
            ...request.selector,
            connectionAlias: normalizeConnectionAlias(request.selector.connectionAlias),
        },
    });
}

function unavailable(request: IntegrationConnectionResolutionRequest): {ok: false; error: IntegrationConnectionSelectionError} {
    return {
        ok: false,
        error: IntegrationConnectionSelectionErrorSchema.parse({
            code: 'connection_unavailable',
            message: 'The selected integration connection is unavailable.',
            provider: request.selector.provider,
            scope: request.selector.scope,
            ...(request.selector.connectionRef ? {connectionRef: request.selector.connectionRef} : {}),
        }),
    };
}

function toSummary(
    row: IntegrationConnectionOwnedSummary,
): IntegrationConnectionSummary {
    return {
        reference: row.reference,
        packageBinding: row.packageBinding,
        config: row.config,
        state: row.state,
        capabilities: row.capabilities,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

function toOwnedSummary(
    row: InternalIntegrationConnectionRecord,
    capabilities: readonly string[] = row.capabilities,
): IntegrationConnectionOwnedSummary {
    return {
        reference: {
            provider: row.provider,
            scope: row.scope,
            connectionRef: row.connectionRef,
        },
        connectionAlias: row.normalizedAlias,
        packageBinding: row.packageBinding,
        config: row.config,
        state: row.state,
        capabilities,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

function sameScope(left: IntegrationConnectionScope, right: IntegrationConnectionScope): boolean {
    return left.kind === right.kind && left.id === right.id;
}

function mergeConnectionRecords(
    ...sources: readonly InternalIntegrationConnectionRecord[][]
): InternalIntegrationConnectionRecord[] {
    const byReference = new Map<string, InternalIntegrationConnectionRecord>();
    for (const source of sources) {
        for (const record of source) {
            byReference.set(record.connectionRef, record);
        }
    }
    return [...byReference.values()].sort((left, right) =>
        left.connectionRef.localeCompare(right.connectionRef),
    );
}
