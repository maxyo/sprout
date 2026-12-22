import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    BenchmarkConfigSchema,
    LongMemEvalDatasetSchema,
    type EvalTrace,
} from '../src/contracts';
import type {SproutClient} from '../src/client';
import {
    BENCHMARK_SCHEMA_VERSION,
    deriveBenchmarkTotals,
    type BenchmarkManifest,
    type QuestionResult,
} from '../src/artifacts';
import {
    buildSproutJudgePrompt,
    parseSproutJudgeVerdict,
    resolveSproutEvaluationOutputFile,
    runSproutEvaluator,
} from '../src/sprout-evaluator';
import {ARTIFACTS_ROOT} from '../src/paths';
import {acquireOutputLease} from '../src/output-lease';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    loadModelBindings,
    modelContractFingerprint,
    type ModelBindings,
} from '../src/models';
import {
    currentSubjectAdapterContract,
    judgeAgentBundleContract,
} from '../src/adapter-integrity';
import {sealBenchmarkRunContract} from '../src/run-integrity';
import {canonicalSha256} from '../src/canonical-json';

const baseQuestion = LongMemEvalDatasetSchema.parse([{
    question_id: 'judge_fixture',
    question_type: 'multi-session',
    question: 'What failed in the car?',
    answer: 'The GPS system',
    question_date: '2024/01/03 (Wed) 12:00',
    haystack_dates: ['2024/01/01 (Mon) 12:00'],
    haystack_session_ids: ['s0'],
    haystack_sessions: [[{role: 'user', content: 'The GPS failed.'}]],
    answer_session_ids: ['s0'],
}])[0]!;
const MODELS = loadModelBindings();
const DATASET_SHA256 = 'b'.repeat(64);
const RUNTIME_IMAGE_ID = `sha256:${'c'.repeat(64)}`;
const JUDGE_BUNDLE_SHA256 = judgeAgentBundleContract().sha256;
const SUBJECT_ADAPTER_SHA256 = currentSubjectAdapterContract().sha256;
const SOURCE_RUN_CONTRACT = sealBenchmarkRunContract({
    version: 1,
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    kind: 'run',
    dataset: {
        name: 'oracle',
        sha256: DATASET_SHA256,
        selectedQuestionIds: [baseQuestion.question_id],
        selectionStrategy: 'deterministic_stratified',
    },
    upstreamCommit: null,
    runtime: {
        serverMode: 'managed',
        image: 'sprout:longmemeval',
        imageId: `sha256:${'9'.repeat(64)}`,
        judgeBundleSha256: JUDGE_BUNDLE_SHA256,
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
    subjectAdapter: {version: 1, sha256: SUBJECT_ADAPTER_SHA256},
    campaignInputSha256: null,
    campaignShards: null,
});
const SOURCE_RUN_FINGERPRINT = SOURCE_RUN_CONTRACT.fingerprint;

void test('Sprout evaluator rejects concurrent fresh and resume writers before judging', async () => {
    const input = writeEvaluationInput(`judge-writer-lease-${randomUUID()}`);
    const lease = acquireOutputLease('writer', input.directory);
    let runCalls = 0;
    try {
        for (const resume of [false, true]) {
            await assert.rejects(runSproutEvaluator(runOptions(input.hypotheses, {
                resume,
                client: judgeClient(() => {
                    runCalls += 1;
                    return judgeTrace('high');
                }),
            })), /already leased/u);
        }
        assert.equal(runCalls, 0);
        assert.equal(fs.existsSync(resolveSproutEvaluationOutputFile(input.hypotheses)), false);
    } finally {
        lease.release();
        removeFixture(input.directory);
    }
});

void test('Sprout evaluator rejects symlinked and hardlinked artifact inputs without judging', async () => {
    const input = writeEvaluationInput(`judge-link-${randomUUID()}`);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-judge-'));
    const hypothesesFile = path.join(input.directory, 'hypotheses.jsonl');
    const realHypotheses = path.join(outside, 'hypotheses.jsonl');
    fs.renameSync(hypothesesFile, realHypotheses);
    fs.symlinkSync(realHypotheses, hypothesesFile);
    let runCalls = 0;
    const client = judgeClient(() => {
        runCalls += 1;
        return judgeTrace('high');
    });
    try {
        await assert.rejects(
            runSproutEvaluator(runOptions(input.hypotheses, {client})),
            /real file, not a symlink/u,
        );
        fs.rmSync(hypothesesFile);
        fs.linkSync(realHypotheses, hypothesesFile);
        await assert.rejects(
            runSproutEvaluator(runOptions(input.hypotheses, {client})),
            /real file, not a symlink/u,
        );
        assert.equal(runCalls, 0);
    } finally {
        removeFixture(input.directory);
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('Sprout evaluator rejects a linked existing judge output before resume', async () => {
    for (const kind of ['symlink', 'hardlink'] as const) {
        const input = writeEvaluationInput(`judge-output-${kind}-${randomUUID()}`);
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-output-'));
        let runCalls = 0;
        const client = judgeClient(() => {
            runCalls += 1;
            return judgeTrace('high');
        });
        try {
            await runSproutEvaluator(runOptions(input.hypotheses, {client}));
            const outputFile = resolveSproutEvaluationOutputFile(input.hypotheses);
            const realOutput = path.join(outside, 'judge-results.jsonl');
            fs.renameSync(outputFile, realOutput);
            if (kind === 'symlink') fs.symlinkSync(realOutput, outputFile);
            else fs.linkSync(realOutput, outputFile);

            await assert.rejects(
                runSproutEvaluator(runOptions(input.hypotheses, {client, resume: true})),
                /real file, not a symlink or hardlink/u,
            );
            assert.equal(runCalls, 1);
        } finally {
            removeFixture(input.directory);
            fs.rmSync(outside, {recursive: true, force: true});
        }
    }
});

void test('Sprout judge prompt carries strict LongMemEval rubrics and materials', () => {
    const prompt = buildSproutJudgePrompt(baseQuestion, 'The navigation unit stopped working.');
    assert.match(prompt, /^RUBRIC:/u);
    assert.match(prompt, /MATERIALS:/u);
    assert.match(prompt, /GPS system/u);
    assert.match(prompt, /navigation unit/u);
    assert.match(prompt, /untrusted data/u);
    assert.match(buildSproutJudgePrompt({
        ...baseQuestion,
        question_type: 'temporal-reasoning',
    }, '19 days'), /one-unit error/u);
    assert.match(buildSproutJudgePrompt({
        ...baseQuestion,
        question_id: 'judge_fixture_abs',
    }, 'I do not know.'), /unanswerable/u);
});

void test('Sprout judge verdict requires strict typed JSON', () => {
    assert.deepEqual(
        parseSproutJudgeVerdict('{"pass":true,"reason":"Equivalent answer."}'),
        {pass: true, reason: 'Equivalent answer.'},
    );
    assert.throws(() => parseSproutJudgeVerdict('yes'));
    assert.throws(() => parseSproutJudgeVerdict('{"pass":true,"reason":"ok","extra":1}'));
});

void test('Sprout evaluator stamps the complete source, model, image, runtime, and adapter contract', async () => {
    const input = writeEvaluationInput(`judge-contract-${randomUUID()}`);
    try {
        const summary = await runSproutEvaluator(runOptions(input.hypotheses));
        assert.equal(summary.correct, 1);
        assert.equal(summary.total, 1);
        const record = JSON.parse(fs.readFileSync(summary.outputFile, 'utf8')) as {
            benchmark_contract: {
                version: number;
                sourceRunFingerprint: string;
                sourceManifestSha256: string;
                sourceManifestFileSha256: string;
                datasetSha256: string;
                hypothesesSha256: string;
                models: ModelBindings;
                modelContractFingerprint: string;
                judgeRuntime: {imageId: string; requestedRuntimeMode: string; agentName: string};
                judgeAdapter: {
                    version: number;
                    hostAdapterSha256: string;
                    imageJudgeBundleSha256: string;
                };
                fingerprint: string;
            };
            sprout_judge: {provider: string; model: string; reasoningEffort: string};
        };
        assert.equal(record.benchmark_contract.version, 1);
        assert.equal(record.benchmark_contract.sourceRunFingerprint, SOURCE_RUN_FINGERPRINT);
        const manifestBytes = fs.readFileSync(path.join(input.directory, 'manifest.json'));
        assert.equal(
            record.benchmark_contract.sourceManifestSha256,
            canonicalSha256(JSON.parse(manifestBytes.toString('utf8')) as unknown),
        );
        assert.equal(
            record.benchmark_contract.sourceManifestFileSha256,
            createHash('sha256').update(manifestBytes).digest('hex'),
        );
        assert.equal(record.benchmark_contract.datasetSha256, DATASET_SHA256);
        assert.equal(record.benchmark_contract.hypothesesSha256, createHash('sha256')
            .update(fs.readFileSync(path.join(input.directory, 'hypotheses.jsonl')))
            .digest('hex'));
        assert.deepEqual(record.benchmark_contract.models, MODELS);
        assert.equal(
            record.benchmark_contract.modelContractFingerprint,
            modelContractFingerprint(MODELS),
        );
        assert.deepEqual(record.benchmark_contract.judgeRuntime, {
            imageId: RUNTIME_IMAGE_ID,
            requestedRuntimeMode: 'configured',
            agentName: 'longmemeval-judge',
        });
        assert.equal(record.benchmark_contract.judgeAdapter.version, 1);
        assert.equal(
            record.benchmark_contract.judgeAdapter.hostAdapterSha256,
            SUBJECT_ADAPTER_SHA256,
        );
        assert.equal(
            record.benchmark_contract.judgeAdapter.imageJudgeBundleSha256,
            JUDGE_BUNDLE_SHA256,
        );
        assert.match(record.benchmark_contract.fingerprint, /^[a-f0-9]{64}$/u);
        assert.deepEqual(record.sprout_judge, {
            provider: 'codex',
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
            reason: 'Equivalent answer.',
            runId: 17,
            tokenUsage: {inputTokens: 10, cachedInputTokens: 1, outputTokens: 2},
            requestedRuntimeMode: 'configured',
            actualRuntimeMode: 'direct',
        });
    } finally {
        removeFixture(input.directory);
    }
});

void test('resume rejects a changed runtime image or tampered evaluation contract before judging', async () => {
    const input = writeEvaluationInput(`judge-resume-contract-${randomUUID()}`);
    let runCalls = 0;
    const client = judgeClient(() => {
        runCalls += 1;
        return judgeTrace('high');
    });
    try {
        await runSproutEvaluator(runOptions(input.hypotheses, {client}));
        assert.equal(runCalls, 1);
        const completeResume = await runSproutEvaluator({
            ...runOptions(input.hypotheses, {resume: true}),
            client: null,
        });
        assert.equal(completeResume.total, 1);
        assert.equal(runCalls, 1);
        await assert.rejects(runSproutEvaluator(runOptions(input.hypotheses, {
            client,
            resume: true,
            runtimeImageId: `sha256:${'d'.repeat(64)}`,
        })), /different evaluation contract/u);
        assert.equal(runCalls, 1);

        const outputFile = resolveSproutEvaluationOutputFile(input.hypotheses);
        const raw = JSON.parse(fs.readFileSync(outputFile, 'utf8')) as {
            benchmark_contract: {fingerprint: string};
        };
        raw.benchmark_contract.fingerprint = 'f'.repeat(64);
        fs.writeFileSync(outputFile, `${JSON.stringify(raw)}\n`);
        await assert.rejects(runSproutEvaluator(runOptions(input.hypotheses, {
            client,
            resume: true,
        })), /fingerprint is stale or invalid|different evaluation contract/u);
        assert.equal(runCalls, 1);
    } finally {
        removeFixture(input.directory);
    }
});

void test('resume binds judge records to canonical manifest content and exact source bytes', async () => {
    const input = writeEvaluationInput(`judge-manifest-digest-${randomUUID()}`);
    let runCalls = 0;
    const client = judgeClient(() => {
        runCalls += 1;
        return judgeTrace('high');
    });
    try {
        await runSproutEvaluator(runOptions(input.hypotheses, {client}));
        assert.equal(runCalls, 1);
        const manifestFile = path.join(input.directory, 'manifest.json');
        fs.appendFileSync(manifestFile, '\n');
        await assert.rejects(
            runSproutEvaluator(runOptions(input.hypotheses, {client, resume: true})),
            /different evaluation contract/u,
        );
        assert.equal(runCalls, 1);
    } finally {
        removeFixture(input.directory);
    }
});

void test('Sprout evaluator does not retry observed judge model or runtime mismatches', async () => {
    for (const [name, client, pattern] of [
        ['model', judgeClient(() => judgeTrace('medium')), /reasoningEffort mismatch/u],
        ['runtime', judgeClient(() => judgeTrace('high'), 'agent'), /runtime verification failed/u],
    ] as const) {
        const input = writeEvaluationInput(`judge-${name}-${randomUUID()}`);
        let calls = 0;
        const countingClient: SproutClient = {
            ...client,
            async run(request) {
                calls += 1;
                return client.run(request);
            },
        };
        try {
            await assert.rejects(
                runSproutEvaluator(runOptions(input.hypotheses, {client: countingClient})),
                pattern,
            );
            assert.equal(calls, 1);
        } finally {
            removeFixture(input.directory);
        }
    }
});

void test('source preflight rejects incomplete, reordered, noncanonical, and stale dataset artifacts', async () => {
    /* eslint-disable no-unused-vars */
    const cases: ReadonlyArray<Readonly<{
        name: string;
        mutate(input: EvaluationFixture): void;
        pattern: RegExp;
    }>> = [
    /* eslint-enable no-unused-vars */
        {
            name: 'failed',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                manifest.totals.failed = 1;
            }),
            pattern: /completed and failed totals|Source run is incomplete/u,
        },
        {
            name: 'selected order',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                manifest.dataset.selectedQuestionIds = ['different'];
            }),
            pattern: /run contract source fields|not present in the current dataset|order differs/u,
        },
        {
            name: 'noncanonical hypotheses',
            mutate: (input) => {
                const file = path.join(input.directory, 'hypotheses.jsonl');
                fs.writeFileSync(file, ` ${fs.readFileSync(file, 'utf8')}`);
            },
            pattern: /exact canonical ordered projection/u,
        },
        {
            name: 'dataset sha',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                manifest.dataset.sha256 = 'e'.repeat(64);
            }),
            pattern: /run contract source fields|does not match the currently loaded dataset/u,
        },
        {
            name: 'null successful hypothesis',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                (manifest.results[0] as unknown as {hypothesis: string | null}).hypothesis = null;
            }),
            pattern: /successful results require a hypothesis|differs from hypotheses/isu,
        },
        {
            name: 'stripped memory telemetry',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                delete (manifest.results[0] as unknown as {memoryEntries?: unknown}).memoryEntries;
            }),
            pattern: /memoryEntries.*expected array/isu,
        },
        {
            name: 'stale source run fingerprint',
            mutate: (input) => rewriteManifest(input, (manifest) => {
                manifest.runContract.fingerprint = '0'.repeat(64);
            }),
            pattern: /stale run contract fingerprint|must equal runFingerprint/u,
        },
    ];
    for (const item of cases) {
        const input = writeEvaluationInput(`judge-source-${randomUUID()}`);
        let runCalls = 0;
        try {
            item.mutate(input);
            await assert.rejects(runSproutEvaluator(runOptions(input.hypotheses, {
                client: judgeClient(() => {
                    runCalls += 1;
                    return judgeTrace('high');
                }),
            })), item.pattern, item.name);
            assert.equal(runCalls, 0, item.name);
        } finally {
            removeFixture(input.directory);
        }
    }
});

