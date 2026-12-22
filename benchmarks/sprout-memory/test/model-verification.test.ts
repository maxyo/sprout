import assert from 'node:assert/strict';
import test from 'node:test';
import {
    EvalFormationResponseSchema,
    EvalTraceSchema,
} from '../../shared/src/sprout-contracts';
import {
    assertFormationModelBindings,
    assertRunModelBinding,
} from '../src/model-verification';
import {ModelBindingsSchema} from '../src/contracts';
import {manifest} from './helpers';

const MODELS = manifest().models;

void test('the manifest requires an explicit judge reasoning effort', () => {
    assert.throws(() => ModelBindingsSchema.parse({
        ...MODELS,
        judge: {
            provider: 'codex',
            profile: 'smart',
            model: MODELS.judge.model,
        },
    }), /reasoningEffort/u);
});

function trace(input: Readonly<{
    provider?: string;
    model?: string | null;
    reasoningEffort?: string | null;
}> = {}) {
    return EvalTraceSchema.parse({
        run: {
            id: 1,
            status: 'completed',
            provider: input.provider ?? 'codex',
            model: input.model === undefined ? MODELS.answer.model : input.model,
            reasoningEffort: input.reasoningEffort === undefined ? null : input.reasoningEffort,
        },
        continuation: null,
        toolCalls: [],
    });
}

function phase(
    name: 'extraction' | 'reconciliation' | 'consolidation',
    model: string,
    provider: string = 'openai',
) {
    return {
        phase: name,
        provider,
        model,
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        durationMs: 1,
    };
}

function formation(phases: readonly ReturnType<typeof phase>[]) {
    return EvalFormationResponseSchema.parse({
        status: 'completed',
        sourceRunId: 1,
        sourceModel: MODELS.answer.model,
        sourceReasoningEffort: null,
        reconcileModel: MODELS.reconciliation.model,
        phases,
    });
}

void test('answer verification requires observable provider and exact manifest model', () => {
    assert.deepEqual(assertRunModelBinding({
        role: 'answer',
        trace: trace(),
        expected: MODELS.answer,
    }), {
        provider: 'codex',
        model: 'gpt-smart',
        reasoningEffort: null,
    });
    assert.throws(() => assertRunModelBinding({
        role: 'answer',
        trace: trace({model: 'unmanifested-model'}),
        expected: MODELS.answer,
    }), /answer model verification failed.*model mismatch/u);
    assert.throws(() => assertRunModelBinding({
        role: 'answer',
        trace: null,
        expected: MODELS.answer,
    }), /run trace is unavailable/u);
    const missingProvider = EvalTraceSchema.parse({
        run: {id: 1, status: 'completed', model: MODELS.answer.model, reasoningEffort: null},
        continuation: null,
        toolCalls: [],
    });
    assert.throws(() => assertRunModelBinding({
        role: 'answer',
        trace: missingProvider,
        expected: MODELS.answer,
    }), /does not expose non-empty provider/u);
});

void test('judge verification checks the observed reasoning effort', () => {
    assert.doesNotThrow(() => assertRunModelBinding({
        role: 'judge',
        trace: trace({reasoningEffort: 'high'}),
        expected: MODELS.judge,
    }));
    assert.throws(() => assertRunModelBinding({
        role: 'judge',
        trace: trace({reasoningEffort: 'medium'}),
        expected: MODELS.judge,
    }), /judge model verification failed.*reasoningEffort mismatch/u);
});

void test('completed turn formation requires and verifies both executed phases', () => {
    assert.doesNotThrow(() => assertFormationModelBindings({
        formation: formation([
            phase('extraction', MODELS.extraction.model),
            phase('reconciliation', MODELS.reconciliation.model),
        ]),
        expected: MODELS,
    }));
    assert.throws(() => assertFormationModelBindings({
        formation: formation([phase('extraction', MODELS.extraction.model)]),
        expected: MODELS,
    }), /formation reconciliation model verification failed.*no phase telemetry/u);
});

void test('every observed formation phase, including consolidation, matches the manifest', () => {
    assert.doesNotThrow(() => assertFormationModelBindings({
        formation: formation([
            phase('extraction', MODELS.extraction.model),
            phase('reconciliation', MODELS.reconciliation.model),
            phase('consolidation', MODELS.consolidation.model),
        ]),
        expected: MODELS,
    }));
    assert.throws(() => assertFormationModelBindings({
        formation: formation([
            phase('extraction', MODELS.extraction.model),
            phase('reconciliation', MODELS.reconciliation.model),
            phase('consolidation', 'wrong-consolidation-model'),
        ]),
        expected: MODELS,
    }), /formation consolidation model verification failed.*model mismatch/u);
    assert.throws(() => assertFormationModelBindings({
        formation: formation([
            phase('extraction', MODELS.extraction.model, 'codex'),
            phase('reconciliation', MODELS.reconciliation.model),
        ]),
        expected: MODELS,
    }), /formation extraction model verification failed.*provider mismatch/u);
});

void test('an intentional formation skip is the only no-phase result accepted', () => {
    const skipped = EvalFormationResponseSchema.parse({
        status: 'missing',
        sourceRunId: 1,
        admission: {
            status: 'skipped',
            reason: 'agent_not_admitted',
            recordedAt: '2026-09-03T00:00:00.000Z',
            availableAt: null,
        },
        phases: [],
    });
    assert.doesNotThrow(() => assertFormationModelBindings({formation: skipped, expected: MODELS}));
    assert.throws(() => assertFormationModelBindings({
        formation: EvalFormationResponseSchema.parse({
            status: 'missing',
            sourceRunId: 1,
            admission: null,
            phases: [],
        }),
        expected: MODELS,
    }), /has no observable formation job/u);
});
