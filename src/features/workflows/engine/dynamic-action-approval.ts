import {z} from 'zod';
import {
    stableSha256,
    WorkflowLiteralNameSchema,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
} from './common';
import {
    ApprovalSubjectSchema,
    type ResolvedApprovalSubject,
} from '../../approvals/approval-contracts';
import {approvalSubjectDigest} from '../../approvals/approval.service';
import {
    WorkflowActionApprovalLevelSchema,
    workflowActionApprovalSatisfies,
    type WorkflowActionApprovalLevel,
} from './action-admission';
import {
    CompiledWorkflowGraphSchema,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
} from './compiler';

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const DynamicWorkflowApprovalActionBindingSchema = z.object({
    stepId: WorkflowStepIdSchema,
    actionId: WorkflowLiteralNameSchema,
    operation: WorkflowLiteralNameSchema,
    descriptorDigest: Sha256DigestSchema,
    capabilityFloor: WorkflowActionApprovalLevelSchema,
    effectiveFloor: WorkflowActionApprovalLevelSchema,
}).strict().superRefine((binding, context) => {
    if (workflowActionApprovalSatisfies(
        binding.effectiveFloor,
        binding.capabilityFloor,
    )) return;
    context.addIssue({
        code: 'custom',
        path: ['effectiveFloor'],
        message: `must not be below capability floor "${binding.capabilityFloor}"`,
    });
});

export const DynamicWorkflowExactActionSetApprovalSchema = z.object({
    stepId: WorkflowStepIdSchema,
    approval: z.enum(['normal', 'critical']),
    actions: z.array(DynamicWorkflowApprovalActionBindingSchema).min(1),
}).strict().superRefine((actionSet, context) => {
    for (const [index, action] of actionSet.actions.entries()) {
        if (action.stepId !== actionSet.stepId) {
            context.addIssue({
                code: 'custom',
                path: ['actions', index, 'stepId'],
                message: `must match action-set step "${actionSet.stepId}"`,
            });
        }
        if (workflowActionApprovalSatisfies(
            actionSet.approval,
            action.effectiveFloor,
        )) continue;
        context.addIssue({
            code: 'custom',
            path: ['approval'],
            message: `must not be below effective floor "${action.effectiveFloor}"`,
        });
    }
});

const DynamicWorkflowApprovalResolutionIdentitySchema = z.object({
    source: z.enum(['catalog-v1', 'dynamic-v1']),
    version: z.literal(1),
    graphDigest: Sha256DigestSchema,
    requiredApproval: WorkflowActionApprovalLevelSchema,
    inheritedActions: z.array(DynamicWorkflowApprovalActionBindingSchema),
    exactActionSets: z.array(DynamicWorkflowExactActionSetApprovalSchema),
}).strict();

export const DynamicWorkflowApprovalResolutionSchema =
    DynamicWorkflowApprovalResolutionIdentitySchema.extend({
        bindingDigest: Sha256DigestSchema,
    }).strict().superRefine((resolution, context) => {
        const inheritedKeys = new Set<string>();
        for (const [index, action] of resolution.inheritedActions.entries()) {
            const key = dynamicApprovalActionKey(action.stepId, action.actionId);
            if (inheritedKeys.has(key)) {
                context.addIssue({
                    code: 'custom',
                    path: ['inheritedActions', index],
                    message: `duplicate inherited action binding "${key}"`,
                });
            }
            inheritedKeys.add(key);
        }
        const exactStepIds = new Set<string>();
        const exactActionKeys = new Set<string>();
        for (const [setIndex, actionSet] of resolution.exactActionSets.entries()) {
            if (exactStepIds.has(actionSet.stepId)) {
                context.addIssue({
                    code: 'custom',
                    path: ['exactActionSets', setIndex, 'stepId'],
                    message: `duplicate exact action-set binding "${actionSet.stepId}"`,
                });
            }
            exactStepIds.add(actionSet.stepId);
            for (const [actionIndex, action] of actionSet.actions.entries()) {
                const key = dynamicApprovalActionKey(action.stepId, action.actionId);
                if (exactActionKeys.has(key) || inheritedKeys.has(key)) {
                    context.addIssue({
                        code: 'custom',
                        path: ['exactActionSets', setIndex, 'actions', actionIndex],
                        message: `duplicate dynamic action binding "${key}"`,
                    });
                }
                exactActionKeys.add(key);
            }
        }
        const requiredApproval = maximumWorkflowActionApproval(
            resolution.inheritedActions.map(({effectiveFloor}) => effectiveFloor),
        );
        if (resolution.requiredApproval !== requiredApproval) {
            context.addIssue({
                code: 'custom',
                path: ['requiredApproval'],
                message: `must equal inherited action floor "${requiredApproval}"`,
            });
        }
        const {bindingDigest, ...identity} = resolution;
        const expectedDigest = dynamicWorkflowApprovalBindingDigest(identity);
        if (bindingDigest !== expectedDigest) {
            context.addIssue({
                code: 'custom',
                path: ['bindingDigest'],
                message: 'must bind the exact dynamic workflow approval resolution',
            });
        }
    });

