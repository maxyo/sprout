import {z} from 'zod';
import {IntegrationProviderIdSchema} from '@sprout/sdk';
import {
    ContractIdSchema,
    Sha256DigestSchema,
    stableJson,
    stableSha256,
    WorkflowLiteralNameSchema,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
} from './common';
import {
    materializeDynamicWorkflowDsl,
    materializeWorkflowDsl,
    DynamicWorkflowActionApprovalModesSchema,
    WorkflowActionEffectSchema,
    WorkflowAssistantGuideSchema,
    WorkflowIntegrationAliasMapSchema,
    WorkflowDslSchema,
    WorkflowPartialOutcomeSchema,
    WorkflowReturnsSchema,
    WorkflowAssertionSchema,
    WorkflowStepSchema,
    WorkflowToolIdSchema,
    workflowAssertionMessageExpression,
    type DynamicWorkflowActionApprovalModes,
    type MaterializedDynamicWorkflowDsl,
    type WorkflowActionApprovalModes,
    type WorkflowDsl,
    type WorkflowStep,
} from './dsl';
import {
    resolveDeclaredWorkflowRuntimePolicy,
    WorkflowRuntimeLimitsSchema,
    WorkflowRuntimePolicySchema,
} from './runtime-policy';
import {
    JS_RUNTIME_VERSION,
    analyzeWorkflowExpression,
    analyzeWorkflowCode,
    extractWorkflowExpressions,
    WorkflowExpressionError,
} from './expression';
import {
    checkWorkflowScriptExpression,
    checkWorkflowScriptCode,
    type WorkflowScriptExpressionChecker,
    type WorkflowScriptTypeEnvironmentDescriptor,
} from './workflow-script-type-environment';
import {
    CompiledDynamicWorkflowApprovalManifestSchema,
    WorkflowActionApprovalLevelSchema,
    WorkflowActionPackageRuntimeBindingSchema,
    workflowActionApprovalSatisfies,
    type CompiledDynamicWorkflowApprovalManifest,
    type WorkflowActionPackageRuntimeBinding,
} from './action-admission';

export const COMPILED_WORKFLOW_GRAPH_CONTRACT_ID = 'sprout://contracts/compiled-workflow-graph';
export const COMPILED_WORKFLOW_GRAPH_VERSION = 8 as const;
export const WORKFLOW_SCRIPT_PROGRAM_VERSION = 1 as const;

export const CompiledWorkflowEdgeKindSchema = z.enum(['branch', 'data', 'sequence']);

export const CompiledWorkflowEdgeSchema = z.object({
    from: WorkflowStepIdSchema,
    to: WorkflowStepIdSchema,
    kind: CompiledWorkflowEdgeKindSchema,
}).strict();

export const CompiledWorkflowEffectKindSchema = z.enum([
    'tool_call',
    'model_call',
    'child_workflow',
    'question_wait',
    'external_action',
]);

export const CompiledWorkflowEffectSchema = z.object({
    stepId: WorkflowStepIdSchema,
    kind: CompiledWorkflowEffectKindSchema,
    actionId: z.string().min(1).max(256).nullable(),
    operation: z.string().min(1).max(256).nullable(),
    declaredEffect: WorkflowActionEffectSchema.nullable(),
    childWorkflowName: WorkflowNameSchema.nullable(),
}).strict();

export const CompiledWorkflowActionContractSchema = z.object({
    contractId: ContractIdSchema,
    schemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    effectiveSchemaId: z.string().min(1).max(4096),
}).strict().superRefine((identity, context) => {
    const expected = `${identity.contractId}#sha256=`
        + identity.schemaDigest.slice('sha256:'.length);
    if (identity.effectiveSchemaId !== expected) {
        context.addIssue({
            code: 'custom',
            path: ['effectiveSchemaId'],
            message: 'must match contractId and schemaDigest',
        });
    }
}).strict();

export const CompiledWorkflowToolDescriptorSchema = z.object({
    toolId: WorkflowToolIdSchema,
    effect: z.enum(['read', 'mutation']),
    idempotent: z.boolean(),
    descriptorDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredApproval: WorkflowActionApprovalLevelSchema.nullable(),
    surfaces: z.array(z.enum(['agent', 'workflow'])).min(1).max(2),
    integrationIds: z.array(IntegrationProviderIdSchema).max(32).default([]),
    packageRuntimeBinding: WorkflowActionPackageRuntimeBindingSchema.nullable(),
    input: CompiledWorkflowActionContractSchema,
    inspection: CompiledWorkflowActionContractSchema.nullable(),
    output: CompiledWorkflowActionContractSchema,
}).strict().superRefine((descriptor, context) => {
    if (!descriptor.surfaces.includes('workflow')) {
        context.addIssue({
            code: 'custom',
            path: ['surfaces'],
            message: 'compiled workflow Tool must include the workflow surface',
        });
    }
    if ((descriptor.effect === 'read') !== (descriptor.requiredApproval === null)) {
        context.addIssue({
            code: 'custom',
            path: ['requiredApproval'],
            message: descriptor.effect === 'read'
                ? 'read Tool must not require approval'
                : 'mutation Tool must declare an approval floor',
        });
    }
    if (
        descriptor.packageRuntimeBinding !== null
        && (
            descriptor.packageRuntimeBinding.id !== descriptor.toolId
            || descriptor.packageRuntimeBinding.descriptorDigest !== descriptor.descriptorDigest
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['packageRuntimeBinding'],
            message: 'must bind the exact Tool descriptor',
        });
    }
});

const WorkflowToolExecutionActionRefSchema = z.object({
    actionSetId: z.uuidv4(),
    actionId: z.literal('invoke'),
    toolId: WorkflowToolIdSchema,
    requestDigest: Sha256DigestSchema,
}).strict();

const WorkflowToolExecutionRecoverySchema = z.object({
    authoritativeLookup: z.string().min(1).max(4_096).nullable(),
}).strict();

const WorkflowToolExecutionFailureSchema = z.object({
    code: z.string().trim().min(1).max(128),
    message: z.string().trim().min(1).max(1_500),
}).strict();

export const WorkflowToolExecutionSchema = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('applied'),
        actionRef: WorkflowToolExecutionActionRefSchema,
        failure: z.null().optional(),
        recovery: z.null(),
    }).strict(),
    z.object({
        state: z.literal('not_applied'),
        actionRef: WorkflowToolExecutionActionRefSchema.nullable(),
        failure: WorkflowToolExecutionFailureSchema.optional(),
        recovery: z.null(),
    }).strict(),
    z.object({
        state: z.literal('recovery_required'),
        actionRef: WorkflowToolExecutionActionRefSchema,
        failure: z.null().optional(),
        recovery: WorkflowToolExecutionRecoverySchema,
    }).strict(),
]);

