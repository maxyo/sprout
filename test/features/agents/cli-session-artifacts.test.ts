import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {CliSessionArtifactsService} from '../../../src/features/agents/llm/sessions/cli-session-artifacts.service';
import type {LlmContinuationStore} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import type {
    ExecutorContinuationState,
    LlmContinuationAccess,
} from '../../../src/features/agents/llm/sessions/llm-continuation.types';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const CODEX_ACCESS: LlmContinuationAccess = {
    provider: 'codex',
    model: 'gpt-test',
    runtimeMode: 'cli',
    principalUserId: 'principal',
    credentialOwnerUserId: 'owner',
    teamId: 'team',
    credentialSource: 'personal',
    credentialFingerprint: DIGEST,
    bindingDigest: null,
    compatibilityDigest: DIGEST,
};
const CLAUDE_ACCESS: LlmContinuationAccess = {...CODEX_ACCESS, provider: 'claude'};

void test('CLI artifact capture reads only the exact Codex child rollout', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-codex-artifacts-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const sessionDir = path.join(root, '2026', '08', '10');
    await mkdir(path.join(root, 'logs'), {recursive: true});
    await mkdir(sessionDir, {recursive: true});
    const parentPath = path.join(sessionDir, 'rollout-2026-parent-session.jsonl');
    const childPath = path.join(sessionDir, 'rollout-2026-child-session.jsonl');
    await writeFile(parentPath, 'parent-state');
    await writeFile(childPath, 'child-state');
    await writeFile(path.join(root, 'auth.json'), 'secret-auth');
    await writeFile(path.join(root, 'config.toml'), 'secret-config');
    await writeFile(path.join(root, 'logs', 'debug.log'), 'secret-log');

    const fake = createStoreFake();
    const service = new CliSessionArtifactsService(fake.store);
    const continuationId = await service.capture({
        parentId: '019f0000-0000-7000-8000-000000000001',
        usage: 'interactive',
        access: CODEX_ACCESS,
        nativeSessionId: 'child-session',
        agentName: 'developer',
        scopeId: 'scope',
        artifactDir: root,
    });

    assert.equal(continuationId.id, '019f0000-0000-7000-8000-000000000002');
    assert.equal(await readFile(parentPath, 'utf8'), 'parent-state');
    assert.deepEqual(fake.created?.state, {
        kind: 'executor_state',
        nativeSessionId: 'child-session',
        files: [{
            path: '2026/08/10/rollout-2026-child-session.jsonl',
            contentBase64: Buffer.from('child-state').toString('base64'),
            mode: 0o600,
        }],
    });
    const serialized = JSON.stringify(fake.created);
    assert.equal(serialized.includes('secret-auth'), false);
    assert.equal(serialized.includes('secret-config'), false);
    assert.equal(serialized.includes('secret-log'), false);
    assert.equal(serialized.includes('parent-state'), false);
});

void test('CLI artifact capture requires an exact child JSONL and rejects oversized state', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-cli-artifact-limits-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(path.join(root, 'auth.json'), 'not-a-session');
    const service = new CliSessionArtifactsService(createStoreFake().store);
    await assert.rejects(service.capture({
        parentId: null,
        usage: 'interactive',
        access: CODEX_ACCESS,
        nativeSessionId: 'missing-child',
        agentName: 'developer',
        scopeId: null,
        artifactDir: root,
    }), /exact completed session artifact/);

    const sessionDir = path.join(root, '2026', '08', '10');
    await mkdir(sessionDir, {recursive: true});
    await writeFile(
        path.join(sessionDir, 'rollout-2026-large-child.jsonl'),
        Buffer.alloc(8 * 1024 * 1024 + 1),
    );
    await assert.rejects(service.capture({
        parentId: null,
        usage: 'interactive',
        access: CODEX_ACCESS,
        nativeSessionId: 'large-child',
        agentName: 'developer',
        scopeId: null,
        artifactDir: root,
    }), /file-size limit/);
});

