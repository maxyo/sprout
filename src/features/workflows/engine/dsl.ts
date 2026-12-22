import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {IntegrationProviderIdSchema} from '@sprout/sdk';
import {AgentToolModeSchema} from '../../mcp/tools/tool-mode';
import {AgentNameSchema} from '../../agent-configs/schemas/agent-config.schema';
import {
    ContractIdSchema,
    isRecord,
    stableJson,
    stableSha256,
    WorkflowExpressionSchema,
    WorkflowLiteralNameSchema,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
    WorkflowToolIdSchema,
    WorkflowValueSchema,
} from './common';
import {WorkflowLlmSelectionSchema} from './llm-selection';
import {WorkflowPartialOutcomeJsonPathSchema} from './partial-outcome-path';
import {WorkflowRuntimePolicyReductionSchema} from './runtime-policy';
import {collectWorkflowExpressionPathRoots} from './expression';
import {
    WorkflowLocalAgentDefinitionSchema,
    WorkflowLocalAgentPathSchema,
} from './agent-llm-resolution';
import {
    DynamicWorkflowActionApprovalModeSchema,
    WorkflowActionApprovalLevelSchema,
    type DynamicWorkflowActionApprovalMode,
} from './action-admission';
import {
    applyWorkflowLocalAgentDefaults,
    expandWorkflowSessionForks,
    WORKFLOW_INLINE_CONTRACT_ID_PREFIX,
    WorkflowInlineJsonSchemaSchema,
    WorkflowSchemaReferenceSchema,
    WorkflowSessionSchema,
    WorkflowSourceSessionSchema,
    type WorkflowLocalAgentDefaultsBinding,
    type WorkflowSession,
} from './workflow-agent-step-config';
import {expandWorkflowLocals, WorkflowLocalsSchema} from './workflow-locals';
import {
    applyWorkflowStepDefaults,
    WorkflowStepDefaultsSchema,
} from './workflow-step-defaults';

export {
    WORKFLOW_INLINE_CONTRACT_ID_PREFIX,
    WORKFLOW_JSON_SCHEMA_DRAFT,
    WorkflowInlineJsonSchemaSchema,
    WorkflowSchemaReferenceSchema,
    WorkflowSessionForkError,
    WorkflowSessionPolicySchema,
    WorkflowSessionSchema,
} from './workflow-agent-step-config';

export {WorkflowToolIdSchema};

/** A workflow-local name for one required integration connection. */
export const WorkflowIntegrationAliasSchema = WorkflowLiteralNameSchema;

function canonicalIntegrationMap<T extends Record<string, string>>(value: T): T {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) =>
        left.localeCompare(right)
    )) as T;
}

export const WorkflowIntegrationAliasMapSchema = z.record(
    WorkflowIntegrationAliasSchema,
    IntegrationProviderIdSchema,
).superRefine((aliases, context) => {
    if (Object.keys(aliases).length <= 32) return;
    context.addIssue({
        code: 'custom',
        message: 'workflow integrations must not contain more than 32 aliases',
    });
}).transform(canonicalIntegrationMap);

/** Maps a callable's provider-local integration id to a workflow alias. */
export const WorkflowIntegrationBindingMapSchema = z.record(
    IntegrationProviderIdSchema,
    WorkflowIntegrationAliasSchema,
).superRefine((bindings, context) => {
    if (Object.keys(bindings).length === 0) {
        context.addIssue({
            code: 'custom',
            message: 'step integrations must bind at least one provider: omit the field instead',
        });
        return;
    }
    if (Object.keys(bindings).length <= 32) return;
    context.addIssue({
        code: 'custom',
        message: 'step integrations must not contain more than 32 bindings',
    });
}).transform(canonicalIntegrationMap);

export type WorkflowWith =
    | WorkflowValueSelect
    | {[key: string]: WorkflowSelectableValue}
    | string;

export const WorkflowWithSchema: z.ZodType<WorkflowWith> = z.lazy(() => z.union([
    WorkflowValueSelectSchema,
    WorkflowSelectableValueMapSchema,
    WorkflowExpressionSchema,
]));

const WithShape = {
    with: WorkflowWithSchema.optional(),
};

/**
 * `message` is either a literal sentence or one complete `${...}` expression
 * typed as `string`. The expression form is evaluated only when the assertion
 * fails, in the same environment as `items`, so a diagnostic may name the data
 * that broke the invariant instead of restating the rule.
 */
export const WorkflowAssertionSchema = z.object({
    message: z.string().trim().min(1).max(1_000),
    items: z.array(WorkflowExpressionSchema).min(1).max(64),
}).strict();

export const WORKFLOW_ASSERTION_MESSAGE_MAX_LENGTH = 1_000;

/**
 * The `${...}` source of an assertion message, or `null` when the message is a
 * literal. Only a whole-string expression counts: a literal that happens to
 * contain `${` stays a literal, so no existing message changes meaning.
 */
export function workflowAssertionMessageExpression(message: string): string | null {
    const parsed = WorkflowExpressionSchema.safeParse(message);
    return parsed.success ? parsed.data : null;
}

