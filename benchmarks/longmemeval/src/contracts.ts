import {z} from 'zod';

export const DatasetNameSchema = z.enum(['oracle', 's']);
export type DatasetName = z.infer<typeof DatasetNameSchema>;

export const QuestionTypeSchema = z.enum([
    'single-session-user',
    'single-session-assistant',
    'single-session-preference',
    'temporal-reasoning',
    'knowledge-update',
    'multi-session',
]);
export type QuestionType = z.infer<typeof QuestionTypeSchema>;

const LongMemEvalTurnSchema = z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    has_answer: z.boolean().optional(),
}).strict();

export const LongMemEvalQuestionSchema = z.object({
    question_id: z.string().min(1).max(256),
    question_type: QuestionTypeSchema,
    question: z.string().min(1),
    answer: z.union([z.string(), z.number()]),
    question_date: z.string().min(1),
    haystack_dates: z.array(z.string().min(1)).max(999),
    haystack_session_ids: z.array(z.string().min(1)).max(999),
    haystack_sessions: z.array(z.array(LongMemEvalTurnSchema).min(1)).max(999),
    answer_session_ids: z.array(z.string().min(1)).max(999),
}).strict().superRefine((question, context) => {
    const sessionCount = question.haystack_sessions.length;
    if (
        question.haystack_dates.length !== sessionCount
        || question.haystack_session_ids.length !== sessionCount
    ) {
        context.addIssue({
            code: 'custom',
            message: 'haystack dates, ids, and sessions must have equal lengths',
            path: ['haystack_sessions'],
        });
    }
});

export type LongMemEvalQuestion = z.infer<typeof LongMemEvalQuestionSchema>;
export const LongMemEvalDatasetSchema = z.array(LongMemEvalQuestionSchema).min(1);

const CredentialCompatibilitySchema = z.object({
    agentName: z.literal('assistant'),
    provider: z.enum(['codex', 'claude']),
    runtimeMode: z.enum(['configured', 'agent']),
    credentialKind: z.enum(['openai_api_key', 'anthropic_api_key']),
}).strict().superRefine((value, context) => {
    const expected = value.provider === 'codex' ? 'openai_api_key' : 'anthropic_api_key';
    if (value.credentialKind !== expected) {
        context.addIssue({
            code: 'custom',
            path: ['credentialKind'],
            message: `${value.provider} requires ${expected}`,
        });
    }
});

export const BenchmarkConfigSchema = z.object({
    dataset: DatasetNameSchema,
    server: z.object({
        mode: z.literal('managed'),
        baseUrl: z.url().refine((value) => {
            const url = new URL(value);
            return url.protocol === 'http:'
                && url.hostname === '127.0.0.1'
                && url.port.length > 0
                && url.username.length === 0
                && url.password.length === 0
                && url.pathname === '/'
                && url.search.length === 0
                && url.hash.length === 0;
        }, 'managed server URL must be an unauthenticated IPv4-loopback HTTP origin with an explicit port'),
        requestTimeoutMs: z.number().int().min(1_000).max(3_600_000),
        image: z.string().trim().min(1).max(256),
    }).strict(),
    sprout: CredentialCompatibilitySchema,
    run: z.object({
        limit: z.number().int().min(1).max(500),
        offset: z.number().int().min(0).max(499),
        concurrency: z.number().int().min(1).max(8),
    }).strict(),
}).strict();

export type BenchmarkConfig = z.infer<typeof BenchmarkConfigSchema>;

export const TokenUsageSchema = z.object({
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
}).strict();

export type TokenUsage = z.infer<typeof TokenUsageSchema>;

const MemoryPreparationTraceHitSchema = z.object({
    entity: z.string(),
    id: z.string(),
    score: z.number(),
    updatedAt: z.string(),
    observedAt: z.string().nullable(),
    data: z.record(z.string(), z.unknown()),
    included: z.boolean(),
}).strict();