export const CompiledWorkflowNodeSchema = z.object({
    id: WorkflowStepIdSchema,
    ordinal: z.number().int().nonnegative(),
    kind: z.enum([
        'tool',
        'agent',
        'workflow',
        'branch',
        'forEach',
        'repeat',
        'questionSet',
        'value',
        'code',
    ]),
    dependencies: z.array(WorkflowStepIdSchema),
    childWorkflowNames: z.array(WorkflowNameSchema),
    effectKinds: z.array(CompiledWorkflowEffectKindSchema),
    definition: WorkflowStepSchema,
    toolDescriptor: CompiledWorkflowToolDescriptorSchema.optional(),
}).strict();

export const CompiledWorkflowGraphSchema = z.object({
    contractId: z.literal(COMPILED_WORKFLOW_GRAPH_CONTRACT_ID),
    compiledVersion: z.literal(COMPILED_WORKFLOW_GRAPH_VERSION),
    name: WorkflowNameSchema,
    entrypoint: z.boolean(),
    description: z.string().min(1).max(2_000).nullable(),
    goal: z.string().min(1).max(2_000).nullable(),
    assistantGuide: WorkflowAssistantGuideSchema.nullable(),
    integrations: WorkflowIntegrationAliasMapSchema,
    inputSchema: z.string().min(1),
    inputValidator: WorkflowLiteralNameSchema.nullable(),
    preflight: z.object({
        assert: z.array(WorkflowAssertionSchema).default([]),
    }).strict(),
    outputSchema: z.string().min(1),
    definitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    graphDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    dynamicApproval: CompiledDynamicWorkflowApprovalManifestSchema.optional(),
    nodes: z.array(CompiledWorkflowNodeSchema).min(1),
    edges: z.array(CompiledWorkflowEdgeSchema),
    effects: z.array(CompiledWorkflowEffectSchema),
    literalChildWorkflowNames: z.array(WorkflowNameSchema),
    expressionPrograms: z.array(z.object({
        programVersion: z.literal(WORKFLOW_SCRIPT_PROGRAM_VERSION),
        source: z.string().min(4),
        bodyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        jsRuntimeVersion: z.literal(JS_RUNTIME_VERSION),
        zodEnvironmentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        stepReferences: z.array(WorkflowStepIdSchema),
    }).strict()),
    codePrograms: z.array(z.object({
        stepId: WorkflowStepIdSchema,
        programVersion: z.literal(WORKFLOW_SCRIPT_PROGRAM_VERSION),
        bodyDigest: Sha256DigestSchema,
        jsRuntimeVersion: z.literal(JS_RUNTIME_VERSION),
        zodEnvironmentDigest: Sha256DigestSchema,
    }).strict()).default([]),
    limits: WorkflowRuntimeLimitsSchema,
    runtimePolicy: WorkflowRuntimePolicySchema,
    partialOutcome: WorkflowPartialOutcomeSchema.nullable(),
    returns: WorkflowReturnsSchema,
}).strict().superRefine((graph, context) => {
    const dynamicApprovalByStepId = new Map(
        (graph.dynamicApproval?.actionSets ?? []).map((binding) => [
            binding.stepId,
            binding,
        ]),
    );
    for (const [index, node] of graph.nodes.entries()) {
        if (node.kind === 'tool' && node.toolDescriptor === undefined) {
            context.addIssue({
                code: 'custom',
                message: 'Compiled Tool nodes must bind an exact Tool descriptor.',
                path: ['nodes', index, 'toolDescriptor'],
            });
        } else if (node.kind !== 'tool' && node.toolDescriptor !== undefined) {
            context.addIssue({
                code: 'custom',
                message: 'Only Tool nodes may bind a Tool descriptor.',
                path: ['nodes', index, 'toolDescriptor'],
            });
        }
        if (node.kind === 'tool' && 'tool' in node.definition && node.toolDescriptor !== undefined) {
            if (node.definition.outputSchema !== node.toolDescriptor.output.contractId) {
                context.addIssue({
                    code: 'custom',
                    message: 'Compiled Tool nodes must expose the descriptor output contract id.',
                    path: ['nodes', index, 'definition', 'outputSchema'],
                });
            }
            const mutation = node.definition.mutation;
            const isMutationDescriptor = node.toolDescriptor.effect === 'mutation';
            if (isMutationDescriptor !== (mutation !== null)) {
                context.addIssue({
                    code: 'custom',
                    message: isMutationDescriptor
                        ? 'Compiled mutation Tool nodes must declare mutation execution metadata.'
                        : 'Compiled read Tool nodes must not declare mutation execution metadata.',
                    path: ['nodes', index, 'definition', 'mutation'],
                });
            }
            if (mutation !== null) {
                const dynamicApproval = dynamicApprovalByStepId.get(node.id);
                if (dynamicApproval !== undefined) {
                    if (mutation.executionApproval !== dynamicApproval.executionApproval) {
                        context.addIssue({
                            code: 'custom',
                            message: 'Compiled mutation Tool nodes must bind normalized execution '
                                + 'approval directly on the Tool definition.',
                            path: ['nodes', index, 'definition', 'mutation', 'executionApproval'],
                        });
                    }
                } else if (
                    node.toolDescriptor.requiredApproval === null
                    || !workflowActionApprovalSatisfies(
                        mutation.executionApproval,
                        node.toolDescriptor.requiredApproval,
                    )
                ) {
                    context.addIssue({
                        code: 'custom',
                        message: 'Compiled mutation Tool nodes must not declare execution approval '
                            + 'below the immutable Tool floor.',
                        path: ['nodes', index, 'definition', 'mutation'],
                    });
                }
                dynamicApprovalByStepId.delete(node.id);
            }
        }
    }
    for (const stepId of dynamicApprovalByStepId.keys()) {
        context.addIssue({
            code: 'custom',
            message: `Dynamic approval binding references non-action step "${stepId}".`,
            path: ['dynamicApproval', 'actionSets'],
        });
    }
});

export type CompiledWorkflowEdge = z.infer<typeof CompiledWorkflowEdgeSchema>;
export type CompiledWorkflowEffect = z.infer<typeof CompiledWorkflowEffectSchema>;
export type CompiledWorkflowToolDescriptor =
    z.infer<typeof CompiledWorkflowToolDescriptorSchema>;
export type WorkflowToolExecution = z.infer<typeof WorkflowToolExecutionSchema>;
export type CompiledWorkflowNode = z.infer<typeof CompiledWorkflowNodeSchema>;
export type CompiledWorkflowGraph = z.infer<typeof CompiledWorkflowGraphSchema>;

