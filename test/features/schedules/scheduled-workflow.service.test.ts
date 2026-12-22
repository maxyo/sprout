import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource, type Repository} from 'typeorm';
import type {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {ChatContext, OutgoingMessage} from '../../../src/features/channels/core/contracts/chat.types';
import {
    resolveSlackConversationScopeId,
    resolveTelegramChatScope,
} from '../../../src/features/channels/core/conversation/channel-scope.util';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import {EventEmitter2} from '@nestjs/event-emitter';
import type {AgentService} from '../../../src/features/agents/runtime/agent.service';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import {
    ConversationTurnQueueEntity,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.entity';
import {
    ConversationTurnQueueRepository,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.repository';
import {
    ConversationTurnQueueService,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.service';
import {
    ConversationTurnQueueMetricsService,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.metrics';
import {
    ConversationTurnProcessorService,
} from '../../../src/features/channels/core/queue/conversation-turn-processor.service';
import {
    ConversationTurnRunnerRegistry,
} from '../../../src/features/channels/core/queue/conversation-turn-runner';
import {
    WorkflowCompletionTurnRunner,
} from '../../../src/features/channels/core/queue/workflow-completion-turn.runner';
import type {
    ConversationTurnExecutionProbe,
} from '../../../src/features/channels/core/queue/conversation-turn-execution-probe';
import {ScheduledWorkflowEntity} from '../../../src/features/schedules/entities/scheduled-workflow.entity';
import {ScheduledWorkflowRunEntity} from '../../../src/features/schedules/entities/scheduled-workflow-run.entity';
import {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import type {
    ActiveWorkflowDefinition,
    WorkflowCatalogRegistryService,
} from '../../../src/features/workflows/catalog';
import type {
    WorkflowEngineLaunchRecord,
    WorkflowEngineLaunchRequest,
    WorkflowEngineRunInspection,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowRunEventPayload} from '../../../src/features/workflows/runtime/workflow-run-events';
import type {TriggerConfig} from '../../../src/features/triggers/contracts/trigger-config.schema';
import type {TriggerDispatcherService} from '../../../src/features/triggers/runtime/trigger-dispatcher.service';

void test('workflow lifecycle listeners register scalar event names', () => {
    const prototype = ScheduledWorkflowService.prototype as unknown as Record<string, unknown>;
    const listeners = [
        'handleWorkflowRunEvent',
        'handleWorkflowRunFailedEvent',
        'handleWorkflowRunCancelledEvent',
        'handleWorkflowRunRecoveryRequiredEvent',
        'handleWorkflowRunWaitingEvent',
    ].flatMap((methodName) => Reflect.getMetadata(
        'EVENT_LISTENER_METADATA',
        prototype[methodName] as object,
    ) as Array<{event: unknown}> ?? []);

    assert.deepEqual(listeners.map(({event}) => event), [
        'workflow.run.completed',
        'workflow.run.failed',
        'workflow.run.cancelled',
        'workflow.run.recovery_required',
        'workflow.run.waiting',
    ]);
    assert.equal(listeners.every(({event}) => typeof event === 'string'), true);
});

void test('schedule creation resolves a literal active-catalog name and applies input defaults', async () => {
    await withService(async ({service, scheduleRepo, catalog}) => {
        const schedule = await service.create('U1', {
            scope: 'team',
            workflowName: 'daily-check',
            scheduleKind: 'cron',
            cronExpression: '0 9 * * *',
            timezone: 'UTC',
            inputs: {topic: 'release'},
            output: {mode: 'none'},
        });

        assert.equal(catalog.names[0], 'daily-check');
        assert.equal(schedule.workflowName, 'daily-check');
        assert.equal(schedule.scope, 'team');
        assert.equal(schedule.direction, 'core');
        assert.equal(schedule.status, 'active');
        assert.deepEqual(JSON.parse(schedule.inputsJson), {topic: 'release', attempts: 1});
        assert.equal('workflowId' in schedule, false);
        assert.equal('workflowRefType' in schedule, false);
        assert.equal(await scheduleRepo.count(), 1);
    });
});

void test('schedule creation enforces Draft 2020-12 unevaluated properties and applies defaults', async () => {
    await withService(async ({service, scheduleRepo, catalog}) => {
        const definition = catalog.definition;
        assert.ok(definition);
        catalog.definition = {
            ...definition,
            inputSchema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                allOf: [
                    {
                        properties: {
                            topic: {type: 'string'},
                        },
                        required: ['topic'],
                    },
                    {
                        properties: {
                            attempts: {type: 'integer', default: 2},
                        },
                    },
                ],
                unevaluatedProperties: false,
            },
        };

        const schedule = await service.create('U1', {
            scope: 'team',
            workflowName: 'daily-check',
            scheduleKind: 'cron',
            cronExpression: '0 9 * * *',
            timezone: 'UTC',
            inputs: {topic: 'release'},
            output: {mode: 'none'},
        });
        assert.deepEqual(JSON.parse(schedule.inputsJson), {topic: 'release', attempts: 2});

        await assert.rejects(
            service.create('U1', {
                scope: 'team',
                workflowName: 'daily-check',
                scheduleKind: 'cron',
                cronExpression: '0 10 * * *',
                timezone: 'UTC',
                inputs: {topic: 'release', unexpected: true},
                output: {mode: 'none'},
            }),
            /inputs are invalid: unexpected: must NOT have unevaluated properties/u,
        );
        assert.equal(await scheduleRepo.count(), 1);
    });
});

void test('schedule creation fails before persistence when the active catalog has no name', async () => {
    await withService(async ({service, scheduleRepo, catalog}) => {
        catalog.definition = null;
        await assert.rejects(
            service.create('U1', {
                scope: 'personal',
                workflowName: 'missing-workflow',
                scheduleKind: 'cron',
                cronExpression: '0 9 * * *',
                inputs: {topic: 'release'},
                output: {mode: 'none'},
            }),
            /not registered in the active catalog snapshot/u,
        );
        assert.equal(await scheduleRepo.count(), 0);
    });
});

void test('due schedule gives channel output to the engine-owned durable result outbox', async () => {
    await withService(async ({service, scheduleRepo, runRepo, launcher, channel}) => {
        const chat = makeChatContext();
        const scheduledFor = new Date('2026-01-01T00:00:00.000Z');
        const schedule = await service.create('U1', {
            scope: 'team',
            workflowName: 'daily-check',
            scheduleKind: 'once',
            runAt: scheduledFor,
            inputs: {topic: 'release'},
            output: {mode: 'channel', chat},
        });

        const tick = await service.runDue(new Date('2026-01-01T00:00:01.000Z'));
        const runs = await runRepo.find({where: {scheduleId: schedule.id}});
        const updated = await scheduleRepo.findOneByOrFail({id: schedule.id});

        assert.deepEqual(tick, {checked: 1, started: 1, skipped: 0, failed: 0});
        assert.equal(launcher.requests.length, 1);
        assert.deepEqual(launcher.requests[0], {
            workflowName: 'daily-check',
            userId: 'U1',
            teamId: 'core',
            inputs: {topic: 'release', attempts: 1},
            context: {
                scheduleId: schedule.id,
                scheduleKind: 'once',
                scheduledFor: scheduledFor.toISOString(),
            },
            destination: {channel: 'slack', context: chat},
            resultDelivery: 'channel',
            realtimeReport: false,
        });
        assert.equal(runs.length, 1);
        assert.equal(runs[0].status, 'queued');
        assert.equal(runs[0].workflowRunId, 'workflow-run-1');
        assert.equal(JSON.parse(runs[0].outputJson ?? '{}').status, 'queued');
        assert.equal(runs[0].outputText, null);
        assert.equal(channel.messages.length, 0);
        assert.equal(updated.status, 'disabled');
        assert.equal(updated.disabledReason, 'One-shot schedule completed.');
    });
});

void test('assistant task records a terminal delivery failure after successful execution', async () => {
    const agents = {
        async run() {
            return {
                status: 'completed',
                result: 'The report is ready.',
                sessionId: 'session-1',
                runId: 11,
            };
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, runRepo, channel}) => {
        const scheduledFor = new Date('2026-01-01T00:00:00.000Z');
        const schedule = await service.create('U1', {
            scope: 'team',
            scheduleKind: 'once',
            runAt: scheduledFor,
            action: 'assistant_task',
            task: 'Prepare the report.',
            output: {mode: 'channel', chat: makeChatContext()},
        });
        channel.failPostReply = true;

        await service.runDue(new Date('2026-01-01T00:00:01.000Z'));

        const run = await runRepo.findOneByOrFail({scheduleId: schedule.id});
        const updated = await scheduleRepo.findOneByOrFail({id: schedule.id});
        assert.equal(run.status, 'failed');
        assert.notEqual(run.finishedAt, null);
        assert.match(run.error ?? '', /completed, but result delivery failed/u);
        assert.deepEqual(JSON.parse(run.outputJson ?? '{}'), {
            status: 'completed',
            result: 'The report is ready.',
            sessionId: 'session-1',
            runId: 11,
        });
        assert.equal(updated.failureCount, 1);
    }, agents);
});

void test('event schedule persists a name-only trigger reference', async () => {
    await withService(async ({service, dispatcher}) => {
        const schedule = await service.create('U1', {
            scope: 'team',
            workflowName: 'daily-check',
            scheduleKind: 'external_trigger',
            inputs: {topic: 'release'},
            trigger: {
                provider: 'jira',
                type: 'jira.issue.created',
                inputMapping: {
                    issueKey: {path: 'payload.key'},
                },
            },
            output: {mode: 'none'},
        });

        await service.ingestExternalEvent({
            provider: 'jira',
            type: 'jira.issue.created',
            eventId: 'event-1',
            payload: {key: 'AGENT-1'},
        });

        assert.equal(schedule.workflowName, 'daily-check');
        assert.equal(dispatcher.ingested.length, 1);
        assert.deepEqual(dispatcher.ingested[0]?.workflow, {name: 'daily-check'});
        assert.equal('id' in (dispatcher.ingested[0]?.workflow ?? {}), false);
    });
});

void test('workflow event schedules load persisted trigger configs at dispatch time', async () => {
    await withService(async ({service, dispatcher}) => {
        const schedule = await service.create('U1', {
            scope: 'team',
            workflowName: 'daily-check',
            scheduleKind: 'workflow_event',
            inputs: {topic: 'release'},
            trigger: {
                provider: 'workflow',
                type: 'workflow.run.completed',
                inputMapping: {sourceRun: {path: 'payload.workflowRunId'}},
            },
            output: {mode: 'none'},
        });

        await service.handleWorkflowRunEvent(makeWorkflowEventPayload());

        assert.equal(dispatcher.ingested.length, 1);
        assert.equal(dispatcher.ingested[0]?.id, `schedule:${schedule.id}`);
        assert.deepEqual(dispatcher.ingested[0]?.workflow, {name: 'daily-check'});
    });
});

void test('workflow completion notification schedules still deliver without a catalog workflow', async () => {
    await withService(async ({service, scheduleRepo, runRepo, catalog, channel}) => {
        catalog.definition = null;
        const chat = makeChatContext();
        const schedule = await service.create('U1', {
            scope: 'team',
            scheduleKind: 'workflow_event',
            action: 'notify',
            trigger: {
                type: 'workflow.run.completed',
                filters: [{path: 'payload.workflowRunId', op: 'equals', value: 'workflow-run-9'}],
            },
            delivery: 'direct',
            notificationMessage: 'Scheduled delivery complete',
            output: {mode: 'channel', chat},
        });

        await service.handleWorkflowRunEvent(makeWorkflowEventPayload());

        const updated = await scheduleRepo.findOneByOrFail({id: schedule.id});
        const runs = await runRepo.find({where: {scheduleId: schedule.id}});
        assert.equal(catalog.names.length, 0);
        assert.equal(schedule.workflowName, 'workflow-event-notification');
        assert.equal(channel.messages.length, 1);
        assert.match(channel.messages[0].message.text, /Scheduled delivery complete/u);
        assert.equal(runs[0].status, 'succeeded');
        assert.equal(runs[0].workflowRunId, 'workflow-run-9');
        assert.equal(updated.status, 'disabled');
    });
});

void test('workflow event notification claims a persisted event once and records uncertain direct delivery', async () => {
    await withService(async ({service, runRepo, channel}) => {
        const chat = makeChatContext();
        await service.create('U1', {
            scope: 'team',
            scheduleKind: 'workflow_event',
            action: 'notify',
            trigger: {
                type: 'workflow.run.completed',
                filters: [{path: 'payload.workflowRunId', op: 'equals', value: 'workflow-run-9'}],
            },
            delivery: 'direct',
            output: {mode: 'channel', chat},
        });

        channel.failPostReply = true;
        await service.handleWorkflowRunEvent(makeWorkflowEventPayload());
        await service.handleWorkflowRunEvent(makeWorkflowEventPayload());

        const runs = await runRepo.find();
        assert.equal(runs.length, 1);
        assert.equal(runs[0]?.status, 'recovery_required');
        assert.match(runs[0]?.error ?? '', /delivery outcome is unknown/u);
        assert.equal(channel.messages.length, 0);
    });
});

void test('automatic workflow completion resumes the assistant in the same session and never posts raw output', async () => {
    const agentCalls: Array<Record<string, unknown>> = [];
    const agents = {
        async run(input: Record<string, unknown>) {
            agentCalls.push(input);
            return {status: 'completed', result: 'Контекстный ответ агента', runId: 17, sessionId: 'session-1'};
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, runRepo, catalog, channel}) => {
        catalog.definition = null;
        const chat = makeChatContext();
        const workflowRunId = '11111111-1111-4111-8111-111111111111';
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId,
            destination: {channel: 'slack', context: chat},
        });

        await service.handleWorkflowRunEvent(makeWorkflowEventPayload({
            workflowRunId,
            output: {secretResult: 'raw-private-output'},
        }));

        assert.equal(agentCalls.length, 1);
        assert.equal(
            agentCalls[0]?.scopeId,
            resolveSlackConversationScopeId({
                channelId: chat.channelId,
                threadId: chat.threadId,
                externalUserId: chat.externalUserId,
                isDirectMessage: chat.isDirectMessage,
                tenantId: chat.tenantId,
            }),
        );
        const buildPrompt = agentCalls[0]?.buildPrompt as (options: unknown) => Promise<string>;
        assert.match(await buildPrompt({}), /raw-private-output/u);
        assert.equal(channel.messages.length, 1);
        assert.equal(channel.messages[0]?.message.text, 'Контекстный ответ агента');
        assert.equal(channel.messages[0]?.message.text.includes('raw-private-output'), false);
        assert.equal(await scheduleRepo.count(), 0);
        assert.equal((await runRepo.find())[0]?.status, 'succeeded');
        assert.equal(catalog.names.length, 0);
    }, agents);
});

void test('automatic workflow completion delivers a legacy false-success model reply', async () => {
    const agents = {
        async run() {
            return {success: false, result: 'raw-private-output', runId: 18, sessionId: null};
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, runRepo, channel}) => {
        const workflowRunId = '22222222-2222-4222-8222-222222222222';
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId,
            destination: {channel: 'slack', context: makeChatContext()},
        });

        await service.handleWorkflowRunEvent(makeWorkflowEventPayload({workflowRunId}));

        assert.equal(channel.messages.length, 1);
        assert.equal(channel.messages[0]?.message.text, 'raw-private-output');
        assert.equal(await scheduleRepo.count(), 0);
        assert.equal((await runRepo.find())[0]?.status, 'succeeded');
    }, agents);
});

