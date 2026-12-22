import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AgentRuntimeDiagnosticEventSchema, McpStderrSummarySchema, summarizeMcpStderr} from '../../../src/platform/diagnostics/agent-runtime-diagnostics';

void test('MCP stderr summary reports bounded finite categories and excludes arbitrary text', () => {
    const summary = summarizeMcpStderr([
        'Unrelated warning with private-secret',
        'WARN mcp sprout handshake failed: ENOENT /secret/path token=secret-token',
        'MCP mcpls tools/list error password=private-password',
        ...Array.from({length: 25}, () => 'mcp warning secret marker'),
    ].join('\n'));
    assert.equal(McpStderrSummarySchema.safeParse(summary).success, true);
    assert.equal(summary.relevantLines, 27);
    assert.equal(summary.warnings.length, 16);
    assert.equal(summary.truncated, true);
    assert.deepEqual(summary.warnings[0], {code: 'handshake_failed', server: 'sprout', transportCodes: ['ENOENT']});
    assert.deepEqual(summary.warnings[1], {code: 'tool_listing_failed', server: 'mcpls', transportCodes: []});
    assert.doesNotMatch(JSON.stringify(summary), /secret|password|token=|path/u);
});

void test('oversized stderr is marked incomplete and diagnostic schema rejects raw payloads', () => {
    const summary = summarizeMcpStderr(`mcp startup failed ENOENT\n${'x'.repeat(100_000)}\nmcp warning ECONNRESET`);
    assert.equal(summary.truncated, true);
    assert.equal(summary.scannedChars, 64 * 1024);
    assert.equal(summary.warnings.length, 2);
    assert.equal(AgentRuntimeDiagnosticEventSchema.safeParse({kind: 'cli_process_completed',
        runId: 1, provider: 'codex', exitCode: 0, stderr: summary, rawStderr: 'secret'}).success, false);
    assert.equal(AgentRuntimeDiagnosticEventSchema.safeParse({kind: 'mcp_tools_list_served',
        runId: 1, toolCount: 1, toolNames: ['Authorization: secret'], truncated: false}).success, false);
});