export const MemoryPreparationTraceSchema = z.object({
    status: z.enum(['disabled', 'skipped', 'completed', 'unavailable']),
    source: z.enum(['currentMessage', 'static']).nullable(),
    query: z.string().nullable(),
    entities: z.array(z.string()).nullable(),
    fields: z.array(z.string()),
    limit: z.number().int().positive().nullable(),
    maxBytes: z.number().int().positive().nullable(),
    hitCount: z.number().int().nonnegative(),
    includedCount: z.number().int().nonnegative(),
    omittedCount: z.number().int().nonnegative(),
    candidateBytes: z.number().int().nonnegative(),
    topicalInjectedBytes: z.number().int().nonnegative(),
    injectedBytes: z.number().int().nonnegative(),
    hits: z.array(MemoryPreparationTraceHitSchema),
    standingHitCount: z.number().int().nonnegative(),
    standingIncludedCount: z.number().int().nonnegative(),
    standingOmittedCount: z.number().int().nonnegative(),
    standingCandidateBytes: z.number().int().nonnegative(),
    standingInjectedBytes: z.number().int().nonnegative(),
    standingHits: z.array(MemoryPreparationTraceHitSchema),
    projectionHitCount: z.number().int().nonnegative(),
    projectionIncludedCount: z.number().int().nonnegative(),
    projectionOmittedCount: z.number().int().nonnegative(),
    projectionCandidateBytes: z.number().int().nonnegative(),
    projectionInjectedBytes: z.number().int().nonnegative(),
    projectionHits: z.array(MemoryPreparationTraceHitSchema),
    reason: z.string().nullable(),
}).strict().superRefine((value, context) => {
    const lanes = [
        {
            path: 'topical',
            hitCount: value.hitCount,
            includedCount: value.includedCount,
            omittedCount: value.omittedCount,
            injectedBytes: value.topicalInjectedBytes,
            hits: value.hits,
        },
        {
            path: 'standing',
            hitCount: value.standingHitCount,
            includedCount: value.standingIncludedCount,
            omittedCount: value.standingOmittedCount,
            injectedBytes: value.standingInjectedBytes,
            hits: value.standingHits,
        },
        {
            path: 'projection',
            hitCount: value.projectionHitCount,
            includedCount: value.projectionIncludedCount,
            omittedCount: value.projectionOmittedCount,
            injectedBytes: value.projectionInjectedBytes,
            hits: value.projectionHits,
        },
    ] as const;
    for (const lane of lanes) {
        const includedHits = lane.hits.filter((hit) => hit.included).length;
        if (
            lane.hitCount !== lane.hits.length
            || lane.includedCount !== includedHits
            || lane.omittedCount !== lane.hitCount - lane.includedCount
        ) {
            context.addIssue({
                code: 'custom',
                path: [`${lane.path}HitCount`],
                message: `${lane.path} preparation counts must match its complete hit audit`,
            });
        }
    }
    const injectedLanes = lanes.filter((lane) => lane.injectedBytes > 0);
    const expectedInjectedBytes = injectedLanes.reduce(
        (total, lane) => total + lane.injectedBytes,
        Math.max(0, injectedLanes.length - 1) * 2,
    );
    if (value.injectedBytes !== expectedInjectedBytes) {
        context.addIssue({
            code: 'custom',
            path: ['injectedBytes'],
            message: 'total injected bytes must exactly match the three preparation lanes',
        });
    }
});

export type MemoryPreparationTrace = z.infer<typeof MemoryPreparationTraceSchema>;

export const EvalRunResponseSchema = z.object({
    result: z.string(),
    continuationId: z.string().nullable(),
    runId: z.number().int().positive().nullable(),
    tokenUsage: TokenUsageSchema.nullable(),
    requestedRuntimeMode: z.enum(['configured', 'agent']),
    actualRuntimeMode: z.enum(['direct', 'agent']).nullable(),
    memoryPreparation: MemoryPreparationTraceSchema.optional(),
}).passthrough();

export type EvalRunResponse = z.infer<typeof EvalRunResponseSchema>;

export const EvalConversationReplayResponseSchema = z.object({
    turnId: z.string().min(1),
    runId: z.number().int().positive(),
    continuationId: z.string().min(1),
    requestedRuntimeMode: z.literal('configured'),
    actualRuntimeMode: z.literal('direct'),
    memoryPreparation: MemoryPreparationTraceSchema,
    result: z.string().min(1),
    tokenUsage: TokenUsageSchema.nullable(),
    completion: z.object({
        mode: z.enum(['importedAssistant', 'generateAssistant']),
    }).strict(),
}).strict();

export type EvalConversationReplayResponse = z.infer<
    typeof EvalConversationReplayResponseSchema
>;

