import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {EvalFormationExactPhase} from '../src/contracts';
import {
    BENCHMARK_SCHEMA_VERSION,
    ArtifactStore,
    QuestionResultSchema,
    deriveBenchmarkTotals,
    formationTokenTotalsFromAudit,
    questionCheckpointFileName,
    type QuestionResult,
} from '../src/artifacts';
import {ARTIFACTS_ROOT} from '../src/paths';

void test('artifact output rejects a symlink leaf without writing through it', () => {
    const output = `artifact-link-${randomUUID()}`;
    const link = path.join(ARTIFACTS_ROOT, output);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-artifact-'));
    fs.mkdirSync(ARTIFACTS_ROOT, {recursive: true});
    fs.symlinkSync(outside, link, 'dir');
    try {
        assert.throws(() => new ArtifactStore(output, true), /real directory, not a symlink/u);
        assert.equal(fs.existsSync(path.join(outside, 'results')), false);
    } finally {
        fs.rmSync(link, {force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('artifact output rejects a symlink ancestor without creating the leaf outside', () => {
    const parent = `artifact-parent-link-${randomUUID()}`;
    const link = path.join(ARTIFACTS_ROOT, parent);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-artifact-'));
    fs.mkdirSync(ARTIFACTS_ROOT, {recursive: true});
    fs.symlinkSync(outside, link, 'dir');
    try {
        assert.throws(
            () => new ArtifactStore(`${parent}/child`, false),
            /real directory, not a symlink/u,
        );
        assert.equal(fs.existsSync(path.join(outside, 'child')), false);
    } finally {
        fs.rmSync(link, {force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('artifact resume rejects a symlinked results directory', () => {
    const output = `artifact-results-link-${randomUUID()}`;
    const directory = path.join(ARTIFACTS_ROOT, output);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-artifact-'));
    new ArtifactStore(output, false);
    fs.rmSync(path.join(directory, 'results'), {recursive: true});
    fs.symlinkSync(outside, path.join(directory, 'results'), 'dir');
    try {
        assert.throws(() => new ArtifactStore(output, true), /real directory, not a symlink/u);
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('artifact resume rejects a symlinked question checkpoint', () => {
    const output = `artifact-checkpoint-link-${randomUUID()}`;
    const directory = path.join(ARTIFACTS_ROOT, output);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-artifact-'));
    const store = new ArtifactStore(output, false);
    const checkpoint = path.join(directory, 'results', questionCheckpointFileName('question'));
    const outsideCheckpoint = path.join(outside, 'question.json');
    fs.writeFileSync(outsideCheckpoint, '{}\n');
    fs.symlinkSync(outsideCheckpoint, checkpoint);
    try {
        assert.throws(
            () => store.load('question', 'a'.repeat(64)),
            /real file, not a symlink/u,
        );
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

void test('checkpoint names are bounded and collision-resistant after sanitization', () => {
    const first = questionCheckpointFileName(`same/${'x'.repeat(300)}`);
    const second = questionCheckpointFileName(`same?${'x'.repeat(300)}`);
    assert.notEqual(first, second);
    assert.ok(Buffer.byteLength(first) <= 80);
    assert.match(first, /^same_[A-Za-z0-9._-]*-[a-f0-9]{24}\.json$/u);
});

void test('artifact access repairs the benchmark root to private current-user ownership', () => {
    const output = `artifact-root-mode-${randomUUID()}`;
    fs.chmodSync(ARTIFACTS_ROOT, 0o775);
    try {
        new ArtifactStore(output, false);
        const stat = fs.lstatSync(ARTIFACTS_ROOT);
        assert.equal(stat.mode & 0o777, 0o700);
        if (typeof process.geteuid === 'function') assert.equal(stat.uid, process.geteuid());
    } finally {
        fs.rmSync(path.join(ARTIFACTS_ROOT, output), {recursive: true, force: true});
    }
});

void test('checkpoint load verifies the embedded question identity', () => {
    const output = `artifact-checkpoint-identity-${randomUUID()}`;
    const directory = path.join(ARTIFACTS_ROOT, output);
    const store = new ArtifactStore(output, false);
    const fingerprint = 'a'.repeat(64);
    const result: QuestionResult = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint: fingerprint,
        questionId: 'different-question',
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
        tokens: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            incompleteReports: 0,
        },
        formationTokens: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            incompleteReports: 0,
        },
        warnings: [],
        error: 'fixture failure',
        durationMs: 0,
    };
    store.save(result);
    fs.renameSync(
        path.join(directory, 'results', questionCheckpointFileName(result.questionId)),
        path.join(directory, 'results', questionCheckpointFileName('expected-question')),
    );
    try {
        assert.throws(
            () => store.load('expected-question', fingerprint),
            /contains question different-question; expected expected-question/u,
        );
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
    }
});

void test('strict result schema rejects incomplete and internally inconsistent formation audits', () => {
    const base = minimalResult();
    assert.throws(() => QuestionResultSchema.parse({
        ...base,
        formationTokens: {...base.formationTokens, inputTokens: 1},
    }), /cannot present an unaudited metric fallback as exact/u);
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        formationTokens: {...base.formationTokens, inputTokens: 1, incompleteReports: 1},
    }));
    const skipped = {
        sourceRunId: 1,
        status: 'skipped' as const,
        skipReason: 'question_only',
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
    const completed = {
        ...completedTurnJob(1),
        extractedCandidates: 1,
        decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
        candidates: [],
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [skipped],
    }));
    assert.throws(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{...skipped, decisionCounts: {...skipped.decisionCounts, ADD: 1}}],
    }), /consistent zero-work audit/u);
    assert.throws(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [completed],
    }), /candidate count must match/u);
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...completed,
            attempts: 2,
            leaseEpoch: 2,
            extractedCandidates: 0,
            phases: [
                formationPhase('extraction', {attempt: 1, status: 'failed'}),
                formationPhase('extraction', {attempt: 2}),
                formationPhase('reconciliation', {attempt: 2}),
            ],
        }],
    }));
    const validCompleted = {
        ...completed,
        extractedCandidates: 0,
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{...validCompleted, leaseEpoch: 2}],
    }));
    const deterministicReconciliation = {
        ...formationPhase('reconciliation'),
        tokens: {input: 0, cachedInput: 0, output: 0},
        modelCallCount: 0,
        repairCount: 0,
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [formationPhase('extraction'), deterministicReconciliation],
        }],
    }));
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [{
                ...formationPhase('extraction'),
                tokens: {input: 0, cachedInput: 0, output: 0},
                modelCallCount: 0,
                modelCallCountComplete: true,
            }, formationPhase('reconciliation')],
        }],
    }).success, false);
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [formationPhase('extraction'), {
                ...deterministicReconciliation,
                tokens: {input: null, cachedInput: null, output: null},
            }],
        }],
    }).success, false);
    const missingCounts = {
        ...formationPhase('extraction'),
    } as Partial<ReturnType<typeof formationPhase>>;
    delete missingCounts.modelCallCount;
    delete missingCounts.modelCallCountComplete;
    delete missingCounts.repairCount;
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [missingCounts, formationPhase('reconciliation')],
        }],
    }).success, false);
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [{
                ...formationPhase('extraction'),
                modelCallCount: 1,
                repairCount: 2,
            }, formationPhase('reconciliation')],
        }],
    }).success, false);
    const completedWithIncompleteCount = QuestionResultSchema.parse({
        ...base,
        formationTokens: {...base.formationTokens, incompleteReports: 1},
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [{
                ...formationPhase('extraction'),
                tokens: {input: null, cachedInput: null, output: null},
                tokenUsageComplete: false,
                modelCallCount: 0,
                modelCallCountComplete: false,
                repairCount: 1,
            }, formationPhase('reconciliation')],
        }],
    });
    assert.equal(
        deriveBenchmarkTotals([completedWithIncompleteCount])
            .formation.modelCallCountIncompleteReports,
        1,
    );
    assert.equal(
        deriveBenchmarkTotals([completedWithIncompleteCount]).formation.modelCalls,
        1,
    );
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [{
                ...formationPhase('extraction'),
                modelCallCount: 3,
                repairCount: 1,
            }, {
                ...formationPhase('reconciliation'),
                modelCallCount: 2,
            }],
        }],
    }));
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        formationTokens: {...base.formationTokens, incompleteReports: 1},
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [formationPhase('extraction'), {
                ...formationPhase('reconciliation'),
                tokens: {input: null, cachedInput: null, output: null},
                tokenUsageComplete: false,
                modelCallCount: 0,
                modelCallCountComplete: false,
                repairCount: 1,
            }],
        }],
    }));
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{
            ...validCompleted,
            phases: [{
                ...formationPhase('extraction'),
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 1,
            }, formationPhase('reconciliation')],
        }],
    }));
    const failed = {
        ...validCompleted,
        status: 'failed' as const,
        attempts: 1,
        phases: [],
        errorCode: 'curator_failed',
        errorMessage: 'The curator output could not be validated.',
        errorAt: '2026-09-03T00:00:01.000Z',
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1_000,
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [failed],
    }));
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{...failed, errorCode: 'x'.repeat(129)}],
    }).success, false);
    assert.equal(QuestionResultSchema.safeParse({
        ...base,
        runIds: [1],
        formationJobs: [{...failed, errorMessage: 'x'.repeat(2_001)}],
    }).success, false);
    assert.throws(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{...failed, errorCode: null, errorMessage: null}],
    }), /error code or message/u);
    assert.throws(() => QuestionResultSchema.parse({
        ...base,
        runIds: [1],
        formationJobs: [{...failed, finishedAt: null}],
    }), /terminal timestamp/u);
});

