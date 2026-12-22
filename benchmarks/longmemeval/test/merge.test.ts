import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
    ArtifactStore,
    BENCHMARK_SCHEMA_VERSION,
    deriveBenchmarkTotals,
    type BenchmarkManifest,
    type QuestionResult,
} from '../src/artifacts';
import {mergeBenchmarkRuns} from '../src/merge';
import {ARTIFACTS_ROOT} from '../src/paths';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    loadModelBindings,
    modelContractFingerprint,
} from '../src/models';
import {sealBenchmarkRunContract} from '../src/run-integrity';

const MODELS = loadModelBindings();

void test('merge combines compatible disjoint benchmark shards with provenance', () => {
    const suffix = randomUUID();
    const inputs = [`merge-test-a-${suffix}`, `merge-test-b-${suffix}`];
    const output = `merge-test-output-${suffix}`;
    const directories = [...inputs, output].map((name) => path.join(ARTIFACTS_ROOT, name));
    try {
        writeShard(inputs[0]!, 'question-a', 3);
        writeShard(inputs[1]!, 'question-b', 5);

        const merged = mergeBenchmarkRuns({inputs, output});

        assert.equal(merged.totals.completed, 2);
        assert.equal(merged.totals.tokens.inputTokens, 8);
        assert.deepEqual(merged.dataset.selectedQuestionIds, ['question-a', 'question-b']);
        assert.equal(merged.campaign?.shardCount, 2);
        assert.equal(merged.campaign?.resumable, false);
        assert.equal(merged.campaign?.checkpointStorage, 'source_shards');
        assert.ok(merged.results.every((result) => (
            result.runFingerprint === merged.runFingerprint
        )));
        assert.deepEqual(
            merged.campaign?.shards.map((shard) => shard.output),
            inputs,
        );
        assert.deepEqual(
            fs.readdirSync(path.join(ARTIFACTS_ROOT, output, 'results')),
            [],
        );
        assert.throws(
            () => new ArtifactStore(output, true),
            /Merged campaign artifact is non-resumable by contract.*source shard/u,
        );
        assert.throws(
            () => mergeBenchmarkRuns({inputs, output}),
            /Merged campaign artifact already exists and is non-resumable/u,
        );
        assert.deepEqual(
            fs.readFileSync(path.join(ARTIFACTS_ROOT, output, 'hypotheses.jsonl'), 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as unknown),
            [
                {question_id: 'question-a', hypothesis: 'answer-question-a'},
                {question_id: 'question-b', hypothesis: 'answer-question-b'},
            ],
        );
    } finally {
        for (const directory of directories) fs.rmSync(directory, {recursive: true, force: true});
    }
});

void test('merge rejects a checkpoint that differs from the sealed manifest projection', () => {
    const suffix = randomUUID();
    const input = `merge-tampered-checkpoint-${suffix}`;
    const output = `merge-tampered-output-${suffix}`;
    const directories = [input, output].map((name) => path.join(ARTIFACTS_ROOT, name));
    try {
        writeShard(input, 'question-a', 3);
        const runContract = runContractFor('question-a');
        const store = new ArtifactStore(input, true);
        store.save(questionResult('question-a', runContract.fingerprint, 99));

        assert.throws(
            () => mergeBenchmarkRuns({inputs: [input], output}),
            /checkpoints differ from its sealed manifest results/u,
        );
    } finally {
        for (const directory of directories) fs.rmSync(directory, {recursive: true, force: true});
    }
});

void test('merge rejects shards with different immutable campaign input snapshots', () => {
    const suffix = randomUUID();
    const inputs = [`merge-input-a-${suffix}`, `merge-input-b-${suffix}`];
    const output = `merge-input-output-${suffix}`;
    const directories = [...inputs, output].map((name) => path.join(ARTIFACTS_ROOT, name));
    try {
        writeShard(inputs[0]!, 'question-a', 3, '1'.repeat(64));
        writeShard(inputs[1]!, 'question-b', 5, '2'.repeat(64));

        assert.throws(
            () => mergeBenchmarkRuns({inputs, output}),
            /different dataset, runtime image, or Sprout contract/u,
        );
    } finally {
        for (const directory of directories) fs.rmSync(directory, {recursive: true, force: true});
    }
});

function writeShard(
    output: string,
    questionId: string,
    inputTokens: number,
    campaignInputSha256: string | null = null,
): void {
    const runContract = runContractFor(questionId, campaignInputSha256);
    const result = questionResult(questionId, runContract.fingerprint, inputTokens);
    const store = new ArtifactStore(output, false);
    store.save(result);
    store.finalize(manifest(result, runContract));
}

