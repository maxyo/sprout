import {z} from 'zod';
import {
    MemoryCandidateBatchEnvelopeSchema,
    MemoryCandidateRefSchema,
    MemoryCandidateSchema,
} from '../memory-candidate';
import {MemoryEntryIntentSchema, MemoryNodeRefSchema, type MemoryNode} from '../memory.contracts';
import {MemoryHistoryAttributionSchema} from '../history/memory-history.contracts';
import {stableSha256} from '../../workflows/engine/common';
import {
    MEMORY_FORMATION_DECISION_OUTCOMES,
    MEMORY_FORMATION_MUTATION_REASONS,
    MemoryFormationDecisionBatchSchema,
} from './memory-formation-decisions';
import {
    MEMORY_FORMATION_MAX_CANDIDATES,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
} from './memory-formation.contracts';
import {MemoryEvidenceRegistrySchema} from '../../../shared/contracts/memory-evidence';

export const MEMORY_FORMATION_MAX_PUBLICATION_PLAN_BYTES = 256 * 1_024;
export const MEMORY_FORMATION_MAX_PUBLICATION_RECEIPT_BYTES = 64 * 1_024;

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const IdentifierSchema = z.string().trim().min(1).max(256);

const PublicationExpectedNodeSchema = z.strictObject({
    entity: z.string().trim().min(1).max(64),
    id: IdentifierSchema,
    expectedVersion: z.number().int().positive(),
    expectedStateDigest: DigestSchema,
});

const PublicationMutationSchema = PublicationExpectedNodeSchema.extend({
    reason: z.enum(MEMORY_FORMATION_MUTATION_REASONS),
    explanation: z.string().trim().min(1).max(2_000).optional(),
});

const PublicationRecordFields = {
    ref: MemoryCandidateRefSchema,
    outcome: z.enum(MEMORY_FORMATION_DECISION_OUTCOMES),
} as const;

const PublicationRecordSchema = z.discriminatedUnion('action', [
    z.strictObject({...PublicationRecordFields, action: z.literal('ADD')}),
    z.strictObject({...PublicationRecordFields, action: z.literal('NOOP')}),
    z.strictObject({
        ...PublicationRecordFields,
        action: z.literal('UPDATE'),
        reason: z.enum(MEMORY_FORMATION_MUTATION_REASONS),
    }),
    z.strictObject({
        ...PublicationRecordFields,
        action: z.literal('INVALIDATE'),
        reason: z.enum(MEMORY_FORMATION_MUTATION_REASONS),
    }),
]);

const PublicationIntentSchema = MemoryEntryIntentSchema.extend({
    importance: z.number().min(0).max(1),
});

const PublicationSlotSourcesSchema = z.unknown().superRefine((value, context) => {
    if (value !== null && typeof value === 'object'
        && Object.prototype.hasOwnProperty.call(value, '__proto__')) {
        context.addIssue({code: 'custom', path: ['__proto__'],
            message: 'A slot source cannot use the reserved __proto__ candidate reference.'});
    }
}).pipe(z.record(MemoryCandidateRefSchema, PublicationExpectedNodeSchema));

const MemoryFormationExecutionRequestSchema = z.strictObject({
    candidates: z.array(MemoryCandidateSchema)
        .max(MEMORY_FORMATION_MAX_CANDIDATES + 2),
    targets: z.record(MemoryCandidateRefSchema, PublicationMutationSchema),
    evidenceTargets: z.record(MemoryCandidateRefSchema, PublicationExpectedNodeSchema).optional(),
    slotSources: PublicationSlotSourcesSchema.optional(),
    invalidate: z.array(PublicationMutationSchema)
        .max(MEMORY_FORMATION_MAX_CANDIDATES),
    intent: PublicationIntentSchema,
    candidateIntents: z.record(MemoryCandidateRefSchema, MemoryEntryIntentSchema).optional(),
    invalidatedAt: z.iso.datetime({offset: true}),
    evidenceRegistry: MemoryEvidenceRegistrySchema.optional(),
});

