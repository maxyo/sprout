import {Injectable} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {AppConfig} from '../../../platform/config/app.config';
import type {WorkflowRunEventPayload} from '../../workflows/runtime/workflow-run-events';
import {MemoryProjectionMetricsService} from './memory-projection.metrics';
import {
    MemoryProjectionWriterService,
    type MemoryProjectionSource,
} from './memory-projection.writer';
import {buildRunEpisode, buildRunLesson} from './memory-projection.builders';
import {
    failureSignature,
    isoInstant,
} from './memory-projection.contracts';
import {MemoryRunFailureLedger} from './memory-run-failure-ledger';

const LISTENER = 'workflow_runs' as const;
const STEP_ID = 'memory-projection/workflow-run';

/**
 * Every terminal workflow run becomes one `Episode`; a failure that repeats
 * also becomes one `RunLesson`.
 *
 * What it deliberately does not write: inputs, outputs, step results, or any
 * copy of the run's status as a standing fact. `workflow_runs` is the authority
 * for all of that and answers about it correctly forever, whereas a copy would
 * be a second answer that drifts. The episode is the account of the run — that
 * it happened, for whom, how it came out, and the failure message when there
 * was one — and `runId` points back at the authority.
 *
 * This is the highest-volume tap in the directory: one entry per terminal run.
 * That is the reason it is off by default and the reason the entries are
 * written `sourceKind: 'projection'` — retention's quarantine pass selects both
 * automatic source kinds and retires an entry that is never recalled, and it may
 * not touch an `agent_explicit` one.
 */
@Injectable()
export class MemoryRunProjectionListener {
    /**
     * Failure counts live here rather than in the graph. See
     * `MemoryRunFailureLedger` for why, and for what a restart costs.
     */
    private readonly ledger = new MemoryRunFailureLedger();

    constructor(
        private readonly config: AppConfig,
        private readonly writer: MemoryProjectionWriterService,
        private readonly metrics: MemoryProjectionMetricsService,
    ) {}

    @OnEvent('workflow.run.completed')
    async onCompleted(payload: WorkflowRunEventPayload): Promise<void> {
        await this.project(payload, false);
    }

    @OnEvent('workflow.run.failed')
    async onFailed(payload: WorkflowRunEventPayload): Promise<void> {
        await this.project(payload, true);
    }

    private async project(payload: WorkflowRunEventPayload, failed: boolean): Promise<void> {
        if (!this.config.memoryProjectionWorkflowRuns) return;
        await this.writer.guard(LISTENER, payload.workflowRunId, async () => {
            const source = runProjectionSource(payload, STEP_ID);
            if (!MemoryProjectionWriterService.canWrite(source)) {
                this.metrics.recordSkipped(LISTENER, 'no_team');
                return;
            }
            const occurredAt = isoInstant(
                payload.finishedAt ?? payload.updatedAt,
                new Date().toISOString(),
            );
            const episode = buildRunEpisode({
                workflowName: payload.workflowName,
                workflowRunId: payload.workflowRunId,
                status: payload.status,
                failed,
                error: payload.error,
                scope: payload.scope,
                launchedBy: payload.ownerUserId ?? payload.createdByUserId,
                occurredAt,
                startedAt: payload.startedAt,
                triggerAncestry: payload.triggerAncestry,
            });
            const lesson = failed ? this.lessonFor(payload, occurredAt) : null;

            await this.writer.write({
                listener: LISTENER,
                source,
                candidates: lesson === null ? [episode] : [episode, lesson],
                intent: {
                    trustTier: 'observed',
                    // A run that happened stays true; nothing about the episode
                    // goes stale, so it is not a live observation.
                    volatility: 'stable',
                    observedAt: occurredAt,
                    confidence: 1,
                    importance: failed ? 0.35 : 0.2,
                },
            });
        });
    }

    /**
     * The lesson, once the same failure has been seen often enough. Counting is
     * in process; the entry it produces is keyed by the signature, so however
     * often the threshold is crossed there is one lesson, not one per crossing.
     */
    private lessonFor(
        payload: WorkflowRunEventPayload,
        observedAt: string,
    ): ReturnType<typeof buildRunLesson> | null {
        const signature = failureSignature(payload.workflowName, payload.error);
        const observation = this.ledger.observe(signature, payload.workflowRunId);
        if (observation.occurrences < this.config.memoryProjectionRepeatedFailureThreshold) {
            return null;
        }
        return buildRunLesson({
            workflowName: payload.workflowName,
            occurrences: observation.occurrences,
            runIds: observation.runIds,
            error: payload.error,
            observedAt,
            signature,
        });
    }
}

/**
 * Ownership of anything projected from a run. A team run is owned by the team
 * and a personal run by its owner, exactly as the run itself is: memory must
 * not widen what the run could already see.
 */
export function runProjectionSource(
    payload: WorkflowRunEventPayload,
    stepId: string,
): MemoryProjectionSource {
    return {
        workflowName: payload.workflowName,
        runId: payload.workflowRunId,
        stepId,
        userId: payload.ownerUserId ?? payload.createdByUserId,
        teamId: payload.direction,
    };
}