void test('automatic workflow completion resumes the exact Telegram conversation scope', async () => {
    const agentCalls: Array<Record<string, unknown>> = [];
    const agents = {
        async run(input: Record<string, unknown>) {
            agentCalls.push(input);
            return {status: 'completed', result: 'Telegram response', runId: 20, sessionId: 'session-telegram'};
        },
    } as unknown as AgentService;
    await withService(async ({service}) => {
        const chat: ChatContext = {
            ...makeChatContext(),
            channel: 'telegram',
            channelId: 'telegram-chat-1',
            threadId: 'topic-7',
        };
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId: '44444444-4444-4444-8444-444444444444',
            destination: {channel: 'telegram', context: chat},
        });

        await service.handleWorkflowRunEvent(makeWorkflowEventPayload({
            workflowRunId: '44444444-4444-4444-8444-444444444444',
        }));

        assert.equal(agentCalls[0]?.scopeId, resolveTelegramChatScope(chat).scopeId);
        assert.equal(agentCalls[0]?.scopeSource, 'telegram');
    }, agents);
});

void test('schedule polling reconciles a terminal run that finished before event subscription', async () => {
    const agents = {
        async run() {
            return {status: 'completed', result: 'Восстановленный ответ', runId: 19, sessionId: 'session-2'};
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, launcher, channel}) => {
        const workflowRunId = '33333333-3333-4333-8333-333333333333';
        launcher.inspection = makeTerminalInspection(workflowRunId);
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId,
            destination: {channel: 'slack', context: makeChatContext()},
        });

        await service.runDue();

        assert.equal(channel.messages[0]?.message.text, 'Восстановленный ответ');
        assert.equal(await scheduleRepo.count(), 0);
    }, agents);
});

