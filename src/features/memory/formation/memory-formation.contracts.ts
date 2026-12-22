import {z} from 'zod';
import {
    AnthropicWorkflowLlmParametersSchema,
    OpenAiWorkflowLlmParametersSchema,
    WorkflowLlmReasoningEffortSchema,
    type WorkflowLlmProviderParameters,
} from '../../agents/llm/contracts/workflow-llm-decision';
import {
    type MemoryFormationJobStatus,
} from './memory-formation-job.entity';
import {
    DEFAULT_MEMORY_CANDIDATE_MAX_COUNT,
    DEFAULT_MEMORY_CANDIDATE_MAX_SERIALIZED_BYTES,
} from '../memory-candidate-compiler';
import {
    MemoryEvidenceRegistrySchema,
    type MemoryEvidenceRegistry,
} from '../../../shared/contracts/memory-evidence';
import {
    MemoryFormationSourceMaterialSchema,
    type MemoryFormationSourceMaterial,
} from './memory-formation-material';
import {
    MemoryFormationPolicySnapshotSchema,
    type MemoryFormationPolicySnapshot,
} from './memory-formation-policy';
import type {MemoryFormationPhaseAudit} from './memory-formation-phase-telemetry';

export const MEMORY_CURATOR_VERSION = 'memory-curator-v16';
export const MEMORY_CURATOR_AGENT_NAME = 'memory-curator';
export const MEMORY_FORMATION_JOB_KINDS = ['turn', 'consolidation'] as const;
export type MemoryFormationJobKind = typeof MEMORY_FORMATION_JOB_KINDS[number];

/**
 * Consolidation gets a bigger envelope than an interactive write does.
 *
 * `memory_remember` is one agent stating a handful of facts inside a turn it is
 * also using for other things, so the interactive defaults are small on
 * purpose. A formation pass has a whole conversation to summarize and nothing
 * else to spend its budget on, and its output is filtered, reconciled and
 * clamped before anything is stored — so the constraint that matters there is
 * completeness, not restraint. Both numbers are still hard limits, checked at
 * parse time and again before persistence.
 */
export const MEMORY_FORMATION_MAX_CANDIDATES = 3 * DEFAULT_MEMORY_CANDIDATE_MAX_COUNT;
export const MEMORY_FORMATION_MAX_CANDIDATE_BYTES =
    3 * DEFAULT_MEMORY_CANDIDATE_MAX_SERIALIZED_BYTES;
/** JSON-string payload escaping may make the raw wire envelope larger than its decoded batch. */
export const MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES = 128 * 1_024;
export const MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS = 8_192;
export const MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_TOKENS = 4_096;
export const MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES = 16 * 1_024;
/** How many existing entries the reconciliation phase is shown. */
export const MEMORY_FORMATION_RECONCILE_MAX_EXISTING = 30;
export const MEMORY_FORMATION_CLAIM_BATCH_SIZE = 10;
export const MEMORY_FORMATION_LEASE_MS = 120_000;
export const MEMORY_FORMATION_RENEW_MS = 30_000;
export const MEMORY_FORMATION_MAX_ATTEMPTS = 5;
export const MEMORY_FORMATION_RETRY_BACKOFF_MS = [
    5_000,
    30_000,
    2 * 60_000,
    10 * 60_000,
] as const;
export const MEMORY_FORMATION_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const MEMORY_FORMATION_CLEANUP_BATCH_SIZE = 100;
export const MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS = 32;
export const MEMORY_FORMATION_CONSOLIDATION_SCAN_BATCH_SIZE = 20;
export const MEMORY_FORMATION_CONSOLIDATION_SCAN_INTERVAL_MS = 60_000;

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const IdentifierSchema = z.string().trim().min(1).max(256);
export const MemoryFormationSourceTurnJobIdsSchema = z.array(z.uuid())
    .max(MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS)
    .refine((values) => new Set(values).size === values.length, {
        message: 'Source turn job ids must be unique.',
    });

const OpenAiSourceBindingSchema = z.strictObject({
    provider: z.literal('openai'),
    model: IdentifierSchema,
    reasoningEffort: WorkflowLlmReasoningEffortSchema.nullable(),
    llmParameters: OpenAiWorkflowLlmParametersSchema.nullable(),
});

const AnthropicSourceBindingSchema = z.strictObject({
    provider: z.literal('anthropic'),
    model: IdentifierSchema,
    reasoningEffort: z.null(),
    llmParameters: AnthropicWorkflowLlmParametersSchema.nullable(),
});

export const MemoryFormationSourceBindingSchema = z.discriminatedUnion('provider', [
    OpenAiSourceBindingSchema,
    AnthropicSourceBindingSchema,
]);

export type MemoryFormationSourceBinding = z.infer<
    typeof MemoryFormationSourceBindingSchema
>;