export const EvalConversationAuthorsProvisionResponseSchema = z.object({
    authors: z.array(z.object({
        userId: z.string().trim().min(1).max(256).regex(/^eval:/u),
        teamId: z.string().trim().min(1).max(256).regex(/^eval(?::|$)/u),
        displayName: z.string().trim().min(1).max(256).nullable(),
        timezone: z.string().trim().min(1).max(128).nullable(),
        admin: z.boolean(),
        identities: z.array(z.object({
            provider: z.enum(['slack', 'telegram', 'jira', 'webhook', 'internal']),
            externalId: z.string().trim().min(1).max(512),
        }).strict()).max(16),
    }).strict()).min(1).max(64),
}).strict();

export type EvalConversationAuthorsProvisionResponse = z.infer<
    typeof EvalConversationAuthorsProvisionResponseSchema
>;

export const EvalTraceSchema = z.object({
    run: z.object({
        id: z.number().int().positive(),
        status: z.string(),
        model: z.string().nullable().optional(),
        reasoningEffort: z.string().nullable().optional(),
    }).passthrough(),
    toolCalls: z.array(z.object({
        id: z.number().int().positive(),
        runId: z.number().int().positive().nullable(),
        agentName: z.string(),
        toolName: z.string(),
        params: z.unknown(),
        response: z.unknown(),
        status: z.string(),
        errorType: z.string().nullable(),
        durationMs: z.number().int().nonnegative().nullable(),
        createdAt: z.string(),
    }).passthrough()),
}).passthrough();

export type EvalTrace = z.infer<typeof EvalTraceSchema>;

export const EvalMemoryEntrySchema = z.object({
    entity: z.string(),
    id: z.string(),
    system: z.looseObject({
        claimAttribute: z.string().nullable(),
    }),
    data: z.record(z.string(), z.unknown()),
    createdAt: z.string(),
    updatedAt: z.string(),
}).strict();

export type EvalMemoryEntry = z.infer<typeof EvalMemoryEntrySchema>;

export const EvalMemoryQueryResponseSchema = z.object({
    entries: z.array(EvalMemoryEntrySchema),
    entryCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
}).strict().superRefine((value, context) => {
    if (value.entryCount !== value.entries.length) {
        context.addIssue({
            code: 'custom',
            path: ['entryCount'],
            message: 'memory entry count must match the complete returned entry audit',
        });
    }
});

export type EvalMemoryQueryResponse = z.infer<typeof EvalMemoryQueryResponseSchema>;

export const FormationDecisionActionSchema = z.enum([
    'ADD',
    'UPDATE',
    'NOOP',
    'INVALIDATE',
]);

export const FormationDecisionOutcomeSchema = z.enum([
    'added',
    'updated',
    'invalidated',
    'noop',
    'blocked_foreign',
    'unknown_target',
    'unknown_claim',
]);

const FormationMutationReasonSchema = z.enum(['changed', 'wrong']);
const EvidenceRefSchema = z.string().regex(/^source:(?:m[1-9][0-9]{0,4}|r1)$/u);
const SubjectRefSchema = z.string().regex(/^subject:a[1-9][0-9]{0,4}$/u);

const EvidenceAuthorSchema = z.object({
    ref: SubjectRefSchema,
    platform: z.string().trim().min(1).max(64),
    externalId: z.string().trim().min(1).max(512),
    canonicalUserId: z.string().trim().min(1).max(256).optional(),
    displayName: z.string().trim().min(1).max(500).optional(),
    handle: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(1).max(320).optional(),
    timezone: z.string().trim().min(1).max(128).optional(),
}).strict();

const MessageEvidenceSchema = z.object({
    kind: z.literal('message'),
    ref: EvidenceRefSchema,
    sourceType: z.string().trim().min(1).max(64),
    sessionId: z.string().trim().min(1).max(512),
    messageId: z.string().trim().min(1).max(512),
    sessionNumber: z.number().int().positive(),
    messageNumber: z.number().int().positive(),
    role: z.enum(['system', 'assistant', 'user']),
    observedAt: z.iso.datetime({offset: true}).optional(),
    channelId: z.string().trim().min(1).max(512).optional(),
    threadId: z.string().trim().min(1).max(512).optional(),
    contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    author: EvidenceAuthorSchema.optional(),
}).strict();

