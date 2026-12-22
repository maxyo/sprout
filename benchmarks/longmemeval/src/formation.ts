import {z} from 'zod';
import {
    EvalFormationAdmissionSchema,
    EvalFormationCandidateSchema,
    EvalFormationDecisionSchema,
    EvalFormationEvidenceRegistrySchema,
    EvalFormationExactPhaseSchema,
    EvalFormationPhaseSchema,
    EvalFormationPublicationRecordSchema,
    type EvalFormationByJobResponse,
    type EvalFormationResponse,
} from './contracts';
import type {HttpSproutClient} from './client';

const FormationDecisionCountsSchema = z.object({
    ADD: z.number().int().nonnegative(),
    UPDATE: z.number().int().nonnegative(),
    NOOP: z.number().int().nonnegative(),
    INVALIDATE: z.number().int().nonnegative(),
}).strict();

export type CompletedFormationJobTelemetry = Readonly<{
    jobId: string;
    jobKind: 'turn';
    sourceRunId: number;
    conversationKey: string | null;
    sourceTurnJobIds: string[];
    curatorVersion: string;
    extractionModel: string;
    consolidationModel: null;
    reconcileModel: string;
    sourceModel: string;
    sourceReasoningEffort: string | null;
    memoryDefinitionDigest: string;
    leaseEpoch: number;
    status: 'completed';
    attempts: number;
    extractedCandidates: number;
    decisionCounts: z.infer<typeof FormationDecisionCountsSchema>;
    publishedGraphEntries: number;
    publishedEntryCount: number | null;
    evidenceRegistry: z.infer<typeof EvalFormationEvidenceRegistrySchema>;
    candidates: Array<z.infer<typeof EvalFormationCandidateSchema>>;
    decisions: Array<z.infer<typeof EvalFormationDecisionSchema>>;
    records: Array<z.infer<typeof EvalFormationPublicationRecordSchema>>;
    admission: z.infer<typeof EvalFormationAdmissionSchema> | null;
    phaseAuditComplete: true;
    phasesTruncated: false;
    phases: Array<z.infer<typeof EvalFormationExactPhaseSchema>>;
    errorCode: null;
    errorMessage: null;
    errorAt: null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
    durationMs: number | null;
}>;

export type FailedFormationJobTelemetry = Readonly<{
    jobId: string;
    jobKind: 'turn';
    sourceRunId: number;
    conversationKey: string | null;
    sourceTurnJobIds: string[];
    curatorVersion: string;
    extractionModel: string;
    consolidationModel: null;
    reconcileModel: string;
    sourceModel: string;
    sourceReasoningEffort: string | null;
    memoryDefinitionDigest: string;
    leaseEpoch: number;
    status: 'failed';
    attempts: number;
    extractedCandidates: number;
    decisionCounts: z.infer<typeof FormationDecisionCountsSchema>;
    publishedGraphEntries: number;
    publishedEntryCount: number | null;
    evidenceRegistry: z.infer<typeof EvalFormationEvidenceRegistrySchema>;
    candidates: Array<z.infer<typeof EvalFormationCandidateSchema>>;
    decisions: Array<z.infer<typeof EvalFormationDecisionSchema>>;
    records: Array<z.infer<typeof EvalFormationPublicationRecordSchema>>;
    admission: z.infer<typeof EvalFormationAdmissionSchema> | null;
    phaseAuditComplete: boolean;
    phasesTruncated: boolean;
    phases: Array<z.infer<typeof EvalFormationExactPhaseSchema>>;
    errorCode: string | null;
    errorMessage: string | null;
    errorAt: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
    durationMs: number | null;
}>;

export type SkippedFormationTelemetry = Readonly<{
    sourceRunId: number;
    status: 'skipped';
    skipReason: string | null;
    admission: z.infer<typeof EvalFormationAdmissionSchema> & {status: 'skipped'};
    phases: Array<z.infer<typeof EvalFormationPhaseSchema>>;
    attempts: number;
    extractedCandidates: number;
    decisionCounts: z.infer<typeof FormationDecisionCountsSchema>;
    publishedGraphEntries: number;
    candidates: Array<z.infer<typeof EvalFormationCandidateSchema>>;
    decisions: Array<z.infer<typeof EvalFormationDecisionSchema>>;
    records: Array<z.infer<typeof EvalFormationPublicationRecordSchema>>;
    durationMs: null;
}>;

