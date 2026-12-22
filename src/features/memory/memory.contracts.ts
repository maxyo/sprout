import {z} from 'zod';
import {MemoryNormalizedScalarSchema} from './memory-scalar';

export const MEMORY_GRAPH_ID = 'sprout_memory';

export const MemoryJsonObjectSchema = z.record(z.string(), z.json());

export const MemoryNodeRefSchema = z
    .object({
        entity: z.string().min(1),
        id: z.string().min(1).max(256),
    })
    .strict();

export type MemoryNodeRef = z.infer<typeof MemoryNodeRefSchema>;

export const MEMORY_NON_ACTIVE_LIFECYCLE_STATES = [
    'contradicted',
    'superseded',
    'retracted',
] as const;

/**
 * A payload-free warning about a readable entry whose truth status changed.
 *
 * The related entry is deliberately absent. Lifecycle safety crosses an agent
 * entity allowlist, while the related entity kind, id and payload do not.
 */
export const MemoryLifecycleMarkerSchema = z
    .object({
        entry: MemoryNodeRefSchema,
        state: z.enum(MEMORY_NON_ACTIVE_LIFECYCLE_STATES),
    })
    .strict();

export type MemoryLifecycleMarker = z.infer<typeof MemoryLifecycleMarkerSchema>;

/**
 * How an entry came to exist. Engine-decided, never stated by a caller: an
 * agent that could claim `agent_explicit` for an automatic extraction would
 * escape the rule that automatic formation may not overwrite what a person
 * asked to be remembered.
 */
export const MEMORY_SOURCE_KINDS = [
    'agent_explicit',
    'human_explicit',
    'formation_auto',
    'workflow',
    'projection',
    'system',
] as const;

export const MemorySourceKindSchema = z.enum(MEMORY_SOURCE_KINDS);

export type MemorySourceKind = z.infer<typeof MemorySourceKindSchema>;

/**
 * How far the entry is trusted. `observed` is something the system saw,
 * `asserted` is something a person stated, `verified` was checked against a
 * live source.
 */
export const MEMORY_TRUST_TIERS = ['observed', 'asserted', 'verified'] as const;

export const MemoryTrustTierSchema = z.enum(MEMORY_TRUST_TIERS);

export type MemoryTrustTier = z.infer<typeof MemoryTrustTierSchema>;

/**
 * How fast the entry goes stale. `live` is what makes storing a task status
 * safe: retention invalidates live observations after a short window, so a
 * dated observation never hardens into a timeless fact.
 */
export const MEMORY_VOLATILITIES = ['stable', 'live', 'ephemeral'] as const;

export const MemoryVolatilitySchema = z.enum(MEMORY_VOLATILITIES);

export type MemoryVolatility = z.infer<typeof MemoryVolatilitySchema>;

export const MEMORY_OBSERVED_AT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;

/** An observation is an instant already witnessed, allowing only small clock skew. */
export const MemoryObservedAtSchema = z.iso.datetime({offset: true}).refine(
    (value) => Date.parse(value) <= Date.now() + MEMORY_OBSERVED_AT_MAX_FUTURE_SKEW_MS,
    'observedAt must not be more than 5 minutes in the future',
);

/**
 * The caller-stated half of an entry's system fields — its *intent*.
 *
 * Everything here is a claim the writer is entitled to make about its own
 * write. Everything outside it (`sourceKind`, the access counters,
 * `supersededBy`, `retracted`) is decided by the engine, because those either
 * describe what the system did rather than what the caller meant and so must
 * not be forgeable.
 *
 * The vocabularies are closed here and nowhere else: the stored node property
 * is a plain string, so a later member costs nothing at the storage layer.
 */
export const MemoryEntryIntentSchema = z
    .object({
        importance: z.number().min(0).max(1).optional(),
        confidence: z.number().min(0).max(1).optional(),
        trustTier: MemoryTrustTierSchema.optional(),
        observedAt: MemoryObservedAtSchema.optional(),
        volatility: MemoryVolatilitySchema.optional(),
    })
    .strict();

export type MemoryEntryIntent = z.infer<typeof MemoryEntryIntentSchema>;

export const MEMORY_LIFECYCLE_STATES = [
    'active',
    ...MEMORY_NON_ACTIVE_LIFECYCLE_STATES,
] as const;

/**
 * The engine-owned lifecycle of an entry, surfaced on every read.
 *
 * It is a separate block rather than merged into `data` so that a system field
 * can never collide with, or be mistaken for, a contract property — and so the
 * agent can date its answer ("as of `observedAt`") without the writer having
 * had to smuggle a timestamp into the payload.
 */
