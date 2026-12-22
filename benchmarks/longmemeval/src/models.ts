import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {BENCHMARK_ROOT} from './paths';

export const ModelProfileSchema = z.enum(['nano', 'fast', 'balanced', 'smart']);
export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);

export const ModelBindingSchema = z.object({
    provider: z.literal('codex'),
    profile: ModelProfileSchema,
    model: z.string().trim().min(1).max(256),
    reasoningEffort: ReasoningEffortSchema.optional(),
}).strict();

const JudgeModelBindingSchema = ModelBindingSchema.extend({
    reasoningEffort: ReasoningEffortSchema,
}).strict();

export const ModelBindingsSchema = z.object({
    answer: ModelBindingSchema,
    judge: JudgeModelBindingSchema,
    extraction: ModelBindingSchema,
    reconciliation: ModelBindingSchema,
    consolidation: ModelBindingSchema,
}).strict();

export type ModelBinding = z.infer<typeof ModelBindingSchema>;
export type ModelBindings = z.infer<typeof ModelBindingsSchema>;

export const LongMemRetrievalContractSchema = z.object({
    profile: z.literal('fts'),
    vectorEnabled: z.literal(false),
    embeddingEnabled: z.literal(false),
}).strict();

export type LongMemRetrievalContract = z.infer<typeof LongMemRetrievalContractSchema>;

export const LONGMEM_RETRIEVAL_CONTRACT: LongMemRetrievalContract = Object.freeze({
    profile: 'fts',
    vectorEnabled: false,
    embeddingEnabled: false,
});

export function loadModelBindings(benchmarkRoot?: string): ModelBindings {
    const file = benchmarkRoot !== undefined
        ? path.join(benchmarkRoot, 'models.json')
        : process.env.LONGMEMEVAL_MODELS_PATH === undefined
            ? path.join(BENCHMARK_ROOT, 'models.json')
            : path.resolve(process.env.LONGMEMEVAL_MODELS_PATH);
    return ModelBindingsSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
}

export function modelContractFingerprint(models: ModelBindings): string {
    return createHash('sha256').update(canonicalJson(models)).digest('hex');
}

export function modelContractLabel(binding: ModelBindings['judge']): string {
    return [
        'sprout',
        'longmemeval-judge',
        binding.provider,
        binding.model,
        binding.reasoningEffort,
    ].join(':');
}

export function assertConfigUsesModelProvider(
    provider: string,
    models: ModelBindings,
): void {
    const expected = new Set<string>(Object.values(models).map((binding) => binding.provider));
    if (expected.size !== 1 || !expected.has(provider)) {
        throw new Error(
            `Benchmark provider ${JSON.stringify(provider)} does not match models.json `
            + `providers ${JSON.stringify([...expected])}`,
        );
    }
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === 'object') {
        const record = value as Readonly<Record<string, unknown>>;
        const output: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const item = record[key];
            if (item !== undefined) output[key] = canonicalize(item);
        }
        return output;
    }
    return value;
}
