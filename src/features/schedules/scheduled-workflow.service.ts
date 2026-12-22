import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {InjectRepository} from '@nestjs/typeorm';
import {Brackets, In, LessThanOrEqual, Repository, type SelectQueryBuilder} from 'typeorm';
import {z} from 'zod';
import {ChannelRegistryService} from '../channels/core/channel-registry.service';
import type {ChannelKind, ChatContext} from '../channels/core/contracts/chat.types';
import type {WorkflowChannelDeliveryDestination} from '../channels/core/workflow-question-delivery';
import {ConversationTurnQueueService} from '../channels/core/queue/conversation-turn-queue.service';
import {UserService} from '../identity/users/user.service';
import type {UserEntity} from '../identity/users/user.entity';
import type {WorkflowCredentialSelection} from '../identity/auth/team-credential.types';
import {
    parseTriggerConfig,
    TriggerFilterSchema,
    type TriggerConfig,
    type TriggerFilter,
    type TriggerInputMappingValue,
    type TriggerRetryPolicy,
} from '../triggers/contracts/trigger-config.schema';
import {parseTriggerEvent, type TriggerEvent} from '../triggers/contracts/trigger-event.schema';
import {testTriggerRegex} from '../triggers/contracts/trigger-regex';
import {TriggerDispatcherService, type TriggerIngestResult} from '../triggers/runtime/trigger-dispatcher.service';
import {
    WorkflowCatalogRegistryService,
    type ActiveWorkflowDefinition,
} from '../workflows/catalog';
import {
    WorkflowEngineLaunchError,
    WorkflowEngineLaunchService,
    type WorkflowEngineLaunchRecord,
    type WorkflowEngineRunInspection,
} from '../workflows/engine/workflow-engine-launch.service';
import {WorkflowValueSchema} from '../workflows/engine/common';
import {isTerminalWorkflowRunStatus} from '../workflows/engine/state/state-common';
import {
    compileWorkflowJsonSchema,
    formatWorkflowJsonSchemaValidationError,
    type CompiledWorkflowJsonSchema,
} from '../workflows/engine/json-schema-validation';
import type {WorkflowRunEventPayload, WorkflowRunEventType} from '../workflows/runtime/workflow-run-events';
import {redactWorkflowSensitive} from '../workflows/runtime/workflow-redaction';
import {AgentService, type AgentRunResult} from '../agents/runtime/agent.service';
import type {AgentChatContext} from '../agents/runtime/base-agent';
import {PromptsBuilderService} from '../agents/prompts/prompts-builder.service';
import {toErrorMessage} from '../../shared/utils/error-format';
import {AgentMetricsService} from '../../platform/metrics/agent-metrics.service';
import {asRecord, toTrimmedString} from '../../shared/utils/unknown.utils';
import {defaultScheduleTimeZone, nextCronRun, parseCronExpression, validateTimeZone} from './cron';
import {
    ScheduleDefinitionSchema,
    parseScheduleDefinitionJson,
    serializeScheduleDefinition,
    type ScheduleDefinition,
} from './schedule-definition';
import {
    ScheduledWorkflowEntity,
    type ScheduledWorkflowKind,
    type ScheduledWorkflowScope,
    type ScheduledWorkflowStatus,
} from './entities/scheduled-workflow.entity';
import {
    ScheduledWorkflowRunEntity,
    type ScheduledWorkflowRunStatus,
} from './entities/scheduled-workflow-run.entity';

const OUTPUT_TEXT_LIMIT = 3500;
const SCHEDULE_FAILURE_AUTO_PAUSE_THRESHOLD = 3;
const WORKFLOW_COMPLETION_BUSINESS_OUTPUT_LIMIT = 6000;
const WORKFLOW_COMPLETION_FALLBACK_OUTPUT_LIMIT = 1200;
const WORKFLOW_COMPLETION_BRIEF_ERROR_LIMIT = 800;
/** Upper bound on how long a queued completion turn may take before the delivery is retried. */
const WORKFLOW_COMPLETION_TURN_TIMEOUT_MS = 15 * 60 * 1_000;
/**
 * Assistant handoffs an automatic completion subscription may spend before it gives up and posts
 * the machine-rendered summary instead. Each attempt enqueues its own turn: a settled failure is
 * terminal for that turn, so re-reading it would report the same failure forever.
 */
const WORKFLOW_COMPLETION_MAX_ATTEMPTS = 5;
const WORKFLOW_COMPLETION_RETRY_BASE_MS = 60_000;
const WORKFLOW_COMPLETION_RETRY_MAX_MS = 15 * 60 * 1_000;
const WORKFLOW_COMPLETION_PROMPT_LIMIT = 9000;
const SCHEDULE_RUN_LEASE_MS = 30 * 60 * 1000;
const SCHEDULE_RUN_LEASE_HEARTBEAT_MS = 30_000;
const ASSISTANT_TASK_WORKFLOW_NAME = 'assistant-task';
const WORKFLOW_EVENT_NOTIFICATION_WORKFLOW_NAME = 'workflow-event-notification';
const WORKFLOW_RUN_EVENT_TYPES = [
    'workflow.run.completed',
    'workflow.run.failed',
    'workflow.run.cancelled',
    'workflow.run.recovery_required',
    'workflow.run.waiting',
] as const;
const WORKFLOW_RUN_TERMINAL_EVENT_TYPE = 'workflow.run.terminal';
const LEGACY_CRON_SENTINELS: Record<Exclude<ScheduledWorkflowKind, 'cron'>, string> = {
    once: '@once',
    interval: '@interval',
    external_trigger: '@external-trigger',
    workflow_event: '@workflow-event',
};

type ScheduledWorkflowOutputInput =
    | {mode: 'none'}
    // `realtimeReport` lives here rather than beside the other create fields so that "a live
    // report requires channel output" is structural: there is no way to express it with mode none.
    | {mode: 'channel'; chat?: ChatContext; realtimeReport?: boolean};

type ResolvedScheduleOutput =
    | {mode: 'none'; chat?: never; realtimeReport?: never}
    | {mode: 'channel'; chat: ChatContext; realtimeReport: boolean};

type ScheduledWorkflowBaseCreateInput = {
    name?: string;
    scope: ScheduledWorkflowScope;
    workflowName: string;
    action?: 'run_workflow' | 'notify';
    timezone?: string;
    inputs?: Record<string, unknown>;
    output?: ScheduledWorkflowOutputInput;
};

type ScheduledAssistantTaskBaseCreateInput = {
    name?: string;
    scope: ScheduledWorkflowScope;
    action: 'assistant_task';
    workflowName?: never;
    inputs?: never;
    agentName?: string;
    task: string;
    timezone?: string;
    output?: ScheduledWorkflowOutputInput;
};

type EventScheduleInput = {
    provider: string;
    type: string;
    filters?: TriggerFilter[];
    inputMapping?: Record<string, TriggerInputMappingValue>;
    retryPolicy?: TriggerRetryPolicy;
    credentials?: WorkflowCredentialSelection;
    dryRun?: boolean;
    audit?: TriggerConfig['audit'];
    metadata?: TriggerConfig['metadata'];
};

type ScheduledWorkflowCronCreateInput = ScheduledWorkflowBaseCreateInput & {
    scheduleKind?: 'cron';
    cronExpression: string;
};

type ScheduledAssistantTaskCronCreateInput = ScheduledAssistantTaskBaseCreateInput & {
    scheduleKind?: 'cron';
    cronExpression: string;
};

type ScheduledWorkflowOnceCreateInput = ScheduledWorkflowBaseCreateInput & {
    scheduleKind: 'once';
    runAt: Date;
    requestedDelaySeconds?: number;
};

type ScheduledAssistantTaskOnceCreateInput = ScheduledAssistantTaskBaseCreateInput & {
    scheduleKind: 'once';
    runAt: Date;
    requestedDelaySeconds?: number;
};

type ScheduledWorkflowIntervalCreateInput = ScheduledWorkflowBaseCreateInput & {
    scheduleKind: 'interval';
    intervalSeconds: number;
    startAt?: Date;
};

type ScheduledAssistantTaskIntervalCreateInput = ScheduledAssistantTaskBaseCreateInput & {
    scheduleKind: 'interval';
    intervalSeconds: number;
    startAt?: Date;
};

type ScheduledWorkflowExternalTriggerCreateInput = ScheduledWorkflowBaseCreateInput & {
    scheduleKind: 'external_trigger';
    trigger: EventScheduleInput;
};

type ScheduledWorkflowWorkflowEventCreateInput = ScheduledWorkflowBaseCreateInput & {
    scheduleKind: 'workflow_event';
    action?: 'run_workflow';
    trigger: EventScheduleInput;
};

type ScheduledWorkflowWorkflowEventNotificationCreateInput = Omit<ScheduledWorkflowBaseCreateInput, 'workflowName'> & {
    scheduleKind: 'workflow_event';
    action: 'notify';
    workflowName?: never;
    trigger: Pick<EventScheduleInput, 'type' | 'filters' | 'metadata'> & {provider?: string};
    delivery?: 'direct' | 'assistant';
    notificationMessage?: string;
    disableAfterFirstMatch?: boolean;
};

export type ScheduledWorkflowCreateInput =
    | ScheduledWorkflowCronCreateInput
    | ScheduledAssistantTaskCronCreateInput
    | ScheduledWorkflowOnceCreateInput
    | ScheduledAssistantTaskOnceCreateInput
    | ScheduledWorkflowIntervalCreateInput
    | ScheduledAssistantTaskIntervalCreateInput
    | ScheduledWorkflowExternalTriggerCreateInput
    | ScheduledWorkflowWorkflowEventCreateInput
    | ScheduledWorkflowWorkflowEventNotificationCreateInput;

type WorkflowEventNotificationConfig = z.infer<typeof WorkflowEventNotificationConfigSchema>;
type ScheduledAssistantTaskPayload = z.infer<typeof ScheduledAssistantTaskPayloadSchema>;

export type WorkflowCompletionSubscription = Readonly<{
    scheduleId: string;
    workflowRunId: string;
}>;

type ScheduledWorkflowWithLastRun = {
    schedule: ScheduledWorkflowEntity;
    lastRun: ScheduledWorkflowRunEntity | null;
};

export type ScheduledWorkflowListOptions = {
    name?: string;
    workflowName?: string;
    scope?: ScheduledWorkflowEntity['scope'];
    status?: ScheduledWorkflowEntity['status'];
    createdAfter?: Date;
    createdBefore?: Date;
    updatedAfter?: Date;
    updatedBefore?: Date;
    nextRunAfter?: Date;
    nextRunBefore?: Date;
    lastRunAfter?: Date;
    lastRunBefore?: Date;
    limit: number;
    offset: number;
};

export type ScheduledWorkflowListResult = {
    rows: ScheduledWorkflowWithLastRun[];
    total: number;
    limit: number;
    offset: number;
};

type WorkflowEventNotificationDeliveryResult = {
    delivery: 'direct' | 'assistant' | 'assistant_fallback';
    outputText: string;
    postedMessageId: string | null;
    handoffError: string | null;
    agentRunId: number | null;
    agentSessionId: string | null;
};

type ScheduledWorkflowCompletionDeliveryResult = {
    outputText: string;
    postedMessageId: string | null;
};

type ScheduledWorkflowCompletionInput = {
    workflowRunId: string;
    workflowName: string;
    status: 'completed' | 'failed';
    startedAt: Date;
    output: Record<string, unknown> | null;
    error: string | null;
};

type ScheduleRunClaimResult =
    | {claimed: true; run: ScheduledWorkflowRunEntity; startedAt: Date}
    | {claimed: false; existing: ScheduledWorkflowRunEntity | null; advanceSchedule: boolean};

