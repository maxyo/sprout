import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {
    BenchmarkConfigSchema,
    LongMemEvalDatasetSchema,
    type EvalRunResponse,
    type EvalFormationByJobResponse,
    type EvalFormationExactPhase,
    type EvalTrace,
    type MemoryPreparationTrace,
} from '../src/contracts';
import type {SproutClient, SproutRunRequest} from '../src/client';
import type {SproutReplayTurnRequest} from '../src/client';
import {
    ArtifactStore,
    BENCHMARK_SCHEMA_VERSION,
    questionCheckpointFileName,
    type QuestionResult,
} from '../src/artifacts';
import {ARTIFACTS_ROOT, BENCHMARK_ROOT} from '../src/paths';
import {acquireOutputLease} from '../src/output-lease';
import {loadModelBindings} from '../src/models';
import {
    assertAnswerPreparation,
    assertAnswerRecallUsesAnchoredProjection,
    assertConsolidationDrain,
    runBenchmark,
} from '../src/runner';

const fixture = LongMemEvalDatasetSchema.parse(JSON.parse(fs.readFileSync(
    path.join(BENCHMARK_ROOT, 'test', 'fixtures', 'mini.json'),
    'utf8',
)) as unknown);
const MODELS = loadModelBindings();

void test('runner rejects concurrent fresh and resume writers before touching Sprout', async () => {
    const output = `runner-writer-lease-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const lease = acquireOutputLease('writer', outputDirectory);
    try {
        for (const resume of [false, true]) {
            await assert.rejects(runBenchmark({
                datasetName: 'oracle',
                datasetSha256: 'a'.repeat(64),
                questions: [fixture[0]!],
                config: benchmarkConfig(),
                output,
                resume,
                client: unexpectedClient(),
                formationJobs: {
                    async waitForCompletion() {
                        throw new Error('unexpected formation wait');
                    },
                },
                models: MODELS,
                runtimeImageId: 'sha256:test',
                judgeBundleSha256: 'b'.repeat(64),
                subjectAdapterSha256: 'c'.repeat(64),
                selectionStrategy: 'deterministic_stratified',
            }), /already leased/u);
        }
        assert.equal(fs.existsSync(outputDirectory), false);
    } finally {
        lease.release();
    }
});

void test('runner waits for automatic formation and writes official hypotheses', async () => {
    const requests: SproutRunRequest[] = [];
    const replayRequests: SproutReplayTurnRequest[] = [];
    const authorRequests: Parameters<SproutClient['provisionConversationAuthors']>[0][] = [];
    let runId = 0;
    let metricsCall = 0;
    let memorySnapshotCall = 0;
    const client: SproutClient = {
        async seedCredentials() {},
        async provisionConversationAuthors(request) {
            authorRequests.push(request);
            return {authors: []};
        },
        async replayTurn(request) {
            replayRequests.push(request);
            runId += 1;
            return {
                turnId: request.turnId,
                runId,
                continuationId: `continuation-${runId}`,
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: request.completion,
                memoryPreparation: {
                    status: 'completed',
                    source: 'currentMessage',
                    query: request.messages.find((message) => message.role === 'user')?.content ?? null,
                    entities: ['Preference'],
                    fields: ['title', 'name', 'term', 'displayName'],
                    limit: 25,
                    maxBytes: 2048,
                    hitCount: 0,
                    includedCount: 0,
                    omittedCount: 0,
                    candidateBytes: 0,
                    topicalInjectedBytes: 0,
                    injectedBytes: 0,
                    hits: [],
                    standingHitCount: 0,
                    standingIncludedCount: 0,
                    standingOmittedCount: 0,
                    standingCandidateBytes: 0,
                    standingInjectedBytes: 0,
                    standingHits: [],
                    projectionHitCount: 0,
                    projectionIncludedCount: 0,
                    projectionOmittedCount: 0,
                    projectionCandidateBytes: 0,
                    projectionInjectedBytes: 0,
                    projectionHits: [],
                    reason: null,
                },
            };
        },
        async drainFormation(request) {
            return {
                now: request.now,
                consolidation: {queued: 0, scanIterations: 1},
                formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
                jobs: [],
                jobsTruncated: false,
            };
        },
        async formationJob() {
            throw new Error('unexpected exact formation job query');
        },
        async run(request): Promise<EvalRunResponse> {
            requests.push(request);
            runId += 1;
            return {
                result: 'tea',
                continuationId: null,
                runId,
                tokenUsage: {inputTokens: 10, cachedInputTokens: 0, outputTokens: 2},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: {
                    status: 'completed',
                    source: 'currentMessage',
                    query: request.prompt,
                    entities: ['Preference'],
                    fields: ['title', 'name', 'term', 'displayName'],
                    limit: 25,
                    maxBytes: 2048,
                    hitCount: 1,
                    includedCount: 1,
                    omittedCount: 0,
                    candidateBytes: 128,
                    topicalInjectedBytes: 128,
                    injectedBytes: 128,
                    hits: [{
                        entity: 'Preference',
                        id: 'drink',
                        score: 0.9,
                        updatedAt: new Date(0).toISOString(),
                        observedAt: null,
                        data: {title: 'Tea preference'},
                        included: true,
                    }],
                    standingHitCount: 0,
                    standingIncludedCount: 0,
                    standingOmittedCount: 0,
                    standingCandidateBytes: 0,
                    standingInjectedBytes: 0,
                    standingHits: [],
                    projectionHitCount: 0,
                    projectionIncludedCount: 0,
                    projectionOmittedCount: 0,
                    projectionCandidateBytes: 0,
                    projectionInjectedBytes: 0,
                    projectionHits: [],
                    reason: null,
                },
            };
        },
        async trace(id): Promise<EvalTrace> {
            return {
                run: answerRun(id),
                toolCalls: id === 1 ? [] : [answerRecall({entity: 'Preference', id: 'drink'})],
            };
        },
        async memoryEntries() {
            memorySnapshotCall += 1;
            return [
                {
                    entity: 'Preference',
                    id: 'drink',
                    system: {
                        claimAttribute: 'drink',
                        accessCount: memorySnapshotCall,
                        lastAccessedAt: new Date(memorySnapshotCall).toISOString(),
                    },
                    data: {subject: 'drink', preference: 'tea'},
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                },
                {
                    entity: 'Person',
                    id: 'current-user',
                    system: {
                        claimAttribute: null,
                        accessCount: memorySnapshotCall,
                        lastAccessedAt: new Date(memorySnapshotCall).toISOString(),
                    },
                    data: {displayName: 'Test User'},
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                },
            ];
        },
        async tokenMetrics() {
            metricsCall += 1;
            const values = [
                {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0},
                {inputTokens: 30, cachedInputTokens: 0, outputTokens: 7, incompleteReports: 0},
                {inputTokens: 30, cachedInputTokens: 0, outputTokens: 7, incompleteReports: 0},
                {inputTokens: 40, cachedInputTokens: 0, outputTokens: 9, incompleteReports: 0},
                {inputTokens: 40, cachedInputTokens: 0, outputTokens: 9, incompleteReports: 0},
                {inputTokens: 50, cachedInputTokens: 0, outputTokens: 12, incompleteReports: 0},
            ];
            return values[metricsCall - 1] ?? values.at(-1)!;
        },
    };
    const formationJobs = {
        async waitForCompletion(sourceRunId: number) {
            return {
                ...completedFormationJob(sourceRunId),
                extractedCandidates: 1,
                decisionCounts: {ADD: 1, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
                publishedGraphEntries: 3,
                publishedEntryCount: 3,
                evidenceRegistry: {version: 1 as const, entries: []},
                candidates: [{
                    ref: 'candidate-1',
                    entity: 'Fact',
                    evidenceRefs: [],
                    subjectRefs: [],
                    externalEvidence: [],
                }],
                decisions: [{ref: 'candidate-1', action: 'ADD' as const}],
                records: [{ref: 'candidate-1', action: 'ADD' as const, outcome: 'added' as const}],
            };
        },
    };
    const output = `test-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs,
            models: MODELS,
            runtimeImageId: `sha256:${'a'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        assert.equal(manifest.totals.completed, 1);
        assert.equal(manifest.schemaVersion, BENCHMARK_SCHEMA_VERSION);
        assert.equal(manifest.results[0]?.schemaVersion, BENCHMARK_SCHEMA_VERSION);
        assert.deepEqual(manifest.sprout.models, MODELS);
        assert.deepEqual(manifest.sprout.retrieval, {
            profile: 'fts',
            vectorEnabled: false,
            embeddingEnabled: false,
        });
        assert.equal(manifest.totals.tokens.inputTokens, 10);
        assert.deepEqual(manifest.totals.formationTokens, {
            inputTokens: 4,
            cachedInputTokens: 0,
            outputTokens: 4,
            incompleteReports: 0,
        });
        assert.match(
            manifest.results[0]?.warnings.find((warning) => (
                warning.includes('durable phase totals differ')
            )) ?? '',
            /durable=4\/0\/4 metric=50\/0\/12/u,
        );
        assert.equal(manifest.totals.formation.jobsCompleted, 2);
        assert.equal(manifest.totals.formation.jobsSkipped, 0);
        assert.equal(manifest.totals.formation.modelCalls, 4);
        assert.equal(manifest.totals.formation.modelCallCountIncompleteReports, 0);
        assert.equal(manifest.totals.formation.localRepairs, 0);
        assert.equal(manifest.totals.formation.candidatesExtracted, 2);
        const manifestBeforeResume = fs.readFileSync(
            path.join(outputDirectory, 'manifest.json'),
            'utf8',
        );
        const resumed = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: true,
            client: null,
            formationJobs: null,
            models: MODELS,
            runtimeImageId: `sha256:${'a'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });
        assert.equal(resumed.totals.completed, 1);
        assert.deepEqual(resumed, manifest);
        assert.equal(
            fs.readFileSync(path.join(outputDirectory, 'manifest.json'), 'utf8'),
            manifestBeforeResume,
        );
        await assert.rejects(runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: true,
            client: null,
            formationJobs: null,
            models: MODELS,
            runtimeImageId: `sha256:${'a'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'd'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        }), /different benchmark contract/u);
        assert.equal(manifest.totals.formation.finalMemoryEntries, 2);
        assert.equal(manifest.totals.formation.finalFactEntries, 1);
        assert.deepEqual(manifest.totals.memoryContract, {passed: 1, failed: 0, notRun: 0});
        assert.equal(manifest.totals.memoryPreparation.turns, 2);
        assert.equal(manifest.totals.memoryPreparation.hitsInjected, 1);
        assert.equal(manifest.results[0]?.memoryPreparations[1]?.phase, 'answer');
        assert.equal(requests.length, 1);
        assert.equal(authorRequests.length, 1);
        assert.equal(authorRequests[0]?.authors[0]?.userId, replayRequests[0]?.principal.userId);
        assert.equal(authorRequests[0]?.authors[0]?.teamId, replayRequests[0]?.principal.teamId);
        assert.match(
            authorRequests[0]?.authors[0]?.identities[0]?.externalId ?? '',
            /^ULM[a-f0-9]{29}$/u,
        );
        assert.equal(replayRequests.length, 1);
        assert.equal(replayRequests[0]?.agentName, 'assistant');
        assert.equal(requests[0]?.agentName, 'assistant');
        assert.equal(replayRequests[0]?.principal.userId, requests[0]?.principal.userId);
        assert.deepEqual(replayRequests[0]?.messages.map((message) => message.role), ['user', 'assistant']);
        assert.equal(replayRequests[0]?.completion.mode, 'importedAssistant');
        assert.equal(replayRequests[0]?.channel.kind, 'dm');
        assert.equal(replayRequests[0]?.channel.provider, 'slack');
        assert.match(replayRequests[0]?.channel.channelId ?? '', /^DLM[a-f0-9]{29}$/u);
        assert.equal(replayRequests[0]?.sessionKey, 's0');
        assert.equal(requests[0]?.sessionKey, 's1');
        assert.equal(manifest.results[0]?.formationTurns[0]?.messages.length, 2);
        assert.equal(manifest.results[0]?.formationTurns[0]?.generatedAssistant, null);
        assert.equal(manifest.results[0]?.formationTurns[0]?.memoryChanges.length, 2);
        assert.equal(manifest.results[0]?.answerMemoryChanges.length, 0);
        assert.equal(manifest.results[0]?.agentToolCalls[0]?.toolName, 'memory_recall');
        assert.deepEqual(manifest.results[0]?.agentToolCalls[0]?.params, {
            anchor: {entity: 'Preference', id: 'drink'},
            fields: ['statement'],
        });
        assert.deepEqual(manifest.results[0]?.agentToolCalls[0]?.response, {});
        assert.match(
            fs.readFileSync(path.join(outputDirectory, 'hypotheses.jsonl'), 'utf8'),
            /"question_id":"fixture_preference","hypothesis":"tea"/u,
        );
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

for (const scenario of [
    {stage: 'source' as const, failure: 'source formation failed', metrics: [0, 11], expected: 11},
    {stage: 'drain' as const, failure: 'formation drain failed', metrics: [0, 5, 5, 12], expected: 12},
    {stage: 'answer' as const, failure: 'answer formation failed', metrics: [0, 5, 5, 7, 7, 18], expected: 18},
]) {
    void test(`runner preserves formation token deltas when ${scenario.stage} fails`, async () => {
        let metricsCall = 0;
        const client: SproutClient = {
            async seedCredentials() {},
            async provisionConversationAuthors() {
                return {authors: []};
            },
            async replayTurn(request) {
                return {
                    turnId: request.turnId,
                    runId: 1,
                    continuationId: 'continuation-1',
                    requestedRuntimeMode: 'configured',
                    actualRuntimeMode: 'direct',
                    memoryPreparation: emptyAnswerPreparation(),
                    result: request.messages.at(-1)?.content ?? '',
                    tokenUsage: null,
                    completion: request.completion,
                };
            },
            async drainFormation(request) {
                if (scenario.stage === 'drain') throw new Error(scenario.failure);
                return {
                    now: request.now,
                    consolidation: {queued: 0, scanIterations: 1},
                    formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
                    jobs: [],
                    jobsTruncated: false,
                };
            },
            async formationJob() {
                throw new Error('unexpected exact formation job query');
            },
            async run() {
                return {
                    result: 'tea',
                    continuationId: null,
                    runId: 2,
                    tokenUsage: {inputTokens: 3, cachedInputTokens: 0, outputTokens: 1},
                    requestedRuntimeMode: 'configured',
                    actualRuntimeMode: 'direct',
                    memoryPreparation: emptyAnswerPreparation(),
                };
            },
            async trace(id) {
                return {run: answerRun(id), toolCalls: []};
            },
            async memoryEntries() {
                return [];
            },
            async tokenMetrics() {
                const inputTokens = scenario.metrics[metricsCall]
                    ?? scenario.metrics.at(-1)
                    ?? 0;
                metricsCall += 1;
                return {inputTokens, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
            },
        };
        const formationJobs = {
            async waitForCompletion(sourceRunId: number) {
                if (
                    (scenario.stage === 'source' && sourceRunId === 1)
                    || (scenario.stage === 'answer' && sourceRunId === 2)
                ) {
                    throw new Error(scenario.failure);
                }
                return completedFormationJob(sourceRunId);
            },
        };
        const output = `failed-${scenario.stage}-tokens-${randomUUID()}`;
        const outputDirectory = path.join(ARTIFACTS_ROOT, output);
        try {
            const manifest = await runBenchmark({
                datasetName: 'oracle',
                datasetSha256: 'a'.repeat(64),
                questions: [fixture[0]!],
                config: benchmarkConfig(),
                output,
                resume: false,
                client,
                formationJobs,
                models: MODELS,
                runtimeImageId: `sha256:${'8'.repeat(64)}`,
                judgeBundleSha256: 'b'.repeat(64),
                subjectAdapterSha256: 'c'.repeat(64),
                selectionStrategy: 'deterministic_stratified',
            });

            assert.equal(manifest.results[0]?.error, scenario.failure);
            assert.equal(manifest.results[0]?.formationTokens.inputTokens, scenario.expected);
            assert.equal(manifest.results[0]?.formationTokens.incompleteReports, 1);
            assert.equal(metricsCall, scenario.metrics.length);
            const checkpoint = new ArtifactStore(output, true).load(
                fixture[0]!.question_id,
                manifest.runFingerprint,
            );
            assert.equal(checkpoint?.formationTokens.inputTokens, scenario.expected);
        } finally {
            fs.rmSync(outputDirectory, {recursive: true, force: true});
        }
    });
}

void test('runner keeps the formation failure when its final metrics snapshot also fails', async () => {
    let metricsCall = 0;
    const client: SproutClient = {
        ...unexpectedClient(),
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            return {
                turnId: request.turnId,
                runId: 1,
                continuationId: 'continuation-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: request.completion,
            };
        },
        async trace(id) {
            return {run: answerRun(id), toolCalls: []};
        },
        async tokenMetrics() {
            metricsCall += 1;
            if (metricsCall === 2) throw new Error('metrics endpoint unavailable');
            return {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                incompleteReports: 0,
            };
        },
    };
    const output = `failed-metrics-finally-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs: {
                async waitForCompletion() {
                    throw new Error('primary formation failure');
                },
            },
            models: MODELS,
            runtimeImageId: `sha256:${'9'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        assert.equal(manifest.results[0]?.error, 'primary formation failure');
        assert.equal(manifest.results[0]?.formationTokens.incompleteReports, 1);
        assert.match(manifest.results[0]?.warnings[0] ?? '', /after snapshot unavailable/u);
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner checkpoints a failed source formation job and its turn before failing closed', async () => {
    let memorySnapshots = 0;
    const client: SproutClient = {
        ...unexpectedClient(),
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            return {
                turnId: request.turnId,
                runId: 1,
                continuationId: 'continuation-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: request.completion,
            };
        },
        async trace(id) {
            return {run: answerRun(id), toolCalls: []};
        },
        async memoryEntries() {
            memorySnapshots += 1;
            return [auditMemoryEntry('source failure snapshot')];
        },
        async tokenMetrics() {
            return emptyTokens();
        },
    };
    const output = `failed-source-audit-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs: {
                async waitForCompletion(sourceRunId) {
                    return failedFormationJob(sourceRunId, 'source_curator_failed');
                },
            },
            models: MODELS,
            runtimeImageId: `sha256:${'8'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        const result = manifest.results[0];
        assert.match(result?.error ?? '', /source_curator_failed/u);
        assert.equal(result?.formationJobs[0]?.status, 'failed');
        assert.equal(result?.formationTurns[0]?.formationJob.status, 'failed');
        assert.equal(result?.formationTurns[0]?.memoryEntryCountAfter, 1);
        assert.equal(result?.formationTurns[0]?.memoryChanges[0]?.action, 'created');
        assert.equal(manifest.totals.formation.jobsFailed, 1);
        assert.equal(manifest.totals.formation.jobsCompleted, 0);
        assert.equal(memorySnapshots, 1);
        const checkpoint = new ArtifactStore(output, true).load(
            fixture[0]!.question_id,
            manifest.runFingerprint,
        );
        assert.equal(checkpoint?.formationJobs[0]?.status, 'failed');
        assert.equal(checkpoint?.formationTurns[0]?.formationJob.status, 'failed');
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner checkpoints a failed answer formation job and terminal memory snapshot', async () => {
    let memorySnapshots = 0;
    const client: SproutClient = {
        ...unexpectedClient(),
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            return {
                turnId: request.turnId,
                runId: 1,
                continuationId: 'continuation-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: request.completion,
            };
        },
        async drainFormation(request) {
            return {
                now: request.now,
                consolidation: {queued: 0, scanIterations: 1},
                formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
                jobs: [],
                jobsTruncated: false,
            };
        },
        async run() {
            return {
                result: 'tea',
                continuationId: null,
                runId: 2,
                tokenUsage: {inputTokens: 3, cachedInputTokens: 0, outputTokens: 1},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
            };
        },
        async trace(id) {
            return {run: answerRun(id), toolCalls: []};
        },
        async memoryEntries() {
            memorySnapshots += 1;
            return memorySnapshots < 3 ? [] : [auditMemoryEntry('answer failure snapshot')];
        },
        async tokenMetrics() {
            return emptyTokens();
        },
    };
    const output = `failed-answer-audit-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs: {
                async waitForCompletion(sourceRunId) {
                    return sourceRunId === 1
                        ? completedFormationJob(sourceRunId)
                        : failedFormationJob(sourceRunId, 'answer_curator_failed');
                },
            },
            models: MODELS,
            runtimeImageId: `sha256:${'8'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        const result = manifest.results[0];
        assert.match(result?.error ?? '', /answer_curator_failed/u);
        assert.equal(result?.hypothesis, null);
        assert.equal(result?.attemptedHypothesis, 'tea');
        assert.deepEqual(result?.formationJobs.map((job) => job.status), ['completed', 'failed']);
        assert.equal(result?.formationJobs[1]?.sourceRunId, 2);
        assert.equal(result?.postAnswerMemoryEntries[0]?.data.statement, 'answer failure snapshot');
        assert.equal(result?.answerMemoryChanges[0]?.action, 'created');
        assert.equal(result?.memoryPreparations.at(-1)?.phase, 'answer');
        assert.equal(manifest.totals.formation.jobsFailed, 1);
        assert.equal(memorySnapshots, 3);
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner fails a question when the persisted answer model differs from models.json', async () => {
    const output = `answer-model-mismatch-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const client: SproutClient = {
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            return {
                turnId: request.turnId,
                runId: 1,
                continuationId: 'continuation-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: {mode: 'importedAssistant'},
            };
        },
        async trace(id) {
            return {
                run: {...answerRun(id), model: 'unexpected-fallback'},
                toolCalls: [],
            };
        },
        async run() {
            throw new Error('unexpected answer run');
        },
        async drainFormation() {
            throw new Error('unexpected formation drain');
        },
        async formationJob() {
            throw new Error('unexpected exact formation job query');
        },
        async memoryEntries() {
            throw new Error('unexpected memory query');
        },
        async tokenMetrics() {
            return {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                incompleteReports: 0,
            };
        },
    };
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [fixture[0]!],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs: {
                async waitForCompletion() {
                    throw new Error('unexpected formation wait');
                },
            },
            models: MODELS,
            runtimeImageId: `sha256:${'e'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });
        assert.equal(manifest.totals.failed, 1);
        assert.match(
            manifest.results[0]?.error ?? '',
            /answer model verification failed.*model mismatch/u,
        );
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner generates one trailing assistant response and forms that same source run once', async () => {
    const question = LongMemEvalDatasetSchema.parse([{
        ...fixture[0]!,
        question_id: 'fixture-generated-tail',
        haystack_sessions: [[{
            role: 'user',
            content: 'Please remember that I prefer tea.',
            has_answer: true,
        }]],
    }])[0]!;
    const replayRequests: SproutReplayTurnRequest[] = [];
    const formationRunIds: number[] = [];
    let metricsCall = 0;
    const client: SproutClient = {
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            replayRequests.push(request);
            return {
                turnId: request.turnId,
                runId: 1,
                continuationId: 'generated-continuation-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: 'I will remember your tea preference.',
                tokenUsage: {inputTokens: 7, cachedInputTokens: 1, outputTokens: 3},
                completion: {mode: 'generateAssistant'},
            };
        },
        async drainFormation(request) {
            return {
                now: request.now,
                consolidation: {queued: 0, scanIterations: 1},
                formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
                jobs: [],
                jobsTruncated: false,
            };
        },
        async formationJob() {
            throw new Error('unexpected exact formation job query');
        },
        async run() {
            return {
                result: 'tea',
                continuationId: null,
                runId: 2,
                tokenUsage: {inputTokens: 10, cachedInputTokens: 0, outputTokens: 2},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
            };
        },
        async trace(id) {
            return {run: answerRun(id), toolCalls: []};
        },
        async memoryEntries() {
            return [];
        },
        async tokenMetrics() {
            metricsCall += 1;
            return {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                incompleteReports: metricsCall === 1 ? 0 : 1,
            };
        },
    };
    const formationJobs = {
        async waitForCompletion(sourceRunId: number) {
            formationRunIds.push(sourceRunId);
            const phases = formationPhases(sourceRunId);
            if (sourceRunId === 1 && phases[0] !== undefined) {
                phases[0] = {
                    ...phases[0],
                    tokens: {input: 0, cachedInput: 0, output: 0},
                    tokenUsageComplete: false,
                };
            }
            return {
                ...completedFormationJob(sourceRunId),
                phases,
            };
        },
    };
    const output = `generated-tail-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [question],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs,
            models: MODELS,
            runtimeImageId: `sha256:${'b'.repeat(64)}`,
            judgeBundleSha256: 'd'.repeat(64),
            subjectAdapterSha256: 'e'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        assert.equal(replayRequests.length, 1);
        assert.equal(replayRequests[0]?.completion.mode, 'generateAssistant');
        assert.deepEqual(replayRequests[0]?.messages.map((message) => message.role), ['user']);
        assert.deepEqual(formationRunIds, [1, 2]);
        assert.deepEqual(manifest.results[0]?.runIds, [1, 2]);
        assert.equal(manifest.results[0]?.formationTurns.length, 1);
        assert.equal(manifest.results[0]?.formationTurns[0]?.runId, 1);
        assert.deepEqual(manifest.results[0]?.formationTurns[0]?.messages.map(
            (message) => message.role,
        ), ['user']);
        assert.deepEqual(manifest.results[0]?.formationTurns[0]?.generatedAssistant, {
            content: 'I will remember your tea preference.',
            tokenUsage: {inputTokens: 7, cachedInputTokens: 1, outputTokens: 3},
        });
        assert.equal(manifest.totals.tokens.inputTokens, 17);
        assert.equal(manifest.totals.tokens.outputTokens, 5);
        assert.deepEqual(manifest.totals.formationTokens, {
            inputTokens: 3,
            cachedInputTokens: 0,
            outputTokens: 3,
            incompleteReports: 1,
        });
        assert.match(
            manifest.results[0]?.warnings.find((warning) => warning.startsWith('formation_tokens:')) ?? '',
            /source run 1 extraction phase reported incomplete provider token usage/u,
        );
        assert.equal(manifest.totals.formation.sourceMessagesProcessed, 1);
        assert.equal(
            new ArtifactStore(output, true).load(question.question_id, manifest.runFingerprint)
                ?.formationTurns[0]?.generatedAssistant?.content,
            'I will remember your tea preference.',
        );
        const checkpointFile = path.join(
            outputDirectory,
            'results',
            questionCheckpointFileName(question.question_id),
        );
        const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8')) as {
            formationTurns?: Array<Record<string, unknown>>;
        };
        delete checkpoint.formationTurns?.[0]?.generatedAssistant;
        fs.writeFileSync(checkpointFile, `${JSON.stringify(checkpoint)}\n`);
        assert.throws(
            () => new ArtifactStore(output, true).load(question.question_id, manifest.runFingerprint),
            new RegExp(`incompatible with benchmark schema ${String(BENCHMARK_SCHEMA_VERSION)}`, 'u'),
        );
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner consolidates an eligible conversation before running the tested answer', async () => {
    const question = LongMemEvalDatasetSchema.parse([{
        ...fixture[0]!,
        question_id: 'fixture-consolidation',
        haystack_sessions: [[
            {role: 'user', content: 'The original plan is tea.', has_answer: false},
            {role: 'assistant', content: 'Understood.'},
            {role: 'user', content: 'The final plan is coffee.', has_answer: true},
            {role: 'assistant', content: 'I noted the change.'},
        ]],
    }])[0]!;
    const operations: string[] = [];
    const replayRequests: SproutReplayTurnRequest[] = [];
    let memorySnapshot = 0;
    const memoryEntry = (statement: string) => ({
        entity: 'Fact',
        id: 'beverage-plan',
        system: {claimAttribute: 'beverage-plan'},
        data: {statement},
        createdAt: '2026-09-02T00:00:00.000Z',
        updatedAt: '2026-09-02T00:00:00.000Z',
    });
    const client: SproutClient = {
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            replayRequests.push(request);
            const sourceRunId = replayRequests.length;
            operations.push(`replay:${sourceRunId}`);
            return {
                turnId: request.turnId,
                runId: sourceRunId,
                continuationId: `continuation-${sourceRunId}`,
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: {mode: 'importedAssistant'},
            };
        },
        async drainFormation(request) {
            operations.push('drain');
            assert.deepEqual(request.passes, ['consolidation', 'formation']);
            assert.ok(Date.parse(request.now) - Date.now() > 604_800_000);
            return {
                now: request.now,
                consolidation: {queued: 1, scanIterations: 2},
                formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
                jobs: [{
                    jobId: '00000000-0000-4000-8000-000000000010',
                    sourceRunId: 2,
                    conversationKey: `sha256:${'a'.repeat(64)}`,
                    sourceTurnJobIds: [
                        '00000000-0000-4000-8000-000000000001',
                        '00000000-0000-4000-8000-000000000002',
                    ],
                    status: 'completed',
                    consolidationModel: 'gpt-5.6-terra',
                    reconcileModel: 'gpt-5.6-terra',
                    sourceModel: MODELS.answer.model,
                    attempts: 1,
                    publishedEntryCount: 1,
                    errorCode: null,
                    createdAt: '2026-09-02T00:00:00.000Z',
                    finishedAt: '2026-09-02T00:00:01.000Z',
                }],
                jobsTruncated: false,
            };
        },
        async formationJob(jobId) {
            operations.push(`formation-job:${jobId}`);
            return consolidationJob('completed');
        },
        async run() {
            operations.push('answer');
            return {
                result: 'coffee',
                continuationId: null,
                runId: 3,
                tokenUsage: {inputTokens: 10, cachedInputTokens: 0, outputTokens: 2},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
            };
        },
        async trace(id) {
            operations.push(`trace:${id}`);
            return {run: answerRun(id), toolCalls: []};
        },
        async memoryEntries() {
            memorySnapshot += 1;
            operations.push(`memory:${memorySnapshot}`);
            if (memorySnapshot === 1) return [memoryEntry('original')];
            if (memorySnapshot === 2) return [memoryEntry('final')];
            return [memoryEntry('consolidated final')];
        },
        async tokenMetrics() {
            return {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                incompleteReports: 0,
            };
        },
    };
    const formationWaits = new Map<number, number>();
    const formationJobs = {
        async waitForCompletion(sourceRunId: number) {
            operations.push(`formation:${sourceRunId}`);
            const waits = (formationWaits.get(sourceRunId) ?? 0) + 1;
            formationWaits.set(sourceRunId, waits);
            return completedFormationJob(sourceRunId);
        },
    };
    const output = `consolidation-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [question],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs,
            models: MODELS,
            runtimeImageId: `sha256:${'c'.repeat(64)}`,
            judgeBundleSha256: 'd'.repeat(64),
            subjectAdapterSha256: 'e'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        assert.deepEqual(replayRequests.map((request) => request.sourceContinuationId), [
            null,
            'continuation-1',
        ]);
        assert.equal(replayRequests[0]?.channel.channelId, replayRequests[1]?.channel.channelId);
        assert.deepEqual(operations, [
            'replay:1', 'trace:1', 'formation:1', 'memory:1',
            'replay:2', 'trace:2', 'formation:2', 'memory:2',
            'drain', 'formation-job:00000000-0000-4000-8000-000000000010', 'memory:3',
            'answer', 'trace:3', 'formation:3', 'memory:4',
        ]);
        assert.equal(manifest.results[0]?.error, null);
        assert.equal(manifest.results[0]?.consolidation?.expectedConversations, 1);
        assert.equal(manifest.results[0]?.consolidation?.jobs[0]?.sourceRunId, 2);
        assert.equal(manifest.results[0]?.consolidation?.memoryChanges[0]?.action, 'updated');
        assert.deepEqual(manifest.results[0]?.memoryEntries[0]?.data, {
            statement: 'consolidated final',
        });
        assert.deepEqual(manifest.totals.consolidation, {
            conversationsExpected: 1,
            jobsCompleted: 1,
            jobsFailed: 0,
            graphEntriesPublished: 1,
        });
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('runner checkpoints failed consolidation and refreshed phase audits before failing closed', async () => {
    const question = LongMemEvalDatasetSchema.parse([{
        ...fixture[0]!,
        question_id: 'fixture-failed-consolidation',
        haystack_sessions: [[
            {role: 'user', content: 'The original plan is tea.', has_answer: false},
            {role: 'assistant', content: 'Understood.'},
            {role: 'user', content: 'The final plan is coffee.', has_answer: true},
            {role: 'assistant', content: 'I noted the change.'},
        ]],
    }])[0]!;
    let replayCount = 0;
    let memorySnapshots = 0;
    const client: SproutClient = {
        ...unexpectedClient(),
        async seedCredentials() {},
        async provisionConversationAuthors() {
            return {authors: []};
        },
        async replayTurn(request) {
            replayCount += 1;
            return {
                turnId: request.turnId,
                runId: replayCount,
                continuationId: `continuation-${String(replayCount)}`,
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: emptyAnswerPreparation(),
                result: request.messages.at(-1)?.content ?? '',
                tokenUsage: null,
                completion: request.completion,
            };
        },
        async drainFormation(request) {
            return {
                now: request.now,
                consolidation: {queued: 1, scanIterations: 2},
                formation: {claimed: 1, completed: 0, failed: 1, iterations: 2},
                jobs: [{
                    jobId: '00000000-0000-4000-8000-000000000010',
                    sourceRunId: 2,
                    conversationKey: `sha256:${'a'.repeat(64)}`,
                    sourceTurnJobIds: [
                        '00000000-0000-4000-8000-000000000001',
                        '00000000-0000-4000-8000-000000000002',
                    ],
                    status: 'failed',
                    consolidationModel: MODELS.consolidation.model,
                    reconcileModel: MODELS.reconciliation.model,
                    sourceModel: MODELS.answer.model,
                    attempts: 1,
                    publishedEntryCount: null,
                    errorCode: 'consolidation_curator_failed',
                    createdAt: '2026-09-03T00:00:00.000Z',
                    finishedAt: '2026-09-03T00:00:01.000Z',
                }],
                jobsTruncated: false,
            };
        },
        async formationJob() {
            return consolidationJob('failed');
        },
        async trace(id) {
            return {run: answerRun(id), toolCalls: []};
        },
        async memoryEntries() {
            memorySnapshots += 1;
            return [];
        },
        async tokenMetrics() {
            return emptyTokens();
        },
    };
    const formationWaits = new Map<number, number>();
    const output = `failed-consolidation-audit-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    try {
        const manifest = await runBenchmark({
            datasetName: 'oracle',
            datasetSha256: 'a'.repeat(64),
            questions: [question],
            config: benchmarkConfig(),
            output,
            resume: false,
            client,
            formationJobs: {
                async waitForCompletion(sourceRunId) {
                    const waits = (formationWaits.get(sourceRunId) ?? 0) + 1;
                    formationWaits.set(sourceRunId, waits);
                    return completedFormationJob(sourceRunId);
                },
            },
            models: MODELS,
            runtimeImageId: `sha256:${'8'.repeat(64)}`,
            judgeBundleSha256: 'b'.repeat(64),
            subjectAdapterSha256: 'c'.repeat(64),
            selectionStrategy: 'deterministic_stratified',
        });

        const result = manifest.results[0];
        assert.equal(result?.error, 'Consolidation worker reported 1 failed attempts');
        assert.equal(result?.consolidation?.jobs[0]?.status, 'failed');
        assert.equal(
            result?.consolidation?.jobs[0]?.errorCode,
            'consolidation_curator_failed',
        );
        assert.deepEqual(
            result?.formationJobs[1]?.phases.map((phase) => phase.phase),
            ['extraction', 'reconciliation'],
        );
        assert.deepEqual(
            result?.consolidation?.jobs[0]?.phases.map((phase) => phase.phase),
            ['consolidation'],
        );
        assert.equal(manifest.totals.consolidation.jobsFailed, 1);
        assert.equal(memorySnapshots, 3);
        const checkpoint = new ArtifactStore(output, true).load(
            question.question_id,
            manifest.runFingerprint,
        );
        assert.equal(checkpoint?.consolidation?.jobs[0]?.status, 'failed');
        assert.deepEqual(
            checkpoint?.formationJobs[1]?.phases.map((phase) => phase.phase),
            ['extraction', 'reconciliation'],
        );
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('consolidation validation fails closed when an eligible conversation is absent', () => {
    assert.throws(() => assertConsolidationDrain({
        now: '2026-09-02T00:00:00.000Z',
        consolidation: {queued: 0, scanIterations: 1},
        formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
        drainJobs: [],
        jobs: [],
        jobsTruncated: false,
        expectedConversations: 0,
        memoryChanges: [],
        memoryEntryCountAfter: 0,
    }, [{
        sourceRunId: 2,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
        ],
    }], MODELS), /actual=\[\]/u);
});

