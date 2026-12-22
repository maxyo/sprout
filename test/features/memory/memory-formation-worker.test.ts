import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import {
    MemoryFormationPermanentError,
    type MemoryFormationCuratorService,
    type MemoryFormationCuratorResult,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    MemoryFormationFenceError,
    type MemoryFormationJobRepository,
} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {MemoryFormationMetricsService} from '../../../src/features/memory/formation/memory-formation-metrics.service';
import {
    MemoryFormationTimeoutError,
    MemoryFormationWorkerService,
} from '../../../src/features/memory/formation/memory-formation-worker.service';
import {
    MemoryFormationReconcilerService,
    type MemoryFormationReconcileResult,
} from '../../../src/features/memory/formation/memory-formation-reconciler.service';
import type {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import type {
    MemoryFormationPublication,
    MemoryFormationPublisherService,
} from '../../../src/features/memory/formation/memory-formation-publisher.service';
import {
    MEMORY_CURATOR_VERSION,
    type ClaimedMemoryFormationJob,
    type MemoryFormationJob,
    type MemoryFormationLease,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {
    parseMemoryFormationPublicationPlan,
    parseMemoryFormationPublicationReceipt,
    serializeMemoryFormationPublicationPlan,
    serializeMemoryFormationPublicationReceipt,
    type MemoryFormationExecutionPlan,
    type MemoryFormationPublicationPlan,
    type MemoryFormationPublicationReceipt,
} from '../../../src/features/memory/formation/memory-formation-publication';
import {
    parseCuratorOutput,
} from '../../../src/features/memory/formation/memory-formation-candidates';
import {
    attachMemoryFormationFailedModelUsage,
    memoryFormationFailedModelError,
    memoryFormationFailedModelUsage,
    MemoryFormationModelOutputError,
} from '../../../src/features/memory/formation/memory-formation-model-output';
import {
    attachCuratorValidationIssues,
} from '../../../src/features/memory/formation/memory-formation-curator-repair';
import {
    readMemoryFormationTelemetry,
    resetMemoryRunTelemetry,
} from '../../../src/features/memory/telemetry/memory-run-telemetry';
import {
    emptyMemoryFormationPhaseAudit,
    settleMemoryFormationPhase,
    startMemoryFormationPhase,
    type MemoryFormationPhaseAudit,
    type MemoryFormationPhaseSettlementInput,
    type MemoryFormationPhaseStartInput,
    type MemoryFormationPhaseTelemetry,
} from '../../../src/features/memory/formation/memory-formation-phase-telemetry';

void test('worker atomically stages terminal candidate JSON without a publication dependency', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curatorResult: MemoryFormationCuratorResult = {
        candidatesJson: '{"candidates":[{"ref":"preference"}]}',
        candidateCount: 1,
        droppedCandidateCount: 0,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: null,
        tokenUsageComplete: false,
    };
    const curator = new FakeCurator(curatorResult);
    const statuses: string[] = [];
    const worker = createWorker(jobs, curator, statuses);

    assert.deepEqual(await worker.pollOnce(new Date('2026-08-10T00:00:00.000Z')), {
        claimed: 1,
        completed: 1,
        failed: 0,
    });
    assert.deepEqual(jobs.completed, [{
        lease: claimed.lease,
        completion: {
            candidatesJson: '{"candidates":[{"ref":"preference"}]}',
            // `shadow` stages the extraction and stops: no decisions, no
            // publication count, nothing written to the graph.
            decisionsJson: null,
            publishedEntryCount: null,
        },
    }]);
    assert.equal(jobs.failures.length, 0);
    assert.deepEqual(statuses, ['completed']);
});

void test('worker reissues a stale curator job without executing a model', async () => {
    const current = claimedJob();
    const claimed = {
        ...current,
        job: {...current.job, curatorVersion: 'memory-curator-stale'},
    };
    const jobs = new FakeJobs([claimed]);
    const currentDigest = `sha256:${'f'.repeat(64)}`;
    const curator = new FakeCurator(
        new Error('stale jobs must not execute'),
        currentDigest,
    );
    const statuses: string[] = [];

    assert.deepEqual(
        await createWorker(jobs, curator, statuses).pollOnce(current.job.availableAt),
        {claimed: 1, completed: 0, failed: 1},
    );
    assert.equal(curator.calls, 0);
    assert.deepEqual(statuses, ['retry']);
    assert.equal(jobs.failures.length, 0);
    assert.deepEqual(jobs.reissues, [{
        lease: claimed.lease,
        input: {
            curatorVersion: MEMORY_CURATOR_VERSION,
            memoryDefinitionDigest: currentDigest,
        },
    }]);
});

void test('worker retries ordinary and timeout failures but permanently fails definition drift', async () => {
    for (const scenario of [
        {
            error: new Error('temporary provider error'),
            expectedCode: 'Error',
            expectedDetail: 'temporary provider error',
            retryable: true,
            settlement: 'deferred' as const,
            metric: 'retry',
        },
        {
            error: new MemoryFormationTimeoutError(),
            expectedCode: 'memory_formation_timeout',
            expectedDetail: new MemoryFormationTimeoutError().message,
            retryable: true,
            settlement: 'deferred' as const,
            metric: 'retry',
        },
        {
            error: new MemoryFormationPermanentError(
                'memory_definition_changed',
                'Definitions changed.',
            ),
            expectedCode: 'memory_definition_changed',
            expectedDetail: 'Definitions changed.',
            retryable: false,
            settlement: 'failed' as const,
            metric: 'failed',
        },
    ]) {
        const claimed = claimedJob();
        const jobs = new FakeJobs([claimed]);
        jobs.failStatus = scenario.settlement;
        const curator = new FakeCurator(scenario.error);
        const statuses: string[] = [];

        const outcome = await createWorker(jobs, curator, statuses)
            .pollOnce(new Date('2026-08-10T00:00:00.000Z'));

        assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
        assert.equal(jobs.completed.length, 0);
        assert.equal(jobs.failures.length, 1);
        // The message carries the detail, not just the code: for an ordinary Error the code
        // is the class name, and a row reading `failed (Error).` tells the operator nothing
        // about which of five attempts hit what.
        assert.deepEqual(jobs.failures[0]?.error, {
            code: scenario.expectedCode,
            message: `Memory formation attempt failed (${scenario.expectedCode}): ${scenario.expectedDetail}`,
            retryable: scenario.retryable,
        });
        assert.deepEqual(statuses, [scenario.metric]);
    }
});

void test('durable formation failures never retain malformed model-output excerpts', async () => {
    const opaqueToken = 'opaque-access-value-123456';
    let parseError: Error | null = null;
    try {
        parseCuratorOutput(opaqueToken);
    } catch (error) {
        parseError = error instanceof Error ? error : new Error('Unexpected non-Error failure.');
    }
    assert.ok(parseError !== null);

    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const outcome = await createWorker(jobs, new FakeCurator(parseError), [])
        .pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
    assert.equal(jobs.failures.length, 1);
    assert.deepEqual(jobs.failures[0]?.error, {
        code: 'memory_formation_curator_output_invalid',
        message: 'Memory formation attempt failed (memory_formation_curator_output_invalid): '
            + 'Memory curator output was invalid.',
        retryable: true,
    });
    assert.doesNotMatch(JSON.stringify(jobs.failures), /opaque-access|opaque-acc/u);
    assert.equal(jobs.phaseEntries.length, 1);
    assert.equal(jobs.phaseEntries[0]?.status, 'failed');
    assert.equal(
        jobs.phaseEntries[0]?.errorCode,
        'memory_formation_curator_output_invalid',
    );
    assert.doesNotMatch(
        JSON.stringify(jobs.phaseEntries),
        /opaque-access|errorMessage|rawUsage|rawOutput|modelOutput|promptText/u,
    );
});

void test('worker persists and logs only bounded curator schema coordinates', async () => {
    const opaqueValue = 'source-and-model-secret-6c95';
    const outputError = attachCuratorValidationIssues(
        new MemoryFormationModelOutputError('curator', 'invalid'),
        [
            {
                path: '$.candidates[0].dataJson',
                code: 'schema_invalid_type',
                expected: 'the declared field type',
            },
            {
                path: `$.${opaqueValue}`,
                code: opaqueValue,
                expected: opaqueValue,
            },
        ],
    );
    const failure = attachMemoryFormationFailedModelUsage(
        outputError,
        'curator',
        {inputTokens: 17, cachedInputTokens: 2, outputTokens: 4, totalTokens: 21},
        true,
        1,
        0,
        true,
    );
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const statuses: string[] = [];
    const measurements: string[] = [];
    const warnings: string[] = [];
    const worker = createWorker(
        jobs,
        new FakeCurator(failure),
        statuses,
        undefined,
        measurements,
    );
    Object.defineProperty(worker, 'logger', {
        value: {
            warn: (message: unknown) => warnings.push(String(message)),
        },
    });

    assert.deepEqual(await worker.pollOnce(claimed.job.availableAt), {
        claimed: 1,
        completed: 0,
        failed: 1,
    });
    assert.deepEqual(statuses, ['retry']);
    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:2',
        'extraction:input:17',
        'extraction:output:4',
    ]);
    const persisted = jobs.failures[0]?.error;
    assert.ok(persisted);
    assert.equal(persisted.code, 'memory_formation_curator_output_invalid');
    assert.equal(persisted.retryable, true);
    assert.match(persisted.message, /validationIssues=\[/u);
    assert.match(persisted.message, /"path":"\$\.candidates\[0\]\.dataJson"/u);
    assert.match(persisted.message, /"code":"schema_invalid_type"/u);
    assert.match(persisted.message, /"expected":"the declared field type"/u);
    assert.match(persisted.message, /"code":"canonical_contract_invalid"/u);
    assert.equal(jobs.phaseEntries[0]?.validationIssues?.[0]?.path, '$.candidates[0].dataJson');
    assert.doesNotMatch(JSON.stringify(jobs.phaseEntries[0]?.validationIssues), new RegExp(opaqueValue, 'u'));
    assert.ok(persisted.message.length <= 2_000);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /validationIssues=\[/u);
    assert.doesNotMatch(JSON.stringify({persisted, warnings}), new RegExp(opaqueValue, 'u'));
});

