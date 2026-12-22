import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AgentEgressService} from '../../../src/features/agents/llm/executors/runtime/egress/agent-egress.service';
import {ManagedRuntimeNetworkSchema} from '../../../src/features/agents/llm/executors/runtime/egress/egress-policy.schema';
import {getDefaultRuntime} from '../../../src/features/agents/llm/executors/runtime/helpers';
import type {WorkerRuntimeConfig} from '../../../src/shared/contracts/app.types';

function runtimeWith(overrides: Partial<WorkerRuntimeConfig> = {}): {
    runtime: WorkerRuntimeConfig;
    cleanup: () => void;
} {
    const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-egress-service-'));
    return {
        runtime: {...getDefaultRuntime(), sessionsDir, ...overrides},
        cleanup: () => rmSync(sessionsDir, {recursive: true, force: true}),
    };
}

function network(value: unknown) {
    return ManagedRuntimeNetworkSchema.parse(value);
}

void test('an open policy keeps today behaviour: a bridge NIC and the configured proxy', async () => {
    const {runtime, cleanup} = runtimeWith({proxyUrl: 'http://corp-proxy.internal:3128'});
    try {
        const grant = await new AgentEgressService(runtime).provision({
            runId: 'run-open',
            provider: 'codex',
            network: network({mode: 'open'}),
        });
        assert.deepEqual(grant.networkArgs, ['--network', 'bridge']);
        assert.deepEqual(grant.mountArgs, []);
        assert.equal(grant.env.HTTPS_PROXY, 'http://corp-proxy.internal:3128');
        await grant.release();
    } finally {
        cleanup();
    }
});

void test('a none policy removes the network interface and provisions no gateway', async () => {
    const {runtime, cleanup} = runtimeWith();
    try {
        const grant = await new AgentEgressService(runtime).provision({
            runId: 'run-none',
            provider: 'codex',
            network: network({mode: 'none'}),
        });
        assert.deepEqual(grant.networkArgs, ['--network', 'none']);
        assert.deepEqual(grant.mountArgs, []);
        assert.deepEqual(grant.env, {});
        await grant.release();
    } finally {
        cleanup();
    }
});

void test('a restricted policy yields no NIC, a socket mount, and loopback-only proxy env', async () => {
    const {runtime, cleanup} = runtimeWith();
    try {
        const grant = await new AgentEgressService(runtime).provision({
            runId: 'run-restricted',
            provider: 'claude',
            network: network({mode: 'restricted', allow: [{host: 'api.example.com'}]}),
        });
        try {
            // The kernel, not a firewall rule, is what denies egress here.
            assert.deepEqual(grant.networkArgs, ['--network', 'none']);
            assert.equal(grant.mountArgs.length, 2);
            assert.equal(grant.mountArgs[0], '-v');
            assert.match(grant.mountArgs[1], /:\/tmp\/sprout-egress$/);

            assert.equal(grant.env.HTTPS_PROXY, 'http://127.0.0.1:3128');
            assert.equal(grant.env.https_proxy, 'http://127.0.0.1:3128');
            // Anything beyond loopback in NO_PROXY would be an unreachable direct connection.
            assert.equal(grant.env.NO_PROXY, 'localhost,127.0.0.1');
            assert.equal(grant.env.SPROUT_EGRESS_SOCKET, '/tmp/sprout-egress/egress.sock');

            const hostDir = grant.mountArgs[1].split(':')[0];
            assert.equal(existsSync(path.join(hostDir, 'egress.sock')), true);
        } finally {
            await grant.release();
        }
        const hostDir = grant.mountArgs[1].split(':')[0];
        assert.equal(existsSync(hostDir), false);
    } finally {
        cleanup();
    }
});

void test('a restricted grant carries provider and infrastructure endpoints the agent never declared', async () => {
    const {runtime, cleanup} = runtimeWith({
        noProxyHosts: ['registry.npmjs.org'],
        codexApiBaseUrl: 'https://gateway.internal.example/v1',
    });
    try {
        const service = new AgentEgressService(runtime);
        const grant = await service.provision({
            runId: 'run-endpoints',
            provider: 'codex',
            // Empty allow list on purpose: the run must still be able to reach its own model.
            network: network({mode: 'restricted', allow: []}),
        });
        try {
            const hosts = grant.allowList.map((rule) => rule.host);
            assert.deepEqual(hosts, [
                'api.openai.com',
                'gateway.internal.example',
                'registry.npmjs.org',
            ]);
        } finally {
            await grant.release();
        }
    } finally {
        cleanup();
    }
});

void test('a restricted grant can be widened at runtime by an approval', async () => {
    const {runtime, cleanup} = runtimeWith();
    try {
        const grant = await new AgentEgressService(runtime).provision({
            runId: 'run-expand',
            provider: 'claude',
            network: network({mode: 'restricted', allow: [], providerEndpoints: false, infrastructureEndpoints: false}),
        });
        try {
            assert.deepEqual(grant.allowList, []);
            grant.expand([{host: 'approved.example.com', ports: [443]}]);
            assert.deepEqual(grant.allowList, [{host: 'approved.example.com', ports: [443]}]);
        } finally {
            await grant.release();
        }
    } finally {
        cleanup();
    }
});

void test('endpoint injection can be switched off for a fully sealed run', async () => {
    const {runtime, cleanup} = runtimeWith();
    try {
        const grant = await new AgentEgressService(runtime).provision({
            runId: 'run-sealed',
            provider: 'claude',
            network: network({
                mode: 'restricted',
                allow: [],
                providerEndpoints: false,
                infrastructureEndpoints: false,
            }),
        });
        assert.deepEqual(grant.allowList, []);
        await grant.release();
    } finally {
        cleanup();
    }
});