const AgentRunEvidenceSchema = z.object({
    kind: z.literal('agent_run'),
    ref: EvidenceRefSchema,
    runId: z.string().trim().min(1).max(256),
    agentName: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(256).optional(),
    continuationId: z.string().trim().min(1).max(512).optional(),
}).strict();

export const EvalFormationEvidenceRegistrySchema = z.object({
    version: z.literal(1),
    entries: z.array(z.discriminatedUnion('kind', [
        MessageEvidenceSchema,
        AgentRunEvidenceSchema,
    ])).max(65),
}).strict();

const EvalFormationExternalEvidenceSchema = z.object({
    kind: z.string().trim().min(1).max(64),
    locator: z.string().trim().min(1).max(2_000),
    externalId: z.string().trim().min(1).max(512).optional(),
    label: z.string().trim().min(1).max(500).optional(),
}).strict();

export const EvalFormationCandidateSchema = z.object({
    ref: z.string().trim().min(1).max(128),
    entity: z.string().trim().min(1).max(64),
    evidenceRefs: z.array(EvidenceRefSchema).max(32),
    subjectRefs: z.array(SubjectRefSchema).max(16),
    externalEvidence: z.array(EvalFormationExternalEvidenceSchema).max(16),
}).strict();

export const EvalFormationDecisionSchema = z.object({
    ref: z.string().trim().min(1).max(128),
    action: FormationDecisionActionSchema,
}).strict();

const FormationRecordFields = {
    ref: z.string().trim().min(1).max(128),
    outcome: FormationDecisionOutcomeSchema,
} as const;

export const EvalFormationPublicationRecordSchema = z.discriminatedUnion('action', [
    z.object({...FormationRecordFields, action: z.literal('ADD')}).strict(),
    z.object({...FormationRecordFields, action: z.literal('NOOP')}).strict(),
    z.object({
        ...FormationRecordFields,
        action: z.literal('UPDATE'),
        reason: FormationMutationReasonSchema,
    }).strict(),
    z.object({
        ...FormationRecordFields,
        action: z.literal('INVALIDATE'),
        reason: FormationMutationReasonSchema,
    }).strict(),
]);

export const EvalFormationAdmissionSchema = z.object({
    status: z.enum(['admitted', 'deferred', 'skipped']),
    reason: z.string().nullable(),
    recordedAt: z.iso.datetime({offset: true}),
    availableAt: z.iso.datetime({offset: true}).nullable(),
}).strict();

export const EvalFormationPhaseSchema = z.object({
    phase: z.enum(['extraction', 'reconciliation', 'consolidation']),
    provider: z.string().min(1),
    model: z.string().min(1),
    tokens: z.object({
        input: z.number().int().nonnegative().nullable(),
        cachedInput: z.number().int().nonnegative().nullable(),
        output: z.number().int().nonnegative().nullable(),
    }).strict(),
    tokenUsageComplete: z.boolean(),
    modelCallCount: z.number().int().nonnegative(),
    modelCallCountComplete: z.boolean(),
    repairCount: z.number().int().min(0).max(1),
    durationMs: z.number().int().nonnegative(),
}).strict().superRefine((value, context) => {
    if (!value.modelCallCountComplete) return;
    if (value.modelCallCount === 0) {
        if (
            !value.tokenUsageComplete
            || Object.values(value.tokens).some((tokens) => tokens !== 0)
        ) {
            context.addIssue({
                code: 'custom',
                path: ['tokens'],
                message: 'an exact zero-call phase requires exact complete zero tokens',
            });
        }
    }
});

const MissingFormationResponseSchema = z.object({
    status: z.literal('missing'),
    sourceRunId: z.number().int().positive(),
    admission: EvalFormationAdmissionSchema.nullable(),
    phases: z.array(EvalFormationPhaseSchema),
}).strict();

