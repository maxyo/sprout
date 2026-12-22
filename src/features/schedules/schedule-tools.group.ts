import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {ChatContext} from '../channels/core/contracts/chat.types';
import {WorkflowCredentialsSchema} from '../identity/auth/team-credential.types';
import {ScheduledWorkflowService, type ScheduledWorkflowCreateInput} from './scheduled-workflow.service';
import type {ScheduledWorkflowEntity} from './entities/scheduled-workflow.entity';
import type {ScheduledWorkflowRunEntity} from './entities/scheduled-workflow-run.entity';
import {
    TriggerFilterSchema,
    TriggerInputMappingValueSchema,
    TriggerProviderSchema,
    TriggerRetryPolicySchema,
    TriggerTypeSchema,
} from '../triggers/contracts/trigger-config.schema';
import type {ApprovalLevel, McpToolContext} from '@sprout/sdk';
import {Tool, ToolGroup} from '../mcp/tools/tool-group';

const DurationInput = z.object({
    value: z.number().int().min(1).max(10_000).describe('Positive duration value'),
    unit: z.enum(['seconds', 'minutes', 'hours', 'days']).describe('Duration unit'),
}).strict();

const CommonCreateScheduleFields = {
    name: z.string().min(1).max(80).optional().describe('Optional schedule display name'),
    scope: z.enum(['personal', 'team']).default('team').describe('Use team for team-owned schedules, personal for user-owned schedules'),
    workflowName: z.string().min(1).optional().describe('Literal workflow name from the active catalog'),
    inputs: z.record(z.string().min(1), z.unknown()).optional().describe('Static workflow inputs as JSON object'),
    output: z.enum(['none', 'channel']).default('none').describe('channel posts each run result to the current chat; none stores only run history'),
    realtimeReport: z.boolean().default(false).describe('Post one live status message per run and keep editing it in place. Requires output=channel; ignored otherwise'),
};

const EventScheduleFields = {
    filters: z.array(TriggerFilterSchema).optional().describe('Trigger conditions evaluated against payload.* or event.*'),
    inputMapping: z.record(z.string().min(1).max(120), TriggerInputMappingValueSchema).optional().describe('Maps trigger event fields into workflow inputs'),
    retryPolicy: TriggerRetryPolicySchema.optional().describe('Workflow dispatch retry policy'),
    credentials: WorkflowCredentialsSchema.optional().describe('Credentials inherited by the triggered workflow'),
    dryRun: z.boolean().optional().describe('Evaluate mapping and filters without launching the workflow'),
    audit: z.object({
        includeMappedInputs: z.boolean().default(true),
        includeFilterResults: z.boolean().default(true),
    }).strict().optional().describe('Trigger audit detail settings'),
    metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe('Operator metadata stored with trigger audit'),
};

const WorkflowEventTypeInput = z.enum([
    'workflow.run.completed',
    'workflow.run.failed',
    'workflow.run.cancelled',
    'workflow.run.recovery_required',
    'workflow.run.waiting',
]);
const EVENT_ONLY_FIELDS = ['filters', 'inputMapping', 'retryPolicy', 'credentials', 'dryRun', 'audit', 'metadata'] as const;
const WORKFLOW_EVENT_NOTIFY_FIELDS = ['notificationMessage', 'notificationDelivery', 'disableAfterFirstMatch'] as const;
const ASSISTANT_TASK_FIELDS = ['agentName', 'task'] as const;
const TIME_ONLY_FIELDS = ['at', 'after', 'timezone', 'cronExpression', 'every', 'startAt'] as const;