void test('automatic workflow completion queues a fresh turn per retry and gives up with the machine summary', async () => {
    let runs = 0;
    const agents = {
        async run() {
            runs += 1;
            return {status: 'failed', result: '', runId: 18, sessionId: null};
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, turnRepo, launcher, channel}) => {
        const workflowRunId = '55555555-5555-4555-8555-555555555555';
        launcher.inspection = makeTerminalInspection(workflowRunId);
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId,
            destination: {channel: 'slack', context: makeChatContext()},
        });

        // Well past the longest backoff, so each tick spends exactly one attempt.
        for (let tick = 0; tick < 6; tick += 1) {
            await service.runDue(new Date(Date.now() + tick * 3_600_000));
        }

        const turns = await turnRepo.find({order: {sequence: 'ASC'}});
        assert.equal(runs, 5);
        assert.equal(turns.length, 5);
        assert.equal(new Set(turns.map(({idempotencyKey}) => idempotencyKey)).size, 5);
        assert.equal(turns.every(({status}) => status === 'failed'), true);
        assert.equal(await scheduleRepo.count(), 0);
        assert.equal(channel.messages.length, 1);
        const summary = channel.messages[0]?.message.text ?? '';
        assert.match(summary, new RegExp(`Run: ${workflowRunId}`, 'u'));
        assert.match(summary, /Status: completed/u);
    }, agents);
});

