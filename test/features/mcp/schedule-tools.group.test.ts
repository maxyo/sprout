import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ScheduledWorkflowEntity} from '../../../src/features/schedules/entities/scheduled-workflow.entity';
import {ScheduledWorkflowRunEntity} from '../../../src/features/schedules/entities/scheduled-workflow-run.entity';
import type {ScheduledWorkflowService, ScheduledWorkflowCreateInput} from '../../../src/features/schedules/scheduled-workflow.service';
import type {McpToolContext, McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {McpToolCatalogService} from '../../../src/features/mcp/server/mcp-tool-catalog.service';
import type {McpServerService} from '../../../src/features/mcp/server/mcp-server.service';
import {ScheduleToolGroup} from '../../../src/features/schedules/schedule-tools.group';
import {TOOL_METADATA_KEY, type ToolMetadata} from '../../../src/features/mcp/tools/tool-group';

const TOOL_CONTEXT: McpToolContext = {agentName: 'assistant', userId: 'U1'};

void test('create_schedule exposes object-shaped JSON Schema for simple executors', async () => {
    const tool = createScheduleToolDefinition();
    const service = new McpToolCatalogService(createMcpServerStub([tool]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    assert.equal(openAiTool?.name, 'create_schedule');
    assert.equal(openAiTool?.parameters.type, 'object');
    assert.equal(anthropicTool?.input_schema.type, 'object');
    assert.equal('anyOf' in record(openAiTool?.parameters), false);
    assert.equal('oneOf' in record(openAiTool?.parameters), false);
});

void test('schedule tools declare complete canonical metadata and strict outputs', () => {
    const cases = [
        {
            method: 'listSchedules',
            name: 'list_schedules',
            input: {},
            output: {schedules: [], total: 0, limit: 20, offset: 0, hasMore: false},
            effect: 'read',
            idempotent: true,
            approvalFloor: undefined,
        },
        {
            method: 'getSchedule',
            name: 'get_schedule',
            input: {id: 'schedule-1'},
            output: {success: false, error: 'Schedule not found.'},
            effect: 'read',
            idempotent: true,
            approvalFloor: undefined,
        },
        {
            method: 'createSchedule',
            name: 'create_schedule',
            input: {
                kind: 'once',
                workflowName: 'daily-check',
                at: '2026-01-01T00:00:00.000Z',
            },
            output: {
                success: false,
                error: 'Channel output requires current chat context.',
            },
            effect: 'mutation',
            idempotent: false,
            approvalFloor: 'none',
        },
        {
            method: 'deleteSchedule',
            name: 'delete_schedule',
            input: {id: 'schedule-1'},
            output: {success: false, error: 'forbidden'},
            effect: 'mutation',
            idempotent: false,
            approvalFloor: 'critical',
        },
        {
            method: 'setScheduleStatus',
            name: 'set_schedule_status',
            input: {id: 'schedule-1', status: 'paused'},
            output: {success: false, error: 'disabled'},
            effect: 'mutation',
            idempotent: false,
            approvalFloor: 'normal',
        },
    ] as const;

    for (const entry of cases) {
        const metadata = scheduleToolMetadata(entry.method);
        assert.equal(metadata.name, entry.name);
        assert.equal(metadata.effect, entry.effect, entry.name);
        assert.equal(metadata.idempotent, entry.idempotent, entry.name);
        assert.deepEqual(metadata.surfaces, ['agent'], entry.name);
        assert.equal(metadata.approvalFloor, entry.approvalFloor, entry.name);
        if (!metadata.input || !metadata.output) {
            throw new Error(`${entry.name} requires exact input and output schemas`);
        }
        assert.equal(metadata.input.safeParse(entry.input).success, true, entry.name);
        assert.equal(metadata.input.safeParse({...entry.input, unexpected: true}).success, false, entry.name);
        assert.equal(metadata.output.safeParse(entry.output).success, true, entry.name);
        assert.equal(metadata.output.safeParse({...entry.output, unexpected: true}).success, false, entry.name);
    }
});

void test('list_schedules forwards bounded name, scope, status, and time filters with pagination', async () => {
    let captured: unknown;
    const service = {
        async searchForUser(userId: string, input: unknown) {
            captured = {userId, input};
            return {rows: [], total: 21, limit: 10, offset: 10};
        },
    } as unknown as ScheduledWorkflowService;
    const group = new ScheduleToolGroup(service);

    const result = await group.listSchedules({
        name: 'nightly',
        scope: 'team',
        status: 'paused',
        createdAfter: '2026-07-01T00:00:00.000Z',
        updatedBefore: '2026-07-24T00:00:00.000Z',
        nextRunBefore: '2026-07-25T00:00:00.000Z',
        lastRunAfter: '2026-06-01T00:00:00.000Z',
        limit: 10,
        offset: 10,
    }, TOOL_CONTEXT) as {total: number; limit: number; offset: number; hasMore: boolean};

    assert.deepEqual(captured, {
        userId: 'U1',
        input: {
            name: 'nightly',
            scope: 'team',
            status: 'paused',
            createdAfter: new Date('2026-07-01T00:00:00.000Z'),
            updatedBefore: new Date('2026-07-24T00:00:00.000Z'),
            nextRunBefore: new Date('2026-07-25T00:00:00.000Z'),
            lastRunAfter: new Date('2026-06-01T00:00:00.000Z'),
            limit: 10,
            offset: 10,
        },
    });
    assert.deepEqual(result, {schedules: [], total: 21, limit: 10, offset: 10, hasMore: true});

    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        ScheduleToolGroup.prototype,
        'listSchedules',
    ) as ToolMetadata | undefined;
    if (!metadata) throw new Error('list_schedules metadata is missing');
    const input = metadata.input;
    if (input === undefined) throw new Error('list_schedules input schema is missing');
    const defaults = record(input.parse({}));
    assert.equal(defaults.limit, 20);
    assert.equal(defaults.offset, 0);
    assert.equal(input.safeParse({limit: 101}).success, false);
});

void test('get_schedule returns the exact public schedule and last-run output', async () => {
    const service = {
        async getForUser() {
            return {
                schedule: makeSchedule({
                    scope: 'team',
                    workflowName: 'daily-check',
                    scheduleKind: 'cron',
                    cronExpression: '* * * * *',
                    output: {mode: 'none'},
                }),
                lastRun: makeRun(),
            };
        },
    } as unknown as ScheduledWorkflowService;
    const group = new ScheduleToolGroup(service);

    const result = await group.getSchedule({id: 'schedule-1'}, TOOL_CONTEXT);

    assert.equal(result.success, true);
    if (!result.success) throw new Error('expected schedule result');
    assert.equal(result.id, 'schedule-1');
    assert.equal(result.lastRun?.id, 1);
    assert.equal(result.lastRun?.status, 'succeeded');
    assert.equal(result.lastRun?.workflowRunId, 'workflow-run-1');
});

void test('create_schedule rejects fields from other schedule kinds', () => {
    const tool = createScheduleToolDefinition();

    assert.throws(
        () => tool.parameters.parse({
            kind: 'cron',
            workflowName: 'daily-check',
            cronExpression: '* * * * *',
            after: {value: 5, unit: 'minutes'},
        }),
        /after is not valid for cron schedules/,
    );
    assert.throws(
        () => tool.parameters.parse({
            kind: 'workflow_event',
            action: 'run_workflow',
            workflowName: 'daily-check',
            type: 'workflow.run.completed',
            notificationDelivery: 'direct',
        }),
        /notificationDelivery is not valid for workflow_event schedules/,
    );
    assert.equal(tool.parameters.safeParse({
        kind: 'cron',
        workflowId: 'legacy-id',
        workflowName: 'daily-check',
        cronExpression: '* * * * *',
    }).success, false);
    assert.equal(tool.parameters.safeParse({
        kind: 'cron',
        workflowName: 'daily-check',
        cronExpression: '* * * * *',
        extra: 'prompt=legacy',
    }).success, false);
});

void test('create_schedule keeps one-shot outer approval only for recurring standalone schedule definitions', () => {
    const tool = createScheduleToolDefinition();
    const approval = tool.approval;
    if (typeof approval !== 'function') throw new Error('expected dynamic approval');

    assert.equal(approval({kind: 'once'}, TOOL_CONTEXT), undefined);
    assert.equal(approval({
        kind: 'workflow_event',
        action: 'notify',
        disableAfterFirstMatch: true,
    }, TOOL_CONTEXT), undefined);
    assert.equal(approval({
        kind: 'workflow_event',
        action: 'notify',
        disableAfterFirstMatch: false,
    }, TOOL_CONTEXT), 'critical');
    assert.equal(approval({
        kind: 'once',
        action: 'assistant_task',
    }, TOOL_CONTEXT), undefined);
    assert.equal(approval({
        kind: 'interval',
        action: 'assistant_task',
    }, TOOL_CONTEXT), 'critical');
    assert.equal(approval({kind: 'interval'}, TOOL_CONTEXT), undefined);
});

void test('create_schedule maps relative one-shot delay to runAt and audit delay seconds', async () => {
    let captured: {userId: string; input: ScheduledWorkflowCreateInput} | null = null;
    const service = {
        async create(userId: string, input: ScheduledWorkflowCreateInput): Promise<ScheduledWorkflowEntity> {
            captured = {userId, input};
            return makeSchedule(input);
        },
    } as ScheduledWorkflowService;
    const group = new ScheduleToolGroup(service);
    const before = Date.now();

    const result = await group.createSchedule({
        kind: 'once',
        scope: 'team',
        workflowName: 'daily-check',
        after: {value: 5, unit: 'minutes'},
        output: 'none',
        realtimeReport: false,
    }, {userId: 'U1', agentName: 'assistant'} as McpToolContext) as {success: boolean};

    const call = requireCaptured(captured);
    assert.equal(result.success, true);
    assert.equal(call.userId, 'U1');
    assert.equal(call.input.scheduleKind, 'once');
    if (call.input.scheduleKind !== 'once') throw new Error('expected once schedule input');
    assert.equal(call.input.requestedDelaySeconds, 300);
    assert.ok(call.input.runAt.getTime() >= before + 300_000);
    assert.ok(call.input.runAt.getTime() <= Date.now() + 300_000);
});

void test('create_schedule maps workflow event notifications without workflow ref', async () => {
    let captured: {userId: string; input: ScheduledWorkflowCreateInput} | null = null;
    const service = {
        async create(userId: string, input: ScheduledWorkflowCreateInput): Promise<ScheduledWorkflowEntity> {
            captured = {userId, input};
            return makeSchedule(input);
        },
    } as ScheduledWorkflowService;
    const group = new ScheduleToolGroup(service);

    const result = await group.createSchedule({
        kind: 'workflow_event',
        scope: 'team',
        action: 'notify',
        type: 'workflow.run.completed',
        filters: [{path: 'payload.workflowRunId', op: 'equals', value: 'mcp:run-1'}],
        output: 'none',
        realtimeReport: false,
    }, {
        userId: 'U1',
        agentName: 'assistant',
        chat: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '1700000000.000000',
            externalUserId: 'U1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
    } as McpToolContext) as {success: boolean};

    const call = requireCaptured(captured);
    assert.equal(result.success, true);
    assert.equal(call.userId, 'U1');
    assert.equal(call.input.scheduleKind, 'workflow_event');
    if (call.input.scheduleKind !== 'workflow_event' || call.input.action !== 'notify') {
        throw new Error('expected workflow event notification input');
    }
    assert.equal(call.input.workflowName, undefined);
    assert.equal(call.input.output?.mode, 'channel');
    assert.equal(call.input.trigger.provider, 'workflow');
    assert.equal(call.input.trigger.type, 'workflow.run.completed');
    assert.equal(call.input.delivery, 'assistant');
    assert.deepEqual(call.input.trigger.filters, [
        {path: 'payload.workflowRunId', op: 'equals', value: 'mcp:run-1'},
    ]);

    await group.createSchedule({
        kind: 'workflow_event',
        scope: 'team',
        action: 'notify',
        type: 'workflow.run.completed',
        notificationDelivery: 'direct',
        output: 'none',
        realtimeReport: false,
    }, {
        userId: 'U1',
        agentName: 'assistant',
        chat: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '1700000000.000000',
            externalUserId: 'U1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
    } as McpToolContext);
    const directCall = requireCaptured(captured);
    if (directCall.input.scheduleKind !== 'workflow_event' || directCall.input.action !== 'notify') {
        throw new Error('expected direct workflow event notification input');
    }
    assert.equal(directCall.input.delivery, 'direct');
});

void test('create_schedule maps one-shot assistant tasks without workflow ref', async () => {
    let captured: {userId: string; input: ScheduledWorkflowCreateInput} | null = null;
    const service = {
        async create(userId: string, input: ScheduledWorkflowCreateInput): Promise<ScheduledWorkflowEntity> {
            captured = {userId, input};
            return makeSchedule(input);
        },
    } as ScheduledWorkflowService;
    const group = new ScheduleToolGroup(service);

    const result = await group.createSchedule({
        kind: 'once',
        scope: 'personal',
        action: 'assistant_task',
        task: 'Check Jira task AGENT-1 status.',
        after: {value: 5, unit: 'minutes'},
        output: 'none',
        realtimeReport: false,
    }, {
        userId: 'U1',
        agentName: 'assistant',
        chat: {
            channel: 'telegram',
            channelId: '958805867',
            threadId: null,
            externalUserId: '958805867',
            tenantId: null,
            isDirectMessage: true,
        },
    } as McpToolContext) as {success: boolean};

    const call = requireCaptured(captured);
    assert.equal(result.success, true);
    assert.equal(call.userId, 'U1');
    assert.equal(call.input.scheduleKind, 'once');
    if (call.input.scheduleKind !== 'once' || call.input.action !== 'assistant_task') {
        throw new Error('expected one-shot assistant task input');
    }
    assert.equal(call.input.workflowName, undefined);
    assert.equal(call.input.task, 'Check Jira task AGENT-1 status.');
    assert.equal(call.input.agentName, undefined);
    assert.equal(call.input.output?.mode, 'channel');
    assert.equal(call.input.output.chat?.channel, 'telegram');
    assert.equal(call.input.requestedDelaySeconds, 300);
});

function requireCaptured(
    value: {userId: string; input: ScheduledWorkflowCreateInput} | null,
): {userId: string; input: ScheduledWorkflowCreateInput} {
    if (!value) throw new Error('expected captured schedule create input');
    return value;
}

function createScheduleToolDefinition(): McpToolDefinition {
    const meta = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        ScheduleToolGroup.prototype,
        'createSchedule',
    ) as ToolMetadata | undefined;
    if (!meta) throw new Error('create_schedule metadata is missing');
    if (meta.input === undefined) throw new Error('create_schedule input schema is missing');
    return {
        name: meta.name,
        description: meta.description,
        parameters: meta.input,
        ...(meta.output === undefined ? {} : {output: meta.output}),
        ...(meta.effect === undefined ? {} : {effect: meta.effect}),
        ...(meta.idempotent === undefined ? {} : {idempotent: meta.idempotent}),
        ...(meta.surfaces === undefined ? {} : {surfaces: meta.surfaces}),
        ...(meta.approvalFloor === undefined ? {} : {approvalFloor: meta.approvalFloor}),
        approval: meta.approval === 'none' ? undefined : meta.approval,
        visibility: meta.visibility,
        handler: async () => ({}),
    };
}

function createMcpServerStub(tools: McpToolDefinition[]): McpServerService {
    return {
        resolveConfig: async () => ({tools}),
        invokeToolDirect: async () => ({content: '', isError: false, status: 'success'}),
    } as unknown as McpServerService;
}

function record(value: unknown): Record<string, unknown> {
    assert.equal(typeof value, 'object');
    assert.notEqual(value, null);
    return value as Record<string, unknown>;
}

function scheduleToolMetadata(method: string): ToolMetadata {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        ScheduleToolGroup.prototype,
        method,
    ) as ToolMetadata | undefined;
    if (!metadata) throw new Error(`${method} metadata is missing`);
    return metadata;
}

