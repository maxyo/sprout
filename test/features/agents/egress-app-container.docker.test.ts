// Opt-in Docker test for the production topology: the egress gateway runs INSIDE the
// application container — cap-dropped root with docker.sock mounted, exactly as
// The deployed app container runs it and spawns the agent container as a
// sibling. The host-side test in egress-container.docker.test.ts cannot cover this: sibling
// bind mounts resolve on the host, not in the app container's mount namespace, and the socket
// has to be chowned to the worker uid from inside the app container.
//
//   SPROUT_DOCKER_EGRESS_TEST=1 \
//   SPROUT_EGRESS_APP_IMAGE=<app image> \
//   SPROUT_EGRESS_WORKER_IMAGE=<worker image with egress-forwarder.mjs> \
//   npm run test -- egress-app-container
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn, execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const APP_IMAGE = process.env.SPROUT_EGRESS_APP_IMAGE ?? '';
const WORKER_IMAGE = process.env.SPROUT_EGRESS_WORKER_IMAGE ?? '';
const HELPER_IMAGE = process.env.SPROUT_EGRESS_HELPER_IMAGE ?? 'alpine:latest';

function imageExists(image: string): boolean {
    if (!image) return false;
    try {
        execFileSync('docker', ['image', 'inspect', image], {stdio: 'ignore', timeout: 20_000});
        return true;
    } catch {
        return false;
    }
}

const SKIP = process.env.SPROUT_DOCKER_EGRESS_TEST !== '1'
    ? 'set SPROUT_DOCKER_EGRESS_TEST=1 to run the Docker egress integration test'
    : !imageExists(APP_IMAGE)
        ? 'set SPROUT_EGRESS_APP_IMAGE to an available application image'
        : !imageExists(WORKER_IMAGE)
            ? 'set SPROUT_EGRESS_WORKER_IMAGE to a worker image that ships egress-forwarder.mjs'
            : !imageExists(HELPER_IMAGE) ? `helper image ${HELPER_IMAGE} is not available` : false;

function run(args: string[], timeoutMs = 300_000): Promise<{code: number; out: string}> {
    return new Promise((resolve) => {
        const child = spawn('docker', args, {stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs});
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
        child.on('close', (code) => { resolve({code: code ?? -1, out}); });
    });
}

// The app container is cap-dropped root, so it has no DAC_OVERRIDE and can only write a
// directory it actually owns. install-runtime-units.sh creates SESSIONS_DIR as root:root 0755,
// so reproduce that rather than leaving it owned by the test user.
async function rootOwn(dir: string): Promise<void> {
    const {code, out} = await run([
        'run', '--rm', '-v', `${dir}:/d`, HELPER_IMAGE, 'sh', '-c', 'chown 0:0 /d && chmod 0755 /d',
    ], 60_000);
    assert.equal(code, 0, `failed to root-own the sessions dir: ${out}`);
}

// The directory is root-owned by now and /tmp is sticky, so the test user cannot remove it
// until ownership comes back.
async function rootRemove(dir: string): Promise<void> {
    const owner = `${String(process.getuid?.() ?? 0)}:${String(process.getgid?.() ?? 0)}`;
    await run([
        'run', '--rm', '-v', `${dir}:/d`, HELPER_IMAGE,
        'sh', '-c', `rm -rf /d/* /d/.[!.]* 2>/dev/null; chown -R ${owner} /d`,
    ], 60_000);
    rmSync(dir, {recursive: true, force: true});
}

// Runs in the app container under ts-node. Provisions a restricted grant, launches the agent
// container as a sibling through docker.sock, and reports one JSON line.
const INNER_PROGRAM = `
const {spawn} = require('node:child_process');
const base = '${REPO}/src/features/agents/llm/executors/runtime';
const {AgentEgressService} = require(base + '/egress/agent-egress.service');
const {ManagedRuntimeNetworkSchema} = require(base + '/egress/egress-policy.schema');
const {getDefaultRuntime} = require(base + '/helpers');

const probe = [
  'node /usr/local/bin/egress-forwarder.mjs >/dev/null 2>&1 & sleep 1',
  'echo "socketOwner=$(stat -c %u:%g /tmp/sprout-egress/egress.sock)"',
  'echo "allowed=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://example.com)"',
  'echo "provider=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://api.anthropic.com/v1/messages)"',
  'echo "denied=$(curl -s -o /dev/null -w %{http_code} --max-time 30 https://github.com)"',
  'echo "ifaces=$(ls /sys/class/net | tr "\\\\n" ",")"',
  'getent hosts example.com >/dev/null 2>&1 && echo "dns=resolved" || echo "dns=dead"',
].join('; ');

(async () => {
  const denials = [];
  const grant = await new AgentEgressService({
    ...getDefaultRuntime(),
    sessionsDir: process.env.SESSIONS_DIR,
  }).provision({
    runId: 'appctr',
    provider: 'claude',
    network: ManagedRuntimeNetworkSchema.parse({
      mode: 'restricted',
      allow: [{host: 'example.com'}],
      providerEndpoints: true,
      infrastructureEndpoints: false,
    }),
    onDecision: (d) => { if (!d.allowed) denials.push(d.host + ':' + d.reason); },
  });
  const args = ['run', '--rm', '--network', 'none', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--entrypoint', 'bash',
    ...grant.mountArgs,
    '-v', '${REPO}/docker/egress-forwarder.mjs:/usr/local/bin/egress-forwarder.mjs:ro'];
  for (const [k, v] of Object.entries(grant.env)) args.push('-e', k + '=' + v);
  args.push(process.env.WORKER_IMAGE, '-c', probe);

  const out = await new Promise((resolve) => {
    const child = spawn('docker', args, {stdio: ['ignore', 'pipe', 'pipe']});
    let buf = '';
    child.stdout.on('data', (c) => { buf += c.toString('utf8'); });
    child.stderr.on('data', (c) => { buf += c.toString('utf8'); });
    child.on('close', (code) => resolve({buf, code}));
  });
  console.log('__RESULT__' + JSON.stringify({
    appUid: process.getuid(),
    mountArgs: grant.mountArgs,
    denials,
    probe: out.buf,
    agentExit: out.code,
  }));
  await grant.release();
})().catch((error) => {
  console.log('__RESULT__' + JSON.stringify({error: String(error && error.message ? error.message : error)}));
  process.exit(1);
});
`;

