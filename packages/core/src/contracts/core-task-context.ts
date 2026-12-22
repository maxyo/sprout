import {defineContract, z} from '@sprout/sdk/package';
import {
    ArtifactKindSchema,
    HashValueSchema,
    PrincipalRefSchema,
    TaskKeySchema,
    UuidSchema,
} from './core-values';
import {
    RepositoryRefSchema,
    RevisionRefSchema,
    RevisionSelectorSchema,
    type RepositoryRef,
} from './core-revisions';
import {
    assertUnique,
    normalizedText,
    sameJson,
    stableIdentity,
} from './schema-refinements';
import {
    RESTRICTED_JSON_POINTER_PATTERN,
} from './schema-constraints';

const RepositoryTaskReferenceSchema = z.object({
    id: UuidSchema,
    kind: z.literal('repository'),
    repository: RepositoryRefSchema,
    revision: RevisionRefSchema.optional(),
}).strict().superRefine((reference, context) => {
    if (reference.revision && !sameJson(reference.repository, reference.revision.repository)) {
        context.addIssue({
            code: 'custom',
            message: 'revision repository must match the reference repository',
            path: ['revision', 'repository'],
        });
    }
});

const TaskTaskReferenceSchema = z.object({
    id: UuidSchema,
    kind: z.literal('task'),
    taskKey: TaskKeySchema,
}).strict();

const WorkflowRunTaskReferenceSchema = z.object({
    id: UuidSchema,
    kind: z.literal('workflow_run'),
    runId: UuidSchema,
    resultPath: z.string()
        .max(1_024)
        .regex(RESTRICTED_JSON_POINTER_PATTERN)
        .optional(),
}).strict();

const UrlTaskReferenceSchema = z.object({
    id: UuidSchema,
    kind: z.literal('url'),
    url: z.url().max(2_048).superRefine((value, context) => {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:') {
            context.addIssue({code: 'custom', message: 'URL must use HTTPS'});
        }
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            context.addIssue({code: 'custom', message: 'URL must not contain credentials'});
        }
    }),
}).strict();

export const TaskReferenceSchema = defineContract(
    'sprout://contracts/task-reference',
    z.discriminatedUnion('kind', [
        RepositoryTaskReferenceSchema,
        TaskTaskReferenceSchema,
        WorkflowRunTaskReferenceSchema,
        UrlTaskReferenceSchema,
    ]),
);

export const QuestionChoiceSchema = z.object({
    id: UuidSchema,
    label: z.string().trim().min(1).max(200),
    recommended: z.boolean().default(false),
}).strict();

export const QuestionSchema = defineContract('sprout://contracts/question', z.object({
    id: UuidSchema,
    text: z.string().trim().min(1).max(2_000),
    context: z.string().trim().min(1).max(8_000),
    blocking: z.boolean(),
    choices: z.array(QuestionChoiceSchema).max(20).default([]),
    selectionMode: z.enum(['free_text', 'single_choice', 'multiple_choice']),
    minSelections: z.number().int().nonnegative().nullable(),
    maxSelections: z.number().int().nonnegative().nullable(),
    requestedRole: z.enum([
        'developer',
        'qa',
        'manager',
        'analyst',
        'product_owner',
        'architect',
        'devops',
        'security',
    ]).optional(),
    targetPrincipals: z.array(PrincipalRefSchema).max(128).default([]),
    source: z.enum(['discovery', 'planning', 'review', 'development', 'other']),
    provenanceEvidenceIds: z.array(UuidSchema).min(1).max(128),
}).strict().superRefine((question, context) => {
    if (question.choices.length === 1) {
        context.addIssue({
            code: 'custom',
            message: 'choices must be empty or contain between 2 and 20 items',
            path: ['choices'],
        });
    }
    assertUnique(question.choices.map(({id}) => id), context, ['choices']);
    assertUnique(question.choices.map(({label}) => normalizedText(label)), context, ['choices']);
    assertUnique(question.targetPrincipals.map(stableIdentity), context, ['targetPrincipals']);
    assertUnique(question.provenanceEvidenceIds, context, ['provenanceEvidenceIds']);
    if (question.choices.filter(({recommended}) => recommended).length > 1) {
        context.addIssue({
            code: 'custom',
            message: 'at most one choice may be recommended',
            path: ['choices'],
        });
    }
    if (question.selectionMode === 'free_text') {
        if (
            question.choices.length !== 0
            || question.minSelections !== null
            || question.maxSelections !== null
        ) {
            context.addIssue({
                code: 'custom',
                message: 'free_text requires no choices and null selection bounds',
                path: ['selectionMode'],
            });
        }
        return;
    }
    if (question.choices.length < 2) {
        context.addIssue({
            code: 'custom',
            message: 'choice selection modes require at least two choices',
            path: ['choices'],
        });
    }
    if (question.selectionMode === 'single_choice') {
        if (question.minSelections !== 1 || question.maxSelections !== 1) {
            context.addIssue({
                code: 'custom',
                message: 'single_choice requires minSelections=1 and maxSelections=1',
                path: ['minSelections'],
            });
        }
        return;
    }
    if (
        question.minSelections === null
        || question.maxSelections === null
        || question.minSelections < 1
        || question.minSelections > question.maxSelections
        || question.maxSelections > question.choices.length
    ) {
        context.addIssue({
            code: 'custom',
            message: 'multiple_choice bounds must satisfy 1 <= min <= max <= choices.length',
            path: ['minSelections'],
        });
    }
}));