void test('automatic workflow completion holds off a retry until its backoff has elapsed', async () => {
    const agents = {
        async run() {
            return {status: 'failed', result: '', runId: 18, sessionId: null};
        },
    } as unknown as AgentService;
    await withService(async ({service, scheduleRepo, turnRepo, launcher}) => {
        const workflowRunId = '66666666-6666-4666-8666-666666666666';
        launcher.inspection = makeTerminalInspection(workflowRunId);
        await service.subscribeToWorkflowCompletion({
            actorUserId: 'U1',
            workflowRunId,
            destination: {channel: 'slack', context: makeChatContext()},
        });

        const now = new Date();
        await service.runDue(now);
        await service.runDue(new Date(now.getTime() + 1_000));

        const schedule = await scheduleRepo.findOneOrFail({where: {}});
        assert.equal(await turnRepo.count(), 1);
        assert.equal(schedule.failureCount, 1);
        assert.notEqual(schedule.lastFailureAt, null);
    }, agents);
});

type ServiceContext = {
    service: ScheduledWorkflowService;
    scheduleRepo: Repository<ScheduledWorkflowEntity>;
    runRepo: Repository<ScheduledWorkflowRunEntity>;
    turnRepo: Repository<ConversationTurnQueueEntity>;
    catalog: CatalogStub;
    launcher: LauncherStub;
    dispatcher: DispatcherStub;
    channel: ChannelStub;
};

