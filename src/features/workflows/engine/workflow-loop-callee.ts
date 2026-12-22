import {z} from 'zod';
import {MemoryDeliveryArtifactsSchema} from '../../../shared/contracts/memory-delivery';
import {WorkflowAgentRuntimeMountsSchema} from '../../agent-configs/schemas/agent-config.schema';
import {
    isRecord,
    WorkflowExpressionSchema,
    WorkflowLiteralNameSchema,
    WorkflowValueSchema,
} from './common';
import {
    WorkflowIntegrationBindingMapSchema,
    WorkflowToolIdSchema,
    WorkflowWithSchema,
} from './dsl';
import {WorkflowLlmSelectionSchema} from './llm-selection';
import {
    WorkflowSchemaReferenceSchema,
    WorkflowSourceSessionSchema,
} from './workflow-agent-step-config';

/**
 * The single step of the child a loop callee lowers to. It is a fixed name on
 * purpose: traces, `workflow:explain` output and the child's own `returns` all
 * name it, and a name derived from the callee would change whenever the callee
 * did.
 */
export const WORKFLOW_LOOP_CALLEE_STEP_ID = 'invoke';

export class WorkflowLoopCalleeError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowLoopCalleeError';
    }
}

const LoopToolCalleeShape = {
    tool: WorkflowToolIdSchema,
    agent: z.never().optional(),
    inputSchema: z.never().optional(),
    outputSchema: z.never().optional(),
    llm: z.never().optional(),
    session: z.never().optional(),
};

const LoopAgentCalleeShape = {
    agent: z.union([WorkflowLiteralNameSchema,
        z.record(WorkflowLiteralNameSchema, WorkflowLiteralNameSchema)
            .refine((agents) => Object.keys(agents).length > 0 && Object.keys(agents).length <= 32),
    ]),
    agentKey: WorkflowExpressionSchema.optional(),
    mounts: WorkflowExpressionSchema.optional(),
    memoryDelivery: WorkflowExpressionSchema.optional(),
    tool: z.never().optional(),
    inputSchema: WorkflowSchemaReferenceSchema,
    outputSchema: WorkflowSchemaReferenceSchema.optional(),
    llm: WorkflowLlmSelectionSchema.optional(),
    session: WorkflowSourceSessionSchema.optional(),
};

const LoopCalleeTransferShape = {
    with: WorkflowWithSchema.optional(),
    integrations: WorkflowIntegrationBindingMapSchema.optional(),
};

const ForEachLoopShape = {
    items: WorkflowExpressionSchema,
    key: WorkflowExpressionSchema,
    maxItems: z.number().int().min(1).max(1_000),
    maxConcurrency: z.number().int().min(1).max(50).optional(),
    execution: z.enum(['nested', 'persistedChild']).default('nested'),
    ordering: z.enum(['input', 'completion']).optional(),
    onFailure: z.enum(['fail', 'retainCompleted']).optional(),
};

const RepeatLoopShape = {
    initial: WorkflowValueSchema,
    until: WorkflowExpressionSchema,
    maxIterations: z.number().int().min(1).max(10),
    execution: z.literal('persistedChild').default('persistedChild'),
};

export const WorkflowValueInputSchemaDefinitions = {
    workflowValue: {
        anyOf: [
            {type: 'null'},
            {type: 'boolean'},
            {type: 'number'},
            {type: 'string'},
            {type: 'array', items: {$ref: '#/$defs/workflowValue'}},
            {
                type: 'object',
                propertyNames: {type: 'string', minLength: 1},
                additionalProperties: {$ref: '#/$defs/workflowValue'},
            },
        ],
    },
    nonNullWorkflowValue: {
        anyOf: [
            {type: 'boolean'},
            {type: 'number'},
            {type: 'string'},
            {type: 'array', items: {$ref: '#/$defs/workflowValue'}},
            {
                type: 'object',
                propertyNames: {type: 'string', minLength: 1},
                additionalProperties: {$ref: '#/$defs/workflowValue'},
            },
        ],
    },
} as const;

const WorkflowForEachCalleeConfigSchema = z.union([
    z.object({
        ...ForEachLoopShape,
        ...LoopCalleeTransferShape,
        ...LoopToolCalleeShape,
    }).strict(),
    z.object({
        ...ForEachLoopShape,
        ...LoopCalleeTransferShape,
        ...LoopAgentCalleeShape,
    }).strict(),
]);

const WorkflowRepeatCalleeConfigSchema = z.union([
    z.object({
        ...RepeatLoopShape,
        ...LoopCalleeTransferShape,
        ...LoopToolCalleeShape,
    }).strict(),
    z.object({
        ...RepeatLoopShape,
        ...LoopCalleeTransferShape,
        ...LoopAgentCalleeShape,
    }).strict(),
]);