void test('worker records failed curator usage exactly once before durable settlement', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const error = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('curator', 'invalid'),
        'curator',
        {
            inputTokens: 21,
            cachedInputTokens: 5,
            outputTokens: 8,
            totalTokens: 29,
        },
        true,
        1,
        0,
        true,
    );
    const measurements: string[] = [];

    const outcome = await createWorker(
        jobs,
        new FakeCurator(error),
        [],
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    ).pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:5',
        'extraction:input:21',
        'extraction:output:8',
    ]);
});

void test('worker exposes incomplete failed-call accounting without inventing missing counts', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const failure = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('curator', 'provider_failed'),
        'curator',
        {inputTokens: 8, cachedInputTokens: null, outputTokens: 2},
        false,
        1,
        0,
        true,
    );
    const measurements: string[] = [];

    await createWorker(
        jobs,
        new FakeCurator(failure),
        [],
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    ).pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(measurements.sort(), [
        'extraction:incomplete:1',
        'extraction:input:8',
        'extraction:output:2',
    ]);
    assert.deepEqual(readMemoryFormationTelemetry(claimed.job.sourceRunId).phases[0], {
        phase: 'extraction',
        provider: 'openai',
        model: claimed.job.extractionModel,
        tokens: {input: 8, cachedInput: null, output: 2},
        tokenUsageComplete: false,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: readMemoryFormationTelemetry(claimed.job.sourceRunId).phases[0]?.durationMs,
    });
});

void test('worker reports a hook-observed preflight failure as an exact zero', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const failure = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('curator', 'provider_failed'),
        'curator',
        null,
        true,
        0,
        0,
        true,
    );
    const measurements: string[] = [];

    await createWorker(
        jobs,
        new FakeCurator(failure),
        [],
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    ).pollOnce(claimed.job.availableAt);

    assert.deepEqual(measurements, []);
    const phase = readMemoryFormationTelemetry(claimed.job.sourceRunId).phases[0];
    assert.ok(phase);
    assert.deepEqual(phase, {
        phase: 'extraction',
        provider: claimed.job.source.provider,
        model: claimed.job.extractionModel,
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 0,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: phase.durationMs,
    });
});

void test('worker records failed reconciliation usage once with the effective model', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const base = claimedJob();
    const claimed: ClaimedMemoryFormationJob = {
        ...base,
        job: {...base.job, reconcileModel: ''},
    };
    const jobs = new FakeJobs([claimed]);
    const error = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('reconciliation', 'invalid'),
        'reconciliation',
        {
            inputTokens: 34,
            cachedInputTokens: 7,
            outputTokens: 11,
            totalTokens: 45,
        },
        true,
        1,
        0,
        true,
    );
    const measurements: string[] = [];

    const outcome = await autoWorker(
        jobs,
        new FakeCurator(oneClaimCuratorResult()),
        {reconcile: () => Promise.reject(error)},
        {
            recallExisting: () => Promise.resolve([]),
            preparePublication: () => {
                throw new Error('failed reconciliation must not prepare publication');
            },
            publishPrepared: () => {
                throw new Error('failed reconciliation must not publish');
            },
        },
        [],
        measurements,
    ).pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
    assert.deepEqual(measurements.filter((entry) =>
        entry.startsWith('reconciliation:')
    ).sort(), [
        'reconciliation:cached_input:7',
        'reconciliation:input:34',
        'reconciliation:output:11',
    ]);
    const phases = readMemoryFormationTelemetry(claimed.job.sourceRunId).phases;
    const phase = phases.find((entry) => entry.phase === 'reconciliation');
    assert.ok(phase);
    assert.deepEqual(phase, {
        phase: 'reconciliation',
        provider: 'openai',
        model: claimed.job.source.model,
        tokens: {input: 34, cachedInput: 7, output: 11},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: phase.durationMs,
    });
    assert.ok(phase.durationMs >= 0);
});

void test('usage carriers isolate concurrent failures that share one abort reason', async () => {
    const sharedAbort = new Error('shared shutdown reason');
    const [first, second] = await Promise.all([
        Promise.resolve().then(() => attachMemoryFormationFailedModelUsage(
            sharedAbort,
            'curator',
            {inputTokens: 11, cachedInputTokens: 0, outputTokens: 3},
            true,
            1,
            0,
            true,
        )),
        Promise.resolve().then(() => attachMemoryFormationFailedModelUsage(
            sharedAbort,
            'reconciliation',
            {inputTokens: 19, cachedInputTokens: 2, outputTokens: 5},
            true,
            1,
            0,
            true,
        )),
    ]);

    assert.notEqual(first, second);
    assert.equal(memoryFormationFailedModelError(first), sharedAbort);
    assert.equal(memoryFormationFailedModelError(second), sharedAbort);
    assert.equal(memoryFormationFailedModelUsage(sharedAbort), null);
    assert.equal(memoryFormationFailedModelUsage(first)?.tokenUsage?.inputTokens, 11);
    assert.equal(memoryFormationFailedModelUsage(second)?.tokenUsage?.inputTokens, 19);
});