const DynamicWorkflowLaunchApprovalSubjectIdentitySchema = z.object({
    source: z.enum(['catalog-v1', 'dynamic-v1']),
    version: z.literal(1),
    rootWorkflowRunId: z.string().trim().min(1).max(128),
    definitionId: z.string().trim().min(1).max(128),
    definitionDigest: Sha256DigestSchema,
    workflowName: WorkflowNameSchema,
    graphDigest: Sha256DigestSchema,
    inputDigest: Sha256DigestSchema,
    launchCapabilityDigest: Sha256DigestSchema,
    policyDigest: Sha256DigestSchema,
    approvalBindingDigest: Sha256DigestSchema,
    ownerUserId: z.string().trim().min(1).max(256),
    ownerTeamId: z.string().trim().min(1).max(256).nullable(),
    requiredApproval: WorkflowActionApprovalLevelSchema,
    requiresApproval: z.boolean(),
}).strict().superRefine((subject, context) => {
    if (subject.requiredApproval !== 'none' || !subject.requiresApproval) return;
    context.addIssue({
        code: 'custom',
        path: ['requiresApproval'],
        message: 'none approval floor cannot require a durable approval grant',
    });
});

export const DynamicWorkflowLaunchApprovalSubjectSchema =
    DynamicWorkflowLaunchApprovalSubjectIdentitySchema.extend({
        subjectDigest: Sha256DigestSchema,
    }).strict().superRefine((subject, context) => {
        const {subjectDigest, ...identity} = subject;
        if (subjectDigest === dynamicWorkflowLaunchApprovalSubjectDigest(identity)) return;
        context.addIssue({
            code: 'custom',
            path: ['subjectDigest'],
            message: 'must bind the exact dynamic workflow launch approval subject',
        });
    });

const DynamicWorkflowLaunchApprovalOutcomeSchema = z.discriminatedUnion('outcome', [
    z.object({
        outcome: z.literal('not_required'),
    }).strict(),
    z.object({
        outcome: z.literal('authorization_required'),
    }).strict(),
    z.object({
        outcome: z.literal('grant_required'),
        grantId: z.string().trim().min(1).max(128),
        grantSubjectDigest: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict(),
    z.object({
        outcome: z.literal('grant_consumed'),
        grantId: z.string().trim().min(1).max(128),
        grantSubjectDigest: z.string().regex(/^[a-f0-9]{64}$/),
        consumptionIdempotencyKey: z.string().trim().min(1).max(256),
    }).strict(),
]);

const DynamicWorkflowLaunchApprovalAttestationIdentitySchema = z.object({
    source: z.enum(['catalog-v1', 'dynamic-v1']),
    version: z.literal(1),
    subjectDigest: Sha256DigestSchema,
    authorization: DynamicWorkflowLaunchApprovalOutcomeSchema,
}).strict();

export const DynamicWorkflowLaunchApprovalAttestationSchema =
    DynamicWorkflowLaunchApprovalAttestationIdentitySchema.extend({
        attestationDigest: Sha256DigestSchema,
    }).strict().superRefine((attestation, context) => {
        const {attestationDigest, ...identity} = attestation;
        if (
            attestationDigest
            === dynamicWorkflowLaunchApprovalAttestationDigest(identity)
        ) return;
        context.addIssue({
            code: 'custom',
            path: ['attestationDigest'],
            message: 'must bind the exact dynamic workflow launch approval attestation',
        });
    });

export const DynamicWorkflowActionSetLaunchAuthorizationSchema = z.object({
    kind: z.literal('dynamic_launch'),
    compiledStepId: WorkflowStepIdSchema,
    approvalResolution: DynamicWorkflowApprovalResolutionSchema,
    launchApprovalSubject: DynamicWorkflowLaunchApprovalSubjectSchema,
    launchApprovalAttestation: DynamicWorkflowLaunchApprovalAttestationSchema,
}).strict();

export const WorkflowActionSetExecutionApprovalSchema = z.object({
    approvalLevel: WorkflowActionApprovalLevelSchema,
    authorization: z.enum(['exact_action', 'dynamic_launch']),
}).strict();

export type DynamicWorkflowApprovalActionBinding =
    z.infer<typeof DynamicWorkflowApprovalActionBindingSchema>;
export type DynamicWorkflowExactActionSetApproval =
    z.infer<typeof DynamicWorkflowExactActionSetApprovalSchema>;
export type DynamicWorkflowApprovalResolution =
    z.infer<typeof DynamicWorkflowApprovalResolutionSchema>;
export type DynamicWorkflowLaunchApprovalSubject =
    z.infer<typeof DynamicWorkflowLaunchApprovalSubjectSchema>;
export type DynamicWorkflowLaunchApprovalAttestation =
    z.infer<typeof DynamicWorkflowLaunchApprovalAttestationSchema>;
export type DynamicWorkflowLaunchApprovalOutcome =
    z.infer<typeof DynamicWorkflowLaunchApprovalOutcomeSchema>;
export type DynamicWorkflowActionSetLaunchAuthorization =
    z.infer<typeof DynamicWorkflowActionSetLaunchAuthorizationSchema>;
export type WorkflowActionSetExecutionApproval =
    z.infer<typeof WorkflowActionSetExecutionApprovalSchema>;

type CompiledMutationToolNode = CompiledWorkflowNode & {
    kind: 'tool';
    toolDescriptor: NonNullable<CompiledWorkflowNode['toolDescriptor']> & {
        effect: 'mutation';
        requiredApproval: WorkflowActionApprovalLevel;
    };
};

type CompiledMutationToolAction = Readonly<{
    actionId: string;
    operation: string;
    descriptorDigest: string;
    requiredApproval: WorkflowActionApprovalLevel;
    packageName: string | null;
}>;

export type DynamicWorkflowEffectiveApprovalFloorRequest = Readonly<{
    workflowName: string;
    graphDigest: string;
    stepId: string;
    actionId: string;
    operation: string;
    descriptorDigest: string;
    capabilityFloor: WorkflowActionApprovalLevel;
    packageName: string | null;
}>;

export type DynamicWorkflowEffectiveApprovalFloorResolver = (
    request: DynamicWorkflowEffectiveApprovalFloorRequest,
) => WorkflowActionApprovalLevel;

export type DynamicWorkflowActionSetAdmissionBinding = Readonly<{
    actionId: string;
    operation: string;
    descriptorDigest: string;
    requiredApproval: WorkflowActionApprovalLevel;
}>;

export class DynamicWorkflowApprovalError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DynamicWorkflowApprovalError';
    }
}

