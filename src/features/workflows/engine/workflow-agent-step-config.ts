import {z} from 'zod';
import {
    ContractIdSchema,
    isRecord,
    stableJson,
    WorkflowExpressionSchema,
    WorkflowStepIdSchema,
    WorkflowValueSchema,
} from './common';
import {
    isWorkflowToolSchemaReference,
    parseWorkflowToolSchemaReference,
    WorkflowToolSchemaReferenceError,
} from './workflow-tool-schema-reference';

export const WorkflowSessionPolicySchema = z.enum(['disabled', 'prefer', 'required']);

const DisabledWorkflowSessionSchema = z.object({
    policy: z.literal('disabled'),
}).strict();

const WorkflowSessionBindingSchema = WorkflowValueSchema.refine(
    (value) => value !== null,
    'bindTo must resolve to a non-null JSON value',
);

const FreshWorkflowSessionSchema = z.object({
    bindTo: WorkflowSessionBindingSchema,
    policy: z.enum(['prefer', 'required']).optional(),
    strategy: z.literal('fresh'),
}).strict();

const ForkWorkflowSessionSchema = z.object({
    bindTo: WorkflowSessionBindingSchema,
    policy: z.enum(['prefer', 'required']).optional(),
    strategy: z.literal('fork'),
    from: WorkflowExpressionSchema,
}).strict();

export const WorkflowSessionSchema = z.union([
    DisabledWorkflowSessionSchema,
    FreshWorkflowSessionSchema,
    ForkWorkflowSessionSchema,
]);

const ForkOfWorkflowSessionSchema = z.object({
    bindTo: WorkflowSessionBindingSchema,
    policy: z.enum(['prefer', 'required']).optional(),
    strategy: z.literal('fork').optional(),
    forkOf: WorkflowStepIdSchema,
}).strict();

/**
 * The authored session form, including the `forkOf` sugar. Materialization
 * rewrites `forkOf` into `from`, so only this schema — the one describing the
 * document an author writes — knows about it.
 */
export const WorkflowSourceSessionSchema = z.union([
    DisabledWorkflowSessionSchema,
    FreshWorkflowSessionSchema,
    ForkWorkflowSessionSchema,
    ForkOfWorkflowSessionSchema,
]);

export class WorkflowSessionForkError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowSessionForkError';
    }
}

const WORKFLOW_PLAIN_STEP_ID = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function sessionReferenceExpression(stepId: string): string {
    return WORKFLOW_PLAIN_STEP_ID.test(stepId)
        ? `\${steps.${stepId}.sessionRef}`
        : `\${steps[${JSON.stringify(stepId)}].sessionRef}`;
}

/**
 * Rewrites `session: {forkOf: <stepId>}` into the `from` expression it stands
 * for. The sugar names the agent step whose session is forked instead of
 * spelling out `${steps.<id>.sessionRef}`, and the step id is checked here so
 * a typo is reported as a fork error rather than as an expression type error.
 */
export function expandWorkflowSessionForks(
    document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    if (!isRecord(document.steps)) return document;
    const sourceSteps = document.steps;
    const declaresFork = Object.values(sourceSteps).some((step) =>
        isRecord(step) && isRecord(step.session) && step.session.forkOf !== undefined
    );
    if (!declaresFork) return document;
    const steps = Object.fromEntries(Object.entries(sourceSteps).map(([stepId, step]) => {
        if (!isRecord(step) || !isRecord(step.session)) return [stepId, step] as const;
        const session = step.session;
        const forkOf = session.forkOf;
        if (forkOf === undefined) return [stepId, step] as const;
        if (typeof forkOf !== 'string' || forkOf.length === 0) {
            throw new WorkflowSessionForkError(
                `Step "${stepId}" session forkOf must name a step of this workflow.`,
            );
        }
        if (session.from !== undefined) {
            throw new WorkflowSessionForkError(
                `Step "${stepId}" session must declare either forkOf or from, not both.`,
            );
        }
        if (session.strategy !== undefined && session.strategy !== 'fork') {
            throw new WorkflowSessionForkError(
                `Step "${stepId}" session forkOf requires strategy "fork".`,
            );
        }
        const source = sourceSteps[forkOf];
        if (!isRecord(source)) {
            throw new WorkflowSessionForkError(
                `Step "${stepId}" session forkOf names unknown step "${forkOf}".`,
            );
        }
        if (typeof source.agent !== 'string') {
            throw new WorkflowSessionForkError(
                `Step "${stepId}" session forkOf names step "${forkOf}", which is not an `
                + 'agent step and has no session to fork.',
            );
        }
        const {forkOf: _forkOf, ...rest} = session;
        return [stepId, {
            ...step,
            session: {
                ...rest,
                strategy: 'fork',
                from: sessionReferenceExpression(forkOf),
            },
        }] as const;
    }));
    return {...document, steps};
}

export const WORKFLOW_INLINE_CONTRACT_ID_PREFIX = 'sprout://inline-contracts/';
export const WORKFLOW_JSON_SCHEMA_DRAFT = 'https://json-schema.org/draft/2020-12/schema';