export type WorkflowLoopCalleeField = 'forEach' | 'repeat';

/**
 * Names the callee a loop step invokes directly, or `null` when the step names
 * a child workflow the ordinary way. Reading the callee out before the config
 * is parsed is what lets the builder resolve a Tool descriptor — and therefore
 * the child's exact input and output contracts — before it lowers anything.
 */
export function workflowLoopCallee(
    config: unknown,
): Readonly<{kind: 'tool' | 'agent'; name: string}> | null {
    if (!isRecord(config)) return null;
    if (typeof config.tool === 'string') return {kind: 'tool', name: config.tool};
    if (typeof config.agent === 'string') return {kind: 'agent', name: config.agent};
    if (isRecord(config.agent)) {
        const first = Object.values(config.agent)[0];
        if (typeof first === 'string') return {kind: 'agent', name: first};
    }
    return null;
}

export type WorkflowLoopCalleeContracts = Readonly<{
    inputSchema: string;
    outputSchema: string;
}>;

export type LowerWorkflowLoopCalleeInput = Readonly<{
    field: WorkflowLoopCalleeField;
    location: string;
    config: Readonly<Record<string, unknown>>;
    /** The Tool descriptor's exact contracts; `null` for an agent callee. */
    toolContracts: WorkflowLoopCalleeContracts | null;
    /** A local agent's `defaults.outputSchema`, when the step omits its own. */
    agentDefaultOutputSchema: unknown;
}>;

/**
 * Rewrites `forEach`/`repeat` over a single Tool or agent into the ordinary
 * child-workflow form, with an inline body that wraps exactly that one call.
 *
 * The loop's own `with` stays where it was authored, so `${item}`, `${index}`,
 * `${accumulator}` and `${iteration}` keep meaning what they mean at the loop
 * site. The child forwards its whole validated input to the wrapped step, which
 * is why the child's `inputSchema` is the callee's own input contract: the
 * transfer is checked against exactly what a plain step of that kind would
 * check it against.
 */