function questionResult(questionId: string, runFingerprint: string, inputTokens: number): QuestionResult {
    return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint,
        questionId,
        questionType: 'single-session-user',
        referenceAnswer: 'answer',
        hypothesis: `answer-${questionId}`,
        attemptedHypothesis: null,
        sessionsAttempted: 1,
        sessionsCompleted: 1,
        runIds: [1],
        memoryToolCalls: {},
        agentToolCalls: [],
        memoryPreparations: [answerPreparation(1)],
        formationJobs: [skippedFormationJob(1)],
        formationTurns: [],
        consolidation: {
            now: '2026-09-03T00:00:00.000Z',
            consolidation: {queued: 0, scanIterations: 1},
            formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
            drainJobs: [],
            jobs: [],
            jobsTruncated: false,
            expectedConversations: 0,
            memoryChanges: [],
            memoryEntryCountAfter: 0,
        },
        answerMemoryContract: {preparation: 'passed', anchoredRecall: 'passed', issues: []},
        memoryEntries: [],
        postAnswerMemoryEntries: [],
        answerMemoryChanges: [],
        tokens: {inputTokens, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0},
        formationTokens: {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0},
        warnings: [],
        error: null,
        durationMs: 1,
    };
}

function answerPreparation(runId: number) {
    return {
        runId,
        phase: 'answer' as const,
        sessionIndex: null,
        turnId: null,
        status: 'completed' as const,
        source: 'currentMessage' as const,
        query: 'question',
        entities: null,
        fields: [],
        limit: null,
        maxBytes: null,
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
    };
}

function skippedFormationJob(sourceRunId: number) {
    return {
        sourceRunId,
        status: 'skipped' as const,
        skipReason: 'question_only' as const,
        admission: {
            status: 'skipped' as const,
            reason: 'question_only',
            recordedAt: '2026-09-03T00:00:00.000Z',
            availableAt: null,
        },
        phases: [],
        attempts: 0,
        extractedCandidates: 0,
        decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
        publishedGraphEntries: 0,
        candidates: [],
        decisions: [],
        records: [],
        durationMs: null,
    };
}

function manifest(
    result: QuestionResult,
    runContract: ReturnType<typeof runContractFor>,
): BenchmarkManifest {
    return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: `run-${result.questionId}`,
        createdAt: '2026-08-31T00:00:00.000Z',
        completedAt: '2026-08-31T00:01:00.000Z',
        upstreamCommit: 'abc123',
        runFingerprint: runContract.fingerprint,
        runContract,
        dataset: {
            name: 'oracle',
            sha256: 'c'.repeat(64),
            questionCount: 1,
            selectedQuestionIds: [result.questionId],
            selectionStrategy: 'deterministic_stratified',
        },
        sprout: {
            agentName: 'assistant',
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
            serverMode: 'managed',
            formationMode: 'auto',
            formationSourceAgentName: 'assistant',
            models: MODELS,
            modelContractFingerprint: modelContractFingerprint(MODELS),
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: 604_800_000,
            image: 'sprout:longmemeval',
            imageId: `sha256:${'d'.repeat(64)}`,
            judgeBundleSha256: 'e'.repeat(64),
            subjectAdapterSha256: 'f'.repeat(64),
        },
        totals: deriveBenchmarkTotals([result]),
        results: [result],
    };
}

function runContractFor(questionId: string, campaignInputSha256: string | null = null) {
    return sealBenchmarkRunContract({
        version: 1,
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        kind: 'run',
        dataset: {
            name: 'oracle',
            sha256: 'c'.repeat(64),
            selectedQuestionIds: [questionId],
            selectionStrategy: 'deterministic_stratified',
        },
        upstreamCommit: 'abc123',
        runtime: {
            serverMode: 'managed',
            image: 'sprout:longmemeval',
            imageId: `sha256:${'d'.repeat(64)}`,
            judgeBundleSha256: 'e'.repeat(64),
            requestTimeoutMs: 60_000,
        },
        sprout: {
            agentName: 'assistant',
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
        },
        formation: {
            mode: 'auto',
            sourceAgentName: 'assistant',
            consolidationInactivityMs: 604_800_000,
        },
        models: MODELS,
        modelContractFingerprint: modelContractFingerprint(MODELS),
        retrieval: LONGMEM_RETRIEVAL_CONTRACT,
        subjectAdapter: {version: 1, sha256: 'f'.repeat(64)},
        campaignInputSha256,
        campaignShards: null,
    });
}
