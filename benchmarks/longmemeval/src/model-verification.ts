import {z} from 'zod';
import type {EvalFormationDrainJob, EvalTrace} from './contracts';
import type {FormationJobTelemetry} from './formation';
import type {ModelBindings} from './models';

const ObservableRunModelSchema = z.looseObject({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningEffort: z.string().trim().min(1).nullable(),
});

const ObservableFormationPhaseSchema = z.looseObject({
    phase: z.enum(['extraction', 'reconciliation', 'consolidation']),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
});

type RunModelRole = 'answer' | 'judge';
type FormationModelRole = 'extraction' | 'reconciliation' | 'consolidation';

export type ObservedRunModel = Readonly<{
    provider: string;
    model: string;
    reasoningEffort: string | null;
}>;

export class BenchmarkModelBindingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BenchmarkModelBindingError';
    }
}

export function assertRunModelBinding(input: Readonly<{
    role: RunModelRole;
    trace: EvalTrace | null;
    expected: ModelBindings[RunModelRole];
}>): ObservedRunModel {
    if (input.trace === null) throw bindingError(input.role, 'run trace is unavailable');
    const parsed = ObservableRunModelSchema.safeParse(input.trace.run);
    if (!parsed.success) {
        throw bindingError(
            input.role,
            'run trace does not expose non-empty provider, model, and reasoningEffort',
        );
    }
    const actual = parsed.data;
    if (actual.provider !== input.expected.provider) {
        throw mismatch(input.role, 'provider', input.expected.provider, actual.provider);
    }
    if (actual.model !== input.expected.model) {
        throw mismatch(input.role, 'model', input.expected.model, actual.model);
    }
    if (
        input.expected.reasoningEffort !== undefined
        && actual.reasoningEffort !== input.expected.reasoningEffort
    ) {
        throw mismatch(
            input.role,
            'reasoningEffort',
            input.expected.reasoningEffort,
            actual.reasoningEffort,
        );
    }
    return Object.freeze({
        provider: actual.provider,
        model: actual.model,
        reasoningEffort: actual.reasoningEffort,
    });
}

export function assertFormationModelBindings(input: Readonly<{
    formation: FormationJobTelemetry;
    expected: ModelBindings;
}>): void {
    const {formation, expected} = input;
    if (formation.status === 'skipped') {
        if (formation.phases.length > 0) {
            throw bindingError(
                'formation',
                `skipped source run ${String(formation.sourceRunId)} unexpectedly has phase telemetry`,
            );
        }
        return;
    }

    assertPersistedFormationBinding(
        'answer source',
        expected.answer.model,
        formation.sourceModel,
        formation.sourceRunId,
    );
    assertPersistedFormationBinding(
        'reconciliation',
        expected.reconciliation.model,
        formation.reconcileModel,
        formation.sourceRunId,
    );
    if (
        expected.answer.reasoningEffort !== undefined
        && formation.sourceReasoningEffort !== expected.answer.reasoningEffort
    ) {
        throw mismatch(
            'formation answer source',
            'reasoningEffort',
            expected.answer.reasoningEffort,
            formation.sourceReasoningEffort,
        );
    }

    const observed = new Set<FormationModelRole>();
    for (const [index, phase] of (formation.phases ?? []).entries()) {
        const parsed = ObservableFormationPhaseSchema.safeParse(phase);
        if (!parsed.success) {
            throw bindingError(
                'formation',
                `phase ${String(index)} for source run ${String(formation.sourceRunId)} `
                + 'does not expose non-empty provider and model',
            );
        }
        const actual = parsed.data;
        observed.add(actual.phase);
        const binding = expected[actual.phase];
        const expectedProvider = formationProvider(binding.provider);
        if (actual.provider !== expectedProvider) {
            throw mismatch(
                `formation ${actual.phase}`,
                'provider',
                expectedProvider,
                actual.provider,
            );
        }
        if (actual.model !== binding.model) {
            throw mismatch(`formation ${actual.phase}`, 'model', binding.model, actual.model);
        }
    }
    const required: FormationModelRole[] = ['extraction', 'reconciliation'];
    for (const phase of required) {
        if (!observed.has(phase)) {
            throw bindingError(
                `formation ${phase}`,
                `completed source run ${String(formation.sourceRunId)} has no phase telemetry`,
            );
        }
    }
}

export function assertConsolidationModelBinding(
    job: Pick<
        EvalFormationDrainJob,
        'sourceModel' | 'reconcileModel' | 'consolidationModel' | 'sourceRunId'
    >,
    expected: ModelBindings,
): void {
    assertPersistedFormationBinding(
        'consolidation answer source',
        expected.answer.model,
        job.sourceModel,
        job.sourceRunId,
    );
    assertPersistedFormationBinding(
        'consolidation reconciliation',
        expected.reconciliation.model,
        job.reconcileModel,
        job.sourceRunId,
    );
    assertPersistedFormationBinding(
        'consolidation',
        expected.consolidation.model,
        job.consolidationModel,
        job.sourceRunId,
    );
}

function assertPersistedFormationBinding(
    role: string,
    expected: string,
    actual: string | undefined,
    sourceRunId: number,
): void {
    if (actual === undefined || actual.trim().length === 0) {
        throw bindingError(
            `formation ${role}`,
            `source run ${String(sourceRunId)} does not expose its persisted model binding`,
        );
    }
    if (actual !== expected) throw mismatch(`formation ${role}`, 'model', expected, actual);
}

function formationProvider(provider: ModelBindings[FormationModelRole]['provider']): string {
    return provider === 'codex' ? 'openai' : provider;
}

function mismatch(
    role: string,
    field: string,
    expected: string,
    actual: string | null | undefined,
): BenchmarkModelBindingError {
    return bindingError(
        role,
        `${field} mismatch: manifest=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)}`,
    );
}

function bindingError(role: string, detail: string): BenchmarkModelBindingError {
    return new BenchmarkModelBindingError(`Benchmark ${role} model verification failed: ${detail}.`);
}