void test('worker records attached usage before returning a direct fence', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const failure = attachMemoryFormationFailedModelUsage(
        new MemoryFormationFenceError(claimed.job.id),
        'curator',
        {inputTokens: 12, cachedInputTokens: 1, outputTokens: 4},
        true,
        1,
        0,
        true,
    );
    const measurements: string[] = [];
    const statuses: string[] = [];

    const outcome = await createWorker(
        jobs,
        new FakeCurator(failure),
        statuses,
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    ).pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
    assert.deepEqual(statuses, ['fenced']);
    assert.equal(jobs.failures.length, 0);
    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:1',
        'extraction:input:12',
        'extraction:output:4',
    ]);
});

void test('worker records attached usage once when failure settlement loses its fence', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    jobs.failError = new MemoryFormationFenceError(claimed.job.id);
    const failure = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('curator', 'invalid'),
        'curator',
        {inputTokens: 14, cachedInputTokens: 2, outputTokens: 6},
        true,
        1,
        0,
        true,
    );
    const measurements: string[] = [];

    const outcome = await createWorker(
        jobs,
        new FakeCurator(failure),
        [],
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    ).pollOnce(new Date('2026-08-10T00:00:00.000Z'));

    assert.deepEqual(outcome, {claimed: 1, completed: 0, failed: 1});
    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:2',
        'extraction:input:14',
        'extraction:output:6',
    ]);
});

void test('worker preserves failed-call usage when phase settlement storage fails', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const settlementError = new Error('settlement unavailable');
    jobs.settlePhaseError = settlementError;
    const failure = attachMemoryFormationFailedModelUsage(
        new MemoryFormationModelOutputError('curator', 'invalid'),
        'curator',
        {inputTokens: 15, cachedInputTokens: 3, outputTokens: 7},
        true,
        1,
        0,
        true,
    );
    const measurements: string[] = [];
    const worker = createWorker(
        jobs,
        new FakeCurator(failure),
        [],
        {memoryEnabled: true, mode: 'shadow'},
        measurements,
    );

    assert.deepEqual(
        await worker.pollOnce(new Date('2026-08-10T00:00:00.000Z')),
        {claimed: 1, completed: 0, failed: 1},
    );
    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:3',
        'extraction:input:15',
        'extraction:output:7',
    ]);
    assert.deepEqual(jobs.failures[0]?.phaseSettlement, {
        phase: 'extraction',
        status: 'failed',
        tokens: {input: 15, cachedInput: 3, output: 7},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: 'Error',
    });
    assert.deepEqual(jobs.phaseAudits.get(claimed.job.id)?.phases.map((phase) => ({
        status: phase.status,
        tokens: phase.tokens,
        modelCallCount: phase.modelCallCount,
        modelCallCountComplete: phase.modelCallCountComplete,
    })), [{
        status: 'failed',
        tokens: {input: 15, cachedInput: 3, output: 7},
        modelCallCount: 1,
        modelCallCountComplete: true,
    }]);
});

void test('worker preserves successful-call usage when phase settlement storage fails', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    jobs.settlePhaseError = new Error('settlement unavailable');
    const measurements: string[] = [];

    assert.deepEqual(
        await createWorker(
            jobs,
            new FakeCurator({
                candidatesJson: '{"candidates":[]}',
                candidateCount: 0,
                droppedCandidateCount: 0,
                modelCallCount: 2,
                modelCallCountComplete: true,
                repairCount: 1,
                tokenUsage: {inputTokens: 19, cachedInputTokens: 4, outputTokens: 8},
                tokenUsageComplete: true,
            }),
            [],
            {memoryEnabled: true, mode: 'shadow'},
            measurements,
        ).pollOnce(claimed.job.availableAt),
        {claimed: 1, completed: 0, failed: 1},
    );

    assert.deepEqual(measurements.sort(), [
        'extraction:cached_input:4',
        'extraction:input:19',
        'extraction:output:8',
    ]);
    assert.deepEqual(jobs.failures[0]?.phaseSettlement, {
        phase: 'extraction',
        status: 'failed',
        tokens: {input: 19, cachedInput: 4, output: 8},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        errorCode: 'Error',
    });
    assert.equal(jobs.phaseAudits.get(claimed.job.id)?.phases[0]?.status, 'failed');
});

void test('worker treats a lost completion fence as ownership loss and does not settle failure', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    jobs.completeError = new MemoryFormationFenceError(claimed.job.id);
    const curator = new FakeCurator({
        candidatesJson: '{"candidates":[]}',
        candidateCount: 0,
        droppedCandidateCount: 0,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: null,
        tokenUsageComplete: false,
    });
    const statuses: string[] = [];

    assert.deepEqual(
        await createWorker(jobs, curator, statuses)
            .pollOnce(new Date('2026-08-10T00:00:00.000Z')),
        {claimed: 1, completed: 0, failed: 1},
    );
    assert.equal(jobs.failures.length, 0);
    assert.deepEqual(statuses, ['fenced']);
});

void test('worker does not claim jobs unless both memory and shadow formation are enabled', async () => {
    for (const config of [
        {memoryEnabled: false, mode: 'shadow' as const},
        {memoryEnabled: true, mode: 'off' as const},
    ]) {
        const jobs = new FakeJobs([claimedJob()]);
        const curator = new FakeCurator(new Error('must not run'));
        const worker = createWorker(
            jobs,
            curator,
            [],
            config,
        );

        assert.deepEqual(await worker.pollOnce(), {claimed: 0, completed: 0, failed: 0});
        assert.equal(jobs.claimCalls, 0);
    }
});

class FakeJobs {
    readonly completed: Array<{
        lease: MemoryFormationLease;
        completion: {
            candidatesJson: string;
            decisionsJson: string | null;
            publishedEntryCount: number | null;
        };
    }> = [];
    readonly staged: MemoryFormationPublicationPlan[] = [];
    readonly receipts: MemoryFormationPublicationReceipt[] = [];
    readonly failures: Array<{
        lease: MemoryFormationLease;
        error: {code: string; message: string; retryable: boolean};
        phaseSettlement: MemoryFormationPhaseSettlementInput | undefined;
    }> = [];
    readonly reissues: Array<{
        lease: MemoryFormationLease;
        input: {curatorVersion: string; memoryDefinitionDigest: string};
    }> = [];
    readonly phaseAudits = new Map<string, MemoryFormationPhaseAudit>();
    readonly phaseEntries: MemoryFormationPhaseTelemetry[] = [];
    readonly jobKinds = new Map<string, MemoryFormationJob['jobKind']>();
    failStatus: 'deferred' | 'failed' = 'deferred';
    failError: Error | null = null;
    settlePhaseError: Error | null = null;
    completeError: Error | null = null;
    completeStagedError: Error | null = null;
    recordReceiptError: Error | null = null;
    claimCalls = 0;

    constructor(private claimed: readonly ClaimedMemoryFormationJob[]) {
        for (const {job} of claimed) {
            this.jobKinds.set(job.id, job.jobKind);
            this.phaseAudits.set(
                job.id,
                job.phaseTelemetry ?? emptyMemoryFormationPhaseAudit(),
            );
        }
    }

    async claimBatch(): Promise<readonly ClaimedMemoryFormationJob[]> {
        this.claimCalls += 1;
        const claimed = this.claimed;
        this.claimed = [];
        return claimed;
    }

    async renewLease(lease: MemoryFormationLease): Promise<MemoryFormationLease> {
        return lease;
    }