const StepControlShape = {
    after: z.array(WorkflowStepIdSchema).min(1).max(256).optional(),
    when: WorkflowExpressionSchema.optional(),
    assert: z.array(WorkflowAssertionSchema).max(64).optional(),
    report: z.enum(['visible', 'internal']).default('visible'),
};

export const WorkflowActionApprovalModeSchema = z.enum([
    'inherited',
    'none',
    'normal',
    'critical',
]);

export type WorkflowActionApprovalMode = z.infer<typeof WorkflowActionApprovalModeSchema>;

const WorkflowToolStepBodyShape = {
    tool: WorkflowToolIdSchema,
    ...StepControlShape,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    approval: WorkflowActionApprovalModeSchema.optional(),
    onFailure: z.enum(['fail', 'return']).default('fail'),
    outputSchema: ContractIdSchema.optional(),
};

const WorkflowToolStepShape = {
    id: WorkflowStepIdSchema,
    ...WorkflowToolStepBodyShape,
};

export const WorkflowToolStepSchema = z.object(WorkflowToolStepShape).strict();

export const WorkflowToolMutationSchema = z.object({
    actionId: z.literal('invoke'),
    executionApproval: WorkflowActionApprovalLevelSchema,
    onFailure: z.enum(['fail', 'return']).default('fail'),
    maxApprovalSetStages: z.number().int().min(1).max(16).default(1),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16).default(1),
}).strict();

const WorkflowCompiledToolStepShape = {
    id: WorkflowStepIdSchema,
    tool: WorkflowToolIdSchema,
    ...StepControlShape,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    outputSchema: ContractIdSchema,
    mutation: WorkflowToolMutationSchema.nullable(),
    onFailure: z.enum(['fail', 'return']).default('fail'),
};

export const WorkflowCompiledToolStepSchema = z.object(WorkflowCompiledToolStepShape).strict();

const WorkflowAgentRoomsSchema = z.array(WorkflowLiteralNameSchema)
    .min(1)
    .max(32)
    .superRefine((rooms, context) => {
        if (new Set(rooms).size === rooms.length) return;
        context.addIssue({
            code: 'custom',
            message: 'agent rooms must be unique',
        });
    });

const WorkflowAgentDelegatesSchema = z.array(AgentNameSchema)
    .min(1)
    .max(32)
    .superRefine((delegates, context) => {
        if (new Set(delegates).size === delegates.length) return;
        context.addIssue({
            code: 'custom',
            message: 'agent delegates must be unique',
        });
    });

const WorkflowAgentStepBodyShape = {
    agent: WorkflowLiteralNameSchema,
    ...StepControlShape,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    llm: WorkflowLlmSelectionSchema.optional(),
    session: WorkflowSessionSchema.optional(),
    rooms: WorkflowAgentRoomsSchema.optional(),
    mounts: WorkflowExpressionSchema.optional(),
    memoryDelivery: WorkflowExpressionSchema.optional(),
    toolMode: AgentToolModeSchema.optional(),
    delegates: WorkflowAgentDelegatesSchema.optional(),
    outputSchema: ContractIdSchema,
};

const WorkflowAgentStepShape = {
    id: WorkflowStepIdSchema,
    ...WorkflowAgentStepBodyShape,
};

export const WorkflowAgentStepSchema = z.object(WorkflowAgentStepShape)
    .strict();

const WorkflowChildStepBodyShape = {
    workflow: WorkflowNameSchema,
    execution: z.enum(['nested', 'persistedChild']).default('nested'),
    onFailure: z.enum(['fail', 'return']).default('fail'),
    ...StepControlShape,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
};

export const WorkflowChildStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowChildStepBodyShape,
}).strict();

const BranchLiteralSchema = z.union([
    z.string().max(1_000).refine((value) => !value.includes('${'), 'must be a literal branch value'),
    z.number(),
    z.boolean(),
    z.null(),
]);

const BranchStepTargetSchema = z.object({
    step: WorkflowStepIdSchema,
}).strict();

const BranchWorkflowTargetSchema = z.object({
    workflow: WorkflowNameSchema,
    execution: z.enum(['nested', 'persistedChild']).default('nested'),
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
}).strict();

export const WorkflowBranchTargetSchema = z.union([
    BranchStepTargetSchema,
    BranchWorkflowTargetSchema,
]);

const WorkflowBranchCaseSchema = z.object({
    value: BranchLiteralSchema,
    target: WorkflowBranchTargetSchema,
}).strict();