export class WorkflowCompilationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'WorkflowCompilationError';
    }
}

export type WorkflowToolDescriptorRequest = {
    readonly workflowName: string;
    readonly stepId: string;
    readonly toolId: string;
};

export type WorkflowActionDescriptorContract = z.infer<
    typeof CompiledWorkflowActionContractSchema
>;
export type WorkflowResolvedToolDescriptor = {
    readonly effect: 'read' | 'mutation';
    readonly idempotent: boolean;
    readonly surfaces: readonly ('agent' | 'workflow')[];
    readonly integrationIds?: readonly string[];
    readonly descriptorDigest: string;
    readonly requiredApproval?: z.infer<typeof WorkflowActionApprovalLevelSchema> | null;
    readonly packageRuntimeBinding?: WorkflowActionPackageRuntimeBinding | null;
    readonly input: WorkflowActionDescriptorContract;
    readonly inspection?: WorkflowActionDescriptorContract | null;
    readonly output: WorkflowActionDescriptorContract;
};

export type WorkflowExpressionProgramEnvironmentRequest = Readonly<{
    workflowName: string;
    inputSchema: string;
    outputSchema: string;
    nodes: readonly CompiledWorkflowNode[];
    expressionPrograms: readonly Readonly<{
        source: string;
        stepReferences: readonly string[];
    }>[];
}>;

/** Identifies steps whose handled outcome can have a null output. */
export function isHandledMutationNode(node: CompiledWorkflowNode): boolean {
    if ('questionSet' in node.definition && node.definition.questionSet.onTimeout === 'return') return true;
    if ('onFailure' in node.definition && node.definition.onFailure === 'return') return true;
    if (node.kind !== 'tool' || node.toolDescriptor?.effect !== 'mutation') return false;
    const definition = node.definition as Readonly<{
        mutation?: Readonly<{onFailure?: 'fail' | 'return'}>;
    }>;
    return definition.mutation?.onFailure === 'return';
}

/**
 * What one integration-aware callable of a step needs bound.
 *
 * Tool steps answer this from their own descriptor; agents and child workflows
 * are resolved by the catalog or dynamic compiler, which own those registries.
 */
export type WorkflowIntegrationRequirementRequest =
    | Readonly<{
        kind: 'agent';
        workflowName: string;
        stepId: string;
        agentName: string;
    }>
    | Readonly<{
        kind: 'child';
        workflowName: string;
        stepId: string;
        childWorkflowName: string;
    }>;

/**
 * Binding key to required provider: the provider id itself for Tools and
 * agents, the child alias for a child workflow.
 */
export type WorkflowIntegrationRequirements = Readonly<Record<string, string>>;

export type WorkflowCompilationOptions = {
    readonly resolveToolDescriptor?: (
        request: WorkflowToolDescriptorRequest,
    ) => WorkflowResolvedToolDescriptor | undefined;
    readonly resolveIntegrationRequirements?: (
        request: WorkflowIntegrationRequirementRequest,
    ) => WorkflowIntegrationRequirements;
    readonly resolveZodEnvironment?: (
        request: WorkflowExpressionProgramEnvironmentRequest,
    ) => WorkflowScriptTypeEnvironmentDescriptor;
    readonly checkWorkflowExpression?: WorkflowScriptExpressionChecker;
    readonly deferExpressionTypeCheckingToContractValidation?: boolean;
};

type WorkflowCompilationApprovalContext =
    | Readonly<{
        source: 'catalog-v1';
        actionApprovalModes: WorkflowActionApprovalModes;
    }>
    | Readonly<{
        source: 'dynamic-v1';
        actionApprovalModes: DynamicWorkflowActionApprovalModes;
    }>;

type ResolvedToolStep = Readonly<{
    descriptor: CompiledWorkflowToolDescriptor;
}>;

type WorkflowCompilationStep = WorkflowDsl['steps'][number] | WorkflowStep;

export function compileWorkflowDsl(
    input: unknown,
    options: WorkflowCompilationOptions = {},
): CompiledWorkflowGraph {
    const materialized = materializeWorkflowDsl(input);
    return compileParsedWorkflowDsl(
        materialized.workflow,
        options,
        materialized.actionApprovalModes,
    );
}

export function compileDynamicWorkflowDsl(
    input: unknown,
    options: WorkflowCompilationOptions = {},
): CompiledWorkflowGraph {
    return compileParsedDynamicWorkflowDsl(
        materializeDynamicWorkflowDsl(input),
        options,
    );
}

export function compileParsedWorkflowDsl(
    workflow: WorkflowDsl,
    options: WorkflowCompilationOptions = {},
    actionApprovalModes: WorkflowActionApprovalModes = {},
): CompiledWorkflowGraph {
    return compileParsedWorkflowDslWithApprovalContext(
        workflow,
        options,
        {source: 'catalog-v1', actionApprovalModes},
    );
}

export function compileParsedDynamicWorkflowDsl(
    input: Pick<MaterializedDynamicWorkflowDsl, 'workflow' | 'actionApprovalModes'>,
    options: WorkflowCompilationOptions = {},
): CompiledWorkflowGraph {
    return compileParsedWorkflowDslWithApprovalContext(
        input.workflow,
        options,
        {
            source: 'dynamic-v1',
            actionApprovalModes: DynamicWorkflowActionApprovalModesSchema.parse(
                input.actionApprovalModes,
            ),
        },
    );
}

