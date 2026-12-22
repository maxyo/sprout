import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {BenchmarkConfigSchema} from '../src/contracts';
import {
    boundedCommandOutput,
    assertManagedServerImageContract,
    createManagedServerResourceNames,
    createManagedServerCleanup,
    resolveManagedServerEnvironment,
    resolveManagedServerNetworkCreateArguments,
    resolveManagedServerPort,
    resolveManagedServerRunArguments,
} from '../src/docker';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    ModelBindingsSchema,
    assertConfigUsesModelProvider,
    loadModelBindings,
    modelContractFingerprint,
} from '../src/models';
import {BENCHMARK_ROOT} from '../src/paths';
import {createRunFingerprint} from '../src/runner';
import {judgeAgentBundleContract} from '../src/adapter-integrity';

const MODELS = loadModelBindings();

void test('models.json pins every benchmark model and judge effort', () => {
    assert.deepEqual(MODELS, {
        answer: {provider: 'codex', profile: 'smart', model: 'gpt-5.6-sol'},
        judge: {
            provider: 'codex',
            profile: 'smart',
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
        },
        extraction: {provider: 'codex', profile: 'fast', model: 'gpt-5.6-luna'},
        reconciliation: {provider: 'codex', profile: 'balanced', model: 'gpt-5.6-terra'},
        consolidation: {provider: 'codex', profile: 'balanced', model: 'gpt-5.6-terra'},
    });
    assert.throws(() => ModelBindingsSchema.parse({
        ...MODELS,
        judge: {
            provider: 'codex',
            profile: 'smart',
            model: 'gpt-5.6-sol',
        },
    }), /reasoningEffort/u);
    assert.match(
        fs.readFileSync(path.join(BENCHMARK_ROOT, 'agents', 'longmemeval-judge.yaml'), 'utf8'),
        /llm:\s*\n\s+profile: smart\s*\n\s+reasoningEffort: high/u,
    );
});

void test('managed environment is derived from models.json and pins FTS-only retrieval', () => {
    const custom = {
        ...MODELS,
        extraction: {...MODELS.extraction, model: 'extract-from-manifest'},
        reconciliation: {...MODELS.reconciliation, model: 'reconcile-from-manifest'},
        consolidation: {...MODELS.consolidation, model: 'consolidate-from-manifest'},
    };
    const encryptionKey = Buffer.alloc(32, 7).toString('base64');
    const env = resolveManagedServerEnvironment(4311, custom, encryptionKey);
    assert.equal(env.INTEGRATION_ENCRYPTION_KEY, encryptionKey);
    assert.equal(env.APP_HTTP_PORT, '4310');
    assert.equal(env.LONGMEMEVAL_PROXY_PORT, '4311');
    assert.equal(env.LONGMEMEVAL_CONTROL_TOKEN_FILE, '/benchmark-state/control-token');
    assert.equal(env.MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI, 'extract-from-manifest');
    assert.equal(env.MEMORY_FORMATION_RECONCILE_MODEL_OPENAI, 'reconcile-from-manifest');
    assert.equal(env.MEMORY_FORMATION_CONSOLIDATION_MODEL_OPENAI, 'consolidate-from-manifest');
    assert.equal(env.MEMORY_VECTOR_ENABLED, 'false');
    assert.equal(env.MEMORY_EMBEDDING_ENABLED, 'false');
    assert.deepEqual(LONGMEM_RETRIEVAL_CONTRACT, {
        profile: 'fts',
        vectorEnabled: false,
        embeddingEnabled: false,
    });
});

void test('managed server publishes its bridge port only on IPv4 loopback', () => {
    const options = {
        imageId: `sha256:${'a'.repeat(64)}`,
        runId: 'ab12cd34-1111-4222-8333-123456789abc',
        nonce: 'd'.repeat(64),
        name: 'sprout-longmemeval-test',
        networkName: 'sprout-longmemeval-net-ab12cd34111142228333123456789abc',
        port: 4321,
        stateDirectory: '/repo/benchmarks/longmemeval/.state/managed-test',
        models: MODELS,
    } as const;
    const args = resolveManagedServerRunArguments(options);
    const secondArgs = resolveManagedServerRunArguments(options);
    const valuesFor = (flag: string): string[] => args.flatMap((value, index) => (
        value === flag && args[index + 1] !== undefined ? [args[index + 1]] : []
    ));
    const encryptionKey = encryptionKeyFromArguments(args);
    const secondEncryptionKey = encryptionKeyFromArguments(secondArgs);

    assert.equal(args.filter((value) => value === '--rm').length, 1);
    assert.deepEqual(
        valuesFor('--network'),
        ['sprout-longmemeval-net-ab12cd34111142228333123456789abc'],
    );
    assert.deepEqual(valuesFor('--publish'), ['127.0.0.1:4321:4311']);
    assert.equal(args.some((value) => value === 'host' || value.startsWith('0.0.0.0:')), false);
    assert.equal(args.at(-1), options.imageId);
    assert.equal(args.includes('sprout:longmemeval'), false);
    assert.deepEqual(valuesFor('-v'), [
        '/repo/benchmarks/longmemeval/.state/managed-test:/benchmark-state',
    ]);
    assert.equal(args.some((value) => value.includes('/opt/sprout/config.eval.json')), false);
    assert.equal(args.some((value) => /Bearer|Authorization/iu.test(value)), false);
    assert.equal(/^[A-Za-z0-9+/]{43}=$/u.test(encryptionKey), true);
    assert.equal(Buffer.from(encryptionKey, 'base64').byteLength, 32);
    assert.equal(encryptionKey === secondEncryptionKey, false);
});