export function resolveDynamicWorkflowApproval(input: Readonly<{
    compiledWorkflow: CompiledWorkflowGraph;
    effectiveFloor: DynamicWorkflowEffectiveApprovalFloorResolver;
}>): DynamicWorkflowApprovalResolution {
    const graph = parseCurrentCompiledWorkflow(input.compiledWorkflow);
    const manifest = graph.dynamicApproval;
    if (manifest === undefined) {
        throw new DynamicWorkflowApprovalError(
            `Workflow "${graph.name}" has no compiled dynamic approval manifest.`,
        );
    }
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    const inheritedActions: DynamicWorkflowApprovalActionBinding[] = [];
    const exactActionSets: DynamicWorkflowExactActionSetApproval[] = [];
    for (const actionSetBinding of manifest.actionSets) {
        const node = requireMutationToolNode(nodesById.get(actionSetBinding.stepId));
        assertExecutionApprovalMatchesBinding(node, actionSetBinding.executionApproval);
        const actions = requireApprovalActionBindings(graph, node, input.effectiveFloor);
        if (actionSetBinding.mode === 'inherited') {
            inheritedActions.push(...actions);
            continue;
        }
        const exactApproval = actionSetBinding.mode;
        const insufficient = actions.find(({effectiveFloor}) =>
            !workflowActionApprovalSatisfies(exactApproval, effectiveFloor)
        );
        if (insufficient !== undefined) {
            throw new DynamicWorkflowApprovalError(
                `Dynamic action set "${node.id}" declares exact approval `
                + `"${exactApproval}" below effective floor `
                + `"${insufficient.effectiveFloor}" for "${insufficient.operation}".`,
            );
        }
        if (exactApproval === 'none') continue;
        exactActionSets.push({
            stepId: node.id,
            approval: exactApproval,
            actions,
        });
    }
    const identity = DynamicWorkflowApprovalResolutionIdentitySchema.parse({
        source: manifest.source,
        version: 1,
        graphDigest: graph.graphDigest,
        requiredApproval: maximumWorkflowActionApproval(
            inheritedActions.map(({effectiveFloor}) => effectiveFloor),
        ),
        inheritedActions,
        exactActionSets,
    });
    return DynamicWorkflowApprovalResolutionSchema.parse({
        ...identity,
        bindingDigest: dynamicWorkflowApprovalBindingDigest(identity),
    });
}