function compileParsedWorkflowDslWithApprovalContext(
    workflow: WorkflowDsl,
    options: WorkflowCompilationOptions,
    approvalContext: WorkflowCompilationApprovalContext,
): CompiledWorkflowGraph {
    const declared = WorkflowDslSchema.parse(workflow);
    const toolSteps = new Map<string, ResolvedToolStep>();
    for (const step of declared.steps) {
        if (!('tool' in step)) continue;
        toolSteps.set(step.id, resolveToolStep(declared.name, step, options));
    }
    const parsed = bindWorkflowIntegrationAliases(declared, toolSteps, options);
    const hasInheritedApproval = Object.values(approvalContext.actionApprovalModes)
        .includes('inherited');
    const dynamicApproval = approvalContext.source === 'dynamic-v1' || hasInheritedApproval
        ? compileApprovalManifest(
            parsed,
            toolSteps,
            approvalContext.actionApprovalModes,
            approvalContext.source,
        )
        : undefined;
    const runtimePolicy = resolveDeclaredWorkflowRuntimePolicy(parsed.runtimePolicy);
    if (runtimePolicy.exhaustion === 'partial_if_supported'
        && parsed.partialOutcome === undefined) {
        throw new WorkflowCompilationError(
            'Effective partial_if_supported exhaustion policy requires partialOutcome.',
        );
    }
    const stepIds = new Set(parsed.steps.map((step) => step.id));
    const edges: CompiledWorkflowEdge[] = [];
    const effects: CompiledWorkflowEffect[] = [];
    const nodes: CompiledWorkflowNode[] = [];
    const literalChildWorkflowNames = new Set<string>();

    for (const [ordinal, step] of parsed.steps.entries()) {
        const dataDependencies = collectStepReferences(
            step,
            `step "${step.id}"`,
            `$.steps[${ordinal}]`,
        );
        const sequenceDependencies = new Set(step.after ?? []);
        const dependencies = new Set([...dataDependencies, ...sequenceDependencies]);
        for (const dependency of dataDependencies) {
            assertKnownStep(dependency, stepIds, `step "${step.id}"`);
            edges.push({from: dependency, to: step.id, kind: 'data'});
        }
        for (const dependency of sequenceDependencies) {
            assertKnownStep(dependency, stepIds, `step "${step.id}" after`);
            edges.push({from: dependency, to: step.id, kind: 'sequence'});
        }

        const childWorkflowNames = collectChildWorkflowNames(step);
        for (const childWorkflowName of childWorkflowNames) {
            literalChildWorkflowNames.add(childWorkflowName);
        }
        for (const targetStepId of collectBranchStepTargets(step)) {
            assertKnownStep(targetStepId, stepIds, `branch "${step.id}"`);
            edges.push({from: step.id, to: targetStepId, kind: 'branch'});
        }

        if ('forEach' in step) {
            if (exceedsRuntimeLimit(step.forEach.maxItems, runtimePolicy.limits.selectedItems)) {
                throw new WorkflowCompilationError(
                    `forEach step "${step.id}" maxItems exceeds effective selectedItems limit.`,
                );
            }
            if (exceedsRuntimeLimit(step.forEach.maxItems, runtimePolicy.limits.loopIterations)) {
                throw new WorkflowCompilationError(
                    `forEach step "${step.id}" maxItems exceeds effective loopIterations limit.`,
                );
            }
            if (exceedsRuntimeLimit(step.forEach.maxConcurrency, runtimePolicy.limits.parallelSteps)) {
                throw new WorkflowCompilationError(
                    `forEach step "${step.id}" maxConcurrency exceeds effective parallelSteps limit.`,
                );
            }
        }
        if ('repeat' in step && exceedsRuntimeLimit(
            step.repeat.maxIterations,
            runtimePolicy.limits.loopIterations,
        )) {
            throw new WorkflowCompilationError(
                `repeat step "${step.id}" maxIterations exceeds effective loopIterations limit.`,
            );
        }

        const resolvedTool = toolSteps.get(step.id);
        const stepEffects = collectEffects(step, resolvedTool);
        const definition = compileStepDefinition(
            step,
            resolvedTool,
            dynamicApproval?.actionSets.find(({stepId}) => stepId === step.id),
        );
        const effectKinds = [...new Set(stepEffects.map((effect) => effect.kind))].sort();
        if (
            definition.report === 'internal'
            && effectKinds.some((kind) => kind !== 'tool_call')
        ) {
            throw new WorkflowCompilationError(
                `Step "${step.id}" cannot use report: internal because it has runtime effects.`,
            );
        }
        effects.push(...stepEffects);
        nodes.push({
            id: step.id,
            ordinal,
            kind: workflowStepKind(step),
            dependencies: [...dependencies].sort(),
            childWorkflowNames: [...childWorkflowNames].sort(),
            effectKinds,
            definition,
            ...(resolvedTool === undefined ? {} : {toolDescriptor: resolvedTool.descriptor}),
        });
    }

    for (const reference of collectValueReferences(parsed.returns, 'returns', '$.returns')) {
        assertKnownStep(reference, stepIds, 'returns');
    }

    const normalizedEdges = deduplicateEdges(edges);
    assertAcyclic(stepIds, normalizedEdges);
    const definitionDigest = dynamicApproval === undefined
        ? stableSha256(parsed)
        : stableSha256({
            source: dynamicApproval.source,
            workflow: parsed,
            actionApprovalModes: dynamicApproval.actionSets.map(({stepId, mode}) => ({
                stepId,
                mode,
            })),
        });
    const expressionProgramDrafts = collectExpressionAnalyses(parsed).map((analysis) => {
        return {
            programVersion: WORKFLOW_SCRIPT_PROGRAM_VERSION,
            source: analysis.source,
            bodyDigest: analysis.bodyDigest,
            jsRuntimeVersion: JS_RUNTIME_VERSION,
            stepReferences: analysis.stepReferences,
        };
    });
    const environmentRequest = {
        workflowName: parsed.name,
        inputSchema: parsed.inputSchema,
        outputSchema: parsed.outputSchema,
        nodes,
        expressionPrograms: expressionProgramDrafts,
    };
    const codeNodes = nodes.filter((node) => 'code' in node.definition);
    for (const node of codeNodes) {
        if ('code' in node.definition) analyzeWorkflowCode(node.definition.code);
    }
    const hasPrograms = expressionProgramDrafts.length > 0 || codeNodes.length > 0;
    const zodEnvironment = !hasPrograms
        ? undefined
        : options.resolveZodEnvironment?.(environmentRequest);
    if (hasPrograms && zodEnvironment === undefined) {
        throw new WorkflowCompilationError(
            `Workflow "${parsed.name}" has JavaScript programs but no exact Zod type environment.`,
        );
    }
    if (zodEnvironment !== undefined && (
        options.deferExpressionTypeCheckingToContractValidation !== true
        || options.checkWorkflowExpression !== undefined
    )) {
        const checker = options.checkWorkflowExpression ?? checkWorkflowScriptExpression;
        for (const program of expressionProgramDrafts) {
            try {
                checker(program.source, zodEnvironment);
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new WorkflowCompilationError(
                    `JavaScript expression ${JSON.stringify(program.source)} failed exact Zod type `
                    + `checking: ${detail}`,
                );
            }
        }
        for (const node of codeNodes) {
            if (!('code' in node.definition)) continue;
            const inputExpression = workflowInputTypeExpression(node.definition.with ?? {});
            const outputSchema = node.definition.outputSchema;
            const outputType = zodEnvironment.contractBindings.find(
                (binding) => binding.contractId === outputSchema,
            )?.scriptType;
            checkWorkflowScriptCode(node.definition.code, zodEnvironment, outputType, inputExpression);
        }
    }
    const expressionPrograms = expressionProgramDrafts.map((program) => ({
        ...program,
        zodEnvironmentDigest: zodEnvironment?.digest ?? stableSha256({}),
    }));
    const codePrograms = codeNodes.map((node) => ({
        stepId: node.id,
        programVersion: WORKFLOW_SCRIPT_PROGRAM_VERSION,
        bodyDigest: stableSha256('code' in node.definition ? node.definition.code : ''),
        jsRuntimeVersion: JS_RUNTIME_VERSION,
        zodEnvironmentDigest: zodEnvironment?.digest ?? stableSha256({}),
    }));
    const graphBody = {
        contractId: COMPILED_WORKFLOW_GRAPH_CONTRACT_ID,
        compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
        name: parsed.name,
        entrypoint: parsed.entrypoint,
        description: parsed.description ?? null,
        goal: parsed.goal ?? null,
        assistantGuide: parsed.assistantGuide ?? null,
        integrations: parsed.integrations,
        inputSchema: parsed.inputSchema,
        inputValidator: parsed.inputValidator ?? null,
        preflight: parsed.preflight ?? {assert: []},
        outputSchema: parsed.outputSchema,
        definitionDigest,
        ...(dynamicApproval === undefined ? {} : {dynamicApproval}),
        nodes,
        edges: normalizedEdges,
        effects: sortEffects(effects),
        literalChildWorkflowNames: [...literalChildWorkflowNames].sort(),
        expressionPrograms,
        codePrograms,
        limits: runtimePolicy.limits,
        runtimePolicy,
        partialOutcome: parsed.partialOutcome ?? null,
        returns: parsed.returns,
    };
    const graphDigest = stableSha256(graphBody);
    return CompiledWorkflowGraphSchema.parse({...graphBody, graphDigest});
}