export const WorkflowBranchConfigSchema = z.object({
    value: WorkflowExpressionSchema,
    allowedValues: z.array(BranchLiteralSchema).min(1).optional(),
    cases: z.array(WorkflowBranchCaseSchema).min(1),
    default: WorkflowBranchTargetSchema.optional(),
}).strict().superRefine((branch, ctx) => {
    const seen = new Set<string>();
    for (const [index, branchCase] of branch.cases.entries()) {
        const key = stableJson(branchCase.value);
        if (seen.has(key)) {
            ctx.addIssue({
                code: 'custom',
                message: 'branch case values must be unique',
                path: ['cases', index, 'value'],
            });
        }
        seen.add(key);
    }
    if (branch.allowedValues === undefined) {
        if (branch.default === undefined) {
            ctx.addIssue({
                code: 'custom',
                message: 'branch requires default or an exhaustive allowedValues list',
                path: ['default'],
            });
        }
        return;
    }
    const allowed = new Set(branch.allowedValues.map((value) => stableJson(value)));
    if (allowed.size !== branch.allowedValues.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'allowedValues must be unique',
            path: ['allowedValues'],
        });
    }
    if (branch.default === undefined) {
        for (const allowedValue of allowed) {
            if (!seen.has(allowedValue)) {
                ctx.addIssue({
                    code: 'custom',
                    message: 'cases must enumerate every allowedValues entry when default is absent',
                    path: ['cases'],
                });
                break;
            }
        }
    }
    for (const caseValue of seen) {
        if (!allowed.has(caseValue)) {
            ctx.addIssue({
                code: 'custom',
                message: 'case value is not declared in allowedValues',
                path: ['cases'],
            });
            break;
        }
    }
});

const WorkflowBranchStepBodyShape = {
    branch: WorkflowBranchConfigSchema,
    ...StepControlShape,
};

export const WorkflowBranchStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowBranchStepBodyShape,
}).strict();

export const WorkflowForEachConfigSchema = z.object({
    items: WorkflowExpressionSchema,
    key: WorkflowExpressionSchema,
    maxItems: z.number().int().min(1).max(1_000),
    maxConcurrency: z.number().int().min(1).max(50).default(1),
    execution: z.enum(['nested', 'persistedChild']),
    workflow: WorkflowNameSchema,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    ordering: z.enum(['input', 'completion']).default('input'),
    onFailure: z.enum(['fail', 'retainCompleted']).default('fail'),
}).strict();

const WorkflowForEachStepBodyShape = {
    forEach: WorkflowForEachConfigSchema,
    ...StepControlShape,
};

export const WorkflowForEachStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowForEachStepBodyShape,
}).strict();

export const WORKFLOW_REPEAT_MAX_ITERATIONS = 10;
export const WORKFLOW_DIALOG_MAX_TURNS = 20;

/**
 * `synthesizedBy` marks a repeat the catalog lowered from a `dialog` step. Only
 * that loop may run past the authored repeat cap: a dialog turn is one short
 * question to a person, not a round of autonomous work. Authored documents may
 * not declare the marker; the lowering rejects it.
 */
export const WorkflowRepeatConfigSchema = z.object({
    initial: WorkflowValueSchema,
    until: WorkflowExpressionSchema,
    maxIterations: z.number().int().min(1).max(WORKFLOW_DIALOG_MAX_TURNS),
    execution: z.literal('persistedChild'),
    workflow: WorkflowNameSchema,
    ...WithShape,
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    synthesizedBy: z.literal('dialog').optional(),
}).strict().superRefine((repeat, context) => {
    if (repeat.synthesizedBy === undefined && repeat.maxIterations > WORKFLOW_REPEAT_MAX_ITERATIONS) {
        context.addIssue({
            code: 'custom',
            message: `repeat maxIterations must not exceed ${WORKFLOW_REPEAT_MAX_ITERATIONS}`,
            path: ['maxIterations'],
        });
    }
});

const WorkflowRepeatStepBodyShape = {
    repeat: WorkflowRepeatConfigSchema,
    ...StepControlShape,
};

export const WorkflowRepeatStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowRepeatStepBodyShape,
}).strict();

const WorkflowQuestionSchema = z.object({
    id: WorkflowLiteralNameSchema,
    prompt: z.string().min(1).max(10_000),
    required: z.boolean().default(true),
}).strict();

export const WorkflowQuestionResponderUserIdSchema = z.string()
    .trim()
    .min(1)
    .max(256);

const WorkflowQuestionRespondersSchema = z.union([
    WorkflowExpressionSchema.refine((expression) => {
        const roots = collectWorkflowExpressionPathRoots(expression);
        return roots.size === 1 && roots.has('inputs');
    }, {
        message: 'question responder expressions may read only validated workflow inputs',
    }),
    z.array(WorkflowQuestionResponderUserIdSchema).min(1).max(50),
]);

export const WorkflowQuestionSetModeSchema = z.enum(['form', 'reply']);

