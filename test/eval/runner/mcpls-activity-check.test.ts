import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EvalAgentMcpCall} from '../helpers/eval-client';
import type {EvalCheck} from './case-schema';
import {checkDynamicMcplsActivity} from './mcpls-activity-check';

const target = {
    repository: 'acme/external/processing-service',
    workspaceRoot: '/workspace',
    files: ['src/application/reserve-inventory.ts', 'src/domain/order.ts'],
};
const check: Extract<EvalCheck, {kind: 'dynamic_mcpls_activity'}> = {
    kind: 'dynamic_mcpls_activity', minDistinctOperations: 2, target,
};
const range = {start: {line: 5, character: 1}, end: {line: 27, character: 1}};
const location = {uri: 'file:///workspace/src/application/reserve-inventory.ts', range};

function call(operation: string, input: unknown, output: unknown): EvalAgentMcpCall {
    return {runId: 31, agentName: 'repository-researcher', provider: 'codex', server: 'mcpls',
        operation, input, output, status: 'success'};
}

function validCalls(): EvalAgentMcpCall[] {
    return [
        call('get_document_symbols', {file_path: '/workspace/src/application/reserve-inventory.ts'}, {
            content: [{type: 'text', text: JSON.stringify({symbols: [{name: 'ReserveInventory', kind: 'Class', range}]})}],
            isError: false,
        }),
        call('workspace_symbol_search', {query: 'Reserve'}, JSON.stringify({
            symbols: [{name: 'ReserveInventory', kind: 'Class', location}],
        })),
    ];
}

function score(calls = validCalls(), output: unknown = {repository: target.repository}, truncated = false) {
    return checkDynamicMcplsActivity(check, {agentMcpCalls: calls, output, agentMcpCallsTruncated: truncated});
}

void test('two meaningful target operations prove LSP without requiring diagnostics or navigation', () => {
    assert.equal(score().ok, true);
    const diagnostics = call('get_diagnostics', {file_path: '/workspace/src/domain/order.ts'}, {diagnostics: []});
    assert.equal(score([validCalls()[0], diagnostics]).ok, true);
    const navigation = call('get_definition', {file_path: '/workspace/src/domain/order.ts', line: 21, character: 17},
        {locations: [location]});
    assert.equal(score([validCalls()[0], navigation]).ok, true);
    const claude = validCalls();
    claude[1] = {...claude[1], provider: 'claude', output: [{type: 'text', text: claude[1].output}]};
    assert.equal(score(claude).ok, true);
    assert.equal(score([validCalls()[0], {...validCalls()[1], input: {query: ''}}]).ok, true);
    assert.equal(score([validCalls()[0], {...validCalls()[0], runId: 32}]).ok, false);
});

void test('two safe operations on another checkout or unrelated files cannot prove the target LSP', () => {
    for (const wrong of ['/other-repository/src/application/reserve-inventory.ts',
        '/workspace/node_modules/library/index.ts', '/workspace-unrelated/src/application/reserve-inventory.ts']) {
        const calls = validCalls();
        calls[0] = {...calls[0], input: {file_path: wrong}};
        calls[1] = {...calls[1], output: {symbols: [{name: 'ReserveInventory', location: {...location, uri: `file://${wrong}`}}]}};
        assert.equal(score(calls).ok, false, wrong);
    }
    assert.equal(score(validCalls(), {repository: 'acme/unrelated/repository'}).ok, false);
    assert.equal(score(validCalls(), {}).ok, false);
});

void test('omitted, error-shaped, empty and truncated payloads never count as successful results', () => {
    const invalid: unknown[] = [
        {omitted: true, reason: 'tool_audit_policy'},
        {truncated: true, jsonPreview: '{"symbols":['},
        {error: {message: 'server unavailable'}, symbols: [{name: 'ReserveInventory', kind: 'Class', range}]},
        {content: [{type: 'text', text: JSON.stringify({symbols: [{name: 'ReserveInventory', kind: 'Class', range}]})}], isError: true},
        {content: [{type: 'text', text: 'MCP error: server unavailable'}]},
        {symbols: []}, {}, [], 'null', '[]', 'tool ran successfully',
    ];
    for (const output of invalid) {
        assert.equal(score(validCalls().map((entry) => ({...entry, output}))).ok, false, JSON.stringify(output));
    }
    assert.equal(score(validCalls(), {repository: target.repository}, true).ok, false);
    assert.equal(score([validCalls()[0], call('get_hover', {file_path: '/workspace/src/domain/order.ts'},
        {contents: 'No hover information available', range: null})]).ok, false);
});

void test('scope checks decode file URIs but reject traversal, spoofed prefixes and unreadable inputs', () => {
    const calls = validCalls();
    calls[0] = {...calls[0], input: {file_path: 'file:///workspace/src/application/reserve-inventory.ts'}};
    assert.equal(score(calls).ok, true);
    calls[0] = {...calls[0], input: {file_path: 'src/application/reserve-inventory.ts'}};
    assert.equal(score(calls).ok, true);
    for (const input of [{file_path: '/workspace/../other/src/application/reserve-inventory.ts'},
        {file_path: 'https://example.test/workspace/src/application/reserve-inventory.ts'},
        {file_path: '../other/src/application/reserve-inventory.ts'}, {omitted: true, reason: 'tool_audit_policy'}]) {
        assert.equal(score([{...calls[0], input}, calls[1]]).ok, false);
    }
});
