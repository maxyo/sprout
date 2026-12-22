import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildDockerRunArgs,
    managedServerContainerName,
    type ManagedServerOptions,
} from '../src/managed-server';
import {localhostPortOf} from '../src/docker';
import {FormationJobWatcher} from '../src/formation';
import {SproutHttpClient} from '../src/sprout-client';

function options(overrides: Partial<ManagedServerOptions> = {}): ManagedServerOptions {
    return {
        image: 'sprout:sprout-memory',
        baseUrl: 'http://127.0.0.1:18173',
        stateDirectory: '/tmp/bench-state',
        env: {
            MEMORY_ENABLED: 'true',
            APP_HTTP_PORT: '18173',
            MEMORY_VECTOR_ENABLED: 'false',
        },
        mounts: [
            {hostPath: '/repo/test/eval/config.eval.json', containerPath: '/opt/sprout/config.eval.json', readOnly: true},
            {hostPath: '/tmp/bench-state', containerPath: '/benchmark-state', readOnly: false},
        ],
        readiness: {method: 'POST', path: '/eval/run', body: {}, timeoutMs: 300_000},
        ...overrides,
    };
}

test('container name defaults to the managed port', () => {
    assert.equal(managedServerContainerName(options()), 'sprout-benchmark-18173');
    assert.equal(
        managedServerContainerName(options({containerName: 'explicit-name'})),
        'explicit-name',
    );
});

test('docker run argv carries only the caller-supplied env and mounts', () => {
    const args = buildDockerRunArgs(options());
    assert.deepEqual(args, [
        'run', '-d',
        '--name', 'sprout-benchmark-18173',
        '--network', 'host',
        '-e', 'APP_HTTP_PORT=18173',
        '-e', 'MEMORY_ENABLED=true',
        '-e', 'MEMORY_VECTOR_ENABLED=false',
        '-v', '/repo/test/eval/config.eval.json:/opt/sprout/config.eval.json:ro',
        '-v', '/tmp/bench-state:/benchmark-state',
        'sprout:sprout-memory',
    ]);
});

test('docker run argv is deterministic regardless of env insertion order', () => {
    const reordered = buildDockerRunArgs(options({
        env: {
            MEMORY_VECTOR_ENABLED: 'false',
            MEMORY_ENABLED: 'true',
            APP_HTTP_PORT: '18173',
        },
    }));
    assert.deepEqual(reordered, buildDockerRunArgs(options()));
});

test('docker run argv omits mounts when none are supplied', () => {
    const args = buildDockerRunArgs(options({mounts: undefined, env: {}}));
    assert.deepEqual(args, [
        'run', '-d',
        '--name', 'sprout-benchmark-18173',
        '--network', 'host',
        'sprout:sprout-memory',
    ]);
});

test('a non-localhost baseUrl is rejected', () => {
    assert.throws(
        () => managedServerContainerName(options({baseUrl: 'http://sprout.internal:8080'})),
        /must use localhost/u,
    );
    assert.equal(localhostPortOf('http://localhost:1234'), 1234);
    assert.throws(() => localhostPortOf('http://127.0.0.1:0'), /Invalid managed server port/u);
});

test('the formation watcher reports a job that never appeared', async () => {
    const client = new SproutHttpClient({baseUrl: 'http://127.0.0.1:1', timeoutMs: 1_000});
    let calls = 0;
    Object.defineProperty(client, 'formation', {
        value: async (sourceRunId: number) => {
            calls += 1;
            return Promise.resolve({
                status: 'missing' as const,
                sourceRunId,
                decisions: [],
                records: [],
                publishedEntryCount: null,
                errorCode: null,
                admission: null,
                phases: [],
            });
        },
    });
    const watcher = new FormationJobWatcher(client);
    await assert.rejects(
        watcher.waitForCompletion(5, {timeoutMs: 5, pollMs: 1}),
        /No formation job was observed/u,
    );
    assert.ok(calls >= 1);
});

test('the formation watcher surfaces a failed job', async () => {
    const client = new SproutHttpClient({baseUrl: 'http://127.0.0.1:1', timeoutMs: 1_000});
    Object.defineProperty(client, 'formation', {
        value: async (sourceRunId: number) => Promise.resolve({
            status: 'failed' as const,
            sourceRunId,
            decisions: [],
            records: [],
            publishedEntryCount: null,
            errorCode: 'reconcile_timeout',
            admission: null,
            phases: [],
        }),
    });
    await assert.rejects(
        new FormationJobWatcher(client).waitForCompletion(5, {timeoutMs: 50, pollMs: 1}),
        /failed: reconcile_timeout/u,
    );
});

test('the formation watcher returns a completed job', async () => {
    const client = new SproutHttpClient({baseUrl: 'http://127.0.0.1:1', timeoutMs: 1_000});
    let attempt = 0;
    Object.defineProperty(client, 'formation', {
        value: async (sourceRunId: number) => {
            attempt += 1;
            return Promise.resolve({
                status: attempt === 1 ? ('running' as const) : ('completed' as const),
                sourceRunId,
                decisions: [],
                records: [],
                publishedEntryCount: 2,
                errorCode: null,
                admission: null,
                phases: [],
            });
        },
    });
    const result = await new FormationJobWatcher(client)
        .waitForCompletion(5, {timeoutMs: 5_000, pollMs: 1});
    assert.equal(result.status, 'completed');
    assert.equal(result.publishedEntryCount, 2);
    assert.equal(attempt, 2);
});