const CreateScheduleInput = z.object({
    ...CommonCreateScheduleFields,
    kind: z.enum(['once', 'cron', 'interval', 'external_trigger', 'workflow_event']).describe('Schedule source kind'),
    at: z.iso.datetime().optional().describe('Absolute ISO datetime for one-shot execution'),
    after: DurationInput.optional().describe('Relative delay for one-shot execution'),
    timezone: z.string().min(1).optional().describe('IANA timezone stored for display and consistency'),
    cronExpression: z.string().min(1).optional().describe('Five-field cron expression: minute hour day-of-month month day-of-week'),
    every: DurationInput.optional().describe('Recurring interval'),
    startAt: z.iso.datetime().optional().describe('Optional first interval run ISO datetime'),
    provider: TriggerProviderSchema.optional().describe('External integration provider, for example jira or gitlab'),
    type: TriggerTypeSchema.optional().describe('External or workflow trigger event type'),
    action: z.enum(['run_workflow', 'notify', 'assistant_task']).optional().describe('run_workflow schedules a workflow; assistant_task asks the assistant to do a task at the scheduled time; workflow_event also supports notify'),
    agentName: z.string().min(1).max(80).optional().describe('Assistant task agent name; defaults to assistant'),
    task: z.string().min(1).max(4000).optional().describe('Concrete assistant task to run at the scheduled time'),
    notificationMessage: z.string().min(1).max(1000).optional().describe('Optional workflow_event notify message'),
    notificationDelivery: z.enum(['assistant', 'direct']).optional().describe('Route workflow completion through the assistant by default; direct posts a formatted event without assistant processing'),
    disableAfterFirstMatch: z.boolean().optional().describe('For workflow_event notify, disable after first matching event; defaults to true'),
    ...EventScheduleFields,
}).strict().superRefine((value, ctx) => {
    if (value.kind === 'once') {
        rejectAction(value, ctx, ['run_workflow', 'assistant_task']);
        if ((value.action ?? 'run_workflow') === 'assistant_task') {
            requireFields(value, ctx, ['task']);
            forbidFields(value, ctx, ['workflowName', 'inputs']);
        } else {
            requireWorkflowRef(value, ctx);
            forbidFields(value, ctx, ASSISTANT_TASK_FIELDS);
        }
        requireExactlyOne(value, ctx, ['at', 'after'], 'Exactly one of at or after is required');
        forbidFields(value, ctx, ['cronExpression', 'every', 'startAt', 'provider', 'type', ...EVENT_ONLY_FIELDS, ...WORKFLOW_EVENT_NOTIFY_FIELDS]);
        return;
    }
    if (value.kind === 'cron') {
        rejectAction(value, ctx, ['run_workflow', 'assistant_task']);
        if ((value.action ?? 'run_workflow') === 'assistant_task') {
            requireFields(value, ctx, ['task']);
            forbidFields(value, ctx, ['workflowName', 'inputs']);
        } else {
            requireWorkflowRef(value, ctx);
            forbidFields(value, ctx, ASSISTANT_TASK_FIELDS);
        }
        requireFields(value, ctx, ['cronExpression']);
        forbidFields(value, ctx, ['at', 'after', 'every', 'startAt', 'provider', 'type', ...EVENT_ONLY_FIELDS, ...WORKFLOW_EVENT_NOTIFY_FIELDS]);
        return;
    }
    if (value.kind === 'interval') {
        rejectAction(value, ctx, ['run_workflow', 'assistant_task']);
        if ((value.action ?? 'run_workflow') === 'assistant_task') {
            requireFields(value, ctx, ['task']);
            forbidFields(value, ctx, ['workflowName', 'inputs']);
        } else {
            requireWorkflowRef(value, ctx);
            forbidFields(value, ctx, ASSISTANT_TASK_FIELDS);
        }
        requireFields(value, ctx, ['every']);
        forbidFields(value, ctx, ['at', 'after', 'cronExpression', 'provider', 'type', ...EVENT_ONLY_FIELDS, ...WORKFLOW_EVENT_NOTIFY_FIELDS]);
        return;
    }
    if (value.kind === 'external_trigger') {
        rejectAction(value, ctx, ['run_workflow']);
        requireWorkflowRef(value, ctx);
        requireFields(value, ctx, ['provider', 'type']);
        forbidFields(value, ctx, [...TIME_ONLY_FIELDS, ...WORKFLOW_EVENT_NOTIFY_FIELDS, ...ASSISTANT_TASK_FIELDS]);
        return;
    }
    requireFields(value, ctx, ['type']);
    if (value.type && !WorkflowEventTypeInput.safeParse(value.type).success) {
        ctx.addIssue({
            code: 'custom',
            path: ['type'],
            message: 'type must be one of the supported workflow.run.* event types',
        });
    }
    if ((value.action ?? 'run_workflow') === 'run_workflow') {
        requireWorkflowRef(value, ctx);
        forbidFields(value, ctx, [...WORKFLOW_EVENT_NOTIFY_FIELDS, ...ASSISTANT_TASK_FIELDS]);
    } else if (value.action === 'notify') {
        forbidFields(value, ctx, ['workflowName', 'inputs', 'inputMapping', 'retryPolicy', 'credentials', 'dryRun', 'audit']);
        forbidFields(value, ctx, ASSISTANT_TASK_FIELDS);
    } else {
        ctx.addIssue({
            code: 'custom',
            path: ['action'],
            message: 'assistant_task is not valid for workflow_event schedules',
        });
    }
    forbidFields(value, ctx, ['provider', ...TIME_ONLY_FIELDS]);
});