export const RepositoryTargetSchema = defineContract(
    'sprout://contracts/repository-target',
    z.object({
        type: z.literal('repository'),
        repository: RepositoryRefSchema,
        targetRevision: RevisionSelectorSchema,
        baseRevision: RevisionSelectorSchema.nullable(),
        resolvedTargetRevision: RevisionRefSchema.nullable(),
        resolvedBaseRevision: RevisionRefSchema.nullable(),
        resolutionSnapshotHash: HashValueSchema.nullable(),
        resolutionEvidenceIds: z.array(UuidSchema).max(128),
        workingBranch: z.string().trim().min(1).max(255).optional(),
    }).strict().superRefine((target, context) => {
        assertRepositoryBinding(target.repository, target.targetRevision, context, ['targetRevision']);
        if (target.baseRevision !== null) {
            assertRepositoryBinding(target.repository, target.baseRevision, context, ['baseRevision']);
        }
        if (
            target.resolvedTargetRevision !== null
            && !sameJson(target.repository, target.resolvedTargetRevision.repository)
        ) {
            context.addIssue({
                code: 'custom',
                message: 'resolvedTargetRevision repository must match target repository',
                path: ['resolvedTargetRevision', 'repository'],
            });
        }
        if (
            target.resolvedBaseRevision !== null
            && !sameJson(target.repository, target.resolvedBaseRevision.repository)
        ) {
            context.addIssue({
                code: 'custom',
                message: 'resolvedBaseRevision repository must match target repository',
                path: ['resolvedBaseRevision', 'repository'],
            });
        }
        if ((target.resolvedTargetRevision === null) !== (target.resolutionSnapshotHash === null)) {
            context.addIssue({
                code: 'custom',
                message: 'resolvedTargetRevision and resolutionSnapshotHash must both be null or non-null',
                path: ['resolvedTargetRevision'],
            });
        }
        if (target.baseRevision === null && target.resolvedBaseRevision !== null) {
            context.addIssue({
                code: 'custom',
                message: 'resolvedBaseRevision must be null when baseRevision is null',
                path: ['resolvedBaseRevision'],
            });
        }
        if (
            target.baseRevision !== null
            && target.resolvedTargetRevision !== null
            && target.resolvedBaseRevision === null
        ) {
            context.addIssue({
                code: 'custom',
                message: 'resolvedBaseRevision is required after resolving a non-null baseRevision',
                path: ['resolvedBaseRevision'],
            });
        }
        if (target.resolutionSnapshotHash !== null && target.resolutionEvidenceIds.length === 0) {
            context.addIssue({
                code: 'custom',
                message: 'a resolved target requires resolution evidence',
                path: ['resolutionEvidenceIds'],
            });
        }
        if (target.resolutionSnapshotHash === null && target.resolutionEvidenceIds.length > 0) {
            context.addIssue({
                code: 'custom',
                message: 'unresolved targets must not contain resolution evidence',
                path: ['resolutionEvidenceIds'],
            });
        }
        assertUnique(target.resolutionEvidenceIds, context, ['resolutionEvidenceIds']);
    }),
);

export const TargetSchema = defineContract(
    'sprout://contracts/target',
    z.discriminatedUnion('type', [
        RepositoryTargetSchema,
        z.object({
            type: z.literal('artifact'),
            artifactKind: ArtifactKindSchema,
            existingArtifactId: UuidSchema.nullable(),
        }).strict(),
        z.object({
            type: z.literal('service'),
            serviceKey: z.string().trim().min(3).max(256).regex(/^[a-z][a-z0-9._-]*:[^\s]+$/),
            environment: z.string().trim().min(1).max(256).nullable(),
        }).strict(),
    ]),
);

export type TaskReference = z.infer<typeof TaskReferenceSchema>;

function assertRepositoryBinding(
    repository: RepositoryRef,
    selector: z.infer<typeof RevisionSelectorSchema>,
    context: z.RefinementCtx,
    path: Array<string | number>,
): void {
    const selectorRepository = selector.kind === 'exact'
        ? selector.revision.repository
        : selector.repository;
    if (!sameJson(repository, selectorRepository)) {
        context.addIssue({
            code: 'custom',
            message: 'revision selector repository must match target repository',
            path,
        });
    }
}
