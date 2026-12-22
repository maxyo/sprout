import {createHash, randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {BenchmarkConfigSchema, LongMemEvalDatasetSchema} from '../src/contracts';
import {
    BENCHMARK_SCHEMA_VERSION,
    BenchmarkManifestSchema,
    deriveBenchmarkTotals,
    type BenchmarkManifest,
    type QuestionResult,
} from '../src/artifacts';
import {ARTIFACTS_ROOT, BENCHMARK_ROOT} from '../src/paths';
import {
    generateSproutDiagnosticHtmlReport,
    generateSproutHtmlReport,
    resolveCandidatePersistenceMappings,
} from '../src/report';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    loadModelBindings,
    modelContractFingerprint,
    modelContractLabel,
} from '../src/models';
import {acquireOutputLease} from '../src/output-lease';
import {
    buildSproutEvaluationContract,
    type EvaluationSource,
} from '../src/evaluation-integrity';
import {
    currentSubjectAdapterContract,
    judgeAgentBundleContract,
} from '../src/adapter-integrity';
import {sealBenchmarkRunContract} from '../src/run-integrity';
import {canonicalSha256} from '../src/canonical-json';

const fixture = LongMemEvalDatasetSchema.parse(JSON.parse(fs.readFileSync(
    path.join(BENCHMARK_ROOT, 'test', 'fixtures', 'mini.json'),
    'utf8',
)) as unknown);
const MODELS = loadModelBindings();
const MODEL_CONTRACT_FINGERPRINT = modelContractFingerprint(MODELS);
const SOURCE_RUN_FINGERPRINT = 'a'.repeat(64);
const DATASET_SHA256 = 'b'.repeat(64);
const SOURCE_IMAGE_ID = `sha256:${'8'.repeat(64)}`;
const JUDGE_IMAGE_ID = `sha256:${'9'.repeat(64)}`;
const REPORT_CONFIG = BenchmarkConfigSchema.parse({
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
const REPORT_CONTEXT = {
    datasetName: 'oracle' as const,
    datasetSha256: DATASET_SHA256,
    config: REPORT_CONFIG,
    models: MODELS,
};

void test('HTML report renders one judged question and escapes benchmark content', () => {
    const output = `report-test-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const hypothesesFile = path.join(outputDirectory, 'hypotheses.jsonl');
    const hypothesis = '<script>alert("unsafe")</script> tea';
    const hypothesesText = `${JSON.stringify({
        question_id: fixture[0]!.question_id,
        hypothesis,
    })}\n`;
    const benchmarkContract = reportEvaluationContract(hypothesesText);
    fs.mkdirSync(outputDirectory, {recursive: true});
    fs.writeFileSync(hypothesesFile, hypothesesText);
    fs.writeFileSync(`${hypothesesFile}.eval-results-sprout`, `${JSON.stringify({
        question_id: fixture[0]!.question_id,
        hypothesis,
        benchmark_contract: benchmarkContract,
        autoeval_label: {
            model: modelContractLabel(MODELS.judge),
            label: true,
        },
        sprout_judge: {
            reason: 'The response applies the tea preference.',
            runId: 17,
            tokenUsage: {inputTokens: 100, cachedInputTokens: 20, outputTokens: 10},
            requestedRuntimeMode: 'configured',
            actualRuntimeMode: 'direct',
            provider: MODELS.judge.provider,
            model: MODELS.judge.model,
            reasoningEffort: MODELS.judge.reasoningEffort,
        },
    })}\n`);
    fs.writeFileSync(path.join(outputDirectory, 'manifest.json'), JSON.stringify(completeReportManifest({
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: 'report-run',
        runFingerprint: SOURCE_RUN_FINGERPRINT,
        createdAt: '2026-08-29T00:00:00.000Z',
        completedAt: '2026-08-29T00:01:00.000Z',
        upstreamCommit: 'abc123',
        dataset: {
            name: 'oracle',
            sha256: DATASET_SHA256,
            questionCount: 1,
            selectedQuestionIds: [fixture[0]!.question_id],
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
            modelContractFingerprint: MODEL_CONTRACT_FINGERPRINT,
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: 604_800_000,
            image: 'sprout:longmemeval',
            imageId: SOURCE_IMAGE_ID,
        },
        totals: {
            completed: 1,
            failed: 0,
            tokens: {
                inputTokens: 200,
                cachedInputTokens: 40,
                outputTokens: 20,
                incompleteReports: 0,
            },
            formationTokens: {
                inputTokens: 120,
                cachedInputTokens: 30,
                outputTokens: 12,
                incompleteReports: 1,
            },
            formation: {
                sourceSessionsProcessed: 1,
                sourceMessagesProcessed: 1,
                turnsProcessed: 1,
                jobsCompleted: 1,
                jobsFailed: 0,
                jobsSkipped: 1,
                candidatesExtracted: 1,
                graphEntriesPublished: 1,
                finalMemoryEntries: 1,
                finalFactEntries: 1,
            },
            consolidation: {
                conversationsExpected: 1,
                jobsCompleted: 1,
                jobsFailed: 0,
                graphEntriesPublished: 1,
            },
            memoryPreparation: {
                turns: 2,
                completed: 2,
                failed: 0,
                hitsFound: 1,
                hitsInjected: 1,
                injectedBytes: 128,
            },
            memoryContract: {passed: 1, failed: 0, notRun: 0},
        },
        results: [{
            schemaVersion: BENCHMARK_SCHEMA_VERSION,
            runFingerprint: SOURCE_RUN_FINGERPRINT,
            questionId: fixture[0]!.question_id,
            questionType: fixture[0]!.question_type,
            referenceAnswer: fixture[0]!.answer,
            hypothesis,
            error: null,
            durationMs: 1_500,
            memoryToolCalls: {'memory_recall:success': 1},
            formationTokens: {
                inputTokens: 120,
                cachedInputTokens: 30,
                outputTokens: 12,
                incompleteReports: 1,
            },
            formationJobs: [{
                sourceRunId: 1,
                status: 'completed',
                extractedCandidates: 2,
                decisionCounts: {ADD: 2, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
                records: [{ref: 'preference-1', action: 'ADD', outcome: 'added'}, {
                    ref: 'assistant-claim',
                    action: 'ADD',
                    outcome: 'unknown_claim',
                }],
                publishedGraphEntries: 1,
                attempts: 1,
            }, {
                sourceRunId: 3,
                status: 'skipped',
                skipReason: 'question_only',
                extractedCandidates: 0,
                decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
                records: [],
                publishedGraphEntries: 0,
                attempts: 0,
            }],
            formationTurns: [{
                turnId: 'fixture_preference:answer_fixture_1:t0',
                sourceSessionId: 'answer_fixture_1',
                datasetSessionIndex: 0,
                processedSessionIndex: 0,
                turnIndex: 0,
                runId: 1,
                continuationId: 'continuation-1',
                observedAt: '2024-01-01T09:30:00Z',
                messages: [{
                    messageId: 'answer_fixture_1:m0',
                    sourceSessionId: 'answer_fixture_1',
                    datasetSessionIndex: 0,
                    processedSessionIndex: 0,
                    messageIndex: 0,
                    turnId: 'fixture_preference:answer_fixture_1:t0',
                    role: 'user',
                    content: 'I prefer tea.',
                    observedAt: '2024-01-01T09:30:00Z',
                    hasAnswer: true,
                }],
                generatedAssistant: {
                    content: '<b>Generated response</b>',
                    tokenUsage: {inputTokens: 12, cachedInputTokens: 2, outputTokens: 3},
                },
                memoryPreparation: {
                    status: 'completed',
                    source: 'currentMessage',
                    query: 'I prefer tea.',
                    entities: ['Preference'],
                    fields: ['title'],
                    limit: 25,
                    maxBytes: 2048,
                    hitCount: 0,
                    includedCount: 0,
                    omittedCount: 0,
                    candidateBytes: 0,
                    topicalInjectedBytes: 0,
                    injectedBytes: 64,
                    hits: [],
                    standingHitCount: 0,
                    standingIncludedCount: 0,
                    standingOmittedCount: 0,
                    standingCandidateBytes: 0,
                    standingInjectedBytes: 0,
                    standingHits: [],
                    projectionHitCount: 1,
                    projectionIncludedCount: 1,
                    projectionOmittedCount: 0,
                    projectionCandidateBytes: 64,
                    projectionInjectedBytes: 64,
                    projectionHits: [{
                        entity: 'Project',
                        id: 'tea-project',
                        score: 0.8,
                        updatedAt: '2026-08-29T00:00:20.000Z',
                        observedAt: null,
                        data: {title: 'Tea project'},
                        included: true,
                    }],
                    reason: null,
                },
                formationJob: {
                    jobId: '00000000-0000-4000-8000-000000000001',
                    sourceRunId: 1,
                    status: 'completed',
                    attempts: 1,
                    extractedCandidates: 3,
                    decisionCounts: {ADD: 3, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
                    publishedGraphEntries: 1,
                    evidenceRegistry: {
                        version: 1,
                        entries: [{
                            kind: 'message',
                            ref: 'source:m1',
                            messageId: 'answer_fixture_1:m0',
                            sessionId: 'answer_fixture_1',
                            sourceType: 'slack',
                            channelId: 'DLM0123456789abcdef0123456789abc',
                            sessionNumber: 1,
                            messageNumber: 1,
                            role: 'user',
                        }, {
                            kind: 'agent_run',
                            ref: 'source:r1',
                            runId: '1',
                        }],
                    },
                    candidates: [{
                        ref: 'preference-1',
                        entity: 'Preference',
                        evidenceRefs: ['source:m1'],
                        subjectRefs: ['subject:a1'],
                        externalEvidence: [],
                    }, {
                        ref: 'assistant-claim',
                        entity: 'Fact',
                        evidenceRefs: ['source:r1'],
                        subjectRefs: [],
                        externalEvidence: [],
                    }, {
                        ref: 'trace-only-candidate',
                        entity: 'Fact',
                        evidenceRefs: ['source:m1'],
                        subjectRefs: [],
                        externalEvidence: [],
                    }],
                    decisions: [{ref: 'preference-1', action: 'ADD'}, {
                        ref: 'assistant-claim',
                        action: 'ADD',
                    }, {
                        ref: 'trace-only-candidate',
                        action: 'ADD',
                    }],
                    records: [{ref: 'preference-1', action: 'ADD', outcome: 'added'}, {
                        ref: 'assistant-claim',
                        action: 'ADD',
                        outcome: 'unknown_claim',
                    }],
                    phases: [{
                        ...draftFormationPhase('extraction', MODELS.extraction.model),
                        tokens: {input: 115, cachedInput: 30, output: 7},
                        tokenUsageComplete: false,
                        modelCallCount: 2,
                        modelCallCountComplete: false,
                        repairCount: 1,
                    }, draftFormationPhase('reconciliation', MODELS.reconciliation.model),
                    draftFormationPhase('consolidation', MODELS.consolidation.model),
                    draftFormationPhase('reconciliation', MODELS.reconciliation.model)],
                    durationMs: 100,
                },
                memoryChanges: [{
                    action: 'created',
                    entry: {
                        entity: 'Preference',
                        id: 'tea-key',
                        system: {claimAttribute: 'drink', sourceKind: 'formation_auto'},
                        data: {statement: 'The user prefers tea.'},
                        createdAt: '2026-08-29T00:00:30.000Z',
                        updatedAt: '2026-08-29T00:00:30.000Z',
                    },
                    previous: null,
                }],
                memoryEntryCountAfter: 1,
            }],
            consolidation: {
                now: '2026-09-05T00:00:00.000Z',
                consolidation: {queued: 1, scanIterations: 2},
                formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
                jobs: [{
                    jobId: '00000000-0000-4000-8000-000000000010',
                    sourceRunId: 1,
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
                    createdAt: '2026-09-05T00:00:00.000Z',
                    finishedAt: '2026-09-05T00:00:01.000Z',
                }],
                jobsTruncated: false,
                expectedConversations: 1,
                memoryChanges: [],
                memoryEntryCountAfter: 1,
            },
            memoryEntries: [{
                entity: 'Preference',
                id: 'tea-key',
                system: {claimAttribute: 'drink', sourceKind: 'formation_auto'},
                data: {statement: 'The user prefers tea.'},
                createdAt: '2026-08-29T00:00:30.000Z',
                updatedAt: '2026-08-29T00:00:30.000Z',
            }],
            agentToolCalls: [{
                runId: 3,
                phase: 'answer',
                sessionIndex: null,
                sequence: 0,
                agentName: 'longmemeval',
                toolName: 'memory_recall',
                status: 'success',
                errorType: null,
                durationMs: 15,
                params: {anchor: {entity: 'Preference', id: 'tea-key'}, fields: ['statement']},
                response: {entry: {statement: 'The user prefers tea.'}},
                createdAt: '2026-08-29T00:00:45.000Z',
            }],
            memoryPreparations: [{
                runId: 3,
                phase: 'answer',
                sessionIndex: null,
                turnId: null,
                status: 'completed',
                source: 'currentMessage',
                query: '<question>tea</question>',
                entities: ['Preference'],
                fields: ['title'],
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
                    id: 'tea-key',
                    score: 0.9,
                    updatedAt: '2026-08-29T00:00:30.000Z',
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
            }],
            answerMemoryContract: {
                preparation: 'passed',
                anchoredRecall: 'passed',
                issues: [],
            },
        }],
    })));
    rewriteJudgeContracts(hypothesesFile);

    try {
        const writerLease = acquireOutputLease('writer', outputDirectory);
        try {
            assert.throws(() => generateSproutHtmlReport({
                ...REPORT_CONTEXT,
                hypotheses: `${output}/hypotheses.jsonl`,
                questions: fixture,
            }), /already leased/u);
        } finally {
            writerLease.release();
        }
        const report = generateSproutHtmlReport({
            ...REPORT_CONTEXT,
            hypotheses: `${output}/hypotheses.jsonl`,
            questions: fixture,
        });
        const html = fs.readFileSync(report.reportFile, 'utf8');
        assert.equal(report.correct, 1);
        assert.equal(report.total, 1);
        assert.match(html, /Sprout × LongMemEval/u);
        assert.match(html, /100\.0%/u);
        assert.match(html, /The response applies the tea preference/u);
        assert.match(html, /Formation turns/u);
        assert.match(html, /Formation calls \/ repairs/u);
        assert.match(html, /2 completed · 0 failed · 1 skipped/u);
        assert.match(html, /≥7 model call\(s\) · 1 incomplete count report\(s\) · 1 repairs/u);
        assert.match(html, /Formation model calls: ≥7 model call\(s\) · 1 incomplete count report\(s\) · local repairs: 1/u);
        assert.match(html, /Formation tokens<\/span><span class="value">≥132 · 1 incomplete/u);
        assert.match(html, /Model phases/u);
        assert.match(html, /Consolidations/u);
        assert.match(html, /Conversation consolidation before the tested answer/u);
        assert.match(html, /1\/1 completed · 1 published · 0 memory changes/u);
        assert.match(html, /gpt-5\.6-luna/u);
        assert.match(html, /gpt-5\.6-terra/u);
        assert.match(html, /604,800,000 ms/u);
        assert.match(html, /Agent tool-call history/u);
        assert.match(html, /Automatic memory preparation/u);
        assert.match(html, /I prefer tea\./u);
        assert.match(html, /answer_fixture_1:m0/u);
        assert.match(html, /source:m1/u);
        assert.match(html, /channel DLM0123456789abcdef0123456789abc/u);
        assert.match(html, /generated assistant/u);
        assert.match(html, /source:r1/u);
        assert.match(html, /&lt;b&gt;Generated response&lt;\/b&gt;/u);
        assert.doesNotMatch(html, /<b>Generated response<\/b>/u);
        assert.match(html, /preference-1/u);
        assert.match(html, /<code>answer_fixture_1<\/code>/u);
        assert.match(html, /created/u);
        assert.match(html, /Tea preference/u);
        assert.match(html, /3\/3 hits · 256 B/u);
        assert.match(html, /projection 1\/1/u);
        assert.match(html, /Tea project/u);
        assert.match(html, /memory_recall/u);
        assert.match(html, /Final memory entries after answer formation/u);
        assert.match(html, /Pre-answer memory: 1 entries · 1 claims/u);
        assert.match(html, /class="source-message-table"/u);
        assert.match(html, /class="turn-list"/u);
        assert.match(html, /<th>Message identity<\/th><th>Message<\/th><th>Formation result<\/th>/u);
        assert.match(html, /ADD → added/u);
        assert.match(html, /ADD → unknown_claim/u);
        assert.match(html, /Persisted:<\/strong> <a href="#[^"]+"><code>Preference\/tea-key<\/code><\/a>/u);
        assert.match(html, /unique snapshot match/u);
        assert.match(html, /Persisted mapping:<\/strong> <span class="badge mapping-unavailable">unavailable<\/span> publication record is unavailable/u);
        assert.match(html, /turn-level saved entries \(1\)/u);
        assert.match(html, /id="saved-[^"]+-change-1"/u);
        assert.match(html, /Publication records/u);
        assert.match(html, /formation skipped/u);
        assert.match(html, /question_only/u);
        assert.doesNotMatch(html, /<th>Session \/ turn \/ job<\/th>/u);
        assert.match(html, /Memory contract/u);
        assert.match(html, /1 passed · 0 failed · 0 not run/u);
        assert.match(html, /Campaign shards:<\/strong> single run/u);
        assert.match(html, /1 actionable write not published/u);
        assert.doesNotMatch(html, /<th>Session<\/th>/u);
        assert.doesNotMatch(html, /tool_audit_policy/u);
        assert.match(html, /tea-key/u);
        assert.match(html, /The user prefers tea\./u);
        assert.match(html, /gpt-5\.6-sol/u);
        assert.match(html, /fts · vector=false · embedding=false/u);
        assert.match(html, new RegExp(MODEL_CONTRACT_FINGERPRINT, 'u'));
        assert.match(html, /&lt;script&gt;alert\(&quot;unsafe&quot;\)&lt;\/script&gt; tea/u);
        assert.doesNotMatch(html, /<script>alert\("unsafe"\)<\/script>/u);
        fs.writeFileSync(`${hypothesesFile}.eval-results-sprout`, '');
        assert.throws(() => generateSproutHtmlReport({
            ...REPORT_CONTEXT,
            hypotheses: `${output}/hypotheses.jsonl`,
            questions: fixture,
        }), /Judge result set is incomplete|judge results are empty/iu);
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('diagnostic HTML renders failed subject artifacts without judge output or secrets', () => {
    const output = `diagnostic-report-test-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const successful = completeReportManifest({
        runId: 'diagnostic-run',
        createdAt: '2026-09-03T00:00:00.000Z',
        completedAt: '2026-09-03T00:01:00.000Z',
        upstreamCommit: null,
        dataset: {
            name: 'oracle',
            sha256: DATASET_SHA256,
            questionCount: 1,
            selectedQuestionIds: [fixture[0]!.question_id],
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
            modelContractFingerprint: MODEL_CONTRACT_FINGERPRINT,
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: 604_800_000,
            image: 'sprout:longmemeval',
            imageId: SOURCE_IMAGE_ID,
        },
        results: [{
            questionId: fixture[0]!.question_id,
            questionType: fixture[0]!.question_type,
            referenceAnswer: fixture[0]!.answer,
            hypothesis: 'tea',
            durationMs: 100,
        }],
    });
    const completedResult = successful.results[0];
    assert.ok(completedResult);
    const failedResult: QuestionResult = {
        ...completedResult,
        hypothesis: null,
        attemptedHypothesis: 'answer password=attempt-secret',
        error: 'provider failed with Bearer error-secret',
    };
    const manifest = BenchmarkManifestSchema.parse({
        ...successful,
        totals: deriveBenchmarkTotals([failedResult]),
        results: [failedResult],
    });
    fs.mkdirSync(outputDirectory, {recursive: true});
    fs.writeFileSync(path.join(outputDirectory, 'manifest.json'), JSON.stringify(manifest));
    try {
        const generated = generateSproutDiagnosticHtmlReport({
            hypotheses: `${output}/hypotheses.jsonl`,
        });
        const html = fs.readFileSync(generated.reportFile, 'utf8');
        assert.equal(generated.failed, 1);
        assert.match(html, /failure diagnostics/u);
        assert.match(html, /Attempted answer/u);
        assert.match(html, /answer password=\[redacted\]/u);
        assert.match(html, /Bearer \[redacted\]/u);
        assert.match(html, /<details class="audit-disclosure">/u);
        assert.doesNotMatch(html, /attempt-secret|error-secret/u);
        assert.equal(path.basename(generated.reportFile), 'diagnostic-report.html');
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('large HTML reports keep a compact index and split full audits into pages', () => {
    const output = `report-pages-test-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    const hypothesesFile = path.join(outputDirectory, 'hypotheses.jsonl');
    const questions = Array.from({length: 51}, (_, index) => ({
        ...fixture[0]!,
        question_id: `fixture_preference_${index}`,
    }));
    fs.mkdirSync(outputDirectory, {recursive: true});
    const hypothesesText = `${questions.map((question) => JSON.stringify({
        question_id: question.question_id,
        hypothesis: 'tea',
    })).join('\n')}\n`;
    const benchmarkContract = reportEvaluationContract(hypothesesText);
    fs.writeFileSync(hypothesesFile, hypothesesText);
    const records = questions.map((question) => ({
        question_id: question.question_id,
        hypothesis: 'tea',
        benchmark_contract: benchmarkContract,
        autoeval_label: {
            model: modelContractLabel(MODELS.judge),
            label: true,
        },
        sprout_judge: {
            reason: 'The response applies the tea preference.',
            runId: 17,
            tokenUsage: {inputTokens: 100, cachedInputTokens: 20, outputTokens: 10},
            requestedRuntimeMode: 'configured',
            actualRuntimeMode: 'direct',
            provider: MODELS.judge.provider,
            model: MODELS.judge.model,
            reasoningEffort: MODELS.judge.reasoningEffort,
        },
    }));
    fs.writeFileSync(
        `${hypothesesFile}.eval-results-sprout`,
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    );
    fs.writeFileSync(path.join(outputDirectory, 'manifest.json'), JSON.stringify(completeReportManifest({
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: 'report-pages-run',
        runFingerprint: SOURCE_RUN_FINGERPRINT,
        createdAt: '2026-08-29T00:00:00.000Z',
        completedAt: '2026-08-29T00:01:00.000Z',
        upstreamCommit: null,
        dataset: {
            name: 'oracle',
            sha256: DATASET_SHA256,
            questionCount: questions.length,
            selectedQuestionIds: questions.map((question) => question.question_id),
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
            modelContractFingerprint: MODEL_CONTRACT_FINGERPRINT,
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: 604_800_000,
            image: 'sprout:longmemeval',
            imageId: SOURCE_IMAGE_ID,
        },
        totals: {
            completed: questions.length,
            failed: 0,
            tokens: {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                incompleteReports: 0,
            },
        },
        results: questions.map((question) => ({
            schemaVersion: BENCHMARK_SCHEMA_VERSION,
            runFingerprint: SOURCE_RUN_FINGERPRINT,
            questionId: question.question_id,
            questionType: question.question_type,
            referenceAnswer: question.answer,
            hypothesis: 'tea',
            error: null,
            durationMs: 0,
            memoryToolCalls: {},
        })),
    })));
    rewriteJudgeContracts(hypothesesFile);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-report-'));
    const pagesDirectory = path.join(outputDirectory, 'report-pages');
    fs.symlinkSync(outside, pagesDirectory, 'dir');
    try {
        assert.throws(() => generateSproutHtmlReport({
            ...REPORT_CONTEXT,
            hypotheses: `${output}/hypotheses.jsonl`,
            questions,
        }), /real directory, not a symlink/u);
        fs.rmSync(pagesDirectory, {force: true});
        const report = generateSproutHtmlReport({
            ...REPORT_CONTEXT,
            hypotheses: `${output}/hypotheses.jsonl`,
            questions,
        });
        const index = fs.readFileSync(report.reportFile, 'utf8');
        const firstPage = fs.readFileSync(
            path.join(outputDirectory, 'report-pages', 'page-001.html'),
            'utf8',
        );
        assert.equal(report.total, 51);
        assert.match(index, /Summary index · full audit split into 3 pages/u);
        assert.match(index, /report-pages\/page-001\.html\?question=/u);
        assert.doesNotMatch(index, /Agent tool-call history/u);
        assert.match(firstPage, /Detailed audit page 1 of 3/u);
        assert.match(firstPage, /0 exact model call\(s\)/u);
        assert.match(firstPage, /Agent tool-call history/u);
        assert.ok(fs.existsSync(path.join(outputDirectory, 'report-pages', 'page-003.html')));
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('formation report does not guess ids for ambiguous published candidates', () => {
    const mappings = resolveCandidatePersistenceMappings([{
        ref: 'note-a',
        entity: 'Note',
        evidenceRefs: ['source:m1'],
        subjectRefs: [],
        externalEvidence: [],
    }, {
        ref: 'note-b',
        entity: 'Note',
        evidenceRefs: ['source:m1'],
        subjectRefs: [],
        externalEvidence: [],
    }], [{
        ref: 'note-a',
        action: 'ADD',
        outcome: 'added',
    }, {
        ref: 'note-b',
        action: 'ADD',
        outcome: 'added',
    }], [{
        action: 'created',
        entry: reportMemoryEntry('Note', 'note-1'),
        previous: null,
    }, {
        action: 'created',
        entry: reportMemoryEntry('Note', 'note-2'),
        previous: null,
    }]);

    assert.deepEqual(mappings.get('note-a'), {
        status: 'unavailable',
        reason: 'production trace has no direct persisted id and the turn snapshot delta is '
            + 'not a unique match (2 candidate writes, 2 matching entry changes)',
    });
    assert.deepEqual(mappings.get('note-b'), mappings.get('note-a'));
});

function reportEvaluationContract(hypothesesText: string) {
    const source = {
        hypothesesSha256: createHash('sha256').update(hypothesesText).digest('hex'),
        manifestSha256: 'f'.repeat(64),
        manifestFileSha256: 'e'.repeat(64),
        manifest: {
            runFingerprint: SOURCE_RUN_FINGERPRINT,
            dataset: {sha256: DATASET_SHA256},
        },
    } as unknown as EvaluationSource;
    return buildSproutEvaluationContract({
        source,
        models: MODELS,
        imageContract: {
            imageId: JUDGE_IMAGE_ID,
            judgeBundleSha256: judgeAgentBundleContract().sha256,
        },
        requestedRuntimeMode: 'configured',
    });
}

type ReportManifestDraft = Readonly<{
    runId: string;
    createdAt: string;
    completedAt: string;
    upstreamCommit: string | null;
    dataset: BenchmarkManifest['dataset'];
    sprout: Omit<BenchmarkManifest['sprout'], 'judgeBundleSha256' | 'subjectAdapterSha256'>;
    results: ReadonlyArray<Record<string, unknown>>;
}>;

function completeReportManifest(input: unknown): BenchmarkManifest {
    const draft = input as ReportManifestDraft;
    const judgeBundleSha256 = judgeAgentBundleContract().sha256;
    const subjectAdapterSha256 = currentSubjectAdapterContract().sha256;
    const runContract = sealBenchmarkRunContract({
        version: 1,
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        kind: 'run',
        dataset: {
            name: draft.dataset.name,
            sha256: draft.dataset.sha256,
            selectedQuestionIds: draft.dataset.selectedQuestionIds,
            selectionStrategy: draft.dataset.selectionStrategy,
        },
        upstreamCommit: draft.upstreamCommit,
        runtime: {
            serverMode: 'managed',
            image: draft.sprout.image,
            imageId: draft.sprout.imageId,
            judgeBundleSha256,
            requestTimeoutMs: REPORT_CONFIG.server.requestTimeoutMs,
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
            consolidationInactivityMs: draft.sprout.consolidationInactivityMs,
        },
        models: MODELS,
        modelContractFingerprint: MODEL_CONTRACT_FINGERPRINT,
        retrieval: LONGMEM_RETRIEVAL_CONTRACT,
        subjectAdapter: {version: 1, sha256: subjectAdapterSha256},
        campaignInputSha256: null,
        campaignShards: null,
    });
    const results = draft.results.map((result) => completeReportResult(
        result,
        runContract.fingerprint,
    ));
    return BenchmarkManifestSchema.parse({
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: draft.runId,
        createdAt: draft.createdAt,
        completedAt: draft.completedAt,
        upstreamCommit: draft.upstreamCommit,
        runFingerprint: runContract.fingerprint,
        runContract,
        dataset: draft.dataset,
        sprout: {
            ...draft.sprout,
            judgeBundleSha256,
            subjectAdapterSha256,
        },
        totals: deriveBenchmarkTotals(results),
        results,
    });
}

function completeReportResult(
    draft: Record<string, unknown>,
    runFingerprint: string,
): QuestionResult {
    const rawTurns = (draft.formationTurns ?? []) as Array<Record<string, unknown>>;
    const formationTurns = rawTurns.map((rawTurn) => {
        const formationJob = completeFormationJob(
            rawTurn.formationJob as Record<string, unknown>,
        );
        return {
            ...rawTurn,
            formationJob,
        } as QuestionResult['formationTurns'][number];
    });
    if (draft.consolidation !== null && draft.consolidation !== undefined && formationTurns.length === 1) {
        const original = formationTurns[0]!;
        const formationJob = completeFormationJob({
            jobId: '00000000-0000-4000-8000-000000000002',
            sourceRunId: 2,
        });
        formationTurns.push({
            ...original,
            turnId: `${original.turnId}:second`,
            turnIndex: 1,
            runId: 2,
            continuationId: 'continuation-2',
            messages: original.messages.map((message) => ({
                ...message,
                messageId: `${message.messageId}:second`,
                messageIndex: message.messageIndex + 1,
                turnId: `${original.turnId}:second`,
            })),
            formationJob,
            memoryChanges: [],
        });
    }
    const rawJobs = (draft.formationJobs ?? []) as Array<Record<string, unknown>>;
    const skippedJobs = rawJobs
        .filter((job) => job.status === 'skipped')
        .map(completeSkippedFormationJob);
    const auditedFormationJobs = [
        ...formationTurns.map((turn) => turn.formationJob),
        ...skippedJobs,
    ];
    const sourcePreparations = formationTurns.map((turn) => ({
        ...turn.memoryPreparation,
        runId: turn.runId,
        phase: 'source_turn' as const,
        sessionIndex: turn.processedSessionIndex,
        turnId: turn.turnId,
    }));
    const existingPreparations = (draft.memoryPreparations ?? []) as QuestionResult['memoryPreparations'];
    const memoryEntries = (draft.memoryEntries ?? []) as QuestionResult['memoryEntries'];
    const agentToolCalls = (draft.agentToolCalls ?? []) as QuestionResult['agentToolCalls'];
    const observedRunIds = [...new Set([
        ...formationTurns.map((turn) => turn.runId),
        ...agentToolCalls.map((call) => call.runId),
        ...skippedJobs.map((job) => job.sourceRunId),
        ...existingPreparations.map((preparation) => preparation.runId),
    ])];
    const existingAnswerPreparations = existingPreparations.filter((preparation) => (
        preparation.phase === 'answer'
    ));
    const syntheticAnswerRunId = observedRunIds.length === 0
        ? 1
        : Math.max(...observedRunIds) + 1;
    const answerPreparation = existingAnswerPreparations[0]
        ?? completeAnswerPreparation(syntheticAnswerRunId);
    const runIds = [
        ...observedRunIds.filter((runId) => runId !== answerPreparation.runId),
        answerPreparation.runId,
    ];
    const formationRunIds = new Set(auditedFormationJobs.map((job) => job.sourceRunId));
    const formationJobs = [
        ...auditedFormationJobs,
        ...runIds
            .filter((runId) => !formationRunIds.has(runId))
            .map((runId) => completeSkippedFormationJob({sourceRunId: runId})),
    ];
    const memoryPreparations = [
        ...sourcePreparations,
        ...existingPreparations,
        ...(existingAnswerPreparations.length === 0 ? [answerPreparation] : []),
    ];
    const sessionsAttempted = new Set(
        formationTurns.map((turn) => turn.processedSessionIndex),
    ).size;
    const zeroTokens = {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
    return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint,
        questionId: String(draft.questionId),
        questionType: draft.questionType as QuestionResult['questionType'],
        referenceAnswer: draft.referenceAnswer as string | number,
        hypothesis: draft.hypothesis as string,
        attemptedHypothesis: null,
        sessionsAttempted,
        sessionsCompleted: sessionsAttempted,
        runIds,
        memoryToolCalls: (draft.memoryToolCalls ?? {}) as Record<string, number>,
        agentToolCalls,
        memoryPreparations,
        formationJobs,
        formationTurns,
        consolidation: draft.consolidation === null || draft.consolidation === undefined
            ? emptyReportConsolidation()
            : completeReportConsolidation(
                draft.consolidation as Record<string, unknown>,
                formationTurns,
            ),
        answerMemoryContract: (draft.answerMemoryContract ?? {
            preparation: 'passed',
            anchoredRecall: 'passed',
            issues: [],
        }) as QuestionResult['answerMemoryContract'],
        memoryEntries,
        postAnswerMemoryEntries: (
            draft.postAnswerMemoryEntries ?? memoryEntries
        ) as QuestionResult['postAnswerMemoryEntries'],
        answerMemoryChanges: (
            draft.answerMemoryChanges ?? []
        ) as QuestionResult['answerMemoryChanges'],
        tokens: (draft.tokens ?? zeroTokens) as QuestionResult['tokens'],
        formationTokens: (draft.formationTokens ?? zeroTokens) as QuestionResult['formationTokens'],
        warnings: (draft.warnings ?? []) as string[],
        error: null,
        durationMs: Number(draft.durationMs ?? 0),
    };
}

function completeAnswerPreparation(runId: number): QuestionResult['memoryPreparations'][number] {
    return {
        runId,
        phase: 'answer',
        sessionIndex: null,
        turnId: null,
        status: 'completed',
        source: 'currentMessage',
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

function completeFormationJob(
    draft: Record<string, unknown>,
): Extract<QuestionResult['formationJobs'][number], {status: 'completed'}> {
    const registry = (draft.evidenceRegistry ?? {version: 1, entries: []}) as {
        version: 1;
        entries: Array<Record<string, unknown>>;
    };
    const jobId = String(draft.jobId ?? '00000000-0000-4000-8000-000000000001');
    const rawPhases = (draft.phases ?? [
        reportFormationPhase(jobId, 'extraction', MODELS.extraction.model),
        reportFormationPhase(jobId, 'reconciliation', MODELS.reconciliation.model),
    ]) as Array<Record<string, unknown>>;
    const phases = rawPhases
        .filter((phase) => phase.phase !== 'consolidation')
        .filter((phase, index, all) => (
            phase.phase !== 'reconciliation'
            || index === all.findIndex((candidate) => candidate.phase === 'reconciliation')
        ))
        .map((phase) => reportFormationPhase(
            jobId,
            phase.phase as 'extraction' | 'reconciliation',
            String(phase.model),
            phase,
        ));
    return {
        ...draft,
        jobId,
        jobKind: 'turn',
        sourceRunId: Number(draft.sourceRunId),
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: String(draft.curatorVersion ?? 'memory-curator-v11'),
        extractionModel: MODELS.extraction.model,
        consolidationModel: null,
        reconcileModel: String(draft.reconcileModel ?? MODELS.reconciliation.model),
        sourceModel: String(draft.sourceModel ?? MODELS.answer.model),
        sourceReasoningEffort: String(draft.sourceReasoningEffort ?? 'low'),
        memoryDefinitionDigest: String(draft.memoryDefinitionDigest ?? `sha256:${'1'.repeat(64)}`),
        leaseEpoch: 1,
        status: 'completed',
        attempts: Number(draft.attempts ?? 1),
        extractedCandidates: Number(draft.extractedCandidates ?? 0),
        decisionCounts: (draft.decisionCounts ?? {
            ADD: 0,
            UPDATE: 0,
            NOOP: 0,
            INVALIDATE: 0,
        }) as Extract<QuestionResult['formationJobs'][number], {status: 'completed'}>['decisionCounts'],
        publishedGraphEntries: Number(draft.publishedGraphEntries ?? 0),
        publishedEntryCount: Number(draft.publishedGraphEntries ?? 0),
        evidenceRegistry: {
            version: 1,
            entries: registry.entries.map((entry) => entry.kind === 'message'
                ? {...entry, contentDigest: entry.contentDigest ?? `sha256:${'2'.repeat(64)}`}
                : {...entry, agentName: entry.agentName ?? 'assistant'}),
        } as Extract<QuestionResult['formationJobs'][number], {status: 'completed'}>['evidenceRegistry'],
        candidates: (draft.candidates ?? []) as Extract<QuestionResult['formationJobs'][number], {status: 'completed'}>['candidates'],
        decisions: (draft.decisions ?? []) as Extract<QuestionResult['formationJobs'][number], {status: 'completed'}>['decisions'],
        records: (draft.records ?? []) as Extract<QuestionResult['formationJobs'][number], {status: 'completed'}>['records'],
        admission: null,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: '2026-08-29T00:00:00.000Z',
        finishedAt: '2026-08-29T00:00:00.100Z',
        createdAt: '2026-08-29T00:00:00.000Z',
        updatedAt: '2026-08-29T00:00:00.100Z',
        durationMs: Number(draft.durationMs ?? 100),
    };
}

function completeSkippedFormationJob(
    draft: Record<string, unknown>,
): Extract<QuestionResult['formationJobs'][number], {status: 'skipped'}> {
    const reason = String(draft.skipReason ?? 'question_only');
    return {
        sourceRunId: Number(draft.sourceRunId),
        status: 'skipped',
        skipReason: reason,
        admission: {
            status: 'skipped',
            reason,
            recordedAt: '2026-08-29T00:00:00.000Z',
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

function emptyReportConsolidation(): NonNullable<QuestionResult['consolidation']> {
    return {
        now: '2026-09-05T00:00:00.000Z',
        consolidation: {queued: 0, scanIterations: 1},
        formation: {claimed: 0, completed: 0, failed: 0, iterations: 1},
        drainJobs: [],
        jobs: [],
        jobsTruncated: false,
        expectedConversations: 0,
        memoryChanges: [],
        memoryEntryCountAfter: 0,
    };
}

function completeReportConsolidation(
    draft: Record<string, unknown>,
    turns: QuestionResult['formationTurns'],
): NonNullable<QuestionResult['consolidation']> {
    const sourceTurnJobIds = turns.map((turn) => (
        turn.formationJob.status === 'completed' ? turn.formationJob.jobId : ''
    ));
    const sourceRunId = turns.at(-1)?.runId ?? 1;
    const rawJobs = (draft.jobs ?? []) as Array<Record<string, unknown>>;
    const rawJob = rawJobs[0] ?? {};
    const jobId = String(rawJob.jobId ?? '00000000-0000-4000-8000-000000000010');
    const conversationKey = `sha256:${'a'.repeat(64)}`;
    const summary = {
        jobId,
        sourceRunId,
        conversationKey,
        sourceTurnJobIds,
        status: 'completed' as const,
        consolidationModel: MODELS.consolidation.model,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: MODELS.answer.model,
        attempts: 1,
        publishedEntryCount: Number(rawJob.publishedEntryCount ?? 0),
        errorCode: null,
        createdAt: String(rawJob.createdAt ?? '2026-09-05T00:00:00.000Z'),
        finishedAt: String(rawJob.finishedAt ?? '2026-09-05T00:00:01.000Z'),
    };
    const phases = [
        reportConsolidationPhase(jobId, 'consolidation', MODELS.consolidation.model),
        reportConsolidationPhase(jobId, 'reconciliation', MODELS.reconciliation.model),
    ];
    return {
        now: String(draft.now ?? '2026-09-05T00:00:00.000Z'),
        consolidation: {queued: 1, scanIterations: 2},
        formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
        drainJobs: [summary],
        jobs: [{
            status: 'completed',
            jobId,
            jobKind: 'consolidation',
            sourceRunId,
            conversationKey,
            sourceTurnJobIds,
            curatorVersion: 'memory-curator-v11',
            extractionModel: MODELS.consolidation.model,
            consolidationModel: MODELS.consolidation.model,
            reconcileModel: MODELS.reconciliation.model,
            sourceModel: MODELS.answer.model,
            sourceReasoningEffort: 'low',
            memoryDefinitionDigest: `sha256:${'1'.repeat(64)}`,
            attempts: 1,
            leaseEpoch: 1,
            evidenceRegistry: {version: 1, entries: []},
            candidates: [],
            decisions: [],
            records: [],
            publishedEntryCount: summary.publishedEntryCount,
            errorCode: null,
            errorMessage: null,
            errorAt: null,
            startedAt: summary.createdAt,
            finishedAt: summary.finishedAt,
            createdAt: summary.createdAt,
            updatedAt: summary.finishedAt,
            admission: null,
            phaseAuditComplete: true,
            phasesTruncated: false,
            phases,
        }],
        jobsTruncated: false,
        expectedConversations: 1,
        memoryChanges: (draft.memoryChanges ?? []) as NonNullable<
            QuestionResult['consolidation']
        >['memoryChanges'],
        memoryEntryCountAfter: Number(draft.memoryEntryCountAfter ?? 0),
    };
}

function reportConsolidationPhase(
    jobId: string,
    phase: 'consolidation' | 'reconciliation',
    model: string,
) {
    return {
        jobId,
        jobKind: 'consolidation' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase,
        status: 'completed' as const,
        provider: 'openai',
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-09-05T00:00:00.000Z',
        finishedAt: '2026-09-05T00:00:01.000Z',
        durationMs: 1_000,
        errorCode: null,
    };
}

function reportFormationPhase(
    jobId: string,
    phase: 'extraction' | 'reconciliation',
    model: string,
    overrides: Readonly<Record<string, unknown>> = {},
) {
    return {
        jobId,
        jobKind: 'turn' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase,
        status: 'completed' as const,
        provider: 'openai',
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-08-29T00:00:00.000Z',
        finishedAt: '2026-08-29T00:00:00.001Z',
        durationMs: 1,
        errorCode: null,
        ...overrides,
    };
}

function draftFormationPhase(
    phase: 'extraction' | 'reconciliation' | 'consolidation',
    model: string,
) {
    return {
        phase,
        provider: 'openai',
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: 1,
    };
}

function rewriteJudgeContracts(hypothesesFile: string): void {
    const manifestFile = path.join(path.dirname(hypothesesFile), 'manifest.json');
    const hypothesesBytes = fs.readFileSync(hypothesesFile);
    const manifestBytes = fs.readFileSync(manifestFile);
    const manifest = BenchmarkManifestSchema.parse(
        JSON.parse(manifestBytes.toString('utf8')) as unknown,
    );
    const hypotheses = hypothesesBytes.toString('utf8').trim().split('\n').map((line) => (
        JSON.parse(line) as {question_id: string; hypothesis: string}
    ));
    const source: EvaluationSource = {
        hypothesesFile,
        outputFile: `${hypothesesFile}.eval-results-sprout`,
        manifestFile,
        manifestSha256: canonicalSha256(manifest),
        manifestFileSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        hypothesesSha256: createHash('sha256').update(hypothesesBytes).digest('hex'),
        hypotheses,
        manifest,
    };
    const contract = buildSproutEvaluationContract({
        source,
        models: MODELS,
        imageContract: {
            imageId: JUDGE_IMAGE_ID,
            judgeBundleSha256: judgeAgentBundleContract().sha256,
        },
        requestedRuntimeMode: 'configured',
    });
    const outputFile = `${hypothesesFile}.eval-results-sprout`;
    const records = fs.readFileSync(outputFile, 'utf8').trim().split('\n').map((line) => (
        JSON.parse(line) as Record<string, unknown>
    ));
    for (const record of records) record.benchmark_contract = contract;
    fs.writeFileSync(outputFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function reportMemoryEntry(entity: string, id: string) {
    return {
        entity,
        id,
        data: {},
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:00.000Z',
    };
}