const PresentFormationResponseSchema = z.object({
    status: z.enum(['queued', 'deferred', 'running', 'completed', 'failed']),
    jobId: z.string().uuid(),
    sourceRunId: z.number().int().positive(),
    curatorVersion: z.string().min(1),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    sourceReasoningEffort: z.string().nullable(),
    memoryDefinitionDigest: z.string().min(1),
    attempts: z.number().int().nonnegative(),
    evidenceRegistry: EvalFormationEvidenceRegistrySchema,
    candidates: z.array(EvalFormationCandidateSchema),
    decisions: z.array(EvalFormationDecisionSchema),
    records: z.array(EvalFormationPublicationRecordSchema),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    errorCode: z.string().min(1).max(128).nullable(),
    errorMessage: z.string().min(1).max(2_000).nullable(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    admission: EvalFormationAdmissionSchema.nullable(),
    phases: z.array(EvalFormationPhaseSchema),
}).strict();

export const EvalFormationResponseSchema = z.union([
    MissingFormationResponseSchema,
    PresentFormationResponseSchema,
]);

export type EvalFormationResponse = z.infer<typeof EvalFormationResponseSchema>;

const EvalFormationExactPhaseBaseSchema = z.object({
    jobId: z.string().uuid(),
    jobKind: z.enum(['turn', 'consolidation']),
    attempt: z.number().int().positive(),
    leaseEpoch: z.number().int().positive(),
    phase: z.enum(['extraction', 'reconciliation', 'consolidation']),
    provider: z.string().min(1),
    model: z.string().min(1),
    tokens: z.object({
        input: z.number().int().nonnegative().nullable(),
        cachedInput: z.number().int().nonnegative().nullable(),
        output: z.number().int().nonnegative().nullable(),
    }).strict(),
    tokenUsageComplete: z.boolean(),
    modelCallCount: z.number().int().nonnegative(),
    modelCallCountComplete: z.boolean(),
    repairCount: z.number().int().min(0).max(1),
    startedAt: z.iso.datetime({offset: true}),
});

export const EvalFormationExactPhaseSchema = z.discriminatedUnion('status', [
    EvalFormationExactPhaseBaseSchema.extend({
        status: z.literal('started'),
        finishedAt: z.null(),
        durationMs: z.null(),
        errorCode: z.null(),
    }).strict().superRefine((value, context) => {
        if (
            Object.values(value.tokens).some((tokens) => tokens !== null)
            || value.tokenUsageComplete
            || value.modelCallCount !== 0
            || value.modelCallCountComplete
            || value.repairCount !== 0
        ) {
            context.addIssue({
                code: 'custom',
                message: 'started phase telemetry must be an empty incomplete dispatch audit',
            });
        }
    }),
    EvalFormationExactPhaseBaseSchema.extend({
        status: z.literal('completed'),
        finishedAt: z.iso.datetime({offset: true}),
        durationMs: z.number().int().nonnegative(),
        errorCode: z.null(),
    }).strict().superRefine(refineTerminalFormationPhase),
    EvalFormationExactPhaseBaseSchema.extend({
        status: z.literal('failed'),
        finishedAt: z.iso.datetime({offset: true}),
        durationMs: z.number().int().nonnegative(),
        errorCode: z.string().min(1).max(128),
    }).strict().superRefine(refineTerminalFormationPhase),
]);

type ParsedExactFormationPhase = z.infer<typeof EvalFormationExactPhaseSchema>;

export function latestCompletedFormationPhasePair(
    phases: readonly ParsedExactFormationPhase[],
    attempt: number,
    primaryPhase: 'extraction' | 'consolidation',
): Readonly<{
    primary: Extract<ParsedExactFormationPhase, {status: 'completed'}>;
    reconciliation: Extract<ParsedExactFormationPhase, {status: 'completed'}>;
    reconciliationIndex: number;
}> | null {
    let latest: Readonly<{
        primary: Extract<ParsedExactFormationPhase, {status: 'completed'}>;
        reconciliation: Extract<ParsedExactFormationPhase, {status: 'completed'}>;
        reconciliationIndex: number;
    }> | null = null;
    for (const [primaryIndex, primary] of phases.entries()) {
        if (
            primary.attempt !== attempt
            || primary.phase !== primaryPhase
            || primary.status !== 'completed'
        ) continue;
        const reconciliationIndex = phases.findIndex((candidate, index) => (
            index > primaryIndex
            && candidate.attempt === attempt
            && candidate.leaseEpoch === primary.leaseEpoch
            && candidate.phase === 'reconciliation'
            && candidate.status === 'completed'
        ));
        const reconciliation = phases[reconciliationIndex];
        if (
            reconciliationIndex >= 0
            && reconciliation?.status === 'completed'
            && (
                latest === null
                || reconciliationIndex > latest.reconciliationIndex
            )
        ) {
            latest = {primary, reconciliation, reconciliationIndex};
        }
    }
    return latest;
}

const MissingFormationByJobResponseSchema = z.object({
    status: z.literal('missing'),
    jobId: z.string().uuid(),
}).strict();

export const EvalFormationByJobPresentResponseSchema = z.object({
    status: z.enum(['queued', 'deferred', 'running', 'completed', 'failed']),
    jobId: z.string().uuid(),
    jobKind: z.enum(['turn', 'consolidation']),
    sourceRunId: z.number().int().positive(),
    conversationKey: z.string().regex(/^sha256:[a-f0-9]{64}$/u).nullable(),
    sourceTurnJobIds: z.array(z.string().uuid()).max(32),
    curatorVersion: z.string().min(1),
    extractionModel: z.string().min(1),
    consolidationModel: z.string().min(1).nullable(),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    sourceReasoningEffort: z.string().nullable(),
    memoryDefinitionDigest: z.string().min(1),
    attempts: z.number().int().nonnegative(),
    leaseEpoch: z.number().int().nonnegative(),
    evidenceRegistry: EvalFormationEvidenceRegistrySchema,
    candidates: z.array(EvalFormationCandidateSchema),
    decisions: z.array(EvalFormationDecisionSchema),
    records: z.array(EvalFormationPublicationRecordSchema),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    errorCode: z.string().min(1).max(128).nullable(),
    errorMessage: z.string().min(1).max(2_000).nullable(),
    errorAt: z.iso.datetime({offset: true}).nullable(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    createdAt: z.iso.datetime({offset: true}),
    updatedAt: z.iso.datetime({offset: true}),
    admission: EvalFormationAdmissionSchema.nullable(),
    phaseAuditComplete: z.boolean(),
    phasesTruncated: z.boolean(),
    phases: z.array(EvalFormationExactPhaseSchema).max(10),
}).strict().superRefine((value, context) => {
    if (
        value.jobKind === 'consolidation'
        && (
            value.conversationKey === null
            || value.sourceTurnJobIds.length < 2
            || value.consolidationModel !== value.extractionModel
            || value.admission !== null
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['jobKind'],
            message: 'consolidation jobs require their own conversation, source turns, and model identity',
        });
    }
    if (
        value.jobKind === 'turn'
        && (
            value.sourceTurnJobIds.length !== 0
            || value.consolidationModel !== null
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['jobKind'],
            message: 'turn jobs cannot expose consolidation identity fields',
        });
    }
    if (new Set(value.sourceTurnJobIds).size !== value.sourceTurnJobIds.length) {
        context.addIssue({
            code: 'custom',
            path: ['sourceTurnJobIds'],
            message: 'source turn job ids must be unique',
        });
    }
    if (value.phaseAuditComplete && value.phasesTruncated) {
        context.addIssue({
            code: 'custom',
            path: ['phaseAuditComplete'],
            message: 'a truncated phase audit cannot be complete',
        });
    }
    if (value.phases.some((phase) => (
        phase.jobId !== value.jobId || phase.jobKind !== value.jobKind
    ))) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'every phase must belong to the exact requested job',
        });
    }
    const phaseKeys = value.phases.map((phase) => (
        `${String(phase.attempt)}\u0000${String(phase.leaseEpoch)}\u0000${phase.phase}`
    ));
    if (new Set(phaseKeys).size !== phaseKeys.length) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'exact formation phase identities must be unique',
        });
    }
    const primaryPhase = value.jobKind === 'turn' ? 'extraction' : 'consolidation';
    if (value.phases.some((phase) => (
        phase.phase !== primaryPhase && phase.phase !== 'reconciliation'
    ))) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: `phase audit contains a phase that is invalid for a ${value.jobKind} job`,
        });
    }
    if (value.phases.some((phase) => phase.attempt > value.attempts)) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'phase attempts cannot exceed the exact job attempt count',
        });
    }
    if (value.phases.some((phase) => phase.leaseEpoch > value.leaseEpoch)) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'phase lease epochs cannot exceed the terminal job lease epoch',
        });
    }
    if (value.status === 'completed') {
        const expectedFirstPhase = value.jobKind === 'turn' ? 'extraction' : 'consolidation';
        const pair = latestCompletedFormationPhasePair(
            value.phases,
            value.attempts,
            expectedFirstPhase,
        );
        const hasLaterConflictingPhase = pair !== null && value.phases
            .slice(pair.reconciliationIndex + 1)
            .some((phase) => phase.attempt === value.attempts);
        if (
            value.attempts < 1
            || value.leaseEpoch < 1
            || value.finishedAt === null
            || value.errorCode !== null
            || value.errorMessage !== null
            || !value.phaseAuditComplete
            || value.phasesTruncated
            || pair === null
            || pair.primary.model !== value.extractionModel
            || pair.reconciliation.model !== value.reconcileModel
            || hasLaterConflictingPhase
        ) {
            context.addIssue({
                code: 'custom',
                path: ['phases'],
                message: 'completed exact jobs require a complete ordered terminal phase audit for their final attempt',
            });
        }
    }
    if (
        value.status === 'failed'
        && (
            value.attempts < 1
            || value.finishedAt === null
            || (value.errorCode === null && value.errorMessage === null)
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['status'],
            message: 'failed exact jobs require terminal metadata and a bounded safe error',
        });
    }
});

