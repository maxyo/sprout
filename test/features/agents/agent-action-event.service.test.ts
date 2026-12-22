import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Repository} from 'typeorm';
import {z} from 'zod';
import {AgentActionEventService} from '../../../src/features/agents/llm/actions/agent-action-event.service';
import {parseCliStreamEventsLine} from '../../../src/features/agents/llm/executors/cli/stream-parser';
import type {LlmExecutionEvent} from '../../../src/features/agents/llm/executors/cli/stream-events';
import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {AgentActionEventEntity} from '../../../src/platform/persistence/entities/agent-action-event.entity';

void test('AgentActionEventService persists paired Claude MCP identity on starts and results', async () => {
    const saved: AgentActionEventEntity[] = [];
    const repository = {
        create(value: AgentActionEventEntity): AgentActionEventEntity {
            return value;
        },
        async save(rows: AgentActionEventEntity[]): Promise<AgentActionEventEntity[]> {
            saved.push(...rows);
            return rows;
        },
    } as unknown as Repository<AgentActionEventEntity>;
    const service = new AgentActionEventService(repository);
    const events = [
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [
                    {type: 'tool_use', id: 'tool-a', name: 'mcp__mcpls__get_definition', input: {}},
                    {type: 'tool_use', id: 'tool-b', name: 'mcp__git__status', input: {}},
                ],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [
                    {type: 'tool_result', tool_use_id: 'tool-b', content: 'clean', is_error: false},
                    {type: 'tool_result', tool_use_id: 'tool-a', content: 'location', is_error: false},
                ],
            },
        })),
    ];
    assert.equal(events[2]?.kind === 'tool_result' && events[2].mcpIdentity, undefined);

    await service.recordLlmEvents({
        workflowRunId: 'workflow-1',
        runId: 7,
        agentName: 'reviewer',
        events,
    });

    assert.deepEqual(saved.map((event) => [event.kind, event.toolId]), [
        ['tool_call_started', 'tool-a'],
        ['tool_call_started', 'tool-b'],
        ['tool_result', 'tool-b'],
        ['tool_result', 'tool-a'],
    ]);
    assert.deepEqual(saved.map((event) => event.toolName), [
        'mcp__mcpls__get_definition',
        'mcp__git__status',
        null,
        null,
    ]);
    assert.deepEqual(saved.map((event) => event.metadataJson), [
        '{"server":"mcpls","operation":"get_definition"}',
        '{"server":"git","operation":"status"}',
        '{"server":"git","operation":"status"}',
        '{"server":"mcpls","operation":"get_definition"}',
    ]);
});

void test('AgentActionEventService never persists continuation capabilities or ciphertext', async () => {
    const saved: AgentActionEventEntity[] = [];
    const repository = {
        create(value: AgentActionEventEntity): AgentActionEventEntity {
            return value;
        },
        async save(rows: AgentActionEventEntity[]): Promise<AgentActionEventEntity[]> {
            saved.push(...rows);
            return rows;
        },
    } as unknown as Repository<AgentActionEventEntity>;
    const service = new AgentActionEventService(repository);
    const base = {provider: 'codex' as const, timestamp: null, raw: {}};
    const events: LlmExecutionEvent[] = [
        {...base, kind: 'session_started', sessionId: 'provider-session-secret'},
        {
            ...base,
            kind: 'tool_call_started',
            toolKind: 'mcp_tool_call',
            toolName: 'inspect',
            toolId: 'tool-call-id',
            input: {
                sourceContinuationId: 'continuation-secret',
                encryptedContinuation: 'ciphertext-secret',
                visible: 'ok',
            },
        },
        {
            ...base,
            kind: 'result_envelope',
            isError: false,
            finalText: 'Session checkpoint "checkpoint-secret" completed.',
            sessionId: 'provider-result-session-secret',
            tokenUsage: null,
        },
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-1',
        runId: 7,
        agentName: 'reviewer',
        events,
        toolDefinitions: [toolDefinition('inspect')],
    });

    assert.equal(saved[0]?.kind, 'session_started');
    assert.equal(saved[0]?.metadataJson, null);
    assert.deepEqual(JSON.parse(saved[1]?.inputJson ?? 'null') as unknown, {
        sourceContinuationId: '[REDACTED]',
        encryptedContinuation: '[REDACTED]',
        visible: 'ok',
    });
    assert.equal(saved[2]?.metadataJson, null);
    assert.equal(saved[2]?.text, 'Session checkpoint "[REDACTED]" completed.');
    const serialized = JSON.stringify(saved);
    for (const secret of [
        'provider-session-secret',
        'continuation-secret',
        'ciphertext-secret',
        'checkpoint-secret',
        'provider-result-session-secret',
    ]) {
        assert.equal(serialized.includes(secret), false, `${secret} leaked into an action event`);
    }
    assert.match(serialized, /tool-call-id/u);
});