export const WorkflowQuestionSetConfigSchema = z.object({
    when: WorkflowExpressionSchema.optional(),
    idempotencyKey: WorkflowValueSchema,
    mode: WorkflowQuestionSetModeSchema.optional(),
    policy: z.enum(['first', 'all', 'quorum']),
    responders: WorkflowQuestionRespondersSchema.optional(),
    quorum: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive(),
    onTimeout: z.enum(['fail', 'return']).default('fail'),
    questions: z.union([
        WorkflowExpressionSchema,
        z.array(WorkflowQuestionSchema).min(1),
    ]),
}).strict().superRefine((questionSet, ctx) => {
    if (questionSet.mode === 'reply') {
        if (questionSet.policy !== 'first') {
            ctx.addIssue({
                code: 'custom',
                message: 'a reply-mode question set requires policy first',
                path: ['policy'],
            });
        }
        if (Array.isArray(questionSet.questions) && questionSet.questions.length !== 1) {
            ctx.addIssue({
                code: 'custom',
                message: 'a reply-mode question set asks exactly one question',
                path: ['questions'],
            });
        }
    }
    if (
        Array.isArray(questionSet.responders)
        && new Set(questionSet.responders).size !== questionSet.responders.length
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'question responders must be unique',
            path: ['responders'],
        });
    }
    if (
        (questionSet.policy === 'all' || questionSet.policy === 'quorum')
        && questionSet.responders === undefined
    ) {
        ctx.addIssue({
            code: 'custom',
            message: `responders are required when policy is ${questionSet.policy}`,
            path: ['responders'],
        });
    }
    if (questionSet.policy === 'quorum' && questionSet.quorum === undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'quorum is required when policy is quorum',
            path: ['quorum'],
        });
    }
    if (questionSet.policy !== 'quorum' && questionSet.quorum !== undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'quorum is only valid when policy is quorum',
            path: ['quorum'],
        });
    }
    if (
        questionSet.policy === 'quorum'
        && questionSet.quorum !== undefined
        && Array.isArray(questionSet.responders)
        && questionSet.quorum > questionSet.responders.length
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'quorum must not exceed the number of responders',
            path: ['quorum'],
        });
    }
});

const WorkflowQuestionSetStepBodyShape = {
    questionSet: WorkflowQuestionSetConfigSchema,
    ...StepControlShape,
};

export const WorkflowQuestionSetStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowQuestionSetStepBodyShape,
}).strict();

/**
 * `dialog` — a durable conversation with a person in the run's thread. The
 * catalog lowers it into a `repeat` over a synthesized persisted child, see
 * `workflow-dialog.ts`; the compiled graph never contains a dialog step.
 */
const WorkflowDialogSessionSchema = z.union([
    z.object({policy: z.literal('disabled')}).strict(),
    z.object({
        policy: z.enum(['prefer', 'required']).optional(),
        bindTo: WorkflowValueSchema.refine((value) => value !== null, 'bindTo must be non-null').optional(),
        forkOf: WorkflowStepIdSchema.optional(),
        from: WorkflowExpressionSchema.optional(),
    }).strict().superRefine((session, context) => {
        if (session.forkOf !== undefined && session.from !== undefined) {
            context.addIssue({
                code: 'custom',
                message: 'dialog session declares either forkOf or from, not both',
            });
        }
        if (session.policy === 'required' && session.forkOf === undefined && session.from === undefined) {
            context.addIssue({
                code: 'custom',
                message: 'a required dialog session needs forkOf or from for its first turn',
            });
        }
    }),
]);

export const WorkflowDialogConfigSchema = z.object({
    agent: WorkflowLiteralNameSchema,
    with: WorkflowWithSchema.optional(),
    llm: WorkflowLlmSelectionSchema.optional(),
    session: WorkflowDialogSessionSchema.optional(),
    toolMode: AgentToolModeSchema.optional(),
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
    idempotencyKey: WorkflowValueSchema.refine((value) => value !== null, 'idempotencyKey must be non-null'),
    maxTurns: z.number().int().min(1).max(WORKFLOW_DIALOG_MAX_TURNS),
    turnTimeoutMs: z.number().int().positive(),
    onTimeout: z.enum(['fail', 'return']).default('return'),
}).strict();

export type WorkflowDialogConfig = z.infer<typeof WorkflowDialogConfigSchema>;

const WorkflowDialogStepBodyShape = {
    dialog: WorkflowDialogConfigSchema,
    ...StepControlShape,
};

export const WorkflowActionEffectSchema = z.enum([
    'read_only',
    'provider_mutation',
    'external_mutation',
]);

/**
 * A value tree that may carry `select` tables at any depth. The same form backs
 * `value` steps, step `with` inputs and workflow `returns`, so one table shape
 * and one reserved key rule cover every value position in the DSL.
 */
export type WorkflowSelectableValue =
    | null
    | boolean
    | number
    | string
    | WorkflowSelectableValue[]
    | {[key: string]: WorkflowSelectableValue}
    | WorkflowValueSelect;

export type WorkflowValueSelectRow = {
    when?: string;
    value: WorkflowSelectableValue;
};

export type WorkflowValueSelect = {
    select: WorkflowValueSelectRow[];
};

export const WorkflowValueSelectRowSchema: z.ZodType<WorkflowValueSelectRow> = z.object({
    when: WorkflowExpressionSchema.optional(),
    value: z.lazy(() => WorkflowSelectableValueSchema),
}).strict();

function validateWorkflowValueSelectRows(
    rows: readonly {readonly when?: string}[],
    context: z.RefinementCtx,
): void {
    const unconditional = rows
        .map((row, index) => row.when === undefined ? index : null)
        .filter((index): index is number => index !== null);
    if (unconditional.length !== 1) {
        context.addIssue({
            code: 'custom',
            message: 'select requires exactly one unconditional row',
        });
        return;
    }
    if (unconditional[0] !== rows.length - 1) {
        context.addIssue({
            code: 'custom',
            path: [unconditional[0]],
            message: 'the unconditional select row must be last',
        });
    }
}

