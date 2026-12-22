import assert from 'node:assert/strict';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {
    CLI_RUN_MARKER_FILE,
    CliRunDirectorySweeper,
    createCliRunSecretEnvDirectory,
    releaseCliRunDirectory,
    type DockerContainerState,
} from '../../../src/features/agents/llm/executors/runtime/cli-run-directory';
import {
    createEphemeralSessionHostDir,
    resolveCliRuntimeContext,
} from '../../../src/features/agents/llm/executors/runtime/helpers';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';

type OrphanRun = {
    cleanupRoot: string;
    marker: {
        version: 1;
        lifecycle: 'active';
        directoryId: string;
        artifactNonce: string;
        ownerPid: number;
        ownerInstanceId: string;
        containerName: string | null;
    };
};

void test('CLI run roots are opaque fixed children and keep secret env files inside the same lease', (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-fixed-root-'));
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    for (const [index, identity] of ['.', '..', `${'unusual/'.repeat(80)}identity`].entries()) {
        const runtime = createTestDockerRuntime({sessionsDir});
        const context = resolveCliRuntimeContext({
            context: {
                agent: 'worker',
                mode: 'agent',
                slackUserId: identity,
            },
            prompt: 'prompt',
            runId: identity,
            dockerImage: 'worker:test',
            provider: 'codex',
        });
        const created = createEphemeralSessionHostDir(runtime, context, 'codex', 'sessions');
        assert.equal(path.dirname(created.cleanupRoot), path.join(sessionsDir, '_docker-runs'));
        assert.match(path.basename(created.cleanupRoot), /^[0-9a-f-]{36}$/u);
        const secretEnvDir = createCliRunSecretEnvDirectory(created.cleanupRoot);
        assert.equal(secretEnvDir.startsWith(`${created.cleanupRoot}${path.sep}_secret-env${path.sep}`), true);
        writeFileSync(path.join(secretEnvDir, `secret-${index}`), 'secret');
        releaseCliRunDirectory(created.cleanupRoot);
        assert.equal(existsSync(created.cleanupRoot), false);
    }
});

void test('CLI run sweeper removes restart orphans but preserves corrupt and symlink candidates', async (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-sweep-orphan-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-sweep-outside-'));
    t.after(() => {
        rmSync(sessionsDir, {recursive: true, force: true});
        rmSync(outside, {recursive: true, force: true});
    });
    const orphan = createOrphanRun(sessionsDir);
    const sentinel = path.join(outside, 'sentinel');
    writeFileSync(sentinel, 'keep');
    symlinkSync(outside, path.join(orphan.cleanupRoot, 'outside-link'));
    const runsRoot = path.join(sessionsDir, '_docker-runs');
    const corruptRoot = path.join(runsRoot, randomUUID());
    mkdirSync(corruptRoot);
    writeFileSync(path.join(corruptRoot, CLI_RUN_MARKER_FILE), '{broken');
    const symlinkRoot = path.join(runsRoot, randomUUID());
    symlinkSync(outside, symlinkRoot);

    const sweeper = new CliRunDirectorySweeper(sessionsDir, {
        inspectContainers: async () => new Map(),
    });
    const result = await sweeper.start();
    await sweeper.stop();

    assert.equal(result.removed, 1);
    assert.equal(existsSync(orphan.cleanupRoot), false);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
    assert.equal(existsSync(corruptRoot), true);
    assert.equal(existsSync(symlinkRoot), true);
});

