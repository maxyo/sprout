import {Injectable, Optional} from '@nestjs/common';
import {redactWorkflowSensitive} from '../features/workflows/runtime/workflow-redaction';
import {DataSource} from 'typeorm';
import {
    MemoryCandidateBatchEnvelopeSchema,
    type MemoryCandidate,
} from '../features/memory/memory-candidate';
import {MemoryFormationDecisionBatchSchema} from '../features/memory/formation/memory-formation-decisions';
import {MemoryFormationJobEntity} from '../features/memory/formation/memory-formation-job.entity';
import {
    MEMORY_CURATOR_VERSION,
    MemoryFormationSourceTurnJobIdsSchema,
} from '../features/memory/formation/memory-formation.contracts';
import {parseMemoryFormationPublicationPlan} from '../features/memory/formation/memory-formation-publication';
import {
    MemoryEvidenceRegistrySchema,
    MemorySubjectRefSchema,
    type MemoryEvidenceRegistry,
} from '../shared/contracts/memory-evidence';
import {
    readMemoryFormationTelemetry,
    type MemoryFormationAdmissionTelemetry,
    type MemoryFormationPhaseTelemetry,
} from '../features/memory/telemetry/memory-run-telemetry';
import {
    MemoryFormationLifecycleService,
    type MemoryFormationLifecycleNotice,
} from '../features/memory/formation/memory-formation-lifecycle.service';
import {
    parseMemoryFormationPhaseAudit,
    type MemoryFormationPhaseAudit,
    type MemoryFormationPhaseTelemetry as DurableMemoryFormationPhaseTelemetry,
} from '../features/memory/formation/memory-formation-phase-telemetry';

export type EvalFormationCandidate = Readonly<{
    ref: string;
    entity: string;
    evidenceRefs: readonly string[];
    subjectRefs: readonly string[];
    externalEvidence: readonly unknown[];
    observation: MemoryCandidate['observation'] | null;
    subjectKind: 'refs' | 'team' | null;
    diagnostic: Readonly<Record<string, unknown>>;
}>;

export type EvalFormationDecision = Readonly<{
    ref: string;
    action: 'ADD' | 'UPDATE' | 'NOOP' | 'INVALIDATE';
    reason?: 'changed' | 'wrong';
}>;

export type EvalFormationJobResponse =
    | {
        status: 'missing';
        sourceRunId: number;
        admission: MemoryFormationAdmissionTelemetry | null;
        phases: readonly MemoryFormationPhaseTelemetry[];
    }
    | {
        status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed';
        jobId: string;
        sourceRunId: number;
        curatorVersion: string;
        reconcileModel: string;
        sourceModel: string;
        sourceReasoningEffort: string | null;
        memoryDefinitionDigest: string;
        attempts: number;
        evidenceRegistry: MemoryEvidenceRegistry;
        candidates: readonly EvalFormationCandidate[];
        decisions: readonly EvalFormationDecision[];
        records: ReturnType<typeof parseMemoryFormationPublicationPlan>['execution']['records'];
        publishedEntryCount: number | null;
        errorCode: string | null;
        errorMessage: string | null;
        startedAt: string | null;
        finishedAt: string | null;
        admission: MemoryFormationAdmissionTelemetry | null;
        phases: readonly MemoryFormationPhaseTelemetry[];
    };

export type EvalFormationExactJobResponse =
    | {
        status: 'missing';
        jobId: string;
    }
    | {
        status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed';
        jobId: string;
        jobKind: 'turn' | 'consolidation';
        sourceRunId: number;
        conversationKey: string | null;
        sourceTurnJobIds: readonly string[];
        curatorVersion: string;
        extractionModel: string;
        consolidationModel: string | null;
        reconcileModel: string;
        sourceModel: string;
        sourceReasoningEffort: string | null;
        memoryDefinitionDigest: string;
        attempts: number;
        leaseEpoch: number;
        evidenceRegistry: MemoryEvidenceRegistry;
        candidates: readonly EvalFormationCandidate[];
        decisions: readonly EvalFormationDecision[];
        records: ReturnType<
            typeof parseMemoryFormationPublicationPlan
        >['execution']['records'];
        publishedEntryCount: number | null;
        errorCode: string | null;
        errorMessage: string | null;
        errorAt: string | null;
        startedAt: string | null;
        finishedAt: string | null;
        createdAt: string;
        updatedAt: string;
        admission: MemoryFormationAdmissionTelemetry | null;
        phaseAuditComplete: boolean;
        phasesTruncated: boolean;
        phases: readonly DurableMemoryFormationPhaseTelemetry[];
    };

@Injectable()
export class EvalFormationService {
    constructor(
        private readonly dataSource: DataSource,
        @Optional() private readonly formationLifecycle?: MemoryFormationLifecycleService,
    ) {}