type InnerResult = {
    appUid?: number;
    mountArgs?: string[];
    denials?: string[];
    probe?: string;
    agentExit?: number;
    error?: string;
};

async function runAppContainer(): Promise<InnerResult> {
    const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-appctr-'));
    const harnessDir = mkdtempSync(path.join(tmpdir(), 'sprout-appctr-entry-'));
    // mkdtemp gives 0700, which cap-dropped root in the app container cannot traverse.
    chmodSync(harnessDir, 0o755);
    writeFileSync(path.join(harnessDir, 'entry.js'), INNER_PROGRAM, {mode: 0o644});
    await rootOwn(sessionsDir);
    try {
        const {out} = await run([
            'run', '--rm',
            '--cap-drop=ALL', '--cap-add=CHOWN',
            '--security-opt=no-new-privileges',
            '-e', `SESSIONS_DIR=${sessionsDir}`,
            '-e', `WORKER_IMAGE=${WORKER_IMAGE}`,
            '-e', `TS_NODE_PROJECT=${REPO}/tsconfig.test.json`,
            '-v', '/var/run/docker.sock:/var/run/docker.sock',
            '-v', `${REPO}:${REPO}`,
            '-v', `${sessionsDir}:${sessionsDir}`,
            '-v', `${harnessDir}:${harnessDir}:ro`,
            '-w', REPO,
            '--entrypoint', 'node',
            APP_IMAGE,
            '-r', 'ts-node/register/transpile-only', path.join(harnessDir, 'entry.js'),
        ]);
        const marker = out.split('\n').find((line) => line.startsWith('__RESULT__'));
        assert.ok(marker, `the app container produced no result line:\n${out}`);
        return JSON.parse(marker.slice('__RESULT__'.length)) as InnerResult;
    } finally {
        await rootRemove(sessionsDir);
        rmSync(harnessDir, {recursive: true, force: true});
    }
}

void test('the gateway works from inside the application container', {skip: SKIP}, async () => {
    const result = await runAppContainer();
    assert.equal(result.error, undefined, `app container failed: ${result.error ?? ''}`);
    assert.equal(result.appUid, 0, 'the application container runs as root in production');

    // The daemon resolves this bind mount on the host, so a path the app container invented
    // inside its own namespace would silently mount an empty directory.
    const mount = result.mountArgs?.[1] ?? '';
    assert.match(mount, /:\/tmp\/sprout-egress$/, `unexpected mount: ${mount}`);

    const probe = result.probe ?? '';
    // CAP_CHOWN is the only capability the app container keeps, and this is what needs it.
    assert.match(probe, /socketOwner=1000:1000/, `socket must be owned by the worker uid: ${probe}`);
    assert.match(probe, /allowed=200/, `allow-listed host must be reachable: ${probe}`);
    assert.match(probe, /provider=(200|4\d\d)/, `injected provider endpoint must be reachable: ${probe}`);
    assert.match(probe, /denied=000/, `a host outside the allow list must not connect: ${probe}`);
    assert.match(probe, /ifaces=lo,/, `the agent container must have loopback only: ${probe}`);
    assert.match(probe, /dns=dead/, `DNS must not resolve in the agent container: ${probe}`);
    assert.equal(result.agentExit, 0, `agent container exited non-zero: ${probe}`);

    assert.ok(
        (result.denials ?? []).some((entry) => entry === 'github.com:not_in_allow_list'),
        `the gateway must record the denial: ${JSON.stringify(result.denials)}`,
    );
});
