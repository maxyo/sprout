import {
    Inject,
    Injectable,
    Logger,
    Optional,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {
    WorkflowRunReportService,
    type ClaimedWorkflowRunReport,
} from '../../workflows/engine/state/workflow-run-report.service';
import {workflowRunUserId} from '../../workflows/engine/state/state-common';
import {
    WORKFLOW_RUN_PROGRESS_EVENT,
    type WorkflowRunEventPayload,
    type WorkflowRunProgressEventPayload,
} from '../../workflows/runtime/workflow-run-events';
import {redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {ChannelRegistryService} from './channel-registry.service';
import {workflowRunLaunchDestination} from './workflow-question-delivery';
import {
    isTerminalWorkflowRunReportStatus,
    renderWorkflowRunReportText,
    workflowRunReportDigest,
    type WorkflowRunReportView,
} from './workflow-run-report';
import {WorkflowRunReportViewService} from './workflow-run-report-view.service';
import {ChannelDeliveryError} from './channel-delivery.error';
import {WORKFLOW_APPROVAL_CHANGED_EVENT} from '../../approvals/approval.service';

const WorkflowRunReportListenerOptionsSchema = z.object({
    /** Floor between two publications of the same report. Bounds Slack's per-channel rate. */
    minUpdateIntervalMs: z.number().int().min(0).max(600_000).default(3_000),
    claimLeaseMs: z.number().int().min(1_000).max(600_000).default(30_000),
    maxConcurrentFlushes: z.number().int().min(1).max(64).default(4),
    maxAttempts: z.number().int().min(1).max(100).default(5),
    retryBaseDelayMs: z.number().int().min(0).max(3_600_000).default(1_000),
    retryMaxDelayMs: z.number().int().min(0).max(3_600_000).default(60_000),
    /** Safety-net sweep. Not the delivery path — see `reconcile`. */
    reconcileIntervalMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
    reconcileBatchSize: z.number().int().min(1).max(200).default(25),
    /** A run that never reaches a terminal state must not hold a report open forever. */
    maxLifetimeMs: z.number().int().min(60_000).default(86_400_000),
    retentionMs: z.number().int().min(60_000).default(604_800_000),
}).strict().superRefine((value, context) => {
    if (value.retryBaseDelayMs > value.retryMaxDelayMs) {
        context.addIssue({
            code: 'custom',
            message: 'retryBaseDelayMs must not exceed retryMaxDelayMs',
            path: ['retryBaseDelayMs'],
        });
    }
});

export type WorkflowRunReportListenerOptions =
    z.input<typeof WorkflowRunReportListenerOptionsSchema>;

export const WORKFLOW_RUN_REPORT_LISTENER_OPTIONS =
    Symbol('WORKFLOW_RUN_REPORT_LISTENER_OPTIONS');

export const DEFAULT_WORKFLOW_RUN_REPORT_LISTENER_OPTIONS =
    WorkflowRunReportListenerOptionsSchema.parse({});

/**
 * Slack API errors that will never succeed on retry: the target message or channel is gone, or the
 * bot may not edit it. Retrying these burns rate limit for nothing.
 */
const LEGACY_PERMANENT_CHANNEL_ERRORS: readonly string[] = [
    'channel_not_found',
    'message_not_found',
    'cant_update_message',
    'not_in_channel',
    'is_archived',
    'chat_not_found',
];

type PendingFlush = {timer: NodeJS.Timeout | null; immediate: boolean};

/**
 * Publishes and maintains the live workflow run report in the launch channel.
 *
 * Driven by engine progress events rather than a poll loop, but every render is rebuilt from
 * committed database state — the event is only a signal that something changed. That split is what
 * makes the report survive a restart: `messageId` and `renderDigest` are durable, so a fresh
 * process resumes editing the same message instead of posting a new one.
 */
@Injectable()
export class WorkflowRunReportListener
implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WorkflowRunReportListener.name);
    private readonly options: z.output<typeof WorkflowRunReportListenerOptionsSchema>;
    private readonly pending = new Map<string, PendingFlush>();
    private readonly active = new Set<Promise<void>>();
    private readonly activeRuns = new Set<string>();
    private readonly rerunAfterActive = new Map<string, boolean>();
    private reconcileTimer: NodeJS.Timeout | null = null;
    private reconciling = false;
    private stopped = false;

    public constructor(
        @InjectRepository(WorkflowRunEntity)
        private readonly runs: Repository<WorkflowRunEntity>,
        private readonly reports: WorkflowRunReportService,
        private readonly views: WorkflowRunReportViewService,
        private readonly channels: ChannelRegistryService,
        @Optional() @Inject(WORKFLOW_RUN_REPORT_LISTENER_OPTIONS)
        options?: WorkflowRunReportListenerOptions,
    ) {
        this.options = WorkflowRunReportListenerOptionsSchema.parse(options ?? {});
    }

    onApplicationBootstrap(): void {
        this.reconcileTimer = setInterval(
            () => void this.reconcile(),
            this.options.reconcileIntervalMs,
        );
        this.reconcileTimer.unref();
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopped = true;
        if (this.reconcileTimer !== null) clearInterval(this.reconcileTimer);
        this.reconcileTimer = null;
        for (const entry of this.pending.values()) {
            if (entry.timer !== null) clearTimeout(entry.timer);
        }
        this.pending.clear();
        await Promise.allSettled([...this.active]);
    }

    /**
     * Safety net, not the delivery mechanism.
     *
     * Events drive every normal update. This sweep exists for the one window an in-process event
     * cannot cover — a process dying between the transaction commit and the emit — plus reports
     * whose run stalled or whose rows have aged out. It finds work by comparing the recorded
     * observation against the run, so it costs one indexed join per interval when nothing drifted.
     */
    async reconcile(now = new Date()): Promise<{flushed: number; forceSettled: number; purged: number}> {
        if (this.reconciling || this.stopped) return {flushed: 0, forceSettled: 0, purged: 0};
        this.reconciling = true;
        try {
            let flushed = 0;
            for (const drifted of await this.reports.listDrifted(this.options.reconcileBatchSize)) {
                if (drifted.state === 'settled') {
                    // A recovered run can leave a terminal status; a report frozen on "failed"
                    // would then be lying.
                    if (isTerminalWorkflowRunReportStatus(drifted.status)) continue;
                    await this.reports.reopen(drifted.workflowRunId);
                }
                await this.flush(drifted.workflowRunId);
                flushed += 1;
            }
            let forceSettled = 0;
            const staleBefore = new Date(now.getTime() - this.options.maxLifetimeMs);
            for (const workflowRunId of await this.reports.listStale(
                staleBefore,
                this.options.reconcileBatchSize,
            )) {
                const settled = await this.reports.settleUnclaimed({
                    workflowRunId,
                    state: 'failed',
                    error: 'Workflow run report exceeded its maximum lifetime.',
                    now,
                });
                if (settled) forceSettled += 1;
            }
            const purged = await this.reports.purgeSettled(
                new Date(now.getTime() - this.options.retentionMs),
                this.options.reconcileBatchSize,
            );
            return {flushed, forceSettled, purged};
        } catch (error) {
            this.logger.warn(`Workflow run report reconcile failed: ${redactedError(error)}`);
            return {flushed: 0, forceSettled: 0, purged: 0};
        } finally {
            this.reconciling = false;
        }
    }

    @OnEvent(WORKFLOW_RUN_PROGRESS_EVENT)
    handleProgress(payload: WorkflowRunProgressEventPayload): void {
        this.schedule(
            payload.workflowRunId,
            isTerminalWorkflowRunReportStatus(payload.status),
        );
    }

    @OnEvent('workflow.run.completed')
    @OnEvent('workflow.run.failed')
    @OnEvent('workflow.run.cancelled')
    @OnEvent('workflow.run.recovery_required')
    handleTerminal(payload: WorkflowRunEventPayload): void {
        this.schedule(payload.workflowRunId, true);
    }

    /** Flushes a run now, bypassing the debounce. Used by the reconcile sweep. */
    async flushNow(workflowRunId: string): Promise<void> {
        await this.flush(workflowRunId);
    }

    async refreshApprovalReport(workflowRunId: string): Promise<void> {
        const report = await this.reports.find(workflowRunId);
        if (report?.state === 'settled') await this.reports.reopen(workflowRunId);
        await this.flush(workflowRunId);
    }

    @OnEvent(WORKFLOW_APPROVAL_CHANGED_EVENT)
    handleApprovalChanged(payload: {workflowRunId: string}): void {
        this.schedule(payload.workflowRunId, true);
    }

    private schedule(workflowRunId: string, immediate: boolean): void {
        if (this.stopped) return;
        if (this.activeRuns.has(workflowRunId)) {
            this.rerunAfterActive.set(
                workflowRunId,
                immediate || (this.rerunAfterActive.get(workflowRunId) ?? false),
            );
            return;
        }
        const existing = this.pending.get(workflowRunId);
        if (existing !== undefined) {
            // A terminal signal must not sit behind a debounce timer that a mid-run event started.
            if (immediate && !existing.immediate) {
                if (existing.timer !== null) clearTimeout(existing.timer);
                this.pending.delete(workflowRunId);
            } else {
                return;
            }
        }
        if (immediate || this.options.minUpdateIntervalMs === 0) {
            this.pending.set(workflowRunId, {timer: null, immediate: true});
            this.run(workflowRunId);
            return;
        }
        const timer = setTimeout(() => {
            this.run(workflowRunId);
        }, this.options.minUpdateIntervalMs);
        timer.unref();
        this.pending.set(workflowRunId, {timer, immediate: false});
    }

    private run(workflowRunId: string): void {
        this.pending.delete(workflowRunId);
        if (this.stopped) return;
        if (this.activeRuns.has(workflowRunId)) {
            this.rerunAfterActive.set(workflowRunId, true);
            return;
        }
        if (this.active.size >= this.options.maxConcurrentFlushes) {
            // Saturated: leave the row alone. It still carries drift, which the maintenance
            // reconcile sweep picks up, so nothing is lost — only delayed.
            return;
        }
        this.activeRuns.add(workflowRunId);
        const task = this.flush(workflowRunId).finally(() => {
            this.active.delete(task);
            this.activeRuns.delete(workflowRunId);
            const rerunImmediately = this.rerunAfterActive.get(workflowRunId);
            this.rerunAfterActive.delete(workflowRunId);
            if (rerunImmediately !== undefined) {
                this.schedule(workflowRunId, rerunImmediately);
            }
        });
        this.active.add(task);
    }

    private async flush(workflowRunId: string): Promise<void> {
        let claim: ClaimedWorkflowRunReport | null = null;
        try {
            claim = await this.reports.claim({
                workflowRunId,
                leaseMs: this.options.claimLeaseMs,
            });
            if (claim === null) return;
            await this.publish(claim);
        } catch (error) {
            this.logger.warn(
                `Workflow run report flush failed run=${workflowRunId}: ${redactedError(error)}`,
            );
            if (claim !== null) await this.settleFailure(claim, error);
        }
    }

    private async publish(claim: ClaimedWorkflowRunReport): Promise<void> {
        const run = await this.runs.findOneBy({id: claim.workflowRunId});
        if (run === null) {
            await this.reports.settle({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                state: 'failed',
                error: 'Workflow run no longer exists.',
            });
            return;
        }
        const destination = workflowRunLaunchDestination(run, workflowRunUserId(run));
        if (destination === null) {
            await this.reports.settle({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                state: 'unsupported',
                error: 'Workflow run has no complete launch destination.',
            });
            return;
        }
        // Rendered as the run's creator, not the report's viewer: nobody is "looking at" a
        // background publication, and the creator is the identity the run was admitted under.
        const view = await this.views.build({
            workflowRunId: claim.workflowRunId,
            requesterUserId: run.createdByUserId,
        });
        if (view === null) {
            await this.reports.settle({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                state: 'failed',
                error: 'Workflow run report view is unavailable.',
            });
            return;
        }

        // Both the settle decision and the recorded observation come from the view, never from the
        // `run` row read above: the view re-reads the run while building, so mixing the two could
        // record an observation that does not describe what was actually published — and the
        // reconcile sweep compares exactly that observation against the run.
        const terminal = isTerminalWorkflowRunReportStatus(view.status);
        const digest = workflowRunReportDigest(view);
        if (digest === claim.renderDigest && claim.messageId !== null) {
            // Nothing semantically changed. Record the observation so the reconcile sweep does not
            // treat this row as drifted, and spend no channel call.
            if (terminal) {
                await this.reports.settle({
                    workflowRunId: claim.workflowRunId,
                    claimToken: claim.claimToken,
                    state: 'settled',
                    error: null,
                    observedStatus: view.status,
                    observedCompletionSequence: view.completionSequence,
                });
                return;
            }
            await this.reports.release({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                observedStatus: view.status,
                observedCompletionSequence: view.completionSequence,
            });
            return;
        }

        const adapter = this.channels.tryGet(destination.channel);
        if (adapter === null) {
            // The channel may simply not be up yet; keep the row active and retry.
            await this.reports.retry({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                error: `Channel adapter "${destination.channel}" is not registered.`,
                retryDelayMs: this.retryDelay(claim.attempts),
            });
            return;
        }

        const rendered: WorkflowRunReportView = {...view, revision: claim.revision + 1};
        const report = adapter.report;
        if (claim.transportMode === 'slack_stream' && report !== undefined) {
            if (claim.messageId !== null) {
                await report.stopReportStream(
                    destination.context.channelId,
                    claim.messageId,
                    rendered,
                );
            }
            const converted = await this.reports.convertStreamToMessage({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
            });
            if (!converted) throw new Error('Workflow report lost its claim during stream conversion.');
        }

        const message = report === undefined
            ? renderWorkflowRunReportText(rendered)
            : report.renderReport(rendered);

        let messageId: string | null;
        if (claim.messageId === null) {
            const posted = report === undefined
                ? await adapter.client.postReply(destination.context, message)
                : await report.postReport(destination.context, message);
            messageId = posted.messageId;
        } else if (report === undefined) {
            await adapter.client.updateMessage(
                destination.context.channelId,
                claim.messageId,
                message,
            );
            messageId = claim.messageId;
        } else {
            await report.updateReport(
                destination.context.channelId,
                claim.messageId,
                message,
            );
            messageId = claim.messageId;
        }
        if (messageId === null) {
            // Ephemeral delivery: there is no handle to edit, so a live report is impossible here.
            await this.reports.settle({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                state: 'unsupported',
                error: 'Channel returned no editable message id.',
            });
            return;
        }
        await this.reports.commitRender({
            workflowRunId: claim.workflowRunId,
            claimToken: claim.claimToken,
            messageId,
            renderDigest: digest,
            observedStatus: view.status,
            observedCompletionSequence: view.completionSequence,
            settle: terminal,
        });
    }

    private async settleFailure(
        claim: ClaimedWorkflowRunReport,
        error: unknown,
    ): Promise<void> {
        const message = redactedError(error);
        const permanent = isPermanentChannelError(error, message);
        const exhausted = claim.attempts + 1 >= this.options.maxAttempts;
        try {
            if (permanent || exhausted) {
                await this.reports.settle({
                    workflowRunId: claim.workflowRunId,
                    claimToken: claim.claimToken,
                    state: 'failed',
                    error: message,
                });
                return;
            }
            await this.reports.retry({
                workflowRunId: claim.workflowRunId,
                claimToken: claim.claimToken,
                error: message,
                retryDelayMs: this.retryDelay(claim.attempts),
            });
        } catch (settlementError) {
            this.logger.warn(
                `Workflow run report ${claim.workflowRunId} lost its claim during settlement: `
                + redactedError(settlementError),
            );
        }
    }

    private retryDelay(attempts: number): number {
        const exponent = Math.max(0, Math.min(30, attempts));
        return Math.min(
            this.options.retryMaxDelayMs,
            this.options.retryBaseDelayMs * (2 ** exponent),
        );
    }
}

function isPermanentChannelError(error: unknown, message: string): boolean {
    if (error instanceof ChannelDeliveryError) return error.permanent;
    const normalized = message.toLowerCase();
    return LEGACY_PERMANENT_CHANNEL_ERRORS.some((code) => normalized.includes(code));
}

function redactedError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactWorkflowSensitiveString(message).slice(0, 4_000)
        || 'Workflow run report publication failed.';
}
