import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {
    Brackets,
    DataSource,
    type EntityManager,
    type Repository,
    type UpdateQueryBuilder,
} from 'typeorm';
import {
    MEMORY_FORMATION_MAX_ATTEMPTS,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_JOB_TTL_MS,
    MEMORY_FORMATION_RETRY_BACKOFF_MS,
    MEMORY_CURATOR_VERSION,
    MemoryFormationCuratorReissueInputSchema,
    MemoryFormationEnqueueInputSchema,
    MemoryFormationCompletionInputSchema,
    MemoryFormationLeaseSchema,
    MemoryFormationSourceBindingSchema,
    MemoryFormationSourceTurnJobIdsSchema,
    type ClaimedMemoryFormationJob,
    type MemoryFormationCuratorReissueInput,
    type MemoryFormationEnqueueInput,
    type MemoryFormationCompletionInput,
    type MemoryFormationJob,
    type MemoryFormationLease,
    parsePersistedLlmParameters,
} from './memory-formation.contracts';
import {
    MemoryFormationJobEntity,
    type MemoryFormationJobStatus,
} from './memory-formation-job.entity';
import {
    parseMemoryFormationPublicationPlan,
    parseMemoryFormationPublicationReceipt,
    serializeMemoryFormationPublicationPlan,
    serializeMemoryFormationPublicationReceipt,
    type MemoryFormationPublicationPlan,
    type MemoryFormationPublicationReceipt,
} from './memory-formation-publication';
import {MemoryEvidenceRegistrySchema} from '../../../shared/contracts/memory-evidence';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {
    parseMemoryFormationSourceMaterial,
    serializeMemoryFormationSourceMaterial,
} from './memory-formation-material';
import {MemoryFormationPolicySnapshotSchema} from './memory-formation-policy';
import {
    emptyMemoryFormationPhaseAudit,
    failStartedMemoryFormationPhases,
    hasRequiredShadowMemoryFormationPhase,
    hasRequiredSettledMemoryFormationPhases,
    MemoryFormationPhaseTelemetryError,
    parseMemoryFormationPhaseAudit,
    serializeMemoryFormationPhaseAudit,
    settleMemoryFormationPhase,
    startMemoryFormationPhase,
    type MemoryFormationPhaseSettlementInput,
    type MemoryFormationPhaseStartInput,
    type MemoryFormationPhaseAudit,
    type MemoryFormationPhaseTelemetry,
} from './memory-formation-phase-telemetry';

export class MemoryFormationFenceError extends Error {
    readonly code = 'memory_formation_fence_lost' as const;

    constructor(jobId: string) {
        super(`Memory formation job "${jobId}" lost its execution lease.`);
        this.name = 'MemoryFormationFenceError';
    }
}

export type MemoryFormationAdmissionJobState = Readonly<{
    status: MemoryFormationJobStatus;
    availableAt: Date;
}>;

export type MemoryFormationCuratorReissueResult = Readonly<{
    replacementJobId: string;
    created: boolean;
}>;

const CURATOR_VERSION_SUPERSEDED = 'curator_version_superseded';

@Injectable()
export class MemoryFormationJobRepository {
    constructor(
        @InjectRepository(MemoryFormationJobEntity)
        private readonly jobs: Repository<MemoryFormationJobEntity>,
        private readonly dataSource: DataSource,
    ) {}

    async findByObservation(
        observationKey: string,
        curatorVersion: string,
        manager?: EntityManager,
    ): Promise<MemoryFormationJob | null> {
        const row = await this.repository(manager).findOne({
            where: {observationKey, curatorVersion},
        });
        return row === null ? null : this.toJob(row);
    }

    async findById(id: string, manager?: EntityManager): Promise<MemoryFormationJob | null> {
        const row = await this.repository(manager).findOne({where: {id}});
        return row === null ? null : this.toJob(row);
    }

    async findAdmissionStateBySourceRunId(
        sourceRunId: number,
        manager?: EntityManager,
        curatorVersion?: string,
    ): Promise<MemoryFormationAdmissionJobState | null> {
        if (!Number.isSafeInteger(sourceRunId) || sourceRunId <= 0) return null;
        const row = await this.repository(manager).findOne({
            select: {status: true, availableAt: true},
            where: {
                sourceRunId,
                jobKind: 'turn',
                ...(curatorVersion === undefined ? {} : {curatorVersion}),
            },
            order: {createdAt: 'DESC', id: 'DESC'},
        });
        if (row === null) return null;
        return Object.freeze({
            status: row.status,
            availableAt: new Date(row.availableAt),
        });
    }

    async listInactiveConversationKeys(
        inactiveBefore: Date,
        limit: number,
    ): Promise<readonly string[]> {
        const boundedLimit = Math.max(0, Math.min(Math.trunc(limit), 100));
        if (boundedLimit === 0) return [];
        const rows = await this.jobs.createQueryBuilder('job')
            .select('job.conversationKey', 'conversationKey')
            .where('job.jobKind = :jobKind', {jobKind: 'turn'})
            .andWhere('job.conversationKey IS NOT NULL')
            .andWhere(effectiveConversationTurnWhere('"job"'), effectiveTurnParams())
            .andWhere(`NOT EXISTS (
                SELECT 1 FROM "memory_formation_jobs" "cover"
                JOIN json_each("cover"."sourceTurnJobIdsJson") "covered_id"
                WHERE "cover"."jobKind" = 'consolidation'
                AND COALESCE("cover"."errorCode", '') <> :supersededErrorCode
                AND "cover"."conversationKey" = "job"."conversationKey"
                AND "covered_id"."value" = (
                    SELECT "latest_turn"."id"
                    FROM "memory_formation_jobs" "latest_turn"
                    WHERE "latest_turn"."jobKind" = 'turn'
                    AND "latest_turn"."conversationKey" = "job"."conversationKey"
                    AND ${effectiveConversationTurnWhere('"latest_turn"')}
                    ORDER BY "latest_turn"."createdAt" DESC,
                        "latest_turn"."sourceRunId" DESC,
                        "latest_turn"."id" DESC
                    LIMIT 1
                )
            )`)
            .groupBy('job.conversationKey')
            .having('COUNT(DISTINCT job.sourceRunId) >= :minimumTurns', {minimumTurns: 2})
            .andHaving('MAX(job.createdAt) <= :inactiveBefore', {inactiveBefore})
            .andHaving(
                `SUM(CASE WHEN job.status IN ('queued', 'deferred', 'running') `
                + 'THEN 1 ELSE 0 END) = 0',
            )
            .orderBy('MAX(job.createdAt)', 'ASC')
            .limit(boundedLimit)
            .getRawMany<{conversationKey: string}>();
        return rows.map(({conversationKey}) => conversationKey);
    }

