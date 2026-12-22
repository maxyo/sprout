import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource, In, IsNull, LessThanOrEqual, Not, type EntityManager} from 'typeorm';
import {
    WorkflowRunReportEntity,
    type WorkflowRunReportState,
    type WorkflowRunReportTransportMode,
} from '../../entities/workflow-run-report.entity';
import {WorkflowRunEntity, type WorkflowRunStatus} from '../../entities/workflow-run.entity';

export type ClaimedWorkflowRunReport = {
    workflowRunId: string;
    claimToken: string;
    transportMode: WorkflowRunReportTransportMode;
    messageId: string | null;
    renderDigest: string | null;
    revision: number;
    attempts: number;
    createdAt: Date;
};

export type WorkflowRunReportRenderCommit = {
    workflowRunId: string;
    claimToken: string;
    messageId: string;
    renderDigest: string;
    observedStatus: WorkflowRunStatus;
    observedCompletionSequence: number;
    settle: boolean;
    now?: Date;
};

export type WorkflowRunReportSettlement = {
    workflowRunId: string;
    claimToken: string;
    state: Exclude<WorkflowRunReportState, 'active'>;
    error?: string | null;
    observedStatus?: WorkflowRunStatus;
    observedCompletionSequence?: number;
    now?: Date;
};

export type WorkflowRunReportRetry = {
    workflowRunId: string;
    claimToken: string;
    error: string;
    retryDelayMs: number;
    now?: Date;
};

/** A report row whose recorded state has drifted from its run. */
export type DriftedWorkflowRunReport = {
    workflowRunId: string;
    state: WorkflowRunReportState;
    status: WorkflowRunStatus;
    completionSequence: number;
};

const MAX_ERROR_CHARS = 4_000;

@Injectable()
export class WorkflowRunReportService {
    public constructor(private readonly dataSource: DataSource) {}

    /**
     * Materializes the report row inside the caller's launch transaction.
     *
     * Idempotent on `workflowRunId` so relaunch/restore paths can call it unconditionally.
     */
    async createWithManager(
        manager: EntityManager,
        input: {
            workflowRunId: string;
            transportMode?: WorkflowRunReportTransportMode;
            now?: Date;
        },
    ): Promise<void> {
        const now = input.now ?? new Date();
        await manager.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .insert()
            .values({
                workflowRunId: input.workflowRunId,
                state: 'active',
                transportMode: input.transportMode ?? 'legacy_message',
                messageId: null,
                renderDigest: null,
                revision: 0,
                observedStatus: null,
                observedCompletionSequence: 0,
                renderedAt: null,
                availableAt: now,
                attempts: 0,
                claimToken: null,
                claimExpiresAt: null,
                lastError: null,
                settledAt: null,
            })
            .orIgnore()
            .execute();
    }

    async ensure(workflowRunId: string, now = new Date()): Promise<void> {
        await this.dataSource.transaction((manager) => this.createWithManager(manager, {
            workflowRunId,
            now,
        }));
    }

    async find(workflowRunId: string): Promise<WorkflowRunReportEntity | null> {
        return this.dataSource.getRepository(WorkflowRunReportEntity)
            .findOneBy({workflowRunId});
    }

