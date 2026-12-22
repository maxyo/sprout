import {z} from 'zod';
import type {MemoryCandidate} from '../memory-candidate';
import {rebindMemoryCandidateTargets, retainResolvedMemorySubjects} from '../memory-candidate-dependencies';
import {normalizeClaimAttribute} from '../memory-canonical-keys';
import type {MemoryNodeRef} from '../memory.contracts';
import {
    memoryNormalizedScalarsEqual,
    type MemoryNormalizedScalar,
} from '../memory-scalar';

/**
 * The reconciliation phase: what the model may decide, and what the engine lets
 * it do about it.
 *
 * The schema is small and the planner below is where the batch's central rule
 * lives — automatic formation may rewrite or retire only what automatic
 * formation wrote. Everything else it may do is additive: state the new claim
 * and record that the two disagree. Nothing in this module can produce a write
 * over an entry a person asked for, and the service enforces the same rule a
 * second time inside the transaction, because a rule this important should not
 * depend on one function being called.
 */

export const MEMORY_FORMATION_DECISION_ACTIONS = [
    'ADD',
    'UPDATE',
    'NOOP',
    'INVALIDATE',
] as const;

export type MemoryFormationDecisionAction =
    typeof MEMORY_FORMATION_DECISION_ACTIONS[number];

export const MEMORY_FORMATION_MUTATION_REASONS = [
    'changed',
    'wrong',
] as const;

export type MemoryFormationMutationReason =
    typeof MEMORY_FORMATION_MUTATION_REASONS[number];

/** Why a decision ended up doing what it did. The metric label. */
export const MEMORY_FORMATION_DECISION_OUTCOMES = [
    'added',
    'updated',
    'invalidated',
    'noop',
    'blocked_foreign',
    'unknown_target',
    'unknown_claim',
] as const;

export type MemoryFormationDecisionOutcome =
    typeof MEMORY_FORMATION_DECISION_OUTCOMES[number];

const TargetSchema = z.object({
    entity: z.string().trim().min(1).max(64),
    id: z.string().trim().min(1).max(256),
}).strict();

const DecisionFields = {
    ref: z.string().trim().min(1).max(128),
    target: TargetSchema.nullish(),
    explanation: z.string().trim().min(1).max(2_000).nullish(),
} as const;

export const MemoryFormationDecisionSchema = z.discriminatedUnion('action', [
    z.object({
        ...DecisionFields,
        action: z.literal('ADD'),
        reason: z.null().optional(),
        slotSource: TargetSchema.nullish(),
    }).strict(),
    z.object({...DecisionFields, action: z.literal('NOOP'), reason: z.null().optional()}).strict(),
    z.object({
        ...DecisionFields,
        action: z.literal('UPDATE'),
        reason: z.enum(MEMORY_FORMATION_MUTATION_REASONS),
    }).strict(),
    z.object({
        ...DecisionFields,
        action: z.literal('INVALIDATE'),
        reason: z.enum(MEMORY_FORMATION_MUTATION_REASONS),
    }).strict(),
]);

export const MemoryFormationDecisionBatchSchema = z.object({
    decisions: z.array(MemoryFormationDecisionSchema).max(64),
}).strict();

export type MemoryFormationDecision = z.infer<typeof MemoryFormationDecisionSchema>;
export type MemoryFormationDecisionBatch = z.infer<typeof MemoryFormationDecisionBatchSchema>;

/**
 * The JSON Schema handed to the model. Written out rather than derived from the
 * Zod object because the provider contract wants a plain draft-2020-12 object
 * with `additionalProperties: false` on every level, and the derivation would
 * have to be post-processed into exactly this anyway.
 */
export const MEMORY_FORMATION_DECISION_JSON_SCHEMA: Readonly<Record<string, unknown>> =
    Object.freeze({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        required: ['decisions'],
        properties: {
            decisions: {
                type: 'array',
                maxItems: 64,
                items: {
                    anyOf: MEMORY_FORMATION_DECISION_ACTIONS.map(decisionJsonSchema),
                },
            },
        },
    });