    async listConversationTurns(
        conversationKey: string,
        limit: number,
        manager?: EntityManager,
    ): Promise<readonly MemoryFormationJob[]> {
        const boundedLimit = Math.max(0, Math.min(Math.trunc(limit), 100));
        if (boundedLimit === 0) return [];
        const rows = await this.repository(manager).createQueryBuilder('job')
            .where('job.jobKind = :jobKind', {jobKind: 'turn'})
            .andWhere('job.conversationKey = :conversationKey', {conversationKey})
            .andWhere(effectiveConversationTurnWhere('"job"'), effectiveTurnParams())
            .orderBy('job.createdAt', 'DESC')
            .addOrderBy('job.sourceRunId', 'DESC')
            .addOrderBy('job.id', 'DESC')
            .limit(boundedLimit)
            .getMany();
        const jobs: MemoryFormationJob[] = [];
        for (const row of rows) jobs.push(this.toJob(row));
        return jobs;
    }

    async hasConsolidationCovering(
        conversationKey: string,
        sourceTurnJobIds: readonly string[],
        manager?: EntityManager,
    ): Promise<boolean> {
        if (sourceTurnJobIds.length === 0) return false;
        const repository = this.repository(manager);
        const rows = await repository.createQueryBuilder('job')
            .select('job.sourceTurnJobIdsJson', 'sourceTurnJobIdsJson')
            .where('job.jobKind = :jobKind', {jobKind: 'consolidation'})
            .andWhere('job.conversationKey = :conversationKey', {conversationKey})
            .andWhere('COALESCE(job.errorCode, \'\') <> :supersededErrorCode', {
                supersededErrorCode: CURATOR_VERSION_SUPERSEDED,
            })
            .orderBy('job.createdAt', 'DESC')
            .addOrderBy('job.sourceRunId', 'DESC')
            .limit(100)
            .getRawMany<{sourceTurnJobIdsJson: string}>();
        const parsedRows = rows.map(({sourceTurnJobIdsJson}) =>
            MemoryFormationSourceTurnJobIdsSchema.parse(
                JSON.parse(sourceTurnJobIdsJson) as unknown,
            ));
        const allTurnIds = [...new Set([...sourceTurnJobIds, ...parsedRows.flat()])];
        const turnRows = await repository.createQueryBuilder('turn')
            .select('turn.id', 'id')
            .addSelect('turn.sourceRunId', 'sourceRunId')
            .where('turn.id IN (:...allTurnIds)', {allTurnIds})
            .getRawMany<{id: string; sourceRunId: number}>();
        const sourceRuns = new Map(turnRows.map(({id, sourceRunId}) => [id, sourceRunId]));
        const required = new Set(sourceTurnJobIds.map((id) => logicalTurnKey(id, sourceRuns)));
        return parsedRows.some((ids) => {
            const covered = new Set(ids.map((id) => logicalTurnKey(id, sourceRuns)));
            return [...required].every((key) => covered.has(key));
        });
    }

    async insertQueued(
        input: MemoryFormationEnqueueInput,
        manager?: EntityManager,
    ): Promise<MemoryFormationJob> {
        const parsed = MemoryFormationEnqueueInputSchema.parse(input);
        const source = MemoryFormationSourceBindingSchema.parse(parsed.source);
        const evidenceRegistryJson = JSON.stringify(
            parsed.evidenceRegistry ?? {version: 1, entries: []},
        );
        const row = this.repository(manager).create({
            id: parsed.id,
            jobKind: parsed.jobKind,
            observationKey: parsed.observationKey,
            curatorVersion: parsed.curatorVersion,
            extractionModel: parsed.extractionModel,
            reconcileModel: parsed.reconcileModel,
            sourceRunId: parsed.sourceRunId,
            sourceAgentName: parsed.sourceAgentName,
            formationPolicyJson: JSON.stringify(parsed.formationPolicy),
            teamId: parsed.teamId,
            conversationKey: parsed.conversationKey,
            sourceTurnJobIdsJson: JSON.stringify(parsed.sourceTurnJobIds),
            sourceWorkflowRunId: parsed.sourceWorkflowRunId,
            sourceWorkflowNodeId: parsed.sourceWorkflowNodeId,
            sourceWorkflowStepAttemptId: parsed.sourceWorkflowStepAttemptId,
            sourceMaterialJson: serializeMemoryFormationSourceMaterial(parsed.sourceMaterial),
            evidenceRegistryJson,
            sourceProvider: source.provider,
            sourceModel: source.model,
            sourceReasoningEffort: source.reasoningEffort,
            sourceLlmParametersJson: source.llmParameters === null
                ? null
                : JSON.stringify(source.llmParameters),
            requestingUserId: parsed.requestingUserId,
            credentialOwnerUserId: parsed.credentialOwnerUserId,
            credentialSource: parsed.credentialSource,
            memoryDefinitionDigest: parsed.memoryDefinitionDigest,
            status: parsed.status,
            availableAt: parsed.availableAt,
            attempts: 0,
            leaseEpoch: 0,
            leaseOwnerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            candidatesJson: null,
            decisionsJson: null,
            publishedEntryCount: null,
            publicationPlanJson: null,
            publicationReceiptJson: null,
            phaseTelemetryJson: serializeMemoryFormationPhaseAudit(
                emptyMemoryFormationPhaseAudit(),
            ),
            errorCode: null,
            errorMessage: null,
            errorAt: null,
            startedAt: null,
            finishedAt: null,
            expiresAt: new Date(parsed.availableAt.getTime() + MEMORY_FORMATION_JOB_TTL_MS),
        });
        return this.toJob(await this.repository(manager).save(row));
    }