export const WorkflowInlineJsonSchemaSchema = z.record(z.string(), z.unknown())
    .superRefine((schema, context) => {
        if (Object.prototype.hasOwnProperty.call(schema, '$id')) {
            context.addIssue({
                code: 'custom',
                path: ['$id'],
                message: 'inline schemas cannot declare $id',
            });
        }
        if (
            schema.$schema !== undefined
            && schema.$schema !== WORKFLOW_JSON_SCHEMA_DRAFT
        ) {
            context.addIssue({
                code: 'custom',
                path: ['$schema'],
                message: `inline schemas must use ${WORKFLOW_JSON_SCHEMA_DRAFT}`,
            });
        }
        try {
            visitInlineSchema(schema, ['$'], (value, valuePath) => {
                if (
                    typeof value === 'string'
                    && value.startsWith(WORKFLOW_INLINE_CONTRACT_ID_PREFIX)
                ) {
                    context.addIssue({
                        code: 'custom',
                        path: valuePath,
                        message: 'inline contract identifiers are engine-owned and cannot be referenced',
                    });
                    return;
                }
                if (!isWorkflowToolSchemaReference(value)) return;
                try {
                    parseWorkflowToolSchemaReference(value);
                } catch (error) {
                    context.addIssue({
                        code: 'custom',
                        path: valuePath,
                        message: error instanceof WorkflowToolSchemaReferenceError
                            ? error.message
                            : 'invalid Tool schema reference',
                    });
                }
            });
        } catch (error) {
            context.addIssue({
                code: 'custom',
                message: error instanceof Error
                    ? error.message
                    : 'Inline schema contains an invalid recursive value.',
            });
        }
        try {
            stableJson(schema);
        } catch (error) {
            context.addIssue({
                code: 'custom',
                message: error instanceof Error
                    ? `inline schema must contain only JSON values: ${error.message}`
                    : 'inline schema must contain only JSON values',
            });
        }
    });

export const WorkflowSchemaReferenceSchema = z.union([
    ContractIdSchema,
    WorkflowInlineJsonSchemaSchema,
]);

export const WorkflowLocalAgentDefaultsSchema = z.object({
    session: WorkflowSessionSchema.optional(),
    outputSchema: WorkflowSchemaReferenceSchema.optional(),
}).strict().refine(
    (defaults) => defaults.session !== undefined || defaults.outputSchema !== undefined,
    'defaults must define session or outputSchema',
);

export type WorkflowSession = z.infer<typeof WorkflowSessionSchema>;
export type WorkflowSchemaReference = z.infer<typeof WorkflowSchemaReferenceSchema>;
export type WorkflowLocalAgentDefaults = z.infer<
    typeof WorkflowLocalAgentDefaultsSchema
>;

export type WorkflowLocalAgentDefaultsBinding = {
    readonly name: string;
    readonly defaults?: WorkflowLocalAgentDefaults;
};

export function applyWorkflowLocalAgentDefaults(
    document: Readonly<Record<string, unknown>>,
    agents: readonly WorkflowLocalAgentDefaultsBinding[],
): Readonly<Record<string, unknown>> {
    if (!isRecord(document.steps)) return document;
    const defaultsByAgent = new Map(
        agents
            .filter((agent) => agent.defaults !== undefined)
            .map((agent) => [agent.name, agent.defaults] as const),
    );
    if (defaultsByAgent.size === 0) return document;
    const steps = Object.fromEntries(Object.entries(document.steps).map(([stepId, step]) => {
        if (!isRecord(step) || typeof step.agent !== 'string') {
            return [stepId, step] as const;
        }
        const defaults = defaultsByAgent.get(step.agent);
        if (defaults === undefined) return [stepId, step] as const;
        const inheritedSession = step.session === undefined && defaults.session !== undefined;
        const inheritedOutputSchema = step.outputSchema === undefined
            && defaults.outputSchema !== undefined;
        if (!inheritedSession && !inheritedOutputSchema) return [stepId, step] as const;
        return [stepId, {
            ...step,
            ...(inheritedSession ? {session: defaults.session} : {}),
            ...(inheritedOutputSchema ? {outputSchema: defaults.outputSchema} : {}),
        }] as const;
    }));
    return {...document, steps};
}

function visitInlineSchema(
    value: unknown,
    valuePath: Array<string | number>,
    visitReference: (value: unknown, valuePath: Array<string | number>) => void,
    active: WeakSet<object> = new WeakSet(),
): void {
    if (value === null || typeof value !== 'object') return;
    if (active.has(value)) {
        throw new TypeError('Inline schema contains a recursive YAML alias.');
    }
    active.add(value);
    if (Array.isArray(value)) {
        value.forEach((nested, index) => {
            visitInlineSchema(nested, [...valuePath, index], visitReference, active);
        });
    } else {
        for (const [key, nested] of Object.entries(value)) {
            if (key === '$ref') visitReference(nested, [...valuePath, key]);
            visitInlineSchema(nested, [...valuePath, key], visitReference, active);
        }
    }
    active.delete(value);
}