function compileApprovalManifest(
    workflow: WorkflowDsl,
    toolSteps: ReadonlyMap<string, ResolvedToolStep>,
    actionApprovalModes: WorkflowActionApprovalModes,
    source: 'catalog-v1' | 'dynamic-v1',
): CompiledDynamicWorkflowApprovalManifest {
    const actionSteps = workflow.steps.filter((step) =>
        'tool' in step && toolSteps.get(step.id)?.descriptor.effect === 'mutation'
    );
    const actionStepIds = new Set(actionSteps.map(({id}) => id));
    for (const stepId of Object.keys(actionApprovalModes)) {
        if (actionStepIds.has(stepId)) continue;
        throw new WorkflowCompilationError(
            `Dynamic approval mode references non-action step "${stepId}".`,
        );
    }
    const actionSets = actionSteps.map((step) => {
        const mode = actionApprovalModes[step.id];
        if (mode === undefined) {
            if (source === 'catalog-v1') {
                const descriptor = toolSteps.get(step.id)?.descriptor;
                if (descriptor?.requiredApproval === null || descriptor === undefined) {
                    throw new WorkflowCompilationError(
                        `Mutation Tool step "${step.id}" has no approval floor.`,
                    );
                }
                return {
                    stepId: step.id,
                    mode: descriptor.requiredApproval,
                    executionApproval: descriptor.requiredApproval,
                };
            }
            throw new WorkflowCompilationError(
                `Dynamic mutation Tool step "${step.id}" has no approval mode.`,
            );
        }
        const executionApproval = mode === 'inherited' ? 'none' : mode;
        return {stepId: step.id, mode, executionApproval};
    });
    return CompiledDynamicWorkflowApprovalManifestSchema.parse({
        source,
        actionSets,
    });
}

export function isCurrentCompiledWorkflowGraph(
    graph: Readonly<{compiledVersion: unknown}>,
): boolean {
    return graph.compiledVersion === COMPILED_WORKFLOW_GRAPH_VERSION;
}

export function isCompiledWorkflowEntrypoint(
    graph: Pick<CompiledWorkflowGraph, 'entrypoint'>,
): boolean {
    return graph.entrypoint;
}

type WorkflowCompilationBranchStep = Extract<
    WorkflowDsl['steps'][number],
    Readonly<{branch: unknown}>
>;

type WorkflowCompilationBranchTarget =
    WorkflowCompilationBranchStep['branch']['cases'][number]['target'];

/**
 * Fills in the integration mapping every step that omitted one.
 *
 * A step that declares `integrations` keeps its exact authored mapping. A step
 * that omits it binds each required provider to the single workflow alias that
 * declares that provider; zero or several candidates are a compilation error,
 * because guessing there is exactly what the explicit mapping exists to avoid.
 */