export const MemoryFormationEnqueueInputSchema = z.strictObject({
    id: z.uuid(),
    jobKind: z.enum(MEMORY_FORMATION_JOB_KINDS),
    observationKey: IdentifierSchema,
    curatorVersion: IdentifierSchema,
    /**
     * The model the reconciliation phase runs on, resolved once at admission.
     *
     * It is stored rather than read from configuration at attempt time on
     * purpose, so a queued job is reproducible when an operator edits config.
     */
    extractionModel: IdentifierSchema,
    reconcileModel: IdentifierSchema,
    sourceRunId: z.number().int().positive(),
    sourceAgentName: IdentifierSchema,
    formationPolicy: MemoryFormationPolicySnapshotSchema.refine(
        (policy) => policy.enabled,
        'A queued formation job requires enabled source-agent authority.',
    ),
    teamId: IdentifierSchema,
    conversationKey: DigestSchema.nullable(),
    sourceTurnJobIds: MemoryFormationSourceTurnJobIdsSchema.default([]),
    sourceWorkflowRunId: IdentifierSchema.nullable(),
    sourceWorkflowNodeId: IdentifierSchema.nullable(),
    sourceWorkflowStepAttemptId: z.number().int().positive().nullable(),
    sourceMaterial: MemoryFormationSourceMaterialSchema,
    evidenceRegistry: MemoryEvidenceRegistrySchema.optional(),
    source: MemoryFormationSourceBindingSchema,
    requestingUserId: IdentifierSchema,
    credentialOwnerUserId: IdentifierSchema,
    credentialSource: z.enum(['personal', 'team']),
    memoryDefinitionDigest: DigestSchema,
    status: z.enum(['queued', 'deferred']),
    availableAt: z.date(),
}).superRefine((input, context) => {
    if (input.jobKind === 'consolidation' && input.sourceTurnJobIds.length < 2) {
        context.addIssue({
            code: 'custom',
            path: ['sourceTurnJobIds'],
            message: 'A consolidation job requires at least two source turn job ids.',
        });
    }
    if (input.jobKind === 'turn' && input.sourceTurnJobIds.length !== 0) {
        context.addIssue({
            code: 'custom',
            path: ['sourceTurnJobIds'],
            message: 'A turn job cannot carry consolidation source job ids.',
        });
    }
    if (input.jobKind === 'consolidation' && input.conversationKey === null) {
        context.addIssue({
            code: 'custom',
            path: ['conversationKey'],
            message: 'A consolidation job requires a conversation key.',
        });
    }
});

export type MemoryFormationEnqueueInput = z.input<
    typeof MemoryFormationEnqueueInputSchema
>;

export const MemoryFormationLeaseSchema = z.strictObject({
    jobId: z.uuid(),
    leaseOwnerId: IdentifierSchema,
    leaseToken: z.uuid(),
    leaseEpoch: z.number().int().positive(),
    attempt: z.number().int().positive().max(MEMORY_FORMATION_MAX_ATTEMPTS),
    leaseExpiresAt: z.date(),
});

export type MemoryFormationLease = z.infer<typeof MemoryFormationLeaseSchema>;

export const MemoryFormationCuratorReissueInputSchema = z.strictObject({
    curatorVersion: IdentifierSchema,
    memoryDefinitionDigest: DigestSchema,
    now: z.date(),
});

export type MemoryFormationCuratorReissueInput = z.infer<
    typeof MemoryFormationCuratorReissueInputSchema
>;

export const MemoryFormationCompletionInputSchema = z.strictObject({
    candidatesJson: z.string(),
    /** Absent in `shadow` mode, which never runs the reconciliation phase. */
    decisionsJson: z.string().nullable(),
    publishedEntryCount: z.number().int().min(0).nullable(),
});

export type MemoryFormationCompletionInput = z.infer<
    typeof MemoryFormationCompletionInputSchema
>;

export type MemoryFormationJob = Readonly<{
    id: string;
    jobKind: MemoryFormationJobKind;
    observationKey: string;
    curatorVersion: string;
    extractionModel: string;
    reconcileModel: string;
    sourceRunId: number;
    sourceAgentName: string;
    formationPolicy: MemoryFormationPolicySnapshot;
    teamId: string;
    conversationKey: string | null;
    sourceTurnJobIds: readonly string[];
    sourceWorkflowRunId: string | null;
    sourceWorkflowNodeId: string | null;
    sourceWorkflowStepAttemptId: number | null;
    sourceMaterial: MemoryFormationSourceMaterial | null;
    evidenceRegistry?: MemoryEvidenceRegistry;
    source: MemoryFormationSourceBinding;
    requestingUserId: string;
    credentialOwnerUserId: string;
    credentialSource: 'personal' | 'team';
    memoryDefinitionDigest: string;
    status: MemoryFormationJobStatus;
    availableAt: Date;
    attempts: number;
    leaseEpoch: number;
    leaseOwnerId: string | null;
    leaseToken: string | null;
    leaseExpiresAt: Date | null;
    candidatesJson: string | null;
    decisionsJson: string | null;
    publishedEntryCount: number | null;
    publicationPlanJson: string | null;
    publicationReceiptJson: string | null;
    phaseTelemetry: MemoryFormationPhaseAudit | null;
    errorCode: string | null;
    errorMessage: string | null;
    errorAt: Date | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
}>;

export type ClaimedMemoryFormationJob = Readonly<{
    job: MemoryFormationJob;
    lease: MemoryFormationLease;
}>;

export function parsePersistedLlmParameters(
    provider: MemoryFormationSourceBinding['provider'],
    value: string | null,
): WorkflowLlmProviderParameters | null {
    if (value === null) return null;
    const parsed: unknown = JSON.parse(value);
    return provider === 'openai'
        ? OpenAiWorkflowLlmParametersSchema.parse(parsed)
        : AnthropicWorkflowLlmParametersSchema.parse(parsed);
}
