import {randomUUID} from 'node:crypto';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {PanelMcpClient, PanelMcpReadPathSchema} from './panel-mcp-client';
import {JsonTextRangeSchema, jsonTextPage} from '../../../shared/contracts/json-text-page';

function result(value: unknown, range?: z.input<typeof JsonTextRangeSchema>) {
    const text = JSON.stringify(value === undefined ? null : value, null, 2);
    const body = range === undefined && Buffer.byteLength(text) <= 90_000
        ? text : JSON.stringify(jsonTextPage(value, range));
    return {content: [{type: 'text' as const, text: body}]};
}

export function createPanelMcpServer(client: Pick<PanelMcpClient, 'request'>): McpServer {
    const server = new McpServer({name: 'sprout-panel', version: '1.0.0'});
    server.registerTool('sprout_read', {
        description: 'Read Sprout panel API as the authenticated user. Paths include /connections, /workflows, /runs, /runs/{id}, /runs/{id}/steps/{step}, /approvals. Pass filters/pagination as query; step detail may need stateScope. Authentication endpoints are excluded. Large responses return a UTF-8 JSON text page with nextOffset and digest; continue using range.offset and range.digest, or select a field with range.pointer (RFC 6901). range.limitBytes bounds page text, not the serialized envelope.',
        inputSchema: {path: PanelMcpReadPathSchema, query: z.record(z.string(), z.string()).default({}), range: JsonTextRangeSchema.optional()},
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: false},
    }, async ({path, query, range}) => result(await client.request('GET', path, undefined, query), range));
    server.registerTool('sprout_start_workflow', {
        description: 'Start a Sprout workflow as the authenticated user. Existing workflow approval gates remain active. Keep idempotencyKey unchanged when checking or retrying an uncertain request.',
        inputSchema: {workflowName: z.string().min(1), inputs: z.record(z.string(), z.unknown()).default({}),
            integrationConnections: z.record(z.string(), z.string()).default({}), idempotencyKey: z.uuid()},
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true},
    }, async (input) => result(await client.request('POST', '/runs', input)));
    server.registerTool('sprout_create_workflow_draft', {
        description: 'Create a managed workflow draft for review. Does not publish or execute it.',
        inputSchema: {teamId: z.string().min(1), name: z.string().min(1), yaml: z.string().min(1).max(262144)},
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false},
    }, async (input) => result(await client.request('POST', '/editor/drafts', input)));
    server.registerTool('sprout_update_workflow_draft', {
        description: 'Update a draft with optimistic revision checking. Does not execute it.',
        inputSchema: {draftId: z.uuid(), expectedRevision: z.number().int().min(1), name: z.string().min(1), yaml: z.string().min(1).max(262144)},
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false},
    }, async ({draftId, ...input}) => result(await client.request('PATCH', `/editor/drafts/${draftId}`, input)));
    server.registerTool('sprout_validate_workflow_draft', {
        description: 'Validate a draft against the live Sprout catalog. Does not execute its steps.',
        inputSchema: {draftId: z.uuid()},
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    }, async ({draftId}) => result(await client.request('POST', `/editor/drafts/${draftId}/validate`, {})));
    server.registerTool('sprout_publish_workflow_draft', {
        description: 'Publish a validated workflow draft using optimistic revision checking. Does not execute the workflow.',
        inputSchema: {draftId: z.uuid(), expectedRevision: z.number().int().min(1)},
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false},
    }, async ({draftId, expectedRevision}) => result(await client.request('POST', `/editor/drafts/${draftId}/publish`, {expectedRevision})));
    return server;
}

if (require.main === module) {
    const sessionFile = process.env.SPROUT_PANEL_MCP_SESSION_FILE;
    if (!sessionFile) throw new Error('SPROUT_PANEL_MCP_SESSION_FILE is required.');
    createPanelMcpServer(new PanelMcpClient(sessionFile)).connect(new StdioServerTransport())
        .catch(() => {process.stderr.write(`Sprout MCP transport failed (${randomUUID()}).\n`); process.exitCode = 1;});
}