    async claimBatch(input: Readonly<{
        leaseOwnerId: string;
        now: Date;
        limit: number;
        leaseMs: number;
    }>): Promise<readonly ClaimedMemoryFormationJob[]> {
        const limit = Math.max(0, Math.min(Math.trunc(input.limit), 100));
        if (limit === 0) return [];
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            await failExhaustedLeases(repository, input.now);
            const candidates = await repository.createQueryBuilder('job')
                .where('job.availableAt <= :now', {now: input.now})
                .andWhere(new Brackets((eligible) => {
                    eligible.where('job.attempts < :maxAttempts', {
                        maxAttempts: MEMORY_FORMATION_MAX_ATTEMPTS,
                    }).orWhere('job.publicationPlanJson IS NOT NULL');
                }))
                .andWhere(new Brackets((where) => {
                    where.where('job.status IN (:...waiting)', {
                        waiting: ['queued', 'deferred'],
                    })
                        .orWhere(new Brackets((expired) => {
                            expired.where('job.status = :running', {running: 'running'})
                                .andWhere('job.leaseExpiresAt IS NOT NULL')
                                .andWhere('job.leaseExpiresAt <= :now', {now: input.now});
                        }));
                }))
                .andWhere(consolidationClaimFence('"job"'))
                .andWhere(`NOT EXISTS (
                    SELECT 1 FROM "memory_formation_jobs" "predecessor"
                    WHERE "predecessor"."requestingUserId" = "job"."requestingUserId"
                    AND "predecessor"."status" IN ('queued', 'deferred', 'running')
                    AND (
                        "job"."jobKind" <> 'turn'
                        OR "predecessor"."jobKind" = 'turn'
                    )
                    AND (
                        "predecessor"."createdAt" < "job"."createdAt"
                        OR (
                            "predecessor"."createdAt" = "job"."createdAt"
                            AND "predecessor"."id" < "job"."id"
                        )
                    )
                )`)
                .orderBy('job.createdAt', 'ASC')
                .addOrderBy('job.id', 'ASC')
                .take(limit)
                .getMany();

            const claimed: ClaimedMemoryFormationJob[] = [];
            for (const candidate of candidates) {
                const leaseToken = randomUUID();
                const leaseEpoch = candidate.leaseEpoch + 1;
                const attempt = candidate.publicationPlanJson === null
                    ? candidate.attempts + 1
                    : candidate.attempts;
                const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
                const reclaimedPhaseTelemetry = candidate.status === 'running'
                    ? failStartedMemoryFormationPhases(
                        phaseAudit(candidate),
                        {
                            attempt: candidate.attempts,
                            leaseEpoch: candidate.leaseEpoch,
                            errorCode: 'memory_formation_lease_expired',
                            now: input.now,
                        },
                    )
                    : phaseAudit(candidate);
                const update = repository.createQueryBuilder()
                    .update(MemoryFormationJobEntity)
                    .set({
                        status: 'running',
                        attempts: attempt,
                        leaseEpoch,
                        leaseOwnerId: input.leaseOwnerId,
                        leaseToken,
                        leaseExpiresAt,
                        phaseTelemetryJson: serializeNullablePhaseAudit(
                            reclaimedPhaseTelemetry,
                        ),
                        startedAt: candidate.startedAt ?? input.now,
                        finishedAt: null,
                    })
                    .where('id = :id', {id: candidate.id})
                    .andWhere('attempts = :attempts', {attempts: candidate.attempts})
                    .andWhere('leaseEpoch = :leaseEpoch', {leaseEpoch: candidate.leaseEpoch});
                if (candidate.status === 'queued' || candidate.status === 'deferred') {
                    update.andWhere('status = :waitingStatus', {
                        waitingStatus: candidate.status,
                    });
                } else {
                    update.andWhere('status = :running', {running: 'running'})
                        .andWhere('leaseToken = :previousLeaseToken', {
                            previousLeaseToken: candidate.leaseToken,
                        })
                        .andWhere('leaseExpiresAt IS NOT NULL')
                        .andWhere('leaseExpiresAt <= :now', {now: input.now});
                }
                update.andWhere(consolidationClaimFence('"memory_formation_jobs"'));
                const result = await withPhaseTelemetryCompareAndSwap(
                    update,
                    candidate.phaseTelemetryJson,
                ).execute();
                if (result.affected !== 1) continue;
                const row = await repository.findOneByOrFail({id: candidate.id});
                const lease = MemoryFormationLeaseSchema.parse({
                    jobId: row.id,
                    leaseOwnerId: input.leaseOwnerId,
                    leaseToken,
                    leaseEpoch,
                    attempt,
                    leaseExpiresAt,
                });
                claimed.push({job: this.toJob(row), lease});
            }
            return claimed;
        });
    }

    async renewLease(
        lease: MemoryFormationLease,
        now: Date,
        leaseMs: number,
    ): Promise<MemoryFormationLease> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        const leaseExpiresAt = new Date(now.getTime() + leaseMs);
        const result = await this.jobs.createQueryBuilder()
            .update(MemoryFormationJobEntity)
            .set({leaseExpiresAt})
            .where(fenceWhere(), fenceParams(parsed))
            .execute();
        if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
        return {...parsed, leaseExpiresAt};
    }

    async startPhase(
        lease: MemoryFormationLease,
        input: MemoryFormationPhaseStartInput,
        now: Date,
    ): Promise<MemoryFormationPhaseTelemetry> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const row = await repository.findOne({where: {id: parsed.jobId}});
            if (
                row === null
                || !hasFence(row, parsed)
                || row.publicationPlanJson !== null
            ) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            const previous = row.phaseTelemetryJson;
            const audit = startMemoryFormationPhase(
                phaseAudit(row),
                row.jobKind,
                parsed,
                input,
                now,
            );
            const result = await withPhaseTelemetryCompareAndSwap(
                repository.createQueryBuilder()
                    .update(MemoryFormationJobEntity)
                    .set({phaseTelemetryJson: serializeMemoryFormationPhaseAudit(audit)})
                    .where(fenceWhere(), fenceParams(parsed))
                    .andWhere('publicationPlanJson IS NULL'),
                previous,
            ).execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
            const entry = audit.phases.at(-1);
            if (entry === undefined) {
                throw new Error('Memory formation phase start was not persisted.');
            }
            return entry;
        });
    }

    async settlePhase(
        lease: MemoryFormationLease,
        input: MemoryFormationPhaseSettlementInput,
        now: Date,
    ): Promise<MemoryFormationPhaseTelemetry> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const row = await repository.findOne({where: {id: parsed.jobId}});
            if (row === null || !hasFence(row, parsed)) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            const previous = row.phaseTelemetryJson;
            const current = phaseAudit(row);
            if (current === null) {
                throw new MemoryFormationPhaseTelemetryError(
                    'Memory formation phase audit is unavailable.',
                );
            }
            const audit = settleMemoryFormationPhase(
                current,
                row.jobKind,
                parsed,
                input,
                now,
            );
            const result = await withPhaseTelemetryCompareAndSwap(
                repository.createQueryBuilder()
                    .update(MemoryFormationJobEntity)
                    .set({phaseTelemetryJson: serializeMemoryFormationPhaseAudit(audit)})
                    .where(fenceWhere(), fenceParams(parsed)),
                previous,
            ).execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
            const entry = audit.phases.find((phase) =>
                phase.jobId === parsed.jobId
                && phase.attempt === parsed.attempt
                && phase.leaseEpoch === parsed.leaseEpoch
                && phase.phase === input.phase
            );
            if (entry === undefined) {
                throw new Error('Memory formation phase settlement was not persisted.');
            }
            return entry;
        });
    }

    async reissueForCuratorVersion(
        lease: MemoryFormationLease,
        input: MemoryFormationCuratorReissueInput,
    ): Promise<MemoryFormationCuratorReissueResult> {
        const parsedLease = MemoryFormationLeaseSchema.parse(lease);
        const parsedInput = MemoryFormationCuratorReissueInputSchema.parse(input);
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const stale = await repository.findOne({where: {id: parsedLease.jobId}});
            if (
                stale === null
                || !hasFence(stale, parsedLease)
                || stale.publicationPlanJson !== null
                || stale.curatorVersion === parsedInput.curatorVersion
            ) {
                throw new MemoryFormationFenceError(parsedLease.jobId);
            }

            const replacementId = randomUUID();
            await repository.createQueryBuilder()
                .insert()
                .into(MemoryFormationJobEntity)
                .values(reissuedJobValues(stale, replacementId, parsedInput))
                .orIgnore()
                .execute();
            const replacement = await repository.findOne({
                where: {
                    observationKey: stale.observationKey,
                    curatorVersion: parsedInput.curatorVersion,
                },
            });
            if (replacement === null || !sameReissueSource(stale, replacement)) {
                throw new Error(
                    `Memory formation curator reissue collision for job "${stale.id}".`,
                );
            }

            const terminal = await repository.createQueryBuilder()
                .update(MemoryFormationJobEntity)
                .set({
                    status: 'failed',
                    leaseOwnerId: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    errorCode: CURATOR_VERSION_SUPERSEDED,
                    errorMessage: 'A current memory curator job replaced this stale job.',
                    errorAt: parsedInput.now,
                    finishedAt: parsedInput.now,
                    expiresAt: terminalExpiry(parsedInput.now),
                })
                .where(fenceWhere(), fenceParams(parsedLease))
                .andWhere('publicationPlanJson IS NULL')
                .andWhere('curatorVersion <> :curatorVersion', {
                    curatorVersion: parsedInput.curatorVersion,
                })
                .execute();
            if (terminal.affected !== 1) {
                throw new MemoryFormationFenceError(parsedLease.jobId);
            }
            return Object.freeze({
                replacementJobId: replacement.id,
                created: replacement.id === replacementId,
            });
        });
    }

    async complete(
        lease: MemoryFormationLease,
        completion: MemoryFormationCompletionInput,
        now: Date,
    ): Promise<void> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        const terminal = MemoryFormationCompletionInputSchema.parse(completion);
        const bytes = Buffer.byteLength(terminal.candidatesJson, 'utf8');
        if (bytes > MEMORY_FORMATION_MAX_CANDIDATE_BYTES) {
            throw new Error(
                `Memory formation candidates exceed ${MEMORY_FORMATION_MAX_CANDIDATE_BYTES} bytes.`,
            );
        }
        JSON.parse(terminal.candidatesJson) as unknown;
        if (terminal.decisionsJson !== null) JSON.parse(terminal.decisionsJson) as unknown;
        await this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const row = await repository.findOne({where: {id: parsed.jobId}});
            if (
                row === null
                || !hasFence(row, parsed)
                || row.publicationPlanJson !== null
            ) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            if (!hasRequiredShadowMemoryFormationPhase(
                phaseAudit(row),
                row.jobKind,
                parsed,
            )) {
                throw new MemoryFormationPhaseTelemetryError(
                    'Memory formation completion requires a settled primary model phase.',
                );
            }
            const result = await withPhaseTelemetryCompareAndSwap(
                repository.createQueryBuilder()
                .update(MemoryFormationJobEntity)
                .set({
                    status: 'completed',
                    candidatesJson: terminal.candidatesJson,
                    decisionsJson: terminal.decisionsJson,
                    publishedEntryCount: terminal.publishedEntryCount,
                    leaseOwnerId: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    errorCode: null,
                    errorMessage: null,
                    errorAt: null,
                    finishedAt: now,
                    expiresAt: terminalExpiry(now),
                })
                .where(fenceWhere(), fenceParams(parsed))
                .andWhere('publicationPlanJson IS NULL'),
                row.phaseTelemetryJson,
            ).execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
            await this.clearSourceRunAdmission(parsed.jobId, manager);
        });
    }

    async stagePublication(
        lease: MemoryFormationLease,
        plan: MemoryFormationPublicationPlan,
        _now: Date,
    ): Promise<void> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        const publicationPlanJson = serializeMemoryFormationPublicationPlan(plan);
        await this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const row = await repository.findOne({where: {id: parsed.jobId}});
            if (
                row === null
                || !hasFence(row, parsed)
                || row.publicationPlanJson !== null
                || row.publicationReceiptJson !== null
            ) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            if (!hasRequiredSettledMemoryFormationPhases(
                phaseAudit(row),
                row.jobKind,
                parsed.attempt,
                parsed.leaseEpoch,
            )) {
                throw new MemoryFormationPhaseTelemetryError(
                    'Memory formation publication cannot be staged before both model phases settle.',
                );
            }
            const result = await repository.createQueryBuilder()
                .update(MemoryFormationJobEntity)
                .set({publicationPlanJson})
                .where(fenceWhere(), fenceParams(parsed))
                .andWhere('publicationPlanJson IS NULL')
                .andWhere('publicationReceiptJson IS NULL')
                .andWhere('phaseTelemetryJson = :phaseTelemetryJson', {
                    phaseTelemetryJson: row.phaseTelemetryJson,
                })
                .execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
        });
    }

    async recordPublicationReceipt(
        lease: MemoryFormationLease,
        receipt: MemoryFormationPublicationReceipt,
        _now: Date,
    ): Promise<void> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        const publicationReceiptJson = serializeMemoryFormationPublicationReceipt(receipt);
        const result = await this.jobs.createQueryBuilder()
            .update(MemoryFormationJobEntity)
            .set({publicationReceiptJson})
            .where(fenceWhere(), fenceParams(parsed))
            .andWhere('publicationPlanJson IS NOT NULL')
            .andWhere('publicationReceiptJson IS NULL')
            .execute();
        if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
    }

    async completeStagedPublication(
        lease: MemoryFormationLease,
        planJson: string,
        receiptJson: string,
        now: Date,
    ): Promise<void> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        const plan = parseMemoryFormationPublicationPlan(planJson);
        const receipt = parseMemoryFormationPublicationReceipt(receiptJson);
        const terminal = MemoryFormationCompletionInputSchema.parse({
            candidatesJson: JSON.stringify(plan.extracted),
            decisionsJson: JSON.stringify(plan.decisions),
            publishedEntryCount: receipt.entryCount,
        });
        await this.dataSource.transaction(async (manager) => {
            const row = await this.repository(manager).findOne({where: {id: parsed.jobId}});
            if (row === null || !hasFence(row, parsed)) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            if (
                row.phaseTelemetryJson !== null
                && !hasRequiredSettledMemoryFormationPhases(
                    phaseAudit(row),
                    row.jobKind,
                    parsed.attempt,
                )
            ) {
                throw new MemoryFormationPhaseTelemetryError(
                    'Staged memory formation publication has incomplete phase telemetry.',
                );
            }
            const result = await this.repository(manager).createQueryBuilder()
                .update(MemoryFormationJobEntity)
                .set({
                    status: 'completed',
                    candidatesJson: terminal.candidatesJson,
                    decisionsJson: terminal.decisionsJson,
                    publishedEntryCount: terminal.publishedEntryCount,
                    leaseOwnerId: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    errorCode: null,
                    errorMessage: null,
                    errorAt: null,
                    finishedAt: now,
                    expiresAt: terminalExpiry(now),
                })
                .where(fenceWhere(), fenceParams(parsed))
                .andWhere('publicationPlanJson = :publicationPlanJson', {
                    publicationPlanJson: planJson,
                })
                .andWhere('publicationReceiptJson = :publicationReceiptJson', {
                    publicationReceiptJson: receiptJson,
                })
                .execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
            await this.clearSourceRunAdmission(parsed.jobId, manager);
        });
    }

    async fail(
        lease: MemoryFormationLease,
        error: Readonly<{code: string; message: string; retryable: boolean}>,
        now: Date,
        phaseSettlement?: MemoryFormationPhaseSettlementInput,
    ): Promise<'deferred' | 'failed'> {
        const parsed = MemoryFormationLeaseSchema.parse(lease);
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const row = await repository.findOne({where: {id: parsed.jobId}});
            if (row === null || !hasFence(row, parsed)) {
                throw new MemoryFormationFenceError(parsed.jobId);
            }
            const retry = error.retryable && (
                row.publicationPlanJson !== null
                || row.attempts < MEMORY_FORMATION_MAX_ATTEMPTS
            );
            const status: 'deferred' | 'failed' = retry ? 'deferred' : 'failed';
            const retryOrdinal = row.publicationPlanJson === null
                ? row.attempts
                : row.leaseEpoch;
            const availableAt = retry
                ? new Date(now.getTime() + retryBackoffMs(retryOrdinal))
                : row.availableAt;
            const settledPhaseAudit = settleFailedMemoryFormationPhase(
                phaseAudit(row),
                row.jobKind,
                parsed,
                error.code,
                phaseSettlement,
                now,
            );
            const result = await withPhaseTelemetryCompareAndSwap(
                repository.createQueryBuilder()
                    .update(MemoryFormationJobEntity)
                    .set({
                        status,
                        availableAt,
                        leaseOwnerId: null,
                        leaseToken: null,
                        leaseExpiresAt: null,
                        errorCode: error.code,
                        errorMessage: error.message,
                        errorAt: now,
                        phaseTelemetryJson: serializeNullablePhaseAudit(settledPhaseAudit),
                        finishedAt: retry ? null : now,
                        ...(retry ? {} : {expiresAt: terminalExpiry(now)}),
                    })
                    .where(fenceWhere(), fenceParams(parsed)),
                row.phaseTelemetryJson,
            ).execute();
            if (result.affected !== 1) throw new MemoryFormationFenceError(parsed.jobId);
            return status;
        });
    }

    async cleanupExpired(now: Date, limit: number): Promise<number> {
        const boundedLimit = Math.max(0, Math.min(Math.trunc(limit), 1_000));
        if (boundedLimit === 0) return 0;
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const rows = await repository.createQueryBuilder('job')
                .select('job.id', 'id')
                .addSelect('job.sourceRunId', 'sourceRunId')
                .addSelect('job.status', 'status')
                .where('job.expiresAt <= :now', {now})
                .andWhere('job.status IN (:...terminalStatuses)', {
                    terminalStatuses: ['completed', 'failed'],
                })
                .orderBy('job.expiresAt', 'ASC')
                .addOrderBy('job.id', 'ASC')
                .limit(boundedLimit)
                .getRawMany<{id: string; sourceRunId: number; status: MemoryFormationJobStatus}>();
            const ids = rows.map(({id}) => id);
            if (ids.length === 0) return 0;
            const completedSourceRunIds = [...new Set(rows
                .filter(({status}) => status === 'completed')
                .map(({sourceRunId}) => sourceRunId))];
            if (completedSourceRunIds.length > 0 && this.dataSource.hasMetadata(RunEntity)) {
                await manager.getRepository(RunEntity).createQueryBuilder()
                    .update(RunEntity)
                    .set({
                        memoryFormationAdmissionStatus: null,
                        memoryFormationAdmissionReason: null,
                        memoryFormationAdmissionRecordedAt: null,
                        memoryFormationAdmissionAvailableAt: null,
                    })
                    .where('id IN (:...sourceRunIds)', {sourceRunIds: completedSourceRunIds})
                    .andWhere('memoryFormationAdmissionStatus IS NOT NULL')
                    .execute();
            }
            const result = await repository.createQueryBuilder()
                .delete()
                .from(MemoryFormationJobEntity)
                .where('id IN (:...ids)', {ids})
                .execute();
            return result.affected ?? 0;
        });
    }

    private repository(manager?: EntityManager): Repository<MemoryFormationJobEntity> {
        return manager?.getRepository(MemoryFormationJobEntity) ?? this.jobs;
    }

    private async clearSourceRunAdmission(
        jobId: string,
        manager: EntityManager,
    ): Promise<void> {
        if (!this.dataSource.hasMetadata(RunEntity)) return;
        const row = await this.repository(manager).findOne({
            select: {sourceRunId: true},
            where: {id: jobId},
        });
        if (row === null) return;
        await manager.getRepository(RunEntity).createQueryBuilder()
            .update(RunEntity)
            .set({
                memoryFormationAdmissionStatus: null,
                memoryFormationAdmissionReason: null,
                memoryFormationAdmissionRecordedAt: null,
                memoryFormationAdmissionAvailableAt: null,
            })
            .where('id = :sourceRunId', {sourceRunId: row.sourceRunId})
            .andWhere('memoryFormationAdmissionStatus IS NOT NULL')
            .execute();
    }

    private toJob(row: MemoryFormationJobEntity): MemoryFormationJob {
        if (row.evidenceRegistryJson === null) {
            throw new Error(`Memory formation job "${row.id}" has no evidence registry.`);
        }
        return toJob(
            row,
            normalizeEvidenceRegistryJson(row.evidenceRegistryJson),
            row.sourceMaterialJson,
        );
    }
}