const WorkflowEventNotificationConfigSchema = z.object({
    action: z.literal('notify'),
    provider: z.literal('workflow'),
    type: z.union([z.enum(WORKFLOW_RUN_EVENT_TYPES), z.literal(WORKFLOW_RUN_TERMINAL_EVENT_TYPE)]),
    filters: z.array(TriggerFilterSchema).default([]),
    metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
    delivery: z.enum(['direct', 'assistant']).default('assistant'),
    message: z.string().min(1).max(1000).optional(),
    disableAfterFirstMatch: z.boolean().default(true),
}).strict();

const ScheduledAssistantTaskPayloadSchema = z.object({
    action: z.literal('assistant_task'),
    agentName: z.string().min(1).max(80).default('assistant'),
    task: z.string().min(1).max(4000),
}).strict();

@Injectable()
export class ScheduledWorkflowService {
    private readonly logger = new Logger(ScheduledWorkflowService.name);
    private readonly leaseOwner = `scheduled-workflow:${process.pid}:${randomUUID()}`;

    constructor(
        @InjectRepository(ScheduledWorkflowEntity)
        private readonly schedules: Repository<ScheduledWorkflowEntity>,
        @InjectRepository(ScheduledWorkflowRunEntity)
        private readonly runs: Repository<ScheduledWorkflowRunEntity>,
        private readonly users: UserService,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly workflows: WorkflowEngineLaunchService,
        private readonly channels: ChannelRegistryService,
        private readonly metrics: AgentMetricsService,
        private readonly triggers: TriggerDispatcherService,
        @Optional() private readonly agents?: AgentService,
        @Optional() private readonly prompts?: PromptsBuilderService,
        @Optional() private readonly conversationTurns?: ConversationTurnQueueService,
    ) {}

    initializeRuntime(): Promise<void> {
        return Promise.resolve();
    }

    async create(
        actorUserId: string,
        input: ScheduledWorkflowCreateInput,
        defaultChat?: ChatContext,
    ): Promise<ScheduledWorkflowEntity> {
        const actor = await this.users.getOrCreateCanonical(actorUserId);
        const scheduleKind = input.scheduleKind ?? 'cron';
        const notification = isWorkflowEventNotificationInput(input);
        const assistantTask = isAssistantTaskInput(input);
        if (assistantTask && isEventScheduleKind(scheduleKind)) {
            throw new Error('assistant_task action is only supported for time-based schedules.');
        }
        const scope = this.resolveScope(actor, input.scope);
        const workflow = notification || assistantTask ? null : await this.resolveWorkflowForCreate(actor, input);
        const timezone = validateTimeZone(input.timezone?.trim() || defaultScheduleTimeZone());
        const scheduleTiming = resolveScheduleTiming(input, timezone);
        const inputs = assistantTask
            ? buildAssistantTaskPayload(input)
            : notification
            ? {}
            : isEventScheduleKind(scheduleKind)
                ? parseEventScheduleInputs(input)
                : validateScheduleInputs(requiredWorkflow(workflow), input.inputs ?? {});
        const output = this.resolveOutput(input.output, defaultChat);
        const id = randomUUID();
        const fallbackName = assistantTask
            ? 'Assistant task'
            : workflow?.name ?? 'Workflow event notification';
        const triggerConfig = isEventScheduleKind(scheduleKind) && !notification
            ? buildScheduleTriggerConfig({
                id,
                kind: scheduleKind,
                input,
                workflow: requiredWorkflow(workflow),
                scope: {
                    ownerUserId: scope.ownerUserId,
                    direction: scope.direction,
                    createdByUserId: actor.userId,
                },
                inputs,
            })
            : notification
                ? buildWorkflowEventNotificationConfig(id, input)
                : null;
        const definition = buildScheduleDefinition({
            scheduleKind,
            timing: scheduleTiming,
            timezone,
            workflowName: workflow?.name ?? null,
            inputs,
            output,
            input,
            triggerConfig,
            assistantTask,
            notification,
        });
        const row = this.schedules.create({
            id,
            name: normalizeScheduleName(input.name) ?? fallbackName,
            workflowName: assistantTask ? ASSISTANT_TASK_WORKFLOW_NAME : workflow?.name ?? WORKFLOW_EVENT_NOTIFICATION_WORKFLOW_NAME,
            definitionJson: serializeScheduleDefinition(definition),
            scope: input.scope,
            ownerUserId: scope.ownerUserId,
            direction: scope.direction,
            createdByUserId: actor.userId,
            scheduleKind,
            cronExpression: scheduleTiming.cronExpression,
            timezone,
            runAt: scheduleTiming.runAt,
            intervalSeconds: scheduleTiming.intervalSeconds,
            requestedDelaySeconds: scheduleTiming.requestedDelaySeconds,
            triggerProvider: triggerConfig?.provider ?? null,
            triggerType: triggerConfig?.type ?? null,
            triggerConfigJson: triggerConfig ? encodeJson(triggerConfig) : null,
            inputsJson: encodeJson(inputs),
            outputMode: output.mode,
            outputChannel: output.chat?.channel ?? null,
            outputChannelId: output.chat?.channelId ?? null,
            outputThreadId: output.chat?.threadId ?? null,
            outputExternalUserId: output.chat?.externalUserId ?? null,
            outputUserId: output.chat?.userId ?? null,
            outputTenantId: output.chat?.tenantId ?? null,
            outputIsDirectMessage: output.chat?.isDirectMessage ?? false,
            realtimeReport: output.mode === 'channel' && output.realtimeReport,
            status: 'active',
            failureCount: 0,
            lastFailureAt: null,
            nextRunAt: scheduleTiming.nextRunAt,
            lastRunAt: null,
            disabledReason: null,
        });
        return this.schedules.save(row);
    }

    async subscribeToWorkflowCompletion(input: {
        actorUserId: string;
        workflowRunId: string;
        destination: WorkflowChannelDeliveryDestination;
    }): Promise<WorkflowCompletionSubscription> {
        const workflowRunId = z.uuid().parse(input.workflowRunId);
        const actor = await this.users.getOrCreateCanonical(input.actorUserId);
        const existing = await this.findAutomaticWorkflowCompletionSchedule(
            workflowRunId,
            actor.userId,
        );
        if (existing) return {scheduleId: existing.id, workflowRunId};
        const schedule = await this.create(input.actorUserId, {
            name: 'Workflow completion',
            scheduleKind: 'workflow_event',
            scope: 'personal',
            action: 'notify',
            trigger: {
                provider: 'workflow',
                type: WORKFLOW_RUN_TERMINAL_EVENT_TYPE,
                filters: [{path: 'payload.workflowRunId', op: 'equals', value: workflowRunId}],
                metadata: {
                    source: 'run_workflow.notifyOnCompletion',
                    workflowRunId,
                },
            },
            delivery: 'assistant',
            disableAfterFirstMatch: true,
            output: {mode: 'channel', chat: input.destination.context},
        }, input.destination.context);
        return {scheduleId: schedule.id, workflowRunId};
    }

    async removeWorkflowCompletionSubscription(
        subscription: WorkflowCompletionSubscription,
    ): Promise<void> {
        const schedule = await this.schedules.findOne({where: {id: subscription.scheduleId}});
        if (!schedule) return;
        const config = tryReadWorkflowEventNotificationConfig(schedule);
        if (
            !config
            || !isAutomaticWorkflowCompletionNotification(config)
            || config.metadata.workflowRunId !== subscription.workflowRunId
        ) {
            throw new Error(`Schedule "${subscription.scheduleId}" is not the expected workflow completion subscription.`);
        }
        await this.schedules.delete({id: schedule.id});
    }

    async listForUser(userId: string): Promise<ScheduledWorkflowWithLastRun[]> {
        const user = await this.users.getOrCreateCanonical(userId);
        const personal = await this.schedules.find({
            where: {ownerUserId: user.userId, scope: 'personal'},
            order: {createdAt: 'DESC'},
        });
        const team = user.teamId
            ? await this.schedules.find({
                where: {direction: user.teamId, scope: 'team'},
                order: {createdAt: 'DESC'},
            })
            : [];
        const merged = [...team, ...personal].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return Promise.all(merged.map(async (schedule) => ({
            schedule,
            lastRun: await this.findLastRun(schedule.id),
        })));
    }

    async searchForUser(
        userId: string,
        options: ScheduledWorkflowListOptions,
    ): Promise<ScheduledWorkflowListResult> {
        const user = await this.users.getOrCreateCanonical(userId);
        const query = this.schedules.createQueryBuilder('schedule')
            .where(new Brackets((access) => {
                access.where('(schedule.scope = :personalScope AND schedule.ownerUserId = :ownerUserId)', {
                    personalScope: 'personal',
                    ownerUserId: user.userId,
                });
                if (user.teamId) {
                    access.orWhere('(schedule.scope = :teamScope AND schedule.direction = :direction)', {
                        teamScope: 'team',
                        direction: user.teamId,
                    });
                }
            }))
            .orderBy('schedule.createdAt', 'DESC')
            .addOrderBy('schedule.id', 'DESC')
            .skip(options.offset)
            .take(options.limit);
        if (options.name) query.andWhere("schedule.name LIKE :name ESCAPE '\\'", {
            name: `%${escapeLikePattern(options.name)}%`,
        });
        if (options.scope) query.andWhere('schedule.scope = :scope', {scope: options.scope});
        if (options.workflowName) query.andWhere('schedule.workflowName = :workflowName', {workflowName: options.workflowName});
        if (options.status) query.andWhere('schedule.status = :status', {status: options.status});
        addScheduleDateFilter(query, 'createdAt', options.createdAfter, options.createdBefore);
        addScheduleDateFilter(query, 'updatedAt', options.updatedAfter, options.updatedBefore);
        addScheduleDateFilter(query, 'nextRunAt', options.nextRunAfter, options.nextRunBefore);
        addScheduleDateFilter(query, 'lastRunAt', options.lastRunAfter, options.lastRunBefore);
        const [schedules, total] = await query.getManyAndCount();
        const rows = await Promise.all(schedules.map(async (schedule) => ({
            schedule,
            lastRun: await this.findLastRun(schedule.id),
        })));
        return {rows, total, limit: options.limit, offset: options.offset};
    }

    async getForUser(userId: string, scheduleId: string): Promise<ScheduledWorkflowWithLastRun | null> {
        const user = await this.users.getOrCreateCanonical(userId);
        const schedule = await this.schedules.findOne({where: {id: scheduleId}});
        if (!schedule || !this.canManage(user, schedule)) return null;
        return {
            schedule,
            lastRun: await this.findLastRun(schedule.id),
        };
    }

    async delete(userId: string, scheduleId: string): Promise<{ok: true} | {ok: false; error: 'not_found' | 'forbidden'}> {
        const user = await this.users.getOrCreateCanonical(userId);
        const schedule = await this.schedules.findOne({where: {id: scheduleId}});
        if (!schedule) return {ok: false, error: 'not_found'};
        if (!this.canManage(user, schedule)) return {ok: false, error: 'forbidden'};
        await this.schedules.delete({id: scheduleId});
        return {ok: true};
    }

    async setStatus(
        userId: string,
        scheduleId: string,
        status: Extract<ScheduledWorkflowStatus, 'active' | 'paused'>,
    ): Promise<{ok: true; schedule: ScheduledWorkflowEntity} | {ok: false; error: 'not_found' | 'forbidden' | 'disabled'}> {
        const user = await this.users.getOrCreateCanonical(userId);
        const schedule = await this.schedules.findOne({where: {id: scheduleId}});
        if (!schedule) return {ok: false, error: 'not_found'};
        if (!this.canManage(user, schedule)) return {ok: false, error: 'forbidden'};
        if (schedule.status === 'disabled') return {ok: false, error: 'disabled'};
        schedule.status = status;
        schedule.nextRunAt = status === 'active' ? nextRunForActivatedSchedule(schedule) : null;
        if (status === 'active') {
            schedule.failureCount = 0;
            schedule.lastFailureAt = null;
            schedule.disabledReason = null;
        }
        return {ok: true, schedule: await this.schedules.save(schedule)};
    }