export type FormationJobTelemetry =
    | CompletedFormationJobTelemetry
    | FailedFormationJobTelemetry
    | SkippedFormationTelemetry;

export type FormationStatusClient = Pick<HttpSproutClient, 'formation' | 'formationJob'>;

export class FormationJobMonitor {
    private readonly client: FormationStatusClient;
    private readonly pollIntervalMs: number;

    constructor(client: FormationStatusClient, pollIntervalMs = 500) {
        if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1) {
            throw new Error('Formation poll interval must be a positive integer');
        }
        this.client = client;
        this.pollIntervalMs = pollIntervalMs;
    }

    async waitForCompletion(sourceRunId: number, timeoutMs: number): Promise<FormationJobTelemetry> {
        const deadline = Date.now() + timeoutMs;
        let observedJob = false;
        while (Date.now() < deadline) {
            const response = await this.client.formation(sourceRunId);
            if (response.sourceRunId !== sourceRunId) {
                throw new Error(
                    `Formation endpoint returned source run ${response.sourceRunId} for ${sourceRunId}`,
                );
            }
            if (
                response.status === 'missing'
                && response.admission?.status === 'skipped'
            ) {
                return toSkippedTelemetry(response);
            }
            if (response.status !== 'missing') {
                observedJob = true;
                if (response.status === 'completed' || response.status === 'failed') {
                    const exact = requireExactTurnJob(
                        await this.client.formationJob(response.jobId),
                        response,
                    );
                    if (exact.status === 'completed') return toCompletedTelemetry(exact);
                    if (exact.status === 'failed') return toFailedTelemetry(exact);
                    throw new Error(
                        `Exact formation job ${response.jobId} is not terminal: ${exact.status}`,
                    );
                }
            }
            await delay(this.pollIntervalMs);
        }
        if (!observedJob) {
            throw new Error(
                `Completed source run ${sourceRunId} produced no formation job. `
                + 'Check memory.formation.mode, agent memory.formation, and admission telemetry.',
            );
        }
        throw new Error(
            `Formation job for source run ${sourceRunId} did not complete within ${timeoutMs}ms`,
        );
    }
}

export function formationJobFailure(job: FailedFormationJobTelemetry): Error {
    return new Error(
        `Formation job ${job.jobId} failed after ${job.attempts} attempt(s): `
        + `${job.errorCode ?? 'unknown'} ${job.errorMessage ?? ''}`.trim(),
    );
}

export type FormationJobWaiter = Pick<FormationJobMonitor, 'waitForCompletion'>;

function toCompletedTelemetry(
    response: ExactTurnFormationJob,
): CompletedFormationJobTelemetry {
    if (response.status !== 'completed') {
        throw new Error(`Formation job ${response.jobId} is not completed`);
    }
    const decisionCounts = emptyDecisionCounts();
    for (const decision of response.decisions) decisionCounts[decision.action] += 1;
    return {
        jobId: response.jobId,
        jobKind: 'turn',
        sourceRunId: response.sourceRunId,
        conversationKey: response.conversationKey,
        sourceTurnJobIds: [],
        curatorVersion: response.curatorVersion,
        extractionModel: response.extractionModel,
        consolidationModel: null,
        reconcileModel: response.reconcileModel,
        sourceModel: response.sourceModel,
        sourceReasoningEffort: response.sourceReasoningEffort,
        memoryDefinitionDigest: response.memoryDefinitionDigest,
        leaseEpoch: response.leaseEpoch,
        status: 'completed',
        attempts: response.attempts,
        extractedCandidates: response.candidates.length,
        decisionCounts,
        publishedGraphEntries: response.publishedEntryCount ?? 0,
        publishedEntryCount: response.publishedEntryCount,
        evidenceRegistry: response.evidenceRegistry,
        candidates: response.candidates,
        decisions: response.decisions,
        records: response.records,
        admission: response.admission,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: response.phases,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: response.startedAt,
        finishedAt: response.finishedAt,
        createdAt: response.createdAt,
        updatedAt: response.updatedAt,
        durationMs: durationBetween(response.startedAt, response.finishedAt),
    };
}