export const WorkflowValueSelectRowsSchema = z.array(WorkflowValueSelectRowSchema)
    .min(1)
    .max(256)
    .superRefine(validateWorkflowValueSelectRows);

export const WorkflowValueSelectSchema: z.ZodType<WorkflowValueSelect> = z.object({
    select: WorkflowValueSelectRowsSchema,
}).strict();

export const WorkflowSelectableValueMapSchema: z.ZodType<
    {[key: string]: WorkflowSelectableValue}
> = z.lazy(() => z.record(z.string().min(1), WorkflowSelectableValueSchema).refine(
    (value) => !Object.prototype.hasOwnProperty.call(value, 'select'),
    'the object field "select" is reserved for a select table',
));

const WorkflowPlainSelectableValueSchema: z.ZodType<WorkflowSelectableValue> = z.lazy(() =>
    z.union([
        z.null(),
        z.boolean(),
        z.number(),
        z.string(),
        z.array(WorkflowSelectableValueSchema),
        WorkflowSelectableValueMapSchema,
    ])
);

export const WorkflowSelectableValueSchema: z.ZodType<WorkflowSelectableValue> = z.lazy(() =>
    z.union([
        WorkflowValueSelectSchema,
        WorkflowPlainSelectableValueSchema,
    ])
);

export type WorkflowReturns = WorkflowSelectableValue;

export const WorkflowReturnsSchema: z.ZodType<WorkflowReturns> = WorkflowSelectableValueSchema;

const WorkflowValueStepBodyBaseShape = {
    ...StepControlShape,
};

const WorkflowValueStepBaseShape = {
    id: WorkflowStepIdSchema,
    ...WorkflowValueStepBodyBaseShape,
};

const WorkflowValueStepOutputShape = {
    outputSchema: ContractIdSchema.optional(),
};

const WorkflowCodeStepBodyShape = {
    ...StepControlShape,
    ...WithShape,
    code: z.string().min(1).max(262_144),
    outputSchema: ContractIdSchema,
};

export const WorkflowCodeStepSchema = z.object({
    id: WorkflowStepIdSchema,
    ...WorkflowCodeStepBodyShape,
}).strict();

export const WorkflowValueStepSchema = z.union([
    z.object({
        ...WorkflowValueStepBaseShape,
        value: WorkflowSelectableValueSchema,
        ...WorkflowValueStepOutputShape,
    }).strict(),
    z.object({
        ...WorkflowValueStepBaseShape,
        select: WorkflowValueSelectRowsSchema,
        ...WorkflowValueStepOutputShape,
    }).strict(),
]);

export const WorkflowStepSchema = z.union([
    WorkflowCodeStepSchema,
    WorkflowCompiledToolStepSchema,
    WorkflowAgentStepSchema,
    WorkflowChildStepSchema,
    WorkflowBranchStepSchema,
    WorkflowForEachStepSchema,
    WorkflowRepeatStepSchema,
    WorkflowQuestionSetStepSchema,
    WorkflowValueStepSchema,
]);

const WorkflowAgentStepSourceSchema = z.object({
    ...WorkflowAgentStepBodyShape,
    session: WorkflowSourceSessionSchema.optional(),
    outputSchema: WorkflowSchemaReferenceSchema.optional(),
}).strict();

const WorkflowToolStepSourceSchema = z.object({
    ...WorkflowToolStepBodyShape,
    outputSchema: z.never().optional(),
}).strict();

const WorkflowValueStepSourceSchema = z.union([
    z.object({
        ...WorkflowValueStepBodyBaseShape,
        value: WorkflowSelectableValueSchema,
        outputSchema: WorkflowSchemaReferenceSchema.optional(),
    }).strict(),
    z.object({
        ...WorkflowValueStepBodyBaseShape,
        select: WorkflowValueSelectRowsSchema,
        outputSchema: WorkflowSchemaReferenceSchema.optional(),
    }).strict(),
]);

const WorkflowStepSourceSchema = z.union([
    z.object({...WorkflowCodeStepBodyShape, outputSchema: WorkflowSchemaReferenceSchema}).strict(),
    WorkflowToolStepSourceSchema,
    WorkflowAgentStepSourceSchema,
    z.object(WorkflowChildStepBodyShape).strict(),
    z.object(WorkflowBranchStepBodyShape).strict(),
    z.object(WorkflowForEachStepBodyShape).strict(),
    z.object(WorkflowRepeatStepBodyShape).strict(),
    z.object(WorkflowQuestionSetStepBodyShape).strict(),
    z.object(WorkflowDialogStepBodyShape).strict(),
    WorkflowValueStepSourceSchema,
]);

const WorkflowSourceStepsSchema = z.record(
    WorkflowStepIdSchema,
    WorkflowStepSourceSchema,
).refine(
    (steps) => Object.keys(steps).length > 0,
    'steps must contain at least one step',
).meta({minProperties: 1}).transform((steps) =>
    Object.entries(steps).map(([id, step]) => ({id, ...step}))
);

