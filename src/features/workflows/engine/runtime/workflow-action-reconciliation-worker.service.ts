import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {DataSource, IsNull, LessThanOrEqual} from 'typeorm';
import {z} from 'zod';
import {
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
} from '../../entities/workflow-engine-state.entities';
import {WorkflowActionJournalEntity} from '../../entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {
    WorkflowActionFenceError,
    WorkflowActionProtocolError,
    WorkflowActionReconciliationLimitError,
    WorkflowActionSetService,
} from '../actions';
import {WorkflowPersistedActionSetSchema} from '../actions/action-contracts';
import {WorkflowEngineIntegrationCredentialBindingSchema} from '../action-admission';
import {Sha256DigestSchema} from '../common';
import {WorkflowRuntimePolicySchema, type WorkflowRuntimePolicy} from '../runtime-policy';
import {WorkflowLiveExecutableRegistryService} from './workflow-live-executable-registry.service';

const POLL_INTERVAL_MS = 2_000;
const MAX_CANDIDATE_RUNS = 8;
const MAX_RECONCILIATIONS_PER_TICK = 2;

const PersistedBindingsSchema = z.object({
    integrations: z.array(WorkflowEngineIntegrationCredentialBindingSchema).max(64),
}).loose();

const PersistedReconciliationMarkerSchema = z.object({
    state: z.enum(['pending', 'settled']),
    actionSetId: z.uuid(),
    actionDigest: Sha256DigestSchema,
    approvalStage: z.number().int().positive(),
    continuationAttempt: z.number().int().positive(),
    executionEpoch: z.number().int().positive(),
    leaseToken: z.string().min(1).max(256),
}).loose();

type PersistedReconciliationMarker = z.infer<
    typeof PersistedReconciliationMarkerSchema
>;

type ReconciliationCandidate = {
    run: WorkflowRunEntity;
    actionSet: WorkflowActionSetEntity;
    marker: PersistedReconciliationMarker | null;
};

export type WorkflowActionReconciliationPollResult =
    | {status: 'idle'}
    | {status: 'processed'; workflowRunId: string; actionSetId: string};