void test('CLI run sweeper deletes only missing or exact terminal containers', async (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-container-state-'));
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const running = createOrphanRun(sessionsDir, 'sprout-running-12345678');
    const paused = createOrphanRun(sessionsDir, 'sprout-paused-12345678');
    const restarting = createOrphanRun(sessionsDir, 'sprout-restarting-12345678');
    const terminal = createOrphanRun(sessionsDir, 'sprout-terminal-12345678');
    const mismatched = createOrphanRun(sessionsDir, 'sprout-mismatch-12345678');
    const missing = createOrphanRun(sessionsDir, 'sprout-missing-12345678');
    const containers = new Map<string, DockerContainerState>([
        [requireContainerName(running), {state: 'running', artifactNonce: running.marker.artifactNonce}],
        [requireContainerName(paused), {state: 'unknown', artifactNonce: paused.marker.artifactNonce}],
        [requireContainerName(restarting), {state: 'unknown', artifactNonce: restarting.marker.artifactNonce}],
        [requireContainerName(terminal), {state: 'terminal', artifactNonce: terminal.marker.artifactNonce}],
        [requireContainerName(mismatched), {state: 'terminal', artifactNonce: randomUUID()}],
    ]);
    const sweeper = new CliRunDirectorySweeper(sessionsDir, {
        inspectContainers: async () => containers,
    });

    await sweeper.sweep();

    assert.equal(existsSync(running.cleanupRoot), true);
    assert.equal(existsSync(paused.cleanupRoot), true);
    assert.equal(existsSync(restarting.cleanupRoot), true);
    assert.equal(existsSync(terminal.cleanupRoot), false);
    assert.equal(existsSync(mismatched.cleanupRoot), true);
    assert.equal(existsSync(missing.cleanupRoot), false);
});

void test('CLI run sweeper fails closed when Docker state is unavailable', async (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-inspect-failure-'));
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const orphan = createOrphanRun(sessionsDir, 'sprout-unknown-12345678');
    const sweeper = new CliRunDirectorySweeper(sessionsDir, {
        inspectContainers: async () => null,
    });

    const result = await sweeper.sweep();

    assert.equal(result.removed, 0);
    assert.equal(existsSync(orphan.cleanupRoot), true);
});

void test('CLI run sweeper rotates its bounded directory cursor without starving later orphans', async (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-sweep-cursor-'));
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const runsRoot = path.join(sessionsDir, '_docker-runs');
    mkdirSync(runsRoot, {recursive: true});
    for (let index = 0; index < 260; index += 1) {
        const corruptRoot = path.join(runsRoot, randomUUID());
        mkdirSync(corruptRoot);
        writeFileSync(path.join(corruptRoot, CLI_RUN_MARKER_FILE), '{}');
    }
    const orphan = createOrphanRun(sessionsDir);
    const sweeper = new CliRunDirectorySweeper(sessionsDir, {
        inspectContainers: async () => new Map(),
    });

    await sweeper.sweep();
    await sweeper.sweep();
    await sweeper.sweep();

    assert.equal(existsSync(orphan.cleanupRoot), false);
});

void test('CLI run sweeper performs periodic recovery without overlapping active leases', async (t) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-periodic-sweep-'));
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const sweeper = new CliRunDirectorySweeper(sessionsDir, {
        inspectContainers: async () => new Map(),
        intervalMs: 10,
    });
    await sweeper.start();
    const runtime = createTestDockerRuntime({sessionsDir});
    const active = createEphemeralSessionHostDir(
        runtime,
        resolveCliRuntimeContext({
            context: {agent: 'worker', mode: 'agent'},
            prompt: 'prompt',
            runId: 'active-run',
            dockerImage: 'worker:test',
            provider: 'codex',
        }),
        'codex',
        'sessions',
    );
    const orphan = createOrphanRun(sessionsDir);

    await new Promise((resolve) => setTimeout(resolve, 50));
    await sweeper.stop();

    assert.equal(existsSync(orphan.cleanupRoot), false);
    assert.equal(existsSync(active.cleanupRoot), true);
    releaseCliRunDirectory(active.cleanupRoot);
});

function createOrphanRun(sessionsDir: string, containerName: string | null = null): OrphanRun {
    const runsRoot = path.join(sessionsDir, '_docker-runs');
    const directoryId = randomUUID();
    const cleanupRoot = path.join(runsRoot, directoryId);
    mkdirSync(cleanupRoot, {recursive: true, mode: 0o700});
    const marker: OrphanRun['marker'] = {
        version: 1,
        lifecycle: 'active',
        directoryId,
        artifactNonce: randomUUID(),
        ownerPid: process.pid,
        ownerInstanceId: randomUUID(),
        containerName,
    };
    writeFileSync(path.join(cleanupRoot, CLI_RUN_MARKER_FILE), JSON.stringify(marker), {mode: 0o600});
    return {cleanupRoot, marker};
}

function requireContainerName(run: OrphanRun): string {
    const value = run.marker.containerName;
    if (!value) throw new Error('test orphan has no container name');
    return value;
}