    async startPhase(
        lease: MemoryFormationLease,
        input: MemoryFormationPhaseStartInput,
        now: Date,
    ): Promise<MemoryFormationPhaseTelemetry> {
        const jobKind = this.jobKindFor(lease.jobId);
        const audit = startMemoryFormationPhase(
            this.phaseAudits.get(lease.jobId) ?? emptyMemoryFormationPhaseAudit(),
            jobKind,
            lease,
            input,
            now,
        );
        this.phaseAudits.set(lease.jobId, audit);
        const entry = audit.phases.at(-1);
        assert.ok(entry);
        return entry;
    }

    async settlePhase(
        lease: MemoryFormationLease,
        input: MemoryFormationPhaseSettlementInput,
        now: Date,
    ): Promise<MemoryFormationPhaseTelemetry> {
        if (this.settlePhaseError !== null) throw this.settlePhaseError;
        const jobKind = this.jobKindFor(lease.jobId);
        const current = this.phaseAudits.get(lease.jobId);
        assert.ok(current);
        const audit = settleMemoryFormationPhase(current, jobKind, lease, input, now);
        this.phaseAudits.set(lease.jobId, audit);
        const entry = audit.phases.find((phase) =>
            phase.attempt === lease.attempt
            && phase.leaseEpoch === lease.leaseEpoch
            && phase.phase === input.phase
        );
        assert.ok(entry);
        this.phaseEntries.push(entry);
        return entry;
    }

    async reissueForCuratorVersion(
        lease: MemoryFormationLease,
        input: {curatorVersion: string; memoryDefinitionDigest: string},
    ): Promise<{replacementJobId: string; created: boolean}> {
        this.reissues.push({
            lease,
            input: {
                curatorVersion: input.curatorVersion,
                memoryDefinitionDigest: input.memoryDefinitionDigest,
            },
        });
        return {replacementJobId: randomUUID(), created: true};
    }

    async complete(
        lease: MemoryFormationLease,
        completion: {
            candidatesJson: string;
            decisionsJson: string | null;
            publishedEntryCount: number | null;
        },
    ): Promise<void> {
        this.completed.push({lease, completion});
        if (this.completeError !== null) throw this.completeError;
    }

    async stagePublication(
        _lease: MemoryFormationLease,
        plan: MemoryFormationPublicationPlan,
    ): Promise<void> {
        this.staged.push(plan);
    }

    async recordPublicationReceipt(
        _lease: MemoryFormationLease,
        receipt: MemoryFormationPublicationReceipt,
    ): Promise<void> {
        if (this.recordReceiptError !== null) throw this.recordReceiptError;
        this.receipts.push(receipt);
    }

    async completeStagedPublication(
        lease: MemoryFormationLease,
        planJson: string,
        receiptJson: string,
    ): Promise<void> {
        if (this.completeStagedError !== null) throw this.completeStagedError;
        const plan = parseMemoryFormationPublicationPlan(planJson);
        const receipt = parseMemoryFormationPublicationReceipt(receiptJson);
        this.completed.push({
            lease,
            completion: {
                candidatesJson: JSON.stringify(plan.extracted),
                decisionsJson: JSON.stringify(plan.decisions),
                publishedEntryCount: receipt.entryCount,
            },
        });
    }

    async fail(
        lease: MemoryFormationLease,
        error: {code: string; message: string; retryable: boolean},
        now: Date,
        phaseSettlement?: MemoryFormationPhaseSettlementInput,
    ): Promise<'deferred' | 'failed'> {
        this.failures.push({lease, error, phaseSettlement});
        if (this.failError !== null) throw this.failError;
        const current = this.phaseAudits.get(lease.jobId);
        const pending = current?.phases.find((phase) =>
            phase.attempt === lease.attempt
            && phase.leaseEpoch === lease.leaseEpoch
            && phase.phase === phaseSettlement?.phase
        );
        if (current !== undefined && pending?.status === 'started' && phaseSettlement !== undefined) {
            this.phaseAudits.set(
                lease.jobId,
                settleMemoryFormationPhase(
                    current,
                    this.jobKindFor(lease.jobId),
                    lease,
                    phaseSettlement,
                    now,
                ),
            );
        }
        return this.failStatus;
    }

    async cleanupExpired(): Promise<number> {
        return 0;
    }

    private jobKindFor(jobId: string): MemoryFormationJob['jobKind'] {
        const jobKind = this.jobKinds.get(jobId);
        assert.ok(jobKind);
        return jobKind;
    }
}

class FakeCurator {
    calls = 0;

    constructor(
        private readonly outcome: MemoryFormationCuratorResult | Error,
        private readonly definitionDigest = `sha256:${'a'.repeat(64)}`,
    ) {}

    currentDefinitionDigest(): string {
        return this.definitionDigest;
    }

    async curate(): Promise<MemoryFormationCuratorResult> {
        this.calls += 1;
        if (this.outcome instanceof Error) throw this.outcome;
        return this.outcome;
    }
}

function createWorker(
    jobs: FakeJobs,
    curator: FakeCurator,
    statuses: string[],
    config: Readonly<{
        memoryEnabled: boolean;
        mode: 'off' | 'shadow' | 'auto';
    }> = {memoryEnabled: true, mode: 'shadow'},
    measurements: string[] = [],
): MemoryFormationWorkerService {
    const sink: MetricsSink = {
        recordOperation: (event) => {
            if (event.name === 'memory.formation.attempt') {
                statuses.push(event.attributes['result.status'] ?? '');
            }
        },
        recordMeasurement: (event) => {
            if (event.name === 'memory.formation.tokens') {
                measurements.push(
                    `${event.attributes.phase}:${event.attributes.type}:${event.value}`,
                );
            }
            if (event.name === 'memory.formation.token_usage_incomplete') {
                measurements.push(`${event.attributes.phase}:incomplete:${event.value}`);
            }
        },
    };
    return new MemoryFormationWorkerService(
        {
            memoryEnabled: config.memoryEnabled,
            memoryFormationMode: config.mode,
            memoryFormationTimeoutMs: 90_000,
        } as AppConfig,
        jobs as unknown as MemoryFormationJobRepository,
        curator as unknown as MemoryFormationCuratorService,
        new MemoryFormationMetricsService(sink),
        // `shadow` never reaches either of these; a stub that throws is the
        // assertion that it does not.
        {
            reconcile: () => {
                throw new Error('shadow mode must not reconcile');
            },
        } as unknown as MemoryFormationReconcilerService,
        {
            recallExisting: () => {
                throw new Error('shadow mode must not read memory');
            },
            publish: () => {
                throw new Error('shadow mode must not publish');
            },
        } as unknown as MemoryFormationPublisherService,
    );
}

function claimedJob(): ClaimedMemoryFormationJob {
    const now = new Date('2026-08-10T00:00:00.000Z');
    const lease: MemoryFormationLease = {
        jobId: 'c0f7f1af-7895-4f16-bc2a-d37b67c70948',
        leaseOwnerId: 'worker',
        leaseToken: 'ed5136e2-9927-4587-9901-40171a204f85',
        leaseEpoch: 1,
        attempt: 1,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
    };
    const job: MemoryFormationJob = {
        id: lease.jobId,
        jobKind: 'turn',
        observationKey: 'slack:event:test',
        curatorVersion: MEMORY_CURATOR_VERSION,
        extractionModel: 'gpt-test-extract',
        reconcileModel: 'gpt-test-cheap',
        sourceRunId: 42,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: 'team-1',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: 'Remember this.',
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: 14,
            storedBytes: 14,
            truncated: false,
        },
        source: {
            provider: 'openai',
            model: 'gpt-test',
            reasoningEffort: null,
            llmParameters: null,
        },
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: lease.leaseOwnerId,
        leaseToken: lease.leaseToken,
        leaseExpiresAt: lease.leaseExpiresAt,
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: now,
        finishedAt: null,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        createdAt: now,
        updatedAt: now,
    };
    return {job, lease};
}