export const MemoryFormationExecutionPlanSchema = z.strictObject({
    memoryDefinitionDigest: DigestSchema,
    operationId: DigestSchema,
    request: MemoryFormationExecutionRequestSchema,
    records: z.array(PublicationRecordSchema).max(64),
}).superRefine((value, context) => {
    const seen = new Set<string>();
    for (const [ref, target] of Object.entries(value.request.targets)) {
        const key = `${target.entity}\u0000${target.id}`;
        if (seen.has(key)) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'targets', ref],
                message: 'A formation plan may mutate each target only once.',
            });
        }
        seen.add(key);
    }
    for (const [index, target] of value.request.invalidate.entries()) {
        const key = `${target.entity}\u0000${target.id}`;
        if (seen.has(key)) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'invalidate', index],
                message: 'A formation plan may mutate each target only once.',
            });
        }
        seen.add(key);
    }
    const candidatesByRef = new Map(
        value.request.candidates.map((candidate) => [candidate.ref, candidate]),
    );
    for (const ref of Object.keys(value.request.candidateIntents ?? {})) {
        if (!candidatesByRef.has(ref)) context.addIssue({
            code: 'custom', path: ['request', 'candidateIntents', ref],
            message: 'A candidate intent requires a candidate in this publication.',
        });
    }
    const mutationRefs = new Set(Object.keys(value.request.targets));
    const evidenceRefs = new Set(Object.keys(value.request.evidenceTargets ?? {}));
    for (const [ref, target] of Object.entries(value.request.evidenceTargets ?? {})) {
        const key = `${target.entity}\u0000${target.id}`;
        if (seen.has(key)) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'evidenceTargets', ref],
                message: 'A formation plan may mutate each target only once, including evidence-only targeting.',
            });
        }
        seen.add(key);
        const candidate = candidatesByRef.get(ref);
        if (candidate?.entity !== target.entity) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'evidenceTargets', ref],
                message: 'An evidence-only target must match one candidate of the same entity.',
            });
        }
        if (
            candidate !== undefined
            && (candidate.evidenceRefs?.length ?? 0) === 0
            && (candidate.externalEvidence?.length ?? 0) === 0
        ) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'evidenceTargets', ref],
                message: 'An evidence-only target requires evidence.',
            });
        }
        if (mutationRefs.has(ref)) {
            context.addIssue({
                code: 'custom',
                path: ['request', 'evidenceTargets', ref],
                message: 'A candidate cannot mutate and attach evidence only.',
            });
        }
    }
    for (const [ref, source] of Object.entries(value.request.slotSources ?? {})) {
        const candidate = candidatesByRef.get(ref);
        const hasTarget = mutationRefs.has(ref) || evidenceRefs.has(ref);
        const sourceIsMutated = seen.has(`${source.entity}\u0000${source.id}`);
        if (candidate?.entity !== source.entity || candidate.attribute === undefined
            || candidate.subject === undefined || candidate.scalar?.operation === 'increment'
            || hasTarget || sourceIsMutated) {
            context.addIssue({code: 'custom', path: ['request', 'slotSources', ref],
                message: 'A slot source requires an additive non-increment claim of the same entity and a source not mutated by this publication.'});
        }
    }
});

export type MemoryFormationExecutionPlan = z.infer<
    typeof MemoryFormationExecutionPlanSchema
>;

export const MemoryFormationPublicationPlanSchema = z.strictObject({
    version: z.literal(2),
    extracted: MemoryCandidateBatchEnvelopeSchema,
    decisions: MemoryFormationDecisionBatchSchema,
    candidateCount: z.number().int().min(0).max(MEMORY_FORMATION_MAX_CANDIDATES),
    droppedCandidateCount: z.number().int().min(0),
    execution: MemoryFormationExecutionPlanSchema,
}).superRefine((value, context) => {
    if (value.candidateCount === value.extracted.candidates.length) return;
    context.addIssue({
        code: 'custom',
        path: ['candidateCount'],
        message: 'candidateCount must equal the staged extracted candidate count.',
    });
});

export type MemoryFormationPublicationPlan = z.infer<
    typeof MemoryFormationPublicationPlanSchema
>;