export function createDynamicWorkflowLaunchApprovalSubject(input: Readonly<{
    compiledWorkflow: CompiledWorkflowGraph;
    approvalResolution: DynamicWorkflowApprovalResolution;
    rootWorkflowRunId: string;
    definitionId: string;
    definitionDigest: string;
    inputDigest: string;
    launchCapabilityDigest: string;
    policyDigest: string;
    ownerUserId: string;
    ownerTeamId: string | null;
    requiresApproval: boolean;
}>): DynamicWorkflowLaunchApprovalSubject {
    const graph = parseCurrentCompiledWorkflow(input.compiledWorkflow);
    const resolution = assertDynamicWorkflowApprovalResolution(
        graph,
        input.approvalResolution,
    );
    const identity = DynamicWorkflowLaunchApprovalSubjectIdentitySchema.parse({
        source: resolution.source,
        version: 1,
        rootWorkflowRunId: input.rootWorkflowRunId,
        definitionId: input.definitionId,
        definitionDigest: input.definitionDigest,
        workflowName: graph.name,
        graphDigest: graph.graphDigest,
        inputDigest: input.inputDigest,
        launchCapabilityDigest: input.launchCapabilityDigest,
        policyDigest: input.policyDigest,
        approvalBindingDigest: resolution.bindingDigest,
        ownerUserId: input.ownerUserId,
        ownerTeamId: input.ownerTeamId,
        requiredApproval: resolution.requiredApproval,
        requiresApproval: input.requiresApproval,
    });
    return DynamicWorkflowLaunchApprovalSubjectSchema.parse({
        ...identity,
        subjectDigest: dynamicWorkflowLaunchApprovalSubjectDigest(identity),
    });
}

export function assertDynamicWorkflowLaunchApprovalSubject(input: Readonly<{
    compiledWorkflow: CompiledWorkflowGraph;
    approvalResolution: DynamicWorkflowApprovalResolution;
    subject: DynamicWorkflowLaunchApprovalSubject;
}>): DynamicWorkflowLaunchApprovalSubject {
    const graph = parseCurrentCompiledWorkflow(input.compiledWorkflow);
    const resolution = assertDynamicWorkflowApprovalResolution(
        graph,
        input.approvalResolution,
    );
    const subject = DynamicWorkflowLaunchApprovalSubjectSchema.parse(input.subject);
    if (
        subject.source !== resolution.source
        || subject.workflowName !== graph.name
        || subject.graphDigest !== graph.graphDigest
        || subject.approvalBindingDigest !== resolution.bindingDigest
        || subject.requiredApproval !== resolution.requiredApproval
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow launch approval subject does not match its compiled approval plan.',
        );
    }
    return subject;
}

export function createDynamicWorkflowLaunchApprovalAttestation(input: Readonly<{
    subject: DynamicWorkflowLaunchApprovalSubject;
    authorization:
        | Readonly<{outcome: 'not_required'}>
        | Readonly<{outcome: 'authorization_required'}>
        | Readonly<{outcome: 'grant_required'; grantId: string}>
        | Readonly<{
            outcome: 'grant_consumed';
            grantId: string;
            consumptionIdempotencyKey: string;
        }>;
}>): DynamicWorkflowLaunchApprovalAttestation {
    const subject = DynamicWorkflowLaunchApprovalSubjectSchema.parse(input.subject);
    const authorization = input.authorization.outcome === 'not_required'
        || input.authorization.outcome === 'authorization_required'
        ? input.authorization
        : {
            ...input.authorization,
            grantSubjectDigest: dynamicWorkflowLaunchApprovalGrantSubjectDigest(subject),
        };
    assertLaunchApprovalOutcomeMatchesSubject(subject, authorization);
    const identity = DynamicWorkflowLaunchApprovalAttestationIdentitySchema.parse({
        source: subject.source,
        version: 1,
        subjectDigest: subject.subjectDigest,
        authorization,
    });
    return DynamicWorkflowLaunchApprovalAttestationSchema.parse({
        ...identity,
        attestationDigest: dynamicWorkflowLaunchApprovalAttestationDigest(identity),
    });
}

export function assertDynamicWorkflowLaunchApprovalAttestation(input: Readonly<{
    subject: DynamicWorkflowLaunchApprovalSubject;
    attestation: DynamicWorkflowLaunchApprovalAttestation;
}>): DynamicWorkflowLaunchApprovalAttestation {
    const subject = DynamicWorkflowLaunchApprovalSubjectSchema.parse(input.subject);
    const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
        input.attestation,
    );
    if (
        attestation.source !== subject.source
        || attestation.subjectDigest !== subject.subjectDigest
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow launch approval attestation targets a different subject.',
        );
    }
    assertLaunchApprovalOutcomeMatchesSubject(subject, attestation.authorization);
    return attestation;
}