export const EvalFormationByJobResponseSchema = z.union([
    MissingFormationByJobResponseSchema,
    EvalFormationByJobPresentResponseSchema,
]);

export type EvalFormationByJobResponse = z.infer<typeof EvalFormationByJobResponseSchema>;
export type EvalFormationExactPhase = z.infer<typeof EvalFormationExactPhaseSchema>;

export const EvalFormationDrainJobSchema = z.object({
    jobId: z.string().uuid(),
    sourceRunId: z.number().int().positive(),
    conversationKey: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    sourceTurnJobIds: z.array(z.string().uuid()).min(2).max(32),
    status: z.enum(['queued', 'deferred', 'running', 'completed', 'failed']),
    consolidationModel: z.string().min(1),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    attempts: z.number().int().nonnegative(),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    errorCode: z.string().min(1).max(128).nullable(),
    createdAt: z.iso.datetime({offset: true}),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
}).strict().superRefine((value, context) => {
    if (new Set(value.sourceTurnJobIds).size !== value.sourceTurnJobIds.length) {
        context.addIssue({
            code: 'custom',
            path: ['sourceTurnJobIds'],
            message: 'source turn job ids must be unique',
        });
    }
});

export const EvalFormationDrainResponseSchema = z.object({
    now: z.iso.datetime({offset: true}),
    consolidation: z.object({
        queued: z.number().int().nonnegative(),
        scanIterations: z.number().int().positive(),
    }).strict().nullable(),
    formation: z.object({
        claimed: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        iterations: z.number().int().positive(),
    }).strict().nullable(),
    jobs: z.array(EvalFormationDrainJobSchema).max(200),
    jobsTruncated: z.boolean(),
}).strict();

