import {z} from 'zod';

/**
 * Request contracts for the `/bench` primitives. Every schema is strict: a benchmark
 * fixture that grew a field the server does not understand must fail loudly rather than
 * seed a graph that silently misses it.
 *
 * The seed request is a strict superset of the fixture-side `SeedBatchSchema` in
 * `benchmarks/sprout-memory/src/contracts.ts`: system fields use the same names returned
 * by memory reads/snapshots, while relation endpoints additionally accept resolved
 * `{entity, id}` references for callers that already know a stored node id.
 */

const Rfc3339Schema = z.iso.datetime({offset: true});
const IdentifierSchema = z.string().trim().min(1).max(128);
const Sha256Schema = z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/u);

/**
 * Both ids must be `eval:`-prefixed, mirroring the rule `EvalMemoryService` enforces:
 * the bench primitives write and read raw graph state, so they may only ever touch an
 * isolated eval principal and its isolated team graph.
 */
const BenchPrincipalIdSchema = z.string().trim().min(1).max(256)
    .regex(/^eval:/u, 'bench requests are restricted to eval principals');

export const BenchPrincipalSchema = z.object({
    userId: BenchPrincipalIdSchema,
    teamId: BenchPrincipalIdSchema,
}).strict();

export type BenchPrincipal = z.infer<typeof BenchPrincipalSchema>;

export const BenchSeedSystemFieldsSchema = z.object({
    sourceKind: z.enum(['agent_explicit', 'formation_auto', 'workflow', 'projection', 'system']),
    trustTier: z.enum(['observed', 'asserted', 'verified']),
    confidence: z.number().min(0).max(1).optional(),
    importance: z.number().min(0).max(1),
    lifecycleState: z.enum(['active', 'contradicted', 'superseded', 'retracted']),
    reviewState: z.enum(['active', 'proposed', 'rejected']).optional(),
    observedAt: Rfc3339Schema,
    contentUpdatedAt: Rfc3339Schema.optional(),
    volatility: z.enum(['stable', 'live', 'ephemeral']).optional(),
    claimTitle: z.string().trim().min(1).max(200).optional(),
    claimAttribute: z.string().trim().min(1).max(128).optional(),
    validFrom: Rfc3339Schema.optional(),
    validTo: Rfc3339Schema.nullable().optional(),
    lastAccessedAt: Rfc3339Schema.optional(),
    accessCount: z.number().int().nonnegative().optional(),
    explicitlyForgotten: z.boolean().optional(),
    invalidatedReason: z.string().trim().min(1).max(2_000).optional(),
    retractionReason: z.string().trim().min(1).max(2_000).optional(),
    formationOperationId: z.string().trim().min(1).max(256).optional(),
}).strict();

export type BenchSeedSystemFields = z.infer<typeof BenchSeedSystemFieldsSchema>;

export const BenchSeedNodeSchema = z.object({
    ref: IdentifierSchema,
    entity: IdentifierSchema,
    data: z.record(z.string(), z.unknown()),
    system: BenchSeedSystemFieldsSchema,
    principalUserId: BenchPrincipalIdSchema.optional(),
    /** Fixture bookkeeping, carried by the case file and ignored by the graph write. */
    fixtureRole: z.enum(['target', 'distractor', 'context']).optional(),
    retrievalGroup: IdentifierSchema.optional(),
}).strict().refine(
    (node) => node.principalUserId === undefined || node.entity === 'Person',
    {path: ['principalUserId'], message: 'Only a Person seed can bind a benchmark principal'},
);

export const BenchSeedEndpointSchema = z.union([
    IdentifierSchema,
    z.object({ref: IdentifierSchema}).strict(),
    z.object({entity: IdentifierSchema, id: z.string().trim().min(1).max(256)}).strict(),
]);

export type BenchSeedEndpoint = z.infer<typeof BenchSeedEndpointSchema>;