    async runDue(now: Date = new Date()): Promise<{checked: number; started: number; skipped: number; failed: number}> {
        await this.reconcileAutomaticWorkflowCompletionSchedules(now);
        const due = await this.schedules.find({
            where: {status: 'active', nextRunAt: LessThanOrEqual(now)},
            order: {nextRunAt: 'ASC'},
            take: 25,
        });
        let started = 0;
        let skipped = 0;
        let failed = 0;
        for (const schedule of due) {
            const scheduledFor = schedule.nextRunAt ?? now;
            const claim = await this.claimScheduleRun(schedule, scheduledFor);
            if (!claim.claimed) {
                if (claim.advanceSchedule) {
                    await this.advanceSchedule(schedule, scheduledFor);
                }
                skipped += 1;
                continue;
            }
            started += 1;
            try {
                await this.executeSchedule(schedule, scheduledFor, claim.run, claim.startedAt);
            } catch (error) {
                failed += 1;
                this.logger.warn(`Scheduled workflow ${schedule.id} failed outside run record: ${toErrorMessage(error)}`);
            }
        }
        return {checked: due.length, started, skipped, failed};
    }

    async ingestExternalEvent(input: unknown): Promise<TriggerIngestResult> {
        const event = parseTriggerEvent(input);
        const schedules = await this.schedules.find({
            where: {
                status: 'active',
                scheduleKind: In(['external_trigger', 'workflow_event']),
                triggerProvider: event.provider,
                triggerType: event.type,
            },
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        const configs = schedules
            .filter((schedule) => !isWorkflowEventNotificationSchedule(schedule))
            .map(readScheduleTriggerConfig);
        return this.triggers.ingest(event, configs);
    }

    @OnEvent('workflow.run.completed')
    async handleWorkflowRunEvent(payload: WorkflowRunEventPayload): Promise<void> {
        try {
            await this.ingestExternalEvent(workflowEventToTriggerEvent(payload));
        } catch (error) {
            this.logger.warn(`Workflow event trigger dispatch failed run=${payload.workflowRunId} type=${payload.type}: ${toErrorMessage(error)}`);
        }
        await this.dispatchWorkflowRunEvent(payload);
    }

    @OnEvent('workflow.run.failed')
    async handleWorkflowRunFailedEvent(payload: WorkflowRunEventPayload): Promise<void> {
        await this.handleWorkflowRunEvent(payload);
    }

    @OnEvent('workflow.run.cancelled')
    async handleWorkflowRunCancelledEvent(payload: WorkflowRunEventPayload): Promise<void> {
        await this.handleWorkflowRunEvent(payload);
    }

    @OnEvent('workflow.run.recovery_required')
    async handleWorkflowRunRecoveryRequiredEvent(payload: WorkflowRunEventPayload): Promise<void> {
        await this.handleWorkflowRunEvent(payload);
    }

    @OnEvent('workflow.run.waiting')
    async handleWorkflowRunWaitingEvent(payload: WorkflowRunEventPayload): Promise<void> {
        await this.handleWorkflowRunEvent(payload);
    }

    private async dispatchWorkflowRunEvent(payload: WorkflowRunEventPayload): Promise<void> {
        const schedules = await this.schedules.find({
            where: {
                status: 'active',
                scheduleKind: 'workflow_event',
                triggerProvider: 'workflow',
                triggerType: In([payload.type, WORKFLOW_RUN_TERMINAL_EVENT_TYPE]),
            },
            order: {createdAt: 'ASC'},
        });
        for (const schedule of schedules) {
            const config = tryReadWorkflowEventNotificationConfig(schedule);
            if (!config) continue;
            if (!workflowEventNotificationMatches(config, payload)) continue;
            try {
                await this.executeWorkflowEventNotification(schedule, config, payload);
            } catch (error) {
                if (isAutomaticWorkflowCompletionNotification(config)) {
                    await this.recordWorkflowCompletionAttemptFailure(
                        schedule,
                        config,
                        payload,
                        error,
                        new Date(),
                    );
                    throw error;
                }
                this.logger.warn(`Workflow event notification schedule ${schedule.id} failed: ${toErrorMessage(error)}`);
            }
        }
    }

    private async reconcileAutomaticWorkflowCompletionSchedules(now: Date): Promise<void> {
        const schedules = await this.schedules.find({
            where: {
                status: 'active',
                scheduleKind: 'workflow_event',
                triggerProvider: 'workflow',
                triggerType: WORKFLOW_RUN_TERMINAL_EVENT_TYPE,
            },
            order: {createdAt: 'ASC'},
            take: 25,
        });
        for (const schedule of schedules) {
            const config = tryReadWorkflowEventNotificationConfig(schedule);
            if (!config || !isAutomaticWorkflowCompletionNotification(config)) continue;
            const workflowRunId = typeof config.metadata.workflowRunId === 'string'
                ? config.metadata.workflowRunId
                : null;
            if (!workflowRunId) continue;
            if (!isWorkflowCompletionRetryDue(schedule, now)) continue;
            const inspection = await this.workflows.getRunInspection(
                workflowRunId,
                schedule.createdByUserId,
            );
            if (!inspection || !isTerminalWorkflowRunStatus(inspection.status)) continue;
            const payload = workflowRunInspectionEvent(schedule, inspection);
            try {
                await this.executeWorkflowEventNotification(schedule, config, payload);
            } catch (error) {
                await this.recordWorkflowCompletionAttemptFailure(
                    schedule,
                    config,
                    payload,
                    error,
                    now,
                );
            }
        }
    }

    /**
     * Counts one spent delivery attempt and decides whether the subscription keeps trying.
     *
     * The count lives on the schedule so it survives a restart, and it is what makes the next
     * attempt a real one: the idempotency key of the queued turn carries it, so the retry runs the
     * assistant again instead of re-reading the settled failure of the previous attempt.
     */
    private async recordWorkflowCompletionAttemptFailure(
        schedule: ScheduledWorkflowEntity,
        config: WorkflowEventNotificationConfig,
        payload: WorkflowRunEventPayload,
        error: unknown,
        now: Date,
    ): Promise<void> {
        const summary = toErrorMessage(error);
        const attempt = await this.countWorkflowCompletionAttempt(schedule.id, now);
        if (attempt === null) return;
        if (attempt < WORKFLOW_COMPLETION_MAX_ATTEMPTS) {
            const retryInMs = workflowCompletionRetryDelayMs(attempt);
            this.logger.warn(
                `Workflow completion handoff ${schedule.id} attempt ${attempt}/${WORKFLOW_COMPLETION_MAX_ATTEMPTS} `
                + `failed run=${payload.workflowRunId}, retrying in ${Math.round(retryInMs / 1_000)}s: ${summary}`,
            );
            return;
        }
        this.logger.error(
            `Workflow completion handoff ${schedule.id} gave up after ${attempt} attempts `
            + `run=${payload.workflowRunId}: ${summary}`,
        );
        await this.abandonWorkflowCompletionSubscription(schedule, config, payload);
    }

    private async countWorkflowCompletionAttempt(
        scheduleId: string,
        now: Date,
    ): Promise<number | null> {
        await this.schedules.createQueryBuilder()
            .update(ScheduledWorkflowEntity)
            .set({
                failureCount: () => '"failureCount" + 1',
                lastFailureAt: now,
            })
            .where('"id" = :id', {id: scheduleId})
            .execute();
        const fresh = await this.schedules.findOne({where: {id: scheduleId}});
        return fresh === null ? null : fresh.failureCount;
    }

    /**
     * Terminal state of an exhausted subscription. Silence is the one outcome the caller asked
     * against, so the machine-rendered summary goes out here even though a live attempt refuses it:
     * by now there is no attempt left to produce the assistant's own reply.
     */
    private async abandonWorkflowCompletionSubscription(
        schedule: ScheduledWorkflowEntity,
        config: WorkflowEventNotificationConfig,
        payload: WorkflowRunEventPayload,
    ): Promise<void> {
        try {
            await this.postWorkflowEventNotification(
                schedule,
                renderWorkflowCompletionFallback(config, payload),
            );
        } catch (error) {
            this.logger.warn(
                `Workflow completion fallback delivery failed for schedule ${schedule.id}: ${toErrorMessage(error)}`,
            );
        }
        await this.schedules.delete({id: schedule.id});
    }

    private async findAutomaticWorkflowCompletionSchedule(
        workflowRunId: string,
        createdByUserId: string,
    ): Promise<ScheduledWorkflowEntity | null> {
        const schedules = await this.schedules.find({
            where: {
                status: 'active',
                scheduleKind: 'workflow_event',
                triggerProvider: 'workflow',
                triggerType: WORKFLOW_RUN_TERMINAL_EVENT_TYPE,
                createdByUserId,
            },
            order: {createdAt: 'ASC'},
        });
        return schedules.find((schedule) => {
            const config = tryReadWorkflowEventNotificationConfig(schedule);
            return config !== null
                && isAutomaticWorkflowCompletionNotification(config)
                && config.metadata.workflowRunId === workflowRunId;
        }) ?? null;
    }

    private async claimScheduleRun(
        schedule: ScheduledWorkflowEntity,
        scheduledFor: Date,
        idempotencyKey: string = scheduleRunIdempotencyKey(schedule.id, scheduledFor),
    ): Promise<ScheduleRunClaimResult> {
        const startedAt = new Date();
        const run = this.runs.create({
            scheduleId: schedule.id,
            scheduledFor,
            idempotencyKey,
            leaseOwner: this.leaseOwner,
            lockExpiresAt: new Date(startedAt.getTime() + SCHEDULE_RUN_LEASE_MS),
            startedAt,
            finishedAt: null,
            status: 'running',
            workflowRunId: null,
            outputJson: null,
            outputText: null,
            error: null,
            durationMs: null,
            postedMessageId: null,
        });
        try {
            const saved = await this.runs.save(run);
            return {claimed: true, run: saved, startedAt};
        } catch (error) {
            const existing = await this.runs.findOne({where: {idempotencyKey}});
            if (existing) {
                if (existing.status !== 'running') return {claimed: false, existing, advanceSchedule: true};
                const expired = await this.expireRunningScheduleClaim(existing, startedAt);
                return {claimed: false, existing: expired ?? existing, advanceSchedule: Boolean(expired)};
            }
            if (isUniqueConstraintError(error)) return {claimed: false, existing: null, advanceSchedule: false};
            throw error;
        }
    }

    private async expireRunningScheduleClaim(
        existing: ScheduledWorkflowRunEntity,
        now: Date,
    ): Promise<ScheduledWorkflowRunEntity | null> {
        const durationMs = existing.startedAt ? Math.max(0, now.getTime() - existing.startedAt.getTime()) : null;
        const result = await this.runs.update(
            {id: existing.id, status: 'running', lockExpiresAt: LessThanOrEqual(now)},
            {
                status: 'failed',
                finishedAt: now,
                durationMs,
                lockExpiresAt: null,
                error: 'Scheduler lease expired before completion.',
            },
        );
        if (!result.affected) return null;
        return this.runs.findOne({where: {id: existing.id}});
    }

    private async executeSchedule(
        schedule: ScheduledWorkflowEntity,
        scheduledFor: Date,
        run: ScheduledWorkflowRunEntity,
        startedAt: Date,
    ): Promise<void> {
        const stopHeartbeat = this.startScheduleRunLeaseHeartbeat(run);
        const scheduleAttemptId = `schedule:${schedule.id}:${scheduledFor.toISOString()}`;
        const assistantTask = tryReadAssistantTaskPayload(schedule);
        try {
            const runUserId = this.resolveRunUserId(schedule);
            const direction = await this.resolveRunDirection(schedule, runUserId);
            if (assistantTask) {
                await this.executeAssistantTaskSchedule(schedule, run, startedAt, scheduledFor, runUserId, direction, assistantTask);
                return;
            }
            const inputs = WorkflowValueSchema.parse(parseInputsJson(schedule.inputsJson));
            const destination = scheduleResultDestination(schedule);
            const result = await this.workflows.launch({
                workflowName: schedule.workflowName,
                userId: runUserId,
                teamId: direction,
                inputs,
                context: {
                    scheduleId: schedule.id,
                    scheduleKind: schedule.scheduleKind,
                    scheduledFor: scheduledFor.toISOString(),
                },
                destination,
                resultDelivery: destination === null ? 'none' : 'channel',
                realtimeReport: destination !== null && schedule.realtimeReport,
            });
            run.workflowRunId = result.envelope.runId;
            await this.finishRun(
                run,
                'queued',
                startedAt,
                workflowEngineLaunchOutput(result),
                null,
                null,
                schedule.scheduleKind,
            );
            await this.resetScheduleFailures(schedule.id);
        } catch (error) {
            const message = toErrorMessage(error);
            if (assistantTask) {
                await this.finishRun(run, 'failed', startedAt, null, message, undefined, schedule.scheduleKind);
                try {
                    const postedMessageId = await this.postResult(schedule, {
                        kind: 'assistant_task',
                        status: 'failed',
                        scheduledFor,
                        targetName: assistantTask.agentName,
                        outputText: null,
                        error: message,
                    });
                    if (postedMessageId !== null) {
                        await this.runs.update({id: run.id}, {postedMessageId});
                    }
                } catch (deliveryError) {
                    this.logger.warn(
                        `Scheduled assistant task ${schedule.id} failure delivery failed: ${toErrorMessage(deliveryError)}`,
                    );
                }
                await this.handleScheduleFailure(schedule, message, scheduledFor);
                return;
            }
            if (error instanceof WorkflowEngineLaunchError && error.code === 'workflow_not_found') {
                await this.disableSchedule(schedule, message);
            }
            const delivery = await this.deliverScheduledWorkflowCompletion(schedule, {
                workflowRunId: scheduleAttemptId,
                workflowName: schedule.workflowName,
                status: 'failed',
                startedAt,
                output: null,
                error: message,
            });
            run.postedMessageId = delivery.postedMessageId;
            await this.finishRun(run, 'failed', startedAt, null, message, delivery.outputText, schedule.scheduleKind);
            await this.handleScheduleFailure(schedule, message, scheduledFor, {
                notify: delivery.postedMessageId === null,
            });
        } finally {
            stopHeartbeat();
            await this.advanceSchedule(schedule, scheduledFor);
        }
    }

    private startScheduleRunLeaseHeartbeat(run: ScheduledWorkflowRunEntity): () => void {
        const timer = setInterval(() => {
            void this.refreshScheduleRunLease(run.id);
        }, SCHEDULE_RUN_LEASE_HEARTBEAT_MS);
        if (typeof timer.unref === 'function') timer.unref();
        return () => {
            clearInterval(timer);
        };
    }

    private async refreshScheduleRunLease(runId: number): Promise<void> {
        const now = new Date();
        await this.runs.update(
            {id: runId, status: 'running', leaseOwner: this.leaseOwner},
            {lockExpiresAt: new Date(now.getTime() + SCHEDULE_RUN_LEASE_MS)},
        );
    }

    private async handleScheduleFailure(
        schedule: ScheduledWorkflowEntity,
        failureSummary: string,
        scheduledFor: Date,
        options: {notify?: boolean} = {},
    ): Promise<void> {
        const outcome = await this.recordScheduleFailure(schedule, failureSummary);
        if (outcome === null) return;
        if (options.notify !== false) {
            try {
                await this.notifyScheduleFailure(
                    outcome.schedule,
                    failureSummary,
                    scheduledFor,
                    outcome.failureCount,
                    outcome.autoPaused,
                );
            } catch (error) {
                this.logger.warn(`Schedule ${schedule.id} failure notification failed: ${toErrorMessage(error)}`);
            }
        }
    }

    private async recordScheduleFailure(
        schedule: ScheduledWorkflowEntity,
        failureSummary: string,
    ): Promise<{schedule: ScheduledWorkflowEntity; failureCount: number; autoPaused: boolean} | null> {
        const now = new Date();
        await this.schedules.createQueryBuilder()
            .update(ScheduledWorkflowEntity)
            .set({
                failureCount: () => '"failureCount" + 1',
                lastFailureAt: now,
            })
            .where('"id" = :id', {id: schedule.id})
            .andWhere('"status" <> :disabled', {disabled: 'disabled'})
            .execute();
        const fresh = await this.schedules.findOne({where: {id: schedule.id}});
        if (fresh === null || fresh.status === 'disabled') return null;
        const autoPaused = fresh.failureCount >= SCHEDULE_FAILURE_AUTO_PAUSE_THRESHOLD;
        if (autoPaused && fresh.status === 'active') {
            const reason = `Auto-paused after ${fresh.failureCount} consecutive failures. Last error: ${truncate(failureSummary, 500)}`;
            const result = await this.schedules.update(
                {id: fresh.id, status: 'active'},
                {status: 'paused', nextRunAt: null, disabledReason: reason},
            );
            if (result.affected) {
                fresh.status = 'paused';
                fresh.nextRunAt = null;
                fresh.disabledReason = reason;
            }
        }
        return {schedule: fresh, failureCount: fresh.failureCount, autoPaused: fresh.status === 'paused' && autoPaused};
    }

    private async notifyScheduleFailure(
        schedule: ScheduledWorkflowEntity,
        failureSummary: string,
        scheduledFor: Date,
        consecutiveFailures: number,
        autoPaused: boolean,
    ): Promise<void> {
        const recipient = scheduleFailureRecipient(schedule);
        if (recipient === null) {
            this.logger.warn(`Schedule ${schedule.id} failed but has no recipient to notify.`);
            return;
        }
        const adapter = this.channels.tryGet(recipient.channel);
        if (!adapter) {
            this.logger.warn(`Schedule failure notification skipped: channel "${recipient.channel}" is not available.`);
            return;
        }
        await adapter.client.postPrivate(
            directMessageContext(recipient.channel, recipient.userId),
            {text: truncate(defaultScheduleFailureMessage(
                schedule,
                failureSummary,
                scheduledFor,
                consecutiveFailures,
                autoPaused,
            ), OUTPUT_TEXT_LIMIT)},
        );
    }

    private async executeAssistantTaskSchedule(
        schedule: ScheduledWorkflowEntity,
        run: ScheduledWorkflowRunEntity,
        startedAt: Date,
        scheduledFor: Date,
        runUserId: string,
        direction: string | null,
        task: ScheduledAssistantTaskPayload,
    ): Promise<void> {
        if (!this.agents) throw new Error('Agent service is not configured.');
        const result = await this.agents.run({
            agentName: task.agentName,
            prompt: buildScheduledAssistantTaskPrompt(schedule, task, scheduledFor),
            userId: runUserId,
            chat: agentChatContextFromSchedule(schedule, runUserId, direction),
            scopeId: `schedule:${schedule.id}:${task.agentName}`,
            scopeSource: 'schedule',
        });
        const completed = result.status === 'completed';
        const outputText = result.result ?? (completed ? 'Done.' : 'Agent task failed.');
        let postedMessageId: string | null;
        try {
            postedMessageId = await this.postResult(schedule, {
                kind: 'assistant_task',
                status: completed ? 'succeeded' : 'failed',
                scheduledFor,
                targetName: task.agentName,
                outputText: completed ? outputText : null,
                error: completed ? null : outputText,
            });
        } catch (error) {
            const deliveryError = toErrorMessage(error);
            const message = completed
                ? `Assistant task completed, but result delivery failed: ${deliveryError}`
                : `Assistant task failed: ${outputText}. Result delivery also failed: ${deliveryError}`;
            await this.finishRun(
                run,
                'failed',
                startedAt,
                assistantTaskOutput(result),
                message,
                outputText,
                schedule.scheduleKind,
            );
            await this.handleScheduleFailure(schedule, message, scheduledFor);
            return;
        }
        run.postedMessageId = postedMessageId;
        await this.finishRun(
            run,
            completed ? 'succeeded' : 'failed',
            startedAt,
            assistantTaskOutput(result),
            completed ? null : outputText,
            outputText,
            schedule.scheduleKind,
        );
        if (completed) {
            await this.resetScheduleFailures(schedule.id);
        } else {
            await this.handleScheduleFailure(schedule, outputText, scheduledFor);
        }
    }

    private async executeWorkflowEventNotification(
        schedule: ScheduledWorkflowEntity,
        config: WorkflowEventNotificationConfig,
        payload: WorkflowRunEventPayload,
    ): Promise<void> {
        const scheduledFor = workflowEventDate(payload);
        const claim = await this.claimScheduleRun(
            schedule,
            scheduledFor,
            scheduleEventIdempotencyKey(schedule.id, workflowEventClaimId(payload)),
        );
        if (!claim.claimed) return;
        const {run, startedAt} = claim;
        run.workflowRunId = payload.workflowRunId;
        try {
            const delivery = config.delivery === 'assistant'
                ? await this.deliverWorkflowEventNotificationViaAssistant(schedule, config, payload)
                : await this.deliverWorkflowEventNotificationDirect(schedule, config, payload);
            const outputText = delivery.outputText;
            run.postedMessageId = delivery.postedMessageId;
            await this.finishRun(run, 'succeeded', startedAt, {
                workflowRunId: payload.workflowRunId,
                workflowName: payload.workflowName,
                status: payload.status,
                eventType: payload.type,
                delivery: delivery.delivery,
                ...(delivery.handoffError ? {handoffError: delivery.handoffError} : {}),
                ...(delivery.agentRunId !== null ? {agentRunId: delivery.agentRunId} : {}),
                ...(delivery.agentSessionId ? {agentSessionId: delivery.agentSessionId} : {}),
            }, null, outputText, schedule.scheduleKind);
            await this.advanceWorkflowEventNotificationSchedule(schedule, scheduledFor, config);
        } catch (error) {
            if (isAutomaticWorkflowCompletionNotification(config)) {
                await this.runs.delete({id: run.id});
                throw error;
            }
            await this.finishRun(
                run,
                'recovery_required',
                startedAt,
                null,
                `Workflow event delivery outcome is unknown: ${toErrorMessage(error)}`,
                undefined,
                schedule.scheduleKind,
            );
            throw error;
        }
    }

    private async deliverWorkflowEventNotificationDirect(
        schedule: ScheduledWorkflowEntity,
        config: WorkflowEventNotificationConfig,
        payload: WorkflowRunEventPayload,
    ): Promise<WorkflowEventNotificationDeliveryResult> {
        const outputText = renderWorkflowEventNotification(config, payload);
        const postedMessageId = await this.postWorkflowEventNotification(schedule, outputText);
        return {
            delivery: 'direct',
            outputText,
            postedMessageId,
            handoffError: null,
            agentRunId: null,
            agentSessionId: null,
        };
    }

    /**
     * Hands the completion to the durable conversation turn queue and waits for its recorded
     * outcome. The queue owns FIFO against the user's own messages and idempotency, so a delivery
     * repeated after a restart reads the existing entry instead of running the assistant twice.
     */
    private async deliverWorkflowEventNotificationViaAssistant(
        schedule: ScheduledWorkflowEntity,
        config: WorkflowEventNotificationConfig,
        payload: WorkflowRunEventPayload,
    ): Promise<WorkflowEventNotificationDeliveryResult> {
        const automaticCompletion = isAutomaticWorkflowCompletionNotification(config);
        const chat = scheduleOutputChatContext(schedule);
        if (!chat) throw new Error('Workflow completion assistant delivery requires channel output.');
        const turns = this.conversationTurns;
        if (!turns) throw new Error('Conversation turn queue is not configured.');

        const {entry} = await turns.enqueueWorkflowCompletion({
            chat,
            idempotencyKey: workflowCompletionIdempotencyKey(
                schedule.id,
                payload,
                automaticCompletion ? schedule.failureCount : 0,
            ),
            completion: {
                workflowRunId: payload.workflowRunId,
                workflowName: payload.workflowName,
                status: payload.status,
                eventType: payload.type,
                occurredAt: payload.finishedAt ?? payload.updatedAt,
                brief: buildWorkflowCompletionBrief(payload, config.message, automaticCompletion),
                fallbackText: renderWorkflowCompletionFallback(config, payload),
                fallbackAllowed: !automaticCompletion,
            },
        });

        const settled = await turns.awaitTerminalOutcome(entry.id, {
            timeoutMs: WORKFLOW_COMPLETION_TURN_TIMEOUT_MS,
        });
        if (settled === null) {
            throw new Error('Workflow completion assistant handoff did not settle in time.');
        }
        if (settled.status === 'failed') {
            throw new Error('Workflow completion assistant handoff failed.');
        }
        const result = turns.readResult(settled);
        if (result === null || result.outputText === null) {
            throw new Error('Workflow completion assistant handoff produced no reply.');
        }
        if (result.handoffError !== null) {
            this.logger.warn(
                `Workflow completion assistant handoff fell back for schedule ${schedule.id}: `
                + result.handoffError,
            );
        }
        return {
            delivery: result.delivery === 'assistant_fallback' ? 'assistant_fallback' : 'assistant',
            outputText: result.outputText,
            postedMessageId: result.postedMessageId,
            handoffError: result.handoffError === null
                ? null
                : truncate(result.handoffError, WORKFLOW_COMPLETION_BRIEF_ERROR_LIMIT),
            agentRunId: result.agentRunId,
            agentSessionId: result.agentSessionId,
        };
    }

    private async resolveWorkflowForCreate(
        actor: UserEntity,
        input: ScheduledWorkflowCreateInput,
    ): Promise<ActiveWorkflowDefinition> {
        if (input.scope === 'team' && !actor.teamId) {
            throw new Error('Team schedule requires a user direction.');
        }
        const workflowName = input.workflowName?.trim();
        if (!workflowName) throw new Error('workflowName is required.');
        const workflow = await this.catalog.getActiveWorkflow(workflowName);
        if (workflow === null) {
            throw new Error(`Workflow "${workflowName}" is not registered in the active catalog snapshot.`);
        }
        return workflow;
    }

    private resolveScope(actor: UserEntity, scope: ScheduledWorkflowScope): {ownerUserId: string | null; direction: string | null} {
        if (scope === 'personal') {
            return {ownerUserId: actor.userId, direction: null};
        }
        if (!actor.teamId) throw new Error('Team schedule requires a user direction.');
        return {ownerUserId: null, direction: actor.teamId};
    }

    private resolveOutput(
        output: ScheduledWorkflowOutputInput | undefined,
        defaultChat: ChatContext | undefined,
    ): ResolvedScheduleOutput {
        const mode = output?.mode ?? (defaultChat ? 'channel' : 'none');
        if (mode === 'none') return {mode: 'none'};
        const chat = output?.mode === 'channel' ? output.chat ?? defaultChat : defaultChat;
        if (!chat) throw new Error('Channel output requires chat context.');
        return {
            mode: 'channel',
            chat,
            realtimeReport: output?.mode === 'channel' && (output.realtimeReport ?? false),
        };
    }

    private canManage(user: UserEntity, schedule: ScheduledWorkflowEntity): boolean {
        if (schedule.scope === 'personal') return schedule.ownerUserId === user.userId;
        return Boolean(user.teamId) && schedule.direction === user.teamId;
    }

    private async findLastRun(scheduleId: string): Promise<ScheduledWorkflowRunEntity | null> {
        return this.runs.findOne({
            where: {scheduleId},
            order: {scheduledFor: 'DESC', id: 'DESC'},
        });
    }

    private async finishRun(
        run: ScheduledWorkflowRunEntity,
        status: Exclude<ScheduledWorkflowRunStatus, 'running' | 'skipped'>,
        startedAt: Date,
        output: Record<string, unknown> | null,
        error: string | null,
        outputText?: string | null,
        scheduleKind?: ScheduledWorkflowKind,
    ): Promise<void> {
        run.status = status;
        run.finishedAt = new Date();
        run.durationMs = run.finishedAt.getTime() - startedAt.getTime();
        run.lockExpiresAt = null;
        run.outputJson = output ? encodeJson(output) : null;
        run.outputText = outputText === undefined
            ? output ? renderWorkflowOutput(output) : null
            : outputText;
        run.error = error;
        await this.runs.save(run);
        this.metrics.recordScheduleRun({
            scheduleKind,
            status: status === 'succeeded' || status === 'queued' ? 'success' : 'failure',
            errorType: error ? 'schedule_error' : null,
        });
    }

    private async resetScheduleFailures(scheduleId: string): Promise<void> {
        await this.schedules.update(
            {id: scheduleId},
            {failureCount: 0, lastFailureAt: null},
        );
    }

    private async advanceSchedule(schedule: ScheduledWorkflowEntity, scheduledFor: Date): Promise<void> {
        const fresh = await this.schedules.findOne({where: {id: schedule.id}});
        if (!fresh || fresh.status !== 'active') return;
        fresh.lastRunAt = scheduledFor;
        try {
            if (readScheduleDefinition(fresh).source.kind === 'once') {
                fresh.status = 'disabled';
                fresh.nextRunAt = null;
                fresh.disabledReason = 'One-shot schedule completed.';
            } else {
                fresh.nextRunAt = nextRunAfterExecution(fresh, scheduledFor);
            }
            await this.schedules.save(fresh);
        } catch (error) {
            await this.disableSchedule(fresh, toErrorMessage(error));
        }
    }

    private async disableSchedule(schedule: ScheduledWorkflowEntity, reason: string): Promise<void> {
        schedule.status = 'disabled';
        schedule.disabledReason = reason;
        schedule.nextRunAt = null;
        await this.schedules.save(schedule);
    }

    private resolveRunUserId(schedule: ScheduledWorkflowEntity): string {
        if (schedule.scope === 'team') {
            if (!schedule.direction) throw new Error('Team schedule has no direction.');
            return schedule.createdByUserId;
        }
        if (!schedule.ownerUserId) throw new Error('Personal schedule has no owner.');
        return schedule.ownerUserId;
    }

    private async resolveRunDirection(schedule: ScheduledWorkflowEntity, runUserId: string): Promise<string | null> {
        if (schedule.scope === 'team') return schedule.direction;
        const user = await this.users.findByUserId(runUserId);
        return user?.teamId ?? null;
    }

    private async postResult(schedule: ScheduledWorkflowEntity, result: {
        kind: 'workflow' | 'assistant_task';
        status: 'succeeded' | 'failed';
        scheduledFor: Date;
        targetName: string;
        outputText: string | null;
        error: string | null;
    }): Promise<string | null> {
        const ctx = scheduleOutputChatContext(schedule);
        if (!ctx) return null;
        const adapter = this.channels.tryGet(ctx.channel);
        if (!adapter) return null;
        const title = result.kind === 'assistant_task'
            ? result.status === 'succeeded' ? 'Scheduled assistant task completed' : 'Scheduled assistant task failed'
            : result.status === 'succeeded' ? 'Scheduled workflow completed' : 'Scheduled workflow failed';
        const body = result.status === 'succeeded'
            ? result.outputText ?? 'Done.'
            : result.error ?? 'Unknown error.';
        const message = [
            `*${title}*: \`${result.targetName}\``,
            `Schedule: \`${schedule.name}\` · ${result.scheduledFor.toISOString()}`,
            truncate(body, OUTPUT_TEXT_LIMIT),
        ].join('\n');
        const posted = await adapter.client.postReply(ctx, {text: message});
        return posted.messageId;
    }

    private async postWorkflowEventNotification(
        schedule: ScheduledWorkflowEntity,
        message: string,
    ): Promise<string | null> {
        const ctx = scheduleOutputChatContext(schedule);
        if (!ctx) return null;
        const adapter = this.channels.tryGet(ctx.channel);
        if (!adapter) return null;
        const posted = await adapter.client.postReply(ctx, {text: truncate(message, OUTPUT_TEXT_LIMIT)});
        return posted.messageId;
    }

    private async deliverScheduledWorkflowCompletion(
        schedule: ScheduledWorkflowEntity,
        input: ScheduledWorkflowCompletionInput,
    ): Promise<ScheduledWorkflowCompletionDeliveryResult> {
        if (!scheduleOutputChatContext(schedule)) {
            return {
                outputText: input.status === 'completed'
                    ? renderWorkflowOutput(input.output ?? {})
                    : input.error ?? 'Unknown error.',
                postedMessageId: null,
            };
        }
        const payload = scheduledWorkflowCompletionPayload(schedule, input);
        const config = WorkflowEventNotificationConfigSchema.parse({
            action: 'notify',
            provider: 'workflow',
            type: payload.type,
            filters: [],
            metadata: {source: 'scheduled-workflow', scheduleId: schedule.id},
            delivery: 'assistant',
            message: input.status === 'completed' ? 'Scheduled workflow completed' : 'Scheduled workflow failed',
            disableAfterFirstMatch: false,
        });
        const delivery = await this.deliverWorkflowEventNotificationViaAssistant(schedule, config, payload);
        return {outputText: delivery.outputText, postedMessageId: delivery.postedMessageId};
    }

    private async advanceWorkflowEventNotificationSchedule(
        schedule: ScheduledWorkflowEntity,
        scheduledFor: Date,
        config: WorkflowEventNotificationConfig,
    ): Promise<void> {
        const fresh = await this.schedules.findOne({where: {id: schedule.id}});
        if (!fresh || fresh.status !== 'active') return;
        fresh.lastRunAt = scheduledFor;
        fresh.failureCount = 0;
        fresh.lastFailureAt = null;
        if (config.disableAfterFirstMatch) {
            if (isAutomaticWorkflowCompletionNotification(config)) {
                await this.schedules.delete({id: fresh.id});
                return;
            }
            fresh.status = 'disabled';
            fresh.nextRunAt = null;
            fresh.disabledReason = 'Workflow event notification delivered.';
        }
        await this.schedules.save(fresh);
    }
}

function renderWorkflowOutput(output: Record<string, unknown>): string {
    const entries = Object.entries(output);
    if (entries.length === 0) return 'Готово.';
    if (entries.length === 1) {
        const [, value] = entries[0];
        if (typeof value === 'string') return truncate(value, OUTPUT_TEXT_LIMIT);
    }
    return truncate(entries
        .map(([key, value]) => `${key}: ${renderValue(value)}`)
        .join('\n'), OUTPUT_TEXT_LIMIT);
}

function scheduledWorkflowCompletionPayload(
    schedule: ScheduledWorkflowEntity,
    input: ScheduledWorkflowCompletionInput,
): WorkflowRunEventPayload {
    const finishedAt = new Date().toISOString();
    return {
        type: input.status === 'completed' ? 'workflow.run.completed' : 'workflow.run.failed',
        workflowRunId: input.workflowRunId,
        workflowName: input.workflowName,
        status: input.status,
        scope: schedule.scope,
        ownerUserId: schedule.ownerUserId,
        direction: schedule.direction,
        createdByUserId: schedule.createdByUserId,
        startedAt: input.startedAt.toISOString(),
        finishedAt,
        updatedAt: finishedAt,
        output: input.output,
        error: input.error,
        pendingPrompt: null,
        triggerAncestry: [],
    };
}

function isAssistantTaskInput(
    input: ScheduledWorkflowCreateInput,
): input is ScheduledAssistantTaskCronCreateInput | ScheduledAssistantTaskOnceCreateInput | ScheduledAssistantTaskIntervalCreateInput {
    return input.action === 'assistant_task';
}

function buildAssistantTaskPayload(
    input: ScheduledAssistantTaskCronCreateInput | ScheduledAssistantTaskOnceCreateInput | ScheduledAssistantTaskIntervalCreateInput,
): Record<string, unknown> {
    return ScheduledAssistantTaskPayloadSchema.parse({
        action: 'assistant_task',
        agentName: input.agentName?.trim() || 'assistant',
        task: input.task.trim(),
    });
}

function tryReadAssistantTaskPayload(schedule: ScheduledWorkflowEntity): ScheduledAssistantTaskPayload | null {
    try {
        const definition = readScheduleDefinition(schedule);
        if (definition.action.kind !== 'assistantTask') return null;
        return ScheduledAssistantTaskPayloadSchema.parse({
            action: 'assistant_task',
            agentName: definition.action.agentName,
            task: definition.action.task,
        });
    } catch {
        return null;
    }
}

function scheduleFailureRecipient(
    schedule: ScheduledWorkflowEntity,
): {channel: ChannelKind; userId: string} | null {
    const destination = scheduleOutputChatContext(schedule);
    const userId = schedule.ownerUserId ?? schedule.createdByUserId;
    if (!userId) return null;
    return {channel: destination?.channel ?? 'slack', userId};
}

function directMessageContext(channel: ChannelKind, recipientUserId: string): ChatContext {
    const externalUserId = channel === 'telegram' && recipientUserId.startsWith('telegram:')
        ? recipientUserId.slice('telegram:'.length)
        : recipientUserId;
    return {
        channel,
        channelId: externalUserId,
        threadId: null,
        externalUserId,
        userId: recipientUserId,
        tenantId: null,
        isDirectMessage: true,
    };
}

function defaultScheduleFailureMessage(
    schedule: ScheduledWorkflowEntity,
    failureSummary: string,
    scheduledFor: Date,
    consecutiveFailures: number,
    autoPaused: boolean,
): string {
    const lines = [
        `*Scheduled task failed*: \`${schedule.name}\``,
        `Planned: ${scheduledFor.toISOString()}`,
        `Consecutive failures: ${consecutiveFailures}`,
        `Error: ${truncate(failureSummary, 800)}`,
    ];
    if (autoPaused) {
        lines.push('This schedule has been auto-paused. Resume it after fixing the issue.');
    }
    return lines.join('\n');
}

function buildScheduledAssistantTaskPrompt(
    schedule: ScheduledWorkflowEntity,
    task: ScheduledAssistantTaskPayload,
    scheduledFor: Date,
): string {
    return [
        'Выполни отложенную задачу сейчас.',
        'Не пересказывай параметры schedule и не объясняй, что это scheduled task, если это не нужно для ответа.',
        `Название: ${schedule.name}`,
        `Плановое время: ${scheduledFor.toISOString()}`,
        '',
        'Задача:',
        task.task,
    ].join('\n');
}

function agentChatContextFromSchedule(
    schedule: ScheduledWorkflowEntity,
    runUserId: string,
    direction: string | null,
): AgentChatContext {
    const ctx = scheduleOutputChatContext(schedule);
    return {
        channel: ctx?.channel,
        channelId: ctx?.channelId,
        threadTs: ctx?.threadId,
        userId: runUserId,
        teamId: ctx?.tenantId ?? direction ?? undefined,
        externalUserId: ctx?.externalUserId ?? runUserId,
        isDirectMessage: ctx?.isDirectMessage,
    };
}

function assistantTaskOutput(result: AgentRunResult): Record<string, unknown> {
    return {
        status: result.status,
        result: result.result ?? '',
        sessionId: result.sessionId,
        runId: result.runId,
        ...(result.nextStatus ? {nextStatus: result.nextStatus} : {}),
        ...(result.pullRequest ? {pullRequest: result.pullRequest} : {}),
        ...(result.suggestedPrompts ? {suggestedPrompts: result.suggestedPrompts} : {}),
        ...(result.threadTitle ? {threadTitle: result.threadTitle} : {}),
    };
}

function resolveScheduleTiming(
    input: ScheduledWorkflowCreateInput,
    timezone: string,
): {
    cronExpression: string;
    runAt: Date | null;
    intervalSeconds: number | null;
    requestedDelaySeconds: number | null;
    nextRunAt: Date | null;
} {
    if (isCronCreateInput(input)) {
        const cronExpression = input.cronExpression.trim();
        parseCronExpression(cronExpression);
        return {
            cronExpression,
            runAt: null,
            intervalSeconds: null,
            requestedDelaySeconds: null,
            nextRunAt: nextCronRun(cronExpression, timezone),
        };
    }
    if (input.scheduleKind === 'once') {
        const runAt = validDate(input.runAt, 'runAt');
        return {
            cronExpression: LEGACY_CRON_SENTINELS.once,
            runAt,
            intervalSeconds: null,
            requestedDelaySeconds: input.requestedDelaySeconds ?? null,
            nextRunAt: runAt,
        };
    }
    if (input.scheduleKind === 'interval') {
        const intervalSeconds = validIntervalSeconds(input.intervalSeconds);
        const startAt = input.startAt ? validDate(input.startAt, 'startAt') : null;
        return {
            cronExpression: LEGACY_CRON_SENTINELS.interval,
            runAt: startAt,
            intervalSeconds,
            requestedDelaySeconds: null,
            nextRunAt: nextIntervalRun(intervalSeconds, startAt),
        };
    }
    const kind = input.scheduleKind;
    return {
        cronExpression: kind === 'external_trigger'
            ? LEGACY_CRON_SENTINELS.external_trigger
            : LEGACY_CRON_SENTINELS.workflow_event,
        runAt: null,
        intervalSeconds: null,
        requestedDelaySeconds: null,
        nextRunAt: null,
    };
}

function buildScheduleDefinition(input: {
    scheduleKind: ScheduledWorkflowKind;
    timing: {
        cronExpression: string;
        runAt: Date | null;
        intervalSeconds: number | null;
        requestedDelaySeconds: number | null;
    };
    timezone: string;
    workflowName: string | null;
    inputs: Record<string, unknown>;
    output: {mode: 'none'; chat?: never} | {mode: 'channel'; chat: ChatContext};
    input: ScheduledWorkflowCreateInput;
    triggerConfig: TriggerConfig | WorkflowEventNotificationConfig | null;
    assistantTask: boolean;
    notification: boolean;
}): ScheduleDefinition {
    const source = input.scheduleKind === 'cron'
        ? {kind: 'cron' as const, expression: input.timing.cronExpression, timezone: input.timezone}
        : input.scheduleKind === 'once'
            ? {
                kind: 'once' as const,
                runAt: requiredScheduleDate(input.timing.runAt, 'runAt').toISOString(),
                requestedDelaySeconds: input.timing.requestedDelaySeconds,
            }
            : input.scheduleKind === 'interval'
                ? {
                    kind: 'interval' as const,
                    intervalSeconds: validIntervalSeconds(input.timing.intervalSeconds),
                    startAt: input.timing.runAt?.toISOString() ?? null,
                    timezone: input.timezone,
                }
                : {
                    kind: 'event' as const,
                    provider: requiredTriggerConfig(input.triggerConfig).provider,
                    type: requiredTriggerConfig(input.triggerConfig).type,
                };
    const output = input.output.mode === 'none'
        ? {mode: 'none' as const}
        : {
            mode: 'channel' as const,
            destination: {
                channel: input.output.chat.channel,
                channelId: input.output.chat.channelId,
                threadId: input.output.chat.threadId,
                externalUserId: input.output.chat.externalUserId,
                userId: input.output.chat.userId,
                tenantId: input.output.chat.tenantId,
                isDirectMessage: input.output.chat.isDirectMessage,
            },
        };
    const action = input.assistantTask
        ? assistantTaskDefinition(input.inputs)
        : input.notification
            ? notificationDefinition(input.input)
            : {
                kind: 'workflow' as const,
                workflowName: input.workflowName ?? (() => {
                    throw new Error('workflowName is required.');
                })(),
                inputs: WorkflowValueSchema.parse(input.inputs),
                event: scheduleEventDefinition(input.input),
            };
    return ScheduleDefinitionSchema.parse({version: 1, source, action, output});
}

function requiredScheduleDate(value: Date | null, field: string): Date {
    if (value === null) throw new Error(`${field} is required.`);
    return validDate(value, field);
}

function requiredTriggerConfig(
    value: TriggerConfig | WorkflowEventNotificationConfig | null,
): {provider: string; type: string} {
    if (value === null) throw new Error('Event schedule requires trigger config.');
    return value;
}

function assistantTaskDefinition(inputs: Record<string, unknown>): {kind: 'assistantTask'; agentName: string; task: string} {
    const task = ScheduledAssistantTaskPayloadSchema.parse(inputs);
    return {kind: 'assistantTask', agentName: task.agentName, task: task.task};
}

function notificationDefinition(input: ScheduledWorkflowCreateInput): {kind: 'notification'; message: string | null} {
    const notification = isWorkflowEventNotificationInput(input) ? input : null;
    if (notification === null) throw new Error('Notification action requires a workflow event schedule.');
    return {kind: 'notification', message: notification.notificationMessage?.trim() || null};
}

function scheduleEventDefinition(input: ScheduledWorkflowCreateInput): {
    filters: unknown[];
    inputMapping: Record<string, unknown>;
    retryPolicy: unknown;
    credentials: unknown;
    dryRun: boolean;
    audit: unknown;
    metadata: Record<string, string | number | boolean | null>;
} | null {
    if (!isEventScheduleKind(input.scheduleKind ?? 'cron') || isWorkflowEventNotificationInput(input)) return null;
    const eventInput = input as ScheduledWorkflowExternalTriggerCreateInput | ScheduledWorkflowWorkflowEventCreateInput;
    return {
        filters: eventInput.trigger.filters ?? [],
        inputMapping: eventInput.trigger.inputMapping ?? {},
        retryPolicy: eventInput.trigger.retryPolicy ?? null,
        credentials: eventInput.trigger.credentials ?? null,
        dryRun: eventInput.trigger.dryRun ?? false,
        audit: eventInput.trigger.audit ?? null,
        metadata: eventInput.trigger.metadata ?? {},
    };
}

function validateScheduleInputs(
    workflow: ActiveWorkflowDefinition,
    rawInputs: Record<string, unknown>,
): Record<string, unknown> {
    let validator: CompiledWorkflowJsonSchema;
    try {
        validator = compileWorkflowJsonSchema(workflow.inputSchema);
    } catch (error) {
        throw new Error(`Workflow "${workflow.name}" input schema cannot be compiled: ${toErrorMessage(error)}`);
    }
    const parsed = validator.safeParse(rawInputs);
    if (!parsed.success) {
        throw new Error(
            `Workflow "${workflow.name}" inputs are invalid: `
            + formatWorkflowJsonSchemaValidationError(parsed.error),
        );
    }
    const value = WorkflowValueSchema.safeParse(parsed.data);
    const record = value.success ? asRecord(value.data) : null;
    if (!record) {
        throw new Error(`Workflow "${workflow.name}" inputs must resolve to a JSON object.`);
    }
    return record;
}

function parseEventScheduleInputs(input: ScheduledWorkflowCreateInput): Record<string, unknown> {
    rejectEventScheduleInputTemplates(input);
    const value = WorkflowValueSchema.safeParse(input.inputs ?? {});
    const record = value.success ? asRecord(value.data) : null;
    if (!record) throw new Error('Event schedule inputs must be a JSON object.');
    return record;
}

function rejectEventScheduleInputTemplates(input: ScheduledWorkflowCreateInput): void {
    if (!isEventScheduleKind(input.scheduleKind ?? 'cron') || isWorkflowEventNotificationInput(input)) return;
    const issue = findTemplatePlaceholder(input.inputs ?? {});
    if (!issue) return;
    const scheduleKind = input.scheduleKind ?? 'event';
    throw new Error(
        `${scheduleKind} schedule inputs are static. Use trigger.inputMapping for event-derived values; `
        + `for workflow_event output use path payload.output.<field>. Invalid placeholder at inputs.${issue.path}: ${issue.placeholder}`,
    );
}

function findTemplatePlaceholder(value: unknown, path: string[] = []): {path: string; placeholder: string} | null {
    if (typeof value === 'string') {
        const match = /\$\{[^}]+}/.exec(value);
        return match ? {path: path.join('.') || '(root)', placeholder: match[0]} : null;
    }
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            const issue = findTemplatePlaceholder(value[index], [...path, String(index)]);
            if (issue) return issue;
        }
        return null;
    }
    if (!value || typeof value !== 'object') return null;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const issue = findTemplatePlaceholder(child, [...path, key]);
        if (issue) return issue;
    }
    return null;
}

