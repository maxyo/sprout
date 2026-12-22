import {Injectable, Logger, Optional} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource, In} from 'typeorm';
import {ScheduledWorkflowEntity} from '../../schedules/entities/scheduled-workflow.entity';
import {ResumeEventEntity} from '../../workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {
    isRecord,
    parseJsonRecord,
    readString,
} from './memory-projection.contracts';

/**
 * Read-only access to the state a projection needs and its event does not
 * carry.
 *
 * Three of the four taps need more than the workflow run terminal event holds:
 * an approval's written comment lives in `resume_events`, a trigger's provider
 * and correlation live in the run's caller context, and a schedule's cadence
 * lives in `scheduled_workflows`. None of that reaches a listener as an event —
 * the emitters for approvals, triggers and schedules do not publish one — so
 * the terminal event is used as the commit point and the committed rows are
 * read here.
 *
 * The reads are deliberately narrow and never write. `DataSource` is injected
 * the way `ApprovalService` injects it, so no module wiring changes hands, and
 * it is optional so a context assembled without persistence degrades to "no
 * source" instead of failing to construct.
 */
@Injectable()
export class MemoryProjectionSourceService {
    private readonly logger = new Logger(MemoryProjectionSourceService.name);

    constructor(
        @Optional()
        @InjectDataSource()
        private readonly dataSource?: DataSource,
    ) {}

    /**
     * Approval resolutions for this run that carried a written comment.
     *
     * The comment is the whole filter. In this system a comment can only reach
     * `resume_events` through the `comment` decision — the channels pass a
     * payload for nothing else — so "has a non-empty comment" is exactly "a
     * person typed a reason", and a bare approve or deny is invisible here by
     * construction rather than by a rule that could drift.
     */
    async commentedApprovals(workflowRunId: string): Promise<readonly ApprovalComment[]> {
        if (this.dataSource === undefined) return [];
        try {
            const waits = await this.dataSource.getRepository(WaitRequestEntity).find({
                where: [
                    {workflowRunId, type: 'approval'},
                    {rootWorkflowRunId: workflowRunId, type: 'approval'},
                ],
                order: {createdAt: 'ASC', id: 'ASC'},
                take: MAX_APPROVALS_PER_RUN,
            });
            if (waits.length === 0) return [];
            const byId = new Map(waits.map((wait) => [wait.id, wait]));
            const events = await this.dataSource.getRepository(ResumeEventEntity).find({
                where: {waitRequestId: In([...byId.keys()])},
                order: {waitRequestId: 'ASC', sequence: 'ASC'},
            });
            const comments: ApprovalComment[] = [];
            for (const event of events) {
                const wait = byId.get(event.waitRequestId);
                if (wait === undefined) continue;
                const comment = readComment(event.payloadJson);
                if (comment === null) continue;
                comments.push({
                    waitRequestId: wait.id,
                    workflowName: wait.workflowName,
                    subject: approvalSubject(wait),
                    decision: resolutionDecision(event.type),
                    comment,
                    actor: readActor(event),
                    resolvedAt: event.createdAt.toISOString(),
                    approvalLevel: wait.approvalLevel,
                });
            }
            return comments;
        } catch (error) {
            this.logger.warn(`Approval projection source read failed: ${message(error)}`);
            return [];
        }
    }

    /**
     * How the run was launched: the caller context the launcher stored, plus
     * the inputs it was given. Both are already-committed run state.
     */
    async runLaunch(workflowRunId: string): Promise<RunLaunch | null> {
        if (this.dataSource === undefined) return null;
        try {
            const run = await this.dataSource.getRepository(WorkflowRunEntity).findOne({
                where: {id: workflowRunId},
                select: {id: true, callerContextJson: true, inputsJson: true},
            });
            if (run === null) return null;
            return {
                callerContext: parseJsonRecord(run.callerContextJson) ?? {},
                inputs: parseJsonRecord(run.inputsJson) ?? {},
            };
        } catch (error) {
            this.logger.warn(`Workflow run projection source read failed: ${message(error)}`);
            return null;
        }
    }

    async schedule(scheduleId: string): Promise<ScheduleRecord | null> {
        if (this.dataSource === undefined) return null;
        try {
            const schedule = await this.dataSource
                .getRepository(ScheduledWorkflowEntity)
                .findOne({where: {id: scheduleId}});
            if (schedule === null) return null;
            return {
                id: schedule.id,
                name: schedule.name,
                workflowName: schedule.workflowName,
                scheduleKind: schedule.scheduleKind,
                cronExpression: schedule.cronExpression,
                timezone: schedule.timezone,
                intervalSeconds: schedule.intervalSeconds,
                status: schedule.status,
            };
        } catch (error) {
            this.logger.warn(`Schedule projection source read failed: ${message(error)}`);
            return null;
        }
    }
}

/** A run can hold many approvals; this bounds one projection's reading. */
const MAX_APPROVALS_PER_RUN = 50;

export type ApprovalComment = Readonly<{
    waitRequestId: string;
    workflowName: string | null;
    subject: string;
    decision: 'approved' | 'rejected' | 'cancelled';
    comment: string;
    actor: string | null;
    resolvedAt: string;
    approvalLevel: string | null;
}>;

export type RunLaunch = Readonly<{
    callerContext: Readonly<Record<string, unknown>>;
    inputs: Readonly<Record<string, unknown>>;
}>;

export type ScheduleRecord = Readonly<{
    id: string;
    name: string;
    workflowName: string;
    scheduleKind: string;
    cronExpression: string;
    timezone: string;
    intervalSeconds: number | null;
    status: string;
}>;

function readComment(payloadJson: string | null): string | null {
    const payload = parseJsonRecord(payloadJson);
    if (payload === null) return null;
    return readString(payload.comment);
}

function readActor(event: ResumeEventEntity): string | null {
    const actor = parseJsonRecord(event.actorJson);
    const named = actor === null
        ? null
        : readString(actor.displayName) ?? readString(actor.externalUserId) ?? readString(actor.userId);
    return named ?? readString(event.actorUserId);
}

function resolutionDecision(type: string): 'approved' | 'rejected' | 'cancelled' {
    if (type === 'wait_request.resumed') return 'approved';
    if (type === 'wait_request.cancelled') return 'cancelled';
    return 'rejected';
}

/**
 * What the approval was about, in words. The prompt carries the tool name for a
 * tool approval; everything else falls back to the subject kind, which is a
 * bounded vocabulary rather than free text.
 */
function approvalSubject(wait: WaitRequestEntity): string {
    const prompt = parseJsonRecord(wait.promptJson);
    const toolName = prompt === null ? null : readString(prompt.toolName);
    if (toolName !== null) return `the tool "${toolName}"`;
    const nested = prompt !== null && isRecord(prompt.display)
        ? readString(prompt.display.toolName)
        : null;
    if (nested !== null) return `the tool "${nested}"`;
    if (wait.stepId !== null) return `step "${wait.stepId}"`;
    return `a ${wait.subjectKind.replace(/_/gu, ' ')} request`;
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