const WorkflowDslStepSchema = z.union([
    WorkflowCodeStepSchema,
    WorkflowToolStepSchema,
    WorkflowAgentStepSchema,
    WorkflowChildStepSchema,
    WorkflowBranchStepSchema,
    WorkflowForEachStepSchema,
    WorkflowRepeatStepSchema,
    WorkflowQuestionSetStepSchema,
    WorkflowValueStepSchema,
]);

export const WorkflowPartialOutcomeSchema = z.object({
    discriminatorPath: WorkflowPartialOutcomeJsonPathSchema,
    literal: z.union([z.string(), z.number(), z.boolean()]),
    completedItemIdsPath: WorkflowPartialOutcomeJsonPathSchema,
    missingItemIdsPath: WorkflowPartialOutcomeJsonPathSchema,
}).strict();

const WorkflowAgentDefinitionsSchema = z.array(WorkflowLocalAgentDefinitionSchema)
    .max(256)
    .superRefine((sources, context) => {
        const inlineNames = new Map<string, number>();
        for (const [index, source] of sources.entries()) {
            const previous = inlineNames.get(source.name);
            if (previous !== undefined) {
                context.addIssue({
                    code: 'custom',
                    path: [index, 'name'],
                    message: `duplicate inline agent name "${source.name}" (first at ${previous})`,
                });
            }
            inlineNames.set(source.name, index);
        }
    });

export const WorkflowAgentSourcesSchema = z.object({
    include: z.array(WorkflowLocalAgentPathSchema).max(256).default([]),
    definitions: WorkflowAgentDefinitionsSchema.default([]),
}).strict().default({include: [], definitions: []}).transform((sources) => ({
    include: [...sources.include].sort((left, right) => left.localeCompare(right)),
    definitions: [...sources.definitions].sort((left, right) => {
        const leftKey = stableJson(left);
        const rightKey = stableJson(right);
        if (leftKey < rightKey) return -1;
        if (leftKey > rightKey) return 1;
        return 0;
    }),
}));

export const WorkflowLocalAgentSourcesSchema = WorkflowAgentSourcesSchema;

const WorkflowDslRuntimeRetrySchema = WorkflowRuntimePolicyReductionSchema
    .shape.retry.unwrap()
    .omit({agentOutputRetries: true});

/**
 * A workflow may reduce every runtime limit. The reduction algebra only ever
 * lowers a ceiling (`0` keeps the host value), so exposing the whole set cannot
 * raise a bound. `retry.agentOutputRetries` stays host-owned because disabling
 * the structured-output retry is not an author decision.
 */
const WorkflowDslRuntimeLimitsSchema = WorkflowRuntimePolicyReductionSchema
    .shape.limits.unwrap();

const WorkflowDslRuntimePolicySchema = WorkflowRuntimePolicyReductionSchema
    .omit({limits: true})
    .extend({
        limits: WorkflowDslRuntimeLimitsSchema.optional(),
        retry: WorkflowDslRuntimeRetrySchema.optional(),
    });

const WorkflowDocumentationTextSchema = z.string()
    .trim()
    .min(1)
    .max(2_000)
    .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), 'must not contain control characters');

export const WorkflowAssistantGuideSchema = z.object({
    summary: WorkflowDocumentationTextSchema,
    useWhen: z.array(WorkflowDocumentationTextSchema).min(1).max(20),
    doNotUseWhen: z.array(WorkflowDocumentationTextSchema).min(1).max(20),
    sideEffects: z.array(WorkflowDocumentationTextSchema).min(1).max(20),
    launchConditions: z.array(WorkflowDocumentationTextSchema).min(1).max(20),
}).strict();

const WorkflowDslShape = {
    dslVersion: z.literal(3),
    name: WorkflowNameSchema,
    entrypoint: z.boolean().default(true),
    description: WorkflowDocumentationTextSchema.optional(),
    goal: WorkflowDocumentationTextSchema.optional(),
    assistantGuide: WorkflowAssistantGuideSchema.optional(),
    integrations: WorkflowIntegrationAliasMapSchema.default({}),
    agents: WorkflowAgentSourcesSchema,
    inputSchema: ContractIdSchema,
    inputValidator: WorkflowLiteralNameSchema.optional(),
    preflight: z.object({
        assert: z.array(WorkflowAssertionSchema).min(1).max(64),
    }).strict().optional(),
    outputSchema: ContractIdSchema,
    runtimePolicy: WorkflowDslRuntimePolicySchema.optional(),
    partialOutcome: WorkflowPartialOutcomeSchema.optional(),
    steps: z.array(WorkflowDslStepSchema).min(1),
    returns: WorkflowReturnsSchema,
};

/**
 * `locals` and `defaults` are authoring-only roots. Materialization expands and
 * removes both before any step is parsed, so they appear here — where the
 * authored document and its published JSON Schema are described — and never in
 * `WorkflowDslShape`, which describes what the compiler sees.
 */
const WorkflowDslSourceShape = {
    ...WorkflowDslShape,
    inputSchema: WorkflowSchemaReferenceSchema,
    outputSchema: WorkflowSchemaReferenceSchema,
    locals: WorkflowLocalsSchema.optional(),
    defaults: WorkflowStepDefaultsSchema.optional(),
    steps: WorkflowSourceStepsSchema,
};