void test('auto mode reconciles, publishes, and records both on the settled job', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator({
        candidatesJson: JSON.stringify({
            candidates: [{
                ref: 'a',
                entity: 'Note',
                data: {title: 'Работает в UTC+3'},
                relations: [],
            }],
        }),
        candidateCount: 1,
        droppedCandidateCount: 0,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        tokenUsage: {
            inputTokens: 120,
            cachedInputTokens: 40,
            outputTokens: 20,
        },
        tokenUsageComplete: true,
    });
    const decisions: string[] = [];
    const formationTokens: string[] = [];
    const sink: MetricsSink = {
        recordOperation: () => undefined,
        recordMeasurement: (event) => {
            if (event.name === 'memory.formation.decision') {
                decisions.push(`${event.attributes.decision}:${event.attributes.outcome}`);
            }
            if (event.name === 'memory.formation.tokens') {
                formationTokens.push(
                    `${event.attributes.phase}:${event.attributes.type}:${event.value}`,
                );
            }
        },
    };
    const reconciler = {
        calls: 0,
        async reconcile(input: {claims: readonly unknown[]}) {
            this.calls += 1;
            assert.equal(input.claims.length, 1);
            return {
                decisions: [{ref: 'a', action: 'ADD' as const}],
                decisionsJson: '{"decisions":[{"ref":"a","action":"ADD"}]}',
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
                tokenUsage: {
                    inputTokens: 50,
                    cachedInputTokens: 10,
                    outputTokens: 5,
                },
                tokenUsageComplete: true,
            };
        },
    };
    const publisher = {
        recalls: 0,
        async recallExisting() {
            this.recalls += 1;
            return [];
        },
        preparePublication() {
            return executionPlan();
        },
        async publishPrepared(
            _job: MemoryFormationJob,
            _plan: MemoryFormationExecutionPlan,
            signal?: AbortSignal,
        ) {
            assert.equal(signal?.aborted, false);
            return {
                records: [{ref: 'a', action: 'ADD' as const, outcome: 'added' as const}],
                entryCount: 3,
                invalidatedCount: 0,
                blockedCount: 0,
            };
        },
    };
    const worker = new MemoryFormationWorkerService(
        {
            memoryEnabled: true,
            memoryFormationMode: 'auto',
            memoryFormationTimeoutMs: 90_000,
        } as AppConfig,
        jobs as unknown as MemoryFormationJobRepository,
        curator as unknown as MemoryFormationCuratorService,
        new MemoryFormationMetricsService(sink),
        reconciler as unknown as MemoryFormationReconcilerService,
        publisher as unknown as MemoryFormationPublisherService,
    );

    assert.deepEqual(await worker.pollOnce(new Date('2026-08-10T00:00:00.000Z')), {
        claimed: 1,
        completed: 1,
        failed: 0,
    });
    assert.equal(reconciler.calls, 1);
    assert.equal(publisher.recalls, 1);
    assert.deepEqual(decisions, ['ADD:added']);
    assert.deepEqual(formationTokens, [
        'extraction:input:120',
        'extraction:cached_input:40',
        'extraction:output:20',
        'reconciliation:input:50',
        'reconciliation:cached_input:10',
        'reconciliation:output:5',
    ]);
    assert.deepEqual(
        readMemoryFormationTelemetry(claimed.job.sourceRunId).phases.map((phase) => ({
            phase: phase.phase,
            modelCallCount: phase.modelCallCount,
            modelCallCountComplete: phase.modelCallCountComplete,
            repairCount: phase.repairCount,
        })),
        [
            {
                phase: 'extraction',
                modelCallCount: 2,
                modelCallCountComplete: true,
                repairCount: 1,
            },
            {
                phase: 'reconciliation',
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
            },
        ],
    );
    assert.equal(
        jobs.completed[0]?.completion.decisionsJson,
        '{"decisions":[{"ref":"a","action":"ADD"}]}',
    );
    assert.equal(jobs.completed[0]?.completion.publishedEntryCount, 3);
});

void test('auto mode reports exact zero tokens for deterministic no-call reconciliation', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator({
        candidatesJson: '{"candidates":[]}',
        candidateCount: 0,
        droppedCandidateCount: 0,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: {inputTokens: 12, cachedInputTokens: 0, outputTokens: 2},
        tokenUsageComplete: true,
    });
    const reconciler = {
        async reconcile(input: {claims: readonly unknown[]}): Promise<MemoryFormationReconcileResult> {
            assert.deepEqual(input.claims, []);
            return {
                decisions: [],
                decisionsJson: '{"decisions":[]}',
                modelCallCount: 0,
                modelCallCountComplete: true,
                repairCount: 0,
                tokenUsage: null,
                tokenUsageComplete: true,
            };
        },
    };
    const publisher = {
        async recallExisting() {
            return [];
        },
        preparePublication() {
            return executionPlan();
        },
        async publishPrepared(): Promise<MemoryFormationPublication> {
            return {records: [], entryCount: 0, invalidatedCount: 0, blockedCount: 0};
        },
    };

    assert.deepEqual(
        await autoWorker(jobs, curator, reconciler, publisher, []).pollOnce(
            new Date('2026-08-10T00:00:00.000Z'),
        ),
        {claimed: 1, completed: 1, failed: 0},
    );
    const reconciliation = readMemoryFormationTelemetry(claimed.job.sourceRunId).phases[1];
    assert.ok(reconciliation);
    assert.deepEqual(reconciliation, {
        phase: 'reconciliation',
        provider: 'openai',
        model: claimed.job.reconcileModel,
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 0,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: reconciliation.durationMs,
    });
});

void test('worker preserves reported tokens for an uninstrumented zero lower bound', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator({
        candidatesJson: '{"candidates":[]}',
        candidateCount: 0,
        droppedCandidateCount: 0,
        modelCallCount: 0,
        modelCallCountComplete: false,
        repairCount: 0,
        tokenUsage: {inputTokens: 18, cachedInputTokens: 3, outputTokens: 4},
        tokenUsageComplete: false,
    });

    assert.deepEqual(
        await createWorker(jobs, curator, []).pollOnce(claimed.job.availableAt),
        {claimed: 1, completed: 1, failed: 0},
    );
    const phase = readMemoryFormationTelemetry(claimed.job.sourceRunId).phases[0];
    assert.ok(phase);
    assert.deepEqual(phase, {
        phase: 'extraction',
        provider: claimed.job.source.provider,
        model: claimed.job.extractionModel,
        tokens: {input: 18, cachedInput: 3, output: 4},
        tokenUsageComplete: false,
        modelCallCount: 0,
        modelCallCountComplete: false,
        repairCount: 0,
        durationMs: phase.durationMs,
    });
});

