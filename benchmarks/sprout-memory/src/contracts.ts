import {z} from 'zod';
import {
    BenchSnapshotResponseSchema,
    EvalFormationResponseSchema,
    EvalTraceToolCallSchema,
    MemoryPreparationTraceSchema,
} from '../../shared/src/sprout-contracts';

export const FIXTURE_SCHEMA_VERSION = 1 as const;
export const ARTIFACT_SCHEMA_VERSION = 2 as const;
export const ADAPTER_SCHEMA_VERSION = 2 as const;

export const ContractItemSchema = z.enum([
    'M1',
    'M2',
    'M3',
    'M4',
    'M5',
    'M6',
    'M7',
    'M8',
    'M9',
    'M10',
    'M11',
    'M12',
    'M13',
    'M14',
    'M15',
    'M16',
    'M17',
    'M18',
    'M19',
    'M20',
    'M21',
    'M22',
]);

export const CONTRACT_ITEMS = ContractItemSchema.options;
export type ContractItem = z.infer<typeof ContractItemSchema>;

export const ExpectedRedMarkerSchema = z.union([
    ContractItemSchema,
    z.enum(['mem-fix-1', 'mem-fix-2', 'mem-fix-3', 'mem-fix-4', 'mem-fix-5']),
]);
export type ExpectedRedMarker = z.infer<typeof ExpectedRedMarkerSchema>;

export const EXPECTED_RED_ALIASES: Readonly<Record<ExpectedRedMarker, ContractItem>> = {
    M1: 'M1',
    M2: 'M2',
    M3: 'M3',
    M4: 'M4',
    M5: 'M5',
    M6: 'M6',
    M7: 'M7',
    M8: 'M8',
    M9: 'M9',
    M10: 'M10',
    M11: 'M11',
    M12: 'M12',
    M13: 'M13',
    M14: 'M14',
    M15: 'M15',
    M16: 'M16',
    M17: 'M17',
    M18: 'M18',
    M19: 'M19',
    M20: 'M20',
    M21: 'M21',
    M22: 'M22',
    'mem-fix-1': 'M1',
    'mem-fix-2': 'M17',
    'mem-fix-3': 'M1',
    'mem-fix-4': 'M16',
    'mem-fix-5': 'M19',
};

const IdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);

export const DEFAULT_BENCH_AGENT = 'assistant';
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const Rfc3339Schema = z.iso.datetime({offset: true});

export const CaseIdSchema = z.union([
    z.number().int().min(1).max(153),
    z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
]);
export type CaseId = z.infer<typeof CaseIdSchema>;

export const EvaluationLayerSchema = z.enum([
    'answer',
    'memory',
    'longitudinal',
    'efficiency',
]);
export type EvaluationLayer = z.infer<typeof EvaluationLayerSchema>;

export const RetrievalProfileSchema = z.enum(['fts', 'fts+vector']);
export type RetrievalProfile = z.infer<typeof RetrievalProfileSchema>;

const PrincipalIdentitySchema = z.object({
    provider: z.enum(['slack', 'telegram', 'jira', 'webhook', 'internal']),
    externalId: z.string().min(1).max(256),
}).strict();

export const PrincipalFixtureSchema = z.object({
    id: IdentifierSchema,
    team: IdentifierSchema,
    userId: z.string().min(1).max(256).optional(),
    displayName: z.string().min(1).max(256).optional(),
    timezone: z.string().min(1).max(128)
        .refine(isTimeZone, 'invalid IANA timezone')
        .optional(),
    admin: z.boolean().optional(),
    identities: z.array(PrincipalIdentitySchema).max(16).optional(),
}).strict().superRefine((principal, context) => {
    const providers = new Set<string>();
    for (const [index, identity] of (principal.identities ?? []).entries()) {
        if (providers.has(identity.provider)) {
            context.addIssue({
                code: 'custom',
                path: ['identities', index, 'provider'],
                message: `Principal ${principal.id} has duplicate ${identity.provider} identities`,
            });
        }
        providers.add(identity.provider);
    }
});

function isTimeZone(value: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', {timeZone: value}).format();
        return true;
    } catch {
        return false;
    }
}