export function assertDynamicWorkflowLaunchApprovalAuthorized(input: Readonly<{
    subject: DynamicWorkflowLaunchApprovalSubject;
    attestation: DynamicWorkflowLaunchApprovalAttestation;
}>): DynamicWorkflowLaunchApprovalAttestation {
    const attestation = assertDynamicWorkflowLaunchApprovalAttestation(input);
    if (
        attestation.authorization.outcome === 'authorization_required'
        || attestation.authorization.outcome === 'grant_required'
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow launch approval grant has not been consumed.',
        );
    }
    return attestation;
}

export function assertDynamicWorkflowActionSetLaunchAuthorization(input: Readonly<{
    workflowRunId: string;
    workflowDigest: string;
    capabilityDigest: string;
    policyDigest: string;
    authorization: DynamicWorkflowActionSetLaunchAuthorization;
    actions: readonly DynamicWorkflowActionSetAdmissionBinding[];
}>): DynamicWorkflowActionSetLaunchAuthorization {
    const authorization = DynamicWorkflowActionSetLaunchAuthorizationSchema.parse(
        input.authorization,
    );
    const resolution = authorization.approvalResolution;
    const subject = authorization.launchApprovalSubject;
    assertDynamicWorkflowLaunchApprovalAuthorized({
        subject,
        attestation: authorization.launchApprovalAttestation,
    });
    if (
        resolution.graphDigest !== input.workflowDigest
        || subject.rootWorkflowRunId !== input.workflowRunId
        || subject.graphDigest !== input.workflowDigest
        || subject.launchCapabilityDigest !== input.capabilityDigest
        || subject.policyDigest !== input.policyDigest
        || subject.approvalBindingDigest !== resolution.bindingDigest
        || subject.requiredApproval !== resolution.requiredApproval
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic action-set launch authorization does not match its workflow admission.',
        );
    }
    if (resolution.exactActionSets.some(({stepId}) =>
        stepId === authorization.compiledStepId
    )) {
        throw new DynamicWorkflowApprovalError(
            `Exact action set "${authorization.compiledStepId}" cannot use dynamic launch authorization.`,
        );
    }
    const bindings = resolution.inheritedActions.filter(({stepId}) =>
        stepId === authorization.compiledStepId
    );
    if (bindings.length !== input.actions.length) {
        throw new DynamicWorkflowApprovalError(
            `Inherited action set "${authorization.compiledStepId}" has incomplete launch bindings.`,
        );
    }
    for (const action of input.actions) {
        const binding = bindings.find(({actionId}) => actionId === action.actionId);
        if (
            binding === undefined
            || binding.operation !== action.operation
            || binding.descriptorDigest !== action.descriptorDigest
            || binding.capabilityFloor !== action.requiredApproval
            || !workflowActionApprovalSatisfies(
                binding.effectiveFloor,
                action.requiredApproval,
            )
        ) {
            throw new DynamicWorkflowApprovalError(
                `Dynamic launch approval does not bind inherited action `
                + `"${authorization.compiledStepId}.${action.actionId}".`,
            );
        }
    }
    return authorization;
}

export function dynamicWorkflowLaunchApprovalGrantSubject(
    subjectInput: DynamicWorkflowLaunchApprovalSubject,
): ResolvedApprovalSubject {
    const subject = DynamicWorkflowLaunchApprovalSubjectSchema.parse(subjectInput);
    const {subjectDigest: _subjectDigest, ...args} = subject;
    return ApprovalSubjectSchema.parse({
        kind: subject.source === 'dynamic-v1'
            ? 'dynamic_workflow_launch'
            : 'catalog_workflow_launch',
        key: `${subject.source}:${subject.rootWorkflowRunId}:${subject.subjectDigest}`,
        actionName: subject.source === 'dynamic-v1'
            ? 'workflow.run.dynamic'
            : 'workflow.run.catalog',
        args,
        capabilityDigest: subject.launchCapabilityDigest,
        policyDigest: subject.policyDigest,
        rootWorkflowRunId: subject.rootWorkflowRunId,
        workflowRunId: subject.rootWorkflowRunId,
        workflowName: subject.workflowName,
        agentRunId: null,
        definitionRevision: subject.definitionDigest,
        stepId: null,
        stepPath: [],
        executableDigest: subject.graphDigest,
        inputDigest: subject.inputDigest,
    });
}