void test('a stale-version reclaimed job replays its staged plan without rerunning models', async () => {
    const firstClaim = claimedJob();
    const firstJobs = new FakeJobs([firstClaim]);
    firstJobs.recordReceiptError = new MemoryFormationFenceError(firstClaim.job.id);
    const firstCurator = new FakeCurator(oneClaimCuratorResult());
    const graph = {
        keyless: new Map<string, string>(),
        updated: new Map([['existing-update', 'old value']]),
        invalidated: new Set<string>(),
    };
    const execution: MemoryFormationExecutionPlan = {
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        operationId: `sha256:${'e'.repeat(64)}`,
        request: {
            candidates: [
                {
                    ref: 'keyless-add',
                    entity: 'Note',
                    data: {title: 'first committed add'},
                    relations: [],
                },
                {
                    ref: 'targeted-update',
                    entity: 'Note',
                    data: {title: 'first committed update'},
                    relations: [],
                },
            ],
            targets: {
                'targeted-update': {
                    entity: 'Note',
                    id: 'existing-update',
                    expectedVersion: 1,
                    expectedStateDigest: `sha256:${'c'.repeat(64)}`,
                    reason: 'changed',
                    explanation: 'The stored value changed.',
                },
            },
            invalidate: [{
                entity: 'Note',
                id: 'existing-invalidated',
                expectedVersion: 1,
                expectedStateDigest: `sha256:${'d'.repeat(64)}`,
                reason: 'wrong',
                explanation: 'The stored value was erroneous.',
            }],
            intent: {
                trustTier: 'observed',
                confidence: 0.6,
                importance: 0.5,
                observedAt: '2026-08-10T00:00:00.000Z',
            },
            invalidatedAt: '2026-08-10T00:00:00.000Z',
        },
        records: [
            {ref: 'keyless-add', action: 'ADD', outcome: 'added'},
            {
                ref: 'targeted-update',
                action: 'UPDATE',
                outcome: 'updated',
                reason: 'changed',
            },
            {
                ref: 'retire',
                action: 'INVALIDATE',
                outcome: 'invalidated',
                reason: 'wrong',
            },
        ],
    };
    const publishedPlans: string[] = [];
    const publisher = {
        prepareCalls: 0,
        async recallExisting() {
            return [];
        },
        preparePublication() {
            this.prepareCalls += 1;
            return execution;
        },
        async publishPrepared(
            _job: MemoryFormationJob,
            plan: MemoryFormationExecutionPlan,
        ): Promise<MemoryFormationPublication> {
            publishedPlans.push(JSON.stringify(plan));
            for (const candidate of plan.request.candidates) {
                const target = plan.request.targets[candidate.ref];
                const title = String(candidate.data.title);
                if (target === undefined) graph.keyless.set(candidate.ref, title);
                else graph.updated.set(target.id, title);
            }
            for (const invalidation of plan.request.invalidate) {
                graph.invalidated.add(invalidation.id);
            }
            return {
                records: plan.records,
                entryCount: plan.request.candidates.length,
                invalidatedCount: plan.request.invalidate.length,
                blockedCount: 0,
            };
        },
    };
    const firstWorker = autoWorker(
        firstJobs,
        firstCurator,
        immediateReconciler(),
        publisher,
        [],
    );

    assert.deepEqual(await firstWorker.pollOnce(firstClaim.job.availableAt), {
        claimed: 1,
        completed: 0,
        failed: 1,
    });
    assert.equal(firstJobs.failures.length, 0);
    assert.equal(firstJobs.staged.length, 1);
    assert.equal(firstJobs.receipts.length, 0);

    const staged = firstJobs.staged[0];
    assert.ok(staged);
    const retryLease: MemoryFormationLease = {
        ...firstClaim.lease,
        leaseToken: randomUUID(),
        leaseEpoch: 2,
        attempt: 2,
    };
    const retryClaim: ClaimedMemoryFormationJob = {
        lease: retryLease,
        job: {
            ...firstClaim.job,
            curatorVersion: 'memory-curator-stale',
            attempts: 2,
            leaseEpoch: 2,
            leaseToken: retryLease.leaseToken,
            publicationPlanJson: serializeMemoryFormationPublicationPlan(staged),
            publicationReceiptJson: null,
        },
    };
    const retryJobs = new FakeJobs([retryClaim]);
    const alternateCurator = new FakeCurator({
        ...oneClaimCuratorResult(),
        candidatesJson: JSON.stringify({
            candidates: [{
                ref: 'different',
                entity: 'Note',
                data: {title: 'stochastic retry output must be ignored'},
                relations: [],
            }],
        }),
    });
    const retryWorker = autoWorker(
        retryJobs,
        alternateCurator,
        {
            reconcile: () => Promise.reject(new Error('staged retry must not reconcile')),
        },
        publisher,
        [],
    );

    assert.deepEqual(await retryWorker.pollOnce(retryClaim.job.availableAt), {
        claimed: 1,
        completed: 1,
        failed: 0,
    });
    assert.equal(alternateCurator.calls, 0);
    assert.equal(retryJobs.reissues.length, 0);
    assert.equal(publisher.prepareCalls, 1);
    assert.equal(publishedPlans.length, 2);
    assert.equal(publishedPlans[1], publishedPlans[0]);
    assert.deepEqual([...graph.keyless.entries()], [['keyless-add', 'first committed add']]);
    assert.deepEqual([...graph.updated.entries()], [['existing-update', 'first committed update']]);
    assert.deepEqual([...graph.invalidated], ['existing-invalidated']);
    assert.equal(
        retryJobs.completed[0]?.completion.candidatesJson,
        JSON.stringify(staged.extracted),
    );
    assert.equal(
        retryJobs.completed[0]?.completion.decisionsJson,
        JSON.stringify(staged.decisions),
    );
    assert.equal(retryJobs.completed[0]?.completion.publishedEntryCount, 2);
});

void test('a reclaimed job with a durable receipt only completes the first publication audit', async () => {
    const firstClaim = claimedJob();
    const firstJobs = new FakeJobs([firstClaim]);
    firstJobs.completeStagedError = new MemoryFormationFenceError(firstClaim.job.id);
    const curator = new FakeCurator(oneClaimCuratorResult());
    let publishCalls = 0;
    const committedReceipt: MemoryFormationPublicationReceipt = {version:2,entryCount:3,invalidatedCount:1,blockedCount:0,
        changes:[{entity:'Note',id:'actually-committed',action:'created',snapshotId:'immutable-snapshot'}],
        historyStatus:'available',attributions:[]};
    const publisher = {
        async recallExisting() {
            return [];
        },
        preparePublication() {
            return executionPlan();
        },
        async publishPrepared(): Promise<MemoryFormationPublication> {
            publishCalls += 1;
            return {
                records: [{ref: 'a', action: 'ADD', outcome: 'added'}],
                entryCount: 3,
                invalidatedCount: 1,
                blockedCount: 0,
                receipt: committedReceipt,
            };
        },
    };
    const firstWorker = autoWorker(
        firstJobs,
        curator,
        immediateReconciler(),
        publisher,
        [],
    );

    assert.deepEqual(await firstWorker.pollOnce(firstClaim.job.availableAt), {
        claimed: 1,
        completed: 0,
        failed: 1,
    });
    assert.equal(publishCalls, 1);
    assert.equal(firstJobs.completed.length, 0);
    assert.equal(firstJobs.staged.length, 1);
    assert.deepEqual(firstJobs.receipts, [committedReceipt]);

    const plan = firstJobs.staged[0];
    const receipt = firstJobs.receipts[0];
    assert.ok(plan);
    assert.ok(receipt);
    const retryLease: MemoryFormationLease = {
        ...firstClaim.lease,
        leaseToken: randomUUID(),
        leaseEpoch: 2,
        attempt: 2,
    };
    const retryClaim: ClaimedMemoryFormationJob = {
        lease: retryLease,
        job: {
            ...firstClaim.job,
            attempts: 2,
            leaseEpoch: 2,
            leaseToken: retryLease.leaseToken,
            publicationPlanJson: serializeMemoryFormationPublicationPlan(plan),
            publicationReceiptJson: serializeMemoryFormationPublicationReceipt(receipt),
        },
    };
    const retryJobs = new FakeJobs([retryClaim]);
    const alternateCurator = new FakeCurator(new Error('receipt retry must not curate'));
    const retryWorker = autoWorker(
        retryJobs,
        alternateCurator,
        {reconcile: () => Promise.reject(new Error('receipt retry must not reconcile'))},
        {
            recallExisting: () => Promise.reject(new Error('receipt retry must not recall')),
            preparePublication: () => {
                throw new Error('receipt retry must not prepare');
            },
            publishPrepared: () => Promise.reject(new Error('receipt retry must not republish')),
        },
        [],
    );

    assert.deepEqual(await retryWorker.pollOnce(retryClaim.job.availableAt), {
        claimed: 1,
        completed: 1,
        failed: 0,
    });
    assert.equal(alternateCurator.calls, 0);
    assert.equal(publishCalls, 1);
    assert.equal(retryJobs.completed[0]?.completion.candidatesJson,
        JSON.stringify(plan.extracted));
    assert.equal(retryJobs.completed[0]?.completion.decisionsJson,
        JSON.stringify(plan.decisions));
    assert.equal(retryJobs.completed[0]?.completion.publishedEntryCount, 3);
});

