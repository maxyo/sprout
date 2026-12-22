import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {connect as netConnect, createServer as createNetServer} from 'node:net';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const FORWARDER = path.resolve('docker/egress-forwarder.mjs');
const WORKER_DOCKERFILES = ['deploy/docker/worker.Dockerfile'];

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = createNetServer();
        probe.listen(0, '127.0.0.1', () => {
            const address = probe.address();
            if (address === null || typeof address === 'string') {
                probe.close();
                reject(new Error('no port'));
                return;
            }
            const {port} = address;
            probe.close(() => resolve(port));
        });
        probe.on('error', reject);
    });
}

function withSilentRejection<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined);
    return promise;
}

function runForwarder(env: Record<string, string>) {
    const child = spawn(process.execPath, [FORWARDER], {
        env: {...process.env, ...env},
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
    });
    return {
        child,
        stderrText: () => stderr,
        exited: new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code))),
        // The fail-closed cases never await this, so it must not surface as an unhandled
        // rejection when the forwarder exits on purpose.
        listening: withSilentRejection(new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`forwarder never listened: ${stderr}`)), 5000);
            child.stderr.on('data', () => {
                if (stderr.includes('->')) {
                    clearTimeout(timer);
                    resolve();
                }
            });
            child.once('close', () => {
                clearTimeout(timer);
                reject(new Error(`forwarder exited early: ${stderr}`));
            });
        })),
    };
}

void test('the egress forwarder relays loopback TCP onto the mounted unix socket', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sprout-forwarder-'));
    const socketPath = path.join(dir, 'egress.sock');
    const gateway = createNetServer((socket) => {
        socket.on('data', (chunk) => socket.write(`echo:${chunk.toString('utf8')}`));
    });
    await new Promise<void>((resolve) => gateway.listen(socketPath, resolve));
    const port = await freePort();
    const forwarder = runForwarder({
        SPROUT_EGRESS_SOCKET: socketPath,
        SPROUT_EGRESS_PORT: String(port),
    });
    try {
        await forwarder.listening;
        const relayed = await new Promise<string>((resolve, reject) => {
            const client = netConnect(port, '127.0.0.1', () => client.write('ping'));
            client.on('data', (chunk) => {
                resolve(chunk.toString('utf8'));
                client.destroy();
            });
            client.on('error', reject);
            setTimeout(() => reject(new Error('relay timed out')), 5000).unref();
        });
        assert.equal(relayed, 'echo:ping');
    } finally {
        forwarder.child.kill('SIGKILL');
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
        rmSync(dir, {recursive: true, force: true});
    }
});

// Version skew — a worker image older than restricted networking — must stop the run, not
// silently produce a container with no way out and a confusing downstream failure.
void test('the egress forwarder fails closed when the socket is absent', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sprout-forwarder-missing-'));
    const forwarder = runForwarder({
        SPROUT_EGRESS_SOCKET: path.join(dir, 'absent.sock'),
        SPROUT_EGRESS_PORT: String(await freePort()),
    });
    try {
        assert.equal(await forwarder.exited, 1);
        assert.match(forwarder.stderrText(), /network access denied/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('the egress forwarder refuses to start without a configured socket', async () => {
    const forwarder = runForwarder({SPROUT_EGRESS_SOCKET: '', SPROUT_EGRESS_PORT: '3128'});
    assert.equal(await forwarder.exited, 1);
    assert.match(forwarder.stderrText(), /SPROUT_EGRESS_SOCKET is not set/);
});

void test('both worker images ship the egress forwarder', () => {
    for (const dockerfile of WORKER_DOCKERFILES) {
        const content = readFileSync(path.resolve(dockerfile), 'utf8');
        assert.match(
            content,
            /COPY --chown=node:node docker\/egress-forwarder\.mjs \/usr\/local\/bin\/egress-forwarder\.mjs/,
            `${dockerfile} must install the egress forwarder`,
        );
        assert.match(
            content,
            /\/usr\/local\/bin\/egress-forwarder\.mjs/,
            `${dockerfile} must make the egress forwarder executable`,
        );
    }
});

void test('the worker entrypoint starts the forwarder before the CLI and fails closed', () => {
    const script = readFileSync(path.resolve('docker/lib/worker-common.sh'), 'utf8');
    assert.match(script, /worker_start_egress_forwarder\(\)/);
    const startCall = script.indexOf('  worker_start_egress_forwarder\n');
    const buildArgs = script.indexOf('  worker_build_exec_args\n');
    assert.ok(startCall > 0 && buildArgs > startCall, 'the forwarder must start before the CLI is built');
    assert.match(script, /worker_fatal "network access denied: egress socket/);
});

void test('claude disables mcpls call hierarchy tools with invalid anthropic schemas', () => {
    const script = readFileSync(path.resolve('docker/lib/worker-common.sh'), 'utf8');
    assert.match(script, /mcp__mcpls__get_incoming_calls/);
    assert.match(script, /mcp__mcpls__get_outgoing_calls/);
});
