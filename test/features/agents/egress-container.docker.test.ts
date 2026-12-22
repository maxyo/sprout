// Opt-in Docker integration test for restricted egress. Everything below runs against a real
// container: a real gateway on a real unix socket, `docker run --network none`, and the real
// `egress-forwarder.mjs`. Nothing here is mocked, because the security claim is precisely that
// the container cannot reach the network — and only a container can demonstrate that.
//
//   SPROUT_DOCKER_EGRESS_TEST=1 npm run test -- egress-container
//
// The agent leg additionally needs a worker image that ships the forwarder plus credentials:
//   SPROUT_EGRESS_WORKER_IMAGE=sprout-worker:egress-test CLAUDE_ACCESS_TOKEN=...
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn, execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AgentEgressService} from '../../../src/features/agents/llm/executors/runtime/egress/agent-egress.service';
import {ManagedRuntimeNetworkSchema} from '../../../src/features/agents/llm/executors/runtime/egress/egress-policy.schema';
import {getDefaultRuntime} from '../../../src/features/agents/llm/executors/runtime/helpers';
import type {EgressDecision} from '../../../src/features/agents/llm/executors/runtime/egress/egress-gateway';

const ENABLED = process.env.SPROUT_DOCKER_EGRESS_TEST === '1';
const IMAGE = process.env.SPROUT_EGRESS_WORKER_IMAGE ?? 'sprout-worker:eval';
const REPO = path.resolve(__dirname, '../../..');
const FORWARDER = path.join(REPO, 'docker/egress-forwarder.mjs');

function dockerAvailable(): boolean {
    try {
        execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {stdio: 'ignore', timeout: 15_000});
        return true;
    } catch {
        return false;
    }
}

const SKIP = !ENABLED
    ? 'set SPROUT_DOCKER_EGRESS_TEST=1 to run the Docker egress integration test'
    : !dockerAvailable() ? 'docker daemon is not reachable' : false;

// Must be async: the gateway lives in this process, so a synchronous spawn would block the
// event loop and the container could never be served.
function dockerRun(hostDir: string, script: string): Promise<{code: number; out: string}> {
    return new Promise((resolve) => {
        const child = spawn('docker', [
            'run', '--rm',
            '--network', 'none',
            '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--entrypoint', 'bash',
            '-v', `${hostDir}:/tmp/sprout-egress`,
            '-v', `${FORWARDER}:/usr/local/bin/egress-forwarder.mjs:ro`,
            '-e', 'SPROUT_EGRESS_SOCKET=/tmp/sprout-egress/egress.sock',
            '-e', 'SPROUT_EGRESS_PORT=3128',
            '-e', 'HTTPS_PROXY=http://127.0.0.1:3128',
            '-e', 'HTTP_PROXY=http://127.0.0.1:3128',
            '-e', 'NO_PROXY=localhost,127.0.0.1',
            IMAGE, '-c', script,
        ], {stdio: ['ignore', 'pipe', 'pipe']});
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
        child.on('close', (code) => { resolve({code: code ?? -1, out}); });
    });
}

async function withRestrictedContainer(
    network: unknown,
    script: string,
): Promise<{out: string; decisions: EgressDecision[]}> {
    const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-egress-docker-'));
    const decisions: EgressDecision[] = [];
    const grant = await new AgentEgressService({...getDefaultRuntime(), sessionsDir}).provision({
        runId: 'docker-egress',
        provider: 'claude',
        network: ManagedRuntimeNetworkSchema.parse(network),
        onDecision: (decision) => decisions.push(decision),
    });
    const hostDir = grant.mountArgs[1].split(':')[0];
    chmodSync(hostDir, 0o711);
    try {
        const {out} = await dockerRun(
            hostDir,
            `node /usr/local/bin/egress-forwarder.mjs >/dev/null 2>&1 & sleep 1; ${script}`,
        );
        return {out, decisions};
    } finally {
        await grant.release();
        rmSync(sessionsDir, {recursive: true, force: true});
    }
}

const RESTRICTED = {
    mode: 'restricted',
    allow: [{host: 'example.com'}],
    providerEndpoints: true,
    infrastructureEndpoints: false,
};

void test('a restricted container reaches an allow-listed host and nothing else', {skip: SKIP}, async () => {
    const {out, decisions} = await withRestrictedContainer(RESTRICTED, [
        'echo "allowed=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://example.com)"',
        'echo "provider=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://api.anthropic.com/v1/messages)"',
        'echo "denied=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://github.com)"',
    ].join('; '));

    assert.match(out, /allowed=200/, `allow-listed host must be reachable: ${out}`);
    // 405 is the real Anthropic API rejecting a GET — reaching it at all is the point, and the
    // agent never declared it: the engine injected it from the resolved provider.
    assert.match(out, /provider=(200|4\d\d)/, `auto-injected provider endpoint must be reachable: ${out}`);
    assert.match(out, /denied=000/, `a host outside the allow list must not connect: ${out}`);

    const denied = decisions.filter((decision) => !decision.allowed);
    assert.ok(
        denied.some((decision) => decision.host === 'github.com' && decision.reason === 'not_in_allow_list'),
        `the gateway must record the denial: ${JSON.stringify(denied)}`,
    );
});

void test('a restricted container has no network interface and no DNS', {skip: SKIP}, async () => {
    const {out} = await withRestrictedContainer(RESTRICTED, [
        'echo "ifaces=$(ls /sys/class/net | tr "\\n" "," )"',
        'getent hosts example.com >/dev/null 2>&1 && echo "dns=resolved" || echo "dns=dead"',
        'echo "rawip=$(curl -s -o /dev/null -w %{http_code} --noproxy "*" --max-time 8 https://1.1.1.1)"',
        'echo "direct=$(curl -s -o /dev/null -w %{http_code} --noproxy "*" --max-time 8 https://example.com)"',
    ].join('; '));

    // `--network none` leaves loopback only; there is no path off the host namespace at all.
    assert.match(out, /ifaces=lo,/, `only loopback may exist: ${out}`);
    assert.match(out, /dns=dead/, `DNS must not resolve inside the container: ${out}`);
    assert.match(out, /rawip=000/, `no route may exist bypassing the gateway: ${out}`);
    // Even the allow-listed host is unreachable directly — the allow list is the gateway's,
    // not the container's.
    assert.match(out, /direct=000/, `the allow list must not grant a direct route: ${out}`);
});

void test('the gateway denial reaches the container as an actionable message', {skip: SKIP}, async () => {
    const {out} = await withRestrictedContainer(RESTRICTED, [
        'curl -sS --max-time 30 https://github.com 2>&1 | head -c 400',
    ].join('; '));

    assert.match(out, /403/, `the client must see the refusal: ${out}`);
});