void test('managed server accepts only an unauthenticated IPv4-loopback HTTP base URL', () => {
    assert.equal(resolveManagedServerPort('http://127.0.0.1:4311'), 4311);
    assert.throws(() => resolveManagedServerPort('http://localhost:4311'), /IPv4[- ]loopback/u);
    assert.throws(() => resolveManagedServerPort('https://127.0.0.1:4311'), /IPv4[- ]loopback/u);
    assert.throws(() => resolveManagedServerPort('http://user@127.0.0.1:4311'), /IPv4[- ]loopback/u);
    assert.throws(() => resolveManagedServerPort('http://127.0.0.1:4311/path'), /IPv4[- ]loopback/u);
    assert.throws(() => resolveManagedServerPort('http://127.0.0.1'), /explicit port/u);
});

void test('managed image contract rejects missing and stale embedded judge bundles', () => {
    const valid = {
        imageId: `sha256:${'a'.repeat(64)}`,
        judgeBundleSha256: judgeAgentBundleContract().sha256,
    };
    assert.doesNotThrow(() => assertManagedServerImageContract(valid));
    assert.throws(
        () => assertManagedServerImageContract({imageId: valid.imageId}),
        /missing a valid embedded judge bundle digest/u,
    );
    assert.throws(
        () => assertManagedServerImageContract({...valid, judgeBundleSha256: 'f'.repeat(64)}),
        /stale judge bundle/u,
    );
});

void test('benchmark configuration rejects external and non-loopback servers', () => {
    const base = {
        dataset: 'oracle',
        server: {
            mode: 'managed',
            baseUrl: 'http://127.0.0.1:4311',
            requestTimeoutMs: 60_000,
            image: 'sprout:longmemeval',
        },
        sprout: {
            agentName: 'assistant',
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
        },
        run: {limit: 1, offset: 0, concurrency: 1},
    } as const;
    assert.equal(BenchmarkConfigSchema.safeParse(base).success, true);
    assert.equal(BenchmarkConfigSchema.safeParse({
        ...base,
        server: {...base.server, mode: 'external'},
    }).success, false);
    assert.equal(BenchmarkConfigSchema.safeParse({
        ...base,
        server: {...base.server, baseUrl: 'https://example.com'},
    }).success, false);
});

void test('managed server creates a dedicated outbound bridge network', () => {
    assert.deepEqual(
        resolveManagedServerNetworkCreateArguments(
            'sprout-longmemeval-net-ab12cd34111142228333123456789abc',
            'ab12cd34-1111-4222-8333-123456789abc',
            'd'.repeat(64),
        ),
        [
            'network', 'create',
            '--driver', 'bridge',
            '--label', 'sprout.longmemeval.managed=true',
            '--label', 'sprout.longmemeval.run=ab12cd34-1111-4222-8333-123456789abc',
            '--label', `sprout.longmemeval.nonce=${'d'.repeat(64)}`,
            'sprout-longmemeval-net-ab12cd34111142228333123456789abc',
        ],
    );
});

void test('managed server resource names isolate concurrent runs', () => {
    const first = createManagedServerResourceNames();
    const second = createManagedServerResourceNames();

    assert.equal(/^[a-f0-9-]{36}$/u.test(first.runId), true);
    assert.equal(/^[a-f0-9]{64}$/u.test(first.nonce), true);
    assert.equal(/^sprout-longmemeval-[a-f0-9]{32}$/u.test(first.containerName), true);
    assert.equal(/^sprout-longmemeval-net-[a-f0-9]{32}$/u.test(first.networkName), true);
    assert.equal(first.containerName === second.containerName, false);
    assert.equal(first.networkName === second.networkName, false);
    assert.equal(first.nonce === second.nonce, false);
});

void test('managed server abort cleanup removes container, network, and state exactly once', async () => {
    const steps: string[] = [];
    const controller = new AbortController();
    const cleanup = createManagedServerCleanup({
        removeContainer: async (id) => { steps.push(`container:${id}`); },
        removeNetwork: async (id) => { steps.push(`network:${id}`); },
        removeStateDirectory: () => { steps.push('state'); },
    });
    cleanup.claimNetwork('b'.repeat(64));
    cleanup.claimContainer('c'.repeat(64));
    cleanup.bindAbort(controller.signal);

    controller.abort(new Error('test abort'));
    await cleanup.stop();
    await cleanup.stop();

    assert.deepEqual(steps, [
        `container:${'c'.repeat(64)}`,
        `network:${'b'.repeat(64)}`,
        'state',
    ]);
});