const ScheduleIdInput = z.object({
    id: z.string().min(1).describe('Scheduled workflow id'),
}).strict();

const SetScheduledWorkflowStatusInput = z.object({
    id: z.string().min(1).describe('Scheduled workflow id'),
    status: z.enum(['active', 'paused']).describe('New schedule status'),
}).strict();

const ListSchedulesInput = z.object({
    name: z.string().trim().min(1).max(80).optional().describe('Case-insensitive schedule name substring'),
    scope: z.enum(['personal', 'team']).optional().describe('Schedule ownership scope'),
    status: z.enum(['active', 'paused', 'disabled']).optional().describe('Current schedule status'),
    createdAfter: z.iso.datetime().optional().describe('Include schedules created at or after this ISO timestamp'),
    createdBefore: z.iso.datetime().optional().describe('Include schedules created at or before this ISO timestamp'),
    updatedAfter: z.iso.datetime().optional().describe('Include schedules updated at or after this ISO timestamp'),
    updatedBefore: z.iso.datetime().optional().describe('Include schedules updated at or before this ISO timestamp'),
    nextRunAfter: z.iso.datetime().optional().describe('Include schedules whose next run is at or after this ISO timestamp'),
    nextRunBefore: z.iso.datetime().optional().describe('Include schedules whose next run is at or before this ISO timestamp'),
    lastRunAfter: z.iso.datetime().optional().describe('Include schedules whose last run is at or after this ISO timestamp'),
    lastRunBefore: z.iso.datetime().optional().describe('Include schedules whose last run is at or before this ISO timestamp'),
    limit: z.number().int().min(1).max(100).default(20).describe('Maximum schedules returned'),
    offset: z.number().int().min(0).max(10_000).default(0).describe('Number of matching schedules to skip'),
}).strict();

const ScheduleOutputSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    workflowName: z.string().min(1),
    scope: z.enum(['personal', 'team']),
    direction: z.string().min(1).nullable(),
    createdByUserId: z.string().min(1),
    scheduleKind: z.enum(['once', 'cron', 'interval', 'external_trigger', 'workflow_event']),
    cronExpression: z.string().min(1),
    timezone: z.string().min(1),
    runAt: z.iso.datetime().nullable(),
    intervalSeconds: z.number().int().positive().nullable(),
    requestedDelaySeconds: z.number().int().positive().nullable(),
    triggerProvider: z.string().min(1).nullable(),
    triggerType: z.string().min(1).nullable(),
    status: z.enum(['active', 'paused', 'disabled']),
    nextRunAt: z.iso.datetime().nullable(),
    lastRunAt: z.iso.datetime().nullable(),
    outputMode: z.enum(['channel', 'none']),
    realtimeReport: z.boolean(),
    outputChannel: z.enum(['slack', 'telegram']).nullable(),
    disabledReason: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
}).strict();

const ScheduleRunOutputSchema = z.object({
    id: z.number().int().positive(),
    scheduledFor: z.iso.datetime(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable(),
    status: z.enum(['running', 'queued', 'succeeded', 'failed', 'skipped', 'recovery_required']),
    workflowRunId: z.string().min(1).nullable(),
    outputText: z.string().nullable(),
    error: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    postedMessageId: z.string().min(1).nullable(),
}).strict();

const ScheduleWithRunOutputSchema = ScheduleOutputSchema.extend({
    lastRun: ScheduleRunOutputSchema.nullable(),
}).strict();

const ListSchedulesOutputSchema = z.object({
    schedules: z.array(ScheduleWithRunOutputSchema),
    total: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0).max(10_000),
    hasMore: z.boolean(),
}).strict();

