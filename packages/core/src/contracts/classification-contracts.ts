import {defineContract, z} from '@sprout/sdk/package';
import {
    ConfidenceLevelSchema,
    PreparedTaskContextSchema,
    TaskCriticalitySchema,
    TaskKindSchema,
    TaskProfileSchema,
    TaskSchema,
    TaskScopeSchema,
} from './task-contracts';
import {
    ClassificationEvidenceSchema,
} from './core-contracts';

export const ClassificationPrepareInputSchema = z.object({
    task: TaskSchema,
    context: PreparedTaskContextSchema,
}).strict();

const ClassificationEvidenceIndexSchema = z.number().int().min(0).max(127);

const TaskClassificationFactSchema = z.object({
    statement: z.string().trim().min(1).max(4_000)
        .describe('One claim about the task, paraphrased from the evidence behind it.'),
    evidenceIndices: z.array(ClassificationEvidenceIndexSchema)
        .min(1)
        .max(128)
        .describe('Catalog indices this claim rests on. At least one, each appearing once.'),
}).strict().superRefine(assertUniqueEvidenceIndices);

const TaskClassificationContradictionSchema = z.object({
    summary: z.string().trim().min(1).max(4_000)
        .describe('What the evidence items disagree about, paraphrased.'),
    evidenceIndices: z.array(ClassificationEvidenceIndexSchema)
        .min(2)
        .max(128)
        .describe('Catalog indices that disagree. At least two, each appearing once.'),
    blocking: z.boolean()
        .describe('True when the disagreement could change the classification itself.'),
}).strict().superRefine(assertUniqueEvidenceIndices);

/**
 * The bounded, model-safe part of a prepared task context: what is known, what
 * disagrees, and how much of the required context was actually collected. It is
 * a separate contract because it is the only half of classification input that
 * a context-preparation flow has to project — the task itself travels whole.
 */
export const TaskClassificationContextSchema = defineContract(
    'sprout://contracts/task-classification-context',
    z.object({
        coverage: z.object({
            complete: z.boolean()
                .describe('False when a required context source or resolver was missing.'),
            missingRequiredSourceCount: z.number().int().nonnegative().max(128)
                .describe('How many required context sources could not be read.'),
            optionalOmittedSourceCount: z.number().int().nonnegative().max(128)
                .describe('How many optional context sources were deliberately skipped.'),
            missingRequiredResolverCount: z.number().int().nonnegative().max(128)
                .describe('How many required resolvers were unavailable.'),
        }).strict()
            .describe('How complete the collected context is.'),
        facts: z.array(TaskClassificationFactSchema).max(128)
            .describe('Claims about the task, each backed by evidence catalog indices.'),
        contradictions: z.array(TaskClassificationContradictionSchema).max(128)
            .describe('Disagreements between evidence items. A blocking one caps confidence at low.'),
        evidenceCatalog: z.array(z.object({
            evidenceIndex: ClassificationEvidenceIndexSchema
                .describe('Zero-based position of this entry, and the index facts refer to.'),
            sourceKind: z.string().trim().min(1).max(256)
                .describe('What kind of source this evidence came from.'),
            summary: z.string().trim().min(1).max(2_000)
                .describe('What the evidence says, paraphrased.'),
        }).strict()).max(128)
            .describe('Bounded index of the evidence facts and contradictions may cite.'),
    }).strict(),
);

/**
 * Exactly what the classifier agent is shown: the task record itself and the
 * bounded context around it, or `null` when the caller prepared none.
 */
export const TaskClassificationModelInputSchema = defineContract(
    'sprout://contracts/task-classification-model-input',
    z.object({
        task: TaskSchema
            .describe('The task to classify, exactly as its source states it.'),
        context: TaskClassificationContextSchema.nullable()
            .describe('Bounded prepared context, or null when the caller prepared none.'),
    }).strict(),
);

/**
 * Classification input. The task travels as the exact `Task` snapshot rather
 * than a flattened copy, so a caller that already holds one passes it straight
 * through; `context` is null for the callers that prepare none, and then there
 * is no evidence to carry either.
 */
export const ClassifyTaskInputSchema = defineContract(
    'sprout://contracts/classify-task-input',
    z.object({
        task: TaskSchema
            .describe('The task to classify, exactly as its source states it.'),
        context: TaskClassificationContextSchema.nullable()
            .describe('Bounded prepared context, or null when the caller prepared none.'),
        evidences: z.array(ClassificationEvidenceSchema).max(128)
            .describe('The full evidence records the catalog indexes, in catalog order.'),
    }).strict().superRefine((input, context) => {
        if (input.context === null) {
            if (input.evidences.length > 0) {
                context.addIssue({
                    code: 'custom',
                    path: ['evidences'],
                    message: 'evidences require a prepared context that catalogs them',
                });
            }
            return;
        }
        const catalog = input.context.evidenceCatalog;
        if (catalog.length !== input.evidences.length) {
            context.addIssue({code: 'custom', path: ['evidences'], message: 'evidences must match evidenceCatalog length'});
            return;
        }
        for (const [index, evidence] of input.evidences.entries()) {
            const entry = catalog[index];
            if (entry === undefined || entry.evidenceIndex !== index
                || entry.summary !== evidence.summary || entry.sourceKind !== evidence.source.kind) {
                context.addIssue({code: 'custom', path: ['evidences', index], message: 'evidence must exactly match its catalog entry'});
            }
        }
    }),
);

export const TaskClassificationDraftSchema = defineContract(
    'sprout://contracts/task-classification-draft',
    z.object({
        kind: TaskKindSchema,
        scope: TaskScopeSchema,
        criticality: TaskCriticalitySchema,
        confidence: ConfidenceLevelSchema,
        evidenceIndices: z.array(ClassificationEvidenceIndexSchema).max(128),
        rationale: z.string().trim().min(1).max(4_000),
    }).strict().superRefine((draft, context) => {
        assertUniqueEvidenceIndices(draft, context);
        assertConfidenceEvidenceIndices(draft, context);
    }),
);

export const ClassifyTaskOutputSchema = defineContract(
    'sprout://contracts/classify-task-output',
    z.object({
        profile: TaskProfileSchema,
    }).strict(),
);

export type ClassificationPrepareInput = z.infer<typeof ClassificationPrepareInputSchema>;
export type ClassifyTaskInput = z.infer<typeof ClassifyTaskInputSchema>;
export type TaskClassificationContext = z.infer<typeof TaskClassificationContextSchema>;
export type TaskClassificationModelInput =
    z.infer<typeof TaskClassificationModelInputSchema>;
export type TaskClassificationDraft = z.infer<typeof TaskClassificationDraftSchema>;
export type ClassifyTaskOutput = z.infer<typeof ClassifyTaskOutputSchema>;

function assertUniqueEvidenceIndices(
    value: {readonly evidenceIndices: readonly number[]},
    context: z.RefinementCtx,
): void {
    if (new Set(value.evidenceIndices).size === value.evidenceIndices.length) return;
    context.addIssue({
        code: 'custom',
        message: 'evidenceIndices must contain unique values',
        path: ['evidenceIndices'],
    });
}

function assertConfidenceEvidenceIndices(
    value: {
        readonly confidence: z.infer<typeof ConfidenceLevelSchema>;
        readonly evidenceIndices: readonly number[];
    },
    context: z.RefinementCtx,
): void {
    if (
        (value.confidence === 'high' || value.confidence === 'very_high')
        && value.evidenceIndices.length === 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'high and very_high confidence require classification evidence',
            path: ['evidenceIndices'],
        });
    }
}