void test('strict result schema derives preparation counts and memory tool histogram', () => {
    const base = minimalResult();
    const preparation = {
        runId: 1,
        phase: 'answer' as const,
        sessionIndex: null,
        turnId: null,
        status: 'completed' as const,
        source: 'currentMessage' as const,
        query: 'tea',
        entities: ['Preference'],
        fields: ['title'],
        limit: 25,
        maxBytes: 2_048,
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
    const memoryCall = {
        runId: 1,
        phase: 'answer' as const,
        sessionIndex: null,
        sequence: 0,
        agentName: 'assistant',
        toolName: 'memory_recall',
        status: 'completed',
        errorType: null,
        durationMs: 1,
        params: {},
        response: {},
        createdAt: '2026-09-03T00:00:00.000Z',
    };
    const valid = {
        ...base,
        runIds: [1],
        memoryPreparations: [preparation],
        memoryToolCalls: {'memory_recall:completed': 1},
        agentToolCalls: [memoryCall],
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse(valid));
    assert.throws(
        () => QuestionResultSchema.parse({
            ...valid,
            memoryPreparations: [{...preparation, hitCount: 1}],
        }),
        /preparation counts must match its complete hit audit/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({...valid, memoryToolCalls: {}}),
        /memory tool histogram must exactly derive/u,
    );
});

void test('successful result schema requires one bound persisted answer audit', () => {
    const valid = successfulResult();
    assert.doesNotThrow(() => QuestionResultSchema.parse(valid));
    assert.throws(
        () => QuestionResultSchema.parse({...valid, runIds: []}),
        /persisted runs with terminal formation coverage/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({
            ...valid,
            agentToolCalls: [{
                runId: 2,
                phase: 'answer',
                sessionIndex: null,
                sequence: 0,
                agentName: 'assistant',
                toolName: 'non_memory_tool',
                status: 'completed',
                errorType: null,
                durationMs: 1,
                params: {},
                response: {},
                createdAt: '2026-09-03T00:00:00.000Z',
            }],
        }),
        /tool-call audit must belong to a recorded run/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({
            ...valid,
            memoryPreparations: valid.memoryPreparations.map((preparation) => ({
                ...preparation,
                runId: 2,
            })),
        }),
        /memory-preparation audit must belong to a recorded run/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({...valid, formationJobs: []}),
        /terminal formation coverage/u,
    );
    const skipped = valid.formationJobs[0];
    assert.throws(
        () => QuestionResultSchema.parse({
            ...valid,
            formationJobs: skipped === undefined ? [] : [{
                ...completedTurnJob(1),
                sourceRunId: skipped.sourceRunId,
                status: 'failed',
                phases: [],
                errorCode: 'curator_failed',
                errorMessage: 'failure',
                errorAt: '2026-09-03T00:00:01.000Z',
            }],
        }),
        /successful results cannot contain failed formation jobs/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({...valid, memoryPreparations: []}),
        /complete answer preparation audit/u,
    );
    assert.throws(
        () => QuestionResultSchema.parse({
            ...valid,
            answerMemoryContract: {
                preparation: 'not_run',
                anchoredRecall: 'not_run',
                issues: [],
            },
        }),
        /cannot leave the answer memory contract untested/u,
    );
});

void test('consolidation audit links source runs and ordered persisted model phases', () => {
    const firstJob = completedTurnJob(1);
    const secondJob = completedTurnJob(2);
    const skippedAnswer = {
        ...successfulResult().formationJobs[0]!,
        sourceRunId: 3,
    };
    const turns = [formationTurn(firstJob, 0), formationTurn(secondJob, 1)];
    const answerPreparation = successfulResult().memoryPreparations[0]!;
    const consolidation = completedConsolidation();
    const result = {
        ...minimalResult(),
        hypothesis: 'answer',
        sessionsAttempted: 1,
        sessionsCompleted: 1,
        runIds: [1, 2, 3],
        formationJobs: [firstJob, secondJob, skippedAnswer],
        formationTurns: turns,
        memoryPreparations: [
            ...turns.map((turn) => ({
                ...turn.memoryPreparation,
                runId: turn.runId,
                phase: 'source_turn' as const,
                sessionIndex: turn.processedSessionIndex,
                turnId: turn.turnId,
            })),
            {...answerPreparation, runId: 3},
        ],
        consolidation,
        answerMemoryContract: {preparation: 'passed', anchoredRecall: 'passed', issues: []},
        error: null,
    };
    const valid = {
        ...result,
        formationTokens: formationTokenTotalsFromAudit(result),
    };
    assert.doesNotThrow(() => QuestionResultSchema.parse(valid));
    assert.doesNotThrow(() => QuestionResultSchema.parse({
        ...valid,
        consolidation: {
            ...consolidation,
            jobs: [{...consolidation.jobs[0]!, leaseEpoch: 2}],
        },
    }));
    assert.throws(() => QuestionResultSchema.parse({
        ...valid,
        consolidation: {
            ...consolidation,
            jobs: [{...consolidation.jobs[0]!, sourceRunId: 1}],
        },
    }), /exactly match its drain summary|exact completed job/u);
    assert.throws(() => QuestionResultSchema.parse({
        ...valid,
        consolidation: {...consolidation, jobsTruncated: true},
    }), /complete untruncated consolidation passes/u);
    assert.throws(() => QuestionResultSchema.parse({
        ...valid,
        consolidation: {
            ...consolidation,
            jobs: [{...consolidation.jobs[0]!, phasesTruncated: true, phaseAuditComplete: false}],
        },
    }), /exact completed job/u);
    assert.throws(() => QuestionResultSchema.parse({
        ...valid,
        consolidation: {
            ...consolidation,
            jobs: [{...consolidation.jobs[0]!, phases: [
                consolidationPhase('reconciliation'),
                consolidationPhase('consolidation'),
            ]}],
        },
    }), /ordered final consolidation\/reconciliation phases|ordered terminal phase audit/u);
});

function completedConsolidation(): NonNullable<QuestionResult['consolidation']> {
    const jobId = '00000000-0000-4000-8000-000000000010';
    const sourceTurnJobIds = [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
    ];
    const summary = {
        jobId,
        sourceRunId: 2,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds,
        status: 'completed' as const,
        consolidationModel: 'consolidate',
        reconcileModel: 'model',
        sourceModel: 'answer',
        attempts: 1,
        publishedEntryCount: 0,
        errorCode: null,
        createdAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
    };
    const job = {
        status: 'completed' as const,
        jobId,
        jobKind: 'consolidation' as const,
        sourceRunId: 2,
        conversationKey: summary.conversationKey,
        sourceTurnJobIds,
        curatorVersion: 'formation-v1',
        extractionModel: 'consolidate',
        consolidationModel: 'consolidate',
        reconcileModel: 'model',
        sourceModel: 'answer',
        sourceReasoningEffort: null,
        memoryDefinitionDigest: 'digest',
        attempts: 1,
        leaseEpoch: 1,
        evidenceRegistry: {version: 1 as const, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        publishedEntryCount: 0,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        admission: null,
        phaseAuditComplete: true as const,
        phasesTruncated: false as const,
        phases: [consolidationPhase('consolidation'), consolidationPhase('reconciliation')],
    };
    return {
        now: '2026-09-03T00:00:02.000Z',
        consolidation: {queued: 1, scanIterations: 1},
        formation: {claimed: 1, completed: 1, failed: 0, iterations: 1},
        drainJobs: [summary],
        jobs: [job],
        jobsTruncated: false,
        expectedConversations: 1,
        memoryChanges: [],
        memoryEntryCountAfter: 0,
    };
}

function minimalResult(): QuestionResult {
    return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint: 'a'.repeat(64),
        questionId: 'question',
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
        tokens: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            incompleteReports: 0,
        },
        formationTokens: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            incompleteReports: 0,
        },
        warnings: [],
        error: 'fixture failure',
        durationMs: 0,
    };
}