@Injectable()
export class WorkflowActionReconciliationWorkerService
implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WorkflowActionReconciliationWorkerService.name);
    private readonly workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
    private readonly shutdown = new AbortController();
    private timer: NodeJS.Timeout | null = null;
    private activePoll: Promise<void> | null = null;
    private stopped = false;

    public constructor(
        private readonly dataSource: DataSource,
        private readonly actionSets: WorkflowActionSetService,
        private readonly liveExecutables?: WorkflowLiveExecutableRegistryService,
    ) {}

    onApplicationBootstrap(): void {
        this.stopped = false;
        this.startPoll();
        this.timer = setInterval(() => {
            this.startPoll();
        }, POLL_INTERVAL_MS);
        this.timer.unref();
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopped = true;
        this.shutdown.abort(new Error('Workflow action reconciliation worker is stopping.'));
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        await this.activePoll;
    }

    async pollOnce(now = new Date()): Promise<WorkflowActionReconciliationPollResult> {
        const candidate = await this.findCandidate(now);
        if (candidate === null) return {status: 'idle'};
        await this.reconcileCandidate(candidate);
        return {
            status: 'processed',
            workflowRunId: candidate.run.id,
            actionSetId: candidate.actionSet.id,
        };
    }

    private startPoll(): void {
        if (this.stopped || this.activePoll !== null) return;
        const poll = this.poll();
        this.activePoll = poll;
        void poll.finally(() => {
            if (this.activePoll === poll) this.activePoll = null;
        });
    }

    private async poll(): Promise<void> {
        try {
            for (
                let processed = 0;
                processed < MAX_RECONCILIATIONS_PER_TICK && !this.stopped;
                processed += 1
            ) {
                const result = await this.pollOnce();
                if (result.status === 'idle') return;
            }
        } catch (error) {
            if (this.stopped && isAbortError(error)) return;
            if (
                error instanceof WorkflowActionFenceError
                || error instanceof WorkflowActionReconciliationLimitError
            ) {
                this.logger.debug(
                    `Workflow action reconciliation candidate changed: ${errorMessage(error)}`,
                );
                return;
            }
            this.logger.warn(
                `Workflow action reconciliation failed closed and will retry: `
                + errorMessage(error),
            );
        }
    }

    private async findCandidate(now: Date): Promise<ReconciliationCandidate | null> {
        const runs = await this.dataSource.getRepository(WorkflowRunEntity).find({
            select: {id: true},
            where: {
                status: 'recovery_required',
                cancellationRequestedAt: IsNull(),
                lockExpiresAt: LessThanOrEqual(now),
            },
            order: {finishedAt: 'ASC', id: 'ASC'},
            take: MAX_CANDIDATE_RUNS,
        });
        const actionSets = this.dataSource.getRepository(WorkflowActionSetEntity);
        const approvalUses = this.dataSource.getRepository(WorkflowApprovalUseEntity);
        for (const run of runs) {
            const candidates = await actionSets.find({
                select: {id: true, workflowRunId: true, actionDigest: true, approvalLevel: true,
                    knownContinuationAttempts: true, maxKnownContinuationAttemptsPerStage: true},
                where: {workflowRunId: run.id, status: 'ambiguous'},
                order: {createdAt: 'ASC', id: 'ASC'},
            });
            for (const actionSet of candidates) {
                if (
                    actionSet.approvalLevel !== 'none'
                    && !await approvalUses.existsBy({actionSetId: actionSet.id})
                ) {
                    continue;
                }
                const marker = await this.readMarker(actionSet);
                const attempt = marker?.state === 'pending'
                    ? marker.continuationAttempt
                    : actionSet.knownContinuationAttempts + 1;
                if (
                    attempt < 1
                    || attempt > actionSet.maxKnownContinuationAttemptsPerStage
                ) {
                    continue;
                }
                const selectedRun = await this.dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({id: run.id});
                const selectedAction = await actionSets.findOneByOrFail({id: actionSet.id});
                return {run: selectedRun, actionSet: selectedAction, marker};
            }
        }
        return null;
    }

    private async readMarker(
        actionSet: WorkflowActionSetEntity,
    ): Promise<PersistedReconciliationMarker | null> {
        const journals = await this.dataSource.getRepository(WorkflowActionJournalEntity)
            .find({select: {reconciliationJson: true}, where: {workflowRunId: actionSet.workflowRunId}});
        const markers = journals.flatMap((journal) => {
            if (journal.reconciliationJson === null) return [];
            let raw: unknown;
            try {
                raw = JSON.parse(journal.reconciliationJson) as unknown;
            } catch {
                return [];
            }
            const parsed = PersistedReconciliationMarkerSchema.safeParse(raw);
            if (
                !parsed.success
                || parsed.data.actionSetId !== actionSet.id
                || parsed.data.actionDigest !== actionSet.actionDigest
            ) {
                return [];
            }
            return [parsed.data];
        });
        if (markers.length === 0) return null;
        const canonical = markers[0];
        if (
            markers.some((marker) =>
                marker.state !== canonical.state
                || marker.approvalStage !== canonical.approvalStage
                || marker.continuationAttempt !== canonical.continuationAttempt
                || marker.executionEpoch !== canonical.executionEpoch
                || marker.leaseToken !== canonical.leaseToken
            )
        ) {
            throw new WorkflowActionProtocolError(
                `Action set "${actionSet.id}" has inconsistent reconciliation markers.`,
            );
        }
        return canonical;
    }

    private async reconcileCandidate(candidate: ReconciliationCandidate): Promise<void> {
        const policy = WorkflowRuntimePolicySchema.parse(
            JSON.parse(candidate.run.runtimePolicyJson) as unknown,
        );
        const bindings = this.loadBindings(candidate.run);
        const packageInvocationConfigs = this.hasPackageRuntimeAction(candidate.actionSet)
            ? await this.loadPackageInvocationConfigs(candidate.run)
            : [];
        const marker = candidate.marker;
        const continuationAttempt = marker?.state === 'pending'
            ? marker.continuationAttempt
            : candidate.actionSet.knownContinuationAttempts + 1;
        const expectedExecutionEpoch = marker?.state === 'pending'
            ? marker.executionEpoch - 1
            : candidate.run.executionEpoch;
        if (expectedExecutionEpoch < 0) {
            throw new WorkflowActionProtocolError(
                `Action set "${candidate.actionSet.id}" has an invalid persisted recovery epoch.`,
            );
        }
        const idempotencyKey = [
            'workflow-action-reconciliation',
            candidate.actionSet.id,
            `stage-${candidate.actionSet.approvalStage}`,
            `attempt-${continuationAttempt}`,
        ].join(':');
        const lease = await this.actionSets.acquireReconciliation({
            workflowRunId: candidate.run.id,
            actionSetId: candidate.actionSet.id,
            actionDigest: candidate.actionSet.actionDigest,
            expectedExecutionEpoch,
            expectedCompletionSequence: candidate.run.completionSequence,
            workerId: this.workerId,
            idempotencyKey,
            leaseTtlMs: policy.dependencyWait.leaseTtlMs,
        });
        const result = await this.actionSets.reconcile({
            workflowRunId: lease.workflowRunId,
            actionSetId: lease.actionSetId,
            actionDigest: lease.actionDigest,
            executionEpoch: lease.executionEpoch,
            leaseToken: lease.leaseToken,
            approvalStage: lease.approvalStage,
            continuationAttempt: lease.continuationAttempt,
            retryAfterMs: reconciliationBackoffMs(policy, lease.continuationAttempt),
        }, {
            signal: this.shutdown.signal,
            timeoutMs: Math.max(1, Math.min(
                policy.dependencyWait.leaseTtlMs - 1_000,
                60_000,
            )),
            bindings,
            packageInvocationConfigs,
        });
        this.logger.log(
            `Workflow action reconciliation ${candidate.run.id}/${candidate.actionSet.id} `
            + `attempt ${lease.continuationAttempt} settled as ${result.actionSet.outcome}.`,
        );
    }

    private loadBindings(run: WorkflowRunEntity) {
        let raw: unknown;
        try {
            raw = JSON.parse(run.connectionBindingsJson) as unknown;
        } catch (error) {
            throw new WorkflowActionProtocolError(
                `Workflow action reconciliation bindings are invalid: ${errorMessage(error)}`,
            );
        }
        return PersistedBindingsSchema.parse(raw).integrations;
    }

    private hasPackageRuntimeAction(actionSet: WorkflowActionSetEntity): boolean {
        let raw: unknown;
        try {
            raw = JSON.parse(actionSet.requestBytesJson) as unknown;
        } catch (error) {
            throw new WorkflowActionProtocolError(
                `Workflow action reconciliation snapshot is invalid: ${errorMessage(error)}`,
            );
        }
        return WorkflowPersistedActionSetSchema.parse(raw).actions.some(
            (action) => action.packageRuntimeBinding !== undefined,
        );
    }

    private async loadPackageInvocationConfigs(run: WorkflowRunEntity) {
        if (this.liveExecutables !== undefined) {
            return (await this.liveExecutables.resolve(run)).packageInvocationConfigs;
        }
        const live = WorkflowLiveExecutableRegistryService.get(run.id);
        if (live !== null) return live.packageInvocationConfigs;
        throw new WorkflowActionProtocolError(
            'Workflow action reconciliation cannot continue after the live definition was lost.',
        );
    }
}

function reconciliationBackoffMs(
    policy: WorkflowRuntimePolicy,
    continuationAttempt: number,
): number {
    const raw = policy.retry.initialBackoffMs
        * policy.retry.multiplier ** Math.max(0, continuationAttempt - 1);
    return Math.min(
        300_000,
        Math.max(5_000, Math.min(Math.max(5_000, policy.retry.maxBackoffMs), raw)),
    );
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error
        && (
            error.name === 'AbortError'
            || error.message.includes('worker is stopping')
        );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
