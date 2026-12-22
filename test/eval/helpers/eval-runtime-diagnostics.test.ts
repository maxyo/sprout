import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {channel} from 'node:diagnostics_channel';
import {after, before, test} from 'node:test';
import {AGENT_RUNTIME_DIAGNOSTICS_CHANNEL, publishCliProcessDiagnostic,
    publishMcpRuntimeDiagnostic} from '../../../src/platform/diagnostics/agent-runtime-diagnostics';
import type {EvalTrace} from './eval-client';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const SERVICE_PATH = path.join(OVERLAY_ROOT, 'eval-runtime-diagnostics.service.ts');
type ResolveFilename = (request: string, parent: NodeModule | undefined, isMain: boolean,
    options?: {paths?: string[]}) => string;
type Snapshot = NonNullable<EvalTrace['runtimeDiagnostics']>;
type Service = {onModuleInit(): void; onModuleDestroy(): void; snapshot(runId: number): Snapshot};
let Service: new () => Service;
let restoreResolveFilename: ResolveFilename;

before(() => {
    const modules = Module as typeof Module & {_resolveFilename: ResolveFilename};
    restoreResolveFilename = modules._resolveFilename;
    modules._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(OVERLAY_ROOT + path.sep) && request.startsWith('../platform/')) {
            return restoreResolveFilename(path.join(REPOSITORY_ROOT, 'src/platform',
                request.slice('../platform/'.length)), parent, isMain, options);
        }
        return restoreResolveFilename(request, parent, isMain, options);
    };
    Service = (require(SERVICE_PATH) as {EvalRuntimeDiagnosticsService: typeof Service}).EvalRuntimeDiagnosticsService;
});
after(() => {
    delete require.cache[SERVICE_PATH];
    (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename = restoreResolveFilename;
});

void test('eval collector retains validated run-specific MCP exposure and successful CLI warnings', () => {
    const service = new Service();
    service.onModuleInit();
    try {
        publishMcpRuntimeDiagnostic(4, 'mcp_initialized');
        publishMcpRuntimeDiagnostic(4, 'mcp_tools_list_served', ['eval_fetch_widget', 'eval_delete_widget']);
        publishCliProcessDiagnostic({runId: 4, provider: 'codex', exitCode: 0,
            stderr: 'WARN mcp sprout handshake failed ENOENT password=hidden-secret'});
        publishMcpRuntimeDiagnostic(5, 'mcp_tools_list_served', []);
        channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL).publish({kind: 'mcp_initialized', runId: 4, raw: 'hidden-secret'});
        const snapshot = service.snapshot(4);
        assert.equal(snapshot.captureEnabled, true);
        assert.equal(snapshot.totalEvents, 3);
        assert.equal(snapshot.truncated, false);
        assert.deepEqual(snapshot.events.map(({kind}) => kind), ['mcp_initialized', 'mcp_tools_list_served', 'cli_process_completed']);
        assert.match(JSON.stringify(snapshot), /eval_fetch_widget/u);
        assert.doesNotMatch(JSON.stringify(snapshot), /hidden-secret|password/u);
        assert.equal(service.snapshot(5).totalEvents, 1);
        assert.equal(service.snapshot(6).totalEvents, 0);
    } finally {
        service.onModuleDestroy();
    }
    publishMcpRuntimeDiagnostic(4, 'mcp_initialized');
    assert.equal(service.snapshot(4).totalEvents, 3);
});

void test('eval collector bounds diagnostic bytes, names and events while reporting truncation', () => {
    const service = new Service();
    service.onModuleInit();
    try {
        const names = Array.from({length: 200}, (_, index) => `${'tool_'.repeat(23)}${index}`);
        for (let index = 0; index < 700; index += 1) publishMcpRuntimeDiagnostic(8, 'mcp_tools_list_served', names);
        const snapshot = service.snapshot(8);
        assert.equal(snapshot.totalEvents, 700);
        assert.equal(snapshot.truncated, true);
        assert.ok(snapshot.events.length > 0 && snapshot.events.length < 512);
        assert.ok(Buffer.byteLength(JSON.stringify(snapshot.events), 'utf8') <= 512 * 1024);
        const event = snapshot.events[0];
        assert.equal(event?.kind, 'mcp_tools_list_served');
        if (event?.kind !== 'mcp_tools_list_served') throw new Error('Expected tool exposure event');
        assert.equal(event.toolCount, 200);
        assert.equal(event.toolNames.length, 128);
        assert.equal(event.truncated, true);
    } finally {
        service.onModuleDestroy();
    }
});