void test('runner rejects an injected preview when no anchored recall succeeds', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(answerTrace([]), answerPreparation()),
        /no successful anchored memory_recall/u,
    );
});

void test('runner does not count a failed anchored recall as retrieval', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(answerTrace([{
            ...answerRecall({entity: 'Preference', id: 'drink'}),
            status: 'failure',
        }]), answerPreparation()),
        /no successful anchored memory_recall/u,
    );
});

void test('runner keeps a recovered failed anchor in audit without rejecting the answer', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(answerTrace([
        {
            ...answerRecall({entity: 'Preference', id: 'mistyped'}),
            status: 'failure',
        },
        answerRecall({entity: 'Preference', id: 'drink'}),
    ]), answerPreparation()));
});

void test('runner rejects a recall anchor that was not injected by preparation', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(
            answerTrace([answerRecall({entity: 'Preference', id: 'invented'})]),
            answerPreparation(),
        ),
        /was not injected by automatic preparation or returned/u,
    );
});

void test('runner accepts one narrow discovery recall followed by its exact anchor', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(answerTrace([
        answerRecall({entity: 'Preference', id: 'drink'}),
        answerDiscoveryRecall({entity: 'Episode', id: 'webinar'}),
        answerRecall({entity: 'Episode', id: 'webinar'}, ['summary', 'occurredAt']),
    ]), answerPreparation()));
});

