import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    parseClaudeStream,
    parseCliStreamEventsLine,
    parseCodexStream,
} from '../../../src/features/agents/llm/executors/cli/stream-parser';
import type {
    CliAgentMessageEvent,
    CliResultEnvelopeEvent,
    CliSystemInitEvent,
    CliToolCallCompletedEvent,
    CliToolCallStartedEvent,
    CliToolResultEvent,
    CliTurnCompletedEvent,
} from '../../../src/features/agents/llm/executors/cli/stream-events';

const CODEX_TEXT_ONLY_STDOUT = [
    '{"type":"thread.started","thread_id":"019e1228-2ca6-7cb2-be77-d6049cee3ec2"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"HELLO"}}',
    '{"type":"turn.completed","usage":{"input_tokens":22410,"cached_input_tokens":3456,"output_tokens":21,"reasoning_output_tokens":13}}',
].join('\n');

const CODEX_TOOL_CALL_STDOUT = [
    'Reading additional input from stdin...',
    '{"type":"thread.started","thread_id":"019e1228-71f6-7040-ad17-b56eba5d6092"}',
    '{"type":"turn.started"}',
    '{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"/bin/bash -lc ls","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
    '{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"/bin/bash -lc ls","aggregated_output":"file1.txt\\nfile2.txt","exit_code":0,"status":"completed"}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"`ls` returned: file1.txt, file2.txt.\\n\\ndone"}}',
    '{"type":"turn.completed","usage":{"input_tokens":47039,"cached_input_tokens":26880,"output_tokens":132,"reasoning_output_tokens":77}}',
    'Shell cwd was reset to /home/user/projects/sprout',
].join('\n');

void test('parseCodexStream extracts thread, agent message and token usage', () => {
    const parsed = parseCodexStream(CODEX_TEXT_ONLY_STDOUT);
    assert.equal(parsed.sessionId, '019e1228-2ca6-7cb2-be77-d6049cee3ec2');
    assert.equal(parsed.finalText, 'HELLO');
    assert.deepEqual(parsed.tokenUsage, {
        inputTokens: 22410,
        cachedInputTokens: 3456,
        outputTokens: 21,
        totalTokens: 22431,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cached_input_tokens',
        rawUsage: {input_tokens: 22410, cached_input_tokens: 3456, output_tokens: 21, reasoning_output_tokens: 13},
    });
    const kinds = parsed.events.map((e) => e.kind);
    assert.deepEqual(kinds, ['session_started', 'turn_started', 'agent_message', 'turn_completed']);

    const agentMessage = parsed.events.find(
        (e): e is CliAgentMessageEvent => e.kind === 'agent_message',
    );
    assert.ok(agentMessage);
    assert.equal(agentMessage.provider, 'codex');
    assert.equal(agentMessage.text, 'HELLO');

    const turnCompleted = parsed.events.find(
        (e): e is CliTurnCompletedEvent => e.kind === 'turn_completed',
    );
    assert.ok(turnCompleted);
    assert.equal(turnCompleted.tokenUsage?.inputTokens, 22410);
});

void test('parseCodexStream captures tool calls (started + completed) and ignores non-JSON noise', () => {
    const parsed = parseCodexStream(CODEX_TOOL_CALL_STDOUT);
    assert.equal(parsed.sessionId, '019e1228-71f6-7040-ad17-b56eba5d6092');
    assert.equal(parsed.finalText, '`ls` returned: file1.txt, file2.txt.\n\ndone');

    const started = parsed.events.find(
        (e): e is CliToolCallStartedEvent => e.kind === 'tool_call_started',
    );
    assert.ok(started);
    assert.equal(started.toolKind, 'command_execution');
    assert.equal(started.toolName, 'shell');
    assert.equal(started.toolId, 'item_0');
    assert.equal(started.input, '/bin/bash -lc ls');

    const completed = parsed.events.find(
        (e): e is CliToolCallCompletedEvent => e.kind === 'tool_call_completed',
    );
    assert.ok(completed);
    assert.equal(completed.toolId, 'item_0');
    assert.equal(completed.exitCode, 0);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.output, 'file1.txt\nfile2.txt');

    assert.equal(parsed.events.some((e) => e.kind === 'unknown'), false);
});