type ClaimOuterReference = '"job"' | '"memory_formation_jobs"';

function effectiveTurnParams(): Readonly<Record<string, string>> {
    return {
        currentCuratorVersion: MEMORY_CURATOR_VERSION,
        supersededErrorCode: CURATOR_VERSION_SUPERSEDED,
    };
}

function effectiveConversationTurnWhere(alias: string): string {
    return `(
        COALESCE(${alias}."errorCode", '') <> :supersededErrorCode
        AND NOT EXISTS (
            SELECT 1 FROM "memory_formation_jobs" "preferred_turn"
            WHERE "preferred_turn"."jobKind" = 'turn'
            AND "preferred_turn"."conversationKey" = ${alias}."conversationKey"
            AND "preferred_turn"."sourceRunId" = ${alias}."sourceRunId"
            AND COALESCE("preferred_turn"."errorCode", '') <> :supersededErrorCode
            AND (
                (
                    "preferred_turn"."curatorVersion" = :currentCuratorVersion
                    AND ${alias}."curatorVersion" <> :currentCuratorVersion
                )
                OR (
                    (
                        (
                            "preferred_turn"."curatorVersion" = :currentCuratorVersion
                            AND ${alias}."curatorVersion" = :currentCuratorVersion
                        )
                        OR (
                            "preferred_turn"."curatorVersion" <> :currentCuratorVersion
                            AND ${alias}."curatorVersion" <> :currentCuratorVersion
                        )
                    )
                    AND (
                        "preferred_turn"."createdAt" > ${alias}."createdAt"
                        OR (
                            "preferred_turn"."createdAt" = ${alias}."createdAt"
                            AND "preferred_turn"."id" > ${alias}."id"
                        )
                    )
                )
            )
        )
    )`;
}

