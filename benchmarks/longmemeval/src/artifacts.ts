import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {
    EvalFormationAdmissionSchema,
    EvalFormationCandidateSchema,
    EvalFormationByJobPresentResponseSchema,
    EvalFormationDecisionSchema,
    EvalFormationDrainJobSchema,
    EvalFormationDrainResponseSchema,
    EvalFormationEvidenceRegistrySchema,
    EvalFormationExactPhaseSchema,
    EvalFormationPhaseSchema,
    EvalFormationPublicationRecordSchema,
    latestCompletedFormationPhasePair,
    MemoryPreparationTraceSchema,
    EvalMemoryEntrySchema,
    DatasetNameSchema,
    QuestionTypeSchema,
    type MemoryPreparationTrace,
    type DatasetName,
    type EvalMemoryEntry,
    type EvalFormationDrainResponse,
    type EvalFormationByJobResponse,
    type EvalFormationDrainJob,
    type QuestionType,
    type TokenUsage,
    type TokenTotals,
} from './contracts';
import type {FormationJobTelemetry} from './formation';
import {
    LongMemRetrievalContractSchema,
    ModelBindingsSchema,
    modelContractFingerprint,
    type LongMemRetrievalContract,
    type ModelBindings,
} from './models';
import type {ReplaySourceMessage} from './replay';
import {ARTIFACTS_ROOT, resolveContainedPath} from './paths';
import {atomicWriteArtifactFile, readSafeArtifactFile} from './artifact-path-safety';
import {
    BenchmarkRunContractSchema,
    type BenchmarkRunContract,
} from './run-integrity';
import {canonicalJson} from './canonical-json';

export const BENCHMARK_SCHEMA_VERSION = 12 as const;
export const MAX_ATTEMPTED_HYPOTHESIS_LENGTH = 100_000;

export type AnswerMemoryContract = {
    preparation: 'passed' | 'failed' | 'not_run';
    anchoredRecall: 'passed' | 'failed' | 'not_run';
    issues: string[];
};

export type QuestionResult = {
    schemaVersion: typeof BENCHMARK_SCHEMA_VERSION;
    runFingerprint: string;
    questionId: string;
    questionType: QuestionType;
    referenceAnswer: string | number;
    hypothesis: string | null;
    attemptedHypothesis: string | null;
    sessionsAttempted: number;
    sessionsCompleted: number;
    runIds: number[];
    memoryToolCalls: Record<string, number>;
    agentToolCalls: AgentToolCall[];
    memoryPreparations: AgentMemoryPreparation[];
    formationJobs: FormationJobTelemetry[];
    formationTurns: FormationTurnTelemetry[];
    consolidation: ConsolidationTelemetry | null;
    answerMemoryContract: AnswerMemoryContract;
    memoryEntries: EvalMemoryEntry[];
    postAnswerMemoryEntries: EvalMemoryEntry[];
    answerMemoryChanges: MemoryEntryChange[];
    tokens: TokenTotals;
    formationTokens: TokenTotals;
    warnings: string[];
    error: string | null;
    durationMs: number;
};

export type AgentMemoryPreparation = MemoryPreparationTrace & {
    runId: number;
    phase: 'source_turn' | 'answer';
    sessionIndex: number | null;
    turnId: string | null;
};

export type AgentToolCall = {
    runId: number;
    phase: 'source_turn' | 'answer';
    sessionIndex: number | null;
    sequence: number;
    agentName: string;
    toolName: string;
    status: string;
    errorType: string | null;
    durationMs: number | null;
    params: unknown;
    response: unknown;
    createdAt: string;
};

export type MemoryEntryChange = {
    action: 'created' | 'updated' | 'removed';
    entry: EvalMemoryEntry;
    previous: EvalMemoryEntry | null;
};

export type FormationTurnTelemetry = {
    turnId: string;
    sourceSessionId: string;
    datasetSessionIndex: number;
    processedSessionIndex: number;
    turnIndex: number;
    runId: number;
    continuationId: string;
    observedAt: string;
    messages: ReplaySourceMessage[];
    generatedAssistant: {
        content: string;
        tokenUsage: TokenUsage | null;
    } | null;
    memoryPreparation: MemoryPreparationTrace;
    formationJob: FormationJobTelemetry;
    memoryChanges: MemoryEntryChange[];
    memoryEntryCountAfter: number;
};

export type ConsolidationJobTelemetry = Exclude<
    EvalFormationByJobResponse,
    {status: 'missing'}
> & {
    jobKind: 'consolidation';
    conversationKey: string;
    consolidationModel: string;
    admission: null;
};

export type ConsolidationTelemetry = Omit<EvalFormationDrainResponse, 'jobs'> & {
    drainJobs: EvalFormationDrainJob[];
    jobs: ConsolidationJobTelemetry[];
    expectedConversations: number;
    memoryChanges: MemoryEntryChange[];
    memoryEntryCountAfter: number;
};

type FormationPhaseTokenAudit = Readonly<{
    tokens: Readonly<{
        input: number | null;
        cachedInput: number | null;
        output: number | null;
    }>;
    tokenUsageComplete: boolean;
}>;

export function formationTokenTotalsFromAudit(input: Readonly<{
    formationJobs: ReadonlyArray<Readonly<{phases: readonly FormationPhaseTokenAudit[]}>>;
    consolidation: Readonly<{
        jobs: ReadonlyArray<Readonly<{phases: readonly FormationPhaseTokenAudit[]}>>;
    }> | null;
}>): TokenTotals {
    const totals = emptyTotals();
    const phases = [
        ...input.formationJobs.flatMap((job) => job.phases),
        ...(input.consolidation?.jobs.flatMap((job) => job.phases) ?? []),
    ];
    for (const phase of phases) {
        totals.inputTokens += phase.tokens.input ?? 0;
        totals.cachedInputTokens += phase.tokens.cachedInput ?? 0;
        totals.outputTokens += phase.tokens.output ?? 0;
        if (
            !phase.tokenUsageComplete
            || Object.values(phase.tokens).some((value) => value === null)
        ) {
            totals.incompleteReports += 1;
        }
    }
    return totals;
}

export type BenchmarkManifest = {
    schemaVersion: typeof BENCHMARK_SCHEMA_VERSION;
    runId: string;
    createdAt: string;
    completedAt: string;
    upstreamCommit: string | null;
    runFingerprint: string;
    runContract: BenchmarkRunContract;
    dataset: {
        name: DatasetName;
        sha256: string;
        questionCount: number;
        selectedQuestionIds: string[];
        selectionStrategy: 'deterministic_stratified' | 'per_stratum';
    };
    sprout: {
        agentName: string;
        provider: string;
        runtimeMode: string;
        credentialKind: string;
        serverMode: string;
        formationMode: 'auto';
        formationSourceAgentName: 'assistant';
        models: ModelBindings;
        modelContractFingerprint: string;
        retrieval: LongMemRetrievalContract;
        consolidationInactivityMs: number;
        image: string;
        imageId: string;
        judgeBundleSha256: string;
        subjectAdapterSha256: string;
    };
    totals: {
        completed: number;
        failed: number;
        tokens: TokenTotals;
        formationTokens: TokenTotals;
        formation: {
            sourceSessionsProcessed: number;
            sourceMessagesProcessed: number;
            turnsProcessed: number;
            jobsCompleted: number;
            jobsFailed: number;
            jobsSkipped: number;
            modelCalls: number;
            modelCallCountIncompleteReports: number;
            localRepairs: number;
            candidatesExtracted: number;
            graphEntriesPublished: number;
            preAnswerMemoryEntries: number;
            preAnswerFactEntries: number;
            finalMemoryEntries: number;
            finalFactEntries: number;
        };
        consolidation: {
            conversationsExpected: number;
            jobsCompleted: number;
            jobsFailed: number;
            graphEntriesPublished: number;
        };
        memoryContract: {
            passed: number;
            failed: number;
            notRun: number;
        };
        memoryPreparation: {
            turns: number;
            completed: number;
            failed: number;
            hitsFound: number;
            hitsInjected: number;
            injectedBytes: number;
        };
    };
    results: QuestionResult[];
    campaign?: {
        resumable: false;
        checkpointStorage: 'source_shards';
        shardCount: number;
        shards: Array<{
            output: string;
            runId: string;
            runFingerprint: string;
            questionCount: number;
        }>;
    };
};

