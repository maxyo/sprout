import {Injectable} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {AppConfig} from '../../../platform/config/app.config';
import type {WorkflowRunEventPayload} from '../../workflows/runtime/workflow-run-events';
import type {MemoryCandidate} from '../memory-candidate';
import type {MemoryEntryIntent} from '../memory.contracts';
import {buildIntegrationEpisode} from './memory-projection.builders';
import {isoInstant} from './memory-projection.contracts';
import {MemoryProjectionMetricsService} from './memory-projection.metrics';
import {MemoryProjectionSourceService} from './memory-projection-sources';
import {MemoryProjectionWriterService} from './memory-projection.writer';
import {runProjectionSource} from './memory-run-projection.listener';
import {
    correlationLabel,
    isProjectedProvider,
    readTriggerLaunch,
    triggerDetail,
    triggerSubject,
    type TriggerLaunch,
} from './memory-trigger-payload';

const LISTENER = 'triggers' as const;
const STEP_ID = 'memory-projection/trigger';

/**
 * Integration webhooks that started a workflow, projected without a model.
 *
 * A Jira or SCM webhook becomes an `Episode`: what happened, to what, when.
 * Deliberately not a `Task` or a repository record — that would be a mirror of
 * the tracker, carrying a status the tracker already answers correctly and this
 * copy would answer wrongly within the hour. The subject is carried in the tags
 * so a search for the issue key or the repository finds every episode about it.
 *
 * The trigger dispatcher publishes no event, so the tap hangs off the terminal
 * event of the run the trigger launched and reads that run's committed caller
 * context. The consequence is stated rather than hidden: an integration event
 * that matches no trigger, or whose workflow never terminates, is never
 * projected. Memory records what the system acted on.
 */
@Injectable()
export class MemoryTriggerProjectionListener {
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
        if (!this.config.memoryProjectionTriggers) return;
        await this.writer.guard(LISTENER, payload.workflowRunId, async () => {
            const launch = await this.sources.runLaunch(payload.workflowRunId);
            // A run with no trigger in its caller context was not started by a
            // webhook. Silent rather than counted: every interactive run in the
            // system would otherwise emit a skip.
            if (launch === null) return;
            const trigger = readTriggerLaunch(launch.callerContext);
            if (trigger === null) return;
            if (!isProjectedProvider(trigger.provider)) {
                this.metrics.recordSkipped(LISTENER, 'unsupported_source');
                return;
            }
            const source = runProjectionSource(payload, STEP_ID);
            if (!MemoryProjectionWriterService.canWrite(source)) {
                this.metrics.recordSkipped(LISTENER, 'no_team');
                return;
            }
            const observedAt = isoInstant(
                payload.startedAt ?? payload.finishedAt ?? payload.updatedAt,
                new Date().toISOString(),
            );
            const projected = integrationEpisode(trigger, launch.inputs, payload, observedAt);

            await this.writer.write({
                listener: LISTENER,
                source,
                candidates: [projected.candidate],
                intent: projected.intent,
            });
        });
    }
}

type ProjectedTrigger = Readonly<{candidate: MemoryCandidate; intent: MemoryEntryIntent}>;

function integrationEpisode(
    trigger: TriggerLaunch,
    inputs: Readonly<Record<string, unknown>>,
    payload: WorkflowRunEventPayload,
    occurredAt: string,
): ProjectedTrigger {
    return {
        candidate: buildIntegrationEpisode({
            provider: trigger.provider,
            triggerType: trigger.type,
            correlationId: trigger.correlationId,
            subject: triggerSubject(inputs) ?? correlationLabel(trigger.correlationId),
            detail: triggerDetail(inputs),
            occurredAt,
            workflowName: payload.workflowName,
            workflowRunId: payload.workflowRunId,
        }),
        intent: {
            trustTier: 'observed',
            // An episode is a thing that happened at a time; it does not go
            // stale, and it asserts nothing about the subject's state now.
            volatility: 'stable',
            observedAt: occurredAt,
            confidence: 1,
            importance: 0.3,
        },
    };
}