function logicalTurnKey(
    id: string,
    sourceRuns: ReadonlyMap<string, number>,
): string {
    const sourceRunId = sourceRuns.get(id);
    return sourceRunId === undefined ? `job:${id}` : `run:${String(sourceRunId)}`;
}

function consolidationClaimFence(outer: ClaimOuterReference): string {
    return `(
        ${outer}."jobKind" <> 'consolidation'
        OR (
            ${outer}."conversationKey" IS NOT NULL
            AND NOT EXISTS (
                SELECT 1 FROM "memory_formation_jobs" "source_turn"
                WHERE "source_turn"."jobKind" = 'turn'
                AND "source_turn"."conversationKey" = ${outer}."conversationKey"
                AND "source_turn"."status" IN ('queued', 'deferred', 'running')
            )
            AND NOT EXISTS (
                SELECT 1 FROM "memory_formation_jobs" "conversation_predecessor"
                WHERE "conversation_predecessor"."jobKind" = 'consolidation'
                AND "conversation_predecessor"."conversationKey" = ${outer}."conversationKey"
                AND "conversation_predecessor"."status" IN ('queued', 'deferred', 'running')
                AND (
                    "conversation_predecessor"."createdAt" < ${outer}."createdAt"
                    OR (
                        "conversation_predecessor"."createdAt" = ${outer}."createdAt"
                        AND "conversation_predecessor"."id" < ${outer}."id"
                    )
                )
            )
        )
    )`;
}

