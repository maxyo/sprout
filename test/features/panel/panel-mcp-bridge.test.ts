import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createPanelMcpServer} from '../../../src/features/panel/mcp/panel-mcp-bridge.cli';
import {PanelMcpClient, PanelMcpReadPathSchema} from '../../../src/features/panel/mcp/panel-mcp-client';
import {JsonTextPageSchema} from '../../../src/shared/contracts/json-text-page';

void test('MCP initialize, discovery and calls preserve panel paths and workflow idempotency', async () => {
    const calls: unknown[] = [];
    const server = createPanelMcpServer({request: async (...args) => {calls.push(args); return {ok: true};}});
    const client = new Client({name: 'test', version: '1.0.0'});
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const list = await client.listTools();
        assert.equal(list.tools.length, 6);
        assert.equal(list.tools.find((tool) => tool.name === 'sprout_read')?.annotations?.readOnlyHint, true);
        assert.ok(list.tools.filter((tool) => tool.name !== 'sprout_read').every((tool) => tool.annotations?.readOnlyHint === false));
        const read = await client.callTool({name: 'sprout_read', arguments: {path: '/runs', query: {limit: '5'}}});
        assert.equal(read.isError, undefined);
        assert.deepEqual(calls[0], ['GET', '/runs', undefined, {limit: '5'}]);
        const key = '00000000-0000-4000-8000-000000000001';
        await client.callTool({name: 'sprout_start_workflow', arguments: {workflowName: 'qa', idempotencyKey: key}});
        assert.deepEqual(calls[1], ['POST', '/runs', {workflowName: 'qa', inputs: {}, integrationConnections: {}, idempotencyKey: key}]);
        const forbidden = await client.callTool({name: 'sprout_read', arguments: {path: '/Auth/session'}});
        assert.equal(forbidden.isError, true);
        assert.equal(calls.length, 2);
    } finally {await client.close(); await server.close();}
});

void test('MCP read paths cannot escape API prefix or expose authentication endpoints', () => {
    for (const path of ['/auth/session', '/Auth/session', '/%61uth/session', '/runs/../auth/session', '/runs/%252e%252e/auth/session', '//other/runs', 'https://other/runs', '/runs?token=x']) {
        assert.equal(PanelMcpReadPathSchema.safeParse(path).success, false, path);
    }
    assert.equal(PanelMcpReadPathSchema.safeParse('/runs/123/steps/read').success, true);
});

void test('large multilingual MCP responses remain valid JSON with a resumable byte range', async () => {
    const value = {items: ['Привет 🌱'.repeat(20_000)]};
    const server = createPanelMcpServer({request: async () => value});
    const client = new Client({name: 'large-response', version: '1.0.0'});
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const result = await client.callTool({name: 'sprout_read', arguments: {path: '/runs/id'}});
        const blocks = result.content as Array<{type: string; text?: string}>;
        const body = blocks.find(block => block.type === 'text')?.text ?? '';
        const parsed: unknown = JSON.parse(body);
        assert.ok(parsed && typeof parsed === 'object' && 'nextOffset' in parsed);
        assert.ok(Buffer.byteLength(body) <= 100_000);
        let page = JsonTextPageSchema.parse(parsed);
        const parts = [page.text];
        while (page.nextOffset !== null) {
            const next = await client.callTool({name: 'sprout_read', arguments: {path: '/runs/id', range: {offset: page.nextOffset, digest: page.digest, limitBytes: 16_000}}});
            const content = next.content as Array<{type: string; text?: string}>;
            const envelope = content.find(block => block.type === 'text')?.text ?? '';
            assert.ok(Buffer.byteLength(envelope) <= 100_000);
            page = JsonTextPageSchema.parse(JSON.parse(envelope));
            parts.push(page.text);
        }
        assert.deepEqual(JSON.parse(parts.join('')), value);
        const pointer = await client.callTool({name: 'sprout_read', arguments: {path: '/memory', query: {includeCatalog: 'true'}, range: {pointer: '/items/0', limitBytes: 256}}});
        const pointerBody = (pointer.content as Array<{type: string; text?: string}>).find(block => block.type === 'text')?.text ?? '';
        assert.equal(JsonTextPageSchema.parse(JSON.parse(pointerBody)).pointer, '/items/0');
    } finally {await client.close(); await server.close();}
});

void test('expired MCP session fails before any network request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprout-mcp-'));
    const file = join(dir, 'session.json');
    writeFileSync(file, JSON.stringify({baseUrl: 'https://panel.example', cookie: 'session=test', csrfToken: 'test', expiresAt: '2020-01-01T00:00:00.000Z'}), {mode: 0o600});
    try {await assert.rejects(new PanelMcpClient(file).request('GET', '/runs'), /session expired/u);}
    finally {rmSync(dir, {recursive: true, force: true});}
});
