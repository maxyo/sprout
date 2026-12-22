import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import type {Server} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    MCP_BRIDGE_SUBDIR,
    UNIX_SOCKET_PATH_MAX_BYTES,
} from '../../../../../../src/features/agents/llm/executors/runtime/constants';
import {startHostMcpBridge} from '../../../../../../src/features/agents/llm/executors/runtime/docker';
import {
    getDefaultRuntime,
    listenOnUnixSocket,
    resolveCliRuntimeContext,
} from '../../../../../../src/features/agents/llm/executors/runtime/helpers';

void test('listenOnUnixSocket rejects an overlong UTF-8 path before calling server.listen', async () => {
    let listenCalled = false;
    const server = {
        listen: () => {
            listenCalled = true;
        },
    } as unknown as Server;
    const socketPath = `/${'é'.repeat(54)}`;

    await assert.rejects(
        listenOnUnixSocket(server, socketPath, 'Host MCP bridge'),
        /Host MCP bridge Unix socket path uses 109 bytes, exceeding the Linux sockaddr_un limit of 107 bytes; shorten llm\.runtimeSessionsDir/,
    );
    assert.equal(listenCalled, false);
});

void test('host MCP bridge fits the real eval-owned sessions topology', async (t) => {
    const controllerTmpRoot = mkdtempSync(path.join(tmpdir(), 'sprout-claude-rerun6.'));
    const sessionsRoot = mkdtempSync(path.join(controllerTmpRoot, 'sprout-es-sprout-2e343684-'));
    const sessionsDir = mkdtempSync(path.join(sessionsRoot, 's-'));
    t.after(() => rmSync(controllerTmpRoot, {recursive: true, force: true}));

    const runtime = {
        ...getDefaultRuntime(),
        sessionsDir,
    };
    const context = resolveCliRuntimeContext({
        runId: 'eval-runtime-path-budget',
        dockerImage: 'sprout-worker:eval',
        provider: 'claude',
        context: {
            agent: 'change-author',
            mode: 'agent',
            mcpSocketHandler: async (socket) => {
                socket.end();
            },
        },
    });
    const bridge = await startHostMcpBridge(runtime, context);
    t.after(() => bridge.close());

    const socketPath = path.join(bridge.hostDir, 'mcp.sock');
    const legacySocketPath = socketPath.replace(
        `${path.sep}${MCP_BRIDGE_SUBDIR}${path.sep}`,
        `${path.sep}mcp-bridge${path.sep}`,
    );
    assert.equal(MCP_BRIDGE_SUBDIR, 'mcp');
    assert.ok(Buffer.byteLength(legacySocketPath, 'utf8') > UNIX_SOCKET_PATH_MAX_BYTES);
    assert.ok(Buffer.byteLength(socketPath, 'utf8') <= UNIX_SOCKET_PATH_MAX_BYTES, socketPath);
});