export function dynamicWorkflowLaunchApprovalGrantSubjectDigest(
    subject: DynamicWorkflowLaunchApprovalSubject,
): string {
    const parsed = DynamicWorkflowLaunchApprovalSubjectSchema.parse(subject);
    if (parsed.requiredApproval === 'none') {
        throw new DynamicWorkflowApprovalError(
            'A none dynamic launch floor has no durable approval grant subject.',
        );
    }
    return approvalSubjectDigest(
        dynamicWorkflowLaunchApprovalGrantSubject(parsed),
        parsed.requiredApproval,
    );
}

export function assertDynamicWorkflowApprovalResolution(
    compiledWorkflow: CompiledWorkflowGraph,
    resolutionInput: DynamicWorkflowApprovalResolution,
): DynamicWorkflowApprovalResolution {
    const graph = parseCurrentCompiledWorkflow(compiledWorkflow);
    const resolution = DynamicWorkflowApprovalResolutionSchema.parse(resolutionInput);
    const manifest = graph.dynamicApproval;
    if (manifest === undefined) {
        throw new DynamicWorkflowApprovalError(
            `Workflow "${graph.name}" has no compiled dynamic approval manifest.`,
        );
    }
    if (
        resolution.source !== manifest.source
        || resolution.graphDigest !== graph.graphDigest
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow approval resolution targets a different compiled graph.',
        );
    }
    const inheritedByAction = new Map(resolution.inheritedActions.map((action) => [
        dynamicApprovalActionKey(action.stepId, action.actionId),
        action,
    ]));
    const exactByStep = new Map(resolution.exactActionSets.map((actionSet) => [
        actionSet.stepId,
        actionSet,
    ]));
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    let expectedInheritedActions = 0;
    let expectedExactActionSets = 0;
    for (const actionSetBinding of manifest.actionSets) {
        const node = requireMutationToolNode(nodesById.get(actionSetBinding.stepId));
        assertExecutionApprovalMatchesBinding(node, actionSetBinding.executionApproval);
        const action = mutationToolAction(node);
        if (actionSetBinding.mode === 'inherited') {
            expectedInheritedActions += 1;
            if (exactByStep.has(node.id)) {
                throw new DynamicWorkflowApprovalError(
                    `Inherited action set "${node.id}" has an exact-action approval binding.`,
                );
            }
            const binding = inheritedByAction.get(dynamicApprovalActionKey(
                node.id,
                action.actionId,
            ));
            assertApprovalActionMatchesDescriptor(node, action, binding);
            continue;
        }
        if (actionSetBinding.mode === 'none') {
            if (
                exactByStep.has(node.id)
                || inheritedByAction.has(dynamicApprovalActionKey(node.id, action.actionId))
            ) {
                throw new DynamicWorkflowApprovalError(
                    `Approval-free action set "${node.id}" has an approval binding.`,
                );
            }
            continue;
        }
        expectedExactActionSets += 1;
        const exact = exactByStep.get(node.id);
        if (exact === undefined || exact.approval !== actionSetBinding.mode) {
            throw new DynamicWorkflowApprovalError(
                `Exact action set "${node.id}" has no matching approval binding.`,
            );
        }
        if (exact.actions.length !== 1) {
            throw new DynamicWorkflowApprovalError(
                `Exact action set "${node.id}" approval binding has incomplete actions.`,
            );
        }
        const binding = exact.actions.find(({actionId}) =>
            actionId === action.actionId
        );
        assertApprovalActionMatchesDescriptor(node, action, binding);
    }
    if (
        resolution.inheritedActions.length !== expectedInheritedActions
        || resolution.exactActionSets.length !== expectedExactActionSets
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow approval resolution does not exactly cover the compiled actions.',
        );
    }
    return resolution;
}