function decisionJsonSchema(action: MemoryFormationDecisionAction): Record<string, unknown> {
    const mutating = action === 'UPDATE' || action === 'INVALIDATE';
    const evidenceOnly = action === 'NOOP';
    return {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'action', 'target', 'reason', 'explanation', ...(action === 'ADD' ? ['slotSource'] : [])],
        properties: {
            ref: {
                type: 'string',
                description: 'The claim ref this decision answers.',
            },
            action: {
                type: 'string',
                enum: [action],
                description:
                    'ADD stores the claim, UPDATE replaces an entry, INVALIDATE retires one, '
                    + 'and NOOP leaves content unchanged while optionally attaching evidence.',
            },
            target: mutating
                ? {
                    type: 'object',
                    additionalProperties: false,
                    required: ['entity', 'id'],
                    description: 'The existing entry this mutation acts on.',
                    properties: {
                        entity: {type: 'string'},
                        id: {type: 'string'},
                    },
                }
                : evidenceOnly
                    ? {
                        anyOf: [{
                            type: 'object',
                            additionalProperties: false,
                            required: ['entity', 'id'],
                            description:
                                'The exact equivalent automatic entry that should receive only '
                                + 'this claim\'s new evidence, or null when no evidence is safe '
                                + 'to attach.',
                            properties: {
                                entity: {type: 'string'},
                                id: {type: 'string'},
                            },
                        }, {type: 'null'}],
                    }
                    : {
                    type: 'null',
                    description: 'Must be null for ADD.',
                },
            ...(action === 'ADD' ? {
                slotSource: {
                    anyOf: [{
                        type: 'object',
                        additionalProperties: false,
                        required: ['entity', 'id'],
                        properties: {
                            entity: {type: 'string'},
                            id: {type: 'string'},
                        },
                    }, {type: 'null'}],
                    description: 'Existing same-entity claim whose canonical attribute this ADD uses. '
                        + 'Choose only the same resolved subject, property and named applicability scope '
                        + 'from allowedCandidates; this never grants permission to modify that entry. '
                        + 'Use null when no such slot is established.',
                },
            } : {}),
            reason: mutating
                ? {
                    type: 'string',
                    enum: [...MEMORY_FORMATION_MUTATION_REASONS],
                    description:
                        'For a separate immutable assertion revision, use changed when the old '
                        + 'entry used to be true, or wrong when it was never true. Natural-key '
                        + 'object metadata can update in place while identity is unchanged.',
                }
                : {
                    type: 'null',
                    description: 'Must be null for ADD and NOOP.',
                },
            explanation: {
                type: ['string', 'null'],
                description:
                    'Optional short human-readable justification. Never put prose in reason.',
            },
        },
    };
}

/** An existing entry as the planner needs to see it. */
export type MemoryFormationExistingEntry = Readonly<{
    entity: string;
    id: string;
    sourceKind: string | null;
    claimAttribute?: string | null;
    normalizedScalar?: MemoryNormalizedScalar | null;
}>;

export type MemoryFormationPlannedMutation = Readonly<{
    entity: string;
    id: string;
    reason: MemoryFormationMutationReason;
    explanation?: string;
}>;

export type MemoryFormationDecisionRecord = Readonly<{
    ref: string;
    action: MemoryFormationDecisionAction;
    outcome: MemoryFormationDecisionOutcome;
    reason?: MemoryFormationMutationReason;
}>;

export type MemoryFormationPlan = Readonly<{
    /** Candidates to write, with their relations already repaired. */
    candidates: readonly MemoryCandidate[];
    /** Candidate ref to the entry it replaces, including lifecycle semantics. */
    targets: Readonly<Record<string, MemoryFormationPlannedMutation>>;
    /** NOOP candidate ref to an equivalent entry that receives evidence only. */
    evidenceTargets: Readonly<Record<string, MemoryNodeRef>>;
    slotSources: Readonly<Record<string, MemoryNodeRef>>;
    invalidate: readonly MemoryFormationPlannedMutation[];
    records: readonly MemoryFormationDecisionRecord[];
}>;