function bindWorkflowIntegrationAliases(
    workflow: WorkflowDsl,
    toolSteps: ReadonlyMap<string, ResolvedToolStep>,
    options: WorkflowCompilationOptions,
): WorkflowDsl {
    const aliasesByProvider = new Map<string, string[]>();
    for (const [alias, provider] of Object.entries(workflow.integrations)) {
        aliasesByProvider.set(provider, [...(aliasesByProvider.get(provider) ?? []), alias]);
    }
    const bind = (
        requirements: WorkflowIntegrationRequirements,
        location: string,
    ): Record<string, string> | undefined => {
        const required = Object.entries(requirements)
            .sort(([left], [right]) => left.localeCompare(right));
        if (required.length === 0) return undefined;
        const mapping: Record<string, string> = {};
        for (const [key, provider] of required) {
            const candidates = [...(aliasesByProvider.get(provider) ?? [])].sort();
            if (candidates.length === 1) {
                mapping[key] = candidates[0];
                continue;
            }
            throw new WorkflowCompilationError(
                candidates.length === 0
                    ? `Workflow "${workflow.name}" ${location} needs integration provider `
                        + `"${provider}", which no workflow alias declares. Declare an alias `
                        + 'for it in the workflow "integrations" map.'
                    : `Workflow "${workflow.name}" ${location} needs integration provider `
                        + `"${provider}", which matches workflow aliases `
                        + `[${candidates.join(', ')}]. Bind it in the step "integrations" map.`,
            );
        }
        return mapping;
    };
    const toolRequirements = (stepId: string): WorkflowIntegrationRequirements =>
        Object.fromEntries((toolSteps.get(stepId)?.descriptor.integrationIds ?? [])
            .map((provider) => [provider, provider]));
    const agentRequirements = (
        stepId: string,
        agentName: string,
    ): WorkflowIntegrationRequirements => options.resolveIntegrationRequirements?.({
        kind: 'agent',
        workflowName: workflow.name,
        stepId,
        agentName,
    }) ?? {};
    const childRequirements = (
        stepId: string,
        childWorkflowName: string,
    ): WorkflowIntegrationRequirements => options.resolveIntegrationRequirements?.({
        kind: 'child',
        workflowName: workflow.name,
        stepId,
        childWorkflowName,
    }) ?? {};
    const steps = workflow.steps.map((step) => {
        if ('tool' in step) {
            if (step.integrations !== undefined) return step;
            const mapping = bind(toolRequirements(step.id), `Tool step "${step.id}"`);
            return mapping === undefined ? step : {...step, integrations: mapping};
        }
        if ('agent' in step) {
            if (step.integrations !== undefined) return step;
            const mapping = bind(
                agentRequirements(step.id, step.agent),
                `agent step "${step.id}"`,
            );
            return mapping === undefined ? step : {...step, integrations: mapping};
        }
        if ('workflow' in step) {
            if (step.integrations !== undefined) return step;
            const mapping = bind(
                childRequirements(step.id, step.workflow),
                `child step "${step.id}"`,
            );
            return mapping === undefined ? step : {...step, integrations: mapping};
        }
        if ('forEach' in step) {
            if (step.forEach.integrations !== undefined) return step;
            if (!('workflow' in step.forEach)) return step;
            const mapping = bind(
                childRequirements(step.id, step.forEach.workflow),
                `forEach step "${step.id}"`,
            );
            return mapping === undefined
                ? step
                : {...step, forEach: {...step.forEach, integrations: mapping}};
        }
        if ('repeat' in step) {
            if (step.repeat.integrations !== undefined) return step;
            if (!('workflow' in step.repeat)) return step;
            const mapping = bind(
                childRequirements(step.id, step.repeat.workflow),
                `repeat step "${step.id}"`,
            );
            return mapping === undefined
                ? step
                : {...step, repeat: {...step.repeat, integrations: mapping}};
        }
        if (!('branch' in step)) return step;
        const bindTarget = (target: WorkflowCompilationBranchTarget) => {
            if (!('workflow' in target) || target.integrations !== undefined) return target;
            const mapping = bind(
                childRequirements(step.id, target.workflow),
                `branch step "${step.id}" target workflow "${target.workflow}"`,
            );
            return mapping === undefined ? target : {...target, integrations: mapping};
        };
        return {
            ...step,
            branch: {
                ...step.branch,
                cases: step.branch.cases.map((branchCase) => ({
                    ...branchCase,
                    target: bindTarget(branchCase.target),
                })),
                ...(step.branch.default === undefined
                    ? {}
                    : {default: bindTarget(step.branch.default)}),
            },
        };
    });
    return {...workflow, steps};
}

function compileStepDefinition(
    step: WorkflowDsl['steps'][number],
    resolvedTool: ResolvedToolStep | undefined,
    dynamicApprovalBinding?: Readonly<{
        executionApproval: z.infer<typeof WorkflowActionApprovalLevelSchema>;
    }>,
): WorkflowStep {
    if (!('tool' in step)) return step;
    if (resolvedTool === undefined) {
        throw new WorkflowCompilationError(
            `Tool step "${step.id}" has no exact descriptor for "${step.tool}".`,
        );
    }
    if (resolvedTool.descriptor.effect === 'read') {
        if (step.approval !== undefined) {
            throw new WorkflowCompilationError(
                `Read Tool step "${step.id}" must not declare approval.`,
            );
        }
        return WorkflowStepSchema.parse({
            id: step.id,
            tool: step.tool,
            ...(step.after === undefined ? {} : {after: step.after}),
            ...(step.when === undefined ? {} : {when: step.when}),
            ...(step.assert === undefined ? {} : {assert: step.assert}),
            ...(step.with === undefined ? {} : {with: step.with}),
            ...(step.integrations === undefined ? {} : {integrations: step.integrations}),
            report: step.report,
            outputSchema: resolvedTool.descriptor.output.contractId,
            mutation: null,
            onFailure: step.onFailure,
        });
    }
    const requiredApproval = resolvedTool.descriptor.requiredApproval;
    if (requiredApproval === null) {
        throw new WorkflowCompilationError(
            `Mutation Tool step "${step.id}" has no approval floor.`,
        );
    }
    if (
        step.approval !== undefined
        && step.approval !== 'inherited'
        && !workflowActionApprovalSatisfies(step.approval, requiredApproval)
    ) {
        throw new WorkflowCompilationError(
            `Tool step "${step.id}" declares approval "${step.approval}" below required `
            + `floor "${requiredApproval}" for "${step.tool}".`,
        );
    }
    const executionApproval = dynamicApprovalBinding?.executionApproval
        ?? (
            step.approval === undefined
                ? requiredApproval
                : step.approval === 'inherited'
                    ? 'none'
                    : step.approval
        );
    return WorkflowStepSchema.parse({
        id: step.id,
        tool: step.tool,
        ...(step.after === undefined ? {} : {after: step.after}),
        ...(step.when === undefined ? {} : {when: step.when}),
        ...(step.assert === undefined ? {} : {assert: step.assert}),
        ...(step.with === undefined ? {} : {with: step.with}),
        ...(step.integrations === undefined ? {} : {integrations: step.integrations}),
        report: step.report,
        outputSchema: resolvedTool.descriptor.output.contractId,
        mutation: {
            actionId: 'invoke',
            executionApproval,
            onFailure: step.onFailure,
            maxApprovalSetStages: 1,
            maxKnownContinuationAttemptsPerStage: 1,
        },
    });
}

function resolveToolStep(
    workflowName: string,
    step: Extract<WorkflowDsl['steps'][number], {tool: string}>,
    options: WorkflowCompilationOptions,
): ResolvedToolStep {
    const resolved = options.resolveToolDescriptor?.({
        workflowName,
        stepId: step.id,
        toolId: step.tool,
    });
    if (resolved === undefined) {
        throw new WorkflowCompilationError(
            `Tool step "${step.id}" requires an available workflow Tool "${step.tool}".`,
        );
    }
    const requiredApproval = resolved.effect === 'mutation'
        ? resolved.requiredApproval ?? null
        : null;
    const parsed = CompiledWorkflowToolDescriptorSchema.safeParse({
        toolId: step.tool,
        effect: resolved.effect,
        idempotent: resolved.idempotent,
        descriptorDigest: resolved.descriptorDigest,
        requiredApproval,
        surfaces: resolved.surfaces,
        integrationIds: resolved.integrationIds ?? [],
        packageRuntimeBinding: resolved.packageRuntimeBinding ?? null,
        input: resolved.input,
        inspection: resolved.inspection ?? null,
        output: resolved.output,
    });
    if (!parsed.success) {
        const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
        throw new WorkflowCompilationError(
            `Tool step "${step.id}" descriptor for "${step.tool}" is invalid: ${detail}`,
        );
    }
    return {
        descriptor: parsed.data,
    };
}