const FormationDecisionCountsSchema = z.object({
    ADD: z.number().int().nonnegative(),
    UPDATE: z.number().int().nonnegative(),
    NOOP: z.number().int().nonnegative(),
    INVALIDATE: z.number().int().nonnegative(),
}).strict();

const TurnFormationIdentityFields = {
    jobId: z.string().uuid(),
    jobKind: z.literal('turn'),
    sourceRunId: z.number().int().positive(),
    conversationKey: z.string().regex(/^sha256:[a-f0-9]{64}$/u).nullable(),
    sourceTurnJobIds: z.array(z.string()).max(0),
    extractionModel: z.string().min(1),
    consolidationModel: z.null(),
} as const;

const CompletedFormationTelemetrySchema = z.object({
    ...TurnFormationIdentityFields,
    curatorVersion: z.string().min(1),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    sourceReasoningEffort: z.string().nullable(),
    memoryDefinitionDigest: z.string().min(1),
    leaseEpoch: z.number().int().positive(),
    status: z.literal('completed'),
    attempts: z.number().int().positive(),
    extractedCandidates: z.number().int().nonnegative(),
    decisionCounts: FormationDecisionCountsSchema,
    publishedGraphEntries: z.number().int().nonnegative(),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    evidenceRegistry: EvalFormationEvidenceRegistrySchema,
    candidates: z.array(EvalFormationCandidateSchema),
    decisions: z.array(EvalFormationDecisionSchema),
    records: z.array(EvalFormationPublicationRecordSchema),
    admission: EvalFormationAdmissionSchema.nullable(),
    phaseAuditComplete: z.literal(true),
    phasesTruncated: z.literal(false),
    phases: z.array(EvalFormationExactPhaseSchema).min(2).max(10),
    errorCode: z.null(),
    errorMessage: z.null(),
    errorAt: z.null(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    createdAt: z.iso.datetime({offset: true}),
    updatedAt: z.iso.datetime({offset: true}),
    durationMs: z.number().int().nonnegative().nullable(),
}).strict().superRefine((value, context) => {
    if (value.extractedCandidates !== value.candidates.length) {
        context.addIssue({
            code: 'custom',
            path: ['extractedCandidates'],
            message: 'extracted candidate count must match the complete candidate audit',
        });
    }
    if (value.publishedGraphEntries !== (value.publishedEntryCount ?? 0)) {
        context.addIssue({
            code: 'custom',
            path: ['publishedGraphEntries'],
            message: 'published entry count must match the exact formation job audit',
        });
    }
    const expectedDecisionCounts = {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0};
    for (const decision of value.decisions) expectedDecisionCounts[decision.action] += 1;
    if (canonicalJson(value.decisionCounts) !== canonicalJson(expectedDecisionCounts)) {
        context.addIssue({
            code: 'custom',
            path: ['decisionCounts'],
            message: 'decision counts must match the complete decision audit',
        });
    }
    const candidateRefs = value.candidates.map((candidate) => candidate.ref);
    const decisionRefs = value.decisions.map((decision) => decision.ref);
    const recordRefs = value.records.map((record) => record.ref);
    for (const [field, refs] of [
        ['candidates', candidateRefs],
        ['decisions', decisionRefs],
        ['records', recordRefs],
    ] as const) {
        if (new Set(refs).size !== refs.length) {
            context.addIssue({
                code: 'custom',
                path: [field],
                message: `${field} must use unique formation refs`,
            });
        }
    }
    const finalPair = latestCompletedFormationPhasePair(
        value.phases,
        value.attempts,
        'extraction',
    );
    const hasLaterConflictingPhase = finalPair !== null && value.phases
        .slice(finalPair.reconciliationIndex + 1)
        .some((phase) => phase.attempt === value.attempts);
    if (
        finalPair === null
        || finalPair.primary.model !== value.extractionModel
        || finalPair.reconciliation.model !== value.reconcileModel
        || hasLaterConflictingPhase
    ) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'completed formation requires ordered extraction and reconciliation phase audits for its final lease',
        });
    }
    if (value.phases.some((phase) => (
        phase.jobId !== value.jobId
        || phase.jobKind !== 'turn'
        || phase.phase === 'consolidation'
        || phase.attempt > value.attempts
        || phase.leaseEpoch > value.leaseEpoch
    ))) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'turn formation phases must belong to the exact turn job',
        });
    }
    const phaseKeys = value.phases.map((phase) => (
        `${String(phase.attempt)}\u0000${String(phase.leaseEpoch)}\u0000${phase.phase}`
    ));
    if (new Set(phaseKeys).size !== phaseKeys.length) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'turn formation phase identities must be unique',
        });
    }
    for (const [index, phase] of value.phases.entries()) {
        if (
            phase.tokenUsageComplete
            && Object.values(phase.tokens).some((tokens) => tokens === null)
        ) {
            context.addIssue({
                code: 'custom',
                path: ['phases', index, 'tokenUsageComplete'],
                message: 'complete phase token usage requires every token counter',
            });
        }
    }
});

