import {z} from 'zod';
import {MemoryCandidateRefSchema} from './memory-candidate';
import {MemoryRequestError} from './memory.contracts';
import type {MemoryCandidate} from './memory-candidate';
import type {MemoryEntityDefinition} from './memory-graph-schema';
import type {MemoryStoreNode} from './memory-store.types';

export const MemoryRememberPreconditionSchema = z.object({
    ref: MemoryCandidateRefSchema.describe('Candidate ref whose natural-key entry is checked in the write transaction.'),
    expected: z.object({
        id: z.string().min(1).max(256).describe('Exact entry id from recall.'),
        version: z.number().int().positive().describe('Exact top-level entry version from recall.'),
    }).strict().nullable().describe('Expected entry and version, or null to require that the natural-key entry does not exist.'),
}).strict();

export const MemoryRememberPreconditionsSchema = z.array(MemoryRememberPreconditionSchema).min(1).max(5)
    .refine((items) => new Set(items.map(({ref}) => ref)).size === items.length,
        'Remember preconditions must not repeat a candidate ref.');

export const MemoryRememberConflictSchema = z.object({
    ref: MemoryCandidateRefSchema.describe('Candidate whose expected entry changed; no candidates or relations were written.'),
}).strict();

export type MemoryRememberPrecondition = z.infer<typeof MemoryRememberPreconditionSchema>;
export type MemoryRememberConflict = z.infer<typeof MemoryRememberConflictSchema>;

export class MemoryRememberConflictError extends Error {
    constructor(readonly conflict: MemoryRememberConflict) {
        super('Memory entry changed after recall.');
        this.name = 'MemoryRememberConflictError';
    }
}

export function validateRememberPreconditions(
    input: readonly MemoryRememberPrecondition[] | undefined,
    candidates: readonly MemoryCandidate[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): ReadonlyMap<string, MemoryRememberPrecondition> {
    const conditions = input === undefined ? [] : MemoryRememberPreconditionsSchema.parse(input);
    for (const condition of conditions) {
        const candidate = candidates.find(({ref}) => ref === condition.ref);
        if (candidate === undefined) {
            throw new MemoryRequestError(`Remember precondition refers to unknown candidate "${condition.ref}".`);
        }
        if (entities.get(candidate.entity)?.identityConstraint == null) {
            throw new MemoryRequestError('Remember preconditions require an entity with a natural key.');
        }
    }
    return new Map(conditions.map((condition) => [condition.ref, condition]));
}

export function assertRememberPrecondition(
    condition: MemoryRememberPrecondition | undefined,
    existing: MemoryStoreNode | null,
): void {
    if (condition === undefined) return;
    const matches = condition.expected === null ? existing === null
        : existing?.id === condition.expected.id && existing.meta.version === condition.expected.version;
    if (!matches) throw new MemoryRememberConflictError({ref: condition.ref});
}