export type EvalFormationDrainResponse = z.infer<typeof EvalFormationDrainResponseSchema>;
export type EvalFormationDrainJob = z.infer<typeof EvalFormationDrainJobSchema>;

function refineTerminalFormationPhase(
    value: z.infer<typeof EvalFormationExactPhaseBaseSchema> & {
        status: 'completed' | 'failed';
        finishedAt: string;
        durationMs: number;
        errorCode: string | null;
    },
    context: z.RefinementCtx,
): void {
    if (
        value.tokenUsageComplete
        && Object.values(value.tokens).some((tokens) => tokens === null)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['tokenUsageComplete'],
            message: 'complete phase token usage requires every token counter',
        });
    }
    if (
        value.modelCallCountComplete
        && value.modelCallCount === 0
        && (
            !value.tokenUsageComplete
            || Object.values(value.tokens).some((tokens) => tokens !== 0)
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['modelCallCount'],
            message: 'an exact zero-call phase requires exact complete zero tokens',
        });
    }
    if (
        value.status === 'completed'
        && value.modelCallCountComplete
        && value.phase !== 'reconciliation'
        && value.modelCallCount === 0
    ) {
        context.addIssue({
            code: 'custom',
            path: ['modelCallCount'],
            message: 'a completed curator phase requires at least one physical model dispatch',
        });
    }
}

export type CredentialSeed = {
    provider: 'codex' | 'claude';
    runtimeMode: 'configured' | 'agent';
    credentialKind: 'openai_api_key' | 'anthropic_api_key';
    accessToken: string;
};

export type TokenTotals = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    incompleteReports: number;
};