void test('runner rejects discovery without a subsequent anchored recall when preparation is empty', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(
            answerTrace([answerDiscoveryRecall({entity: 'Episode', id: 'webinar'})]),
            emptyAnswerPreparation(),
        ),
        /no successful anchored memory_recall/u,
    );
});

void test('runner accepts discovery followed by its exact anchor when preparation is empty', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(
        answerTrace([
            answerDiscoveryRecall({entity: 'Episode', id: 'webinar'}),
            answerRecall({entity: 'Episode', id: 'webinar'}, ['summary', 'occurredAt']),
        ]),
        emptyAnswerPreparation(),
    ));
});

void test('abstention permits an empty naming search without inventing an anchor', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(
        answerTrace([]),
        emptyAnswerPreparation(),
        {requireAnchoredRecall: false},
    ));
});

void test('abstention may reject irrelevant injected names without reading content fields', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(
        answerTrace([]),
        answerPreparation(),
        {requireAnchoredRecall: false},
    ));
});

void test('abstention still rejects an anchor that naming discovery never exposed', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(
            answerTrace([answerRecall({entity: 'Episode', id: 'invented'})]),
            emptyAnswerPreparation(),
            {requireAnchoredRecall: false},
        ),
        /was not injected by automatic preparation or returned/u,
    );
});