function requiredWorkflow(workflow: ActiveWorkflowDefinition | null): ActiveWorkflowDefinition {
    if (!workflow) throw new Error('workflowName is required.');
    return workflow;
}

function isWorkflowEventNotificationInput(
    input: ScheduledWorkflowCreateInput,
): input is ScheduledWorkflowWorkflowEventNotificationCreateInput {
    return input.scheduleKind === 'workflow_event' && input.action === 'notify';
}

function buildWorkflowEventNotificationConfig(
    scheduleId: string,
    input: ScheduledWorkflowWorkflowEventNotificationCreateInput,
): WorkflowEventNotificationConfig {
    return WorkflowEventNotificationConfigSchema.parse({
        action: 'notify',
        provider: 'workflow',
        type: input.trigger.type,
        filters: input.trigger.filters ?? [],
        metadata: {
            scheduleId,
            scheduleKind: 'workflow_event',
            ...(input.trigger.metadata ?? {}),
        },
        delivery: input.delivery ?? 'assistant',
        ...(input.notificationMessage ? {message: input.notificationMessage} : {}),
        disableAfterFirstMatch: input.disableAfterFirstMatch ?? true,
    });
}

function buildScheduleTriggerConfig(input: {
    id: string;
    kind: Extract<ScheduledWorkflowKind, 'external_trigger' | 'workflow_event'>;
    input: Exclude<ScheduledWorkflowCreateInput, ScheduledWorkflowWorkflowEventNotificationCreateInput>;
    workflow: ActiveWorkflowDefinition;
    scope: {ownerUserId: string | null; direction: string | null; createdByUserId: string};
    inputs: Record<string, unknown>;
}): TriggerConfig {
    const trigger = input.input.scheduleKind === 'workflow_event'
        ? input.input.trigger
        : input.input.scheduleKind === 'external_trigger'
            ? input.input.trigger
            : null;
    if (!trigger) throw new Error('Trigger schedule requires trigger config.');
    const provider = input.kind === 'workflow_event' ? 'workflow' : trigger.provider.trim();
    const type = trigger.type.trim();
    const owner = input.scope.direction
        ? {teamId: input.scope.direction, userId: input.scope.createdByUserId}
        : {userId: input.scope.ownerUserId ?? input.scope.createdByUserId};
    const workflow: TriggerConfig['workflow'] = {name: input.workflow.name};
    const inputMapping = {
        ...literalInputMapping(input.inputs),
        ...(trigger.inputMapping ?? {}),
    };
    return parseTriggerConfig({
        id: scheduleTriggerId(input.id),
        provider,
        type,
        owner,
        enabled: true,
        workflow,
        inputMapping,
        filters: trigger.filters ?? [],
        ...(trigger.retryPolicy ? {retryPolicy: trigger.retryPolicy} : {}),
        ...(trigger.credentials ? {credentials: trigger.credentials} : {}),
        dryRun: trigger.dryRun ?? false,
        ...(trigger.audit ? {audit: trigger.audit} : {}),
        metadata: {
            scheduleId: input.id,
            scheduleKind: input.kind,
            ...(trigger.metadata ?? {}),
        },
    });
}