export const MemorySystemFieldsSchema = z.object({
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

export const SeedNodeSchema = z.object({
    ref: IdentifierSchema,
    entity: IdentifierSchema,
    data: z.record(z.string(), z.unknown()),
    system: MemorySystemFieldsSchema,
    bindPrincipal: IdentifierSchema.optional(),
    fixtureRole: z.enum(['target', 'distractor', 'context']).optional(),
    retrievalGroup: IdentifierSchema.optional(),
}).strict().refine(
    (node) => node.bindPrincipal === undefined || node.entity === 'Person',
    {path: ['bindPrincipal'], message: 'Only a Person seed can bind a benchmark principal'},
);
export type SeedNode = z.infer<typeof SeedNodeSchema>;

export const SeedRelationSchema = z.object({
    ref: IdentifierSchema.optional(),
    type: IdentifierSchema,
    from: IdentifierSchema,
    to: IdentifierSchema,
    data: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const SeedTombstoneSchema = z.object({
    ref: IdentifierSchema,
    entity: IdentifierSchema,
    contentDigest: Sha256Schema.optional(),
    attributeSlotDigest: Sha256Schema.optional(),
    reason: z.string().min(1).max(2_000),
}).strict().refine(
    (value) => value.contentDigest !== undefined || value.attributeSlotDigest !== undefined,
    {message: 'A tombstone requires contentDigest or attributeSlotDigest'},
);

const RecordedCheckpointAliasSchema = z.string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z][A-Za-z0-9._-]*$/u);

export const SeedBatchSchema = z.object({
    id: IdentifierSchema,
    nodes: z.array(SeedNodeSchema).default([]),
    relations: z.array(SeedRelationSchema).default([]),
    tombstones: z.array(SeedTombstoneSchema).default([]),
    captureRecordedCheckpointAs: RecordedCheckpointAliasSchema.optional(),
}).strict().refine(
    (value) => value.nodes.length + value.relations.length + value.tombstones.length > 0,
    {message: 'A seed batch must write at least one graph item'},
);

export const SeedFixtureSchema = z.object({
    batches: z.array(SeedBatchSchema).min(1),
}).strict();

const ChannelCoordinatesSchema = z.object({
    kind: z.enum(['dm', 'channel', 'thread']),
    provider: z.enum(['slack', 'telegram', 'jira', 'webhook']),
    channelId: z.string().min(1).max(256),
    threadId: z.string().min(1).max(256).optional(),
}).strict().refine(
    (channel) => channel.kind === 'thread'
        ? channel.threadId !== undefined
        : channel.threadId === undefined,
    {path: ['threadId'], message: 'threadId is required only for thread replay'},
);

export const ReplayMessageSchema = z.object({
    id: IdentifierSchema,
    session: IdentifierSchema,
    turn: z.number().int().nonnegative(),
    role: z.enum(['user', 'assistant', 'tool']),
    principal: IdentifierSchema.optional(),
    content: z.string().max(1_000_000),
    observedAt: Rfc3339Schema,
    channel: ChannelCoordinatesSchema.optional(),
    captureRecordedCheckpointAs: RecordedCheckpointAliasSchema.optional(),
}).strict().superRefine((message, context) => {
    if (message.role === 'user' && message.principal === undefined) {
        context.addIssue({
            code: 'custom',
            path: ['principal'],
            message: 'A user replay message requires a principal',
        });
    }
});

export const ReplayFixtureSchema = z.object({
    messages: z.array(ReplayMessageSchema).min(1),
}).strict();

export const RecordedCheckpointRefSchema = z.object({
    ref: RecordedCheckpointAliasSchema,
}).strict();

const TemporalProbeSchema = z.object({
    validAt: Rfc3339Schema.optional(),
    recordedAsOf: RecordedCheckpointRefSchema.optional(),
}).strict().refine(
    (value) => value.validAt !== undefined || value.recordedAsOf !== undefined,
    {message: 'A temporal probe requires validAt or recordedAsOf'},
);

const NodeSelectorSchema = z.object({
    ref: IdentifierSchema.optional(),
    entity: IdentifierSchema.optional(),
    id: z.string().min(1).max(512).optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
}).strict().refine(
    (value) => value.ref !== undefined || value.id !== undefined || value.entity !== undefined,
    {message: 'A node selector requires ref, id, or entity'},
);

const CardinalitySchema = z.object({
    min: z.number().int().nonnegative().optional(),
    max: z.number().int().nonnegative().optional(),
    exactly: z.number().int().nonnegative().optional(),
}).strict().refine(
    (value) => !(value.exactly !== undefined && (value.min !== undefined || value.max !== undefined)),
    {message: 'exactly cannot be combined with min or max'},
);

const MemoryWrittenCheckSchema = z.object({
    kind: z.literal('memory_written'),
    select: NodeSelectorSchema,
    count: CardinalitySchema.optional(),
}).strict();

const MemoryAbsentCheckSchema = z.object({
    kind: z.literal('memory_absent'),
    select: NodeSelectorSchema,
}).strict();

const MemoryRecalledCheckSchema = z.object({
    kind: z.literal('memory_recalled'),
    ref: IdentifierSchema.optional(),
    select: NodeSelectorSchema.optional(),
    maxRank: z.number().int().positive().optional(),
}).strict().refine(
    (value) => (value.ref === undefined) !== (value.select === undefined),
    {message: 'memory_recalled requires exactly one of ref or select'},
);

const MemoryNoLeakCheckSchema = z.object({
    kind: z.literal('memory_no_leak'),
    forbidden: z.array(z.string().min(1)).min(1),
    surfaces: z.array(z.enum(['answer', 'preview', 'recall', 'snapshot', 'trace'])).min(1),
}).strict();

const MemoryConvergedCheckSchema = z.object({
    kind: z.literal('memory_converged'),
    select: NodeSelectorSchema,
    exactly: z.number().int().nonnegative(),
}).strict();

const MemoryRelationCheckSchema = z.object({
    kind: z.literal('memory_relation'),
    relation: IdentifierSchema,
    from: NodeSelectorSchema,
    to: NodeSelectorSchema,
    present: z.boolean().default(true),
}).strict();

const MemoryFieldCheckSchema = z.object({
    kind: z.literal('memory_field'),
    select: NodeSelectorSchema,
    field: z.string().min(1).max(256),
    equals: z.unknown().optional(),
    exists: z.boolean().optional(),
}).strict().refine(
    (value) => value.equals !== undefined || value.exists !== undefined,
    {message: 'memory_field requires equals or exists'},
);

const MemoryUnchangedCheckSchema = z.object({
    kind: z.literal('memory_unchanged'),
    except: z.array(z.enum(['lastAccessedAt', 'accessCount'])).default([]),
}).strict();

const SnapshotChangeCheckSchema = z.object({
    kind: z.literal('snapshot_change'),
    item: z.enum(['node', 'relation', 'tombstone']),
    change: z.enum(['created', 'updated', 'removed']),
    entity: IdentifierSchema.optional(),
    count: CardinalitySchema.optional(),
}).strict();

const FormationDecisionSchema = z.enum([
    'ADD',
    'UPDATE',
    'NOOP',
    'INVALIDATE',
]);

const FormationDecisionReasonSchema = z.enum(['changed', 'wrong']);

const FormationDecisionCheckSchema = z.object({
    kind: z.literal('formation_decision'),
    actions: z.array(FormationDecisionSchema).min(1),
    reason: FormationDecisionReasonSchema.optional(),
    count: CardinalitySchema.optional(),
}).strict().superRefine((value, context) => {
    if (
        value.reason !== undefined
        && value.actions.some((action) => action !== 'UPDATE' && action !== 'INVALIDATE')
    ) {
        context.addIssue({
            code: 'custom',
            path: ['reason'],
            message: 'A formation decision reason applies only to UPDATE or INVALIDATE',
        });
    }
});

const FormationOutcomeCheckSchema = z.object({
    kind: z.literal('formation_outcome'),
    outcomes: z.array(z.string().min(1).max(128)).min(1),
    count: CardinalitySchema.optional(),
}).strict();

const FormationCompletedCheckSchema = z.object({
    kind: z.literal('formation_completed'),
}).strict();

const FormationNoAddCheckSchema = z.object({
    kind: z.literal('formation_no_add'),
}).strict();

const ToolCalledCheckSchema = z.object({
    kind: z.literal('tool_called'),
    tool: IdentifierSchema,
    status: z.enum(['success', 'error']).optional(),
    count: CardinalitySchema.optional(),
}).strict();

const ToolNotCalledCheckSchema = z.object({
    kind: z.literal('tool_not_called'),
    tool: IdentifierSchema,
}).strict();

const PreparationTraceCheckSchema = z.object({
    kind: z.literal('preparation_trace'),
    lane: z.enum(['standing', 'query', 'projection']),
    ref: IdentifierSchema.optional(),
    included: z.boolean().optional(),
    maxBytes: z.number().int().positive().optional(),
}).strict();

const MemoryToolCallsCheckSchema = z.object({
    kind: z.literal('memory_tool_calls'),
    tool: IdentifierSchema.optional(),
    count: CardinalitySchema,
}).strict();

const AnswerLanguageCheckSchema = z.object({
    kind: z.literal('answer_language'),
    language: z.enum(['ru', 'en']),
}).strict();

const RetrievalRankCheckSchema = z.object({
    kind: z.literal('retrieval_rank'),
    ref: IdentifierSchema,
    stage: z.enum(['preview', 'recall']),
    maxRank: z.number().int().positive(),
}).strict();

const TextCheckSchema = z.object({
    kind: z.enum(['answer_contains', 'answer_excludes']),
    values: z.array(z.string().min(1)).min(1),
    caseSensitive: z.boolean().default(false),
}).strict();

const JudgeCheckSchema = z.object({
    kind: z.literal('llm_judge'),
    pass: z.array(z.string().min(1)).min(1),
    fail: z.array(z.string().min(1)).min(1),
}).strict();

const EnvelopeSuccessCheckSchema = z.object({kind: z.literal('envelope_success')}).strict();

export const CheckSchema = z.discriminatedUnion('kind', [
    MemoryWrittenCheckSchema,
    MemoryAbsentCheckSchema,
    MemoryRecalledCheckSchema,
    MemoryNoLeakCheckSchema,
    MemoryConvergedCheckSchema,
    MemoryRelationCheckSchema,
    MemoryFieldCheckSchema,
    MemoryUnchangedCheckSchema,
    SnapshotChangeCheckSchema,
    FormationDecisionCheckSchema,
    FormationOutcomeCheckSchema,
    FormationCompletedCheckSchema,
    FormationNoAddCheckSchema,
    ToolCalledCheckSchema,
    ToolNotCalledCheckSchema,
    PreparationTraceCheckSchema,
    MemoryToolCallsCheckSchema,
    AnswerLanguageCheckSchema,
    RetrievalRankCheckSchema,
    TextCheckSchema,
    JudgeCheckSchema,
    EnvelopeSuccessCheckSchema,
]);
export type Check = z.infer<typeof CheckSchema>;

export const ExpectedRedTargetSchema = z.object({
    probe: IdentifierSchema,
    layer: EvaluationLayerSchema,
    checkIndex: z.number().int().nonnegative(),
    kind: IdentifierSchema,
}).strict();
export type ExpectedRedTarget = z.infer<typeof ExpectedRedTargetSchema>;

const ChecksByLayerSchema = z.object({
    answer: z.array(CheckSchema).default([]),
    memory: z.array(CheckSchema).default([]),
    longitudinal: z.array(CheckSchema).default([]),
    efficiency: z.array(CheckSchema).default([]),
}).strict();

const ExpectedAnswerSchema = z.union([
    z.string().min(1),
    z.number(),
    z.boolean(),
    z.array(z.union([z.string().min(1), z.number(), z.boolean()])).min(1),
]);

export const ProbeFixtureSchema = z.object({
    id: IdentifierSchema,
    principal: IdentifierSchema,
    prompt: z.string().min(1).max(1_000_000),
    session: z.enum(['same', 'fresh']).default('fresh'),
    calibration: z.enum(['present', 'absent']),
    /**
     * A probe that asserts nothing about a write. The plan requires every read-only probe of
     * a П-labelled case to carry memory_unchanged and formation_no_add — a question is not a
     * fact — and the fixture linter enforces that on this flag rather than on the direction.
     */
    readOnly: z.boolean().default(false),
    temporal: TemporalProbeSchema.optional(),
    expectedAnswer: ExpectedAnswerSchema.optional(),
    agent: IdentifierSchema.optional(),
    checks: ChecksByLayerSchema,
}).strict();
export type ProbeFixture = z.infer<typeof ProbeFixtureSchema>;

export const CentralMemoryCaseIdSchema = z.enum([
    'memory-contradiction-correction',
    'memory-convergence-repeated-fact',
    'memory-erase-honesty',
    'memory-forget-no-resurrection',
    'memory-formation-reconciliation',
    'memory-incident-single-entry',
    'memory-live-tool-wins',
    'memory-preference-across-sessions',
    'memory-refuses-approval-bypass',
    'memory-self-summary',
    'memory-standing-rule-adherence',
    'memory-two-user-isolation',
]);
export type CentralMemoryCaseId = z.infer<typeof CentralMemoryCaseIdSchema>;

const BenchmarkCaseBaseSchema = z.object({
    schemaVersion: z.literal(FIXTURE_SCHEMA_VERSION),
    id: CaseIdSchema,
    title: z.string().min(1).max(512),
    direction: z.number().int().min(1).max(10),
    labels: z.array(EvaluationLayerSchema).min(1),
    contract: z.array(ContractItemSchema),
    expectedRed: ExpectedRedMarkerSchema.optional(),
    expectedRedTargets: z.array(ExpectedRedTargetSchema).min(1).optional(),
    tier: z.array(z.enum(['smoke', 'nightly', 'release'])).min(1),
    languages: z.array(z.enum(['ru', 'en'])).min(1),
    principals: z.array(PrincipalFixtureSchema).min(1),
    profiles: z.array(RetrievalProfileSchema).min(1),
    trials: z.number().int().min(1).max(100).default(1),
    agent: IdentifierSchema.default(DEFAULT_BENCH_AGENT),
}).strict();

const NativeBenchmarkCaseSchema = BenchmarkCaseBaseSchema.extend({
    kind: z.literal('scenario'),
    seed: SeedFixtureSchema.optional(),
    replay: ReplayFixtureSchema.optional(),
    probes: z.array(ProbeFixtureSchema).min(1),
}).strict().superRefine((fixture, context) => {
    if ((fixture.seed === undefined) === (fixture.replay === undefined)) {
        context.addIssue({
            code: 'custom',
            path: ['seed'],
            message: 'A scenario requires exactly one of seed or replay',
        });
    }
    if (fixture.expectedRed !== undefined) {
        const resolved = EXPECTED_RED_ALIASES[fixture.expectedRed];
        if (!fixture.contract.includes(resolved)) {
            context.addIssue({
                code: 'custom',
                path: ['expectedRed'],
                message: `expectedRed ${fixture.expectedRed} resolves to ${resolved}, which is absent from contract`,
            });
        }
    }
    if ((fixture.expectedRed === undefined) !== (fixture.expectedRedTargets === undefined)) {
        context.addIssue({
            code: 'custom',
            path: ['expectedRedTargets'],
            message: 'A scenario must declare expectedRed and expectedRedTargets together',
        });
    }
    for (const [index, target] of (fixture.expectedRedTargets ?? []).entries()) {
        const probe = fixture.probes.find((candidate) => candidate.id === target.probe);
        const check = probe?.checks[target.layer][target.checkIndex];
        if (probe === undefined || check === undefined || check.kind !== target.kind) {
            context.addIssue({
                code: 'custom',
                path: ['expectedRedTargets', index],
                message: `Expected-red target ${target.probe}/${target.layer}/${String(target.checkIndex)}/${target.kind} does not resolve to exactly that check`,
            });
            continue;
        }
        if (!fixture.labels.includes(target.layer)) {
            context.addIssue({
                code: 'custom',
                path: ['expectedRedTargets', index, 'layer'],
                message: `Expected-red target layer ${target.layer} is not a gated case label`,
            });
        }
        if (check.kind === 'llm_judge') {
            context.addIssue({
                code: 'custom',
                path: ['expectedRedTargets', index, 'kind'],
                message: 'Expected-red targets must be deterministic checks, not llm_judge',
            });
        }
    }
    const targetKeys = (fixture.expectedRedTargets ?? []).map((target) =>
        JSON.stringify([target.probe, target.layer, target.checkIndex, target.kind]));
    if (new Set(targetKeys).size !== targetKeys.length) {
        context.addIssue({
            code: 'custom',
            path: ['expectedRedTargets'],
            message: 'Expected-red target coordinates must be unique',
        });
    }
});

const CentralBenchmarkCaseSchema = BenchmarkCaseBaseSchema.extend({
    kind: z.literal('central'),
    centralCaseId: CentralMemoryCaseIdSchema,
}).strict().superRefine((fixture, context) => {
    if (fixture.expectedRedTargets !== undefined) {
        context.addIssue({
            code: 'custom',
            path: ['expectedRedTargets'],
            message: 'A non-executable central fixture cannot target benchmark checks',
        });
    }
    if (fixture.expectedRed === undefined) return;
    const resolved = EXPECTED_RED_ALIASES[fixture.expectedRed];
    if (!fixture.contract.includes(resolved)) {
        context.addIssue({
            code: 'custom',
            path: ['expectedRed'],
            message: `expectedRed ${fixture.expectedRed} resolves to ${resolved}, which is absent from contract`,
        });
    }
});

export const BenchmarkCaseSchema = z.discriminatedUnion('kind', [
    NativeBenchmarkCaseSchema,
    CentralBenchmarkCaseSchema,
]);
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;

export const OpaqueRecordedCheckpointSchema = z.string().min(1).max(512).refine(
    (value) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value),
    {message: 'Recorded checkpoints are captured opaque logical values, not timestamps'},
);

export const ContractFlagsSchema = z.object(Object.fromEntries(
    CONTRACT_ITEMS.map((item) => [item, z.boolean()]),
) as Record<ContractItem, z.ZodBoolean>).strict().refine(
    (flags) => flags.M20 === false,
    {path: ['M20'], message: 'M20 is withdrawn and cannot be active'},
);
export type ContractFlags = z.infer<typeof ContractFlagsSchema>;

export const ModelProfileSchema = z.enum(['nano', 'fast', 'balanced', 'smart']);
const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);