void test('runner accepts entity-specific short naming fields during discovery', () => {
    assert.doesNotThrow(() => assertAnswerRecallUsesAnchoredProjection(answerTrace([
        answerRecall({entity: 'Preference', id: 'drink'}),
        answerDiscoveryRecall({entity: 'Person', id: 'sister'}, ['title', 'fullName']),
    ]), answerPreparation()));
});

void test('runner rejects broad discovery fields', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(answerTrace([
            answerRecall({entity: 'Preference', id: 'drink'}),
            answerDiscoveryRecall({entity: 'Episode', id: 'webinar'}, ['summary']),
        ]), answerPreparation()),
        /may request only short preview fields/u,
    );
});

void test('runner rejects more than one successful discovery recall', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(answerTrace([
            answerRecall({entity: 'Preference', id: 'drink'}),
            answerDiscoveryRecall({entity: 'Episode', id: 'webinar'}),
            answerDiscoveryRecall({entity: 'Episode', id: 'workshop'}),
        ]), answerPreparation()),
        /more than one query-based memory discovery recall/u,
    );
});

void test('runner rejects empty detail fields on an anchored recall', () => {
    assert.throws(
        () => assertAnswerRecallUsesAnchoredProjection(
            answerTrace([
                answerRecall({entity: 'Preference', id: 'drink'}, ['statement', '']),
            ]),
            answerPreparation(),
        ),
        /must select explicit detail fields/u,
    );
});