export const MemoryEntrySystemSchema = z
    .object({
        administratorAction: z.object({actorUserId: z.string(), auditId: z.string()}).strict().optional(),
        sourceKind: z.string().nullable(),
        trustTier: z.string().nullable(),
        confidence: z.number().nullable(),
        importance: z.number().nullable(),
        observedAt: z.string().nullable(),
        contentUpdatedAt: z.string().nullable(),
        volatility: z.string().nullable(),
        claimTitle: z.string().nullable(),
        claimAttribute: z.string().nullable(),
        normalizedScalar: MemoryNormalizedScalarSchema.nullable(),
        lifecycleState: z.enum(MEMORY_LIFECYCLE_STATES),
        reviewState: z.string().nullable(),
        retractionReason: z.string().nullable(),
        supersededBy: z.string().nullable(),
        validFrom: z.string().nullable(),
        validTo: z.string().nullable(),
        lastAccessedAt: z.string().nullable(),
        accessCount: z.number().nullable(),
    })
    .strict();

export type MemoryEntrySystem = z.infer<typeof MemoryEntrySystemSchema>;

/** An entry whose writer claimed nothing and which nothing has replaced. */
export const EMPTY_MEMORY_ENTRY_SYSTEM: MemoryEntrySystem = Object.freeze({
    sourceKind: null,
    trustTier: null,
    confidence: null,
    importance: null,
    observedAt: null,
    contentUpdatedAt: null,
    volatility: null,
    claimTitle: null,
    claimAttribute: null,
    normalizedScalar: null,
    lifecycleState: 'active',
    reviewState: null,
    retractionReason: null,
    supersededBy: null,
    validFrom: null,
    validTo: null,
    lastAccessedAt: null,
    accessCount: null,
});

export const MemoryNodeSchema = z
    .object({
        entity: z.string().min(1),
        id: z.string().min(1),
        version: z.number().int().positive(),
        system: MemoryEntrySystemSchema,
        data: MemoryJsonObjectSchema,
        createdAt: z.string(),
        updatedAt: z.string(),
    })
    .strict();

export type MemoryNode = z.infer<typeof MemoryNodeSchema>;

export const MEMORY_SAVE_ACTIONS = ['created', 'found', 'updated', 'resurrected'] as const;

export const MemorySaveResultSchema = MemoryNodeSchema.extend({
    /**
     * What the write did. An entity with an `identity` converges on one entry, so
     * the caller must be able to tell a new entry from an updated one.
     */
    action: z.enum(MEMORY_SAVE_ACTIONS),
}).strict();

export type MemorySaveResult = z.infer<typeof MemorySaveResultSchema>;

export const MemorySearchHitSchema = MemoryNodeSchema.extend({
    score: z.number(),
    snippet: z.string().optional(),
}).strict();

export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const MemoryEdgeSchema = z
    .object({
        relation: z.string().min(1),
        id: z.string().min(1),
        from: MemoryNodeRefSchema,
        to: MemoryNodeRefSchema,
        data: MemoryJsonObjectSchema,
    })
    .strict();

export type MemoryEdge = z.infer<typeof MemoryEdgeSchema>;

/**
 * What forgetting does.
 *
 * `invalidate` closes the entry's validity window: it stops being found by any
 * read — `find`, `getById` and `search.fulltext` all drop an expired row — but
 * the row survives, so an `asOf` read still shows what memory held at the time
 * and nothing that referenced it dangles. `erase` hard-deletes the active graph
 * row; recorded history and external
 * backups have their own retention and are not purged by this operation.
 */
export const MEMORY_FORGET_MODES = ['invalidate', 'erase'] as const;

export const MemoryForgetModeSchema = z.enum(MEMORY_FORGET_MODES);

export type MemoryForgetMode = z.infer<typeof MemoryForgetModeSchema>;

export class MemoryUnavailableError extends Error {
    readonly code = 'memory_unavailable' as const;

    constructor(reason: string) {
        super(`Agent memory is unavailable: ${reason}`);
        this.name = 'MemoryUnavailableError';
    }
}

export const MemoryRequestFailureReasonSchema = z.enum([
    'invalid_request', 'publication_request', 'candidate_contract', 'entity_payload',
    'relation_payload', 'entity_identity', 'relation_constraint', 'sensitive_content',
    'missing_target', 'claim_metadata', 'node_mutation', 'evidence_materialization',
    'candidate_relation', 'version_conflict', 'duplicate_target', 'duplicate_identity',
    'evidence_target', 'intent',
]);
export type MemoryRequestFailureReason = z.infer<typeof MemoryRequestFailureReasonSchema>;

export class MemoryRequestError extends Error {
    readonly code = 'memory_request_invalid' as const;
    readonly reason: MemoryRequestFailureReason;

    constructor(message: string, reason: MemoryRequestFailureReason = 'invalid_request') {
        super(message);
        this.name = 'MemoryRequestError';
        this.reason = MemoryRequestFailureReasonSchema.parse(reason);
    }
}

export class MemoryHistoryUnavailableError extends Error {
    readonly code = 'memory_history_unavailable' as const;

    constructor() {
        super('Recorded-time memory recall requires memory.history.enabled.');
        this.name = 'MemoryHistoryUnavailableError';
    }
}

export class MemoryAccessDeniedError extends Error {
    readonly code = 'memory_access_denied' as const;

    constructor(message: string) {
        super(message);
        this.name = 'MemoryAccessDeniedError';
    }
}