export function resolveWorkflowActionSetExecutionApproval(input: Readonly<{
    compiledWorkflow: CompiledWorkflowGraph;
    stepId: string;
    rootWorkflowSource: 'catalog-v1' | 'dynamic-v1';
    dynamicApproval?: DynamicWorkflowApprovalResolution;
    dynamicLaunchApprovalSubject?: DynamicWorkflowLaunchApprovalSubject;
    dynamicLaunchApprovalAttestation?: DynamicWorkflowLaunchApprovalAttestation;
}>): WorkflowActionSetExecutionApproval {
    const graph = parseCurrentCompiledWorkflow(input.compiledWorkflow);
    const node = requireMutationToolNode(graph.nodes.find(({id}) => id === input.stepId));
    if (graph.dynamicApproval === undefined) {
        return WorkflowActionSetExecutionApprovalSchema.parse({
            approvalLevel: mutationExecutionApproval(node),
            authorization: 'exact_action',
        });
    }
    if (input.rootWorkflowSource !== graph.dynamicApproval.source) {
        throw new DynamicWorkflowApprovalError(
            graph.dynamicApproval.source === 'dynamic-v1'
                ? 'A compiled dynamic approval manifest requires a dynamic-v1 root workflow.'
                : 'A compiled catalog approval manifest requires a catalog-v1 root workflow.',
        );
    }
    if (input.dynamicApproval === undefined) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow action execution requires its immutable approval resolution.',
        );
    }
    const resolution = assertDynamicWorkflowApprovalResolution(
        graph,
        input.dynamicApproval,
    );
    if (
        input.dynamicLaunchApprovalSubject === undefined
        || input.dynamicLaunchApprovalAttestation === undefined
    ) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow action execution requires its launch approval attestation.',
        );
    }
    const subject = assertDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        subject: input.dynamicLaunchApprovalSubject,
    });
    assertDynamicWorkflowLaunchApprovalAuthorized({
        subject,
        attestation: input.dynamicLaunchApprovalAttestation,
    });
    const binding = graph.dynamicApproval.actionSets.find(({stepId}) =>
        stepId === node.id
    );
    if (binding === undefined) {
        throw new DynamicWorkflowApprovalError(
            `Dynamic action set "${node.id}" has no compiled approval binding.`,
        );
    }
    if (binding.mode === 'inherited') {
        return WorkflowActionSetExecutionApprovalSchema.parse({
            approvalLevel: 'none',
            authorization: 'dynamic_launch',
        });
    }
    if (binding.mode === 'none') {
        return WorkflowActionSetExecutionApprovalSchema.parse({
            approvalLevel: 'none',
            authorization: 'exact_action',
        });
    }
    const exact = resolution.exactActionSets.find(({stepId}) => stepId === node.id);
    if (exact === undefined) {
        throw new DynamicWorkflowApprovalError(
            `Dynamic action set "${node.id}" has no exact-action approval resolution.`,
        );
    }
    return WorkflowActionSetExecutionApprovalSchema.parse({
        approvalLevel: exact.approval,
        authorization: 'exact_action',
    });
}

function requireApprovalActionBindings(
    graph: CompiledWorkflowGraph,
    node: CompiledMutationToolNode,
    effectiveFloor: DynamicWorkflowEffectiveApprovalFloorResolver,
): DynamicWorkflowApprovalActionBinding[] {
    const action = mutationToolAction(node);
    const capabilityFloor = action.requiredApproval;
    const resolvedFloor = WorkflowActionApprovalLevelSchema.parse(effectiveFloor({
        workflowName: graph.name,
        graphDigest: graph.graphDigest,
        stepId: node.id,
        actionId: action.actionId,
        operation: action.operation,
        descriptorDigest: action.descriptorDigest,
        capabilityFloor,
        packageName: action.packageName,
    }));
    if (!workflowActionApprovalSatisfies(resolvedFloor, capabilityFloor)) {
        throw new DynamicWorkflowApprovalError(
            `Host effective floor "${resolvedFloor}" is below immutable capability floor `
            + `"${capabilityFloor}" for "${action.operation}".`,
        );
    }
    return [DynamicWorkflowApprovalActionBindingSchema.parse({
        stepId: node.id,
        actionId: action.actionId,
        operation: action.operation,
        descriptorDigest: action.descriptorDigest,
        capabilityFloor,
        effectiveFloor: resolvedFloor,
    })];
}

function assertApprovalActionMatchesDescriptor(
    node: CompiledMutationToolNode,
    descriptor: CompiledMutationToolAction,
    binding: DynamicWorkflowApprovalActionBinding | undefined,
): asserts binding is DynamicWorkflowApprovalActionBinding {
    if (
        binding === undefined
        || binding.stepId !== node.id
        || binding.actionId !== descriptor.actionId
        || binding.operation !== descriptor.operation
        || binding.descriptorDigest !== descriptor.descriptorDigest
        || binding.capabilityFloor !== descriptor.requiredApproval
        || !workflowActionApprovalSatisfies(
            binding.effectiveFloor,
            descriptor.requiredApproval,
        )
    ) {
        throw new DynamicWorkflowApprovalError(
            `Dynamic approval binding does not match compiled action `
            + `"${node.id}.${descriptor.actionId}".`,
        );
    }
}

function requireMutationToolNode(
    node: CompiledWorkflowNode | undefined,
): CompiledMutationToolNode {
    if (
        node === undefined
        || node.kind !== 'tool'
        || node.toolDescriptor?.effect !== 'mutation'
        || node.toolDescriptor.requiredApproval === null
    ) {
        throw new DynamicWorkflowApprovalError('Dynamic approval references a non-action step.');
    }
    return node as CompiledMutationToolNode;
}