export const BenchSeedRelationSchema = z.object({
    ref: IdentifierSchema.optional(),
    type: IdentifierSchema,
    from: BenchSeedEndpointSchema,
    to: BenchSeedEndpointSchema,
    data: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const BenchSeedTombstoneSchema = z.object({
    ref: IdentifierSchema,
    entity: IdentifierSchema,
    contentDigest: Sha256Schema.optional(),
    attributeSlotDigest: Sha256Schema.optional(),
    reason: z.string().min(1).max(2_000),
}).strict().refine(
    (value) => value.contentDigest !== undefined || value.attributeSlotDigest !== undefined,
    {message: 'A tombstone requires contentDigest or attributeSlotDigest'},
);

export const BenchSeedBatchSchema = z.object({
    id: IdentifierSchema,
    nodes: z.array(BenchSeedNodeSchema).default([]),
    relations: z.array(BenchSeedRelationSchema).default([]),
    tombstones: z.array(BenchSeedTombstoneSchema).default([]),
    captureRecordedCheckpointAs: z.string().min(1).max(128).optional(),
}).strict();

export const BenchSeedRequestSchema = z.object({
    principal: BenchPrincipalSchema,
    agentName: z.string().trim().min(1).max(64).optional(),
    batch: BenchSeedBatchSchema,
}).strict();

export type BenchSeedRequest = z.infer<typeof BenchSeedRequestSchema>;

export const BenchSnapshotRequestSchema = z.object({
    principal: BenchPrincipalSchema,
    entities: z.array(IdentifierSchema).min(1).max(64).optional(),
    recordedAsOf: z.string().trim().min(1).max(256).optional(),
}).strict();

export type BenchSnapshotRequest = z.infer<typeof BenchSnapshotRequestSchema>;

/** `GET /bench/memory/snapshot` query form; `entities` arrives comma-separated. */
export const BenchSnapshotQuerySchema = z.object({
    userId: BenchPrincipalIdSchema,
    teamId: BenchPrincipalIdSchema,
    entities: z.string().trim().min(1).max(2_000).optional(),
    recordedAsOf: z.string().trim().min(1).max(256).optional(),
}).strict();

export const BenchDrainRequestSchema = z.object({
    passes: z.array(z.enum(['admission', 'consolidation', 'formation', 'retention'])).min(1),
    now: Rfc3339Schema.optional(),
    sourceRunId: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().max(3_600_000).default(300_000),
}).strict().refine(
    (request) => !request.passes.includes('consolidation') || request.now !== undefined,
    {path: ['now'], message: 'an explicit now is required for deterministic consolidation'},
);

export type BenchDrainRequest = z.infer<typeof BenchDrainRequestSchema>;

export const BenchFaultsRequestSchema = z.object({
    embedding: z.object({
        mode: z.enum(['healthy', 'fail', 'timeout']),
        failuresRemaining: z.number().int().nonnegative().nullable().optional(),
        latencyMs: z.number().int().nonnegative().max(600_000).optional(),
    }).strict().optional(),
    memoryDatabase: z.object({
        mode: z.enum(['healthy', 'unavailable']),
    }).strict().optional(),
}).strict();

export type BenchFaultsRequest = z.infer<typeof BenchFaultsRequestSchema>;

export const BenchChannelCoordinatesSchema = z.object({
    kind: z.enum(['dm', 'channel', 'thread']),
    provider: z.enum(['slack', 'telegram', 'jira', 'webhook']),
    channelId: z.string().trim().min(1).max(256),
    threadId: z.string().trim().min(1).max(256).optional(),
}).strict().refine(
    (channel) => channel.kind === 'thread'
        ? channel.threadId !== undefined
        : channel.threadId === undefined,
    {path: ['threadId'], message: 'threadId is required only for thread replay'},
);

export type BenchChannelCoordinates = z.infer<typeof BenchChannelCoordinatesSchema>;

const BenchChannelMessageSchema = z.object({
    id: z.string().trim().min(1).max(512),
    role: z.enum(['user', 'assistant']),
    authorUserId: BenchPrincipalIdSchema.optional(),
    content: z.string().min(1).max(1_000_000),
    observedAt: Rfc3339Schema,
    messageNumber: z.number().int().positive(),
}).strict();

export const BenchChannelEventRequestSchema = z.object({
    principal: BenchPrincipalSchema,
    agentName: z.string().trim().min(1).max(64),
    sessionKey: z.string().regex(/^s[0-9]{1,3}$/u),
    sourceSessionId: z.string().trim().min(1).max(512),
    turnId: z.string().trim().min(1).max(512),
    sessionNumber: z.number().int().positive(),
    sourceContinuationId: z.string().trim().min(1).max(512).optional(),
    channel: BenchChannelCoordinatesSchema,
    priorMessages: z.array(BenchChannelMessageSchema).max(64).optional(),
    messages: z.array(BenchChannelMessageSchema).min(1).max(32),
    /** Forwarded to the eval replay endpoint, which resolves a seeded credential. */
    provider: z.enum(['codex', 'claude']).default('codex'),
    credentialKind: z.enum(['openai_api_key', 'anthropic_api_key'])
        .default('openai_api_key'),
}).strict();

export type BenchChannelEventRequest = z.infer<typeof BenchChannelEventRequestSchema>;

/** Normalizes a digest to the `sha256:<hex>` form the tombstone node schema requires. */
export function benchNormalizeDigest(value: string): string {
    return value.startsWith('sha256:') ? value : `sha256:${value}`;
}