function readScheduleTriggerConfig(schedule: ScheduledWorkflowEntity): TriggerConfig {
    if (!schedule.triggerConfigJson) throw new Error(`Schedule "${schedule.id}" has no trigger config.`);
    return parseTriggerConfig(JSON.parse(schedule.triggerConfigJson) as unknown);
}

function isWorkflowEventNotificationSchedule(schedule: ScheduledWorkflowEntity): boolean {
    try {
        const definition = readScheduleDefinition(schedule);
        return definition.source.kind === 'event' && definition.action.kind === 'notification';
    } catch {
        return false;
    }
}

function tryReadWorkflowEventNotificationConfig(schedule: ScheduledWorkflowEntity): WorkflowEventNotificationConfig | null {
    if (schedule.scheduleKind !== 'workflow_event' || !schedule.triggerConfigJson) return null;
    try {
        return WorkflowEventNotificationConfigSchema.parse(JSON.parse(schedule.triggerConfigJson) as unknown);
    } catch {
        return null;
    }
}

function workflowEventNotificationMatches(
    config: WorkflowEventNotificationConfig,
    payload: WorkflowRunEventPayload,
): boolean {
    if (config.type !== payload.type && (config.type !== WORKFLOW_RUN_TERMINAL_EVENT_TYPE || !isTerminalWorkflowRunEvent(payload.type))) {
        return false;
    }
    return config.filters.every((filter) => notificationFilterMatches(filter, payload));
}