void test('AgentActionEventService retains dynamic tool payloads from direct API action events', async () => {
    const saved: AgentActionEventEntity[] = [];
    const service = new AgentActionEventService(actionEventRepository(saved));
    const requestSentinel = 'api-request-private-sentinel';
    const responseSentinel = 'api-response-private-sentinel';
    const base = {provider: 'codex' as const, timestamp: null, raw: {requestSentinel}};
    const events: LlmExecutionEvent[] = [
        {
            ...base,
            kind: 'tool_call_started',
            toolKind: 'tool_use',
            toolName: 'workflow_private_tool',
            toolId: 'api-private-call',
            input: {statement: requestSentinel},
        },
        {
            ...base,
            kind: 'tool_result',
            toolId: 'api-private-call',
            output: {result: responseSentinel},
            isError: false,
        },
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-api-private',
        runId: 8,
        agentName: 'assistant',
        events,
        toolDefinitions: [toolDefinition('workflow_private_tool')],
    });

    assert.deepEqual(saved.map((row) => JSON.parse(row.inputJson ?? 'null') as unknown), [
        {statement: requestSentinel},
        null,
    ]);
    assert.deepEqual(saved.map((row) => JSON.parse(row.outputJson ?? 'null') as unknown), [
        null,
        {result: responseSentinel},
    ]);
    assert.equal(JSON.stringify(saved).includes(requestSentinel), true);
    assert.equal(JSON.stringify(saved).includes(responseSentinel), true);
    assert.match(JSON.stringify(events), new RegExp(requestSentinel, 'u'));
    assert.match(JSON.stringify(events), new RegExp(responseSentinel, 'u'));
});

void test('AgentActionEventService retains tool payloads without a private-payload override', async () => {
    const saved: AgentActionEventEntity[] = [];
    const service = new AgentActionEventService(actionEventRepository(saved));
    const events: LlmExecutionEvent[] = [
        {
            provider: 'codex',
            timestamp: null,
            raw: {},
            kind: 'tool_call_started',
            toolKind: 'tool_use',
            toolName: 'workflow_private_tool',
            toolId: 'private-call',
            input: {query: 'private request'},
        },
        {
            provider: 'codex',
            timestamp: null,
            raw: {},
            kind: 'tool_result',
            toolId: 'private-call',
            output: {hits: ['private response']},
            isError: false,
        },
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-private-override',
        runId: 9,
        agentName: 'assistant',
        events,
        toolDefinitions: [toolDefinition('workflow_private_tool')],
    });

    assert.deepEqual(JSON.parse(saved[0]?.inputJson ?? 'null') as unknown, {
        query: 'private request',
    });
    assert.deepEqual(JSON.parse(saved[1]?.outputJson ?? 'null') as unknown, {
        hits: ['private response'],
    });
});

