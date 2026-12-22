import {defineContract, z} from '@sprout/sdk/package';
import {
    ArtifactSchema,
    DecisionEvidenceSchema,
    QuestionSchema,
    TaskKeySchema,
    TaskReferenceSchema,
    TargetSchema,
    UuidSchema,
} from './core-contracts';
import {assertUnique} from './schema-refinements';
import {
    MAX_TASK_COLLECTION_ITEMS,
} from './schema-constraints';

const AcceptanceCriterionSchema = z.object({
    id: UuidSchema,
    description: z.string().trim().min(1).max(4_000),
    verification: z.string().trim().min(1).max(4_000).optional(),
}).strict();

const TaskStatementSchema = z.object({
    id: UuidSchema,
    text: z.string().trim().min(1).max(4_000),
}).strict();

const TaskDecisionSchema = z.object({
    id: UuidSchema,
    decision: z.string().trim().min(1).max(4_000),
    rationale: z.string().trim().min(1).max(4_000),
    evidences: z.array(DecisionEvidenceSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((decision, context) => {
    assertUnique(decision.evidences.map(({id}) => id), context, ['evidences']);
});

const TaskDependencySchema = z.object({
    taskKey: TaskKeySchema,
    relation: z.enum(['blocks', 'blocked_by', 'relates_to']),
}).strict();

export const TaskSchema = defineContract('sprout://contracts/task', z.object({
    key: TaskKeySchema,
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(32_768),
    target: TargetSchema.nullable(),
    acceptanceCriteria: z.array(AcceptanceCriterionSchema).max(MAX_TASK_COLLECTION_ITEMS),
    requirements: z.array(TaskStatementSchema).max(MAX_TASK_COLLECTION_ITEMS),
    constraints: z.array(TaskStatementSchema).max(MAX_TASK_COLLECTION_ITEMS),
    decisions: z.array(TaskDecisionSchema).max(MAX_TASK_COLLECTION_ITEMS),
    dependencies: z.array(TaskDependencySchema).max(MAX_TASK_COLLECTION_ITEMS),
    references: z.array(TaskReferenceSchema).max(MAX_TASK_COLLECTION_ITEMS),
    artifacts: z.array(ArtifactSchema).max(MAX_TASK_COLLECTION_ITEMS),
    openQuestions: z.array(QuestionSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((task, context) => {
    assertUnique(task.acceptanceCriteria.map(({id}) => id), context, ['acceptanceCriteria']);
    assertUnique(task.requirements.map(({id}) => id), context, ['requirements']);
    assertUnique(task.constraints.map(({id}) => id), context, ['constraints']);
    assertUnique(task.decisions.map(({id}) => id), context, ['decisions']);
    assertUnique(task.references.map(({id}) => id), context, ['references']);
    assertUnique(task.artifacts.map(({id}) => id), context, ['artifacts']);
    assertUnique(task.openQuestions.map(({id}) => id), context, ['openQuestions']);
    assertUnique(
        task.dependencies.map(({taskKey, relation}) => `${taskKey}\u0000${relation}`),
        context,
        ['dependencies'],
    );
    for (let index = 0; index < task.dependencies.length; index += 1) {
        if (task.dependencies[index].taskKey === task.key) {
            context.addIssue({
                code: 'custom',
                message: 'a task cannot depend on itself',
                path: ['dependencies', index, 'taskKey'],
            });
        }
    }
}));

export type Task = z.infer<typeof TaskSchema>;