    async bySourceRunId(sourceRunId: number): Promise<EvalFormationJobResponse> {
        const jobs = this.dataSource.getRepository(MemoryFormationJobEntity);
        const row = await jobs.findOne({
            where: {sourceRunId, jobKind: 'turn', curatorVersion: MEMORY_CURATOR_VERSION},
            order: {createdAt: 'DESC', id: 'DESC'},
        }) ?? await jobs.findOne({
            where: {sourceRunId, jobKind: 'turn'},
            order: {createdAt: 'DESC', id: 'DESC'},
        });
        const telemetry = readMemoryFormationTelemetry(sourceRunId);
        if (row === null) {
            const durable = telemetry.admission === null
                ? await this.formationLifecycle?.noticeForSourceRun(sourceRunId) ?? null
                : null;
            return {
                status: 'missing',
                sourceRunId,
                admission: telemetry.admission ?? admissionFromLifecycle(durable),
                phases: [],
            };
        }
        const audit = readPhaseAudit(row);
        const {decisions, records, candidates} = jobAudit(row);
        return {
            status: row.status,
            jobId: row.id,
            sourceRunId,
            curatorVersion: row.curatorVersion,
            reconcileModel: row.reconcileModel,
            sourceModel: row.sourceModel,
            sourceReasoningEffort: row.sourceReasoningEffort,
            memoryDefinitionDigest: row.memoryDefinitionDigest,
            attempts: row.attempts,
            evidenceRegistry: this.readEvidenceRegistry(row),
            candidates,
            decisions,
            records,
            publishedEntryCount: row.publishedEntryCount,
            errorCode: row.errorCode,
            errorMessage: row.errorMessage,
            startedAt: toIsoString(row.startedAt),
            finishedAt: toIsoString(row.finishedAt),
            admission: admissionFromJob(row, telemetry.admission),
            phases: legacyPhases(audit),
        };
    }

    async byJobId(jobId: string): Promise<EvalFormationExactJobResponse> {
        const row = await this.dataSource.getRepository(MemoryFormationJobEntity)
            .findOne({where: {id: jobId}});
        if (row === null) return {status: 'missing', jobId};
        const telemetry = row.jobKind === 'turn'
            ? readMemoryFormationTelemetry(row.sourceRunId)
            : null;
        const audit = readPhaseAudit(row);
        const {decisions, records, candidates} = jobAudit(row);
        return {
            status: row.status,
            jobId: row.id,
            jobKind: row.jobKind,
            sourceRunId: row.sourceRunId,
            conversationKey: row.conversationKey,
            sourceTurnJobIds: MemoryFormationSourceTurnJobIdsSchema.parse(
                JSON.parse(row.sourceTurnJobIdsJson) as unknown,
            ),
            curatorVersion: row.curatorVersion,
            extractionModel: row.extractionModel,
            consolidationModel: row.jobKind === 'consolidation'
                ? row.extractionModel
                : null,
            reconcileModel: row.reconcileModel,
            sourceModel: row.sourceModel,
            sourceReasoningEffort: row.sourceReasoningEffort,
            memoryDefinitionDigest: row.memoryDefinitionDigest,
            attempts: row.attempts,
            leaseEpoch: row.leaseEpoch,
            evidenceRegistry: this.readEvidenceRegistry(row),
            candidates,
            decisions,
            records,
            publishedEntryCount: row.publishedEntryCount,
            errorCode: row.errorCode,
            errorMessage: row.errorMessage,
            errorAt: toIsoString(row.errorAt),
            startedAt: toIsoString(row.startedAt),
            finishedAt: toIsoString(row.finishedAt),
            createdAt: new Date(row.createdAt).toISOString(),
            updatedAt: new Date(row.updatedAt).toISOString(),
            admission: telemetry === null
                ? null
                : admissionFromJob(row, telemetry.admission),
            phaseAuditComplete: audit !== null && audit.complete && !audit.truncated,
            phasesTruncated: audit?.truncated ?? false,
            phases: audit?.phases ?? [],
        };
    }

    private readEvidenceRegistry(row: MemoryFormationJobEntity): MemoryEvidenceRegistry {
        const serialized = row.evidenceRegistryJson;
        if (serialized === null) {
            throw new Error(`Memory formation job "${row.id}" has no evidence registry.`);
        }
        return MemoryEvidenceRegistrySchema.parse(JSON.parse(serialized) as unknown);
    }
}