function workflowEventToTriggerEvent(payload: WorkflowRunEventPayload): TriggerEvent {
    const eventId = payload.eventId
        ?? `workflow:${createHash('sha256')
            .update(`${payload.workflowRunId}:${payload.type}:${payload.updatedAt}`)
            .digest('base64url')
            .slice(0, 32)}`;
    return {
        provider: 'workflow',
        type: payload.type,
        eventId,
        occurredAt: new Date(payload.finishedAt ?? payload.updatedAt),
        correlationKey: `workflow-run:${createHash('sha256').update(payload.workflowRunId).digest('base64url').slice(0, 32)}`,
        payload: payload as unknown as Record<string, unknown>,
    };
}

function workflowRunInspectionEvent(
    schedule: ScheduledWorkflowEntity,
    inspection: WorkflowEngineRunInspection,
): WorkflowRunEventPayload {
    if (!isTerminalWorkflowRunStatus(inspection.status)) {
        throw new Error(`Workflow run "${inspection.runId}" is not terminal.`);
    }
    const envelope = inspection.resultEnvelope;
    const updatedAt = envelope.runtimeMetadata.finishedAt
        ?? envelope.runtimeMetadata.startedAt
        ?? envelope.runtimeMetadata.createdAt;
    return {
        eventId: `workflow-result:${inspection.runId}:${inspection.completionSequence}`,
        completionSequence: inspection.completionSequence,
        type: workflowRunEventType(inspection.status),
        workflowRunId: inspection.runId,
        workflowName: inspection.workflowName,
        status: inspection.status,
        scope: schedule.scope,
        ownerUserId: schedule.ownerUserId,
        direction: schedule.direction,
        createdByUserId: schedule.createdByUserId,
        triggerAncestry: [],
        startedAt: envelope.runtimeMetadata.startedAt,
        finishedAt: envelope.runtimeMetadata.finishedAt,
        updatedAt,
        output: envelope.status === 'completed' ? envelope.output : null,
        error: envelope.error?.message ?? null,
        pendingPrompt: null,
    };
}