export function lowerWorkflowLoopCallee(
    input: LowerWorkflowLoopCalleeInput,
): Readonly<Record<string, unknown>> {
    const schema = input.field === 'forEach'
        ? WorkflowForEachCalleeConfigSchema
        : WorkflowRepeatCalleeConfigSchema;
    const parsed = schema.safeParse(input.config);
    if (!parsed.success) {
        const detail = parsed.error.issues
            .map((issue) => `${issue.path.join('.') || input.field}: ${issue.message}`)
            .join('; ');
        throw new WorkflowLoopCalleeError(
            `${input.field} step at "${input.location}" is not a valid single-call loop: ${detail}`,
        );
    }
    const {
        tool: _tool,
        agent: _agent,
        inputSchema: _inputSchema,
        outputSchema: _outputSchema,
        llm: _llm,
        session: _session,
        agentKey: _agentKey,
        mounts: _mounts,
        memoryDelivery: _memoryDelivery,
        with: transfer,
        integrations,
        ...loop
    } = parsed.data as Readonly<Record<string, unknown>>;
    const session = isRecord(parsed.data.session) ? parsed.data.session : null;
    const captureSession = session !== null && ('forkOf' in session
        || ('from' in session && typeof session.from === 'string' && /\bsteps(?:\.|\[)/u.test(session.from)));
    if (input.toolContracts === null
        && (isRecord(parsed.data.agent)
            || ('mounts' in parsed.data && parsed.data.mounts !== undefined)
            || ('memoryDelivery' in parsed.data && parsed.data.memoryDelivery !== undefined)
            || captureSession)) {
        return lowerCapturedAgentLoop(input, parsed.data, loop, transfer, integrations, captureSession);
    }
    const body = input.toolContracts === null
        ? agentCalleeBody(input, parsed.data)
        : toolCalleeBody(input.toolContracts, parsed.data);
    return {
        ...loop,
        workflow: body,
        ...(transfer === undefined ? {} : {with: transfer}),
        ...(integrations === undefined ? {} : {integrations}),
    };
}

function lowerCapturedAgentLoop(
    input: LowerWorkflowLoopCalleeInput,
    parsed: Readonly<Record<string, unknown>>,
    loop: Readonly<Record<string, unknown>>,
    transfer: unknown,
    integrations: unknown,
    captureSession: boolean,
): Readonly<Record<string, unknown>> {
    const candidates = isRecord(parsed.agent) ? parsed.agent : {invoke: parsed.agent};
    const keys = Object.keys(candidates).sort();
    if (isRecord(parsed.agent) && typeof parsed.agentKey !== 'string') {
        throw new WorkflowLoopCalleeError('A finite agent map requires agentKey.');
    }
    const outputSchema = parsed.outputSchema ?? input.agentDefaultOutputSchema;
    if (outputSchema === undefined) throw new WorkflowLoopCalleeError('An agent loop requires an output schema.');
    const properties: Record<string, unknown> = {
        arguments: typeof parsed.inputSchema === 'string'
            ? {$ref: parsed.inputSchema} : parsed.inputSchema,
        agentKey: {type: 'string', enum: keys},
    };
    const withInput: Record<string, unknown> = {
        arguments: transfer ?? {},
        agentKey: parsed.agentKey ?? 'invoke',
    };
    let session: unknown = parsed.session;
    if (captureSession && isRecord(session)) {
        properties.sessionRef = {type: ['string', 'null']};
        properties.binding = {$ref: '#/$defs/nonNullWorkflowValue'};
        withInput.sessionRef = typeof session.forkOf === 'string'
            ? `\${steps[${JSON.stringify(session.forkOf)}].sessionRef}` : session.from;
        withInput.binding = session.bindTo;
        session = {
            policy: session.policy ?? 'prefer', strategy: 'fork',
            from: session.policy === 'required'
                ? '${requirePresent(inputs.sessionRef, "The required parent session is unavailable.")}'
                : '${inputs.sessionRef}',
            bindTo: '${inputs.binding}',
        };
    }
    if (parsed.mounts !== undefined) {
        const mountsSchema = z.toJSONSchema(WorkflowAgentRuntimeMountsSchema);
        delete mountsSchema.$schema;
        properties.mounts = mountsSchema;
        withInput.mounts = parsed.mounts;
    }
    if (parsed.memoryDelivery !== undefined) {
        const deliverySchema = z.toJSONSchema(MemoryDeliveryArtifactsSchema);
        delete deliverySchema.$schema;
        properties.memoryDelivery = deliverySchema;
        withInput.memoryDelivery = parsed.memoryDelivery;
    }
    const steps = Object.fromEntries(keys.map((key) => [key, {
        agent: candidates[key], outputSchema,
        when: `\${inputs.agentKey === ${JSON.stringify(key)}}`,
        with: '${inputs.arguments}',
        ...(parsed.llm === undefined ? {} : {llm: parsed.llm}),
        ...(session === undefined ? {} : {session}),
        ...(parsed.mounts === undefined ? {} : {mounts: '${inputs.mounts}'}),
        ...(parsed.memoryDelivery === undefined ? {} : {memoryDelivery: '${inputs.memoryDelivery}'}),
    }]));
    return {
        ...loop,
        ...(integrations === undefined ? {} : {integrations}),
        with: withInput,
        workflow: {
            inputSchema: {type: 'object', additionalProperties: false,
                required: Object.keys(properties),
                properties,
                $defs: WorkflowValueInputSchemaDefinitions,
            },
            outputSchema,
            steps,
            returns: '${workflowIndex(requireNonEmpty(compact(['
                + keys.map((key) => `steps[${JSON.stringify(key)}].output`).join(',')
                + '])), 0)}',
        },
    };
}

function toolCalleeBody(
    contracts: WorkflowLoopCalleeContracts,
    parsed: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    return {
        inputSchema: contracts.inputSchema,
        outputSchema: contracts.outputSchema,
        steps: {
            [WORKFLOW_LOOP_CALLEE_STEP_ID]: {
                tool: parsed.tool,
                with: '${inputs}',
            },
        },
        returns: `\${steps.${WORKFLOW_LOOP_CALLEE_STEP_ID}.output}`,
    };
}

function agentCalleeBody(
    input: LowerWorkflowLoopCalleeInput,
    parsed: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const outputSchema = parsed.outputSchema ?? input.agentDefaultOutputSchema;
    if (outputSchema === undefined) {
        throw new WorkflowLoopCalleeError(
            `${input.field} step at "${input.location}" invokes agent `
            + `"${String(parsed.agent)}" without an outputSchema, and that agent declares no `
            + 'defaults.outputSchema.',
        );
    }
    return {
        inputSchema: parsed.inputSchema,
        outputSchema,
        steps: {
            [WORKFLOW_LOOP_CALLEE_STEP_ID]: {
                agent: parsed.agent,
                outputSchema,
                ...(parsed.llm === undefined ? {} : {llm: parsed.llm}),
                ...(parsed.session === undefined ? {} : {session: parsed.session}),
                with: '${inputs}',
            },
        },
        returns: `\${steps.${WORKFLOW_LOOP_CALLEE_STEP_ID}.output}`,
    };
}