async function withService(
    run: (context: ServiceContext) => Promise<void>,
    agents?: AgentService,
): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            ScheduledWorkflowEntity,
            ScheduledWorkflowRunEntity,
            ConversationTurnQueueEntity,
        ],
    });
    await dataSource.initialize();
    const scheduleRepo = dataSource.getRepository(ScheduledWorkflowEntity);
    const runRepo = dataSource.getRepository(ScheduledWorkflowRunEntity);
    const turnRepo = dataSource.getRepository(ConversationTurnQueueEntity);
    const catalog = new CatalogStub();
    const launcher = new LauncherStub();
    const dispatcher = new DispatcherStub();
    const channel = new ChannelStub();
    const metrics = {recordScheduleRun: () => undefined} as unknown as AgentMetricsService;
    const turns = makeConversationTurnQueue(dataSource, channel, agents);
    const service = new ScheduledWorkflowService(
        scheduleRepo,
        runRepo,
        makeUserService(),
        catalog as unknown as WorkflowCatalogRegistryService,
        launcher as unknown as WorkflowEngineLaunchService,
        channel as unknown as ChannelRegistryService,
        metrics,
        dispatcher as unknown as TriggerDispatcherService,
        agents,
        undefined,
        turns.queue,
    );
    try {
        await run({service, scheduleRepo, runRepo, turnRepo, catalog, launcher, dispatcher, channel});
    } finally {
        turns.stop();
        await dataSource.destroy();
    }
}