function fenceWhere(): string {
    return 'id = :jobId AND status = :status AND attempts = :attempt '
        + 'AND leaseEpoch = :leaseEpoch AND leaseOwnerId = :leaseOwnerId '
        + 'AND leaseToken = :leaseToken';
}

function fenceParams(lease: MemoryFormationLease): Readonly<Record<string, unknown>> {
    return {
        jobId: lease.jobId,
        status: 'running',
        attempt: lease.attempt,
        leaseEpoch: lease.leaseEpoch,
        leaseOwnerId: lease.leaseOwnerId,
        leaseToken: lease.leaseToken,
    };
}

function hasFence(row: MemoryFormationJobEntity, lease: MemoryFormationLease): boolean {
    return row.status === 'running'
        && row.attempts === lease.attempt
        && row.leaseEpoch === lease.leaseEpoch
        && row.leaseOwnerId === lease.leaseOwnerId
        && row.leaseToken === lease.leaseToken;
}

function phaseAudit(row: MemoryFormationJobEntity): MemoryFormationPhaseAudit | null {
    return parseMemoryFormationPhaseAudit(row.phaseTelemetryJson, {
        jobId: row.id,
        jobKind: row.jobKind,
    });
}

function serializeNullablePhaseAudit(
    audit: ReturnType<typeof parseMemoryFormationPhaseAudit>,
): string | null {
    return audit === null ? null : serializeMemoryFormationPhaseAudit(audit);
}