function validateWorkflowDsl(
    workflow: {
        readonly steps: unknown;
        readonly runtimePolicy?: {
            readonly exhaustion?: string;
        };
        readonly partialOutcome?: unknown;
    },
    ctx: z.RefinementCtx,
): void {
    const stepIds = new Set<string>();
    if (isWorkflowStepIdArray(workflow.steps)) {
        for (const [index, step] of workflow.steps.entries()) {
            if (stepIds.has(step.id)) {
                ctx.addIssue({
                    code: 'custom',
                    message: `duplicate step id "${step.id}"`,
                    path: ['steps', index, 'id'],
                });
            }
            stepIds.add(step.id);
        }
    }
    if (workflow.runtimePolicy?.exhaustion === 'partial_if_supported'
        && workflow.partialOutcome === undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'partial_if_supported requires partialOutcome',
            path: ['partialOutcome'],
        });
    }
}

function isWorkflowStepIdArray(
    value: unknown,
): value is readonly Readonly<{id: string}>[] {
    return Array.isArray(value)
        && value.every((step) => isRecord(step) && typeof step.id === 'string');
}

export const WorkflowDslSchema = z.object(WorkflowDslShape)
    .strict()
    .superRefine(validateWorkflowDsl);

export const WorkflowDslSourceSchema = z.object(WorkflowDslSourceShape)
    .strict()
    .superRefine(validateWorkflowDsl);

export type {WorkflowSession};
export type WorkflowAgentSources = z.infer<typeof WorkflowAgentSourcesSchema>;
export type WorkflowLocalAgentSources = WorkflowAgentSources;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type WorkflowPartialOutcome = z.infer<typeof WorkflowPartialOutcomeSchema>;
export type WorkflowDsl = z.infer<typeof WorkflowDslSchema>;

export function isWorkflowValueSelect(
    value: WorkflowSelectableValue,
): value is WorkflowValueSelect {
    return isRecord(value)
        && Object.keys(value).length === 1
        && Array.isArray(value.select);
}

export type WorkflowInlineContractUsage =
    | 'workflow_input'
    | 'workflow_output'
    | 'step_output';

export type MaterializedWorkflowInlineContract = {
    readonly contractId: string;
    readonly usage: WorkflowInlineContractUsage;
    readonly stepId: string | null;
    readonly schema: Readonly<Record<string, unknown>>;
};

export type MaterializedWorkflowDsl = {
    readonly workflow: WorkflowDsl;
    readonly inlineContracts: readonly MaterializedWorkflowInlineContract[];
    readonly actionApprovalModes: WorkflowActionApprovalModes;
};

export const DynamicWorkflowActionApprovalModesSchema = z.record(
    WorkflowStepIdSchema,
    DynamicWorkflowActionApprovalModeSchema,
);

export type DynamicWorkflowActionApprovalModes =
    Partial<Record<string, DynamicWorkflowActionApprovalMode>>;

export type WorkflowActionApprovalModes = Partial<Record<string, WorkflowActionApprovalMode>>;

export type MaterializedDynamicWorkflowDsl = MaterializedWorkflowDsl & {
    readonly actionApprovalModes: DynamicWorkflowActionApprovalModes;
};

export type MaterializedWorkflowSchemaReferences = {
    readonly document: Readonly<Record<string, unknown>>;
    readonly inlineContracts: readonly MaterializedWorkflowInlineContract[];
};

export type MaterializeWorkflowSchemaReferenceOptions = {
    readonly localAgents?: readonly WorkflowLocalAgentDefaultsBinding[];
};

export function materializeWorkflowSchemaReferences(
    input: unknown,
    options: MaterializeWorkflowSchemaReferenceOptions = {},
): MaterializedWorkflowSchemaReferences {
    if (!isRecord(input)) {
        throw new TypeError('Workflow definition must be an object.');
    }
    const source = expandWorkflowSessionForks(expandWorkflowLocals(applyWorkflowStepDefaults(
        applyWorkflowLocalAgentDefaults(
            input,
            options.localAgents ?? inlineWorkflowLocalAgentDefaults(input),
        ),
    )));
    const workflowName = WorkflowNameSchema.parse(source.name);
    const inlineContracts: MaterializedWorkflowInlineContract[] = [];
    const materialize = (
        reference: unknown,
        usage: WorkflowInlineContractUsage,
        stepId: string | null,
    ): unknown => {
        if (typeof reference === 'string') return reference;
        if (!isRecord(reference)) return reference;
        const parsedReference = WorkflowInlineJsonSchemaSchema.parse(reference);
        const contractId = inlineContractId(workflowName, usage, stepId);
        const body = Object.fromEntries(
            Object.entries(parsedReference).filter(([key]) => key !== '$schema'),
        );
        inlineContracts.push({
            contractId,
            usage,
            stepId,
            schema: {
                $id: contractId,
                ...body,
            },
        });
        return contractId;
    };
    const sourceSteps: Readonly<Record<string, unknown>> | null = isRecord(source.steps)
        ? source.steps
        : null;
    const steps = sourceSteps === null
        ? source.steps
        : Object.fromEntries(Object.entries(sourceSteps).map(([stepId, step]) => {
            if (!isRecord(step) || step.outputSchema === undefined) {
                return [stepId, step] as const;
            }
            return [stepId, {
                ...step,
                outputSchema: materialize(step.outputSchema, 'step_output', stepId),
            }] as const;
        }));
    const document: Record<string, unknown> = {...source};
    if (source.inputSchema !== undefined) {
        document.inputSchema = materialize(source.inputSchema, 'workflow_input', null);
    }
    if (source.outputSchema !== undefined) {
        document.outputSchema = materialize(source.outputSchema, 'workflow_output', null);
    }
    if (source.steps !== undefined) document.steps = steps;
    return {document, inlineContracts};
}