function makeSchedule(input: ScheduledWorkflowCreateInput): ScheduledWorkflowEntity {
    const now = new Date('2026-01-01T00:00:00.000Z');
    return Object.assign(new ScheduledWorkflowEntity(), {
        id: 'schedule-1',
        name: input.name ?? input.workflowName ?? 'daily-check',
        workflowRefType: 'built-in',
        workflowId: null,
        workflowName: input.workflowName ?? 'daily-check',
        scope: input.scope,
        ownerUserId: input.scope === 'personal' ? 'U1' : null,
        direction: input.scope === 'team' ? 'core' : null,
        createdByUserId: 'U1',
        scheduleKind: input.scheduleKind ?? 'cron',
        cronExpression: input.scheduleKind === 'cron' || input.scheduleKind === undefined ? input.cronExpression : '@once',
        timezone: input.timezone ?? 'UTC',
        runAt: input.scheduleKind === 'once' ? input.runAt : null,
        intervalSeconds: input.scheduleKind === 'interval' ? input.intervalSeconds : null,
        requestedDelaySeconds: input.scheduleKind === 'once' ? input.requestedDelaySeconds ?? null : null,
        triggerProvider: input.scheduleKind === 'external_trigger' ? input.trigger.provider : input.scheduleKind === 'workflow_event' ? 'workflow' : null,
        triggerType: input.scheduleKind === 'external_trigger' || input.scheduleKind === 'workflow_event' ? input.trigger.type : null,
        triggerConfigJson: null,
        inputsJson: '{}',
        outputMode: input.output?.mode ?? 'none',
        outputChannel: null,
        outputChannelId: null,
        outputThreadId: null,
        outputExternalUserId: null,
        outputUserId: null,
        outputTenantId: null,
        outputIsDirectMessage: false,
        realtimeReport: input.output?.mode === 'channel' ? input.output.realtimeReport ?? false : false,
        status: 'active',
        nextRunAt: input.scheduleKind === 'once' ? input.runAt : null,
        lastRunAt: null,
        disabledReason: null,
        createdAt: now,
        updatedAt: now,
    });
}

function makeRun(): ScheduledWorkflowRunEntity {
    const now = new Date('2026-01-01T00:00:00.000Z');
    return Object.assign(new ScheduledWorkflowRunEntity(), {
        id: 1,
        scheduleId: 'schedule-1',
        scheduledFor: now,
        idempotencyKey: 'schedule-1:2026-01-01T00:00:00.000Z',
        leaseOwner: null,
        lockExpiresAt: null,
        startedAt: now,
        finishedAt: now,
        status: 'succeeded',
        workflowRunId: 'workflow-run-1',
        outputJson: null,
        outputText: 'done',
        error: null,
        durationMs: 100,
        postedMessageId: null,
        createdAt: now,
        updatedAt: now,
    });
}