/**
 * The completion handoff runs through the real durable queue, so these tests exercise the same
 * path production does: enqueue, a processor turn, then the recorded outcome.
 */
function makeConversationTurnQueue(
    dataSource: DataSource,
    channel: ChannelStub,
    agents: AgentService | undefined,
): {queue: ConversationTurnQueueService; stop: () => void} {
    const events = new EventEmitter2();
    const entries = new ConversationTurnQueueRepository(
        dataSource.getRepository(ConversationTurnQueueEntity),
        dataSource,
    );
    const metrics = new ConversationTurnQueueMetricsService({
        recordOperation() {},
        recordMeasurement() {},
    });
    const queue = new ConversationTurnQueueService(entries, metrics, events);
    const prompts = {
        getDirectionPrompt: () => null,
        getDirectionLanguage: () => null,
        buildConversationPrompt: async (input: {messages: Array<{content: string}>}) => (
            input.messages.map((message) => message.content).join('\n')
        ),
    } as unknown as PromptsBuilderService;
    const completions = new WorkflowCompletionTurnRunner(
        channel as unknown as ChannelRegistryService,
        makeUserService(),
        agents ?? ({} as AgentService),
        prompts,
    );
    const processor = new ConversationTurnProcessorService(
        entries,
        queue,
        new ConversationTurnRunnerRegistry(),
        completions,
        channel as unknown as ChannelRegistryService,
        metrics,
        events,
        {
            async hasIrreversibleEffect() {
                return true;
            },
        } as unknown as ConversationTurnExecutionProbe,
    );
    events.on('conversation.turn.enqueued', (...args: unknown[]) => {
        processor.onConversationTurnEnqueued(args[0] as never);
    });
    return {queue, stop: () => events.removeAllListeners()};
}

class CatalogStub {
    definition: ActiveWorkflowDefinition | null = makeWorkflowDefinition();
    readonly names: string[] = [];

    async getActiveWorkflow(name: string): Promise<ActiveWorkflowDefinition | null> {
        this.names.push(name);
        return this.definition?.name === name ? this.definition : null;
    }
}

class LauncherStub {
    readonly requests: WorkflowEngineLaunchRequest[] = [];
    inspection: WorkflowEngineRunInspection | null = null;

    async launch(request: WorkflowEngineLaunchRequest): Promise<WorkflowEngineLaunchRecord> {
        this.requests.push(request);
        return makeLaunchRecord();
    }

    async getRunInspection(): Promise<WorkflowEngineRunInspection | null> {
        return this.inspection;
    }
}

class DispatcherStub {
    readonly ingested: TriggerConfig[] = [];

    async ingest(_input: unknown, configs: readonly TriggerConfig[]): Promise<unknown> {
        this.ingested.push(...configs);
        return {eventId: 'event-1', provider: 'jira', type: 'jira.issue.created', dispatches: []};
    }
}

class ChannelStub {
    readonly messages: Array<{ctx: ChatContext; message: OutgoingMessage}> = [];
    failPostReply = false;

    /** The turn processor only claims work for channels that have an adapter registered. */
    list(): Array<{kind: 'slack' | 'telegram'}> {
        return [{kind: 'slack'}, {kind: 'telegram'}];
    }