function collectExpressionAnalyses(
    workflow: WorkflowDsl,
): readonly ReturnType<typeof analyzeWorkflowExpression>[] {
    const expressions = new Map<string, ReturnType<typeof analyzeWorkflowExpression>>();
    visitWorkflowExpressionStrings(workflow, (text) => {
        for (const source of extractWorkflowExpressions(text)) {
            expressions.set(source, analyzeWorkflowExpression(source));
        }
    });
    return [...expressions.values()].sort((left, right) =>
        left.source.localeCompare(right.source)
    );
}

function workflowStepKind(step: WorkflowCompilationStep): CompiledWorkflowNode['kind'] {
    if ('tool' in step) return 'tool';
    if ('agent' in step) return 'agent';
    if ('workflow' in step) return 'workflow';
    if ('branch' in step) return 'branch';
    if ('forEach' in step) return 'forEach';
    if ('repeat' in step) return 'repeat';
    if ('questionSet' in step) return 'questionSet';
    if ('code' in step) return 'code';
    return 'value';
}

function collectChildWorkflowNames(step: WorkflowCompilationStep): Set<string> {
    const names = new Set<string>();
    if ('workflow' in step) names.add(step.workflow);
    if ('forEach' in step) names.add(step.forEach.workflow);
    if ('repeat' in step) names.add(step.repeat.workflow);
    if ('branch' in step) {
        for (const branchCase of step.branch.cases) {
            if ('workflow' in branchCase.target) names.add(branchCase.target.workflow);
        }
        if (step.branch.default !== undefined && 'workflow' in step.branch.default) {
            names.add(step.branch.default.workflow);
        }
    }
    return names;
}

function collectBranchStepTargets(step: WorkflowCompilationStep): Set<string> {
    const targets = new Set<string>();
    if (!('branch' in step)) return targets;
    for (const branchCase of step.branch.cases) {
        if ('step' in branchCase.target) targets.add(branchCase.target.step);
    }
    if (step.branch.default !== undefined && 'step' in step.branch.default) {
        targets.add(step.branch.default.step);
    }
    return targets;
}

function collectEffects(
    step: WorkflowCompilationStep,
    resolvedTool: ResolvedToolStep | undefined,
): CompiledWorkflowEffect[] {
    const effects: CompiledWorkflowEffect[] = [];
    if ('tool' in step && resolvedTool?.descriptor.effect === 'read') {
        effects.push(effect(step.id, 'tool_call', {operation: step.tool}));
    } else if ('tool' in step && resolvedTool?.descriptor.effect === 'mutation') {
        effects.push(effect(step.id, 'external_action', {
            actionId: 'invoke',
            operation: step.tool,
            declaredEffect: 'external_mutation',
        }));
    }
    if ('agent' in step) return [...effects, effect(step.id, 'model_call')];
    if ('workflow' in step) {
        return [
            ...effects,
            effect(step.id, 'child_workflow', {childWorkflowName: step.workflow}),
        ];
    }
    if ('forEach' in step) {
        return [
            ...effects,
            effect(step.id, 'child_workflow', {childWorkflowName: step.forEach.workflow}),
        ];
    }
    if ('repeat' in step) {
        return [
            ...effects,
            effect(step.id, 'child_workflow', {childWorkflowName: step.repeat.workflow}),
        ];
    }
    if ('questionSet' in step) return [...effects, effect(step.id, 'question_wait')];
    if ('branch' in step) {
        for (const childWorkflowName of collectChildWorkflowNames(step)) {
            effects.push(effect(step.id, 'child_workflow', {childWorkflowName}));
        }
        return effects;
    }
    return effects;
}

function effect(
    stepId: string,
    kind: CompiledWorkflowEffect['kind'],
    optional: Partial<Pick<
        CompiledWorkflowEffect,
        'actionId' | 'operation' | 'declaredEffect' | 'childWorkflowName'
    >> = {},
): CompiledWorkflowEffect {
    return {
        stepId,
        kind,
        actionId: optional.actionId ?? null,
        operation: optional.operation ?? null,
        declaredEffect: optional.declaredEffect ?? null,
        childWorkflowName: optional.childWorkflowName ?? null,
    };
}

function collectStepReferences(
    step: WorkflowCompilationStep,
    source: string,
    fieldPath: string,
): Set<string> {
    return collectReferences(source, (visitString) => {
        visitStepExpressionStrings(step, fieldPath, visitString);
    });
}

function collectValueReferences(
    value: unknown,
    source: string,
    fieldPath: string,
): Set<string> {
    return collectReferences(source, (visitString) => {
        visitValue(value, fieldPath, visitString);
    });
}

function collectReferences(
    source: string,
    visitExpressions: (
        visitString: (value: string, fieldPath: string) => void,
    ) => void,
): Set<string> {
    const references = new Set<string>();
    visitExpressions((text, valuePath) => {
        try {
            for (const expression of extractWorkflowExpressions(text)) {
                for (const stepId of analyzeWorkflowExpression(expression).stepReferences) {
                    references.add(stepId);
                }
            }
        } catch (error) {
            if (error instanceof WorkflowExpressionError) {
                throw new WorkflowCompilationError(
                    `${source}, field "${valuePath}": ${error.message}`,
                );
            }
            throw error;
        }
    });
    return references;
}

function visitWorkflowExpressionStrings(
    workflow: WorkflowDsl,
    visitString: (value: string, fieldPath: string) => void,
): void {
    for (const [index, assertion] of (workflow.preflight?.assert ?? []).entries()) {
        visitValue(assertion.items, `$.preflight.assert[${index}].items`, visitString);
        const message = workflowAssertionMessageExpression(assertion.message);
        if (message !== null) {
            visitString(message, `$.preflight.assert[${index}].message`);
        }
    }
    workflow.steps.forEach((step, index) => {
        visitStepExpressionStrings(step, `$.steps[${index}]`, visitString);
    });
    visitValue(workflow.returns, '$.returns', visitString);
}