const FailedFormationTelemetrySchema = z.object({
    ...TurnFormationIdentityFields,
    curatorVersion: z.string().min(1),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    sourceReasoningEffort: z.string().nullable(),
    memoryDefinitionDigest: z.string().min(1),
    leaseEpoch: z.number().int().nonnegative(),
    status: z.literal('failed'),
    attempts: z.number().int().positive(),
    extractedCandidates: z.number().int().nonnegative(),
    decisionCounts: FormationDecisionCountsSchema,
    publishedGraphEntries: z.number().int().nonnegative(),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    evidenceRegistry: EvalFormationEvidenceRegistrySchema,
    candidates: z.array(EvalFormationCandidateSchema),
    decisions: z.array(EvalFormationDecisionSchema),
    records: z.array(EvalFormationPublicationRecordSchema),
    admission: EvalFormationAdmissionSchema.nullable(),
    phaseAuditComplete: z.boolean(),
    phasesTruncated: z.boolean(),
    phases: z.array(EvalFormationExactPhaseSchema).max(10),
    errorCode: z.string().min(1).max(128).nullable(),
    errorMessage: z.string().min(1).max(2_000).nullable(),
    errorAt: z.iso.datetime({offset: true}).nullable(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    createdAt: z.iso.datetime({offset: true}),
    updatedAt: z.iso.datetime({offset: true}),
    durationMs: z.number().int().nonnegative().nullable(),
}).strict().superRefine((value, context) => {
    if (value.extractedCandidates !== value.candidates.length) {
        context.addIssue({
            code: 'custom',
            path: ['extractedCandidates'],
            message: 'extracted candidate count must match the complete candidate audit',
        });
    }
    if (value.publishedGraphEntries !== (value.publishedEntryCount ?? 0)) {
        context.addIssue({
            code: 'custom',
            path: ['publishedGraphEntries'],
            message: 'published entry count must match the exact formation job audit',
        });
    }
    const expectedDecisionCounts = {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0};
    for (const decision of value.decisions) expectedDecisionCounts[decision.action] += 1;
    if (canonicalJson(value.decisionCounts) !== canonicalJson(expectedDecisionCounts)) {
        context.addIssue({
            code: 'custom',
            path: ['decisionCounts'],
            message: 'decision counts must match the complete decision audit',
        });
    }
    for (const [field, refs] of [
        ['candidates', value.candidates.map((candidate) => candidate.ref)],
        ['decisions', value.decisions.map((decision) => decision.ref)],
        ['records', value.records.map((record) => record.ref)],
    ] as const) {
        if (new Set(refs).size !== refs.length) {
            context.addIssue({
                code: 'custom',
                path: [field],
                message: `${field} must use unique formation refs`,
            });
        }
    }
    if (value.finishedAt === null) {
        context.addIssue({
            code: 'custom',
            path: ['finishedAt'],
            message: 'failed formation telemetry must retain its terminal timestamp',
        });
    }
    if (value.errorCode === null && value.errorMessage === null) {
        context.addIssue({
            code: 'custom',
            path: ['errorCode'],
            message: 'failed formation telemetry must retain an error code or message',
        });
    }
    if (value.phaseAuditComplete && value.phasesTruncated) {
        context.addIssue({
            code: 'custom',
            path: ['phaseAuditComplete'],
            message: 'a truncated failed formation phase audit cannot be complete',
        });
    }
    if (value.phases.some((phase) => (
        phase.jobId !== value.jobId
        || phase.jobKind !== 'turn'
        || phase.phase === 'consolidation'
        || phase.attempt > value.attempts
        || phase.leaseEpoch > value.leaseEpoch
    ))) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'turn formation phases must belong to the exact turn job',
        });
    }
    const phaseKeys = value.phases.map((phase) => (
        `${String(phase.attempt)}\u0000${String(phase.leaseEpoch)}\u0000${phase.phase}`
    ));
    if (new Set(phaseKeys).size !== phaseKeys.length) {
        context.addIssue({
            code: 'custom',
            path: ['phases'],
            message: 'turn formation phase identities must be unique',
        });
    }
    for (const [index, phase] of value.phases.entries()) {
        if (
            phase.tokenUsageComplete
            && Object.values(phase.tokens).some((tokens) => tokens === null)
        ) {
            context.addIssue({
                code: 'custom',
                path: ['phases', index, 'tokenUsageComplete'],
                message: 'complete phase token usage requires every token counter',
            });
        }
    }
});

const SkippedFormationTelemetrySchema = z.object({
    sourceRunId: z.number().int().positive(),
    status: z.literal('skipped'),
    skipReason: z.string().nullable(),
    admission: EvalFormationAdmissionSchema.extend({status: z.literal('skipped')}),
    phases: z.array(EvalFormationPhaseSchema),
    attempts: z.number().int().nonnegative(),
    extractedCandidates: z.number().int().nonnegative(),
    decisionCounts: FormationDecisionCountsSchema,
    publishedGraphEntries: z.number().int().nonnegative(),
    candidates: z.array(EvalFormationCandidateSchema).max(0),
    decisions: z.array(EvalFormationDecisionSchema).max(0),
    records: z.array(EvalFormationPublicationRecordSchema).max(0),
    durationMs: z.null(),
}).strict().superRefine((value, context) => {
    if (
        value.skipReason !== value.admission.reason
        || value.attempts !== 0
        || value.extractedCandidates !== 0
        || value.publishedGraphEntries !== 0
        || Object.values(value.decisionCounts).some((count) => count !== 0)
        || value.phases.length !== 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'skipped formation telemetry must contain one consistent zero-work audit',
        });
    }
});

const FormationTelemetrySchema = z.union([
    CompletedFormationTelemetrySchema,
    FailedFormationTelemetrySchema,
    SkippedFormationTelemetrySchema,
]);