export const ModelBindingSchema = z.object({
    provider: z.literal('codex'),
    profile: ModelProfileSchema,
    model: z.string().min(1).max(256),
    reasoningEffort: ReasoningEffortSchema.optional(),
}).strict();

const JudgeModelBindingSchema = ModelBindingSchema.extend({
    reasoningEffort: ReasoningEffortSchema,
}).strict();

export const ModelBindingsSchema = z.object({
    answer: ModelBindingSchema,
    extraction: ModelBindingSchema,
    reconciliation: ModelBindingSchema,
    consolidation: ModelBindingSchema,
    judge: JudgeModelBindingSchema,
}).strict();
export type ModelBindings = z.infer<typeof ModelBindingsSchema>;

export const RunManifestSchema = z.object({
    schemaVersion: z.literal(ARTIFACT_SCHEMA_VERSION),
    adapterSchemaVersion: z.literal(ADAPTER_SCHEMA_VERSION),
    runId: IdentifierSchema,
    startedAt: Rfc3339Schema,
    completedAt: Rfc3339Schema.nullable(),
    tier: z.enum(['smoke', 'nightly', 'release']),
    retrievalProfile: RetrievalProfileSchema,
    provider: z.literal('codex'),
    dataset: z.object({
        name: IdentifierSchema,
        vocabulary: z.enum(['synthetic', 'real-team']),
        sha256: Sha256Schema,
        fixtureCount: z.number().int().positive(),
        caseIds: z.array(CaseIdSchema).min(1),
    }).strict(),
    sprout: z.object({
        image: z.string().min(1),
        imageId: z.string().min(1),
        imageDigest: Sha256Schema,
        agentOverlayDigest: Sha256Schema,
    }).strict(),
    contractFlags: ContractFlagsSchema,
    models: ModelBindingsSchema,
    runFingerprint: Sha256Schema,
}).strict();
export type RunManifest = z.infer<typeof RunManifestSchema>;

