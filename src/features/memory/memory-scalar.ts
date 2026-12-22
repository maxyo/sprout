import {z} from 'zod';

export const MEMORY_CLAIM_SCALAR_OPERATIONS = [
    'aggregate',
    'increment',
] as const;

const MemoryScalarValueSchema = z.number()
    .min(-Number.MAX_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER);

const MemoryScalarUnitSchema = z.string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[a-z][a-z0-9]*(?:[._/-][a-z0-9]+)*$/u);

export const MemoryClaimScalarSchema = z.discriminatedUnion('operation', [
    z.object({
        operation: z.literal('aggregate'),
        value: MemoryScalarValueSchema,
        unit: MemoryScalarUnitSchema,
    }).strict(),
    z.object({
        operation: z.literal('increment'),
        value: MemoryScalarValueSchema,
        unit: MemoryScalarUnitSchema,
    }).strict(),
]);

export type MemoryClaimScalar = z.infer<typeof MemoryClaimScalarSchema>;

export const MemoryNormalizedScalarSchema = z.object({
    value: MemoryScalarValueSchema,
    unit: MemoryScalarUnitSchema,
}).strict();

export type MemoryNormalizedScalar = z.infer<typeof MemoryNormalizedScalarSchema>;

/**
 * Resolves the extraction model's semantic operation without inspecting its source language.
 * An aggregate is already the complete value. An increment needs a compatible, previously
 * resolved value; without one, silently inventing a base would corrupt the scalar slot.
 */
export function resolveMemoryClaimScalar(
    claim: MemoryClaimScalar,
    previous: MemoryNormalizedScalar | null,
): MemoryNormalizedScalar | null {
    if (claim.operation === 'aggregate') {
        return Object.freeze({value: normalizeZero(claim.value), unit: claim.unit});
    }
    if (previous === null || previous.unit !== claim.unit) return null;
    const value = normalizeZero(previous.value + claim.value);
    if (!MemoryScalarValueSchema.safeParse(value).success) return null;
    return Object.freeze({value, unit: claim.unit});
}

export function memoryNormalizedScalarsEqual(
    left: MemoryNormalizedScalar | null,
    right: MemoryNormalizedScalar | null,
): boolean {
    return left !== null
        && right !== null
        && left.value === right.value
        && left.unit === right.unit;
}

function normalizeZero(value: number): number {
    return Object.is(value, -0) ? 0 : value;
}