export const MemoryFormationPublicationReceiptSchema = z.strictObject({
    version: z.union([z.literal(1), z.literal(2)]),
    entryCount: z.number().int().min(0),
    invalidatedCount: z.number().int().min(0),
    blockedCount: z.number().int().min(0),
    changes: z.array(MemoryNodeRefSchema.extend({
        action: z.enum(['created', 'changed', 'invalidated']), snapshotId: z.string().nullable(),
    })).max(128).optional(),
    attributions: z.array(MemoryHistoryAttributionSchema).max(64).optional(),
    historyStatus: z.enum(['available', 'partial', 'unavailable']).optional(),
});

export type MemoryFormationPublicationReceipt = z.infer<
    typeof MemoryFormationPublicationReceiptSchema
>;

export function memoryFormationEntryStateDigest(entry: MemoryNode): string {
    return stableSha256({
        entity: entry.entity,
        id: entry.id,
        system: {
            sourceKind: entry.system.sourceKind,
            trustTier: entry.system.trustTier,
            confidence: entry.system.confidence,
            importance: entry.system.importance,
            observedAt: entry.system.observedAt,
            contentUpdatedAt: entry.system.contentUpdatedAt,
            volatility: entry.system.volatility,
            claimTitle: entry.system.claimTitle,
            claimAttribute: entry.system.claimAttribute,
            normalizedScalar: entry.system.normalizedScalar,
            lifecycleState: entry.system.lifecycleState,
            reviewState: entry.system.reviewState,
            retractionReason: entry.system.retractionReason,
            supersededBy: entry.system.supersededBy,
            validFrom: entry.system.validFrom,
            validTo: entry.system.validTo,
        },
        data: entry.data,
        createdAt: entry.createdAt,
    });
}

export function memoryFormationOperationId(
    jobId: string,
    memoryDefinitionDigest: string,
    request: unknown,
): string {
    return stableSha256({
        kind: 'memory_formation_publication_v1',
        jobId,
        memoryDefinitionDigest,
        request,
    });
}

export function serializeMemoryFormationPublicationPlan(
    input: MemoryFormationPublicationPlan,
): string {
    const parsed = MemoryFormationPublicationPlanSchema.parse(input);
    assertPublicationAuditBounds(parsed);
    return serializeBounded(
        parsed,
        MEMORY_FORMATION_MAX_PUBLICATION_PLAN_BYTES,
        'Memory formation publication plan',
    );
}

export function parseMemoryFormationPublicationPlan(
    value: string,
): MemoryFormationPublicationPlan {
    const parsed = parseBounded(
        value,
        MemoryFormationPublicationPlanSchema,
        MEMORY_FORMATION_MAX_PUBLICATION_PLAN_BYTES,
        'Memory formation publication plan',
    );
    assertPublicationAuditBounds(parsed);
    return parsed;
}

export function serializeMemoryFormationPublicationReceipt(
    input: MemoryFormationPublicationReceipt,
): string {
    return serializeBounded(
        MemoryFormationPublicationReceiptSchema.parse(input),
        MEMORY_FORMATION_MAX_PUBLICATION_RECEIPT_BYTES,
        'Memory formation publication receipt',
    );
}

export function parseMemoryFormationPublicationReceipt(
    value: string,
): MemoryFormationPublicationReceipt {
    return parseBounded(
        value,
        MemoryFormationPublicationReceiptSchema,
        MEMORY_FORMATION_MAX_PUBLICATION_RECEIPT_BYTES,
        'Memory formation publication receipt',
    );
}

function serializeBounded(value: unknown, maxBytes: number, label: string): string {
    const serialized = JSON.stringify(value);
    assertByteLength(serialized, maxBytes, label);
    return serialized;
}

function parseBounded<T>(
    value: string,
    schema: z.ZodType<T>,
    maxBytes: number,
    label: string,
): T {
    try {
        assertByteLength(value, maxBytes, label);
        return schema.parse(JSON.parse(value) as unknown);
    } catch {
        throw new Error(`${label} is invalid.`);
    }
}

function assertByteLength(value: string, maxBytes: number, label: string): void {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return;
    throw new Error(`${label} exceeds ${maxBytes} bytes.`);
}

function assertPublicationAuditBounds(plan: MemoryFormationPublicationPlan): void {
    assertByteLength(
        JSON.stringify(plan.extracted),
        MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
        'Memory formation staged candidates',
    );
    assertByteLength(
        JSON.stringify(plan.decisions),
        MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
        'Memory formation staged decisions',
    );
}
