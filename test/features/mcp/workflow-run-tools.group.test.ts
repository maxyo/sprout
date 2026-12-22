import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    TOOL_METADATA_KEY,
    type ToolMetadata,
} from '../../../src/features/mcp/tools/tool-group';
import {WorkflowRunToolGroup} from '../../../src/features/mcp/tools/groups/workflow-run-tools.group';
import type {
    AgentActionEventListInput,
    AgentActionEventService,
} from '../../../src/features/agents/llm/actions/agent-action-event.service';
import type {RunLifecycleService} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {UserEntity, UserRole} from '../../../src/features/identity/users/user.entity';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {ToolCallLogEntity} from '../../../src/platform/persistence/entities/tool-call-log.entity';
import type {ToolCallLogListInput} from '../../../src/platform/persistence/repositories/tool-call-log.repository';
import type {ToolCallLogService} from '../../../src/platform/persistence/tool-call-log.service';
import type {
    WorkflowEngineLaunchService,
    WorkflowEngineRunInspection,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {
    WorkflowStepStateReadOptions,
    WorkflowStepStateService,
} from '../../../src/features/workflows/runtime/workflow-step-state.service';
import type {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';

const context = {userId: 'U1'} as McpToolContext;

void test('WorkflowRunToolGroup hides every run inspection surface from non-admin users', async () => {
    const invocations: Array<(group: WorkflowRunToolGroup) => Promise<unknown>> = [
        (group) => group.getWorkflowRun({workflowRunId: 'wf-1'}, context),
        (group) => group.listWorkflowRunSteps({workflowRunId: 'wf-1'}, context),
        (group) => group.getWorkflowRunStep({workflowRunId: 'wf-1', stepId: 'developer'}, context),
        (group) => group.listWorkflowRunAgentRuns({workflowRunId: 'wf-1'}, context),
        (group) => group.listWorkflowRunActions({workflowRunId: 'wf-1', includePayload: true, limit: 10, offset: 0}, context),
        (group) => group.listWorkflowRunToolCalls({workflowRunId: 'wf-1', limit: 10, offset: 0}, context),
        (group) => group.getWorkflowRunAgentExchange({workflowRunId: 'wf-1', agentRunId: 7, maxCharsPerField: 16_000}, context),
    ];

    for (const userRole of ['user', null] as const) {
        for (const invoke of invocations) {
            let inspectionReads = 0;
            const group = createGroup({
                userRole,
                onRunInspection() {
                    inspectionReads += 1;
                },
            });
            assert.deepEqual(await invoke(group), {success: false, error: 'Workflow run not found.'});
            assert.equal(inspectionReads, 0);
        }
    }
});

void test('get_workflow_run returns status, output and terminal metadata without trace internals', async () => {
    const group = createGroup({
        workflowOutput: {summary: 'done', accessToken: 'secret'},
    });

    const result = await group.getWorkflowRun({workflowRunId: 'wf-1'}, context) as Record<string, unknown>;

    assert.deepEqual(result, {
        success: true,
        workflowRunId: 'wf-1',
        status: 'completed',
        output: {summary: 'done', accessToken: '[REDACTED]'},
        error: null,
        recovery: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:05.000Z',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'tokenUsage'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'durableRecovery'), false);
});

void test('list_workflow_run_steps returns metadata only and requests no persisted input or output', async () => {
    let readOptions: WorkflowStepStateReadOptions | undefined;
    const group = createGroup({
        onListSteps(options) {
            readOptions = options;
        },
    });

    const result = await group.listWorkflowRunSteps({workflowRunId: 'wf-1'}, context) as Record<string, unknown>;

    assert.deepEqual(readOptions, {includeInput: false, includeOutput: false});
    assert.equal(result.status, 'completed');
    assert.equal(result.totalCount, 1);
    assert.equal(result.truncated, false);
    const step = (result.steps as Array<Record<string, unknown>>)[0] ?? {};
    assert.deepEqual(step, {
        stepId: 'developer',
        stepType: 'agent',
        attempt: 1,
        status: 'completed',
        outcome: null,
        error: null,
        durationMs: 4_000,
        startedAt: '2026-01-01T00:00:01.000Z',
        completedAt: '2026-01-01T00:00:05.000Z',
        finishedAt: '2026-01-01T00:00:05.000Z',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(step, 'input'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(step, 'output'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(step, 'metadata'), false);
});

void test('get_workflow_run_step returns one detailed, redacted latest attempt', async () => {
    let readOptions: WorkflowStepStateReadOptions | undefined;
    const group = createGroup({
        onGetStep(options) {
            readOptions = options;
        },
    });

    const result = await group.getWorkflowRunStep(
        {workflowRunId: 'wf-1', stepId: 'developer'},
        context,
    ) as Record<string, unknown>;

    assert.deepEqual(readOptions, {includeInput: true, includeOutput: true});
    const step = result.step as Record<string, unknown>;
    assert.deepEqual(step.input, {request: 'build', apiKey: '[REDACTED]'});
    assert.deepEqual(step.output, {summary: 'done', token: '[REDACTED]'});
    assert.deepEqual(step.metadata, {agentRunId: 7, continuationId: '[REDACTED]'});
    assert.equal(step.startedAt, '2026-01-01T00:00:01.000Z');
    assert.equal(step.finishedAt, '2026-01-01T00:00:05.000Z');
});

void test('get_workflow_run_step returns a scoped not-found error', async () => {
    const group = createGroup({stepMissing: true});
    assert.deepEqual(
        await group.getWorkflowRunStep({workflowRunId: 'wf-1', stepId: 'missing'}, context),
        {success: false, error: 'Workflow step not found.'},
    );
});

void test('cancel_workflow_run requests accessible cooperative cancellation', async () => {
    let cancelledRunId: string | undefined;
    const group = createGroup({
        onCancel(runId) {
            cancelledRunId = runId;
        },
    });

    const result = await group.cancelWorkflowRun({workflowRunId: 'wf-1'}, context);

    assert.equal(cancelledRunId, 'wf-1');
    assert.deepEqual(result, {
        success: true,
        workflowRunId: 'wf-1',
        status: 'cancelling',
    });
});

void test('cancel_workflow_run keeps inaccessible and inactive outcomes distinct', async () => {
    assert.deepEqual(
        await createGroup({cancelError: 'not_found'}).cancelWorkflowRun({workflowRunId: 'wf-1'}, context),
        {success: false, error: 'Workflow run not found.'},
    );
    assert.deepEqual(
        await createGroup({cancelError: 'not_running'}).cancelWorkflowRun({workflowRunId: 'wf-1'}, context),
        {success: false, error: 'Workflow run is not active.'},
    );
});

void test('list_workflow_run_agent_runs exposes selectable ids without prompt or continuation capability', async () => {
    const group = createGroup();
    const result = await group.listWorkflowRunAgentRuns({workflowRunId: 'wf-1'}, context) as Record<string, unknown>;
    const run = (result.agentRuns as Array<Record<string, unknown>>)[0] ?? {};

    assert.equal(run.id, 7);
    assert.equal(run.agent, 'developer');
    assert.equal(run.model, 'gpt-x');
    assert.equal(run.promptMetadata, null);
    assert.equal(Object.prototype.hasOwnProperty.call(run, 'prompt'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(run, 'response'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(run, 'sessionId'), false);
    assert.equal(JSON.stringify(result).includes('session-secret'), false);
});

void test('get_workflow_run_agent_exchange returns a redacted, bounded exchange', async () => {
    const group = createGroup({prompt: `Authorization: Bearer secret-token ${'p'.repeat(3_000)}`});
    const result = await group.getWorkflowRunAgentExchange(
        {workflowRunId: 'wf-1', agentRunId: 7, maxCharsPerField: 2_000},
        context,
    ) as Record<string, unknown>;
    const prompt = result.prompt as Record<string, unknown>;

    assert.equal(prompt.truncated, true);
    assert.equal((prompt.text as string).includes('secret-token'), false);
    assert.equal((prompt.text as string).length, 2_000);
});

void test('list_workflow_run_actions keeps filters and can omit large payloads', async () => {
    let captured: AgentActionEventListInput | undefined;
    const group = createGroup({
        onListActions(input) {
            captured = input;
        },
    });
    const result = await group.listWorkflowRunActions({
        workflowRunId: 'wf-1',
        agentRunId: 7,
        kind: 'tool_result',
        includePayload: false,
        limit: 25,
        offset: 5,
    }, context) as Record<string, unknown>;

    assert.deepEqual(captured, {
        workflowRunId: 'wf-1',
        agentRunId: 7,
        agentName: undefined,
        kind: 'tool_result',
        limit: 25,
        offset: 5,
    });
    const event = (result.events as Array<Record<string, unknown>>)[0] ?? {};
    assert.equal(event.payloadOmitted, true);
    assert.equal(Object.prototype.hasOwnProperty.call(event, 'output'), false);
});

void test('list_workflow_run_tool_calls keeps filters and redacts payloads', async () => {
    let captured: ToolCallLogListInput | undefined;
    const group = createGroup({
        onListToolCalls(input) {
            captured = input;
        },
    });
    const result = await group.listWorkflowRunToolCalls({
        workflowRunId: 'wf-1',
        runId: 7,
        toolName: 'upsert_pull_request',
        status: 'success',
        limit: 25,
        offset: 5,
    }, context) as Record<string, unknown>;

    assert.deepEqual(captured, {
        workflowRunId: 'wf-1',
        runId: 7,
        agentName: undefined,
        toolName: 'upsert_pull_request',
        status: 'success',
        limit: 25,
        offset: 5,
    });
    const call = (result.toolCalls as Array<Record<string, unknown>>)[0] ?? {};
    assert.deepEqual(call.params, {token: '[REDACTED]', keep: 'value'});
    assert.deepEqual(call.response, {ok: true});
});

void test('WorkflowRunToolGroup results satisfy every declared exact output contract', async () => {
    const group = createGroup();
    const results: Array<[keyof WorkflowRunToolGroup, unknown]> = [
        ['getWorkflowRun', await group.getWorkflowRun({workflowRunId: 'wf-1'}, context)],
        ['listWorkflowRunSteps', await group.listWorkflowRunSteps({workflowRunId: 'wf-1'}, context)],
        ['getWorkflowRunStep', await group.getWorkflowRunStep({
            workflowRunId: 'wf-1',
            stepId: 'developer',
        }, context)],
        ['cancelWorkflowRun', await group.cancelWorkflowRun({workflowRunId: 'wf-1'}, context)],
        ['listWorkflowRunAgentRuns', await group.listWorkflowRunAgentRuns({
            workflowRunId: 'wf-1',
        }, context)],
        ['listWorkflowRunActions', await group.listWorkflowRunActions({
            workflowRunId: 'wf-1',
            includePayload: true,
            limit: 100,
            offset: 0,
        }, context)],
        ['listWorkflowRunToolCalls', await group.listWorkflowRunToolCalls({
            workflowRunId: 'wf-1',
            limit: 100,
            offset: 0,
        }, context)],
        ['getWorkflowRunAgentExchange', await group.getWorkflowRunAgentExchange({
            workflowRunId: 'wf-1',
            agentRunId: 7,
            maxCharsPerField: 16_000,
        }, context)],
    ];
    for (const [methodName, result] of results) {
        declaredOutputSchema(methodName).parse(result);
    }

    assert.throws(() => declaredOutputSchema('getWorkflowRun').parse({
        success: true,
        workflowRunId: 'wf-1',
        status: 'failed',
        output: {impossible: true},
        error: null,
        recovery: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:05.000Z',
    }));
    assert.throws(() => declaredOutputSchema('cancelWorkflowRun').parse({
        success: true,
        workflowRunId: 'wf-1',
        status: 'completed',
    }));
});

function createGroup(options: {
    userRole?: UserRole | null;
    canInspect?: boolean;
    onRunInspection?: () => void;
    workflowOutput?: unknown;
    onListSteps?: (options: WorkflowStepStateReadOptions) => void;
    onGetStep?: (options: WorkflowStepStateReadOptions) => void;
    stepMissing?: boolean;
    prompt?: string;
    onListActions?: (input: AgentActionEventListInput) => void;
    onListToolCalls?: (input: ToolCallLogListInput) => void;
    onCancel?: (runId: string) => void;
    cancelError?: 'not_found' | 'not_running';
} = {}): WorkflowRunToolGroup {
    const user = options.userRole === null
        ? null
        : {userId: 'U1', role: options.userRole ?? 'admin', teamId: 'core'} as UserEntity;
    const users = {
        async getOrCreateCanonical() {
            return user ?? {userId: 'U1', role: 'user', teamId: 'core'} as UserEntity;
        },
        async findByUserId() {
            return user;
        },
        isAdmin(candidate: UserEntity | null) {
            return candidate?.role === 'admin';
        },
    } as unknown as UserService;
    const engineLauncher = {
        async getResultEnvelope() {
            return options.canInspect === false ? null : runInspection(options.workflowOutput).resultEnvelope;
        },
        async getRunInspection() {
            options.onRunInspection?.();
            return options.canInspect === false ? null : runInspection(options.workflowOutput);
        },
    } as unknown as WorkflowEngineLaunchService;
    const step = stepFixture();
    const stepStates = {
        async listLatestForRun(_runId: string, _workflowName: string, readOptions: WorkflowStepStateReadOptions) {
            options.onListSteps?.(readOptions);
            const {input: _input, output: _output, metadata: _metadata, ...summary} = step;
            return [summary];
        },
        async getLatestForStep(_runId: string, _workflowName: string, _stepId: string, readOptions: WorkflowStepStateReadOptions) {
            options.onGetStep?.(readOptions);
            return options.stepMissing ? null : step;
        },
    } as unknown as WorkflowStepStateService;
    const run = agentRunFixture(options.prompt);
    const runs = {
        async findRunsByWorkflowRunId() {
            return [run];
        },
        async findWorkflowAgentRun(_workflowRunId: string, agentRunId: number) {
            return agentRunId === run.id ? run : null;
        },
    } as unknown as RunLifecycleService;
    const actionEvents = {
        async list(input: AgentActionEventListInput) {
            options.onListActions?.(input);
            return {
                events: [{
                    id: 1,
                    workflowRunId: 'wf-1',
                    runId: 7,
                    agentName: 'developer',
                    provider: 'codex',
                    executionPhase: 'source',
                    rootWorkflowName: 'implement-repository-work-item',
                    executingWorkflowName: 'implement-repository-work-item',
                    kind: 'tool_result',
                    sequence: 1,
                    toolKind: 'mcp_tool_call',
                    toolName: 'upsert_pull_request',
                    toolId: 'tool-1',
                    status: 'success',
                    isError: false,
                    exitCode: null,
                    input: {large: 'x'.repeat(10_000)},
                    output: {ok: true},
                    text: null,
                    metadata: null,
                    tokenUsage: null,
                    eventTimestamp: new Date('2026-01-01T00:00:03.000Z'),
                    createdAt: new Date('2026-01-01T00:00:03.000Z'),
                }],
                totalCount: 1,
                limit: input.limit ?? 100,
                offset: input.offset ?? 0,
                hasNextPage: false,
            };
        },
    } as unknown as AgentActionEventService;
    const toolCall = {
        id: 1,
        runId: 7,
        workflowRunId: 'wf-1',
        executionPhase: 'source',
        rootWorkflowName: 'implement-repository-work-item',
        executingWorkflowName: 'implement-repository-work-item',
        agentName: 'developer',
        toolName: 'upsert_pull_request',
        params: '{"token":"secret","keep":"value"}',
        response: '{"ok":true}',
        status: 'success',
        errorType: null,
        durationMs: 12,
        createdAt: new Date('2026-01-01T00:00:04.000Z'),
    } as ToolCallLogEntity;
    const toolCallLogs = {
        async listByWorkflowRunId(input: ToolCallLogListInput) {
            options.onListToolCalls?.(input);
            return {toolCalls: [toolCall], totalCount: 1, limit: input.limit ?? 100, offset: input.offset ?? 0, hasNextPage: false};
        },
    } as unknown as ToolCallLogService;
    const workflowRuns = {
        async cancelAccessibleRun(_user: UserEntity, runId: string) {
            options.onCancel?.(runId);
            if (options.cancelError !== undefined) return {ok: false, error: options.cancelError};
            return {
                ok: true,
                run: {
                    id: runId,
                    status: 'cancelling',
                },
            };
        },
    } as unknown as WorkflowRunService;
    return new WorkflowRunToolGroup(users, engineLauncher, stepStates, runs, actionEvents, toolCallLogs, workflowRuns);
}

function runInspection(output: unknown): WorkflowEngineRunInspection {
    return {
        runId: 'wf-1',
        workflowName: 'implement-repository-work-item',
        workflowDisplayName: 'Implement work item',
        workflowDescription: null,
        status: 'completed',
        workflowGraphHash: `sha256:${'1'.repeat(64)}`,
        inputDigest: `sha256:${'2'.repeat(64)}`,
        runtimePolicyDigest: `sha256:${'3'.repeat(64)}`,
        approvalPolicyDigest: `sha256:${'4'.repeat(64)}`,
        resultDelivery: 'channel',
        definitions: [{
            workflowName: 'implement-repository-work-item',
            packageName: '@sprout/scm',
            packageVersion: '1.0.0',
            sourcePath: 'workflows/implement/workflow.yaml',
            yamlDigest: `sha256:${'5'.repeat(64)}`,
            graphDigest: `sha256:${'6'.repeat(64)}`,
            agentBindingsDigest: `sha256:${'7'.repeat(64)}`,
            steps: [],
        }],
        resultEnvelope: {
            runId: 'wf-1',
            status: 'completed',
            output: output ?? {summary: 'done'},
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: `sha256:${'8'.repeat(64)}`,
                workflowGraphHash: `sha256:${'1'.repeat(64)}`,
                executionEpoch: 1,
                createdAt: '2026-01-01T00:00:00.000Z',
                startedAt: '2026-01-01T00:00:01.000Z',
                finishedAt: '2026-01-01T00:00:05.000Z',
                durationMs: 4_000,
            },
        },
        completionSequence: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:05.000Z',
    };
}

function stepFixture() {
    return {
        stepAttemptId: 11,
        stepId: 'developer',
        stepType: 'agent',
        attempt: 1,
        status: 'completed' as const,
        outcome: null,
        input: {request: 'build', apiKey: 'secret'},
        output: {summary: 'done', token: 'secret'},
        error: null,
        durationMs: 4_000,
        startedAt: new Date('2026-01-01T00:00:01.000Z'),
        completedAt: new Date('2026-01-01T00:00:05.000Z'),
        finishedAt: new Date('2026-01-01T00:00:05.000Z'),
        idempotencyKey: 'step-key',
        metadata: {agentRunId: 7, continuationId: 'secret'},
    };
}

function agentRunFixture(prompt?: string) {
    return {
        id: 7,
        agent: 'developer',
        provider: 'codex',
        model: 'gpt-x',
        reasoningEffort: 'high',
        sessionId: 'session-secret',
        prompt: prompt ?? 'token=secret improve workflow',
        response: 'done',
        mode: 'agent',
        llmCredentialOwnerUserId: null,
        llmCredentialSource: 'personal',
        status: 'completed',
        createdAt: new Date('2026-01-01T00:00:01.000Z'),
        workflowRunId: 'wf-1',
        workflowName: 'implement-repository-work-item',
        workflowNodeId: 'developer',
        executionPhase: 'source',
        rootWorkflowName: 'implement-repository-work-item',
        executingWorkflowName: 'implement-repository-work-item',
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        totalTokens: 130,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cached_input_tokens',
        tokenUsageRawJson: '{"input_tokens":100}',
        promptMetadata: null,
        pricingAttribution: null,
    };
}

function declaredOutputSchema(methodName: keyof WorkflowRunToolGroup) {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        WorkflowRunToolGroup.prototype,
        methodName,
    ) as ToolMetadata | undefined;
    assert.ok(metadata?.output, `Expected ${String(methodName)} to declare an output schema.`);
    return metadata.output;
}
