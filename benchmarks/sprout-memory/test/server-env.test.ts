import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BENCH_LIVE_OBSERVATION_TTL_MS,
    BENCH_QUARANTINE_AGE_MS,
    BENCH_STATE_DIRECTORY,
    MAX_MEMORY_SEARCH_MAX_RESULTS,
    MEMORY_SEARCH_MAX_RESULTS,
    MIN_RETENTION_INTERVAL_LIKE_MS,
    assertManagedProfileSupported,
    benchServerMounts,
    resolveServerEnv,
} from '../src/server';
import {manifest} from './helpers';

const MODELS = manifest().models;

void test('the retrieval profile is the only difference between the two env blocks', () => {
    const fts = resolveServerEnv('fts', MODELS);
    const vector = resolveServerEnv('fts+vector', MODELS);
    assert.equal(fts.MEMORY_VECTOR_ENABLED, 'false');
    assert.equal(fts.MEMORY_EMBEDDING_ENABLED, 'false');
    assert.equal(vector.MEMORY_VECTOR_ENABLED, 'true');
    assert.equal(vector.MEMORY_EMBEDDING_ENABLED, 'true');
    const differing = Object.keys({...fts, ...vector}).filter((key) => fts[key] !== vector[key]);
    assert.deepEqual(differing.sort(), ['MEMORY_EMBEDDING_ENABLED', 'MEMORY_VECTOR_ENABLED']);
});

void test('the managed runner refuses vector formation without credential plumbing', () => {
    assert.doesNotThrow(() => assertManagedProfileSupported('fts'));
    assert.throws(
        () => assertManagedProfileSupported('fts+vector'),
        /real memory embedding credential.*--server-url/u,
    );
});

void test('both profiles pin the formation models, MCP logging and the state paths', () => {
    for (const profile of ['fts', 'fts+vector'] as const) {
        const env = resolveServerEnv(profile, MODELS);
        assert.equal(env.MEMORY_FORMATION_MODE, 'auto');
        assert.equal(env.MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI, 'gpt-fast');
        assert.equal(env.MEMORY_FORMATION_RECONCILE_MODEL_OPENAI, 'gpt-balanced');
        assert.equal(env.MEMORY_FORMATION_CONSOLIDATION_MODEL_OPENAI, 'gpt-balanced');
        assert.equal(env.MCP_TOOL_CALL_LOGGING_ENABLED, 'true');
        assert.equal(env.MCP_TOOL_CALL_LOGGING_INCLUDE_PRIVATE_PAYLOADS, 'true');
        assert.equal(env.MEMORY_STORAGE_PATH, `${BENCH_STATE_DIRECTORY}/memory.sqlite`);
        assert.equal(env.STORAGE_PATH, `${BENCH_STATE_DIRECTORY}/sprout.sqlite`);
        assert.equal(env.LLM_RUNTIME_SESSIONS_DIR, `${BENCH_STATE_DIRECTORY}/sessions`);
        assert.equal(env.MEMORY_ENABLED, 'true');
        assert.equal(env.MEMORY_HISTORY_ENABLED, 'true');
        assert.equal(env.MEMORY_RETENTION_ENABLED, 'false');
    }
});

/**
 * These bounds live in src/platform/config/app.config.ts. Breaking one of them turns a
 * benchmark run into a container that never becomes ready, so it fails here first.
 */
void test('the env block stays inside the production config bounds', () => {
    const env = resolveServerEnv('fts', MODELS);
    assert.equal(Number(env.MEMORY_SEARCH_MAX_RESULTS), MEMORY_SEARCH_MAX_RESULTS);
    assert.ok(MEMORY_SEARCH_MAX_RESULTS <= MAX_MEMORY_SEARCH_MAX_RESULTS);
    assert.ok(BENCH_LIVE_OBSERVATION_TTL_MS >= MIN_RETENTION_INTERVAL_LIKE_MS);
    assert.ok(BENCH_QUARANTINE_AGE_MS >= MIN_RETENTION_INTERVAL_LIKE_MS);
    assert.equal(
        Number(env.MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS),
        BENCH_LIVE_OBSERVATION_TTL_MS,
    );
    assert.equal(Number(env.MEMORY_RETENTION_QUARANTINE_AGE_MS), BENCH_QUARANTINE_AGE_MS);
});

void test('a custom container state root rewrites every state path', () => {
    const env = resolveServerEnv('fts', MODELS, {containerStateDirectory: '/tmp/bench'});
    assert.equal(env.MEMORY_STORAGE_PATH, '/tmp/bench/memory.sqlite');
    assert.equal(env.LLM_RUNTIME_SESSIONS_DIR, '/tmp/bench/sessions');
});

void test('formation env is derived from the manifest bindings without hard-coded model ids', () => {
    const models = {
        ...MODELS,
        extraction: {...MODELS.extraction, model: 'extract-from-manifest'},
        reconciliation: {...MODELS.reconciliation, model: 'reconcile-from-manifest'},
        consolidation: {...MODELS.consolidation, model: 'consolidate-from-manifest'},
    };
    const env = resolveServerEnv('fts', models);

    assert.equal(env.MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI, 'extract-from-manifest');
    assert.equal(env.MEMORY_FORMATION_RECONCILE_MODEL_OPENAI, 'reconcile-from-manifest');
    assert.equal(env.MEMORY_FORMATION_CONSOLIDATION_MODEL_OPENAI, 'consolidate-from-manifest');
});

void test('the eval config is mounted read-only and the state directory writable', () => {
    const mounts = benchServerMounts({
        repositoryRoot: '/repo',
        hostStateDirectory: '/host/state',
    });
    assert.deepEqual(mounts, [
        {
            hostPath: '/repo/test/eval/config.eval.json',
            containerPath: '/opt/sprout/config.eval.json',
            readOnly: true,
        },
        {
            hostPath: '/host/state',
            containerPath: BENCH_STATE_DIRECTORY,
            readOnly: false,
        },
    ]);
});
