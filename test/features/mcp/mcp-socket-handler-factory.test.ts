import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Socket} from 'node:net';
import type {McpSocketHandler, McpSocketHandlerHooks, McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {McpSocketHandlerFactoryService} from '../../../src/features/mcp/server/mcp-socket-handler-factory.service';
import type {McpServerService} from '../../../src/features/mcp/server/mcp-server.service';

void test('native MCP socket contexts preserve the host-managed conversation scope', () => {
    const receivedContexts: McpToolContext[] = [];
    const server = {
        initialize() {},
        createSocketHandler(_agentName: string, context: McpToolContext) {
            receivedContexts.push(context);
            return async () => undefined;
        },
    } as unknown as McpServerService;
    const factory = new McpSocketHandlerFactoryService(server);
    const scopeId = 'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a';
    const controller = new AbortController();

    factory.createSocketHandler('workflow-master', {
        signal: controller.signal,
        userId: 'canonical-user',
        scopeId,
        scopeSource: 'mcp',
        parentRunId: 42,
    });

    const receivedContext = receivedContexts[0];
    assert.ok(receivedContext);
    assert.equal(receivedContext.scopeId, scopeId);
    assert.equal(receivedContext.scopeSource, 'mcp');
    assert.equal(receivedContext.userId, 'canonical-user');
    assert.deepEqual(receivedContext.origin, {kind: 'agent', agentName: 'workflow-master'});
    assert.equal(receivedContext.signal, controller.signal);
});

void test('native MCP socket factory preserves invocation hooks in its returned handler', async () => {
    let received: McpSocketHandlerHooks | undefined;
    const handler: McpSocketHandler = async (_socket, hooks) => {received = hooks;};
    const server = {initialize() {}, createSocketHandler: () => handler} as unknown as McpServerService;
    const factory = new McpSocketHandlerFactoryService(server);
    const hooks: McpSocketHandlerHooks = {signal: new AbortController().signal, onDurableActionOutcome: () => undefined};
    const socket = new Socket();
    try {
        await factory.createSocketHandler('workflow-master', {}, {})(socket, hooks);
        assert.equal(received, hooks);
    } finally {
        socket.destroy();
    }
});