void test('corrupt staged publication JSON fails permanently without persisting its contents', async () => {
    const validPlan = serializeMemoryFormationPublicationPlan(stagedPublicationPlan());
    for (const scenario of [
        {
            code: 'publication_plan_invalid',
            planJson: '{"credential":"Authorization: Bearer plan-secret-123456"}',
            receiptJson: null,
            sentinel: 'plan-secret-123456',
        },
        {
            code: 'publication_receipt_invalid',
            planJson: validPlan,
            receiptJson: '{"credential":"Authorization: Bearer receipt-secret-123456"}',
            sentinel: 'receipt-secret-123456',
        },
    ]) {
        const base = claimedJob();
        const claimed: ClaimedMemoryFormationJob = {
            ...base,
            job: {
                ...base.job,
                publicationPlanJson: scenario.planJson,
                publicationReceiptJson: scenario.receiptJson,
            },
        };
        const jobs = new FakeJobs([claimed]);
        jobs.failStatus = 'failed';
        const curator = new FakeCurator(new Error('staged jobs must not rerun extraction'));
        const worker = autoWorker(
            jobs,
            curator,
            {
                reconcile: () => Promise.reject(new Error('must not reconcile')),
            },
            {
                recallExisting: () => Promise.reject(new Error('must not recall')),
                preparePublication: () => {
                    throw new Error('must not prepare');
                },
                publishPrepared: () => Promise.reject(new Error('must not publish')),
            },
            [],
        );

        assert.deepEqual(await worker.pollOnce(claimed.job.availableAt), {
            claimed: 1,
            completed: 0,
            failed: 1,
        });
        assert.equal(curator.calls, 0);
        assert.equal(jobs.failures[0]?.error.code, scenario.code);
        assert.equal(jobs.failures[0]?.error.retryable, false);
        assert.doesNotMatch(jobs.failures[0]?.error.message ?? '', new RegExp(scenario.sentinel, 'u'));
    }
});

void test('shutdown waits for an in-flight publication and completes it without failing', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator(oneClaimCuratorResult());
    const publicationStarted = deferred<void>();
    const releasePublication = deferred<void>();
    const statuses: string[] = [];
    let publishCalls = 0;
    const publisher = {
        async recallExisting() {
            return [];
        },
        preparePublication() {
            return executionPlan();
        },
        async publishPrepared(): Promise<MemoryFormationPublication> {
            publishCalls += 1;
            publicationStarted.resolve(undefined);
            await releasePublication.promise;
            return {
                records: [{ref: 'a', action: 'ADD', outcome: 'added'}],
                entryCount: 1,
                invalidatedCount: 0,
                blockedCount: 0,
            };
        },
    };
    const worker = autoWorker(jobs, curator, immediateReconciler(), publisher, statuses);

    const poll = worker.pollOnce(new Date('2026-08-10T00:00:00.000Z'));
    await publicationStarted.promise;
    let destroyed = false;
    const destroy = worker.onModuleDestroy().then(() => {
        destroyed = true;
    });
    await nextTask();

    assert.equal(destroyed, false);
    assert.equal(jobs.completed.length, 0);
    assert.equal(jobs.failures.length, 0);

    releasePublication.resolve(undefined);
    await destroy;
    assert.deepEqual(await poll, {claimed: 1, completed: 1, failed: 0});
    assert.equal(publishCalls, 1);
    assert.equal(jobs.completed.length, 1);
    assert.equal(jobs.failures.length, 0);
    assert.deepEqual(statuses, ['completed']);
});

void test('shutdown before publication drains the aborted model before retrying', async () => {
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator(oneClaimCuratorResult());
    const reconciliationStarted = deferred<void>();
    const reconciliationAbortObserved = deferred<void>();
    const releaseReconciliationAbort = deferred<void>();
    const reconciliation = {signal: null as AbortSignal | null};
    const statuses: string[] = [];
    const measurements: string[] = [];
    let publishCalls = 0;
    const reconciler = {
        async reconcile(input: {signal: AbortSignal}): Promise<MemoryFormationReconcileResult> {
            reconciliation.signal = input.signal;
            reconciliationStarted.resolve(undefined);
            await new Promise<void>((resolve) => {
                const onAbort = (): void => {
                    reconciliationAbortObserved.resolve(undefined);
                    void releaseReconciliationAbort.promise.then(resolve);
                };
                if (input.signal.aborted) {
                    onAbort();
                } else {
                    input.signal.addEventListener('abort', onAbort, {once: true});
                }
            });
            return {
                decisions: [{ref: 'a', action: 'ADD'}],
                decisionsJson: '{"decisions":[{"ref":"a","action":"ADD"}]}',
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
                tokenUsage: {inputTokens: 23, cachedInputTokens: 4, outputTokens: 6},
                tokenUsageComplete: true,
            };
        },
    };
    const publisher = {
        async recallExisting() {
            return [];
        },
        preparePublication() {
            return executionPlan();
        },
        async publishPrepared(): Promise<MemoryFormationPublication> {
            publishCalls += 1;
            return {records: [], entryCount: 0, invalidatedCount: 0, blockedCount: 0};
        },
    };
    const worker = autoWorker(
        jobs,
        curator,
        reconciler,
        publisher,
        statuses,
        measurements,
    );

    const poll = worker.pollOnce(new Date('2026-08-10T00:00:00.000Z'));
    await reconciliationStarted.promise;
    let destroyed = false;
    const destroy = worker.onModuleDestroy().then(() => {
        destroyed = true;
    });
    await reconciliationAbortObserved.promise;
    await nextTask();
    assert.equal(reconciliation.signal?.aborted, true);
    assert.equal(destroyed, false);
    assert.equal(jobs.failures.length, 0);
    assert.equal(publishCalls, 0);

    releaseReconciliationAbort.resolve(undefined);
    await destroy;
    assert.deepEqual(await poll, {claimed: 1, completed: 0, failed: 1});
    assert.equal(publishCalls, 0);
    assert.equal(jobs.completed.length, 0);
    assert.equal(jobs.failures.length, 1);
    assert.equal(jobs.failures[0]?.error.retryable, true);
    assert.deepEqual(statuses, ['retry']);
    assert.ok(measurements.includes('reconciliation:input:23'));
    assert.ok(measurements.includes('reconciliation:cached_input:4'));
    assert.ok(measurements.includes('reconciliation:output:6'));
});