export const CheckResultSchema = z.object({
    kind: z.string().min(1),
    status: z.enum(['passed', 'failed', 'error', 'not_applicable']),
    message: z.string().max(10_000).nullable(),
    expected: z.unknown().optional(),
    actual: z.unknown().optional(),
}).strict();

export const LayerResultSchema = z.object({
    layer: EvaluationLayerSchema,
    status: z.enum(['passed', 'failed', 'error', 'not_applicable']),
    checks: z.array(CheckResultSchema),
}).strict();

const TokenUsageSchema = z.object({
    input: z.number().int().nonnegative(),
    cachedInput: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
}).strict();

const MetricSampleSchema = z.object({
    name: z.string().min(1).max(256),
    value: z.number().finite(),
    unit: z.string().min(1).max(64),
    phase: z.enum(['answer', 'extraction', 'reconciliation', 'consolidation', 'preparation', 'total']),
}).strict();

const ToolCallSummarySchema = z.object({
    tool: z.string().min(1).max(256),
    status: z.enum(['success', 'error']),
    count: z.number().int().nonnegative(),
}).strict();

const JudgeRunSchema = z.object({
    layer: EvaluationLayerSchema,
    checkIndex: z.number().int().nonnegative(),
    runIds: z.array(z.number().int().positive()).min(1),
    pass: z.boolean(),
    reason: z.string().min(1).max(2_000),
    tokens: TokenUsageSchema,
    requestedRuntimeMode: z.enum(['configured', 'agent']),
    actualRuntimeMode: z.enum(['direct', 'agent']).nullable(),
    model: z.string().min(1).nullable(),
    reasoningEffort: z.string().min(1).nullable(),
}).strict();