function successfulResult(): QuestionResult {
    return {
        ...minimalResult(),
        hypothesis: 'hypothesis',
        runIds: [1],
        memoryPreparations: [{
            runId: 1,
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
        }],
        formationJobs: [{
            sourceRunId: 1,
            status: 'skipped',
            skipReason: 'question_only',
            admission: {
                status: 'skipped',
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
        }],
        answerMemoryContract: {preparation: 'passed', anchoredRecall: 'passed', issues: []},
        consolidation: emptyConsolidation(),
        error: null,
    };
}

function completedTurnJob(sourceRunId: number) {
    const jobId = `00000000-0000-4000-8000-${String(sourceRunId).padStart(12, '0')}`;
    return {
        jobId,
        jobKind: 'turn' as const,
        sourceRunId,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: 'formation-v1',
        extractionModel: 'model',
        consolidationModel: null,
        reconcileModel: 'model',
        sourceModel: 'answer',
        sourceReasoningEffort: null,
        memoryDefinitionDigest: 'digest',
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
        phases: [
            formationPhase('extraction', {jobId}),
            formationPhase('reconciliation', {jobId}),
        ],
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1_000,
    };
}

function formationPhase(
    phase: 'extraction' | 'reconciliation',
    overrides: Readonly<{
        jobId?: string;
        attempt?: number;
        status?: 'completed' | 'failed';
    }> = {},
): EvalFormationExactPhase {
    const status = overrides.status ?? 'completed';
    const phaseAudit = {
        jobId: overrides.jobId ?? '00000000-0000-4000-8000-000000000001',
        jobKind: 'turn' as const,
        attempt: overrides.attempt ?? 1,
        leaseEpoch: overrides.attempt ?? 1,
        phase,
        provider: 'openai',
        model: 'model',
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 0,
    };
    return status === 'failed'
        ? {...phaseAudit, status: 'failed', errorCode: 'dispatch_failed'}
        : {...phaseAudit, status: 'completed', errorCode: null};
}

function formationTurn(
    formationJob: ReturnType<typeof completedTurnJob>,
    turnIndex: number,
): QuestionResult['formationTurns'][number] {
    const {
        runId: _runId,
        phase: _phase,
        sessionIndex: _sessionIndex,
        turnId: _turnId,
        ...memoryPreparation
    } = successfulResult().memoryPreparations[0]!;
    void _runId;
    void _phase;
    void _sessionIndex;
    void _turnId;
    const turnId = `question:session:${String(turnIndex)}`;
    return {
        turnId,
        sourceSessionId: 'session',
        datasetSessionIndex: 0,
        processedSessionIndex: 0,
        turnIndex,
        runId: formationJob.sourceRunId,
        continuationId: `continuation-${String(turnIndex)}`,
        observedAt: `2026-09-03T00:00:0${String(turnIndex)}.000Z`,
        messages: [{
            messageId: `message-${String(turnIndex)}`,
            sourceSessionId: 'session',
            datasetSessionIndex: 0,
            processedSessionIndex: 0,
            messageIndex: turnIndex,
            turnId,
            role: 'user',
            content: `source ${String(turnIndex)}`,
            observedAt: `2026-09-03T00:00:0${String(turnIndex)}.000Z`,
            hasAnswer: true,
        }],
        generatedAssistant: null,
        memoryPreparation,
        formationJob,
        memoryChanges: [],
        memoryEntryCountAfter: 0,
    };
}

function consolidationPhase(phase: 'consolidation' | 'reconciliation') {
    return {
        jobId: '00000000-0000-4000-8000-000000000010',
        jobKind: 'consolidation' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase,
        status: 'completed' as const,
        provider: 'openai',
        model: phase === 'consolidation' ? 'consolidate' : 'model',
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1_000,
        errorCode: null,
    };
}

function emptyConsolidation(): NonNullable<QuestionResult['consolidation']> {
    return {
        now: '2026-09-03T00:00:02.000Z',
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