function toFailedTelemetry(
    response: ExactTurnFormationJob,
): FailedFormationJobTelemetry {
    if (response.status !== 'failed') {
        throw new Error(`Formation job ${response.jobId} is not failed`);
    }
    const decisionCounts = emptyDecisionCounts();
    for (const decision of response.decisions) decisionCounts[decision.action] += 1;
    return {
        jobId: response.jobId,
        jobKind: 'turn',
        sourceRunId: response.sourceRunId,
        conversationKey: response.conversationKey,
        sourceTurnJobIds: [],
        curatorVersion: response.curatorVersion,
        extractionModel: response.extractionModel,
        consolidationModel: null,
        reconcileModel: response.reconcileModel,
        sourceModel: response.sourceModel,
        sourceReasoningEffort: response.sourceReasoningEffort,
        memoryDefinitionDigest: response.memoryDefinitionDigest,
        leaseEpoch: response.leaseEpoch,
        status: 'failed',
        attempts: response.attempts,
        extractedCandidates: response.candidates.length,
        decisionCounts,
        publishedGraphEntries: response.publishedEntryCount ?? 0,
        publishedEntryCount: response.publishedEntryCount,
        evidenceRegistry: response.evidenceRegistry,
        candidates: response.candidates,
        decisions: response.decisions,
        records: response.records,
        admission: response.admission,
        phaseAuditComplete: response.phaseAuditComplete,
        phasesTruncated: response.phasesTruncated,
        phases: response.phases,
        errorCode: response.errorCode,
        errorMessage: response.errorMessage,
        errorAt: response.errorAt,
        startedAt: response.startedAt,
        finishedAt: response.finishedAt,
        createdAt: response.createdAt,
        updatedAt: response.updatedAt,
        durationMs: durationBetween(response.startedAt, response.finishedAt),
    };
}

type ExactTurnFormationJob = Exclude<EvalFormationByJobResponse, {status: 'missing'}> & {
    jobKind: 'turn';
    conversationKey: string | null;
    sourceTurnJobIds: string[];
    consolidationModel: null;
};

function requireExactTurnJob(
    exact: EvalFormationByJobResponse,
    terminal: Exclude<EvalFormationResponse, {status: 'missing'}>,
): ExactTurnFormationJob {
    if (exact.status === 'missing') {
        throw new Error(`Terminal formation job ${terminal.jobId} is missing from its exact audit`);
    }
    if (
        exact.jobId !== terminal.jobId
        || exact.sourceRunId !== terminal.sourceRunId
        || exact.status !== terminal.status
        || exact.jobKind !== 'turn'
        || exact.sourceTurnJobIds.length !== 0
        || exact.consolidationModel !== null
    ) {
        throw new Error(`Exact formation audit does not match terminal turn job ${terminal.jobId}`);
    }
    if (
        exact.status === 'completed'
        && (
            !exact.phaseAuditComplete
            || exact.phasesTruncated
            || exact.finishedAt === null
            || exact.errorCode !== null
            || exact.errorMessage !== null
        )
    ) {
        throw new Error(`Completed formation job ${terminal.jobId} has no exact terminal audit`);
    }
    return {
        ...exact,
        jobKind: 'turn',
        conversationKey: exact.conversationKey,
        sourceTurnJobIds: [],
        consolidationModel: null,
    };
}

function toSkippedTelemetry(
    response: Extract<EvalFormationResponse, {status: 'missing'}>,
): SkippedFormationTelemetry {
    const admission = response.admission;
    if (admission?.status !== 'skipped') {
        throw new Error(`Source run ${response.sourceRunId} has no skipped formation admission`);
    }
    return {
        sourceRunId: response.sourceRunId,
        status: 'skipped',
        skipReason: admission.reason,
        admission: {...admission, status: 'skipped'},
        phases: response.phases,
        attempts: 0,
        extractedCandidates: 0,
        decisionCounts: emptyDecisionCounts(),
        publishedGraphEntries: 0,
        candidates: [],
        decisions: [],
        records: [],
        durationMs: null,
    };
}

function emptyDecisionCounts(): z.infer<typeof FormationDecisionCountsSchema> {
    return FormationDecisionCountsSchema.parse({
        ADD: 0,
        UPDATE: 0,
        NOOP: 0,
        INVALIDATE: 0,
    });
}

function durationBetween(start: string | null, end: string | null): number | null {
    if (start === null || end === null) return null;
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    return Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null;
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
