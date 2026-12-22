import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    buildEvalCredentialSeedRequests,
    evaluateEvalFixturePreflight,
    resolveEvalContainerImageSelection,
    runEvalSuiteSetup,
    runEvalFixtureSetup,
    type EvalFixturePreflightInput,
} from './fixture';
import {
    ReportCollector,
    buildFixtureSetupFailureCellResult,
} from '../runner/report';

const READY_PREFLIGHT: EvalFixturePreflightInput = {
    evalRunEnabled: true,
    dockerAvailable: true,
    requiredProviders: ['codex', 'claude'],
    requireAllProviders: true,
    runtimeMode: 'configured',
    availableProviders: ['codex', 'claude'],
    hostPort: 4310,
    runTimeoutMs: 360_000,
    rebuildImage: true,
    rebuildWorkerImage: true,
    allowParallel: false,
    hostPortExplicit: false,
    runMarker: null,
    imageAvailable: true,
    workerImageAvailable: true,
    buildNetwork: 'host',
    baseImage: 'node:22-bookworm-slim',
    npmRegistry: 'https://registry.npmjs.org/',
    workerImage: 'sprout-worker:eval',
    dockerSocketPath: '/var/run/docker.sock',
    dockerSocketAvailable: true,
    dockerBridgeNetwork: 'bridge',
};

void test('eval fixture seeds each available provider exactly once with its API key', () => {
    assert.deepEqual(buildEvalCredentialSeedRequests(
        'agent',
        {credentialKind: 'openai_api_key', accessToken: 'sk-codex-key'},
        {credentialKind: 'anthropic_api_key', accessToken: 'sk-ant-api03-claude-key'},
    ), [
        {
            provider: 'codex',
            runtimeMode: 'agent',
            credentialKind: 'openai_api_key',
            accessToken: 'sk-codex-key',
        },
        {
            provider: 'claude',
            runtimeMode: 'agent',
            credentialKind: 'anthropic_api_key',
            accessToken: 'sk-ant-api03-claude-key',
        },
    ]);
});

void test('eval fixture stops the active container when credential setup fails', async () => {
    const setupError = new Error('credential seed failed');
    let cleanupCalls = 0;

    await assert.rejects(
        runEvalFixtureSetup(
            async () => {
                throw setupError;
            },
            async () => {
                cleanupCalls += 1;
            },
        ),
        (error: unknown) => error === setupError,
    );
    assert.equal(cleanupCalls, 1);
});

void test('eval suite setup reports selected-cell failures before rethrowing TAP error', async () => {
    const setupError = new Error('eval image build failed');
    const collector = new ReportCollector(
        {cases: null, agents: null, providers: null, suites: null, includePending: false},
        'agent',
    );
    const selectedCells = [
        {
            caseId: 'case-a',
            subject: {kind: 'agent', name: 'agent-a'} as const,
            provider: 'codex' as const,
        },
        {
            caseId: 'case-b',
            subject: {kind: 'workflow', name: 'workflow-b'} as const,
            provider: 'claude' as const,
        },
    ];

    await assert.rejects(
        runEvalSuiteSetup(
            async () => {
                throw setupError;
            },
            (error) => {
                for (const cell of selectedCells) {
                    collector.record(buildFixtureSetupFailureCellResult({
                        ...cell,
                        passThreshold: 0,
                        requestedRuntimeMode: 'agent',
                        error,
                    }));
                }
            },
        ),
        (error: unknown) => error === setupError,
    );
    const report = collector.build({});
    assert.deepEqual(report.totals, {cells: 2, passed: 0, failed: 2, skipped: 0});
    assert.deepEqual(
        report.cells.map((cell) => ({
            caseId: cell.caseId,
            status: cell.status,
            passThreshold: cell.passThreshold,
            runIds: cell.trials[0]?.runIds,
        })),
        [
            {caseId: 'case-a', status: 'failed', passThreshold: 0, runIds: []},
            {caseId: 'case-b', status: 'failed', passThreshold: 0, runIds: []},
        ],
    );

    const callbackError = new Error('report callback failed');
    await assert.rejects(
        runEvalSuiteSetup(
            async () => {
                throw setupError;
            },
            () => {
                throw callbackError;
            },
        ),
        (error: unknown) => error === setupError,
    );

    let successCallbackCalls = 0;
    await runEvalSuiteSetup(
        async () => undefined,
        () => {
            successCallbackCalls += 1;
        },
    );
    assert.equal(successCallbackCalls, 0);
});

void test('eval fixture reports setup and cleanup failures together', async () => {
    await assert.rejects(
        runEvalFixtureSetup(
            async () => {
                throw new Error('credential seed failed');
            },
            async () => {
                throw new Error('container stop failed');
            },
        ),
        /eval fixture setup failed: credential seed failed\neval fixture cleanup failed: container stop failed/u,
    );
});

void test('eval preflight keeps regular test runs as an explicit opt-in skip', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({
            ...READY_PREFLIGHT,
            evalRunEnabled: false,
            dockerAvailable: false,
            availableProviders: [],
        }),
        {
            status: 'skip',
            reason: 'set SPROUT_EVAL_RUN=1 to opt into the docker eval suite (npm run test:eval does this)',
        },
    );
});

void test('eval preflight requires every credential only in strict provider mode', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({...READY_PREFLIGHT, availableProviders: ['codex']}),
        {
            status: 'error',
            reason: 'credentials unavailable for required provider(s): claude; set ANTHROPIC_API_KEY',
        },
    );
    assert.deepEqual(
        evaluateEvalFixturePreflight({
            ...READY_PREFLIGHT,
            requireAllProviders: false,
            availableProviders: ['codex'],
        }),
        {
            status: 'ready',
        },
    );
});

