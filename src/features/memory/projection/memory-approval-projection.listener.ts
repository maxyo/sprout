import {Injectable} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {AppConfig} from '../../../platform/config/app.config';
import type {WorkflowRunEventPayload} from '../../workflows/runtime/workflow-run-events';
import {buildApprovalDecision} from './memory-projection.builders';
import {MemoryProjectionMetricsService} from './memory-projection.metrics';
import {MemoryProjectionSourceService} from './memory-projection-sources';
import {MemoryProjectionWriterService} from './memory-projection.writer';
import {runProjectionSource} from './memory-run-projection.listener';

const LISTENER = 'approvals' as const;
const STEP_ID = 'memory-projection/approval';
/** The remember contract admits five candidates per batch. */
const BATCH_SIZE = 5;

/**
 * A `Decision` for every approval on this run that was resolved **with a
 * written reason**, and nothing at all for the ones that were not.
 *
 * The filter is the whole point. An approval that was simply clicked through
 * records that someone was present, not what the team decided; remembering it
 * would leave entries that read, a quarter later, like a policy nobody wrote.
 * Only the `comment` decision carries text in this system — the channel
 * gateways pass a payload for nothing else — so "carries a comment" is exactly
 * "a person typed a reason", enforced by the shape of the data rather than by a
 * rule that could drift.
 *
 * The entry says in its own words that it is not authorization for a future
 * action, because it will be recalled far away from this file and "X was
 * approved" is precisely the sentence that would otherwise be reused as a
 * licence for the next X.
 *
 * The run terminal event is the trigger because approval resolution publishes
 * no event of its own: `ApprovalService.resolve` writes `resume_events` and
 * emits nothing. Approvals belonging to a run that never reaches a terminal
 * state are therefore never projected, which is the honest consequence of
 * having no outbox.
 */
@Injectable()
export class MemoryApprovalProjectionListener {
    constructor(
        private readonly config: AppConfig,
        private readonly writer: MemoryProjectionWriterService,
        private readonly sources: MemoryProjectionSourceService,
        private readonly metrics: MemoryProjectionMetricsService,
    ) {}

    @OnEvent('workflow.run.completed')
    async onCompleted(payload: WorkflowRunEventPayload): Promise<void> {
        await this.project(payload);
    }

    @OnEvent('workflow.run.failed')
    async onFailed(payload: WorkflowRunEventPayload): Promise<void> {
        await this.project(payload);
    }

    private async project(payload: WorkflowRunEventPayload): Promise<void> {
        if (!this.config.memoryProjectionApprovals) return;
        await this.writer.guard(LISTENER, payload.workflowRunId, async () => {
            const comments = await this.sources.commentedApprovals(payload.workflowRunId);
            if (comments.length === 0) return;
            const source = runProjectionSource(payload, STEP_ID);
            if (!MemoryProjectionWriterService.canWrite(source)) {
                this.metrics.recordSkipped(LISTENER, 'no_team');
                return;
            }
            const candidates = comments.map((comment) => buildApprovalDecision({
                waitRequestId: comment.waitRequestId,
                workflowName: comment.workflowName ?? payload.workflowName,
                subject: comment.subject,
                decision: comment.decision,
                comment: comment.comment,
                actor: comment.actor,
                resolvedAt: comment.resolvedAt,
                approvalLevel: comment.approvalLevel,
            }));

            for (let index = 0; index < candidates.length; index += BATCH_SIZE) {
                const batch = candidates.slice(index, index + BATCH_SIZE)
                    // Candidate refs are unique inside a batch, and every
                    // builder returns the same one.
                    .map((candidate, offset) => ({...candidate, ref: `approval-${offset}`}));
                await this.writer.write({
                    listener: LISTENER,
                    source,
                    candidates: batch,
                    intent: {
                        trustTier: 'observed',
                        // What a person said on one occasion does not go stale;
                        // it also does not become a standing permission, which
                        // is said in the entry's own text.
                        volatility: 'stable',
                        observedAt: comments[index]?.resolvedAt,
                        confidence: 1,
                        importance: 0.4,
                    },
                });
            }
        });
    }
}