function withPhaseTelemetryCompareAndSwap(
    query: UpdateQueryBuilder<MemoryFormationJobEntity>,
    previous: string | null,
): UpdateQueryBuilder<MemoryFormationJobEntity> {
    return previous === null
        ? query.andWhere('phaseTelemetryJson IS NULL')
        : query.andWhere('phaseTelemetryJson = :previousPhaseTelemetryJson', {
            previousPhaseTelemetryJson: previous,
        });
}

function settleFailedMemoryFormationPhase(
    audit: MemoryFormationPhaseAudit | null,
    jobKind: MemoryFormationJob['jobKind'],
    lease: MemoryFormationLease,
    errorCode: string,
    settlement: MemoryFormationPhaseSettlementInput | undefined,
    now: Date,
): MemoryFormationPhaseAudit | null {
    if (audit !== null && settlement !== undefined) {
        const pending = audit.phases.find((phase) =>
            phase.jobId === lease.jobId
            && phase.jobKind === jobKind
            && phase.attempt === lease.attempt
            && phase.leaseEpoch === lease.leaseEpoch
            && phase.phase === settlement.phase
        );
        if (pending?.status === 'started') {
            return settleMemoryFormationPhase(
                audit,
                jobKind,
                lease,
                settlement,
                now,
            );
        }
    }
    return failStartedMemoryFormationPhases(audit, {
        attempt: lease.attempt,
        leaseEpoch: lease.leaseEpoch,
        errorCode,
        now,
    });
}

async function failExhaustedLeases(
    repository: Repository<MemoryFormationJobEntity>,
    now: Date,
): Promise<void> {
    const exhausted = await repository.createQueryBuilder('job')
        .where('job.status = :running', {running: 'running'})
        .andWhere('job.attempts >= :maxAttempts', {
            maxAttempts: MEMORY_FORMATION_MAX_ATTEMPTS,
        })
        .andWhere('job.publicationPlanJson IS NULL')
        .andWhere('job.leaseExpiresAt IS NOT NULL')
        .andWhere('job.leaseExpiresAt <= :now', {now})
        .getMany();
    for (const row of exhausted) {
        const phaseTelemetryJson = serializeNullablePhaseAudit(
            failStartedMemoryFormationPhases(
                phaseAudit(row),
                {
                    attempt: row.attempts,
                    leaseEpoch: row.leaseEpoch,
                    errorCode: 'memory_formation_attempts_exhausted',
                    now,
                },
            ),
        );
        await withPhaseTelemetryCompareAndSwap(
            repository.createQueryBuilder()
                .update(MemoryFormationJobEntity)
                .set({
                    status: 'failed',
                    leaseOwnerId: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    phaseTelemetryJson,
                    errorCode: 'memory_formation_attempts_exhausted',
                    errorMessage: 'Memory formation model attempts were exhausted.',
                    errorAt: now,
                    finishedAt: now,
                    expiresAt: terminalExpiry(now),
                })
                .where('id = :id', {id: row.id})
                .andWhere('status = :running', {running: 'running'})
                .andWhere('attempts = :attempts', {attempts: row.attempts})
                .andWhere('leaseEpoch = :leaseEpoch', {leaseEpoch: row.leaseEpoch})
                .andWhere('leaseToken = :leaseToken', {leaseToken: row.leaseToken})
                .andWhere('publicationPlanJson IS NULL')
                .andWhere('leaseExpiresAt IS NOT NULL')
                .andWhere('leaseExpiresAt <= :now', {now}),
            row.phaseTelemetryJson,
        ).execute();
    }
}

function reissuedJobValues(
    stale: MemoryFormationJobEntity,
    id: string,
    input: MemoryFormationCuratorReissueInput,
): Omit<MemoryFormationJobEntity, 'createdAt' | 'updatedAt'> {
    return {
        id,
        jobKind: stale.jobKind,
        observationKey: stale.observationKey,
        curatorVersion: input.curatorVersion,
        extractionModel: stale.extractionModel,
        reconcileModel: stale.reconcileModel,
        sourceRunId: stale.sourceRunId,
        sourceAgentName: stale.sourceAgentName,
        formationPolicyJson: stale.formationPolicyJson,
        teamId: stale.teamId,
        conversationKey: stale.conversationKey,
        sourceTurnJobIdsJson: stale.sourceTurnJobIdsJson,
        sourceWorkflowRunId: stale.sourceWorkflowRunId,
        sourceWorkflowNodeId: stale.sourceWorkflowNodeId,
        sourceWorkflowStepAttemptId: stale.sourceWorkflowStepAttemptId,
        sourceMaterialJson: stale.sourceMaterialJson,
        evidenceRegistryJson: stale.evidenceRegistryJson,
        sourceProvider: stale.sourceProvider,
        sourceModel: stale.sourceModel,
        sourceReasoningEffort: stale.sourceReasoningEffort,
        sourceLlmParametersJson: stale.sourceLlmParametersJson,
        requestingUserId: stale.requestingUserId,
        credentialOwnerUserId: stale.credentialOwnerUserId,
        credentialSource: stale.credentialSource,
        memoryDefinitionDigest: input.memoryDefinitionDigest,
        status: 'queued',
        availableAt: input.now,
        attempts: 0,
        leaseEpoch: 0,
        leaseOwnerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetryJson: serializeMemoryFormationPhaseAudit(
            emptyMemoryFormationPhaseAudit(),
        ),
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: null,
        finishedAt: null,
        expiresAt: new Date(input.now.getTime() + MEMORY_FORMATION_JOB_TTL_MS),
    };
}