export const FORMATION_AUTO_SOURCE_KIND = 'formation_auto';

/**
 * Turns a batch of decisions into what the publisher is allowed to do.
 *
 * Four things happen here, in this order, and the order matters:
 *
 * 1. A decision naming a claim that does not exist is dropped. The model
 *    invents refs occasionally, and a ref that does not resolve cannot be
 *    checked against anything.
 * 2. A claim no decision mentions is treated as `NOOP`. A targeted `NOOP`
 *    keeps only enough of the claim to attach its evidence to that exact auto
 *    entry; an untargeted `NOOP` writes nothing. Silence is not consent to
 *    write.
 * 3. `UPDATE` and `INVALIDATE` are checked against the entry they name. If the
 *    entry is missing from the recalled set the decision degrades to `ADD`,
 *    because the model was reasoning about something the planner cannot see. If
 *    the entry exists but was not written by automatic formation, the decision
 *    degrades to `ADD`. Claim-slot arbitration records any mechanical
 *    contradiction through its engine-owned lifecycle path; the planner never
 *    places a model-denied lifecycle relation back into a candidate.
 * 4. An `INVALIDATE` that survives retires the entry and does not store the
 *    claim; the claim is what justified the retirement, not a replacement for
 *    it. A model that wants both says `INVALIDATE` for one claim and `ADD` for
 *    another.
 */
