import {z} from 'zod';
import {
    IntegrationConnectionAliasSchema,
    IntegrationConnectionCapabilitySchema,
    IntegrationConnectionPackageBindingSchema,
    IntegrationConnectionReferenceSchema,
    IntegrationConnectionSelectionErrorSchema,
    IntegrationConnectionSelectorSchema,
    TrustedInteractiveIntegrationConnectionSelectorSchema,
    type IntegrationConnectionReference,
    type IntegrationConnectionPackageBinding,
    type IntegrationConnectionSelectionError,
    type IntegrationConnectionSelectionErrorCode,
} from '@sprout/sdk';

export const InternalIntegrationConnectionStateSchema = z.enum(['enabled', 'disabled', 'unavailable']);

export const InternalIntegrationConnectionCandidateSchema = z
    .object({
        connectionId: z.string().min(1).max(128),
        reference: IntegrationConnectionReferenceSchema,
        connectionAlias: IntegrationConnectionAliasSchema.optional(),
        state: InternalIntegrationConnectionStateSchema,
        capabilities: z.array(IntegrationConnectionCapabilitySchema).max(128),
        packageBinding: IntegrationConnectionPackageBindingSchema,
        config: z.record(z.string().min(1).max(128), z.unknown()).default({}),
        allowed: z.boolean(),
    })
    .strict();

const ResolutionPolicyShape = {
    requiredCapabilities: z.array(IntegrationConnectionCapabilitySchema).max(128).default([]),
    requireExplicitSelection: z.boolean().default(false),
};

export const IntegrationConnectionResolutionRequestSchema = z.discriminatedUnion('origin', [
    z.object({
        origin: z.literal('canonical'),
        selector: IntegrationConnectionSelectorSchema,
        ...ResolutionPolicyShape,
    }).strict(),
    z.object({
        origin: z.literal('trusted_interactive'),
        selector: TrustedInteractiveIntegrationConnectionSelectorSchema,
        ...ResolutionPolicyShape,
    }).strict(),
]);

export type InternalIntegrationConnectionState = z.infer<typeof InternalIntegrationConnectionStateSchema>;
export type InternalIntegrationConnectionCandidate = z.infer<typeof InternalIntegrationConnectionCandidateSchema>;
export type IntegrationConnectionResolutionRequest = z.infer<typeof IntegrationConnectionResolutionRequestSchema>;

export type ResolvedIntegrationConnection = {
    connectionId: string;
    connectionAlias?: string;
    reference: IntegrationConnectionReference;
    capabilities: readonly string[];
    packageBinding: IntegrationConnectionPackageBinding;
    // The connection is the only source of the integration's config, so every
    // resolution carries it to whoever will call the connector.
    config: Readonly<Record<string, unknown>>;
};

export type IntegrationConnectionResolution =
    | {ok: true; connection: ResolvedIntegrationConnection}
    | {ok: false; error: IntegrationConnectionSelectionError};

export interface IntegrationConnectionResolver {
    resolve(request: IntegrationConnectionResolutionRequest): Promise<IntegrationConnectionResolution>;
}

const ERROR_MESSAGES: Record<IntegrationConnectionSelectionErrorCode, string> = {
    connection_required: 'An explicit integration connection selection is required.',
    connection_ambiguous: 'The integration connection selection matches multiple connections.',
    connection_unavailable: 'The selected integration connection is unavailable.',
    connection_not_allowed: 'The selected integration connection is not allowed for this caller.',
    connection_provider_mismatch: 'The selected integration connection belongs to a different provider.',
    connection_scope_mismatch: 'The selected integration connection belongs to a different scope.',
    connection_disabled: 'The selected integration connection is disabled.',
    connection_capability_denied: 'The selected integration connection does not grant every required capability.',
};

export function resolveIntegrationConnectionCandidates(
    request: IntegrationConnectionResolutionRequest,
    candidates: readonly InternalIntegrationConnectionCandidate[],
): IntegrationConnectionResolution {
    const connectionRef = request.selector.connectionRef;
    const connectionAlias = request.origin === 'trusted_interactive'
        ? request.selector.connectionAlias
        : undefined;
    let matches: readonly InternalIntegrationConnectionCandidate[];

    if (connectionRef) {
        matches = candidates.filter((candidate) => candidate.reference.connectionRef === connectionRef);
        if (matches.length === 0) return failure(request, 'connection_unavailable');
        if (matches.length > 1) return failure(request, 'connection_ambiguous');
        const exact = matches[0];
        if (exact.reference.provider !== request.selector.provider) {
            return failure(request, 'connection_provider_mismatch');
        }
        if (!sameScope(exact.reference, request.selector)) {
            return failure(request, 'connection_scope_mismatch');
        }
    } else {
        matches = candidates.filter((candidate) =>
            candidate.reference.provider === request.selector.provider
            && sameScope(candidate.reference, request.selector)
            && (connectionAlias === undefined || candidate.connectionAlias === connectionAlias),
        );
        if (connectionAlias === undefined && request.requireExplicitSelection) {
            return failure(request, 'connection_required');
        }
        if (matches.length === 0) return failure(request, 'connection_unavailable');
        if (matches.length > 1) return failure(request, 'connection_ambiguous');
    }

    const selected = matches[0];
    if (selected.state === 'disabled') return failure(request, 'connection_disabled');
    if (selected.state === 'unavailable') return failure(request, 'connection_unavailable');
    if (!selected.allowed) return failure(request, 'connection_not_allowed');
    const capabilities = new Set(selected.capabilities);
    if (request.requiredCapabilities.some((capability) => !capabilities.has(capability))) {
        return failure(request, 'connection_capability_denied');
    }
    return {
        ok: true,
        connection: {
            connectionId: selected.connectionId,
            ...(selected.connectionAlias === undefined
                ? {}
                : {connectionAlias: selected.connectionAlias}),
            reference: selected.reference,
            capabilities: selected.capabilities,
            packageBinding: selected.packageBinding,
            config: selected.config,
        },
    };
}

function failure(
    request: IntegrationConnectionResolutionRequest,
    code: IntegrationConnectionSelectionErrorCode,
): IntegrationConnectionResolution {
    return {
        ok: false,
        error: IntegrationConnectionSelectionErrorSchema.parse({
            code,
            message: ERROR_MESSAGES[code],
            provider: request.selector.provider,
            scope: request.selector.scope,
            ...(request.selector.connectionRef ? {connectionRef: request.selector.connectionRef} : {}),
        }),
    };
}

function sameScope(
    left: Pick<IntegrationConnectionReference, 'scope'>,
    right: Pick<IntegrationConnectionReference, 'scope'>,
): boolean {
    return left.scope.kind === right.scope.kind && left.scope.id === right.scope.id;
}
