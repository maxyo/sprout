import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Repository} from 'typeorm';
import type {
    AgentActionEventEntity,
} from '../../../src/platform/persistence/entities/agent-action-event.entity';
import type {
    ToolCallLogEntity,
} from '../../../src/platform/persistence/entities/tool-call-log.entity';
import type {
    ToolCallLogService,
} from '../../../src/platform/persistence/tool-call-log.service';
import {
    PackageHostCapabilityError,
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityInvocation,
} from '../../../src/features/workflows/runtime/package-host-capability-registry.service';
import {
    TRACE_TOOL_CALLS_CAPABILITY,
    TraceToolCallsHostCapabilityService,
} from '../../../src/features/workflows/runtime/trace-tool-calls-host-capability.service';

type StoredCall = {
    id: number;
    agentName: string;
    toolName: string;
    params: string | null;
    response: string | null;
    status?: string;
};

function toolCallRow(call: StoredCall): ToolCallLogEntity {
    return {
        id: call.id,
        runId: 1,
        workflowRunId: 'run-root',
        executionPhase: 'source',
        rootWorkflowName: 'manual-test',
        executingWorkflowName: 'manual-test-session',
        agentName: call.agentName,
        toolName: call.toolName,
        params: call.params,
        response: call.response,
        status: call.status ?? 'success',
        errorType: null,
        durationMs: 12,
        createdAt: new Date(1_700_000_000_000 + call.id),
    } as ToolCallLogEntity;
}

/**
 * Mirrors the repository contract the capability actually depends on: an
 * ascending page ordered by (createdAt, id), a total independent of the page,
 * and a `hasNextPage` the caller uses to stop.
 */
function toolCallLogs(
    calls: readonly StoredCall[],
    onList?: () => void,
): ToolCallLogService {
    return {
        listByWorkflowRunId: (input: {
            workflowRunId: string;
            limit?: number;
            offset?: number;
        }) => {
            onList?.();
            const rows = input.workflowRunId === 'run-root' ? calls : [];
            const offset = input.offset ?? 0;
            const limit = Math.min(input.limit ?? 100, 200);
            const page = rows.slice(offset, offset + limit).map(toolCallRow);
            return Promise.resolve({
                toolCalls: page,
                totalCount: rows.length,
                limit,
                offset,
                hasNextPage: offset + page.length < rows.length,
            });
        },
    } as unknown as ToolCallLogService;
}

function agentActions(
    rows: readonly Partial<AgentActionEventEntity>[] = [],
): Repository<AgentActionEventEntity> {
    return {
        find: () => Promise.resolve(rows.map((row, index) => ({
            id: index + 1,
            agentName: 'api-tester',
            executingWorkflowName: 'manual-test-session',
            provider: 'claude',
            kind: 'tool_call_completed',
            sequence: index,
            toolKind: 'container',
            toolName: 'bash',
            toolId: null,
            status: 'completed',
            isError: false,
            exitCode: 0,
            createdAt: new Date(1_700_000_000_000 + index),
            ...row,
        }) as AgentActionEventEntity)),
        count: () => Promise.resolve(rows.length),
    } as unknown as Repository<AgentActionEventEntity>;
}

function invocation(
    overrides: Partial<PackageHostCapabilityInvocation> = {},
): PackageHostCapabilityInvocation {
    return {
        packageName: '@sprout/qa',
        packageVersion: '1.0.0',
        capability: TRACE_TOOL_CALLS_CAPABILITY,
        operation: 'listToolCalls',
        input: {settleMs: 0},
        signal: new AbortController().signal,
        execution: {
            runId: 'run-child',
            rootWorkflowRunId: 'run-root',
            workflowName: 'manual-test-session',
            stepId: 'tester',
            catalogSnapshotId: 'snapshot',
            stepAttemptId: 1,
            context: {},
        },
        ...overrides,
    };
}

function service(
    calls: readonly StoredCall[],
    actions: readonly Partial<AgentActionEventEntity>[] = [],
): PackageHostCapabilityRegistry {
    const registry = new PackageHostCapabilityRegistry();
    new TraceToolCallsHostCapabilityService(
        registry,
        toolCallLogs(calls),
        agentActions(actions),
    ).onModuleInit();
    return registry;
}

void test('the run is taken from the engine, never from the caller', async () => {
    const registry = service([
        {id: 1, agentName: 'api-tester', toolName: 'http_target_probe', params: '{"a":1}', response: '{"ok":true}'},
    ]);

    const result = await registry.invoke(invocation()) as {
        workflowRunId: string;
        entries: readonly unknown[];
    };
    // The nested child ran under `run-child`, but tool calls are journalled
    // under the root — the same key `dispatchTool` writes.
    assert.equal(result.workflowRunId, 'run-root');
    assert.equal(result.entries.length, 1);

    // A caller cannot redirect the read: the run id is not an input field.
    await assert.rejects(
        () => registry.invoke(invocation({
            input: {settleMs: 0, workflowRunId: 'someone-elses-run'},
        })),
        (error: unknown) => error instanceof PackageHostCapabilityError
            && error.code === 'invocation_invalid',
    );
});