export function materializeWorkflowDsl(input: unknown): MaterializedWorkflowDsl {
    const materialized = materializeWorkflowSchemaReferences(input);
    const actionApprovalModes = collectWorkflowActionApprovalModes(materialized.document);
    const source = WorkflowDslSourceSchema.parse(materialized.document);
    assertNoUnloweredDialogSteps(source.steps);
    const workflow = WorkflowDslSchema.parse(source);
    return {
        workflow,
        inlineContracts: materialized.inlineContracts,
        actionApprovalModes,
    };
}

export function materializeDynamicWorkflowDsl(
    input: unknown,
): MaterializedDynamicWorkflowDsl {
    const materialized = materializeWorkflowSchemaReferences(input);
    const actionApprovalModes = collectDynamicWorkflowActionApprovalModes(
        materialized.document,
    );
    const source = WorkflowDslSourceSchema.parse(materialized.document);
    assertNoUnloweredDialogSteps(source.steps);
    for (const step of source.steps) {
        if ('repeat' in step && step.repeat.synthesizedBy !== undefined) {
            throw new WorkflowDialogNotLoweredError(step.id);
        }
    }
    const workflow = WorkflowDslSchema.parse(source);
    return {
        workflow,
        inlineContracts: materialized.inlineContracts,
        actionApprovalModes: DynamicWorkflowActionApprovalModesSchema.parse(
            actionApprovalModes,
        ),
    };
}

export function parseWorkflowDsl(input: unknown): WorkflowDsl {
    return materializeWorkflowDsl(input).workflow;
}

export function parseDynamicWorkflowDsl(
    input: unknown,
): Omit<MaterializedDynamicWorkflowDsl, 'inlineContracts'> {
    const {workflow, actionApprovalModes} = materializeDynamicWorkflowDsl(input);
    return {workflow, actionApprovalModes};
}

export function parseWorkflowDslYaml(source: string): WorkflowDsl {
    const document = loadYaml(source, {schema: JSON_SCHEMA});
    return parseWorkflowDsl(document);
}

export class WorkflowDialogNotLoweredError extends Error {
    public constructor(stepId: string) {
        super(
            `Step "${stepId}" is a dialog step. Dialog steps are lowered by the package catalog `
            + 'and are not available in this definition.',
        );
        this.name = 'WorkflowDialogNotLoweredError';
    }
}

function assertNoUnloweredDialogSteps(steps: readonly Readonly<Record<string, unknown>>[]): void {
    const dialog = steps.find((step) => Object.prototype.hasOwnProperty.call(step, 'dialog'));
    if (dialog !== undefined) throw new WorkflowDialogNotLoweredError(String(dialog.id));
}

function collectDynamicWorkflowActionApprovalModes(
    document: Readonly<Record<string, unknown>>,
): DynamicWorkflowActionApprovalModes {
    if (!isRecord(document.steps)) return {};
    const modes: DynamicWorkflowActionApprovalModes = {};
    for (const [stepId, step] of Object.entries(document.steps)) {
        if (!isRecord(step) || typeof step.tool !== 'string' || step.approval === undefined) {
            continue;
        }
        modes[stepId] = DynamicWorkflowActionApprovalModeSchema.parse(step.approval);
    }
    return modes;
}

function collectWorkflowActionApprovalModes(
    document: Readonly<Record<string, unknown>>,
): WorkflowActionApprovalModes {
    if (!isRecord(document.steps)) return {};
    const modes: WorkflowActionApprovalModes = {};
    for (const [stepId, step] of Object.entries(document.steps)) {
        if (!isRecord(step) || typeof step.tool !== 'string' || step.approval === undefined) {
            continue;
        }
        modes[stepId] = WorkflowActionApprovalModeSchema.parse(step.approval);
    }
    return modes;
}

function inlineContractId(
    workflowName: string,
    usage: WorkflowInlineContractUsage,
    stepId: string | null,
): string {
    const digest = stableSha256({workflowName, usage, stepId});
    return `${WORKFLOW_INLINE_CONTRACT_ID_PREFIX}${digest.slice('sha256:'.length)}`;
}

function inlineWorkflowLocalAgentDefaults(
    document: Readonly<Record<string, unknown>>,
): readonly WorkflowLocalAgentDefaultsBinding[] {
    const sources = WorkflowLocalAgentSourcesSchema.safeParse(document.agents);
    if (!sources.success) return [];
    return sources.data.definitions.map(({name, defaults}) => ({
        name,
        ...(defaults === undefined ? {} : {defaults}),
    }));
}