void test('CLI artifact capture keeps only the exact Claude project child session', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-claude-artifacts-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const projectCwd = '/workspace/repository';
    const projectDir = path.join(root, '-workspace-repository');
    await mkdir(projectDir, {recursive: true});
    await writeFile(path.join(projectDir, 'native-parent.jsonl'), 'parent');
    await writeFile(path.join(projectDir, 'native-child.jsonl'), 'child');
    await writeFile(path.join(root, 'sprout-api-key'), 'credential');
    const fake = createStoreFake();
    const service = new CliSessionArtifactsService(fake.store);

    await service.capture({
        parentId: '019f0000-0000-7000-8000-000000000001',
        usage: 'interactive',
        access: CLAUDE_ACCESS,
        nativeSessionId: 'native-child',
        agentName: 'developer',
        scopeId: null,
        artifactDir: root,
        projectCwd,
    });

    assert.deepEqual(fake.created?.state.files.map(({path: filePath}) => filePath), [
        '-workspace-repository/native-child.jsonl',
    ]);
    assert.equal(JSON.stringify(fake.created).includes('credential'), false);
    assert.equal(await readFile(path.join(projectDir, 'native-parent.jsonl'), 'utf8'), 'parent');
});

void test('CLI artifact hydration rejects non-session files from persisted state', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-cli-hydrate-security-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const fake = createStoreFake({
        kind: 'executor_state',
        nativeSessionId: 'native-session',
        files: [{
            path: 'auth.json',
            contentBase64: Buffer.from('secret').toString('base64'),
            mode: 0o600,
        }],
    });
    const service = new CliSessionArtifactsService(fake.store);
    await assert.rejects(service.hydrate({
        continuationId: '019f0000-0000-7000-8000-000000000001',
        usage: 'interactive',
        access: CODEX_ACCESS,
        agentName: 'source-agent',
        scopeId: 'source-scope',
        artifactDir: root,
    }), /non-session artifact/);
    const interactiveLoad = fake.loaded as Record<string, unknown>;
    assert.equal(interactiveLoad.agentName, 'source-agent');
    assert.equal(interactiveLoad.scopeId, 'source-scope');

    const claudeFake = createStoreFake({
        kind: 'executor_state',
        nativeSessionId: 'native-session',
        files: [{
            path: 'logs/native-session.jsonl',
            contentBase64: Buffer.from('secret log').toString('base64'),
            mode: 0o600,
        }],
    });
    await assert.rejects(new CliSessionArtifactsService(claudeFake.store).hydrate({
        continuationId: '019f0000-0000-7000-8000-000000000002',
        usage: 'interactive',
        access: CLAUDE_ACCESS,
        agentName: 'source-agent',
        scopeId: null,
        artifactDir: root,
        projectCwd: '/workspace/repository',
    }), /non-session artifact/);
});

void test('CLI artifact hydration keeps cross-agent sources compatible', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-cli-cross-agent-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const fake = createStoreFake({
        kind: 'executor_state',
        nativeSessionId: 'native-session',
        files: [{
            path: '2026/08/10/rollout-2026-native-session.jsonl',
            contentBase64: Buffer.from('persisted-session').toString('base64'),
            mode: 0o600,
        }],
    });
    const service = new CliSessionArtifactsService(fake.store);

    const workflowAccess: LlmContinuationAccess = {...CODEX_ACCESS, bindingDigest: DIGEST};
    const hydrated = await service.hydrate({
        continuationId: '019f0000-0000-7000-8000-000000000001',
        usage: 'workflow',
        access: workflowAccess,
        agentName: 'target-agent',
        scopeId: 'target-scope',
        artifactDir: root,
    });

    assert.deepEqual(hydrated, {nativeSessionId: 'native-session'});
    const loaded = fake.loaded as Record<string, unknown>;
    assert.equal('agentName' in loaded, false);
    assert.equal('scopeId' in loaded, false);
    assert.equal(loaded.access, workflowAccess);
});

function createStoreFake(loadedState?: ExecutorContinuationState): {
    store: LlmContinuationStore;
    loaded: unknown;
    created: {
        parentId: string | null;
        state: ExecutorContinuationState;
    } | null;
} {
    const result: {
        store: LlmContinuationStore;
        loaded: unknown;
        created: {parentId: string | null; state: ExecutorContinuationState} | null;
    } = {store: null as unknown as LlmContinuationStore, loaded: null, created: null};
    result.store = {
        assertReady() {},
        async load(params: unknown) {
            result.loaded = params;
            if (!loadedState) return null;
            return {state: loadedState};
        },
        async create(params: {
            parentId: string | null;
            access: LlmContinuationAccess;
            state: ExecutorContinuationState;
        }) {
            result.created = {parentId: params.parentId, state: params.state};
            return {
                id: '019f0000-0000-7000-8000-000000000002',
                stateDigest: DIGEST,
                usage: 'interactive',
                expiresAt: new Date('2030-01-01T00:00:00.000Z'),
                access: params.access,
            };
        },
    } as unknown as LlmContinuationStore;
    return result;
}