function sameReissueSource(
    stale: MemoryFormationJobEntity,
    replacement: MemoryFormationJobEntity,
): boolean {
    return replacement.jobKind === stale.jobKind
        && replacement.sourceRunId === stale.sourceRunId
        && replacement.sourceAgentName === stale.sourceAgentName
        && replacement.formationPolicyJson === stale.formationPolicyJson
        && replacement.teamId === stale.teamId
        && replacement.conversationKey === stale.conversationKey
        && replacement.sourceWorkflowRunId === stale.sourceWorkflowRunId
        && replacement.sourceWorkflowNodeId === stale.sourceWorkflowNodeId
        && replacement.sourceWorkflowStepAttemptId === stale.sourceWorkflowStepAttemptId
        && replacement.requestingUserId === stale.requestingUserId
        && replacement.credentialOwnerUserId === stale.credentialOwnerUserId
        && replacement.credentialSource === stale.credentialSource
        && replacement.sourceProvider === stale.sourceProvider;
}

function toJob(
    row: MemoryFormationJobEntity,
    evidenceRegistryJson: string,
    sourceMaterialJson: string | null,
): MemoryFormationJob {
    const persistedStatus: string = row.status;
    if (!isStatus(persistedStatus)) {
        throw new Error(
            `Memory formation job "${row.id}" has invalid status "${persistedStatus}".`,
        );
    }
    const source = MemoryFormationSourceBindingSchema.parse({
        provider: row.sourceProvider,
        model: row.sourceModel,
        reasoningEffort: row.sourceReasoningEffort,
        llmParameters: parsePersistedLlmParameters(
            row.sourceProvider === 'anthropic' ? 'anthropic' : 'openai',
            row.sourceLlmParametersJson,
        ),
    });
    const evidenceRegistry = MemoryEvidenceRegistrySchema.parse(
        JSON.parse(evidenceRegistryJson) as unknown,
    );
    const formationPolicy = MemoryFormationPolicySnapshotSchema.parse(
        JSON.parse(row.formationPolicyJson) as unknown,
    );
    const sourceMaterial = sourceMaterialJson === null
        ? null
        : parseMemoryFormationSourceMaterial(sourceMaterialJson);
    const credentialSource = row.credentialSource;
    if (credentialSource !== 'personal' && credentialSource !== 'team') {
        throw new Error(
            `Memory formation job "${row.id}" has invalid credential source.`,
        );
    }
    return Object.freeze({
        id: row.id,
        jobKind: row.jobKind,
        observationKey: row.observationKey,
        curatorVersion: row.curatorVersion,
        extractionModel: row.extractionModel,
        reconcileModel: row.reconcileModel,
        sourceRunId: row.sourceRunId,
        sourceAgentName: row.sourceAgentName,
        formationPolicy,
        teamId: row.teamId,
        conversationKey: row.conversationKey,
        sourceTurnJobIds: MemoryFormationSourceTurnJobIdsSchema.parse(
            JSON.parse(row.sourceTurnJobIdsJson) as unknown,
        ),
        sourceWorkflowRunId: row.sourceWorkflowRunId,
        sourceWorkflowNodeId: row.sourceWorkflowNodeId,
        sourceWorkflowStepAttemptId: row.sourceWorkflowStepAttemptId,
        sourceMaterial,
        evidenceRegistry,
        source,
        requestingUserId: row.requestingUserId,
        credentialOwnerUserId: row.credentialOwnerUserId,
        credentialSource,
        memoryDefinitionDigest: row.memoryDefinitionDigest,
        status: persistedStatus,
        availableAt: new Date(row.availableAt),
        attempts: row.attempts,
        leaseEpoch: row.leaseEpoch,
        leaseOwnerId: row.leaseOwnerId,
        leaseToken: row.leaseToken,
        leaseExpiresAt: copyDate(row.leaseExpiresAt),
        candidatesJson: row.candidatesJson,
        decisionsJson: row.decisionsJson,
        publishedEntryCount: row.publishedEntryCount,
        publicationPlanJson: row.publicationPlanJson,
        publicationReceiptJson: row.publicationReceiptJson,
        phaseTelemetry: phaseAudit(row),
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
        errorAt: copyDate(row.errorAt),
        startedAt: copyDate(row.startedAt),
        finishedAt: copyDate(row.finishedAt),
        expiresAt: new Date(row.expiresAt),
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
    });
}

function copyDate(value: Date | null): Date | null {
    return value === null ? null : new Date(value);
}

function isStatus(value: string): value is MemoryFormationJobStatus {
    return value === 'queued'
        || value === 'deferred'
        || value === 'running'
        || value === 'completed'
        || value === 'failed';
}

export function isMemoryFormationUniqueConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('UNIQUE constraint failed: memory_formation_jobs.observationKey')
        || message.includes('UQ_memory_formation_jobs_observation_curator');
}

export function retryBackoffMs(attempt: number): number {
    const index = Math.max(0, Math.min(
        Math.trunc(attempt) - 1,
        MEMORY_FORMATION_RETRY_BACKOFF_MS.length - 1,
    ));
    return MEMORY_FORMATION_RETRY_BACKOFF_MS[index];
}

function terminalExpiry(now: Date): Date {
    return new Date(now.getTime() + MEMORY_FORMATION_JOB_TTL_MS);
}

function normalizeEvidenceRegistryJson(value: string): string {
    const parsed: unknown = JSON.parse(value);
    const direct = MemoryEvidenceRegistrySchema.safeParse(parsed);
    if (direct.success) return JSON.stringify(direct.data);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
        return JSON.stringify(MemoryEvidenceRegistrySchema.parse(parsed));
    }
    const entries = parsed.entries.map((entry: unknown) => {
        if (!isRecord(entry)) return entry;
        return Object.fromEntries(
            Object.entries(entry).filter(([key]) => key !== 'excerpt'),
        );
    });
    return JSON.stringify(MemoryEvidenceRegistrySchema.parse({...parsed, entries}));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