void test('parseCodexStream preserves MCP identity and result/error completion state', () => {
    const parsed = parseCodexStream([
        JSON.stringify({
            type: 'item.started',
            item: {
                id: 'call-1',
                type: 'mcp_tool_call',
                server: 'mcpls',
                tool: 'get_definition',
                arguments: {file: 'src/service.ts', line: 7},
                status: 'in_progress',
            },
        }),
        JSON.stringify({
            type: 'item.completed',
            item: {
                id: 'call-1',
                type: 'mcp_tool_call',
                server: 'mcpls',
                tool: 'get_definition',
                result: {locations: [{file: 'src/port.ts'}]},
                error: null,
                status: 'completed',
            },
        }),
        JSON.stringify({
            type: 'item.completed',
            item: {
                id: 'call-2',
                type: 'mcp_tool_call',
                server: 'mcpls',
                tool: 'get_references',
                result: null,
                error: {message: 'server unavailable'},
                status: 'failed',
            },
        }),
    ].join('\n'));

    const [started, completed, failed] = parsed.events;
    assert.equal(started?.kind, 'tool_call_started');
    assert.deepEqual(started?.kind === 'tool_call_started' ? started.mcpIdentity : null, {
        server: 'mcpls',
        operation: 'get_definition',
    });
    assert.equal(completed?.kind, 'tool_call_completed');
    assert.equal(completed?.kind === 'tool_call_completed' && completed.isError, false);
    assert.deepEqual(completed?.kind === 'tool_call_completed' ? completed.output : null, {
        locations: [{file: 'src/port.ts'}],
    });
    assert.equal(failed?.kind, 'tool_call_completed');
    assert.equal(failed?.kind === 'tool_call_completed' && failed.isError, true);
    assert.deepEqual(failed?.kind === 'tool_call_completed' ? failed.mcpIdentity : null, {
        server: 'mcpls',
        operation: 'get_references',
    });
});

void test('parseCodexStream returns empty timeline for empty stdout', () => {
    const parsed = parseCodexStream('');
    assert.deepEqual(parsed.events, []);
    assert.equal(parsed.finalText, null);
    assert.equal(parsed.sessionId, null);
    assert.equal(parsed.tokenUsage, null);
});

const CLAUDE_TEXT_ONLY_STDOUT = [
    JSON.stringify({
        type: 'system',
        subtype: 'init',
        cwd: '/tmp/parse-test',
        session_id: '3a933d35-b97e-4a00-978b-9cc2fb8dce76',
        tools: ['Read', 'Bash'],
        model: 'claude-opus-4-8',
    }),
    JSON.stringify({type: 'rate_limit_event', rate_limit_info: {}}),
    JSON.stringify({
        type: 'assistant',
        message: {
            role: 'assistant',
            content: [{type: 'text', text: 'HELLO'}],
            usage: {input_tokens: 6, output_tokens: 1},
        },
    }),
    JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'HELLO',
        session_id: '3a933d35-b97e-4a00-978b-9cc2fb8dce76',
        usage: {input_tokens: 6, cache_read_input_tokens: 40976, output_tokens: 1},
        num_turns: 1,
    }),
].join('\n');

const CLAUDE_TOOL_CALL_STDOUT = [
    JSON.stringify({type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus-4-8', tools: []}),
    JSON.stringify({
        type: 'assistant',
        message: {
            content: [{type: 'thinking', thinking: 'I should read the file.', signature: 'sig'}],
        },
    }),
    JSON.stringify({
        type: 'assistant',
        message: {
            content: [{
                type: 'tool_use',
                id: 'toolu_016pmbwnrue9JfBbmYppqQLd',
                name: 'Read',
                input: {file_path: '/tmp/parse-test/claude-out.txt'},
            }],
        },
    }),
    JSON.stringify({
        type: 'user',
        message: {
            content: [{
                tool_use_id: 'toolu_016pmbwnrue9JfBbmYppqQLd',
                type: 'tool_result',
                content: '1\tfoo\n2\tbar',
            }],
        },
    }),
    JSON.stringify({
        type: 'assistant',
        message: {
            content: [{type: 'text', text: 'The file has 4 lines.'}],
        },
    }),
    JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'The file has 4 lines.',
        session_id: 'sess-1',
        usage: {input_tokens: 12, output_tokens: 8},
        num_turns: 2,
    }),
].join('\n');

void test('parseClaudeStream parses text-only NDJSON stream', () => {
    const parsed = parseClaudeStream(CLAUDE_TEXT_ONLY_STDOUT);
    assert.equal(parsed.sessionId, '3a933d35-b97e-4a00-978b-9cc2fb8dce76');
    assert.equal(parsed.finalText, 'HELLO');
    assert.deepEqual(parsed.tokenUsage, {
        inputTokens: 40982,
        cachedInputTokens: 40976,
        outputTokens: 1,
        totalTokens: 40983,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cache_read_input_tokens',
        rawUsage: {input_tokens: 6, cache_read_input_tokens: 40976, output_tokens: 1},
    });
    const kinds = parsed.events.map((e) => e.kind);
    assert.deepEqual(kinds, ['system_init', 'rate_limit', 'agent_message', 'result_envelope']);

    const init = parsed.events[0] as CliSystemInitEvent;
    assert.equal(init.kind, 'system_init');
    assert.equal(init.model, 'claude-opus-4-8');
    assert.equal(init.cwd, '/tmp/parse-test');

    const envelope = parsed.events.at(-1) as CliResultEnvelopeEvent;
    assert.equal(envelope.kind, 'result_envelope');
    assert.equal(envelope.isError, false);
    assert.equal(envelope.finalText, 'HELLO');
});