const GetScheduleOutputSchema = z.discriminatedUnion('success', [
    ScheduleWithRunOutputSchema.extend({success: z.literal(true)}).strict(),
    z.object({
        success: z.literal(false),
        error: z.literal('Schedule not found.'),
    }).strict(),
]);

const CreateScheduleOutputSchema = z.discriminatedUnion('success', [
    z.object({
        success: z.literal(true),
        schedule: ScheduleOutputSchema,
    }).strict(),
    z.object({
        success: z.literal(false),
        error: z.literal('Channel output requires current chat context.'),
    }).strict(),
]);

const DeleteScheduleOutputSchema = z.discriminatedUnion('success', [
    z.object({success: z.literal(true)}).strict(),
    z.object({
        success: z.literal(false),
        error: z.enum(['not_found', 'forbidden']),
    }).strict(),
]);

const SetScheduleStatusOutputSchema = z.discriminatedUnion('success', [
    z.object({
        success: z.literal(true),
        schedule: ScheduleOutputSchema,
    }).strict(),
    z.object({
        success: z.literal(false),
        error: z.enum(['not_found', 'forbidden', 'disabled']),
    }).strict(),
]);

@ToolGroup()
@Injectable()
export class ScheduleToolGroup {
    constructor(private readonly schedules: ScheduledWorkflowService) {}