void test('runner rejects preparation fields outside the exact preview allowlist', () => {
    assert.throws(
        () => assertAnswerPreparation({
            memoryPreparation: answerPreparation([
                'title',
                'name',
                'term',
                'displayName',
                'statement',
            ]),
        }),
        /must use exactly the preview fields/u,
    );
});

void test('runner rejects a duplicated preview field that hides an allowlisted field', () => {
    assert.throws(
        () => assertAnswerPreparation({
            memoryPreparation: answerPreparation(['title', 'name', 'term', 'title']),
        }),
        /must use exactly the preview fields/u,
    );
});

void test('resume rejects checkpoints without the current result schema', () => {
    const output = `resume-schema-test-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const store = new ArtifactStore(output, false);
    const result = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint: 'a'.repeat(64),
        questionId: 'legacy-checkpoint',
        questionType: 'multi-session',
        referenceAnswer: 'answer',
        hypothesis: null,
        attemptedHypothesis: null,
        sessionsAttempted: 0,
        sessionsCompleted: 0,
        runIds: [],
        memoryToolCalls: {},
        agentToolCalls: [],
        memoryPreparations: [],
        formationJobs: [],
        formationTurns: [],
        consolidation: null,
        answerMemoryContract: {
            preparation: 'not_run',
            anchoredRecall: 'not_run',
            issues: [],
        },
        memoryEntries: [],
        postAnswerMemoryEntries: [],
        answerMemoryChanges: [],
        tokens: emptyTokens(),
        formationTokens: emptyTokens(),
        warnings: [],
        error: 'legacy fixture failure',
        durationMs: 0,
    } satisfies QuestionResult;
    try {
        for (const omitted of ['schemaVersion', 'memoryPreparations'] as const) {
            store.save(result);
            assert.throws(
                () => new ArtifactStore(output, true).load(result.questionId, 'b'.repeat(64)),
                /incompatible with benchmark schema|different benchmark dataset, runtime image, or config/u,
            );
            const checkpointFile = path.join(
                outputDirectory,
                'results',
                questionCheckpointFileName(result.questionId),
            );
            const checkpoint = JSON.parse(
                fs.readFileSync(checkpointFile, 'utf8'),
            ) as Record<string, unknown>;
            delete checkpoint[omitted];
            fs.writeFileSync(checkpointFile, `${JSON.stringify(checkpoint)}\n`);
            assert.throws(
                () => new ArtifactStore(output, true).load(result.questionId, result.runFingerprint),
                new RegExp(`incompatible with benchmark schema ${String(BENCHMARK_SCHEMA_VERSION)}`, 'u'),
            );
        }
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

function answerRecall(
    anchor: {entity: string; id: string},
    fields: string[] = ['statement'],
): EvalTrace['toolCalls'][number] {
    return {
        id: 1,
        runId: 2,
        agentName: 'assistant',
        toolName: 'memory_recall',
        params: {anchor, fields},
        response: {},
        status: 'success',
        errorType: null,
        durationMs: 5,
        createdAt: new Date(0).toISOString(),
    };
}

function answerDiscoveryRecall(
    hit: {entity: string; id: string},
    fields: string[] = ['title'],
): EvalTrace['toolCalls'][number] {
    return {
        id: 2,
        runId: 2,
        agentName: 'assistant',
        toolName: 'memory_recall',
        params: {query: 'named event', entities: [hit.entity], fields},
        response: {hits: [hit]},
        status: 'success',
        errorType: null,
        durationMs: 5,
        createdAt: new Date(0).toISOString(),
    };
}

function answerTrace(toolCalls: EvalTrace['toolCalls']): EvalTrace {
    return {run: {id: 2, status: 'completed'}, toolCalls};
}

function answerPreparation(
    fields: string[] = ['title', 'name', 'term', 'displayName'],
): MemoryPreparationTrace {
    return {
        status: 'completed',
        source: 'currentMessage',
        query: 'tea',
        entities: ['Preference'],
        fields,
        limit: 25,
        maxBytes: 2048,
        hitCount: 1,
        includedCount: 1,
        omittedCount: 0,
        candidateBytes: 128,
        topicalInjectedBytes: 128,
        injectedBytes: 128,
        hits: [{
            entity: 'Preference',
            id: 'drink',
            score: 0.9,
            updatedAt: new Date(0).toISOString(),
            observedAt: null,
            data: {title: 'Tea preference'},
            included: true,
        }],
        standingHitCount: 0,
        standingIncludedCount: 0,
        standingOmittedCount: 0,
        standingCandidateBytes: 0,
        standingInjectedBytes: 0,
        standingHits: [],
        projectionHitCount: 0,
        projectionIncludedCount: 0,
        projectionOmittedCount: 0,
        projectionCandidateBytes: 0,
        projectionInjectedBytes: 0,
        projectionHits: [],
        reason: null,
    };
}

function emptyAnswerPreparation(): MemoryPreparationTrace {
    return {
        ...answerPreparation(),
        hitCount: 0,
        includedCount: 0,
        candidateBytes: 0,
        topicalInjectedBytes: 0,
        injectedBytes: 0,
        hits: [],
    };
}

function benchmarkConfig(): ReturnType<typeof BenchmarkConfigSchema.parse> {
    return BenchmarkConfigSchema.parse({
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
    });
}

function emptyTokens(): QuestionResult['tokens'] {
    return {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
}

function completedFormationJob(sourceRunId: number) {
    const jobId = `00000000-0000-4000-8000-${String(sourceRunId).padStart(12, '0')}`;
    return {
        jobId,
        jobKind: 'turn' as const,
        sourceRunId,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: 'formation-v1',
        extractionModel: MODELS.extraction.model,
        consolidationModel: null,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: MODELS.answer.model,
        sourceReasoningEffort: 'low',
        memoryDefinitionDigest: 'memory-definition',
        leaseEpoch: 1,
        status: 'completed' as const,
        attempts: 1,
        extractedCandidates: 0,
        decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
        publishedGraphEntries: 0,
        publishedEntryCount: 0,
        evidenceRegistry: {version: 1 as const, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        admission: null,
        phaseAuditComplete: true as const,
        phasesTruncated: false as const,
        phases: formationPhases(sourceRunId),
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 10,
    };
}

function failedFormationJob(sourceRunId: number, errorCode: string) {
    const jobId = `00000000-0000-4000-8000-${String(sourceRunId).padStart(12, '0')}`;
    return {
        jobId,
        jobKind: 'turn' as const,
        sourceRunId,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: 'formation-v1',
        extractionModel: MODELS.extraction.model,
        consolidationModel: null,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: MODELS.answer.model,
        sourceReasoningEffort: 'low',
        memoryDefinitionDigest: 'memory-definition',
        leaseEpoch: 1,
        status: 'failed' as const,
        attempts: 1,
        extractedCandidates: 0,
        decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
        publishedGraphEntries: 0,
        publishedEntryCount: null,
        evidenceRegistry: {version: 1 as const, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        admission: null,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: [formationPhase(jobId, 'extraction', MODELS.extraction.model, 'failed')],
        errorCode,
        errorMessage: `${errorCode} detail`,
        errorAt: '2026-09-03T00:00:01.000Z',
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1_000,
    };
}

function auditMemoryEntry(statement: string) {
    return {
        entity: 'Fact',
        id: 'formation-failure-snapshot',
        system: {claimAttribute: 'formation-failure-snapshot'},
        data: {statement},
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:00.000Z',
    };
}

function answerRun(id: number): EvalTrace['run'] {
    return {
        id,
        status: 'completed',
        provider: MODELS.answer.provider,
        model: MODELS.answer.model,
        reasoningEffort: 'low',
    };
}

function formationPhases(sourceRunId: number) {
    const jobId = `00000000-0000-4000-8000-${String(sourceRunId).padStart(12, '0')}`;
    return [
        formationPhase(jobId, 'extraction', MODELS.extraction.model),
        formationPhase(jobId, 'reconciliation', MODELS.reconciliation.model),
    ];
}

function formationPhase(
    jobId: string,
    phase: 'extraction' | 'reconciliation' | 'consolidation',
    model: string,
    status: 'completed' | 'failed' = 'completed',
): EvalFormationExactPhase {
    const phaseAudit = {
        jobId,
        jobKind: 'turn' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase,
        provider: 'openai',
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1,
    };
    return status === 'failed'
        ? {...phaseAudit, status: 'failed', errorCode: 'formation_failed'}
        : {...phaseAudit, status: 'completed', errorCode: null};
}

function unexpectedClient(): SproutClient {
    return {
        async seedCredentials() {
            throw new Error('unexpected credential seed');
        },
        async provisionConversationAuthors() {
            throw new Error('unexpected author provision');
        },
        async replayTurn() {
            throw new Error('unexpected replay');
        },
        async run() {
            throw new Error('unexpected run');
        },
        async trace() {
            throw new Error('unexpected trace');
        },
        async drainFormation() {
            throw new Error('unexpected formation drain');
        },
        async formationJob() {
            throw new Error('unexpected exact formation job query');
        },
        async memoryEntries() {
            throw new Error('unexpected memory query');
        },
        async tokenMetrics() {
            throw new Error('unexpected metrics query');
        },
    };
}

function consolidationJob(
    status: 'completed' | 'failed',
): Exclude<EvalFormationByJobResponse, {status: 'missing'}> {
    const jobId = '00000000-0000-4000-8000-000000000010';
    const failed = status === 'failed';
    return {
        status,
        jobId,
        jobKind: 'consolidation',
        sourceRunId: 2,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
        ],
        curatorVersion: 'formation-v1',
        extractionModel: MODELS.consolidation.model,
        consolidationModel: MODELS.consolidation.model,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: MODELS.answer.model,
        sourceReasoningEffort: 'low',
        memoryDefinitionDigest: 'memory-definition',
        attempts: 1,
        leaseEpoch: 1,
        evidenceRegistry: {version: 1, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        publishedEntryCount: failed ? null : 1,
        errorCode: failed ? 'consolidation_curator_failed' : null,
        errorMessage: failed ? 'curator repair failed before its second dispatch' : null,
        errorAt: failed ? '2026-09-03T00:00:01.000Z' : null,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        admission: null,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: failed
            ? [exactFormationPhase(jobId, 'consolidation', 'failed', true)]
            : [
                exactFormationPhase(jobId, 'consolidation', 'completed'),
                exactFormationPhase(jobId, 'reconciliation', 'completed'),
            ],
    };
}

function exactFormationPhase(
    jobId: string,
    phase: 'consolidation' | 'reconciliation',
    status: 'completed' | 'failed',
    repairedBeforeRedispatch = false,
): EvalFormationExactPhase {
    const phaseAudit = {
        jobId,
        jobKind: 'consolidation' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase,
        provider: 'openai',
        model: phase === 'consolidation'
            ? MODELS.consolidation.model
            : MODELS.reconciliation.model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: repairedBeforeRedispatch ? 1 : 0,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1_000,
    };
    return status === 'failed'
        ? {...phaseAudit, status: 'failed', errorCode: 'consolidation_curator_failed'}
        : {...phaseAudit, status: 'completed', errorCode: null};
}