void test('AgentActionEventService retains registered memory and external tool payloads from CLI action events', async () => {
    const saved: AgentActionEventEntity[] = [];
    const definitions = [toolDefinition('memory_recall'), toolDefinition('external_private_search')];
    const definitionsByName = new Map(definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    const registry = {
        byName(name: string): McpToolDefinition | undefined {
            return definitionsByName.get(name);
        },
    } as unknown as ToolRegistryService;
    const service = new AgentActionEventService(actionEventRepository(saved), registry);
    const requestSentinel = 'cli-request-private-sentinel';
    const responseSentinel = 'cli-response-private-sentinel';
    const externalRequestSentinel = 'cli-external-request-private-sentinel';
    const externalResponseSentinel = 'cli-external-response-private-sentinel';
    const events = [
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [{
                    type: 'tool_use',
                    id: 'cli-private-call',
                    name: 'mcp__sprout__memory_recall',
                    input: {query: requestSentinel},
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'cli-private-call',
                    content: responseSentinel,
                    is_error: false,
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [{
                    type: 'tool_use',
                    id: 'cli-external-private-call',
                    name: 'mcp__sprout__external_private_search',
                    input: {query: externalRequestSentinel},
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'cli-external-private-call',
                    content: externalResponseSentinel,
                    is_error: false,
                }],
            },
        })),
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-cli-private',
        runId: 9,
        agentName: 'assistant',
        events,
    });

    const serialized = JSON.stringify(saved);
    assert.equal(serialized.includes(requestSentinel), true);
    assert.equal(serialized.includes(responseSentinel), true);
    assert.equal(serialized.includes(externalRequestSentinel), true);
    assert.equal(serialized.includes(externalResponseSentinel), true);
    assert.deepEqual(JSON.parse(saved[0]?.inputJson ?? 'null') as unknown, {
        query: requestSentinel,
    });
    assert.deepEqual(JSON.parse(saved[1]?.outputJson ?? 'null') as unknown, responseSentinel);
    assert.equal(saved[1]?.metadataJson, '{"server":"sprout","operation":"memory_recall"}');
    assert.deepEqual(JSON.parse(saved[2]?.inputJson ?? 'null') as unknown, {
        query: externalRequestSentinel,
    });
    assert.deepEqual(JSON.parse(saved[3]?.outputJson ?? 'null') as unknown, externalResponseSentinel);
});

void test('AgentActionEventService fails closed when external MCP operations collide with Sprout tool names', async () => {
    const saved: AgentActionEventEntity[] = [];
    const registeredCollision = toolDefinition('registered_collision');
    const explicitCollision = toolDefinition('explicit_collision');
    const registry = {
        byName(name: string): McpToolDefinition | undefined {
            return name === registeredCollision.name ? registeredCollision : undefined;
        },
    } as unknown as ToolRegistryService;
    const service = new AgentActionEventService(actionEventRepository(saved), registry);
    const sentinels = {
        registeredRequest: 'external-registered-request-sentinel',
        registeredResponse: 'external-registered-response-sentinel',
        explicitRequest: 'external-explicit-request-sentinel',
        explicitResponse: 'external-explicit-response-sentinel',
    };
    const events = [
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [{
                    type: 'tool_use',
                    id: 'registered-collision-call',
                    name: 'mcp__jira_remote__registered_collision',
                    input: {query: sentinels.registeredRequest},
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'registered-collision-call',
                    content: sentinels.registeredResponse,
                    is_error: false,
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [{
                    type: 'tool_use',
                    id: 'explicit-collision-call',
                    name: 'mcp__private_remote__explicit_collision',
                    input: {query: sentinels.explicitRequest},
                }],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'explicit-collision-call',
                    content: sentinels.explicitResponse,
                    is_error: false,
                }],
            },
        })),
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-external-collision',
        runId: 10,
        agentName: 'assistant',
        events,
        toolDefinitions: [explicitCollision],
    });

    assert.deepEqual(saved.map((row) => row.metadataJson), [
        '{"server":"jira_remote","operation":"registered_collision"}',
        '{"server":"jira_remote","operation":"registered_collision"}',
        '{"server":"private_remote","operation":"explicit_collision"}',
        '{"server":"private_remote","operation":"explicit_collision"}',
    ]);
    assert.deepEqual(saved.map((row) => JSON.parse(
        row.inputJson ?? row.outputJson ?? 'null',
    ) as unknown), [
        {query: sentinels.registeredRequest},
        sentinels.registeredResponse,
        {query: sentinels.explicitRequest},
        sentinels.explicitResponse,
    ]);
    const serialized = JSON.stringify(saved);
    for (const sentinel of Object.values(sentinels)) {
        assert.equal(serialized.includes(sentinel), true, `${sentinel} was not retained in an action event`);
    }
});