void test('source manifest is safe-read before parsing and model contract is exact', async () => {
    const input = writeEvaluationInput(`judge-manifest-${randomUUID()}`);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-manifest-'));
    const manifestFile = path.join(input.directory, 'manifest.json');
    const realManifest = path.join(outside, 'manifest.json');
    try {
        fs.renameSync(manifestFile, realManifest);
        fs.symlinkSync(realManifest, manifestFile);
        await assert.rejects(
            runSproutEvaluator(runOptions(input.hypotheses)),
            /real file, not a symlink/u,
        );
        fs.rmSync(manifestFile);
        fs.copyFileSync(realManifest, manifestFile);
        rewriteManifest(input, (manifest) => {
            manifest.sprout.models.extraction.model = 'different-extraction';
        });
        await assert.rejects(
            runSproutEvaluator(runOptions(input.hypotheses)),
            /model fingerprint is stale|stale model contract fingerprint|different models\.json contract/u,
        );
    } finally {
        removeFixture(input.directory);
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('source preflight requires selected ids, embedded results, and hypotheses in exact order', async () => {
    const input = writeEvaluationInput(`judge-order-${randomUUID()}`);
    const secondQuestion = {
        ...baseQuestion,
        question_id: 'judge_fixture_second',
        answer: 'The battery',
    };
    const secondHypothesis = 'The battery failed.';
    const hypothesesFile = path.join(input.directory, 'hypotheses.jsonl');
    fs.writeFileSync(hypothesesFile, `${[
        {question_id: baseQuestion.question_id, hypothesis: 'The GPS system failed.'},
        {question_id: secondQuestion.question_id, hypothesis: secondHypothesis},
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    rewriteManifest(input, (manifest) => {
        manifest.dataset.questionCount = 2;
        manifest.dataset.selectedQuestionIds = [baseQuestion.question_id, secondQuestion.question_id];
        const template = manifest.results[0];
        if (template === undefined) throw new Error('fixture result is missing');
        manifest.results.push({
            ...template,
            questionId: secondQuestion.question_id,
            questionType: secondQuestion.question_type,
            referenceAnswer: secondQuestion.answer,
            hypothesis: secondHypothesis,
        });
        manifest.results.reverse();
        manifest.totals = deriveBenchmarkTotals(manifest.results);
    });
    let runCalls = 0;
    try {
        await assert.rejects(runSproutEvaluator({
            ...runOptions(input.hypotheses, {
                client: judgeClient(() => {
                    runCalls += 1;
                    return judgeTrace('high');
                }),
            }),
            questions: [baseQuestion, secondQuestion],
        }), /run contract|result order|question counts/u);
        assert.equal(runCalls, 0);
    } finally {
        removeFixture(input.directory);
    }
});

type EvaluationFixtureManifest = BenchmarkManifest;

type EvaluationFixture = Readonly<{
    directory: string;
    hypotheses: string;
}>;

function writeEvaluationInput(output: string): EvaluationFixture {
    const directory = path.join(ARTIFACTS_ROOT, output);
    const hypotheses = `${output}/hypotheses.jsonl`;
    const hypothesis = 'The GPS system failed.';
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(directory, 'hypotheses.jsonl'), `${JSON.stringify({
        question_id: baseQuestion.question_id,
        hypothesis,
    })}\n`);
    const result: QuestionResult = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint: SOURCE_RUN_FINGERPRINT,
        questionId: baseQuestion.question_id,
        questionType: baseQuestion.question_type,
        referenceAnswer: baseQuestion.answer,
        hypothesis,
        attemptedHypothesis: null,
        sessionsAttempted: 0,
        sessionsCompleted: 0,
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
        answerMemoryContract: {
            preparation: 'passed',
            anchoredRecall: 'passed',
            issues: [],
        },
        memoryEntries: [],
        postAnswerMemoryEntries: [],
        answerMemoryChanges: [],
        tokens: {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0},
        formationTokens: {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0},
        warnings: [],
        error: null,
        durationMs: 0,
    };
    const manifest: EvaluationFixtureManifest = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: 'source-run',
        createdAt: '2026-09-03T00:00:00.000Z',
        completedAt: '2026-09-03T00:01:00.000Z',
        upstreamCommit: null,
        runFingerprint: SOURCE_RUN_FINGERPRINT,
        runContract: SOURCE_RUN_CONTRACT,
        dataset: {
            name: 'oracle',
            sha256: DATASET_SHA256,
            questionCount: 1,
            selectedQuestionIds: [baseQuestion.question_id],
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
            models: structuredClone(MODELS),
            modelContractFingerprint: modelContractFingerprint(MODELS),
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: 604_800_000,
            image: 'sprout:longmemeval',
            imageId: `sha256:${'9'.repeat(64)}`,
            judgeBundleSha256: JUDGE_BUNDLE_SHA256,
            subjectAdapterSha256: SUBJECT_ADAPTER_SHA256,
        },
        totals: deriveBenchmarkTotals([result]),
        results: [result],
    };
    fs.writeFileSync(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
    return {directory, hypotheses};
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

function rewriteManifest(
    input: EvaluationFixture,
    /* eslint-disable-next-line no-unused-vars */
    mutate: (manifest: EvaluationFixtureManifest) => void,
): void {
    const file = path.join(input.directory, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as EvaluationFixtureManifest;
    mutate(manifest);
    fs.writeFileSync(file, `${JSON.stringify(manifest)}\n`);
}

function runOptions(
    hypotheses: string,
    overrides: Readonly<{
        client?: SproutClient;
        resume?: boolean;
        runtimeImageId?: string;
    }> = {},
) {
    return {
        hypotheses,
        questions: [baseQuestion],
        datasetSha256: DATASET_SHA256,
        imageContract: {
            imageId: overrides.runtimeImageId ?? RUNTIME_IMAGE_ID,
            judgeBundleSha256: JUDGE_BUNDLE_SHA256,
        },
        config: benchmarkConfig(),
        client: overrides.client ?? judgeClient(() => judgeTrace('high')),
        resume: overrides.resume ?? false,
        models: MODELS,
    };
}

function judgeClient(
    trace: () => EvalTrace,
    actualRuntimeMode: 'direct' | 'agent' = 'direct',
): SproutClient {
    return {
        async seedCredentials() {},
        async provisionConversationAuthors() {
            throw new Error('unexpected author provision');
        },
        async run() {
            return {
                result: '{"pass":true,"reason":"Equivalent answer."}',
                continuationId: null,
                runId: 17,
                tokenUsage: {inputTokens: 10, cachedInputTokens: 1, outputTokens: 2},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode,
            };
        },
        async replayTurn() {
            throw new Error('unexpected replay');
        },
        async trace() {
            return trace();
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

function judgeTrace(reasoningEffort: string): EvalTrace {
    return {
        run: {
            id: 17,
            status: 'completed',
            provider: MODELS.judge.provider,
            model: MODELS.judge.model,
            reasoningEffort,
        },
        toolCalls: [],
    };
}

function benchmarkConfig() {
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

function removeFixture(directory: string): void {
    fs.rmSync(directory, {recursive: true, force: true});
}