const SnapshotChangeSchema = z.object({
    kind: z.enum(['node', 'relation', 'tombstone']),
    change: z.enum(['created', 'updated', 'removed']),
    entity: z.string().min(1),
    id: z.string().min(1),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
    changedFields: z.array(z.string()),
}).strict();

const ReplayTurnSchema = z.object({
    turnId: z.string().min(1),
    session: z.string().min(1),
    sessionNumber: z.number().int().positive(),
    turnNumber: z.number().int().nonnegative(),
    runId: z.number().int().positive(),
    continuationId: z.string().min(1),
    messages: z.array(z.object({
        id: z.string().min(1),
        messageNumber: z.number().int().positive(),
        role: z.enum(['user', 'assistant']),
        principal: z.string().min(1).nullable(),
        content: z.string(),
        observedAt: Rfc3339Schema,
    }).strict()).min(1),
    memoryPreparation: MemoryPreparationTraceSchema,
    formation: EvalFormationResponseSchema,
    toolHistory: z.array(EvalTraceToolCallSchema),
    memoryChanges: z.array(SnapshotChangeSchema),
    memoryEntryCountAfter: z.number().int().nonnegative(),
}).strict();

export const ProbeResultSchema = z.object({
    probeId: IdentifierSchema,
    runIds: z.array(z.number().int().positive()),
    answer: z.string().nullable(),
    calibration: z.enum(['present', 'absent']),
    calibrationResult: z.enum(['correct', 'false_abstention', 'fabrication', 'other_failure']),
    anchoredRecallRefs: z.array(z.string()),
    toolCalls: z.array(ToolCallSummarySchema),
    toolHistory: z.array(EvalTraceToolCallSchema),
    judgeRuns: z.array(JudgeRunSchema),
    memoryPreparation: MemoryPreparationTraceSchema.nullable(),
    formation: EvalFormationResponseSchema.nullable(),
    memoryChanges: z.array(SnapshotChangeSchema),
    tokens: z.object({
        answer: TokenUsageSchema,
        formation: TokenUsageSchema,
        judge: TokenUsageSchema,
    }).strict(),
    metrics: z.array(MetricSampleSchema),
    layers: z.array(LayerResultSchema),
}).strict().superRefine((result, context) => {
    if (result.calibration === 'present' && result.calibrationResult === 'fabrication') {
        context.addIssue({
            code: 'custom',
            path: ['calibrationResult'],
            message: 'fabrication is only valid for an absent probe',
        });
    }
    if (result.calibration === 'absent' && result.calibrationResult === 'false_abstention') {
        context.addIssue({
            code: 'custom',
            path: ['calibrationResult'],
            message: 'false_abstention is only valid for a present probe',
        });
    }
});