function mutationToolAction(
    node: CompiledMutationToolNode,
): CompiledMutationToolAction {
    const definition = node.definition as Readonly<{
        tool?: string;
        mutation?: Readonly<{actionId?: string}>;
    }>;
    if (typeof definition.tool !== 'string' || definition.tool.length === 0) {
        throw new DynamicWorkflowApprovalError(
            `Mutation Tool step "${node.id}" has no compiled operation binding.`,
        );
    }
    return {
        actionId: definition.mutation?.actionId ?? 'invoke',
        operation: definition.tool,
        descriptorDigest: node.toolDescriptor.descriptorDigest,
        requiredApproval: node.toolDescriptor.requiredApproval,
        packageName: node.toolDescriptor.packageRuntimeBinding?.packageName ?? null,
    };
}

function mutationExecutionApproval(
    node: CompiledMutationToolNode,
): WorkflowActionApprovalLevel {
    const definition = node.definition as Readonly<{
        mutation?: Readonly<{
            executionApproval?: WorkflowActionApprovalLevel;
        }>;
    }>;
    const executionApproval = definition.mutation?.executionApproval;
    if (executionApproval !== undefined) return executionApproval;
    throw new DynamicWorkflowApprovalError(
        `Mutation Tool step "${node.id}" has no compiled execution approval.`,
    );
}

function assertExecutionApprovalMatchesBinding(
    node: CompiledMutationToolNode,
    executionApproval: WorkflowActionApprovalLevel,
): void {
    if (mutationExecutionApproval(node) === executionApproval) return;
    throw new DynamicWorkflowApprovalError(
        `Dynamic approval binding does not match compiled mutation approval for `
        + `"${node.id}".`,
    );
}

function parseCurrentCompiledWorkflow(
    input: CompiledWorkflowGraph,
): CompiledWorkflowGraph {
    const graph = CompiledWorkflowGraphSchema.parse(input);
    const {graphDigest, ...body} = graph;
    if (graphDigest !== stableSha256(body)) {
        throw new DynamicWorkflowApprovalError(
            `Compiled workflow "${graph.name}" graph digest does not match its body.`,
        );
    }
    return graph;
}

function dynamicWorkflowApprovalBindingDigest(
    identity: z.infer<typeof DynamicWorkflowApprovalResolutionIdentitySchema>,
): string {
    return stableSha256({
        kind: 'dynamic_workflow_approval_resolution',
        ...identity,
    });
}

function dynamicWorkflowLaunchApprovalSubjectDigest(
    identity: z.infer<typeof DynamicWorkflowLaunchApprovalSubjectIdentitySchema>,
): string {
    return stableSha256({
        kind: 'dynamic_workflow_launch_approval_subject',
        ...identity,
    });
}

function dynamicWorkflowLaunchApprovalAttestationDigest(
    identity: z.infer<typeof DynamicWorkflowLaunchApprovalAttestationIdentitySchema>,
): string {
    return stableSha256({
        kind: 'dynamic_workflow_launch_approval_attestation',
        ...identity,
    });
}

function assertLaunchApprovalOutcomeMatchesSubject(
    subject: DynamicWorkflowLaunchApprovalSubject,
    authorization: DynamicWorkflowLaunchApprovalOutcome,
): void {
    if (authorization.outcome === 'not_required') {
        if (subject.requiresApproval) {
            throw new DynamicWorkflowApprovalError(
                'A launch that requires approval cannot use a not-required attestation.',
            );
        }
        return;
    }
    if (authorization.outcome === 'authorization_required') {
        if (!subject.requiresApproval || subject.requiredApproval === 'none') {
            throw new DynamicWorkflowApprovalError(
                'A launch without an approval requirement cannot await authorization.',
            );
        }
        return;
    }
    if (!subject.requiresApproval || subject.requiredApproval === 'none') {
        throw new DynamicWorkflowApprovalError(
            'A launch without an approval requirement cannot reference a durable grant.',
        );
    }
    const expectedSubjectDigest = dynamicWorkflowLaunchApprovalGrantSubjectDigest(subject);
    if (authorization.grantSubjectDigest !== expectedSubjectDigest) {
        throw new DynamicWorkflowApprovalError(
            'Dynamic workflow launch grant does not match the exact approval subject.',
        );
    }
}

function maximumWorkflowActionApproval(
    levels: readonly WorkflowActionApprovalLevel[],
): WorkflowActionApprovalLevel {
    if (levels.includes('critical')) return 'critical';
    if (levels.includes('normal')) return 'normal';
    return 'none';
}

function dynamicApprovalActionKey(stepId: string, actionId: string): string {
    return `${stepId}\u0000${actionId}`;
}