function workflowRunEventType(
    status: WorkflowEngineRunInspection['status'],
): WorkflowRunEventType {
    if (
        status === 'completed'
        || status === 'failed'
        || status === 'cancelled'
        || status === 'recovery_required'
    ) {
        return `workflow.run.${status}`;
    }
    throw new Error(`Workflow run status "${status}" is not terminal.`);
}

function isAutomaticWorkflowCompletionNotification(config: WorkflowEventNotificationConfig): boolean {
    return config.metadata.source === 'run_workflow.notifyOnCompletion';
}

function isTerminalWorkflowRunEvent(type: WorkflowRunEventType): boolean {
    return type === 'workflow.run.completed'
        || type === 'workflow.run.failed'
        || type === 'workflow.run.cancelled'
        || type === 'workflow.run.recovery_required';
}

function notificationFilterMatches(filter: TriggerFilter, payload: WorkflowRunEventPayload): boolean {
    const value = readNotificationPath({payload}, filter.path);
    if (filter.op === 'exists') return value !== undefined && value !== null;
    if (filter.op === 'equals') return stableNotificationString(value) === stableNotificationString(filter.value);
    if (filter.op === 'notEquals') return stableNotificationString(value) !== stableNotificationString(filter.value);
    if (filter.op === 'contains') {
        return Array.isArray(value)
            ? value.some((item) => stableNotificationString(item) === stableNotificationString(filter.value))
            : notificationString(value).includes(String(filter.value));
    }
    return testTriggerRegex(filter.pattern, notificationString(value));
}

function readNotificationPath(root: Record<string, unknown>, path: string): unknown {
    return path.replace(/\[(\d+)\]/g, '.$1').split('.').reduce<unknown>((current, segment) => {
        if (!segment) return current;
        if (Array.isArray(current)) {
            const index = Number(segment);
            return Number.isInteger(index) ? current[index] : undefined;
        }
        if (current && typeof current === 'object') return (current as Record<string, unknown>)[segment];
        return undefined;
    }, root);
}

function renderWorkflowEventNotification(
    config: WorkflowEventNotificationConfig,
    payload: WorkflowRunEventPayload,
): string {
    const title = config.message?.trim() || workflowEventTitle(payload.type);
    const lines = [
        title,
        `Workflow: ${payload.workflowName}`,
        `Run: ${payload.workflowRunId}`,
        `Status: ${payload.status}`,
    ];
    if (payload.finishedAt) lines.push(`Finished: ${payload.finishedAt}`);
    if (payload.error) lines.push(`Error: ${truncate(payload.error, 800)}`);
    const output = renderWorkflowEventOutput(redactWorkflowSensitive(payload.output));
    if (output) lines.push(output);
    return truncate(lines.join('\n'), OUTPUT_TEXT_LIMIT);
}

function renderWorkflowCompletionFallback(
    config: WorkflowEventNotificationConfig,
    payload: WorkflowRunEventPayload,
): string {
    const title = config.message?.trim() || workflowEventTitle(payload.type);
    const lines = [
        title,
        `Workflow: ${payload.workflowName}`,
        `Run: ${payload.workflowRunId}`,
        `Status: ${payload.status}`,
    ];
    if (payload.finishedAt) lines.push(`Finished: ${payload.finishedAt}`);
    if (payload.error) lines.push(`Error: ${truncate(payload.error, WORKFLOW_COMPLETION_BRIEF_ERROR_LIMIT)}`);
    const output = summarizeWorkflowEventOutput(redactWorkflowSensitive(payload.output));
    if (output) lines.push('Output summary:', output);
    return truncate(lines.join('\n'), OUTPUT_TEXT_LIMIT);
}