    get(): ReturnType<ChannelStub['tryGet']> {
        return this.tryGet();
    }

    tryGet(): {
        client: {
            postReply: (ctx: ChatContext, message: OutgoingMessage) => Promise<{messageId: string}>;
            postPrivate: (ctx: ChatContext, message: OutgoingMessage) => Promise<{messageId: string}>;
        };
    } {
        return {
            client: {
                postReply: async (ctx, message) => {
                    if (this.failPostReply) throw new Error('delivery timeout');
                    this.messages.push({ctx, message});
                    return {messageId: `message-${this.messages.length}`};
                },
                postPrivate: async (ctx, message) => {
                    this.messages.push({ctx, message});
                    return {messageId: `message-${this.messages.length}`};
                },
            },
        };
    }
}

function makeUserService(): UserService {
    const user = {
        userId: 'U1',
        role: 'user',
        teamId: 'core',
        customPrompt: null,
    };
    return {
        getOrCreateCanonical: async () => user,
        findByUserId: async () => user,
    } as unknown as UserService;
}

function makeWorkflowDefinition(): ActiveWorkflowDefinition {
    return {
        id: 'workflow-config-1',
        catalogSnapshotId: 'catalog-snapshot-1',
        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
        packageName: '@sprout/workflows-core',
        packageVersion: '1.0.0',
        name: 'daily-check',
        sourcePath: 'workflows/daily-check/workflow.yaml',
        yamlDigest: `sha256:${'b'.repeat(64)}`,
        graphDigest: `sha256:${'c'.repeat(64)}`,
        inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
                topic: {type: 'string'},
                attempts: {type: 'integer', default: 1},
                issueKey: {type: 'string'},
            },
            required: ['topic'],
            additionalProperties: false,
        },
        outputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            additionalProperties: true,
        },
        builtAt: new Date('2026-01-01T00:00:00.000Z'),
        compiledGraph: {},
    } as unknown as ActiveWorkflowDefinition;
}

function makeLaunchRecord(): WorkflowEngineLaunchRecord {
    return {
        workflowName: 'daily-check',
        workflowConfigId: 'workflow-config-1',
        catalogSnapshotId: 'catalog-snapshot-1',
        acceptedInputs: {topic: 'release', attempts: 1},
        runtimePolicy: {},
        modelDecisions: [],
        envelope: {
            runId: 'workflow-run-1',
            status: 'queued',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'c'.repeat(64)}`,
                executionEpoch: 0,
                createdAt: '2026-01-01T00:00:00.000Z',
                startedAt: null,
                finishedAt: null,
                durationMs: null,
            },
        },
    } as unknown as WorkflowEngineLaunchRecord;
}

function makeChatContext(): ChatContext {
    return {
        channel: 'slack',
        channelId: 'C1',
        threadId: 'T1',
        externalUserId: 'U1',
        userId: 'U1',
        tenantId: 'tenant-1',
        isDirectMessage: false,
    };
}

function makeWorkflowEventPayload(
    overrides: Partial<WorkflowRunEventPayload> = {},
): WorkflowRunEventPayload {
    return {
        type: 'workflow.run.completed',
        workflowRunId: 'workflow-run-9',
        workflowName: 'daily-check',
        status: 'completed',
        scope: 'team',
        ownerUserId: null,
        direction: 'core',
        createdByUserId: 'U1',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:01:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
        output: {summary: 'done'},
        error: null,
        pendingPrompt: null,
        triggerAncestry: [],
        ...overrides,
    };
}

function makeTerminalInspection(workflowRunId: string): WorkflowEngineRunInspection {
    return {
        runId: workflowRunId,
        workflowName: 'daily-check',
        status: 'completed',
        resultEnvelope: {
            runId: workflowRunId,
            status: 'completed',
            output: {summary: 'raw-private-output'},
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                executionEpoch: 1,
                createdAt: '2026-01-01T00:00:00.000Z',
                startedAt: '2026-01-01T00:00:01.000Z',
                finishedAt: '2026-01-01T00:00:02.000Z',
                durationMs: 1_000,
            },
        },
        completionSequence: 1,
    } as WorkflowEngineRunInspection;
}
