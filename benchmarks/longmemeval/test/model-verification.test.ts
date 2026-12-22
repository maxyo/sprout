import assert from 'node:assert/strict';
import test from 'node:test';
import type {
    EvalFormationDrainJob,
    EvalFormationExactPhase,
    EvalTrace,
} from '../src/contracts';
import type {FormationJobTelemetry} from '../src/formation';
import {
    assertConsolidationModelBinding,
    assertFormationModelBindings,
    assertRunModelBinding,
} from '../src/model-verification';
import {loadModelBindings} from '../src/models';

const MODELS = loadModelBindings();

void test('answer and judge verification fail closed on missing or mismatched trace fields', () => {
    assert.deepEqual(assertRunModelBinding({
        role: 'answer',
        trace: trace(),
        expected: MODELS.answer,
    }), {
        provider: 'codex',
        model: 'gpt-5.6-sol',
        reasoningEffort: 'low',
    });
    assert.throws(() => assertRunModelBinding({
        role: 'answer',
        trace: trace({model: 'wrong'}),
        expected: MODELS.answer,
    }), /answer model verification failed.*model mismatch/u);
    assert.throws(() => assertRunModelBinding({
        role: 'answer',
        trace: {run: {id: 1, status: 'completed'}, toolCalls: []},
        expected: MODELS.answer,
    }), /does not expose non-empty provider/u);
    assert.throws(() => assertRunModelBinding({
        role: 'judge',
        trace: trace({reasoningEffort: 'medium'}),
        expected: MODELS.judge,
    }), /judge model verification failed.*reasoningEffort mismatch/u);
    assert.doesNotThrow(() => assertRunModelBinding({
        role: 'judge',
        trace: trace({reasoningEffort: 'high'}),
        expected: MODELS.judge,
    }));
});

void test('completed turn formation requires exact persisted bindings and both phase traces', () => {
    assert.doesNotThrow(() => assertFormationModelBindings({
        formation: formation(),
        expected: MODELS,
    }));
    assert.throws(() => assertFormationModelBindings({
        formation: formation({phases: [phase('extraction', MODELS.extraction.model)]}),
        expected: MODELS,
    }), /formation reconciliation model verification failed.*no phase telemetry/u);
    assert.throws(() => assertFormationModelBindings({
        formation: formation({sourceModel: 'wrong'}),
        expected: MODELS,
    }), /formation answer source model verification failed.*model mismatch/u);
    assert.throws(() => assertFormationModelBindings({
        formation: formation({
            phases: [
                phase('extraction', MODELS.extraction.model, 'codex'),
                phase('reconciliation', MODELS.reconciliation.model),
            ],
        }),
        expected: MODELS,
    }), /formation extraction model verification failed.*provider mismatch/u);
});

void test('consolidation binding is verified independently from turn formation telemetry', () => {
    const job = consolidationJob();
    assert.doesNotThrow(() => assertConsolidationModelBinding(job, MODELS));
    assert.throws(
        () => assertConsolidationModelBinding({...job, consolidationModel: 'wrong'}, MODELS),
        /formation consolidation model verification failed.*model mismatch/u,
    );
});

void test('skipped formation is accepted only without model phase telemetry', () => {
    const skipped: FormationJobTelemetry = {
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
    };
    assert.doesNotThrow(() => assertFormationModelBindings({formation: skipped, expected: MODELS}));
    assert.throws(() => assertFormationModelBindings({
        formation: {...skipped, phases: [{
            phase: 'extraction',
            provider: 'openai',
            model: MODELS.extraction.model,
            tokens: {input: 1, cachedInput: 0, output: 1},
            tokenUsageComplete: true,
            modelCallCount: 1,
            modelCallCountComplete: true,
            repairCount: 0,
            durationMs: 1,
        }]},
        expected: MODELS,
    }), /unexpectedly has phase telemetry/u);
});

function trace(overrides: Readonly<{
    provider?: string;
    model?: string;
    reasoningEffort?: string | null;
}> = {}): EvalTrace {
    return {
        run: {
            id: 1,
            status: 'completed',
            provider: overrides.provider ?? MODELS.answer.provider,
            model: overrides.model ?? MODELS.answer.model,
            reasoningEffort: overrides.reasoningEffort === undefined
                ? 'low'
                : overrides.reasoningEffort,
        },
        toolCalls: [],
    };
}

function formation(overrides: Readonly<{
    sourceModel?: string;
    phases?: ReturnType<typeof phase>[];
}> = {}): FormationJobTelemetry {
    return {
        jobId: '00000000-0000-4000-8000-000000000001',
        jobKind: 'turn',
        sourceRunId: 1,
        conversationKey: `sha256:${'b'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: 'memory-curator-v10',
        extractionModel: MODELS.extraction.model,
        consolidationModel: null,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: overrides.sourceModel ?? MODELS.answer.model,
        sourceReasoningEffort: 'low',
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        leaseEpoch: 1,
        status: 'completed',
        attempts: 1,
        extractedCandidates: 0,
        decisionCounts: {ADD: 0, UPDATE: 0, NOOP: 0, INVALIDATE: 0},
        publishedGraphEntries: 0,
        publishedEntryCount: 0,
        evidenceRegistry: {version: 1, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        admission: null,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: overrides.phases ?? [
            phase('extraction', MODELS.extraction.model),
            phase('reconciliation', MODELS.reconciliation.model),
        ],
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        createdAt: '2026-09-03T00:00:00.000Z',
        updatedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1,
    };
}

function phase(
    name: 'extraction' | 'reconciliation',
    model: string,
    provider = 'openai',
): EvalFormationExactPhase {
    return {
        jobId: '00000000-0000-4000-8000-000000000001',
        jobKind: 'turn',
        attempt: 1,
        leaseEpoch: 1,
        phase: name,
        status: 'completed',
        provider,
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
        durationMs: 1,
        errorCode: null,
    };
}

function consolidationJob(): EvalFormationDrainJob {
    return {
        jobId: '00000000-0000-4000-8000-000000000002',
        sourceRunId: 1,
        conversationKey: `sha256:${'b'.repeat(64)}`,
        sourceTurnJobIds: [
            '00000000-0000-4000-8000-000000000003',
            '00000000-0000-4000-8000-000000000004',
        ],
        status: 'completed',
        consolidationModel: MODELS.consolidation.model,
        reconcileModel: MODELS.reconciliation.model,
        sourceModel: MODELS.answer.model,
        attempts: 1,
        publishedEntryCount: 1,
        errorCode: null,
        createdAt: '2026-09-03T00:00:00.000Z',
        finishedAt: '2026-09-03T00:00:01.000Z',
    };
}
