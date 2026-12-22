import {canReadWorkflowRun, canManageWorkflowRun} from './workflow-run-access';
import {randomUUID} from 'node:crypto';
import {Injectable, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository, type EntityManager} from 'typeorm';
import type {UserEntity} from '../../identity/users/user.entity';
import {
    WorkflowRunEntity,
    type WorkflowRunScope,
    type WorkflowRunStatus,
} from '../entities/workflow-run.entity';
import {WorkflowResultEnvelopeSchema} from '../engine/result-envelope';
import {WorkflowEngineStateConflictError} from '../engine/state/state-common';
import {WorkflowRunRelationService} from '../engine/state/workflow-run-relation.service';
import {WorkflowRunRelationEntity} from '../entities/workflow-engine-state.entities';
import {stableJson, stableSha256} from '../engine/common';

export type WorkflowRunSummary = {
    id: string;
    workflowName: string;
    scope: WorkflowRunScope;
    ownerUserId: string | null;
    direction: string | null;
    createdByUserId: string;
    status: WorkflowRunStatus;
    output: unknown;
    error: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
};

export class WorkflowRunInspectionError extends Error {
    override readonly name = 'WorkflowRunInspectionError';
}

@Injectable()
export class WorkflowRunService {
    constructor(
        @InjectRepository(WorkflowRunEntity)
        private readonly runs: Repository<WorkflowRunEntity>,
        @Optional()
        private readonly runRelations?: WorkflowRunRelationService,
    ) {}

    async getAccessibleRun(user: UserEntity, runId: string): Promise<WorkflowRunSummary | null> {
        const run = await this.runs.findOne({where: {id: runId}});
        if (run === null || !this.canAccess(user, run)) return null;
        return summarizeRun(run, this.canInspectFullOutput(user, run));
    }

    async cancelAccessibleRun(
        user: UserEntity,
        runId: string,
    ): Promise<
        | {ok: true; run: WorkflowRunSummary}
        | {ok: false; error: 'not_found' | 'not_running'}
    > {
        const relationService = this.runRelations
            ?? new WorkflowRunRelationService(this.runs.manager.connection);
        try {
            return await this.runs.manager.transaction(async (manager) => {
                const repository = manager.getRepository(WorkflowRunEntity);
                const run = await repository.findOne({where: {id: runId}});
                if (run === null || !this.canManage(user, run)) {
                    return {ok: false, error: 'not_found'};
                }
                if (run.status === 'cancelled') {
                    return {
                        ok: true,
                        run: summarizeRun(run, this.canInspectFullOutput(user, run)),
                    };
                }
                if (!isActiveRunStatus(run.status)) {
                    return {ok: false, error: 'not_running'};
                }
                await relationService.requestCancellationCascadeWithManager(manager, {
                    parentWorkflowRunId: run.id,
                    requestedAt: new Date(),
                });
                const saved = await repository.findOneByOrFail({id: run.id});
                return {
                    ok: true,
                    run: summarizeRun(saved, this.canInspectFullOutput(user, saved)),
                };
            });
        } catch (error) {
            if (error instanceof WorkflowEngineStateConflictError) {
                return {ok: false, error: 'not_running'};
            }
            throw error;
        }
    }

    canAccess(user: UserEntity, run: WorkflowRunEntity): boolean {
        return canReadWorkflowRun(user, run);
    }

    canManage(user: UserEntity, run: WorkflowRunEntity): boolean {
        return canManageWorkflowRun(user, run);
    }