void test('managed server cleanup retains state until container absence is verified and can retry', async () => {
    const steps: string[] = [];
    let containerAttempts = 0;
    const cleanup = createManagedServerCleanup({
        removeContainer: async () => {
            steps.push('container');
            containerAttempts += 1;
            if (containerAttempts === 1) throw new Error('absence unverified');
        },
        removeNetwork: async () => { steps.push('network'); },
        removeStateDirectory: () => { steps.push('state'); },
    });
    cleanup.claimNetwork('b'.repeat(64));
    cleanup.claimContainer('c'.repeat(64));

    await assert.rejects(cleanup.stop(), /absence unverified/u);
    assert.deepEqual(steps, ['container']);
    await cleanup.stop();
    await cleanup.stop();

    assert.deepEqual(steps, ['container', 'container', 'network', 'state']);
});

void test('managed server cleanup never removes unclaimed Docker resources', async () => {
    const steps: string[] = [];
    const cleanup = createManagedServerCleanup({
        removeContainer: async () => { steps.push('container'); },
        removeNetwork: async () => { steps.push('network'); },
        removeStateDirectory: () => { steps.push('state'); },
    });

    await cleanup.stop();

    assert.deepEqual(steps, ['state']);
});

void test('bounded managed commands abort without exposing the signal reason or argv', async () => {
    const secret = 'do-not-echo-this-secret';
    const controller = new AbortController();
    const running = boundedCommandOutput(
        process.execPath,
        ['-e', 'setInterval(() => undefined, 1000)', secret],
        5_000,
        'managed image existence check',
        undefined,
        controller.signal,
    );

    controller.abort(new Error(secret));
    await assert.rejects(running, (error: unknown) => {
        assert.equal(error instanceof Error, true);
        if (!(error instanceof Error)) return false;
        assert.equal(error.message.includes(secret), false);
        return /managed image existence check was aborted/u.test(error.message);
    });
});

void test('run fingerprint changes with every role in the full model contract', () => {
    const base = fingerprint(MODELS);
    for (const role of Object.keys(MODELS) as Array<keyof typeof MODELS>) {
        const changed = {
            ...MODELS,
            [role]: {...MODELS[role], model: `${MODELS[role].model}-changed`},
        };
        assert.notEqual(fingerprint(ModelBindingsSchema.parse(changed)), base, role);
    }
    assert.equal(modelContractFingerprint(loadModelBindings()), modelContractFingerprint(MODELS));
});

void test('run fingerprint binds immutable image, judge, subject adapter, and campaign inputs', () => {
    const base = fingerprint(MODELS);
    assert.notEqual(fingerprint(MODELS, {runtimeImageId: `sha256:${'f'.repeat(64)}`}), base);
    assert.notEqual(fingerprint(MODELS, {judgeBundleSha256: 'e'.repeat(64)}), base);
    assert.notEqual(fingerprint(MODELS, {subjectAdapterSha256: 'f'.repeat(64)}), base);
    assert.notEqual(fingerprint(MODELS, {campaignInputSha256: '1'.repeat(64)}), base);
});

void test('benchmark config provider must match the model manifest', () => {
    assert.doesNotThrow(() => assertConfigUsesModelProvider('codex', MODELS));
    assert.throws(
        () => assertConfigUsesModelProvider('claude', MODELS),
        /does not match models\.json/u,
    );
});

function fingerprint(
    models: typeof MODELS,
    overrides: Readonly<{
        runtimeImageId?: string;
        judgeBundleSha256?: string;
        subjectAdapterSha256?: string;
        campaignInputSha256?: string;
    }> = {},
): string {
    return createRunFingerprint({
        datasetName: 'oracle',
        datasetSha256: 'a'.repeat(64),
        config: BenchmarkConfigSchema.parse({
            dataset: 'oracle',
            server: {
                mode: 'managed',
                baseUrl: 'http://127.0.0.1:4311',
                requestTimeoutMs: 60_000,
                image: 'sprout:longmemeval',
            },
            sprout: {
                agentName: 'assistant',
                provider: 'codex',
                runtimeMode: 'configured',
                credentialKind: 'openai_api_key',
            },
            run: {limit: 1, offset: 0, concurrency: 1},
        }),
        runtimeImageId: overrides.runtimeImageId ?? `sha256:${'b'.repeat(64)}`,
        judgeBundleSha256: overrides.judgeBundleSha256 ?? 'c'.repeat(64),
        subjectAdapterSha256: overrides.subjectAdapterSha256 ?? 'd'.repeat(64),
        campaignInputSha256: overrides.campaignInputSha256 ?? null,
        upstreamCommit: 'upstream',
        selectedQuestionIds: ['question'],
        selectionStrategy: 'deterministic_stratified',
        models,
    });
}

function encryptionKeyFromArguments(args: readonly string[]): string {
    const prefix = 'INTEGRATION_ENCRYPTION_KEY=';
    const assignments = args.filter((value) => value.startsWith(prefix));
    assert.equal(assignments.length, 1, 'managed server must receive exactly one encryption key');
    const assignment = assignments[0];
    if (assignment === undefined) throw new Error('managed server encryption key is missing');
    return assignment.slice(prefix.length);
}