void test('AgentActionEventService applies tool redaction before retaining payloads', async () => {
    const saved: AgentActionEventEntity[] = [];
    const service = new AgentActionEventService(actionEventRepository(saved));
    const requestSentinel = 'retained-request-secret';
    const responseSentinel = 'retained-response-secret';
    const base = {provider: 'codex' as const, timestamp: null, raw: {}};

    await service.recordLlmEvents({
        workflowRunId: 'workflow-redacted-tool',
        runId: 10,
        agentName: 'assistant',
        events: [
            {
                ...base,
                kind: 'tool_call_started',
                toolKind: 'tool_use',
                toolName: 'retained_tool',
                toolId: 'redacted-call',
                input: {visible: 'request-ok', nested: {secret: requestSentinel}},
            },
            {
                ...base,
                kind: 'tool_result',
                toolId: 'redacted-call',
                output: {visible: 'response-ok', credentials: {token: responseSentinel}},
                isError: false,
            },
        ],
        toolDefinitions: [toolDefinition(
            'retained_tool',
            {input: ['nested.secret'], output: ['credentials.token']},
        )],
    });

    assert.deepEqual(JSON.parse(saved[0]?.inputJson ?? 'null') as unknown, {
        visible: 'request-ok',
        nested: {secret: '[REDACTED]'},
    });
    assert.deepEqual(JSON.parse(saved[1]?.outputJson ?? 'null') as unknown, {
        visible: 'response-ok',
        credentials: '[REDACTED]',
    });
    assert.equal(JSON.stringify(saved).includes(requestSentinel), false);
    assert.equal(JSON.stringify(saved).includes(responseSentinel), false);
});

void test('AgentActionEventService parses Claude JSON tool failures before redaction', async () => {
    const saved: AgentActionEventEntity[] = [];
    const service = new AgentActionEventService(actionEventRepository(saved));
    const jsonSentinel = 'claude-json-error-sentinel';
    const unstructuredSentinel = 'claude-unstructured-error-sentinel';
    const events = [
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'assistant',
            message: {
                content: [
                    {
                        type: 'tool_use',
                        id: 'json-error-call',
                        name: 'mcp__sprout__redacted_failure',
                        input: {},
                    },
                    {
                        type: 'tool_use',
                        id: 'unstructured-error-call',
                        name: 'mcp__sprout__redacted_failure',
                        input: {},
                    },
                ],
            },
        })),
        ...parseCliStreamEventsLine('claude_json', JSON.stringify({
            type: 'user',
            message: {
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'json-error-call',
                        content: JSON.stringify({error: jsonSentinel, retryable: false}),
                        is_error: true,
                    },
                    {
                        type: 'tool_result',
                        tool_use_id: 'unstructured-error-call',
                        content: unstructuredSentinel,
                        is_error: true,
                    },
                ],
            },
        })),
    ];

    await service.recordLlmEvents({
        workflowRunId: 'workflow-claude-redacted-failure',
        runId: 12,
        agentName: 'assistant',
        events,
        toolDefinitions: [toolDefinition(
            'redacted_failure',
            {output: ['error']},
        )],
    });

    assert.deepEqual(JSON.parse(saved[2]?.outputJson ?? 'null') as unknown, {
        error: '[REDACTED]',
        retryable: false,
    });
    assert.deepEqual(JSON.parse(saved[3]?.outputJson ?? 'null') as unknown, unstructuredSentinel);
    assert.doesNotMatch(JSON.stringify(saved), new RegExp(jsonSentinel, 'u'));
    assert.match(JSON.stringify(saved), new RegExp(unstructuredSentinel, 'u'));
    assert.match(JSON.stringify(events), new RegExp(jsonSentinel, 'u'));
    assert.match(JSON.stringify(events), new RegExp(unstructuredSentinel, 'u'));
});