    /**
     * Takes exclusive ownership of one report row.
     *
     * The lease exists for exactly one reason: the first publication is a `postMessage`, which is
     * not idempotent. Two concurrent flushes for the same run would otherwise post two messages.
     * Subsequent renders are `chat.update` and would be harmless.
     */
    async claim(input: {
        workflowRunId: string;
        leaseMs: number;
        now?: Date;
    }): Promise<ClaimedWorkflowRunReport | null> {
        const now = input.now ?? new Date();
        const claimToken = randomUUID();
        const claimExpiresAt = new Date(now.getTime() + input.leaseMs);
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowRunReportEntity);
            const updated = await repository.createQueryBuilder()
                .update()
                .set({claimToken, claimExpiresAt})
                .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
                .andWhere('state = :state', {state: 'active' satisfies WorkflowRunReportState})
                .andWhere('availableAt <= :now', {now})
                .andWhere('(claimToken IS NULL OR claimExpiresAt <= :now)', {now})
                .execute();
            if (updated.affected !== 1) return null;
            const row = await repository.findOneBy({workflowRunId: input.workflowRunId});
            if (row === null || row.claimToken !== claimToken) return null;
            return {
                workflowRunId: row.workflowRunId,
                claimToken,
                transportMode: row.transportMode,
                messageId: row.messageId,
                renderDigest: row.renderDigest,
                revision: row.revision,
                attempts: row.attempts,
                createdAt: row.createdAt,
            };
        });
    }

    /** Releases the lease without recording a render — used when nothing changed. */
    async release(input: {
        workflowRunId: string;
        claimToken: string;
        observedStatus?: WorkflowRunStatus;
        observedCompletionSequence?: number;
    }): Promise<void> {
        await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                claimToken: null,
                claimExpiresAt: null,
                ...(input.observedStatus === undefined
                    ? {}
                    : {observedStatus: input.observedStatus}),
                ...(input.observedCompletionSequence === undefined
                    ? {}
                    : {observedCompletionSequence: input.observedCompletionSequence}),
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .execute();
    }

    async recordMessageId(input: {
        workflowRunId: string;
        claimToken: string;
        messageId: string;
    }): Promise<boolean> {
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({messageId: input.messageId})
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .execute();
        return updated.affected === 1;
    }

    async convertStreamToMessage(input: {
        workflowRunId: string;
        claimToken: string;
    }): Promise<boolean> {
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({transportMode: 'legacy_message'})
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .andWhere('transportMode = :transportMode', {transportMode: 'slack_stream'})
            .execute();
        return updated.affected === 1;
    }

    async commitRender(input: WorkflowRunReportRenderCommit): Promise<boolean> {
        const now = input.now ?? new Date();
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                messageId: input.messageId,
                renderDigest: input.renderDigest,
                revision: () => '"revision" + 1',
                observedStatus: input.observedStatus,
                observedCompletionSequence: input.observedCompletionSequence,
                renderedAt: now,
                availableAt: now,
                attempts: 0,
                lastError: null,
                claimToken: null,
                claimExpiresAt: null,
                ...(input.settle
                    ? {state: 'settled' satisfies WorkflowRunReportState, settledAt: now}
                    : {}),
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .execute();
        return updated.affected === 1;
    }

    async settle(input: WorkflowRunReportSettlement): Promise<boolean> {
        const now = input.now ?? new Date();
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                state: input.state,
                settledAt: now,
                claimToken: null,
                claimExpiresAt: null,
                lastError: boundedError(input.error ?? null),
                ...(input.observedStatus === undefined
                    ? {}
                    : {observedStatus: input.observedStatus}),
                ...(input.observedCompletionSequence === undefined
                    ? {}
                    : {observedCompletionSequence: input.observedCompletionSequence}),
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .execute();
        return updated.affected === 1;
    }

    /** Settles a row we do not hold a claim on (maintenance force-settle). */
    async settleUnclaimed(input: {
        workflowRunId: string;
        state: Exclude<WorkflowRunReportState, 'active'>;
        error: string;
        now?: Date;
    }): Promise<boolean> {
        const now = input.now ?? new Date();
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                state: input.state,
                settledAt: now,
                claimToken: null,
                claimExpiresAt: null,
                lastError: boundedError(input.error),
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('state = :state', {state: 'active' satisfies WorkflowRunReportState})
            .execute();
        return updated.affected === 1;
    }

    async retry(input: WorkflowRunReportRetry): Promise<boolean> {
        const now = input.now ?? new Date();
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                attempts: () => '"attempts" + 1',
                availableAt: new Date(now.getTime() + Math.max(0, input.retryDelayMs)),
                lastError: boundedError(input.error),
                claimToken: null,
                claimExpiresAt: null,
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId})
            .andWhere('claimToken = :claimToken', {claimToken: input.claimToken})
            .execute();
        return updated.affected === 1;
    }

    /**
     * Reopens a settled row.
     *
     * `settled` is not absorbing: `CHK_workflow_runs_lifecycle` permits a recovered run to move
     * from a terminal status back to an active one, at which point a report frozen on "failed"
     * would be lying.
     */
    async reopen(workflowRunId: string): Promise<boolean> {
        const updated = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder()
            .update()
            .set({
                state: 'active' satisfies WorkflowRunReportState,
                messageId: () => `CASE WHEN "transportMode" = 'slack_stream' THEN NULL ELSE "messageId" END`,
                renderDigest: () => `CASE WHEN "transportMode" = 'slack_stream' THEN NULL ELSE "renderDigest" END`,
                settledAt: null,
                availableAt: new Date(),
                attempts: 0,
                claimToken: null,
                claimExpiresAt: null,
            })
            .where('workflowRunId = :workflowRunId', {workflowRunId})
            .andWhere('state = :state', {state: 'settled' satisfies WorkflowRunReportState})
            .execute();
        return updated.affected === 1;
    }

    /**
     * Report rows whose recorded observation no longer matches their run.
     *
     * This is the safety net for the one window events cannot cover: a process that dies between
     * the transaction commit and the emit. It is not the primary delivery path.
     */
    async listDrifted(limit: number): Promise<DriftedWorkflowRunReport[]> {
        const rows = await this.dataSource.getRepository(WorkflowRunReportEntity)
            .createQueryBuilder('report')
            .innerJoin(WorkflowRunEntity, 'run', 'run.id = report.workflowRunId')
            .select([
                'report.workflowRunId AS "workflowRunId"',
                'report.state AS "state"',
                'run.status AS "status"',
                'run.completionSequence AS "completionSequence"',
            ])
            .where('report.state IN (:...states)', {
                states: ['active', 'settled'] satisfies WorkflowRunReportState[],
            })
            .andWhere('report.claimToken IS NULL')
            .andWhere(
                '(report.observedStatus IS NULL OR report.observedStatus <> run.status '
                + 'OR report.observedCompletionSequence <> run.completionSequence)',
            )
            .orderBy('report.availableAt', 'ASC')
            .limit(limit)
            .getRawMany<DriftedWorkflowRunReport>();
        return rows;
    }

    /** Force-settles reports whose run never reached a terminal state in time. */
    async listStale(olderThan: Date, limit: number): Promise<string[]> {
        const rows = await this.dataSource.getRepository(WorkflowRunReportEntity).find({
            select: {workflowRunId: true},
            where: {state: 'active', createdAt: LessThanOrEqual(olderThan)},
            order: {createdAt: 'ASC'},
            take: limit,
        });
        return rows.map((row) => row.workflowRunId);
    }

    async purgeSettled(olderThan: Date, limit: number): Promise<number> {
        const rows = await this.dataSource.getRepository(WorkflowRunReportEntity).find({
            select: {workflowRunId: true},
            where: {
                state: In(['settled', 'failed', 'unsupported'] satisfies WorkflowRunReportState[]),
                settledAt: LessThanOrEqual(olderThan),
            },
            order: {settledAt: 'ASC'},
            take: limit,
        });
        if (rows.length === 0) return 0;
        const deleted = await this.dataSource.getRepository(WorkflowRunReportEntity).delete({
            workflowRunId: In(rows.map((row) => row.workflowRunId)),
            settledAt: Not(IsNull()),
        });
        return deleted.affected ?? 0;
    }
}

function boundedError(error: string | null): string | null {
    return error === null ? null : error.slice(0, MAX_ERROR_CHARS);
}