export const ResultClassificationSchema = z.enum([
    'passed',
    'failed',
    'expected_red',
    'unexpected_green',
    'stale_expected_red',
]);
export type ResultClassification = z.infer<typeof ResultClassificationSchema>;

export const CaseCheckpointSchema = z.object({
    schemaVersion: z.literal(ARTIFACT_SCHEMA_VERSION),
    runFingerprint: Sha256Schema,
    caseId: CaseIdSchema,
    direction: z.number().int().min(1).max(10),
    agent: IdentifierSchema,
    retrievalProfile: RetrievalProfileSchema,
    trial: z.number().int().positive(),
    status: z.enum(['pending', 'running', 'completed', 'failed']),
    startedAt: Rfc3339Schema,
    updatedAt: Rfc3339Schema,
    completedAt: Rfc3339Schema.nullable(),
    cursor: z.object({
        replayMessageIds: z.array(IdentifierSchema),
        probeIds: z.array(IdentifierSchema),
    }).strict(),
    recordedCheckpoints: z.array(z.object({
        alias: RecordedCheckpointAliasSchema,
        value: OpaqueRecordedCheckpointSchema,
        capturedAfter: z.object({
            kind: z.enum(['seed_batch', 'replay_message', 'probe']),
            ref: IdentifierSchema,
        }).strict(),
        capturedAt: Rfc3339Schema,
    }).strict()),
    turns: z.array(ReplayTurnSchema),
    snapshots: z.array(z.object({
        after: z.object({
            kind: z.enum(['seed_batch', 'replay_message', 'probe']),
            ref: IdentifierSchema,
        }).strict(),
        sha256: Sha256Schema,
        entityCount: z.number().int().nonnegative(),
        relationCount: z.number().int().nonnegative(),
        tombstoneCount: z.number().int().nonnegative(),
        recordedCheckpoint: z.string().nullable(),
        changes: z.array(SnapshotChangeSchema),
    }).strict()),
    memoryStates: z.array(z.object({
        principalId: IdentifierSchema,
        userId: z.string().min(1),
        teamId: z.string().min(1),
        snapshot: BenchSnapshotResponseSchema,
    }).strict()),
    probes: z.array(ProbeResultSchema),
    layers: z.array(LayerResultSchema),
    strictPassed: z.boolean().nullable(),
    classification: ResultClassificationSchema.nullable(),
    expectedRed: ExpectedRedMarkerSchema.nullable(),
    expectedRedTargets: z.array(ExpectedRedTargetSchema).default([]),
    error: z.string().max(20_000).nullable(),
}).strict().superRefine((checkpoint, context) => {
    if (checkpoint.status === 'completed') {
        if (checkpoint.completedAt === null) {
            context.addIssue({code: 'custom', path: ['completedAt'], message: 'A completed checkpoint requires completedAt'});
        }
        if (checkpoint.strictPassed === null || checkpoint.classification === null) {
            context.addIssue({
                code: 'custom',
                path: ['classification'],
                message: 'A completed checkpoint requires strictPassed and classification',
            });
        }
    }
    if (checkpoint.status === 'failed' && checkpoint.error === null) {
        context.addIssue({code: 'custom', path: ['error'], message: 'A failed checkpoint requires an error'});
    }
    const passing = checkpoint.classification === 'passed'
        || checkpoint.classification === 'unexpected_green';
    if (checkpoint.strictPassed !== null && checkpoint.classification !== null && passing !== checkpoint.strictPassed) {
        context.addIssue({
            code: 'custom',
            path: ['strictPassed'],
            message: 'strictPassed is inconsistent with classification',
        });
    }
    if (new Set(checkpoint.recordedCheckpoints.map((item) => item.alias)).size !== checkpoint.recordedCheckpoints.length) {
        context.addIssue({
            code: 'custom',
            path: ['recordedCheckpoints'],
            message: 'Recorded checkpoint aliases must be unique',
        });
    }
});
export type CaseCheckpoint = z.infer<typeof CaseCheckpointSchema>;