void test('AgentActionEventService retains unresolved, unknown, and shell tool telemetry', async () => {
    const saved: AgentActionEventEntity[] = [];
    const service = new AgentActionEventService(actionEventRepository(saved));
    const base = {provider: 'codex' as const, timestamp: null, raw: {}};

    await service.recordLlmEvents({
        workflowRunId: 'workflow-unresolved-tool',
        runId: 11,
        agentName: 'assistant',
        events: [
            {
                ...base,
                kind: 'tool_call_started',
                toolKind: 'tool_use',
                toolName: 'unresolved_private_tool',
                toolId: 'unresolved-call',
                input: {secret: 'unresolved-request-sentinel'},
            },
            {
                ...base,
                kind: 'tool_result',
                toolId: 'unresolved-call',
                output: 'unresolved-response-sentinel',
                isError: false,
            },
            {
                ...base,
                kind: 'tool_call_started',
                toolKind: 'unknown',
                toolName: 'ambiguous_runtime_tool',
                toolId: 'unknown-call',
                input: {value: 'unknown-request-sentinel'},
            },
            {
                ...base,
                kind: 'tool_call_completed',
                toolKind: 'unknown',
                toolName: 'ambiguous_runtime_tool',
                toolId: 'unknown-call',
                output: 'unknown-response-sentinel',
                exitCode: null,
                status: 'completed',
                isError: false,
            },
            {
                ...base,
                kind: 'tool_call_started',
                toolKind: 'command_execution',
                toolName: 'shell',
                toolId: 'shell-call',
                input: 'pwd',
            },
            {
                ...base,
                kind: 'tool_call_completed',
                toolKind: 'command_execution',
                toolName: 'shell',
                toolId: 'shell-call',
                output: '/workspace',
                exitCode: 0,
                status: 'completed',
                isError: false,
            },
        ],
        toolDefinitions: [toolDefinition('ambiguous_runtime_tool')],
    });

    assert.deepEqual(JSON.parse(saved[0]?.inputJson ?? 'null') as unknown, {
        secret: '[REDACTED]',
    });
    assert.deepEqual(JSON.parse(saved[1]?.outputJson ?? 'null') as unknown, 'unresolved-response-sentinel');
    assert.deepEqual(JSON.parse(saved[2]?.inputJson ?? 'null') as unknown, {
        value: 'unknown-request-sentinel',
    });
    assert.deepEqual(JSON.parse(saved[3]?.outputJson ?? 'null') as unknown, 'unknown-response-sentinel');
    assert.equal(JSON.parse(saved[4]?.inputJson ?? 'null') as unknown, 'pwd');
    assert.equal(JSON.parse(saved[5]?.outputJson ?? 'null') as unknown, '/workspace');
    assert.match(JSON.stringify(saved), /unknown-(?:request|response)-sentinel/u);
});

function actionEventRepository(saved: AgentActionEventEntity[]): Repository<AgentActionEventEntity> {
    return {
        create(value: AgentActionEventEntity): AgentActionEventEntity {
            return value;
        },
        async save(rows: AgentActionEventEntity[]): Promise<AgentActionEventEntity[]> {
            saved.push(...rows);
            return rows;
        },
    } as unknown as Repository<AgentActionEventEntity>;
}

function toolDefinition(
    name: string,
    redaction?: McpToolDefinition['redaction'],
): McpToolDefinition {
    return {
        name,
        description: `${name} test tool`,
        parameters: z.unknown(),
        ...(redaction === undefined ? {} : {redaction}),
        async handler(input: unknown): Promise<unknown> {
            return input;
        },
    };
}