function jobAudit(row: MemoryFormationJobEntity): Readonly<{
    decisions: readonly EvalFormationDecision[];
    records: ReturnType<typeof parseMemoryFormationPublicationPlan>['execution']['records'];
    candidates: readonly EvalFormationCandidate[];
}> {
    const plan = row.publicationPlanJson === null
        ? null
        : parseMemoryFormationPublicationPlan(row.publicationPlanJson);
    const decisions = row.decisionsJson === null
        ? plan?.decisions.decisions.map(({ref, action, reason}) => Object.freeze({
            ref,
            action,
            ...(reason === undefined || reason === null ? {} : {reason}),
        })) ?? []
        : MemoryFormationDecisionBatchSchema.parse(
            JSON.parse(row.decisionsJson) as unknown,
        ).decisions.map(({ref, action, reason}) => Object.freeze({
            ref,
            action,
            ...(reason === undefined || reason === null ? {} : {reason}),
        }));
    const records = plan?.execution.records ?? [];
    const candidates = row.candidatesJson === null
        ? plan?.extracted.candidates.map((candidate) => toEvalCandidate(candidate, plan)) ?? []
        : MemoryCandidateBatchEnvelopeSchema.parse(
            JSON.parse(row.candidatesJson) as unknown,
        ).candidates.map((candidate) => toEvalCandidate(candidate, plan));
    return {decisions, records, candidates};
}

function readPhaseAudit(row: MemoryFormationJobEntity): MemoryFormationPhaseAudit | null {
    return parseMemoryFormationPhaseAudit(row.phaseTelemetryJson, {
        jobId: row.id,
        jobKind: row.jobKind,
    });
}

function legacyPhases(
    audit: MemoryFormationPhaseAudit | null,
): readonly MemoryFormationPhaseTelemetry[] {
    return audit?.phases.flatMap((phase) => phase.durationMs === null
        ? []
        : [{
            phase: phase.phase,
            provider: phase.provider,
            model: phase.model,
            tokens: phase.tokens,
            tokenUsageComplete: phase.tokenUsageComplete,
            modelCallCount: phase.modelCallCount,
            modelCallCountComplete: phase.modelCallCountComplete,
            repairCount: phase.repairCount,
            durationMs: phase.durationMs,
        }]) ?? [];
}

function admissionFromJob(
    row: MemoryFormationJobEntity,
    telemetry: MemoryFormationAdmissionTelemetry | null,
): MemoryFormationAdmissionTelemetry {
    if (telemetry?.status === 'admitted') return telemetry;
    return Object.freeze({
        status: 'admitted',
        reason: null,
        recordedAt: new Date(row.createdAt).toISOString(),
        availableAt: null,
    });
}

function admissionFromLifecycle(
    notice: MemoryFormationLifecycleNotice | null,
): MemoryFormationAdmissionTelemetry | null {
    if (notice === null) return null;
    return Object.freeze({
        status: notice.status === 'pending' || notice.status === 'deferred'
            ? 'deferred'
            : 'skipped',
        reason: notice.reason,
        recordedAt: notice.recordedAt
            ?? notice.availableAt
            ?? new Date(0).toISOString(),
        availableAt: notice.availableAt,
    });
}

function toEvalCandidate(
    candidate: MemoryCandidate,
    plan: ReturnType<typeof parseMemoryFormationPublicationPlan> | null,
): EvalFormationCandidate {
    const subjectRefs = candidate.subject?.kind === 'refs'
        ? candidate.subject.refs.filter(
            (ref): ref is string => MemorySubjectRefSchema.safeParse(ref).success,
        )
        : [];
    const target = plan?.execution.request.targets[candidate.ref]
        ?? plan?.execution.request.evidenceTargets?.[candidate.ref];
    const data: Record<string, unknown> = {};
    for (const key of ['statement', 'title', 'attribute', 'category', 'status', 'state',
        'scope', 'condition', 'qualifier', 'value', 'unit', 'observedAt', 'validFrom', 'validTo']) {
        const value = candidate.data[key];
        if (typeof value === 'string') data[key] = value.slice(0, 2048);
        else if (value === null || typeof value === 'number' || typeof value === 'boolean') data[key] = value;
    }
    const publicationCandidate = redactWorkflowSensitive(
        plan?.execution.request.candidates.find(({ref}) => ref === candidate.ref) ?? candidate,
    );
    const publicationCandidateTruncated = Buffer.byteLength(JSON.stringify(publicationCandidate), 'utf8') > 8192;
    return Object.freeze({
        ref: candidate.ref,
        entity: candidate.entity,
        evidenceRefs: Object.freeze([...(candidate.evidenceRefs ?? [])]),
        subjectRefs: Object.freeze([...subjectRefs]),
        externalEvidence: Object.freeze([...(candidate.externalEvidence ?? [])]),
        observation: candidate.observation ?? null,
        subjectKind: candidate.subject?.kind ?? null,
        diagnostic: Object.freeze({
            data,
            publicationCandidate: publicationCandidateTruncated ? null : publicationCandidate,
            publicationCandidateTruncated,
            attribute: candidate.attribute ?? null,
            subject: candidate.subject ?? null,
            scalar: candidate.scalar ?? null,
            target: target === undefined ? null : {entity: target.entity, id: target.id},
            observedAt: plan?.execution.request.candidateIntents?.[candidate.ref]?.observedAt
                ?? plan?.execution.request.intent.observedAt ?? null,
        }),
    });
}

function toIsoString(value: Date | null): string | null {
    return value === null ? null : new Date(value).toISOString();
}