void test('a run without execution context is refused', async () => {
    const registry = service([]);
    await assert.rejects(
        () => registry.invoke(invocation({execution: undefined})),
        (error: unknown) => error instanceof PackageHostCapabilityError
            && error.code === 'invocation_invalid',
    );
});

void test('an unparseable record is reported as unparsed, never repaired', async () => {
    // What a 64 KiB truncation actually leaves behind: valid JSON plus a marker.
    const truncated = '{"url":"https://x/api","body":"aaa…[truncated 4096B]';
    const registry = service([
        {id: 1, agentName: 'api-tester', toolName: 'http_target_request', params: truncated, response: '{"status":201}'},
    ]);

    const result = await registry.invoke(invocation()) as {
        entries: readonly {
            parsedParams: boolean;
            params: unknown;
            rawParams: string | null;
            parsedResponse: boolean;
        }[];
    };
    const [entry] = result.entries;
    assert.ok(entry);
    assert.equal(entry.parsedParams, false);
    assert.equal(entry.params, null, 'a half-parsed object would be a fabricated fact');
    assert.equal(entry.rawParams, truncated);
    assert.equal(entry.parsedResponse, true);
});

void test('filters narrow the entries but sequence still counts every recorded call', async () => {
    const registry = service([
        {id: 1, agentName: 'api-tester', toolName: 'http_target_probe', params: '{}', response: '{}'},
        {id: 2, agentName: 'code-researcher', toolName: 'get_gitlab_file', params: '{}', response: '{}'},
        {id: 3, agentName: 'api-tester', toolName: 'http_target_request', params: '{}', response: '{}'},
    ]);

    const result = await registry.invoke(invocation({
        input: {settleMs: 0, agentNames: ['api-tester']},
    })) as {
        entries: readonly {sequence: number; toolName: string}[];
        totalCount: number;
        returnedCount: number;
    };

    assert.deepEqual(result.entries.map(({toolName}) => toolName), [
        'http_target_probe',
        'http_target_request',
    ]);
    // The gap at sequence 1 is the point: a reader can see that another agent
    // acted in between rather than assuming the calls were adjacent.
    assert.deepEqual(result.entries.map(({sequence}) => sequence), [0, 2]);
    assert.equal(result.totalCount, 3);
    assert.equal(result.returnedCount, 2);
});

void test('paging walks past the repository page clamp', async () => {
    const calls = Array.from({length: 450}, (_, index) => ({
        id: index + 1,
        agentName: 'api-tester',
        toolName: 'http_target_probe',
        params: '{}',
        response: '{}',
    }));
    const registry = service(calls);

    const result = await registry.invoke(invocation({
        input: {settleMs: 0, limit: 450},
    })) as {entries: readonly unknown[]; truncated: boolean};

    assert.equal(result.entries.length, 450);
    assert.equal(result.truncated, false);
});

void test('an unsettled journal is reported as unsettled rather than as final', async () => {
    const registry = new PackageHostCapabilityRegistry();
    const calls: StoredCall[] = [
        {id: 1, agentName: 'api-tester', toolName: 'http_target_probe', params: '{}', response: '{}'},
    ];
    // Every count observes one more row, so two consecutive reads never agree —
    // exactly the fire-and-forget write race the settle loop exists for.
    let nextId = 2;
    new TraceToolCallsHostCapabilityService(
        registry,
        toolCallLogs(calls, () => {
            calls.push({
                id: nextId,
                agentName: 'api-tester',
                toolName: 'http_target_probe',
                params: '{}',
                response: '{}',
            });
            nextId += 1;
        }),
        agentActions(),
    ).onModuleInit();

    const result = await registry.invoke(invocation({
        input: {settleMs: 3},
    })) as {settled: boolean};
    assert.equal(result.settled, false);
});

void test('container-native tools are reported through agent actions', async () => {
    const registry = service([], [
        {toolName: 'bash', toolKind: 'container'},
        {toolName: 'rg', toolKind: 'container'},
    ]);

    const result = await registry.invoke(invocation({
        operation: 'listAgentActions',
        input: {settleMs: 0},
    })) as {entries: readonly {toolName: string | null}[]; totalCount: number};

    // These never cross the MCP boundary, so the tool-call journal cannot see
    // them at all; this is what makes "every tool" honest.
    assert.deepEqual(result.entries.map(({toolName}) => toolName), ['bash', 'rg']);
    assert.equal(result.totalCount, 2);
});

void test('an unknown operation is refused', async () => {
    const registry = service([]);
    await assert.rejects(
        () => registry.invoke(invocation({operation: 'listEverything'})),
        (error: unknown) => error instanceof PackageHostCapabilityError
            && error.code === 'operation_unsupported',
    );
});