function buildWorkflowCompletionBrief(
    payload: WorkflowRunEventPayload,
    notificationContext?: string,
    includeRawOutput = false,
): string {
    const lines = [
        `Workflow: ${payload.workflowName}`,
        `Run ID: ${payload.workflowRunId}`,
        `Status: ${payload.status}`,
        `Event: ${payload.type}`,
    ];
    if (notificationContext?.trim()) lines.push(`Notification context: ${notificationContext.trim()}`);
    if (payload.startedAt) lines.push(`Started: ${payload.startedAt}`);
    if (payload.finishedAt) lines.push(`Finished: ${payload.finishedAt}`);
    lines.push(`Updated: ${payload.updatedAt}`);
    if (payload.error) lines.push(`Error: ${truncate(payload.error, WORKFLOW_COMPLETION_BRIEF_ERROR_LIMIT)}`);
    const output = renderWorkflowCompletionBusinessOutput(payload.output, includeRawOutput);
    if (output) lines.push(`Business output (${includeRawOutput ? 'raw' : 'redacted'} JSON):`, output);
    return truncate(lines.join('\n'), WORKFLOW_COMPLETION_PROMPT_LIMIT);
}

function renderWorkflowCompletionBusinessOutput(output: unknown, includeRawOutput: boolean): string | null {
    if (output === null || output === undefined) return null;
    const rendered = safeJsonString(includeRawOutput ? output : redactWorkflowSensitive(output));
    if (!rendered) return null;
    if (rendered.length <= WORKFLOW_COMPLETION_BUSINESS_OUTPUT_LIMIT) return rendered;
    return `${rendered.slice(0, WORKFLOW_COMPLETION_BUSINESS_OUTPUT_LIMIT)}\n...[business output truncated; inspect the run by Run ID before acting if required]`;
}

function summarizeWorkflowEventOutput(output: unknown): string | null {
    if (output === null || output === undefined) return null;
    const direct = summarizeWorkflowOutputValue(output, WORKFLOW_COMPLETION_FALLBACK_OUTPUT_LIMIT);
    const record = asRecord(output);
    if (!record) return direct ? `result: ${direct}` : null;
    const entries = Object.entries(record)
        .filter(([, value]) => value !== undefined)
        .slice(0, 10)
        .map(([key, value]) => `${key}: ${summarizeWorkflowOutputValue(value, 240)}`);
    const omitted = Object.keys(record).length - entries.length;
    if (omitted > 0) entries.push(`... ${omitted} more field(s) omitted`);
    return entries.length > 0 ? truncate(entries.join('\n'), WORKFLOW_COMPLETION_FALLBACK_OUTPUT_LIMIT) : null;
}

function summarizeWorkflowOutputValue(value: unknown, limit: number): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'string') return truncate(normalizeBriefText(value), limit);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return `array(${value.length})`;
    const record = asRecord(value);
    if (record) {
        const keys = Object.keys(record).slice(0, 8);
        const suffix = Object.keys(record).length > keys.length ? ', ...' : '';
        return `object(keys: ${keys.join(', ') || 'none'}${suffix})`;
    }
    const stringValue = toTrimmedString(value) ?? safeJsonString(value) ?? Object.prototype.toString.call(value);
    return truncate(normalizeBriefText(stringValue), limit);
}

function safeJsonString(value: unknown): string | null {
    try {
        const rendered: unknown = JSON.stringify(value);
        return typeof rendered === 'string' ? rendered : null;
    } catch {
        return null;
    }
}

function normalizeBriefText(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

function workflowEventTitle(type: WorkflowRunEventType): string {
    if (type === 'workflow.run.completed') return 'Workflow completed';
    if (type === 'workflow.run.failed') return 'Workflow failed';
    if (type === 'workflow.run.cancelled') return 'Workflow cancelled';
    if (type === 'workflow.run.recovery_required') return 'Workflow requires recovery';
    return 'Workflow is waiting';
}

function renderWorkflowEventOutput(output: unknown): string | null {
    const record = asRecord(output);
    if (!record) {
        if (typeof output === 'string' && output.trim()) return truncate(output.trim(), 1200);
        return null;
    }
    const rendered = renderWorkflowOutput(record);
    return rendered.trim() ? rendered : null;
}

function workflowEventDate(payload: WorkflowRunEventPayload): Date {
    return validDate(new Date(payload.finishedAt ?? payload.updatedAt), 'workflowEventDate');
}

function literalInputMapping(inputs: Record<string, unknown>): Record<string, TriggerInputMappingValue> {
    return Object.fromEntries(
        Object.entries(inputs).map(([key, value]) => [key, {literal: value} satisfies TriggerInputMappingValue]),
    );
}

function isEventScheduleKind(kind: ScheduledWorkflowKind): kind is 'external_trigger' | 'workflow_event' {
    return kind === 'external_trigger' || kind === 'workflow_event';
}

function isCronCreateInput(input: ScheduledWorkflowCreateInput): input is ScheduledWorkflowCronCreateInput {
    return input.scheduleKind === undefined || input.scheduleKind === 'cron';
}

function scheduleTriggerId(scheduleId: string): string {
    return `schedule:${scheduleId}`;
}

function workflowEngineLaunchOutput(result: WorkflowEngineLaunchRecord): Record<string, unknown> {
    return {
        ...result.envelope,
    };
}

function scheduleRunIdempotencyKey(scheduleId: string, scheduledFor: Date): string {
    return `${scheduleId}:${scheduledFor.toISOString()}`;
}

function scheduleEventIdempotencyKey(scheduleId: string, eventId: string): string {
    return `${scheduleId}:event:${eventId}`;
}

/**
 * Stable across redeliveries of one delivery attempt, distinct across subscriptions and attempts.
 *
 * The schedule id is part of the key because one terminal event can fan out to several schedules
 * with different destinations, users and messages: without it the second subscription would adopt
 * the first one's turn and report a reply that went to another thread.
 *
 * The attempt is part of it from the first retry onwards, and only then: attempt 0 keeps the
 * original key so a redelivery of the same event still adopts the turn already queued for it,
 * while a counted retry gets a turn of its own instead of adopting the settled failure.
 */
function workflowCompletionIdempotencyKey(
    scheduleId: string,
    payload: WorkflowRunEventPayload,
    attempt = 0,
): string {
    const sequence = payload.eventId
        ?? (payload.completionSequence === undefined
            ? payload.updatedAt
            : String(payload.completionSequence));
    const key = [
        'workflow_completion',
        encodeURIComponent(scheduleId),
        encodeURIComponent(payload.workflowRunId),
        encodeURIComponent(payload.type),
        encodeURIComponent(sequence),
    ].join(':');
    return attempt > 0 ? `${key}:retry:${attempt}` : key;
}

function workflowCompletionRetryDelayMs(attempt: number): number {
    return Math.min(
        WORKFLOW_COMPLETION_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1),
        WORKFLOW_COMPLETION_RETRY_MAX_MS,
    );
}

function isWorkflowCompletionRetryDue(schedule: ScheduledWorkflowEntity, now: Date): boolean {
    if (schedule.failureCount <= 0 || schedule.lastFailureAt === null) return true;
    const elapsed = now.getTime() - schedule.lastFailureAt.getTime();
    return elapsed >= workflowCompletionRetryDelayMs(schedule.failureCount);
}

function workflowEventClaimId(payload: WorkflowRunEventPayload): string {
    return payload.eventId ?? `${payload.workflowRunId}:${payload.type}:${payload.updatedAt}`;
}

function isUniqueConstraintError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    return record.code === 'SQLITE_CONSTRAINT'
        || (typeof record.message === 'string' && record.message.includes('UNIQUE constraint failed'));
}

function addScheduleDateFilter(
    query: SelectQueryBuilder<ScheduledWorkflowEntity>,
    field: 'createdAt' | 'updatedAt' | 'nextRunAt' | 'lastRunAt',
    after: Date | undefined,
    before: Date | undefined,
): void {
    if (after) query.andWhere(`schedule.${field} >= :${field}After`, {[`${field}After`]: after});
    if (before) query.andWhere(`schedule.${field} <= :${field}Before`, {[`${field}Before`]: before});
}

function escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/gu, (character) => `\\${character}`);
}

function nextRunForActivatedSchedule(schedule: ScheduledWorkflowEntity): Date | null {
    const definition = readScheduleDefinition(schedule);
    if (definition.source.kind === 'cron') {
        return nextCronRun(definition.source.expression, definition.source.timezone);
    }
    if (definition.source.kind === 'once') return new Date(definition.source.runAt);
    if (definition.source.kind === 'interval') {
        return nextIntervalRun(
            definition.source.intervalSeconds,
            definition.source.startAt ? new Date(definition.source.startAt) : null,
        );
    }
    return null;
}

function nextRunAfterExecution(schedule: ScheduledWorkflowEntity, scheduledFor: Date): Date | null {
    const definition = readScheduleDefinition(schedule);
    if (definition.source.kind === 'cron') {
        return nextCronRun(definition.source.expression, definition.source.timezone, scheduledFor);
    }
    if (definition.source.kind === 'interval') {
        return new Date(scheduledFor.getTime() + definition.source.intervalSeconds * 1000);
    }
    return null;
}

function nextIntervalRun(intervalSeconds: number, startAt: Date | null): Date {
    const now = new Date();
    if (startAt && startAt.getTime() > now.getTime()) return startAt;
    return new Date(now.getTime() + intervalSeconds * 1000);
}

function validDate(value: Date, field: string): Date {
    const timestamp = value.getTime();
    if (!Number.isFinite(timestamp)) throw new Error(`${field} must be a valid date.`);
    return value;
}

function validIntervalSeconds(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error('intervalSeconds must be a positive integer.');
    }
    return value;
}

function scheduleOutputChatContext(schedule: ScheduledWorkflowEntity): ChatContext | null {
    const definition = readScheduleDefinition(schedule);
    return definition.output.mode === 'channel' ? definition.output.destination : null;
}

function scheduleResultDestination(
    schedule: ScheduledWorkflowEntity,
): {channel: 'slack' | 'telegram'; context: ChatContext} | null {
    const context = scheduleOutputChatContext(schedule);
    return context === null ? null : {channel: context.channel, context};
}

function readScheduleDefinition(schedule: ScheduledWorkflowEntity): ScheduleDefinition {
    try {
        return parseScheduleDefinitionJson(schedule.definitionJson);
    } catch (error) {
        throw new Error(`Schedule "${schedule.id}" definition is corrupted: ${toErrorMessage(error)}`);
    }
}

function normalizeScheduleName(value: string | undefined): string | null {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

function parseInputsJson(value: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(value);
    const record = asRecord(parsed);
    if (!record) throw new Error('Scheduled workflow inputs are corrupted.');
    return record;
}

function encodeJson(value: unknown): string {
    return JSON.stringify(value);
}

function renderValue(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    const stringValue = toTrimmedString(value);
    if (stringValue !== null) return stringValue;
    return JSON.stringify(value);
}

function notificationString(value: unknown): string {
    if (value === undefined || value === null) return '';
    const stringValue = toTrimmedString(value);
    if (stringValue !== null) return stringValue;
    return stableNotificationString(value);
}

function stableNotificationString(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => stableNotificationString(item)).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, child]) => `${JSON.stringify(key)}:${stableNotificationString(child)}`)
            .join(',')}}`;
    }
    return JSON.stringify(value);
}

function truncate(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}...` : value;
}