export function planMemoryFormationDecisions(input: Readonly<{
    claims: readonly MemoryCandidate[];
    decisions: readonly MemoryFormationDecision[];
    existing: readonly MemoryFormationExistingEntry[];
}>): MemoryFormationPlan {
    const claimsByRef = new Map(input.claims.map((claim) => [claim.ref, claim]));
    const existingByKey = new Map(
        input.existing.map((entry) => [entryKey(entry.entity, entry.id), entry]),
    );
    const decided = new Map<string, MemoryFormationDecision>();
    const records: MemoryFormationDecisionRecord[] = [];
    for (const decision of input.decisions) {
        if (!claimsByRef.has(decision.ref) || decided.has(decision.ref)) {
            records.push({
                ref: decision.ref,
                action: decision.action,
                outcome: 'unknown_claim',
                ...(decision.action === 'UPDATE' || decision.action === 'INVALIDATE'
                    ? {reason: decision.reason}
                    : {}),
            });
            continue;
        }
        decided.set(decision.ref, decision);
    }

    const candidates: MemoryCandidate[] = [];
    const targets: Record<string, MemoryFormationPlannedMutation> = {};
    const evidenceTargets: Record<string, MemoryNodeRef> = {};
    const slotSources = new Map<string, MemoryNodeRef>();
    const existingSubjects = new Map<string, MemoryNodeRef>();
    const invalidate: MemoryFormationPlannedMutation[] = [];
    const mutatedTargets = new Set<string>();

    for (const claim of input.claims) {
        const decision = decided.get(claim.ref);
        if (decision === undefined) {
            records.push({ref: claim.ref, action: 'NOOP', outcome: 'noop'});
            continue;
        }
        if (decision.action === 'NOOP') {
            const target = decision.target ?? null;
            const entry = target === null
                ? undefined
                : existingByKey.get(entryKey(target.entity, target.id));
            if (target === null) {
                records.push({ref: claim.ref, action: 'NOOP', outcome: 'noop'});
                continue;
            }
            if (entry === undefined || entry.entity !== claim.entity) {
                records.push({ref: claim.ref, action: 'NOOP', outcome: 'unknown_target'});
                continue;
            }
            existingSubjects.set(claim.ref, {entity: entry.entity, id: entry.id});
            if (entry.sourceKind !== FORMATION_AUTO_SOURCE_KIND) {
                records.push({ref: claim.ref, action: 'NOOP', outcome: 'blocked_foreign'});
                continue;
            }
            if (
                (claim.evidenceRefs?.length ?? 0) === 0
                && (claim.externalEvidence?.length ?? 0) === 0
            ) {
                records.push({ref: claim.ref, action: 'NOOP', outcome: 'noop'});
                continue;
            }
            const targetKey = entryKey(entry.entity, entry.id);
            if (mutatedTargets.has(targetKey)) {
                records.push({ref: claim.ref, action: 'NOOP', outcome: 'noop'});
                continue;
            }
            mutatedTargets.add(targetKey);
            candidates.push(claim);
            evidenceTargets[claim.ref] = {entity: entry.entity, id: entry.id};
            records.push({ref: claim.ref, action: 'NOOP', outcome: 'noop'});
            continue;
        }
        if (decision.action === 'INVALIDATE' && claim.scalar?.operation === 'increment') {
            records.push({
                ref: claim.ref,
                action: 'INVALIDATE',
                outcome: 'noop',
                reason: decision.reason,
            });
            continue;
        }
        if (
            decision.action === 'UPDATE'
            && claim.scalar?.operation === 'increment'
            && decision.reason !== 'changed'
        ) {
            records.push({
                ref: claim.ref,
                action: 'UPDATE',
                outcome: 'noop',
                reason: decision.reason,
            });
            continue;
        }
        if (decision.action === 'ADD') {
            const source = decision.slotSource;
            if (source !== null && source !== undefined) {
                const entry = existingByKey.get(entryKey(source.entity, source.id));
                if (
                    entry === undefined
                    || entry.entity !== claim.entity
                    || !entry.claimAttribute?.trim()
                    || !claim.attribute?.trim()
                    || claim.subject === undefined
                    || claim.scalar?.operation === 'increment'
                    || (decision.target !== null && decision.target !== undefined)
                ) {
                    throw new Error('Invalid formation ADD claim-slot source.');
                }
                slotSources.set(claim.ref, {entity: entry.entity, id: entry.id});
            }
            if (claim.scalar?.operation === 'increment') {
                records.push({ref: claim.ref, action: 'ADD', outcome: 'noop'});
                continue;
            }
            candidates.push(claim);
            records.push({ref: claim.ref, action: 'ADD', outcome: 'added'});
            continue;
        }
        const target = decision.target ?? null;
        const entry = target === null
            ? undefined
            : existingByKey.get(entryKey(target.entity, target.id));
        if (target === null || entry === undefined) {
            if (claim.scalar?.operation === 'increment') {
                records.push({
                    ref: claim.ref,
                    action: decision.action,
                    outcome: 'unknown_target',
                    reason: decision.reason,
                });
                continue;
            }
            candidates.push(claim);
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'unknown_target',
                reason: decision.reason,
            });
            continue;
        }
        if (decision.action === 'UPDATE' && entry.entity !== claim.entity) {
            if (claim.scalar?.operation === 'increment') {
                records.push({
                    ref: claim.ref,
                    action: decision.action,
                    outcome: 'unknown_target',
                    reason: decision.reason,
                });
                continue;
            }
            candidates.push(claim);
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'added',
                reason: decision.reason,
            });
            continue;
        }
        if (
            decision.action === 'UPDATE'
            && claim.scalar?.operation === 'aggregate'
            && sameClaimAttribute(claim.attribute, entry.claimAttribute)
            && memoryNormalizedScalarsEqual(
                {value: claim.scalar.value, unit: claim.scalar.unit},
                entry.normalizedScalar ?? null,
            )
        ) {
            if (
                entry.sourceKind === FORMATION_AUTO_SOURCE_KIND
                && (
                    (claim.evidenceRefs?.length ?? 0) > 0
                    || (claim.externalEvidence?.length ?? 0) > 0
                )
            ) {
                const targetKey = entryKey(entry.entity, entry.id);
                if (!mutatedTargets.has(targetKey)) {
                    mutatedTargets.add(targetKey);
                    candidates.push(claim);
                    evidenceTargets[claim.ref] = {entity: entry.entity, id: entry.id};
                }
            }
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'noop',
                reason: decision.reason,
            });
            continue;
        }
        if (entry.sourceKind !== FORMATION_AUTO_SOURCE_KIND) {
            if (claim.scalar?.operation === 'increment') {
                records.push({
                    ref: claim.ref,
                    action: decision.action,
                    outcome: 'blocked_foreign',
                    reason: decision.reason,
                });
                continue;
            }
            candidates.push(claim);
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'blocked_foreign',
                reason: decision.reason,
            });
            continue;
        }
        if (
            decision.action === 'UPDATE'
            && claim.scalar?.operation === 'increment'
            && (
                entry.normalizedScalar === null
                || entry.normalizedScalar === undefined
                || entry.normalizedScalar.unit !== claim.scalar.unit
                || !sameClaimAttribute(claim.attribute, entry.claimAttribute)
            )
        ) {
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'noop',
                reason: decision.reason,
            });
            continue;
        }
        const mutationKey = entryKey(entry.entity, entry.id);
        if (mutatedTargets.has(mutationKey)) {
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'noop',
                reason: decision.reason,
            });
            continue;
        }
        mutatedTargets.add(mutationKey);
        if (decision.action === 'INVALIDATE') {
            invalidate.push({
                entity: entry.entity,
                id: entry.id,
                reason: decision.reason,
                ...(decision.explanation === null || decision.explanation === undefined
                    ? {}
                    : {explanation: decision.explanation}),
            });
            records.push({
                ref: claim.ref,
                action: decision.action,
                outcome: 'invalidated',
                reason: decision.reason,
            });
            continue;
        }
        candidates.push(claim);
        targets[claim.ref] = {
            entity: entry.entity,
            id: entry.id,
            reason: decision.reason,
            ...(decision.explanation === null || decision.explanation === undefined
                ? {}
                : {explanation: decision.explanation}),
        };
        records.push({
            ref: claim.ref,
            action: decision.action,
            outcome: 'updated',
            reason: decision.reason,
        });
    }

    const invalidated = new Set(invalidate.map((target) => entryKey(target.entity, target.id)));
    for (const [ref, target] of existingSubjects) {
        if (invalidated.has(entryKey(target.entity, target.id))) existingSubjects.delete(ref);
    }
    const rebound = rebindMemoryCandidateTargets(candidates, existingSubjects);
    const resolved = retainResolvedMemorySubjects(rebound);
    const retained = new Set(resolved.map(({ref}) => ref));
    const dropped = new Set(candidates.filter(({ref}) => !retained.has(ref)).map(({ref}) => ref));
    return Object.freeze({
        candidates: Object.freeze(resolved.map((candidate) => ({
            ...candidate,
            relations: candidate.relations.filter(
                (relation) => !('candidateRef' in relation.target)
                    || retained.has(relation.target.candidateRef),
            ),
        }))),
        targets: Object.freeze(Object.fromEntries(Object.entries(targets).filter(([ref]) => !dropped.has(ref)))),
        evidenceTargets: Object.freeze(Object.fromEntries(Object.entries(evidenceTargets).filter(([ref]) => !dropped.has(ref)))),
        slotSources: Object.freeze(Object.fromEntries([...slotSources].filter(([ref]) => !dropped.has(ref)))),
        invalidate: Object.freeze(invalidate),
        records: Object.freeze(records.map((record) => dropped.has(record.ref)
            ? {...record, outcome: 'noop' as const} : record)),
    });
}

function sameClaimAttribute(
    claimAttribute: string | undefined,
    entryAttribute: string | null | undefined,
): boolean {
    return claimAttribute !== undefined
        && entryAttribute !== null
        && entryAttribute !== undefined
        && normalizeClaimAttribute(claimAttribute) === normalizeClaimAttribute(entryAttribute);
}

function entryKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}