    async cancelRecoveryRunWithManager(manager: EntityManager, user: UserEntity, runId: string): Promise<void> {
        if (user.role !== 'admin') throw new WorkflowEngineStateConflictError('Only an administrator can stop unresolved recovery.');
        const repository = manager.getRepository(WorkflowRunEntity);
        const run = await repository.findOneBy({id: runId});
        if (run === null || run.status !== 'recovery_required') throw new WorkflowEngineStateConflictError('The workflow is no longer awaiting recovery.');
        const current = parseRunEnvelope(run);
        const relations = manager.getRepository(WorkflowRunRelationEntity);
        const related = await relations.createQueryBuilder('relation')
            .where('relation.parentWorkflowRunId = :id AND relation.status IN (:...active)', {id: runId, active: ['active', 'cancelling']})
            .getExists();
        if (related) throw new WorkflowEngineStateConflictError('Stop active child workflows first; unresolved child runs must be handled with their parent.');
        const parentRelation = await relations.findOneBy({childWorkflowRunId: runId});
        if (parentRelation !== null) {
            const parent = await repository.findOneBy({id: parentRelation.parentWorkflowRunId});
            if (parent?.status !== 'cancelled') {
                throw new WorkflowEngineStateConflictError('Stop the parent recovery first.');
            }
            if (parentRelation.status !== 'recovery_required'
                || parentRelation.childExecutionEpoch !== current.runtimeMetadata.executionEpoch
                || parentRelation.terminalCompletionSequence !== run.completionSequence
                || parentRelation.terminalResultDigest !== stableSha256(current)) {
                throw new WorkflowEngineStateConflictError(`The child must retain its exact recovery attestation: relation status ${parentRelation.status}, relation epoch ${parentRelation.childExecutionEpoch}, result epoch ${current.runtimeMetadata.executionEpoch}, completion matches ${String(parentRelation.terminalCompletionSequence === run.completionSequence)}, digest matches ${String(parentRelation.terminalResultDigest === stableSha256(current))}.`);
            }
        }
        if (current.status !== 'recovery_required' || current.runtimeMetadata.executionEpoch > run.executionEpoch) {
            throw new WorkflowEngineStateConflictError('The recovery result does not match the current execution fence.');
        }
        const now = new Date();
        if (!(run.lockExpiresAt instanceof Date)
            || !Number.isFinite(run.lockExpiresAt.getTime())
            || run.lockExpiresAt.getTime() > now.getTime()) {
            throw new WorkflowEngineStateConflictError('Stopping recovery requires an expired, valid execution lease.');
        }
        const epoch = run.executionEpoch + 1;
        const envelope = WorkflowResultEnvelopeSchema.parse({...current, status: 'cancelled', recovery: null,
            error: {code: 'operator_cancelled_recovery', category: 'cancelled', message: 'Recovery stopped by an administrator. External action outcomes remain unresolved; no actions were replayed.', stepId: current.error.stepId, actionId: current.error.actionId},
            runtimeMetadata: {...current.runtimeMetadata, executionEpoch: epoch, finishedAt: now.toISOString(),
                durationMs: current.runtimeMetadata.startedAt === null ? null : Math.max(0, now.getTime() - Date.parse(current.runtimeMetadata.startedAt))}});
        const changed = await repository.createQueryBuilder().update().set({status: 'cancelled', executionEpoch: epoch,
            leaseToken: randomUUID(), cancellationRequestedAt: now, completionSequence: run.completionSequence + 1,
            heartbeatAt: now, lockExpiresAt: now, finishedAt: now, error: envelope.error?.message ?? null,
            outputsJson: null, recoveryJson: null, pendingPromptJson: null, resumeRequestedAt: null, resultEnvelopeJson: stableJson(envelope)})
            .where('id = :id AND status = :status AND executionEpoch = :epoch AND completionSequence = :sequence AND leaseToken = :lease', {
                id: run.id, status: 'recovery_required', epoch: run.executionEpoch, sequence: run.completionSequence, lease: run.leaseToken,
            }).andWhere('julianday("lockExpiresAt") <= julianday(:cancellationTime)', {
                cancellationTime: now.toISOString(),
            }).execute();
        if (changed.affected !== 1) throw new WorkflowEngineStateConflictError('Recovery changed before cancellation was recorded.');
    }

    canInspectFullOutput(user: UserEntity, run: WorkflowRunEntity): boolean {
        return canReadWorkflowRun(user, run);
    }

}

function summarizeRun(run: WorkflowRunEntity, includeOutput: boolean): WorkflowRunSummary {
    const envelope = parseRunEnvelope(run);
    return {
        id: run.id,
        workflowName: run.workflowName,
        scope: run.scope,
        ownerUserId: run.ownerUserId,
        direction: run.direction,
        createdByUserId: run.createdByUserId,
        status: envelope.status,
        output: includeOutput ? envelope.output : null,
        error: envelope.error?.message ?? null,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
    };
}

function parseRunEnvelope(run: WorkflowRunEntity) {
    let decoded: unknown;
    try {
        decoded = JSON.parse(run.resultEnvelopeJson) as unknown;
    } catch {
        throw new WorkflowRunInspectionError(
            `Workflow run "${run.id}" has an invalid persisted result envelope.`,
        );
    }
    const parsed = WorkflowResultEnvelopeSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.runId !== run.id || parsed.data.status !== run.status) {
        throw new WorkflowRunInspectionError(
            `Workflow run "${run.id}" result envelope does not match its persisted identity and state.`,
        );
    }
    if (parsed.data.status === 'completed' && parsed.data.output === undefined) {
        throw new WorkflowRunInspectionError(
            `Workflow run "${run.id}" completed without a persisted output.`,
        );
    }
    return parsed.data;
}

function isActiveRunStatus(status: WorkflowRunStatus): boolean {
    return status === 'queued'
        || status === 'running'
        || status === 'waiting'
        || status === 'cancelling';
}