void test('an incomplete reconciliation retries before staging and publishes only the complete attempt', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    const claimed = claimedJob();
    const jobs = new FakeJobs([claimed]);
    const curator = new FakeCurator(oneClaimCuratorResult());
    let response = '{"decisions":[]}';
    let modelCalls = 0;
    const reconciler = new MemoryFormationReconcilerService({
        async run() {
            modelCalls += 1;
            return {output: response, sessionId: null,
                tokenUsage: {inputTokens: 34, cachedInputTokens: 7, outputTokens: 11}};
        },
    }, {
        async getCredentialForBinding() {
            return {accessToken: 'test-reconciliation-access-token',
                ownerUserId: claimed.job.credentialOwnerUserId, source: claimed.job.credentialSource};
        },
    } as unknown as CredentialManagerService, {
        async findFormationTombstonedCandidateRefs() { return []; },
    } as unknown as MemoryService);
    let prepared = 0;
    let published = 0;
    const publisher = {
        async recallExisting() { return []; },
        preparePublication(input: {decisions: MemoryFormationReconcileResult['decisions']}) {
            prepared += 1;
            assert.deepEqual(input.decisions, [{ref: 'a', action: 'ADD'}]);
            return executionPlan();
        },
        async publishPrepared(): Promise<MemoryFormationPublication> {
            published += 1;
            return {records: [{ref: 'a', action: 'ADD', outcome: 'added'}],
                entryCount: 1, invalidatedCount: 0, blockedCount: 0};
        },
    };
    const statuses: string[] = [];
    const worker = autoWorker(jobs, curator, reconciler, publisher, statuses);
    assert.deepEqual(await worker.pollOnce(claimed.job.availableAt), {claimed: 1, completed: 0, failed: 1});
    assert.equal(modelCalls, 1);
    assert.equal(prepared, 0);
    assert.equal(published, 0);
    assert.deepEqual(jobs.staged, []);
    assert.deepEqual(jobs.receipts, []);
    assert.deepEqual(jobs.completed, []);
    assert.deepEqual(jobs.failures[0]?.error, {
        code: 'memory_formation_reconciliation_output_invalid',
        message: 'Memory formation attempt failed (memory_formation_reconciliation_output_invalid): '
            + 'Memory reconciliation output was invalid.',
        retryable: true,
    });
    const failedPhase = jobs.phaseEntries.find((phase) => phase.phase === 'reconciliation');
    assert.equal(failedPhase?.status, 'failed');
    assert.equal(failedPhase?.tokens.input, 34);

    const retryLease: MemoryFormationLease = {...claimed.lease, attempt: 2, leaseEpoch: 2, leaseToken: randomUUID()};
    const retryClaim: ClaimedMemoryFormationJob = {lease: retryLease, job: {
        ...claimed.job, attempts: 2, leaseEpoch: 2, leaseToken: retryLease.leaseToken,
        availableAt: new Date(claimed.job.availableAt.getTime() + 5_000),
        phaseTelemetry: jobs.phaseAudits.get(claimed.job.id) ?? null,
    }};
    const retryJobs = new FakeJobs([retryClaim]);
    response = '{"decisions":[{"ref":"a","action":"ADD"}]}';
    assert.deepEqual(await autoWorker(retryJobs, curator, reconciler, publisher, statuses)
        .pollOnce(retryClaim.job.availableAt), {claimed: 1, completed: 1, failed: 0});
    assert.equal(modelCalls, 2);
    assert.equal(curator.calls, 2);
    assert.equal(prepared, 1);
    assert.equal(published, 1);
    assert.equal(retryJobs.staged.length, 1);
    assert.equal(retryJobs.receipts.length, 1);
    assert.equal(retryJobs.completed.length, 1);
    assert.equal(retryJobs.failures.length, 0);
    assert.deepEqual(statuses, ['retry', 'completed']);
    assert.equal(retryJobs.completed[0]?.completion.decisionsJson,
        '{"decisions":[{"ref":"a","action":"ADD"}]}');
    assert.deepEqual(retryJobs.phaseAudits.get(claimed.job.id)?.phases.map((phase) =>
        [phase.attempt, phase.phase, phase.status]), [
        [1, 'extraction', 'completed'], [1, 'reconciliation', 'failed'],
        [2, 'extraction', 'completed'], [2, 'reconciliation', 'completed'],
    ]);
});

function oneClaimCuratorResult(): MemoryFormationCuratorResult {
    return {
        candidatesJson: JSON.stringify({
            candidates: [{
                ref: 'a',
                entity: 'Note',
                data: {title: 'Работает в UTC+3'},
                relations: [],
            }],
        }),
        candidateCount: 1,
        droppedCandidateCount: 0,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: null,
        tokenUsageComplete: false,
    };
}

function immediateReconciliationResult(): MemoryFormationReconcileResult {
    return {
        decisions: [{ref: 'a', action: 'ADD'}],
        decisionsJson: '{"decisions":[{"ref":"a","action":"ADD"}]}',
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: null,
        tokenUsageComplete: false,
    };
}

function immediateReconciler(): Pick<MemoryFormationReconcilerService, 'reconcile'> {
    return {
        async reconcile() {
            return immediateReconciliationResult();
        },
    };
}

function executionPlan(): MemoryFormationExecutionPlan {
    return {
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        operationId: `sha256:${'e'.repeat(64)}`,
        request: {
            candidates: [],
            targets: {},
            invalidate: [],
            intent: {
                trustTier: 'observed',
                confidence: 0.6,
                importance: 0.5,
                observedAt: '2026-08-10T00:00:00.000Z',
            },
            invalidatedAt: '2026-08-10T00:00:00.000Z',
        },
        records: [{ref: 'a', action: 'ADD', outcome: 'added'}],
    };
}

function stagedPublicationPlan(): MemoryFormationPublicationPlan {
    return {
        version: 2,
        extracted: {
            candidates: [{
                ref: 'a',
                entity: 'Note',
                data: {title: 'Работает в UTC+3'},
                relations: [],
            }],
        },
        decisions: {decisions: [{ref: 'a', action: 'ADD'}]},
        candidateCount: 1,
        droppedCandidateCount: 0,
        execution: executionPlan(),
    };
}

function autoWorker(
    jobs: FakeJobs,
    curator: FakeCurator,
    reconciler: Pick<MemoryFormationReconcilerService, 'reconcile'>,
    publisher: Pick<
        MemoryFormationPublisherService,
        'recallExisting' | 'preparePublication' | 'publishPrepared'
    >,
    statuses: string[],
    measurements: string[] = [],
): MemoryFormationWorkerService {
    return new MemoryFormationWorkerService(
        {
            memoryEnabled: true,
            memoryFormationMode: 'auto',
            memoryFormationTimeoutMs: 90_000,
        } as AppConfig,
        jobs as unknown as MemoryFormationJobRepository,
        curator as unknown as MemoryFormationCuratorService,
        new MemoryFormationMetricsService({
            recordOperation: (event) => {
                if (event.name === 'memory.formation.attempt') {
                    statuses.push(event.attributes['result.status'] ?? '');
                }
            },
            recordMeasurement: (event) => {
                if (event.name === 'memory.formation.tokens') {
                    measurements.push(
                        `${event.attributes.phase}:${event.attributes.type}:${event.value}`,
                    );
                }
                if (event.name === 'memory.formation.token_usage_incomplete') {
                    measurements.push(`${event.attributes.phase}:incomplete:${event.value}`);
                }
            },
        }),
        reconciler as MemoryFormationReconcilerService,
        publisher as MemoryFormationPublisherService,
    );
}

function deferred<T>(): Readonly<{
    promise: Promise<T>;
    resolve: (value: T) => void;
}> {
    let resolvePromise: ((value: T) => void) | null = null;
    const promise = new Promise<T>((resolve) => {
        resolvePromise = resolve;
    });
    return {
        promise,
        resolve: (value) => {
            if (resolvePromise === null) throw new Error('Deferred promise was not initialized.');
            resolvePromise(value);
        },
    };
}

async function nextTask(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}