void test('parseClaudeStream surfaces thinking, tool_use, and tool_result events', () => {
    const parsed = parseClaudeStream(CLAUDE_TOOL_CALL_STDOUT);
    assert.equal(parsed.sessionId, 'sess-1');
    assert.equal(parsed.finalText, 'The file has 4 lines.');

    const reasoning = parsed.events.find((e) => e.kind === 'reasoning');
    assert.ok(reasoning);
    assert.equal(reasoning.kind === 'reasoning' && reasoning.text, 'I should read the file.');

    const toolStarted = parsed.events.find(
        (e): e is CliToolCallStartedEvent => e.kind === 'tool_call_started',
    );
    assert.ok(toolStarted);
    assert.equal(toolStarted.toolKind, 'tool_use');
    assert.equal(toolStarted.toolName, 'Read');
    assert.equal(toolStarted.toolId, 'toolu_016pmbwnrue9JfBbmYppqQLd');
    assert.deepEqual(toolStarted.input, {file_path: '/tmp/parse-test/claude-out.txt'});

    const toolResult = parsed.events.find(
        (e): e is CliToolResultEvent => e.kind === 'tool_result',
    );
    assert.ok(toolResult);
    assert.equal(toolResult.toolId, 'toolu_016pmbwnrue9JfBbmYppqQLd');
    assert.equal(toolResult.isError, false);
    assert.equal(toolResult.output, '1\tfoo\n2\tbar');
});

void test('parseClaudeStream preserves ordered multi-block messages and parallel MCP calls', () => {
    const parsed = parseClaudeStream([
        JSON.stringify({
            type: 'assistant',
            message: {
                content: [
                    {type: 'thinking', thinking: 'Find the symbol.'},
                    {type: 'text', text: 'Inspecting '},
                    {type: 'tool_use', id: 'tool-a', name: 'mcp__mcpls__get_document_symbols', input: {file: 'src/a.ts'}},
                    {type: 'tool_use', id: 'tool-b', name: 'mcp__mcpls__get_references', input: {file: 'src/b.ts'}},
                    {type: 'text', text: 'now.'},
                ],
            },
        }),
        JSON.stringify({
            type: 'user',
            message: {
                content: [
                    {type: 'tool_result', tool_use_id: 'tool-b', content: 'references', is_error: false},
                    {type: 'tool_result', tool_use_id: 'tool-a', content: 'symbols', is_error: false},
                ],
            },
        }),
        JSON.stringify({
            type: 'stream_event',
            event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'partial'}},
        }),
    ].join('\n'));

    assert.deepEqual(parsed.events.map((event) => event.kind), [
        'reasoning',
        'agent_message',
        'tool_call_started',
        'tool_call_started',
        'agent_message',
        'tool_result',
        'tool_result',
    ]);
    const started = parsed.events.filter(
        (event): event is CliToolCallStartedEvent => event.kind === 'tool_call_started',
    );
    assert.deepEqual(started.map((event) => event.toolName), [
        'mcp__mcpls__get_document_symbols',
        'mcp__mcpls__get_references',
    ]);
    assert.deepEqual(started.map((event) => event.mcpIdentity), [
        {server: 'mcpls', operation: 'get_document_symbols'},
        {server: 'mcpls', operation: 'get_references'},
    ]);
    const results = parsed.events.filter(
        (event): event is CliToolResultEvent => event.kind === 'tool_result',
    );
    assert.deepEqual(results.map((event) => event.toolId), ['tool-b', 'tool-a']);
    assert.deepEqual(results.map((event) => event.mcpIdentity), [
        {server: 'mcpls', operation: 'get_references'},
        {server: 'mcpls', operation: 'get_document_symbols'},
    ]);
    assert.equal(parsed.finalText, 'Inspecting now.');
    assert.equal(parsed.events.some((event) => event.kind === 'unknown'), false);
});