function visitStepExpressionStrings(
    step: WorkflowCompilationStep,
    fieldPath: string,
    visitString: (value: string, fieldPath: string) => void,
): void {
    if (step.when !== undefined) visitString(step.when, `${fieldPath}.when`);
    for (const [index, assertion] of (step.assert ?? []).entries()) {
        visitValue(assertion.items, `${fieldPath}.assert[${index}].items`, visitString);
        const message = workflowAssertionMessageExpression(assertion.message);
        if (message !== null) {
            visitString(message, `${fieldPath}.assert[${index}].message`);
        }
    }

    if ('agent' in step) {
        visitDataTransferExpressionStrings(step, fieldPath, visitString);
        if (step.mounts !== undefined) {
            visitString(step.mounts, `${fieldPath}.mounts`);
        }
        if (step.memoryDelivery !== undefined) visitString(step.memoryDelivery, `${fieldPath}.memoryDelivery`);
        const session = step.session;
        if (
            session !== undefined
            && 'strategy' in session
        ) {
            visitValue(session.bindTo, `${fieldPath}.session.bindTo`, visitString);
            if (session.strategy === 'fork') {
                visitString(session.from, `${fieldPath}.session.from`);
            }
        }
        return;
    }
    if ('tool' in step || 'workflow' in step || 'code' in step) {
        visitDataTransferExpressionStrings(step, fieldPath, visitString);
        return;
    }
    if ('branch' in step) {
        visitString(step.branch.value, `${fieldPath}.branch.value`);
        for (const [index, branchCase] of step.branch.cases.entries()) {
            if ('workflow' in branchCase.target) {
                visitDataTransferExpressionStrings(
                    branchCase.target,
                    `${fieldPath}.branch.cases[${index}].target`,
                    visitString,
                );
            }
        }
        if (step.branch.default !== undefined && 'workflow' in step.branch.default) {
            visitDataTransferExpressionStrings(
                step.branch.default,
                `${fieldPath}.branch.default`,
                visitString,
            );
        }
        return;
    }
    if ('forEach' in step) {
        visitString(step.forEach.items, `${fieldPath}.forEach.items`);
        visitString(step.forEach.key, `${fieldPath}.forEach.key`);
        visitDataTransferExpressionStrings(step.forEach, `${fieldPath}.forEach`, visitString);
        return;
    }
    if ('repeat' in step) {
        visitValue(step.repeat.initial, `${fieldPath}.repeat.initial`, visitString);
        visitString(step.repeat.until, `${fieldPath}.repeat.until`);
        visitDataTransferExpressionStrings(step.repeat, `${fieldPath}.repeat`, visitString);
        return;
    }
    if ('questionSet' in step) {
        const questionSetPath = `${fieldPath}.questionSet`;
        if (step.questionSet.when !== undefined) {
            visitString(step.questionSet.when, `${questionSetPath}.when`);
        }
        visitValue(step.questionSet.idempotencyKey, `${questionSetPath}.idempotencyKey`, visitString);
        if (typeof step.questionSet.responders === 'string') {
            visitString(step.questionSet.responders, `${questionSetPath}.responders`);
        }
        visitValue(step.questionSet.questions, `${questionSetPath}.questions`, visitString);
        return;
    }
    if ('value' in step) {
        visitValue(step.value, `${fieldPath}.value`, visitString);
        return;
    }
    for (const [index, row] of step.select.entries()) {
        const rowPath = `${fieldPath}.select[${index}]`;
        if (row.when !== undefined) visitString(row.when, `${rowPath}.when`);
        visitValue(row.value, `${rowPath}.value`, visitString);
    }
}

function visitDataTransferExpressionStrings(
    transfer: Readonly<{
        with?: unknown;
    }>,
    fieldPath: string,
    visitString: (value: string, fieldPath: string) => void,
): void {
    if (transfer.with !== undefined) {
        visitValue(transfer.with, `${fieldPath}.with`, visitString);
    }
}

function visitValue(
    value: unknown,
    fieldPath: string,
    visitString: (value: string, fieldPath: string) => void,
): void {
    if (typeof value === 'string') {
        visitString(value, fieldPath);
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((nested, index) => {
            visitValue(nested, `${fieldPath}[${index}]`, visitString);
        });
        return;
    }
    if (typeof value === 'object' && value !== null) {
        for (const [name, nested] of Object.entries(value)) {
            visitValue(nested, propertyPath(fieldPath, name), visitString);
        }
    }
}

function propertyPath(base: string, property: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(property)
        ? `${base}.${property}`
        : `${base}[${JSON.stringify(property)}]`;
}

function workflowInputTypeExpression(value: unknown): string {
    if (typeof value === 'string') {
        const expressions = extractWorkflowExpressions(value);
        if (expressions.length === 1 && expressions[0] === value.trim()) {
            return `(${analyzeWorkflowExpression(expressions[0]).body})`;
        }
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(workflowInputTypeExpression).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        return `{${Object.entries(value).map(([key, nested]) =>
            `${JSON.stringify(key)}: ${workflowInputTypeExpression(nested)}`).join(',')}}`;
    }
    return value === undefined ? 'undefined' : JSON.stringify(value);
}

function assertKnownStep(reference: string, stepIds: ReadonlySet<string>, source: string): void {
    if (!stepIds.has(reference)) {
        throw new WorkflowCompilationError(`${source} references unknown step "${reference}".`);
    }
}

function exceedsRuntimeLimit(value: number, limit: number): boolean {
    return limit !== 0 && value > limit;
}

function deduplicateEdges(edges: readonly CompiledWorkflowEdge[]): CompiledWorkflowEdge[] {
    const unique = new Map<string, CompiledWorkflowEdge>();
    for (const edge of edges) unique.set(stableJson(edge), edge);
    return [...unique.values()].sort((left, right) =>
        left.from.localeCompare(right.from)
        || left.to.localeCompare(right.to)
        || left.kind.localeCompare(right.kind)
    );
}

function sortEffects(effects: readonly CompiledWorkflowEffect[]): CompiledWorkflowEffect[] {
    return [...effects].sort((left, right) =>
        left.stepId.localeCompare(right.stepId)
        || left.kind.localeCompare(right.kind)
        || (left.actionId ?? '').localeCompare(right.actionId ?? '')
        || (left.childWorkflowName ?? '').localeCompare(right.childWorkflowName ?? '')
    );
}

function assertAcyclic(
    stepIds: ReadonlySet<string>,
    edges: readonly CompiledWorkflowEdge[],
): void {
    const outgoing = new Map<string, string[]>();
    for (const stepId of stepIds) outgoing.set(stepId, []);
    for (const edge of edges) outgoing.get(edge.from)?.push(edge.to);

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (stepId: string): void => {
        if (visiting.has(stepId)) {
            throw new WorkflowCompilationError(`workflow graph contains a cycle at step "${stepId}".`);
        }
        if (visited.has(stepId)) return;
        visiting.add(stepId);
        for (const target of outgoing.get(stepId) ?? []) visit(target);
        visiting.delete(stepId);
        visited.add(stepId);
    };
    for (const stepId of stepIds) visit(stepId);
}