function assertUniqueFormationRefs(
    values: readonly {ref: string}[],
    field: string,
    context: z.RefinementCtx,
): void {
    if (new Set(values.map(({ref}) => ref)).size !== values.length) {
        context.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} must use unique formation refs`,
        });
    }
}

function assertUniqueJobIds(
    jobs: readonly {jobId: string}[],
    path: PropertyKey[],
    context: z.RefinementCtx,
): void {
    if (new Set(jobs.map(({jobId}) => jobId)).size !== jobs.length) {
        context.addIssue({
            code: 'custom',
            path,
            message: 'consolidation job ids must be unique',
        });
    }
}

const ConsolidationJobTelemetrySchema = EvalFormationByJobPresentResponseSchema.safeExtend({
    jobKind: z.literal('consolidation'),
    conversationKey: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    consolidationModel: z.string().min(1),
    admission: z.null(),
}).superRefine(
    (value, context) => {
        assertUniqueFormationRefs(value.candidates, 'candidates', context);
        assertUniqueFormationRefs(value.decisions, 'decisions', context);
        assertUniqueFormationRefs(value.records, 'records', context);
    },
);

const ConsolidationTelemetrySchema = EvalFormationDrainResponseSchema.omit({jobs: true}).extend({
    drainJobs: z.array(EvalFormationDrainJobSchema).max(200),
    jobs: z.array(ConsolidationJobTelemetrySchema).max(200),
    expectedConversations: z.number().int().nonnegative(),
    memoryChanges: z.array(z.object({
        action: z.enum(['created', 'updated', 'removed']),
        entry: EvalMemoryEntrySchema,
        previous: EvalMemoryEntrySchema.nullable(),
    }).strict()),
    memoryEntryCountAfter: z.number().int().nonnegative(),
}).strict().superRefine((value, context) => {
    assertUniqueJobIds(value.drainJobs, ['drainJobs'], context);
    assertUniqueJobIds(value.jobs, ['jobs'], context);
    for (const [index, job] of value.jobs.entries()) {
        const summary = value.drainJobs.find((candidate) => candidate.jobId === job.jobId);
        if (
            summary === undefined
            || summary.sourceRunId !== job.sourceRunId
            || summary.conversationKey !== job.conversationKey
            || canonicalJson(summary.sourceTurnJobIds) !== canonicalJson(job.sourceTurnJobIds)
            || summary.status !== job.status
            || summary.consolidationModel !== job.consolidationModel
            || summary.reconcileModel !== job.reconcileModel
            || summary.sourceModel !== job.sourceModel
            || summary.attempts !== job.attempts
            || summary.publishedEntryCount !== job.publishedEntryCount
            || summary.errorCode !== job.errorCode
        ) {
            context.addIssue({
                code: 'custom',
                path: ['jobs', index],
                message: 'full consolidation audit must exactly match its drain summary by job id',
            });
        }
    }
});

export const QuestionResultSchema = z.object({
    schemaVersion: z.literal(BENCHMARK_SCHEMA_VERSION),
    runFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    questionId: z.string(),
    questionType: QuestionTypeSchema,
    referenceAnswer: z.union([z.string(), z.number()]),
    hypothesis: z.string().min(1).nullable(),
    attemptedHypothesis: z.string().min(1).max(MAX_ATTEMPTED_HYPOTHESIS_LENGTH).nullable(),
    sessionsAttempted: z.number().int().nonnegative(),
    sessionsCompleted: z.number().int().nonnegative(),
    runIds: z.array(z.number().int().positive()),
    memoryToolCalls: z.record(z.string(), z.number().int().nonnegative()),
    agentToolCalls: z.array(z.object({
        runId: z.number().int().positive(),
        phase: z.enum(['source_turn', 'answer']),
        sessionIndex: z.number().int().nonnegative().nullable(),
        sequence: z.number().int().nonnegative(),
        agentName: z.string(),
        toolName: z.string(),
        status: z.string(),
        errorType: z.string().nullable(),
        durationMs: z.number().int().nonnegative().nullable(),
        params: z.unknown(),
        response: z.unknown(),
        createdAt: z.string(),
    }).strict()),
    memoryPreparations: z.array(MemoryPreparationTraceSchema.extend({
        runId: z.number().int().positive(),
        phase: z.enum(['source_turn', 'answer']),
        sessionIndex: z.number().int().nonnegative().nullable(),
        turnId: z.string().nullable(),
    }).strict()),
    formationJobs: z.array(FormationTelemetrySchema),
    formationTurns: z.array(z.object({
        turnId: z.string(),
        sourceSessionId: z.string(),
        datasetSessionIndex: z.number().int().nonnegative(),
        processedSessionIndex: z.number().int().nonnegative(),
        turnIndex: z.number().int().nonnegative(),
        runId: z.number().int().positive(),
        continuationId: z.string().min(1),
        observedAt: z.iso.datetime({offset: true}),
        messages: z.array(z.object({
            messageId: z.string(),
            sourceSessionId: z.string(),
            datasetSessionIndex: z.number().int().nonnegative(),
            processedSessionIndex: z.number().int().nonnegative(),
            messageIndex: z.number().int().nonnegative(),
            turnId: z.string(),
            role: z.enum(['user', 'assistant']),
            content: z.string(),
            observedAt: z.iso.datetime({offset: true}),
            hasAnswer: z.boolean(),
        }).strict()).min(1),
        generatedAssistant: z.object({
            content: z.string(),
            tokenUsage: z.object({
                inputTokens: z.number().int().nonnegative().nullable(),
                cachedInputTokens: z.number().int().nonnegative().nullable(),
                outputTokens: z.number().int().nonnegative().nullable(),
            }).strict().nullable(),
        }).strict().nullable(),
        memoryPreparation: MemoryPreparationTraceSchema,
        formationJob: FormationTelemetrySchema,
        memoryChanges: z.array(z.object({
            action: z.enum(['created', 'updated', 'removed']),
            entry: EvalMemoryEntrySchema,
            previous: EvalMemoryEntrySchema.nullable(),
        }).strict()),
        memoryEntryCountAfter: z.number().int().nonnegative(),
    }).strict()),
    consolidation: ConsolidationTelemetrySchema.nullable(),
    answerMemoryContract: z.object({
        preparation: z.enum(['passed', 'failed', 'not_run']),
        anchoredRecall: z.enum(['passed', 'failed', 'not_run']),
        issues: z.array(z.string()),
    }).strict(),
    memoryEntries: z.array(EvalMemoryEntrySchema),
    postAnswerMemoryEntries: z.array(EvalMemoryEntrySchema),
    answerMemoryChanges: z.array(z.object({
        action: z.enum(['created', 'updated', 'removed']),
        entry: EvalMemoryEntrySchema,
        previous: EvalMemoryEntrySchema.nullable(),
    }).strict()),
    tokens: tokenTotalsSchema(),
    formationTokens: tokenTotalsSchema(),
    warnings: z.array(z.string().max(2_000)),
    error: z.string().min(1).max(2_000).nullable(),
    durationMs: z.number().int().nonnegative(),
}).strict().superRefine((value, context) => {
    if (value.sessionsCompleted > value.sessionsAttempted) {
        context.addIssue({
            code: 'custom',
            path: ['sessionsCompleted'],
            message: 'completed sessions cannot exceed attempted sessions',
        });
    }
    if (value.error === null && value.hypothesis === null) {
        context.addIssue({
            code: 'custom',
            path: ['hypothesis'],
            message: 'successful results require a hypothesis',
        });
    }
    if (value.error !== null && value.hypothesis !== null) {
        context.addIssue({
            code: 'custom',
            path: ['hypothesis'],
            message: 'failed results cannot publish a hypothesis',
        });
    }
    if (value.error === null && value.attemptedHypothesis !== null) {
        context.addIssue({
            code: 'custom',
            path: ['attemptedHypothesis'],
            message: 'successful results must publish the answer instead of retaining an attempt',
        });
    }
    if (value.error === null && value.sessionsCompleted !== value.sessionsAttempted) {
        context.addIssue({
            code: 'custom',
            path: ['sessionsCompleted'],
            message: 'successful results require every source session to complete',
        });
    }
    if (
        value.error === null
        && value.formationJobs.some((job) => job.status === 'failed')
    ) {
        context.addIssue({
            code: 'custom',
            path: ['formationJobs'],
            message: 'successful results cannot contain failed formation jobs',
        });
    }
    const completedTurnsBySession = new Map<number, typeof value.formationTurns>();
    for (const turn of value.formationTurns) {
        if (turn.formationJob.status !== 'completed') continue;
        const turns = completedTurnsBySession.get(turn.processedSessionIndex) ?? [];
        turns.push(turn);
        completedTurnsBySession.set(turn.processedSessionIndex, turns);
    }
    const expectedConversations = [...completedTurnsBySession.values()]
        .filter((turns) => turns.length >= 2)
        .map((turns) => {
            const conversationKeys = new Set(turns.map((turn) => (
                turn.formationJob.status === 'completed'
                    ? turn.formationJob.conversationKey
                    : null
            )));
            return {
                sourceRunId: turns.at(-1)?.runId,
                conversationKey: conversationKeys.size === 1
                    ? [...conversationKeys][0]
                    : null,
                sourceTurnJobIds: turns.map((turn) => (
                    turn.formationJob.status === 'completed' ? turn.formationJob.jobId : ''
                )),
            };
        });
    if (value.consolidation !== null) {
        const knownTurnJobIds = new Set(value.formationTurns.flatMap((turn) => (
            turn.formationJob.status === 'completed' ? [turn.formationJob.jobId] : []
        )));
        for (const [index, job] of value.consolidation.jobs.entries()) {
            if (job.sourceTurnJobIds.some((jobId) => !knownTurnJobIds.has(jobId))) {
                context.addIssue({
                    code: 'custom',
                    path: ['consolidation', 'jobs', index, 'sourceTurnJobIds'],
                    message: 'consolidation source jobs must reference exact source-turn formation jobs',
                });
            }
        }
    }
    if (value.error === null) {
        const consolidation = value.consolidation;
        if (consolidation === null) {
            context.addIssue({
                code: 'custom',
                path: ['consolidation'],
                message: 'successful results require a complete consolidation drain audit',
            });
        } else {
            const exactJobIds = consolidation.jobs.map(({jobId}) => jobId).sort();
            const drainJobIds = consolidation.drainJobs.map(({jobId}) => jobId).sort();
            if (
                consolidation.consolidation === null
                || consolidation.formation === null
                || consolidation.jobsTruncated
                || consolidation.expectedConversations !== expectedConversations.length
                || consolidation.drainJobs.length !== expectedConversations.length
                || consolidation.jobs.length !== expectedConversations.length
                || canonicalJson(exactJobIds) !== canonicalJson(drainJobIds)
                || consolidation.consolidation.queued !== expectedConversations.length
                || consolidation.formation.completed !== expectedConversations.length
                || consolidation.formation.failed !== 0
            ) {
                context.addIssue({
                    code: 'custom',
                    path: ['consolidation'],
                    message: 'successful results require both complete untruncated consolidation passes for every eligible conversation',
                });
            }
            for (const [index, job] of consolidation.jobs.entries()) {
                const expectedConversation = expectedConversations.find((expected) => (
                    expected.sourceRunId === job.sourceRunId
                    && expected.conversationKey !== null
                    && expected.conversationKey === job.conversationKey
                    && canonicalJson(expected.sourceTurnJobIds)
                        === canonicalJson(job.sourceTurnJobIds)
                ));
                const finalPair = latestCompletedFormationPhasePair(
                    job.phases,
                    job.attempts,
                    'consolidation',
                );
                if (
                    job.status !== 'completed'
                    || job.finishedAt === null
                    || job.errorCode !== null
                    || job.errorMessage !== null
                    || !job.phaseAuditComplete
                    || job.phasesTruncated
                    || expectedConversation === undefined
                    || finalPair === null
                    || finalPair.primary.model !== job.consolidationModel
                    || finalPair.reconciliation.model !== job.reconcileModel
                ) {
                    context.addIssue({
                        code: 'custom',
                        path: ['consolidation', 'jobs', index],
                        message: 'successful consolidation requires its exact completed job and ordered final consolidation/reconciliation phases',
                    });
                }
            }
        }
    }
    for (const [index, turn] of value.formationTurns.entries()) {
        const jobs = value.formationJobs.filter((job) => job.sourceRunId === turn.runId);
        if (
            jobs.length !== 1
            || turn.formationJob.sourceRunId !== turn.runId
            || canonicalJson(jobs[0]) !== canonicalJson(turn.formationJob)
        ) {
            context.addIssue({
                code: 'custom',
                path: ['formationTurns', index, 'formationJob'],
                message: 'formation turn must embed its exact complete formation job audit',
            });
        }
        if (
            turn.messages.some((message) => (
                message.turnId !== turn.turnId
                || message.sourceSessionId !== turn.sourceSessionId
                || message.datasetSessionIndex !== turn.datasetSessionIndex
                || message.processedSessionIndex !== turn.processedSessionIndex
            ))
        ) {
            context.addIssue({
                code: 'custom',
                path: ['formationTurns', index, 'messages'],
                message: 'formation turn messages must retain the enclosing turn and session identity',
            });
        }
        const preparations = value.memoryPreparations.filter((preparation) => (
            preparation.phase === 'source_turn'
            && preparation.runId === turn.runId
            && preparation.turnId === turn.turnId
            && preparation.sessionIndex === turn.processedSessionIndex
        ));
        if (
            preparations.length !== 1
            || canonicalJson(preparations[0]) !== canonicalJson({
                ...turn.memoryPreparation,
                runId: turn.runId,
                phase: 'source_turn',
                sessionIndex: turn.processedSessionIndex,
                turnId: turn.turnId,
            })
        ) {
            context.addIssue({
                code: 'custom',
                path: ['formationTurns', index, 'memoryPreparation'],
                message: 'formation turn must embed its exact preparation audit',
            });
        }
    }
    const jobRunIds = value.formationJobs.map((job) => job.sourceRunId);
    if (new Set(jobRunIds).size !== jobRunIds.length) {
        context.addIssue({code: 'custom', path: ['formationJobs'], message: 'formation jobs must be unique by run'});
    }
    if (value.formationJobs.some((job) => !value.runIds.includes(job.sourceRunId))) {
        context.addIssue({code: 'custom', path: ['formationJobs'], message: 'formation jobs must belong to recorded runs'});
    }
    if (new Set(value.runIds).size !== value.runIds.length) {
        context.addIssue({code: 'custom', path: ['runIds'], message: 'recorded run ids must be unique'});
    }
    const recordedRunIds = new Set(value.runIds);
    if (value.agentToolCalls.some((call) => !recordedRunIds.has(call.runId))) {
        context.addIssue({
            code: 'custom',
            path: ['agentToolCalls'],
            message: 'every tool-call audit must belong to a recorded run',
        });
    }
    if (value.memoryPreparations.some((preparation) => !recordedRunIds.has(preparation.runId))) {
        context.addIssue({
            code: 'custom',
            path: ['memoryPreparations'],
            message: 'every memory-preparation audit must belong to a recorded run',
        });
    }
    if (value.error === null) {
        const terminalFormationRuns = new Set(jobRunIds);
        if (
            value.runIds.length === 0
            || value.formationJobs.length !== value.runIds.length
            || value.runIds.some((runId) => !terminalFormationRuns.has(runId))
        ) {
            context.addIssue({
                code: 'custom',
                path: ['runIds'],
                message: 'successful results require persisted runs with terminal formation coverage',
            });
        }
        const answerRunId = value.runIds.at(-1);
        const answerPreparations = value.memoryPreparations.filter((preparation) => (
            preparation.phase === 'answer'
        ));
        if (
            answerRunId === undefined
            || answerPreparations.length !== 1
            || answerPreparations[0]?.runId !== answerRunId
            || answerPreparations[0]?.sessionIndex !== null
            || answerPreparations[0]?.turnId !== null
        ) {
            context.addIssue({
                code: 'custom',
                path: ['memoryPreparations'],
                message: 'successful results require one complete answer preparation audit',
            });
        }
        if (
            value.answerMemoryContract.preparation === 'not_run'
            || value.answerMemoryContract.anchoredRecall === 'not_run'
        ) {
            context.addIssue({
                code: 'custom',
                path: ['answerMemoryContract'],
                message: 'successful results cannot leave the answer memory contract untested',
            });
        }
    }
    const expectedMemoryToolCalls: Record<string, number> = {};
    for (const call of value.agentToolCalls) {
        if (!call.toolName.startsWith('memory_')) continue;
        const key = `${call.toolName}:${call.status}`;
        expectedMemoryToolCalls[key] = (expectedMemoryToolCalls[key] ?? 0) + 1;
    }
    if (canonicalJson(value.memoryToolCalls) !== canonicalJson(expectedMemoryToolCalls)) {
        context.addIssue({
            code: 'custom',
            path: ['memoryToolCalls'],
            message: 'memory tool histogram must exactly derive from the complete tool-call audit',
        });
    }
    const auditedFormationTokens = formationTokenTotalsFromAudit(value);
    if (
        value.error === null
        && canonicalJson(value.formationTokens) !== canonicalJson(auditedFormationTokens)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['formationTokens'],
            message: 'successful formation token totals must exactly derive from durable job phase audits',
        });
    }
    const discardedDurableTokens = value.formationTokens.inputTokens
        < auditedFormationTokens.inputTokens
        || value.formationTokens.cachedInputTokens < auditedFormationTokens.cachedInputTokens
        || value.formationTokens.outputTokens < auditedFormationTokens.outputTokens
        || value.formationTokens.incompleteReports < auditedFormationTokens.incompleteReports;
    const hasUnauditedTokenLowerBound = value.formationTokens.inputTokens
        > auditedFormationTokens.inputTokens
        || value.formationTokens.cachedInputTokens > auditedFormationTokens.cachedInputTokens
        || value.formationTokens.outputTokens > auditedFormationTokens.outputTokens;
    if (value.error !== null && discardedDurableTokens) {
        context.addIssue({
            code: 'custom',
            path: ['formationTokens'],
            message: 'failed formation token totals cannot discard available durable job phase audit',
        });
    }
    if (
        value.error !== null
        && hasUnauditedTokenLowerBound
        && value.formationTokens.incompleteReports === 0
    ) {
        context.addIssue({
            code: 'custom',
            path: ['formationTokens', 'incompleteReports'],
            message: 'a failed result cannot present an unaudited metric fallback as exact',
        });
    }
});

const BenchmarkTotalsSchema = z.object({
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    tokens: tokenTotalsSchema(),
    formationTokens: tokenTotalsSchema(),
    formation: z.object({
        sourceSessionsProcessed: z.number().int().nonnegative(),
        sourceMessagesProcessed: z.number().int().nonnegative(),
        turnsProcessed: z.number().int().nonnegative(),
        jobsCompleted: z.number().int().nonnegative(),
        jobsFailed: z.number().int().nonnegative(),
        jobsSkipped: z.number().int().nonnegative(),
        modelCalls: z.number().int().nonnegative(),
        modelCallCountIncompleteReports: z.number().int().nonnegative(),
        localRepairs: z.number().int().nonnegative(),
        candidatesExtracted: z.number().int().nonnegative(),
        graphEntriesPublished: z.number().int().nonnegative(),
        preAnswerMemoryEntries: z.number().int().nonnegative(),
        preAnswerFactEntries: z.number().int().nonnegative(),
        finalMemoryEntries: z.number().int().nonnegative(),
        finalFactEntries: z.number().int().nonnegative(),
    }).strict(),
    consolidation: z.object({
        conversationsExpected: z.number().int().nonnegative(),
        jobsCompleted: z.number().int().nonnegative(),
        jobsFailed: z.number().int().nonnegative(),
        graphEntriesPublished: z.number().int().nonnegative(),
    }).strict(),
    memoryContract: z.object({
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        notRun: z.number().int().nonnegative(),
    }).strict(),
    memoryPreparation: z.object({
        turns: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        hitsFound: z.number().int().nonnegative(),
        hitsInjected: z.number().int().nonnegative(),
        injectedBytes: z.number().int().nonnegative(),
    }).strict(),
}).strict();

const CampaignMetadataSchema = z.object({
    resumable: z.literal(false),
    checkpointStorage: z.literal('source_shards'),
    shardCount: z.number().int().positive(),
    shards: z.array(z.object({
        output: z.string().min(1),
        runId: z.string().min(1),
        runFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
        questionCount: z.number().int().positive(),
    }).strict()).min(1),
}).strict();

export const BenchmarkManifestSchema = z.object({
    schemaVersion: z.literal(BENCHMARK_SCHEMA_VERSION),
    runId: z.string().min(1),
    createdAt: z.iso.datetime({offset: true}),
    completedAt: z.iso.datetime({offset: true}),
    upstreamCommit: z.string().min(1).nullable(),
    runFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    runContract: BenchmarkRunContractSchema,
    dataset: z.object({
        name: DatasetNameSchema,
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        questionCount: z.number().int().positive(),
        selectedQuestionIds: z.array(z.string().min(1).max(256)).min(1),
        selectionStrategy: z.enum(['deterministic_stratified', 'per_stratum']),
    }).strict(),
    sprout: z.object({
        agentName: z.literal('assistant'),
        provider: z.enum(['codex', 'claude']),
        runtimeMode: z.enum(['configured', 'agent']),
        credentialKind: z.enum(['openai_api_key', 'anthropic_api_key']),
        serverMode: z.literal('managed'),
        formationMode: z.literal('auto'),
        formationSourceAgentName: z.literal('assistant'),
        models: ModelBindingsSchema,
        modelContractFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
        retrieval: LongMemRetrievalContractSchema,
        consolidationInactivityMs: z.number().int().positive(),
        image: z.string().trim().min(1).max(256),
        imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        judgeBundleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        subjectAdapterSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    }).strict(),
    totals: BenchmarkTotalsSchema,
    results: z.array(QuestionResultSchema).min(1),
    campaign: CampaignMetadataSchema.optional(),
}).strict().superRefine((value, context) => {
    const selected = value.dataset.selectedQuestionIds;
    if (
        value.dataset.questionCount !== selected.length
        || value.results.length !== selected.length
    ) {
        addManifestIssue(context, ['dataset', 'questionCount'], 'question counts are inconsistent');
    }
    if (new Set(selected).size !== selected.length) {
        addManifestIssue(context, ['dataset', 'selectedQuestionIds'], 'selected question ids must be unique');
    }
    if (value.results.some((result, index) => result.questionId !== selected[index])) {
        addManifestIssue(context, ['results'], 'result order must exactly match selected question ids');
    }
    if (value.results.some((result) => result.runFingerprint !== value.runFingerprint)) {
        addManifestIssue(context, ['results'], 'every result must use the manifest run fingerprint');
    }
    const completed = value.results.filter((result) => result.error === null).length;
    const failed = value.results.length - completed;
    if (value.totals.completed !== completed || value.totals.failed !== failed) {
        addManifestIssue(context, ['totals'], 'completed and failed totals do not match results');
    }
    const expectedTotals = deriveBenchmarkTotals(value.results);
    if (canonicalJson(value.totals) !== canonicalJson(expectedTotals)) {
        addManifestIssue(context, ['totals'], 'derived totals do not exactly match result telemetry');
    }
    if (value.runContract.fingerprint !== value.runFingerprint) {
        addManifestIssue(context, ['runContract'], 'run contract fingerprint must equal runFingerprint');
    }
    const material = value.runContract.material;
    if (
        material.schemaVersion !== value.schemaVersion
        || canonicalJson(material.dataset) !== canonicalJson({
            name: value.dataset.name,
            sha256: value.dataset.sha256,
            selectedQuestionIds: value.dataset.selectedQuestionIds,
            selectionStrategy: value.dataset.selectionStrategy,
        })
        || material.upstreamCommit !== value.upstreamCommit
    ) {
        addManifestIssue(context, ['runContract', 'material'], 'run contract source fields differ from manifest');
    }
    const expectedSprout = {
        agentName: value.sprout.agentName,
        provider: value.sprout.provider,
        runtimeMode: value.sprout.runtimeMode,
        credentialKind: value.sprout.credentialKind,
    };
    if (value.sprout.modelContractFingerprint !== modelContractFingerprint(value.sprout.models)) {
        addManifestIssue(context, ['sprout', 'modelContractFingerprint'], 'model fingerprint is stale');
    }
    if (
        canonicalJson(material.sprout) !== canonicalJson(expectedSprout)
        || material.runtime.serverMode !== value.sprout.serverMode
        || material.runtime.image !== value.sprout.image
        || material.runtime.imageId !== value.sprout.imageId
        || material.runtime.judgeBundleSha256 !== value.sprout.judgeBundleSha256
        || material.formation.mode !== value.sprout.formationMode
        || material.formation.sourceAgentName !== value.sprout.formationSourceAgentName
        || material.formation.consolidationInactivityMs !== value.sprout.consolidationInactivityMs
        || canonicalJson(material.models) !== canonicalJson(value.sprout.models)
        || material.modelContractFingerprint !== value.sprout.modelContractFingerprint
        || canonicalJson(material.retrieval) !== canonicalJson(value.sprout.retrieval)
        || material.subjectAdapter.sha256 !== value.sprout.subjectAdapterSha256
    ) {
        addManifestIssue(context, ['runContract', 'material'], 'run contract runtime fields differ from manifest');
    }
    const isCampaign = value.campaign !== undefined;
    if ((material.kind === 'campaign') !== isCampaign) {
        addManifestIssue(context, ['campaign'], 'campaign metadata and run contract kind must agree');
    }
    if (value.campaign !== undefined) {
        if (value.campaign.shardCount !== value.campaign.shards.length) {
            addManifestIssue(context, ['campaign', 'shardCount'], 'campaign shard count is inconsistent');
        }
        const contractShards = material.campaignShards ?? [];
        if (
            contractShards.length !== value.campaign.shards.length
            || contractShards.some((shard, index) => {
                const metadata = value.campaign?.shards[index];
                return metadata === undefined
                    || shard.output !== metadata.output
                    || shard.runFingerprint !== metadata.runFingerprint;
            })
        ) {
            addManifestIssue(context, ['campaign', 'shards'], 'campaign shards differ from run contract');
        }
    }
});

function tokenTotalsSchema() {
    return z.object({
        inputTokens: z.number().int().nonnegative(),
        cachedInputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        incompleteReports: z.number().int().nonnegative(),
    }).strict();
}

function addManifestIssue(
    context: z.RefinementCtx,
    issuePath: PropertyKey[],
    message: string,
): void {
    context.addIssue({code: 'custom', path: issuePath, message});
}

export function deriveBenchmarkTotals(
    results: readonly QuestionResult[],
): BenchmarkManifest['totals'] {
    const totals: BenchmarkManifest['totals'] = {
        completed: 0,
        failed: 0,
        tokens: emptyTotals(),
        formationTokens: emptyTotals(),
        formation: {
            sourceSessionsProcessed: 0,
            sourceMessagesProcessed: 0,
            turnsProcessed: 0,
            jobsCompleted: 0,
            jobsFailed: 0,
            jobsSkipped: 0,
            modelCalls: 0,
            modelCallCountIncompleteReports: 0,
            localRepairs: 0,
            candidatesExtracted: 0,
            graphEntriesPublished: 0,
            preAnswerMemoryEntries: 0,
            preAnswerFactEntries: 0,
            finalMemoryEntries: 0,
            finalFactEntries: 0,
        },
        consolidation: {
            conversationsExpected: 0,
            jobsCompleted: 0,
            jobsFailed: 0,
            graphEntriesPublished: 0,
        },
        memoryContract: {passed: 0, failed: 0, notRun: 0},
        memoryPreparation: {
            turns: 0,
            completed: 0,
            failed: 0,
            hitsFound: 0,
            hitsInjected: 0,
            injectedBytes: 0,
        },
    };
    for (const result of results) {
        if (result.error === null) totals.completed += 1;
        else totals.failed += 1;
        addTotals(totals.tokens, result.tokens);
        addTotals(totals.formationTokens, result.formationTokens);
        totals.formation.sourceSessionsProcessed += result.sessionsCompleted;
        totals.formation.sourceMessagesProcessed += result.formationTurns.reduce(
            (sum, turn) => sum + turn.messages.length,
            0,
        );
        totals.formation.turnsProcessed += result.formationTurns.length;
        totals.formation.jobsCompleted += result.formationJobs.filter(
            (job) => job.status === 'completed',
        ).length;
        totals.formation.jobsFailed += result.formationJobs.filter(
            (job) => job.status === 'failed',
        ).length;
        totals.formation.jobsSkipped += result.formationJobs.filter(
            (job) => job.status === 'skipped',
        ).length;
        const auditedModelPhases = [
            ...result.formationJobs.map(({phases}) => phases),
            ...(result.consolidation?.jobs.map(({phases}) => phases) ?? []),
        ];
        totals.formation.modelCalls += auditedModelPhases.reduce(
            (sum, phases) => sum + phases.reduce(
                (phaseSum, phase) => phaseSum + phase.modelCallCount,
                0,
            ),
            0,
        );
        totals.formation.modelCallCountIncompleteReports += auditedModelPhases.reduce(
            (sum, phases) => sum + phases.filter(
                (phase) => !phase.modelCallCountComplete,
            ).length,
            0,
        );
        totals.formation.localRepairs += auditedModelPhases.reduce(
            (sum, phases) => sum + phases.reduce(
                (phaseSum, phase) => phaseSum + phase.repairCount,
                0,
            ),
            0,
        );
        totals.formation.candidatesExtracted += result.formationJobs.reduce(
            (sum, job) => sum + job.extractedCandidates,
            0,
        ) + (result.consolidation?.jobs.reduce(
            (sum, job) => sum + job.candidates.length,
            0,
        ) ?? 0);
        totals.formation.graphEntriesPublished += result.formationJobs.reduce(
            (sum, job) => sum + job.publishedGraphEntries,
            0,
        ) + (result.consolidation?.jobs.reduce(
            (sum, job) => sum + (job.publishedEntryCount ?? 0),
            0,
        ) ?? 0);
        totals.formation.preAnswerMemoryEntries += result.memoryEntries.length;
        totals.formation.preAnswerFactEntries += countClaims(result.memoryEntries);
        totals.formation.finalMemoryEntries += result.postAnswerMemoryEntries.length;
        totals.formation.finalFactEntries += countClaims(result.postAnswerMemoryEntries);
        totals.consolidation.conversationsExpected += result.consolidation?.expectedConversations ?? 0;
        totals.consolidation.jobsCompleted += result.consolidation?.jobs.filter(
            (job) => job.status === 'completed',
        ).length ?? 0;
        totals.consolidation.jobsFailed += result.consolidation?.jobs.filter(
            (job) => job.status === 'failed',
        ).length ?? 0;
        totals.consolidation.graphEntriesPublished += result.consolidation?.jobs.reduce(
            (sum, job) => sum + (job.publishedEntryCount ?? 0),
            0,
        ) ?? 0;
        const contract = result.answerMemoryContract;
        if (contract.preparation === 'passed' && contract.anchoredRecall === 'passed') {
            totals.memoryContract.passed += 1;
        } else if (contract.preparation === 'not_run' && contract.anchoredRecall === 'not_run') {
            totals.memoryContract.notRun += 1;
        } else {
            totals.memoryContract.failed += 1;
        }
        totals.memoryPreparation.turns += result.memoryPreparations.length;
        totals.memoryPreparation.completed += result.memoryPreparations.filter(
            (item) => item.status === 'completed',
        ).length;
        totals.memoryPreparation.failed += result.memoryPreparations.filter(
            (item) => item.status === 'unavailable',
        ).length;
        totals.memoryPreparation.hitsFound += result.memoryPreparations.reduce(
            (sum, item) => (
                sum + item.hitCount + item.standingHitCount + item.projectionHitCount
            ),
            0,
        );
        totals.memoryPreparation.hitsInjected += result.memoryPreparations.reduce(
            (sum, item) => (
                sum
                + item.includedCount
                + item.standingIncludedCount
                + item.projectionIncludedCount
            ),
            0,
        );
        totals.memoryPreparation.injectedBytes += result.memoryPreparations.reduce(
            (sum, item) => sum + item.injectedBytes,
            0,
        );
    }
    return totals;
}

function emptyTotals(): TokenTotals {
    return {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
}

function addTotals(target: TokenTotals, source: TokenTotals): void {
    target.inputTokens += source.inputTokens;
    target.cachedInputTokens += source.cachedInputTokens;
    target.outputTokens += source.outputTokens;
    target.incompleteReports += source.incompleteReports;
}

function countClaims(entries: readonly EvalMemoryEntry[]): number {
    return entries.filter((entry) => entry.system.claimAttribute !== null).length;
}

export class ArtifactStore {
    readonly outputDirectory: string;
    private readonly resultsDirectory: string;

    constructor(relativeOutput: string, resume: boolean) {
        this.outputDirectory = resolveContainedPath(ARTIFACTS_ROOT, relativeOutput);
        this.resultsDirectory = path.join(this.outputDirectory, 'results');
        if (this.outputDirectory === path.resolve(ARTIFACTS_ROOT)) {
            throw new Error('Artifact output must name a directory below .artifacts');
        }
        createArtifactDirectory(this.outputDirectory, resume);
        if (resume && isMergedCampaignArtifact(this.outputDirectory)) {
            throw new Error(
                `Merged campaign artifact is non-resumable by contract: ${this.outputDirectory}. `
                + 'Resume its source shard directories, or reuse this artifact only for evaluation/reporting.',
            );
        }
        ensureSafeDirectoryTree(this.outputDirectory, this.resultsDirectory);
    }

    load(questionId: string, expectedRunFingerprint: string): QuestionResult | null {
        const file = this.resultPath(questionId);
        if (!fs.existsSync(file)) return null;
        const parsed = QuestionResultSchema.safeParse(
            JSON.parse(readSafeArtifactFile(file).toString('utf8')) as unknown,
        );
        if (!parsed.success) {
            throw new Error(
                `Checkpoint ${file} is incompatible with benchmark schema `
                + `${BENCHMARK_SCHEMA_VERSION}; start a new output directory.`,
            );
        }
        if (parsed.data.runFingerprint !== expectedRunFingerprint) {
            throw new Error(
                `Checkpoint ${file} belongs to a different benchmark dataset, runtime image, or config; `
                + 'start a new output directory.',
            );
        }
        if (parsed.data.questionId !== questionId) {
            throw new Error(
                `Checkpoint ${file} contains question ${parsed.data.questionId}; expected ${questionId}.`,
            );
        }
        return parsed.data;
    }

    loadManifest(expectedRunContract: BenchmarkRunContract): BenchmarkManifest | null {
        const manifestFile = path.join(this.outputDirectory, 'manifest.json');
        if (!fs.existsSync(manifestFile)) return null;
        const manifest = BenchmarkManifestSchema.parse(
            JSON.parse(readSafeArtifactFile(manifestFile).toString('utf8')) as unknown,
        );
        if (canonicalJson(manifest.runContract) !== canonicalJson(expectedRunContract)) {
            throw new Error(
                `Artifact manifest belongs to a different benchmark contract: ${manifestFile}`,
            );
        }
        const hypothesesFile = path.join(this.outputDirectory, 'hypotheses.jsonl');
        if (!fs.existsSync(hypothesesFile)) {
            throw new Error(`Artifact manifest has no hypotheses projection: ${hypothesesFile}`);
        }
        const expectedHypotheses = canonicalHypotheses(manifest.results);
        const actualHypotheses = readSafeArtifactFile(hypothesesFile);
        if (!actualHypotheses.equals(Buffer.from(expectedHypotheses, 'utf8'))) {
            throw new Error('Artifact hypotheses are not the exact manifest result projection');
        }
        return manifest;
    }

    save(result: QuestionResult): void {
        const validated = QuestionResultSchema.parse(result);
        atomicWriteArtifactFile(
            this.resultPath(result.questionId),
            `${JSON.stringify(validated, null, 2)}\n`,
        );
    }

    finalize(manifest: BenchmarkManifest): void {
        const validated = BenchmarkManifestSchema.parse(manifest);
        atomicWriteArtifactFile(
            path.join(this.outputDirectory, 'hypotheses.jsonl'),
            canonicalHypotheses(validated.results),
        );
        atomicWriteArtifactFile(
            path.join(this.outputDirectory, 'manifest.json'),
            `${JSON.stringify(validated, null, 2)}\n`,
        );
    }

    private resultPath(questionId: string): string {
        return path.join(this.resultsDirectory, questionCheckpointFileName(questionId));
    }
}

function canonicalHypotheses(results: readonly QuestionResult[]): string {
    const lines = results
        .filter((result): result is QuestionResult & {hypothesis: string} => result.hypothesis !== null)
        .map((result) => JSON.stringify({
            question_id: result.questionId,
            hypothesis: result.hypothesis,
        }))
        .join('\n');
    return `${lines}${lines.length === 0 ? '' : '\n'}`;
}

export function questionCheckpointFileName(questionId: string): string {
    const readable = questionId.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 48) || 'question';
    const digest = createHash('sha256').update(questionId).digest('hex').slice(0, 24);
    return `${readable}-${digest}.json`;
}

function createArtifactDirectory(outputDirectory: string, resume: boolean): void {
    fs.mkdirSync(ARTIFACTS_ROOT, {recursive: true, mode: 0o700});
    assertRealDirectory(ARTIFACTS_ROOT);
    const initialRoot = fs.lstatSync(ARTIFACTS_ROOT);
    if (typeof process.geteuid === 'function' && initialRoot.uid !== process.geteuid()) {
        throw new Error('Artifact root must be owned by the current user');
    }
    fs.chmodSync(ARTIFACTS_ROOT, 0o700);
    const root = fs.lstatSync(ARTIFACTS_ROOT);
    if (
        (root.mode & 0o777) !== 0o700
        || (typeof process.geteuid === 'function' && root.uid !== process.geteuid())
    ) {
        throw new Error('Artifact root must be a mode-0700 directory owned by the current user');
    }
    ensureSafeDirectoryTree(ARTIFACTS_ROOT, path.dirname(outputDirectory));
    try {
        fs.mkdirSync(outputDirectory, {mode: 0o700});
        return;
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) throw error;
    }
    assertRealDirectory(outputDirectory);
    if (resume) return;
    if (isMergedCampaignArtifact(outputDirectory)) {
        throw new Error(
            `Merged campaign artifact already exists and is non-resumable: ${outputDirectory}. `
            + 'Reuse it for evaluation/reporting, or choose a new --output.',
        );
    }
    throw new Error(`Artifact directory already exists; pass --resume: ${outputDirectory}`);
}

function ensureSafeDirectoryTree(root: string, directory: string): void {
    const relative = path.relative(path.resolve(root), path.resolve(directory));
    if (relative === '') return;
    let current = path.resolve(root);
    for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment);
        try {
            fs.mkdirSync(current, {mode: 0o700});
        } catch (error) {
            if (!isFileSystemError(error, 'EEXIST')) throw error;
            assertRealDirectory(current);
        }
    }
}

function assertRealDirectory(directory: string): void {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Artifact path must be a real directory, not a symlink: ${directory}`);
    }
}

const ArtifactKindSchema = z.object({
    campaign: z.unknown().optional(),
}).passthrough();

function isMergedCampaignArtifact(directory: string): boolean {
    const manifestFile = path.join(directory, 'manifest.json');
    if (!fs.existsSync(manifestFile)) return false;
    const source = readSafeArtifactFile(manifestFile).toString('utf8');
    try {
        const parsed = ArtifactKindSchema.parse(
            JSON.parse(source) as unknown,
        );
        return parsed.campaign !== undefined;
    } catch {
        return false;
    }
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}