void test('Claude realtime line parsing remains stateless across tool_use and tool_result lines', () => {
    const started = parseCliStreamEventsLine('claude_json', JSON.stringify({
        type: 'assistant',
        message: {
            content: [{
                type: 'tool_use',
                id: 'tool-a',
                name: 'mcp__mcpls__get_definition',
                input: {file: 'src/a.ts'},
            }],
        },
    }));
    const completed = parseCliStreamEventsLine('claude_json', JSON.stringify({
        type: 'user',
        message: {
            content: [{type: 'tool_result', tool_use_id: 'tool-a', content: 'definition'}],
        },
    }));

    assert.equal(started[0]?.kind, 'tool_call_started');
    assert.equal(started[0]?.kind === 'tool_call_started' && started[0].toolName,
        'mcp__mcpls__get_definition');
    assert.deepEqual(started[0]?.kind === 'tool_call_started' ? started[0].mcpIdentity : null, {
        server: 'mcpls',
        operation: 'get_definition',
    });
    assert.equal(completed[0]?.kind, 'tool_result');
    assert.equal(completed[0]?.kind === 'tool_result' ? completed[0].mcpIdentity : null, undefined);
});

void test('parseClaudeStream drops explicitly partial assistant messages', () => {
    const parsed = parseClaudeStream(JSON.stringify({
        type: 'assistant',
        is_partial: true,
        message: {content: [{type: 'text', text: 'incomplete'}]},
    }));
    assert.deepEqual(parsed.events, []);
    assert.equal(parsed.finalText, null);
});

void test('parseClaudeStream does not classify non-init system subtypes as initialization', () => {
    const parsed = parseClaudeStream([
        JSON.stringify({type: 'system', subtype: 'init', session_id: 'session-1', model: 'claude'}),
        JSON.stringify({type: 'system', subtype: 'thinking_tokens', token_count: 42}),
        JSON.stringify({type: 'result', is_error: false, result: 'done', session_id: 'session-1'}),
    ].join('\n'));

    assert.deepEqual(parsed.events.map((event) => event.kind), [
        'system_init',
        'unknown',
        'result_envelope',
    ]);
});

void test('parseClaudeStream handles legacy single-envelope --output-format json output', () => {
    const stdout = JSON.stringify({
        type: 'result',
        result: '{"success":true}',
        session_id: 'claude-session-1',
        usage: {input_tokens: 42, output_tokens: 7},
    });
    const parsed = parseClaudeStream(stdout);
    assert.equal(parsed.sessionId, 'claude-session-1');
    assert.equal(parsed.finalText, '{"success":true}');
    assert.deepEqual(parsed.tokenUsage, {
        inputTokens: 42,
        cachedInputTokens: null,
        outputTokens: 7,
        totalTokens: 49,
        cachedInputStatus: 'unavailable',
        cachedInputSource: null,
        rawUsage: {input_tokens: 42, output_tokens: 7},
    });
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.events[0].kind, 'result_envelope');
});

void test('parseClaudeStream preserves a fenced result from the legacy single-result envelope', () => {
    const fenced = '```json\n{"summary":"checked"}\n```';
    const parsed = parseClaudeStream(JSON.stringify({
        type: 'result',
        result: fenced,
        session_id: 'claude-legacy-fenced',
    }));

    assert.equal(parsed.finalText, fenced);
    const envelope = parsed.events[0];
    assert.equal(envelope?.kind, 'result_envelope');
    assert.equal(envelope?.kind === 'result_envelope' ? envelope.finalText : null, fenced);
});

void test('parseClaudeStream prefers structured_output for json-schema runs', () => {
    const stdout = JSON.stringify({
        type: 'result',
        structured_output: {success: true, result: 'done'},
        session_id: 'sess-2',
    });
    const parsed = parseClaudeStream(stdout);
    assert.equal(parsed.finalText, '{"success":true,"result":"done"}');
});

void test('parseClaudeStream keeps native structured_output ahead of stream text, result, and tool output', () => {
    const parsed = parseClaudeStream([
        JSON.stringify({
            type: 'assistant',
            message: {
                content: [{type: 'text', text: '```json\n{"summary":"assistant"}\n```'}],
            },
        }),
        JSON.stringify({
            type: 'user',
            message: {
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'tool-json',
                    content: '{"summary":"tool-output"}',
                }],
            },
        }),
        JSON.stringify({
            type: 'result',
            result: '```json\n{"summary":"fallback"}\n```',
            structured_output: {summary: 'native'},
            session_id: 'claude-stream-native',
        }),
    ].join('\n'));

    assert.equal(parsed.finalText, '{"summary":"native"}');
    const envelope = parsed.events.find((event) => event.kind === 'result_envelope');
    assert.equal(envelope?.kind === 'result_envelope' ? envelope.finalText : null, '{"summary":"native"}');
});

void test('parseClaudeStream returns empty result for blank stdout', () => {
    const parsed = parseClaudeStream('');
    assert.deepEqual(parsed.events, []);
    assert.equal(parsed.finalText, null);
    assert.equal(parsed.sessionId, null);
    assert.equal(parsed.tokenUsage, null);
});
