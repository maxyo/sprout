import {defineContract, z} from '@sprout/sdk/package';
import {RepositorySchema, ScmWorkspacePlanSchema} from './schema-primitives';
import {DevelopmentObservationSchema} from './schema-develop';
import {ResearchAliasSchema, RepositoryOrientationSchema} from './schema-orientation';
export {ResearchAliasSchema} from './schema-orientation';

export const RESEARCH_WORKSPACE_NAME = 'scm-research-workspace';

export const ResearchWorkspacePlanSchema = ScmWorkspacePlanSchema.safeExtend({
    name: z.literal(RESEARCH_WORKSPACE_NAME),
    description: z.literal('Read-only SCM research checkout.'),
}).strict();

export const ResearchQuestionSchema = z.object({
    id: z.string().trim().min(1).max(128),
    question: z.string().trim().min(1).max(2_000),
    context: z.string().max(8_000),
}).strict();

export const ResearchAnswerStatusSchema = z.enum([
    'answered',
    'partially_answered',
    'not_determinable',
]);

/**
 * One answer about one repository. `not_determinable` is a first-class outcome:
 * a planner can work around a stated gap but not around a confident invention,
 * so an unanswerable question must come back unanswered.
 */
export const ResearchAnswerSchema = z.object({
    questionId: z.string().trim().min(1).max(128)
        .describe('The exact id of the question you are answering. Answer every question you were given, once.'),
    status: ResearchAnswerStatusSchema
        .describe('"answered" only when the repository shows you the answer. Use "not_determinable" rather than inferring one.'),
    answer: z.string().trim().min(1).max(16_000)
        .describe('What the repository shows. For "not_determinable", say what you looked for and why it was not there.'),
    evidence: z.array(z.object({
        path: z.string().trim().min(1).max(1_024)
            .describe('Repository-relative path you read.'),
        why: z.string().trim().min(1).max(2_000)
            .describe('What this file establishes for the answer.'),
    }).strict()).max(40)
        .describe('The files your answer rests on. Use [] only for "not_determinable".'),
    caveats: z.array(z.string().trim().min(1).max(2_000)).max(20)
        .describe('What narrows or dates the answer: a stale-looking path, a config-dependent branch, a version you could not confirm. Use [] when none.'),
}).strict().superRefine((answer, context) => {
    if (answer.status !== 'not_determinable' && answer.evidence.length === 0) {
        context.addIssue({
            code: 'custom',
            message: 'answered and partially answered research requires repository evidence',
            path: ['evidence'],
        });
    }
});

export const ResearchRepositoryInputSchema = defineContract(
    'sprout://contracts/scm-research-repository-input',
    z.object({
        alias: ResearchAliasSchema,
        repository: RepositorySchema,
        baseRef: z.string().trim().min(1).max(512).nullable(),
        purpose: z.string().max(4_000),
        questions: z.array(ResearchQuestionSchema).min(1).max(64),
    }).strict().superRefine((request, context) => {
        assertUniqueQuestionIds(request.questions, context);
    }),
);

export const ResearchRepositoryOutputSchema = defineContract(
    'sprout://contracts/scm-research-repository-output',
    z.object({
        alias: ResearchAliasSchema,
        repository: RepositorySchema,
        answers: z.array(ResearchAnswerSchema).max(64),
        observation: DevelopmentObservationSchema.optional()
            .describe('Exact repository revision inspected; absent only in retained legacy results.'),
        orientation: RepositoryOrientationSchema.optional()
            .describe('Scout findings including unresolved questions from the inspected checkout.'),
    }).strict().superRefine((result, context) => {
        const seen = new Set<string>();
        for (const [index, answer] of result.answers.entries()) {
            if (seen.has(answer.questionId)) {
                context.addIssue({
                    code: 'custom',
                    message: `duplicate answer for question id "${answer.questionId}"`,
                    path: ['answers', index, 'questionId'],
                });
            }
            seen.add(answer.questionId);
        }
    }),
);

function assertUniqueQuestionIds(
    questions: readonly {id: string}[],
    context: z.RefinementCtx,
): void {
    const seen = new Set<string>();
    for (const [index, question] of questions.entries()) {
        if (seen.has(question.id)) {
            context.addIssue({
                code: 'custom',
                message: `duplicate research question id "${question.id}"`,
                path: ['questions', index, 'id'],
            });
        }
        seen.add(question.id);
    }
}
