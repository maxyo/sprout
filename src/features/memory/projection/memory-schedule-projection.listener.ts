import {Injectable} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {AppConfig} from '../../../platform/config/app.config';
import type {WorkflowRunEventPayload} from '../../workflows/runtime/workflow-run-events';
import {buildAutomationIntent} from './memory-projection.builders';
import {isoInstant, readString} from './memory-projection.contracts';
import {MemoryProjectionMetricsService} from './memory-projection.metrics';
import {
    MemoryProjectionSourceService,
    type ScheduleRecord,
} from './memory-projection-sources';
import {MemoryProjectionWriterService} from './memory-projection.writer';
import {runProjectionSource} from './memory-run-projection.listener';

const LISTENER = 'schedules' as const;
const STEP_ID = 'memory-projection/schedule';

/**
 * The standing intention behind a schedule, refreshed each time it runs.
 *
 * The durable part is the intention — somebody decided this should happen
 * without being asked each time — and it is what answers "is anything already
 * watching this?". Whether the schedule is armed at this moment is not durable:
 * the scheduler owns it. It is written as `statusRaw` beside its `observedAt`,
 * `volatility: 'live'`, so retention retires it after its window rather than
 * letting a paused schedule read next year as a timeless fact.
 *
 * Keyed by the schedule id, so a schedule that fires every five minutes updates
 * one entry rather than adding one per firing.
 *
 * Like the other taps this hangs off the run's terminal event, because
 * schedules publish none. Creating or pausing a schedule is therefore not seen
 * here; the entry is refreshed the next time the schedule actually runs, which
 * is also the only moment at which "it is still armed" was observed rather than
 * assumed.
 */
@Injectable()
export class MemoryScheduleProjectionListener {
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
        if (!this.config.memoryProjectionSchedules) return;
        await this.writer.guard(LISTENER, payload.workflowRunId, async () => {
            const launch = await this.sources.runLaunch(payload.workflowRunId);
            // Not a scheduled run. Silent rather than counted, or every
            // interactive run in the system would emit a skip.
            if (launch === null) return;
            const scheduleId = readString(launch.callerContext.scheduleId);
            if (scheduleId === null) return;
            const schedule = await this.sources.schedule(scheduleId);
            if (schedule === null) {
                this.metrics.recordSkipped(LISTENER, 'source_unavailable');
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

            await this.writer.write({
                listener: LISTENER,
                source,
                candidates: [buildAutomationIntent({
                    scheduleId: schedule.id,
                    scheduleName: schedule.name,
                    workflowName: schedule.workflowName,
                    scheduleKind: schedule.scheduleKind,
                    cadence: scheduleCadence(schedule),
                    status: automationStatus(schedule.status),
                    observedAt,
                })],
                intent: {
                    trustTier: 'observed',
                    // `statusRaw` is a dated observation of something the
                    // scheduler owns, so it must expire.
                    volatility: 'live',
                    observedAt,
                    confidence: 1,
                    importance: 0.4,
                },
            });
        });
    }
}

/** How often, in words, or nothing when the kind does not have a cadence. */
export function scheduleCadence(schedule: ScheduleRecord): string | null {
    if (schedule.scheduleKind === 'cron') {
        return `on the cron schedule "${schedule.cronExpression}" (${schedule.timezone})`;
    }
    if (schedule.scheduleKind === 'interval' && schedule.intervalSeconds !== null) {
        return `every ${schedule.intervalSeconds} seconds`;
    }
    if (schedule.scheduleKind === 'once') return 'once, at a fixed time';
    if (schedule.scheduleKind === 'external_trigger') return 'whenever an external event arrives';
    if (schedule.scheduleKind === 'workflow_event') return 'whenever a workflow run finishes';
    return null;
}

/**
 * The scheduler's own status, mapped onto `AUTOMATION_STATUSES`. `disabled`
 * becomes `retired` because that is what the vocabulary calls an automation
 * that has been stopped for good rather than paused.
 */
export function automationStatus(status: string): string {
    if (status === 'paused') return 'paused';
    if (status === 'disabled') return 'retired';
    return 'active';
}