void test('eval preflight never reports ready when no selected provider can run', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({
            ...READY_PREFLIGHT,
            requireAllProviders: false,
            availableProviders: [],
        }),
        {
            status: 'error',
            reason: 'credentials unavailable for all required providers: codex, claude; '
                + 'set OPENAI_API_KEY and ANTHROPIC_API_KEY',
        },
    );
});

void test('eval preflight reports invalid EVAL_REQUIRE_ALL_PROVIDERS values', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({...READY_PREFLIGHT, requireAllProviders: null}),
        {
            status: 'error',
            reason: 'EVAL_REQUIRE_ALL_PROVIDERS must be "true" or "false"',
        },
    );
});

void test('eval preflight rejects an invalid runtime mode before infrastructure startup', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({...READY_PREFLIGHT, runtimeMode: null}),
        {
            status: 'error',
            reason: 'EVAL_RUNTIME_MODE must be exactly "configured" or "agent"',
        },
    );
});

void test('eval preflight accepts credentials for only the selected provider', () => {
    assert.deepEqual(evaluateEvalFixturePreflight({
        ...READY_PREFLIGHT,
        requiredProviders: ['codex'],
        availableProviders: ['codex'],
    }), {status: 'ready'});
    assert.deepEqual(evaluateEvalFixturePreflight({
        ...READY_PREFLIGHT,
        requiredProviders: ['claude'],
        availableProviders: ['claude'],
    }), {status: 'ready'});
});

void test('eval preflight treats infrastructure and configuration problems as errors', () => {
    assert.deepEqual(
        evaluateEvalFixturePreflight({...READY_PREFLIGHT, dockerAvailable: false}),
        {status: 'error', reason: 'docker binary not on PATH'},
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, hostPort: 4310.5}),
        /EVAL_HOST_PORT must be a positive integer/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, runTimeoutMs: Number.NaN}),
        /EVAL_RUN_TIMEOUT_MS must be a positive integer/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, rebuildImage: null}),
        /EVAL_REBUILD_IMAGE must be "true" or "false"/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, rebuildWorkerImage: null}),
        /EVAL_REBUILD_WORKER_IMAGE must be "true" or "false"/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, allowParallel: null}),
        /EVAL_ALLOW_PARALLEL must be "true" or "false"/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, dockerSocketAvailable: false}),
        /eval docker socket not found/,
    );
    assert.match(
        preflightError({...READY_PREFLIGHT, dockerBridgeNetwork: ''}),
        /EVAL_DOCKER_BRIDGE_NETWORK must not be empty/,
    );
});

void test('parallel eval preflight requires isolated lanes and prebuilt images', () => {
    const parallel = {
        ...READY_PREFLIGHT,
        rebuildImage: false,
        rebuildWorkerImage: false,
        allowParallel: true,
        hostPortExplicit: true,
        runMarker: 'lane-1',
    } satisfies EvalFixturePreflightInput;

    assert.deepEqual(evaluateEvalFixturePreflight(parallel), {status: 'ready'});
    assert.match(
        preflightError({...parallel, hostPortExplicit: false}),
        /explicit unique EVAL_HOST_PORT/u,
    );
    assert.match(
        preflightError({...parallel, runMarker: null}),
        /valid unique EVAL_RUN_MARKER/u,
    );
    assert.match(
        preflightError({...parallel, rebuildWorkerImage: true}),
        /EVAL_REBUILD_IMAGE=false and EVAL_REBUILD_WORKER_IMAGE=false/u,
    );
    assert.match(
        preflightError({...parallel, imageAvailable: false}),
        /requires prebuilt EVAL_DOCKER_IMAGE and EVAL_WORKER_DOCKER_IMAGE tags/u,
    );
    assert.match(
        preflightError({...parallel, workerImageAvailable: false}),
        /requires prebuilt EVAL_DOCKER_IMAGE and EVAL_WORKER_DOCKER_IMAGE tags/u,
    );
});

void test('parallel eval pins both container image references and provenance to captured IDs', () => {
    assert.deepEqual(resolveEvalContainerImageSelection({
        allowParallel: true,
        image: 'sprout:eval',
        workerImage: 'sprout-worker:eval',
        capturedImageId: 'sha256:app-image',
        capturedWorkerImageId: 'sha256:worker-image',
    }), {
        imageRef: 'sha256:app-image',
        workerImageRef: 'sha256:worker-image',
        imageId: 'sha256:app-image',
        workerImageId: 'sha256:worker-image',
    });
    assert.deepEqual(resolveEvalContainerImageSelection({
        allowParallel: false,
        image: 'sprout:eval',
        workerImage: 'sprout-worker:eval',
        capturedImageId: null,
        capturedWorkerImageId: null,
    }), {
        imageRef: 'sprout:eval',
        workerImageRef: 'sprout-worker:eval',
        imageId: null,
        workerImageId: null,
    });
    assert.throws(
        () => resolveEvalContainerImageSelection({
            allowParallel: true,
            image: 'sprout:eval',
            workerImage: 'sprout-worker:eval',
            capturedImageId: 'sha256:app-image',
            capturedWorkerImageId: null,
        }),
        /requires captured immutable app and worker image IDs/u,
    );
});

void test('eval preflight accepts a complete strict configuration', () => {
    assert.deepEqual(evaluateEvalFixturePreflight(READY_PREFLIGHT), {status: 'ready'});
});

function preflightError(input: EvalFixturePreflightInput): string {
    const result = evaluateEvalFixturePreflight(input);
    assert.equal(result.status, 'error');
    return result.reason;
}