    @Tool({
        name: 'list_schedules',
        description: 'List visible schedules with bounded pagination and optional name, scope, status, and timestamp filters.',
        input: ListSchedulesInput,
        output: ListSchedulesOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: {requiresUserContext: true},
    })
    async listSchedules(
        input: z.infer<typeof ListSchedulesInput>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof ListSchedulesOutputSchema>> {
        const userId = requireUserId(ctx);
        const result = await this.schedules.searchForUser(userId, {
            name: input.name,
            scope: input.scope,
            status: input.status,
            limit: input.limit,
            offset: input.offset,
            ...(input.createdAfter ? {createdAfter: new Date(input.createdAfter)} : {}),
            ...(input.createdBefore ? {createdBefore: new Date(input.createdBefore)} : {}),
            ...(input.updatedAfter ? {updatedAfter: new Date(input.updatedAfter)} : {}),
            ...(input.updatedBefore ? {updatedBefore: new Date(input.updatedBefore)} : {}),
            ...(input.nextRunAfter ? {nextRunAfter: new Date(input.nextRunAfter)} : {}),
            ...(input.nextRunBefore ? {nextRunBefore: new Date(input.nextRunBefore)} : {}),
            ...(input.lastRunAfter ? {lastRunAfter: new Date(input.lastRunAfter)} : {}),
            ...(input.lastRunBefore ? {lastRunBefore: new Date(input.lastRunBefore)} : {}),
        });
        return ListSchedulesOutputSchema.parse({
            schedules: result.rows.map(formatScheduleWithRun),
            total: result.total,
            limit: result.limit,
            offset: result.offset,
            hasMore: result.offset + result.rows.length < result.total,
        });
    }

    @Tool({
        name: 'get_schedule',
        description: 'Get one universal schedule record and latest time-based run summary.',
        input: ScheduleIdInput,
        output: GetScheduleOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: {requiresUserContext: true},
    })
    async getSchedule(
        input: z.infer<typeof ScheduleIdInput>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof GetScheduleOutputSchema>> {
        const userId = requireUserId(ctx);
        const row = await this.schedules.getForUser(userId, input.id);
        if (!row) {
            return GetScheduleOutputSchema.parse({success: false, error: 'Schedule not found.'});
        }
        return GetScheduleOutputSchema.parse({success: true, ...formatScheduleWithRun(row)});
    }

    @Tool({
        name: 'create_schedule',
        description: 'Create a universal schedule that runs a workflow once, on cron, on interval, on external trigger events, or on workflow events.',
        input: CreateScheduleInput,
        output: CreateScheduleOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        approval: createScheduleApproval,
        visibility: {requiresUserContext: true},
    })
    async createSchedule(
        input: z.infer<typeof CreateScheduleInput>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof CreateScheduleOutputSchema>> {
        const userId = requireUserId(ctx);
        const outputMode = isWorkflowEventNotificationInput(input) || isAssistantTaskInput(input) ? 'channel' : input.output;
        const output = resolveToolOutput(outputMode, ctx, userId, input.realtimeReport);
        if (!output) {
            return CreateScheduleOutputSchema.parse({
                success: false,
                error: 'Channel output requires current chat context.',
            });
        }
        const schedule = await this.schedules.create(
            userId,
            scheduleCreateInput(input, output),
            chatContextFromMcp(ctx, userId) ?? undefined,
        );
        return CreateScheduleOutputSchema.parse({
            success: true,
            schedule: formatSchedule(schedule),
        });
    }

    @Tool({
        name: 'delete_schedule',
        description: 'Delete a universal schedule record.',
        input: ScheduleIdInput,
        output: DeleteScheduleOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'critical',
        surfaces: ['agent'],
        visibility: {requiresUserContext: true},
    })
    async deleteSchedule(
        input: z.infer<typeof ScheduleIdInput>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof DeleteScheduleOutputSchema>> {
        const userId = requireUserId(ctx);
        const result = await this.schedules.delete(userId, input.id);
        return DeleteScheduleOutputSchema.parse(
            result.ok ? {success: true} : {success: false, error: result.error},
        );
    }

    @Tool({
        name: 'set_schedule_status',
        description: 'Pause or resume a universal schedule record.',
        input: SetScheduledWorkflowStatusInput,
        output: SetScheduleStatusOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'normal',
        surfaces: ['agent'],
        visibility: {requiresUserContext: true},
    })
    async setScheduleStatus(
        input: z.infer<typeof SetScheduledWorkflowStatusInput>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof SetScheduleStatusOutputSchema>> {
        const userId = requireUserId(ctx);
        const result = await this.schedules.setStatus(userId, input.id, input.status);
        if (!result.ok) {
            return SetScheduleStatusOutputSchema.parse({success: false, error: result.error});
        }
        return SetScheduleStatusOutputSchema.parse({
            success: true,
            schedule: formatSchedule(result.schedule),
        });
    }

}

function createScheduleApproval(input: unknown): ApprovalLevel | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'critical';
    const record = input as Record<string, unknown>;
    if (record.action === 'assistant_task') return record.kind === 'once' ? undefined : 'critical';
    if (record.action === 'notify') return record.disableAfterFirstMatch === false ? 'critical' : undefined;
    return undefined;
}

function requireWorkflowRef(value: {workflowName?: string}, ctx: z.RefinementCtx): void {
    if (value.workflowName) return;
    ctx.addIssue({
        code: 'custom',
        path: ['workflowName'],
        message: 'workflowName is required',
    });
}

function requireFields(
    value: Record<string, unknown>,
    ctx: z.RefinementCtx,
    fields: readonly string[],
): void {
    for (const field of fields) {
        if (value[field] !== undefined) continue;
        ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required for ${String(value.kind)} schedules`,
        });
    }
}

function requireExactlyOne(
    value: Record<string, unknown>,
    ctx: z.RefinementCtx,
    fields: readonly string[],
    message: string,
): void {
    const present = fields.filter((field) => value[field] !== undefined);
    if (present.length === 1) return;
    ctx.addIssue({
        code: 'custom',
        path: [fields[0] ?? 'kind'],
        message,
    });
}

function forbidFields(
    value: Record<string, unknown>,
    ctx: z.RefinementCtx,
    fields: readonly string[],
): void {
    for (const field of fields) {
        if (value[field] === undefined) continue;
        ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is not valid for ${String(value.kind)} schedules`,
        });
    }
}

function rejectAction(
    value: {kind: string; action?: string},
    ctx: z.RefinementCtx,
    allowed: readonly string[],
): void {
    if (!value.action || allowed.includes(value.action)) return;
    ctx.addIssue({
        code: 'custom',
        path: ['action'],
        message: `action must be one of ${allowed.join(', ')} for ${value.kind} schedules`,
    });
}

function scheduleCreateInput(
    input: z.infer<typeof CreateScheduleInput>,
    output: NonNullable<ScheduledWorkflowCreateInput['output']>,
): ScheduledWorkflowCreateInput {
    if (isAssistantTaskInput(input)) {
        return assistantTaskScheduleCreateInput(input, output);
    }
    if (isWorkflowEventNotificationInput(input)) {
        return {
            name: input.name,
            scope: input.scope,
            scheduleKind: 'workflow_event',
            action: 'notify',
            trigger: eventTriggerInput('workflow', input),
            ...(input.notificationMessage ? {notificationMessage: input.notificationMessage} : {}),
            delivery: input.notificationDelivery ?? 'assistant',
            disableAfterFirstMatch: input.disableAfterFirstMatch ?? true,
            output,
        };
    }
    const base = {
        name: input.name,
        scope: input.scope,
        workflowName: requiredValue(input.workflowName, 'workflowName'),
        inputs: input.inputs,
        output,
    };
    if (input.kind === 'cron') {
        return {
            ...base,
            scheduleKind: 'cron',
            cronExpression: requiredValue(input.cronExpression, 'cronExpression'),
            timezone: input.timezone,
        };
    }
    if (input.kind === 'once') {
        const requestedDelaySeconds = input.after ? durationToSeconds(input.after) : undefined;
        return {
            ...base,
            scheduleKind: 'once',
            runAt: input.at ? parseIsoDate(input.at) : new Date(Date.now() + (requestedDelaySeconds ?? 0) * 1000),
            ...(requestedDelaySeconds !== undefined ? {requestedDelaySeconds} : {}),
            timezone: input.timezone,
        };
    }
    if (input.kind === 'interval') {
        return {
            ...base,
            scheduleKind: 'interval',
            intervalSeconds: durationToSeconds(requiredValue(input.every, 'every')),
            ...(input.startAt ? {startAt: parseIsoDate(input.startAt)} : {}),
            timezone: input.timezone,
        };
    }
    if (input.kind === 'external_trigger') {
        return {
            ...base,
            scheduleKind: 'external_trigger',
            trigger: eventTriggerInput(requiredValue(input.provider, 'provider'), input),
        };
    }
    return {
        ...base,
        scheduleKind: 'workflow_event',
        action: 'run_workflow',
        trigger: eventTriggerInput('workflow', input),
    };
}

function assistantTaskScheduleCreateInput(
    input: z.infer<typeof CreateScheduleInput> & {action: 'assistant_task'},
    output: NonNullable<ScheduledWorkflowCreateInput['output']>,
): ScheduledWorkflowCreateInput {
    const base = {
        name: input.name,
        scope: input.scope,
        action: 'assistant_task' as const,
        agentName: input.agentName,
        task: requiredValue(input.task, 'task'),
        output,
    };
    if (input.kind === 'cron') {
        return {
            ...base,
            scheduleKind: 'cron',
            cronExpression: requiredValue(input.cronExpression, 'cronExpression'),
            timezone: input.timezone,
        };
    }
    if (input.kind === 'once') {
        const requestedDelaySeconds = input.after ? durationToSeconds(input.after) : undefined;
        return {
            ...base,
            scheduleKind: 'once',
            runAt: input.at ? parseIsoDate(input.at) : new Date(Date.now() + (requestedDelaySeconds ?? 0) * 1000),
            ...(requestedDelaySeconds !== undefined ? {requestedDelaySeconds} : {}),
            timezone: input.timezone,
        };
    }
    if (input.kind === 'interval') {
        return {
            ...base,
            scheduleKind: 'interval',
            intervalSeconds: durationToSeconds(requiredValue(input.every, 'every')),
            ...(input.startAt ? {startAt: parseIsoDate(input.startAt)} : {}),
            timezone: input.timezone,
        };
    }
    throw new Error('assistant_task is only supported for time-based schedules.');
}

function isWorkflowEventNotificationInput(
    input: z.infer<typeof CreateScheduleInput>,
): input is z.infer<typeof CreateScheduleInput> & {kind: 'workflow_event'; action: 'notify'} {
    return input.kind === 'workflow_event' && input.action === 'notify';
}

function isAssistantTaskInput(
    input: z.infer<typeof CreateScheduleInput>,
): input is z.infer<typeof CreateScheduleInput> & {action: 'assistant_task'} {
    return input.action === 'assistant_task';
}

function eventTriggerInput(
    provider: string,
    input: z.infer<typeof CreateScheduleInput>,
): NonNullable<Extract<ScheduledWorkflowCreateInput, {scheduleKind: 'external_trigger'}>['trigger']> {
    return {
        provider,
        type: requiredValue(input.type, 'type'),
        filters: input.filters ?? [],
        inputMapping: input.inputMapping ?? {},
        ...(input.retryPolicy ? {retryPolicy: input.retryPolicy} : {}),
        ...(input.credentials ? {credentials: input.credentials} : {}),
        dryRun: input.dryRun ?? false,
        ...(input.audit ? {audit: input.audit} : {}),
        metadata: input.metadata ?? {},
    };
}

function requiredValue<T>(value: T | undefined, field: string): T {
    if (value === undefined) throw new Error(`${field} is required.`);
    return value;
}

function durationToSeconds(input: z.infer<typeof DurationInput>): number {
    if (input.unit === 'seconds') return input.value;
    if (input.unit === 'minutes') return input.value * 60;
    if (input.unit === 'hours') return input.value * 60 * 60;
    return input.value * 24 * 60 * 60;
}

function parseIsoDate(value: string): Date {
    return new Date(value);
}

function resolveToolOutput(
    outputMode: 'none' | 'channel',
    ctx: McpToolContext,
    userId: string,
    realtimeReport = false,
): NonNullable<ScheduledWorkflowCreateInput['output']> | null {
    if (outputMode === 'none') return {mode: 'none'};
    const chat = chatContextFromMcp(ctx, userId);
    return chat ? {mode: 'channel', chat, realtimeReport} : null;
}

function requireUserId(ctx: McpToolContext): string {
    if (!ctx.userId) throw new Error('Schedule tools require a user context.');
    return ctx.userId;
}

function chatContextFromMcp(ctx: McpToolContext, userId: string): ChatContext | null {
    const chat = ctx.chat;
    if (!chat?.channelId) return null;
    const externalUserId = chat.externalUserId ?? userId;
    return {
        channel: chat.channel,
        channelId: chat.channelId,
        threadId: chat.threadId ?? null,
        externalUserId,
        userId,
        tenantId: chat.tenantId ?? null,
        isDirectMessage: chat.isDirectMessage ?? false,
    };
}

function formatScheduleWithRun(row: {
    schedule: ScheduledWorkflowEntity;
    lastRun: ScheduledWorkflowRunEntity | null;
}): z.infer<typeof ScheduleWithRunOutputSchema> {
    return ScheduleWithRunOutputSchema.parse({
        ...formatSchedule(row.schedule),
        lastRun: row.lastRun ? formatRun(row.lastRun) : null,
    });
}

function formatSchedule(schedule: ScheduledWorkflowEntity): z.infer<typeof ScheduleOutputSchema> {
    return ScheduleOutputSchema.parse({
        id: schedule.id,
        name: schedule.name,
        workflowName: schedule.workflowName,
        scope: schedule.scope,
        direction: schedule.direction,
        createdByUserId: schedule.createdByUserId,
        scheduleKind: schedule.scheduleKind,
        cronExpression: schedule.cronExpression,
        timezone: schedule.timezone,
        runAt: schedule.runAt?.toISOString() ?? null,
        intervalSeconds: schedule.intervalSeconds,
        requestedDelaySeconds: schedule.requestedDelaySeconds,
        triggerProvider: schedule.triggerProvider,
        triggerType: schedule.triggerType,
        status: schedule.status,
        nextRunAt: schedule.nextRunAt?.toISOString() ?? null,
        lastRunAt: schedule.lastRunAt?.toISOString() ?? null,
        outputMode: schedule.outputMode,
        realtimeReport: schedule.realtimeReport,
        outputChannel: schedule.outputChannel,
        disabledReason: schedule.disabledReason,
        createdAt: schedule.createdAt.toISOString(),
        updatedAt: schedule.updatedAt.toISOString(),
    });
}

function formatRun(run: ScheduledWorkflowRunEntity): z.infer<typeof ScheduleRunOutputSchema> {
    return ScheduleRunOutputSchema.parse({
        id: run.id,
        scheduledFor: run.scheduledFor.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        finishedAt: run.finishedAt?.toISOString() ?? null,
        status: run.status,
        workflowRunId: run.workflowRunId,
        outputText: run.outputText,
        error: run.error,
        durationMs: run.durationMs,
        postedMessageId: run.postedMessageId,
    });
}
