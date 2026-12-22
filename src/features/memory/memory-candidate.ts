import {z} from 'zod';
import {
    MemoryEvidenceRefSchema,
    MemoryExternalEvidenceSchema,
    MemorySubjectRefSchema,
    type MemoryExternalEvidence,
    type MemorySubjectRef,
} from '../../shared/contracts/memory-evidence';
import {
    MemoryClaimScalarSchema,
    type MemoryClaimScalar,
} from './memory-scalar';

export const MEMORY_CANDIDATE_CONTRACT_VERSION = 9;
export const MemoryCandidateObservationSchema = z.enum(['current', 'historical', 'recalled']);
export const MEMORY_CANDIDATE_DIRECTIONS = ['out', 'in'] as const;

export type MemoryCandidateTarget =
    | Readonly<{candidateRef: string}>
    | Readonly<{entity: string; id: string}>;

export type MemoryCandidateRelation = Readonly<{
    relation: string;
    direction: typeof MEMORY_CANDIDATE_DIRECTIONS[number];
    target: MemoryCandidateTarget;
    data?: Readonly<Record<string, unknown>>;
}>;

export const MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS = ['current_user'] as const;

export type MemoryClaimSubjectReference =
    | MemoryCandidateTarget
    | MemorySubjectRef;

export type MemoryClaimSubject =
    | Readonly<{kind: 'team'}>
    | Readonly<{kind: 'refs'; refs: readonly MemoryClaimSubjectReference[]}>;

export const MEMORY_PERSON_LINK_BASES = [
    'exact_identifier',
    'explicit_confirmation',
] as const;

export type MemoryPersonLink = Readonly<{
    subjectRef: MemorySubjectRef;
    basis: typeof MEMORY_PERSON_LINK_BASES[number];
    identifier?: string;
}>;

export type MemoryCandidate = Readonly<{
    ref: string;
    entity: string;
    data: Readonly<Record<string, unknown>>;
    relations: readonly MemoryCandidateRelation[];
    attribute?: string;
    subject?: MemoryClaimSubject;
    evidenceRefs?: readonly string[];
    externalEvidence?: readonly MemoryExternalEvidence[];
    personLink?: MemoryPersonLink;
    scalar?: MemoryClaimScalar;
    observation?: z.infer<typeof MemoryCandidateObservationSchema>;
}>;

export type MemoryCandidateBatch = Readonly<{
    candidates: readonly MemoryCandidate[];
}>;

export const MemoryCandidateRefSchema = z.string()
    .min(1)
    .max(128)
    .refine((value) => !/^(?:source:|subject:|system-)/u.test(value),
        'Candidate refs cannot use reserved memory source namespaces.')
    .refine(
        (value) => value === value.trim(),
        'Candidate refs cannot contain surrounding whitespace.',
    );

export const MemoryCandidateExistingTargetSchema = z.object({
    entity: z.string().min(1).max(64),
    id: z.string().min(1).max(256),
}).strict();

export const MemoryCandidateTargetSchema: z.ZodType<MemoryCandidateTarget> = z.union([
    z.object({candidateRef: MemoryCandidateRefSchema}).strict(),
    MemoryCandidateExistingTargetSchema,
]);

export const MemoryCandidateRelationSchema: z.ZodType<MemoryCandidateRelation> = z.object({
    relation: z.string().min(1).max(64),
    direction: z.enum(MEMORY_CANDIDATE_DIRECTIONS),
    target: MemoryCandidateTargetSchema,
    data: z.record(z.string(), z.json()).optional(),
}).strict();

export const MemoryClaimSubjectReferenceSchema: z.ZodType<MemoryClaimSubjectReference> = z.union([
    MemoryCandidateTargetSchema,
    z.enum(MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS),
    MemorySubjectRefSchema,
]);

export const MemoryClaimSubjectSchema: z.ZodType<MemoryClaimSubject> = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('team')}).strict(),
    z.object({
        kind: z.literal('refs'),
        refs: z.array(MemoryClaimSubjectReferenceSchema).min(1).max(16),
    }).strict(),
]);

export const MemoryPersonLinkSchema: z.ZodType<MemoryPersonLink> = z.object({
    subjectRef: MemorySubjectRefSchema,
    basis: z.enum(MEMORY_PERSON_LINK_BASES),
    identifier: z.string().trim().min(1).max(320).optional(),
}).strict().superRefine((link, context) => {
    if (link.identifier !== undefined) return;
    context.addIssue({
        code: 'custom',
        path: ['identifier'],
        message: 'A person link requires the exact identifier that matched or was confirmed.',
    });
});

export const MemoryCandidateSchema: z.ZodType<MemoryCandidate> = z.object({
    ref: MemoryCandidateRefSchema,
    entity: z.string().min(1).max(64),
    data: z.record(z.string(), z.json()),
    relations: z.array(MemoryCandidateRelationSchema),
    attribute: z.string().trim().min(1).max(128).optional(),
    subject: MemoryClaimSubjectSchema.optional(),
    evidenceRefs: z.array(MemoryEvidenceRefSchema).max(32).optional(),
    externalEvidence: z.array(MemoryExternalEvidenceSchema).max(16).optional(),
    personLink: MemoryPersonLinkSchema.optional(),
    scalar: MemoryClaimScalarSchema.optional(),
    observation: MemoryCandidateObservationSchema.optional(),
}).strict();

export const MemoryCandidateBatchEnvelopeSchema: z.ZodType<MemoryCandidateBatch> = z.object({
    candidates: z.array(MemoryCandidateSchema),
}).strict();
