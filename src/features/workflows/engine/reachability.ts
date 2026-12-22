import {z} from 'zod';
import {
    stableJson,
    stableSha256,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
    type WorkflowValue,
} from './common';
import {
    CompiledWorkflowGraphSchema,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
} from './compiler';
import {
    collectWorkflowExpressionPathRoots,
    evaluateWorkflowExpression,
    evaluateWorkflowExpressionAsync,
    type WorkflowExpressionScope,
} from './expression';
import type {WorkflowStep} from './dsl';
import type {WorkflowScriptOptions} from './workflow-script-runtime';

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const WorkflowEngineDefinitionReachabilitySchema = z.object({
    workflowName: WorkflowNameSchema,
    graphDigest: Sha256DigestSchema,
    reachableStepIds: z.array(WorkflowStepIdSchema),
    dynamicStepIds: z.array(WorkflowStepIdSchema),
    prunedStepIds: z.array(WorkflowStepIdSchema),
    reachableChildWorkflowNames: z.array(WorkflowNameSchema),
    dynamicChildWorkflowNames: z.array(WorkflowNameSchema),
    prunedChildWorkflowNames: z.array(WorkflowNameSchema),
}).strict().superRefine((value, context) => {
    assertSortedUnique(value.reachableStepIds, context, ['reachableStepIds']);
    assertSortedUnique(value.dynamicStepIds, context, ['dynamicStepIds']);
    assertSortedUnique(value.prunedStepIds, context, ['prunedStepIds']);
    assertDisjoint([
        value.reachableStepIds,
        value.dynamicStepIds,
        value.prunedStepIds,
    ], context, ['reachableStepIds']);
    assertSortedUnique(
        value.reachableChildWorkflowNames,
        context,
        ['reachableChildWorkflowNames'],
    );
    assertSortedUnique(
        value.dynamicChildWorkflowNames,
        context,
        ['dynamicChildWorkflowNames'],
    );
    assertSortedUnique(
        value.prunedChildWorkflowNames,
        context,
        ['prunedChildWorkflowNames'],
    );
    assertDisjoint([
        value.reachableChildWorkflowNames,
        value.dynamicChildWorkflowNames,
        value.prunedChildWorkflowNames,
    ], context, ['reachableChildWorkflowNames']);
});

export type WorkflowEngineDefinitionReachability =
    z.infer<typeof WorkflowEngineDefinitionReachabilitySchema>;

export const WorkflowEngineReachabilityAttestationSchema = z.object({
    acceptedInputDigest: Sha256DigestSchema,
    definitions: z.array(WorkflowEngineDefinitionReachabilitySchema).min(1),
    attestationDigest: Sha256DigestSchema,
}).strict().superRefine((value, context) => {
    const names = value.definitions.map(({workflowName}) => workflowName);
    assertSortedUnique(names, context, ['definitions']);
    if (value.attestationDigest !== stableSha256(reachabilityAttestationBody(value))) {
        context.addIssue({
            code: 'custom',
            path: ['attestationDigest'],
            message: 'must match the exact immutable reachability attestation',
        });
    }
});

export type WorkflowEngineReachabilityAttestation =
    z.infer<typeof WorkflowEngineReachabilityAttestationSchema>;

export class WorkflowReachabilityError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowReachabilityError';
    }
}

type ReachabilityStatus = 'reachable' | 'dynamic' | 'pruned';

type BranchSelection =
    | {kind: 'dynamic'}
    | {kind: 'inactive'}
    | {kind: 'step'; stepId: string}
    | {kind: 'workflow'; workflowName: string};

type ExpressionResolution =
    | {kind: 'dynamic'}
    | {kind: 'known'; value: unknown};

type ReachabilityInput = {
    graph: CompiledWorkflowGraph;
    inputs: WorkflowValue | undefined;
};

type ReachabilityExpressionRequest = {
    source: string;
    scope: WorkflowExpressionScope;
};

type ReachabilityProgram<T> = Generator<ReachabilityExpressionRequest, T, unknown>;

function runReachabilityProgram<T>(program: ReachabilityProgram<T>): T {
    let state = program.next();
    while (!state.done) {
        let value: unknown;
        try {
            value = evaluateWorkflowExpression(state.value.source, state.value.scope);
        } catch (error) {
            state = program.throw(error);
            continue;
        }
        state = program.next(value);
    }
    return state.value;
}

async function runReachabilityProgramAsync<T>(
    program: ReachabilityProgram<T>,
    options?: WorkflowScriptOptions,
): Promise<T> {
    options?.signal?.throwIfAborted();
    let state = program.next();
    while (!state.done) {
        let value: unknown;
        try {
            value = await evaluateWorkflowExpressionAsync(
                state.value.source,
                state.value.scope,
                undefined,
                options,
            );
        } catch (error) {
            state = program.throw(error);
            continue;
        }
        state = program.next(value);
    }
    return state.value;
}

export function resolveWorkflowGraphReachability(
    input: ReachabilityInput,
): WorkflowEngineDefinitionReachability {
    return runReachabilityProgram(resolveWorkflowGraphReachabilityProgram(input));
}

export function resolveWorkflowGraphReachabilityAsync(
    input: ReachabilityInput,
    options?: WorkflowScriptOptions,
): Promise<WorkflowEngineDefinitionReachability> {
    return runReachabilityProgramAsync(resolveWorkflowGraphReachabilityProgram(input), options);
}

function* resolveWorkflowGraphReachabilityProgram(
    input: ReachabilityInput,
): ReachabilityProgram<WorkflowEngineDefinitionReachability> {
    const graph = CompiledWorkflowGraphSchema.parse(input.graph);
    const branchSources = new Map<string, string[]>();
    for (const edge of graph.edges) {
        if (edge.kind !== 'branch') continue;
        const sources = branchSources.get(edge.to) ?? [];
        sources.push(edge.from);
        branchSources.set(edge.to, sources);
    }
    const statuses = new Map<string, ReachabilityStatus>();
    const branchSelections = new Map<string, BranchSelection>();
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const nodeId of topologicalNodeOrder(graph)) {
        const node = nodesById.get(nodeId);
        if (node === undefined) {
            throw new WorkflowReachabilityError(
                `Workflow "${graph.name}" reachability references unknown step "${nodeId}".`,
            );
        }
        const sourceSelections = (branchSources.get(node.id) ?? []).map((sourceId) => {
            const selection = branchSelections.get(sourceId);
            if (selection === undefined) {
                throw new WorkflowReachabilityError(
                    `Workflow "${graph.name}" branch source "${sourceId}" was not resolved `
                    + `before target "${node.id}".`,
                );
            }
            return selection;
        });
        const branchStatus = combineNodeReachability(node.id, 'reachable', sourceSelections);
        const status = branchStatus === 'pruned'
            ? 'pruned'
            : combineNodeReachability(
                node.id,
                yield* resolveNodeCondition(node, input.inputs),
                sourceSelections,
            );
        statuses.set(node.id, status);
        if ('branch' in node.definition) {
            branchSelections.set(
                node.id,
                yield* resolveBranchSelection(node, status, input.inputs),
            );
        }
    }

    const childReferenceStatuses = new Map<string, ReachabilityStatus[]>(
        graph.literalChildWorkflowNames.map((name) => [name, []]),
    );
    for (const node of graph.nodes) {
        const status = statuses.get(node.id);
        if (status === undefined) {
            throw new WorkflowReachabilityError(
                `Workflow "${graph.name}" did not resolve step "${node.id}".`,
            );
        }
        collectChildReferenceStatuses(
            node,
            status,
            branchSelections.get(node.id),
            childReferenceStatuses,
        );
    }

    const childStatuses = new Map<string, ReachabilityStatus>();
    for (const childName of graph.literalChildWorkflowNames) {
        const references = childReferenceStatuses.get(childName) ?? [];
        childStatuses.set(
            childName,
            references.includes('reachable')
                ? 'reachable'
                : references.includes('dynamic')
                    ? 'dynamic'
                    : 'pruned',
        );
    }

    return WorkflowEngineDefinitionReachabilitySchema.parse({
        workflowName: graph.name,
        graphDigest: graph.graphDigest,
        reachableStepIds: idsWithStatus(statuses, 'reachable'),
        dynamicStepIds: idsWithStatus(statuses, 'dynamic'),
        prunedStepIds: idsWithStatus(statuses, 'pruned'),
        reachableChildWorkflowNames: idsWithStatus(childStatuses, 'reachable'),
        dynamicChildWorkflowNames: idsWithStatus(childStatuses, 'dynamic'),
        prunedChildWorkflowNames: idsWithStatus(childStatuses, 'pruned'),
    });
}

export function buildWorkflowReachabilityAttestation(
    acceptedInputDigest: string,
    definitions: readonly WorkflowEngineDefinitionReachability[],
): WorkflowEngineReachabilityAttestation {
    const body = {
        acceptedInputDigest,
        definitions: [...definitions].sort((left, right) =>
            left.workflowName.localeCompare(right.workflowName)
        ),
    };
    return WorkflowEngineReachabilityAttestationSchema.parse({
        ...body,
        attestationDigest: stableSha256(body),
    });
}

type ReachabilityAssertionInput = {
    attestation: WorkflowEngineReachabilityAttestation;
    rootWorkflowName: string;
    rootInputs: WorkflowValue;
    definitions: readonly {
        name: string;
        graph: CompiledWorkflowGraph;
    }[];
};

export function assertWorkflowReachabilityMatchesGraphs(input: ReachabilityAssertionInput): void {
    runReachabilityProgram(assertWorkflowReachabilityProgram(input));
}

export function assertWorkflowReachabilityMatchesGraphsAsync(
    input: ReachabilityAssertionInput,
    options?: WorkflowScriptOptions,
): Promise<void> {
    return runReachabilityProgramAsync(assertWorkflowReachabilityProgram(input), options);
}

function* assertWorkflowReachabilityProgram(
    input: ReachabilityAssertionInput,
): ReachabilityProgram<void> {
    const parsed = WorkflowEngineReachabilityAttestationSchema.parse(input.attestation);
    if (parsed.acceptedInputDigest !== stableSha256(input.rootInputs)) {
        throw new WorkflowReachabilityError(
            'Workflow reachability input digest does not match the accepted root inputs.',
        );
    }
    const resolvedDefinitions: WorkflowEngineDefinitionReachability[] = [];
    for (const definition of input.definitions) {
        resolvedDefinitions.push(yield* resolveWorkflowGraphReachabilityProgram({
            graph: definition.graph,
            inputs: definition.name === input.rootWorkflowName
                ? input.rootInputs
                : undefined,
        }));
    }
    const expected = buildWorkflowReachabilityAttestation(
        parsed.acceptedInputDigest,
        resolvedDefinitions,
    );
    if (stableJson(expected) !== stableJson(parsed)) {
        throw new WorkflowReachabilityError(
            'Workflow reachability attestation does not match the executable graphs.',
        );
    }
    const definitions = new Set(input.definitions.map(({name}) => name));
    for (const reachability of expected.definitions) {
        for (const childName of [
            ...reachability.reachableChildWorkflowNames,
            ...reachability.dynamicChildWorkflowNames,
        ]) {
            if (!definitions.has(childName)) {
                throw new WorkflowReachabilityError(
                    `Workflow reachability requires missing child definition "${childName}".`,
                );
            }
        }
    }
}

export function isWorkflowStepAdmitted(
    reachability: WorkflowEngineDefinitionReachability,
    stepId: string,
): boolean {
    return reachability.reachableStepIds.includes(stepId)
        || reachability.dynamicStepIds.includes(stepId);
}

function* resolveNodeCondition(
    node: CompiledWorkflowNode,
    inputs: WorkflowValue | undefined,
): ReachabilityProgram<ReachabilityStatus> {
    let status: ReachabilityStatus = 'reachable';
    for (const when of workflowStepWhenExpressions(node.definition)) {
        const resolution = yield* resolveImmutableExpression(when, inputs);
        if (resolution.kind === 'dynamic') {
            status = 'dynamic';
            continue;
        }
        if (typeof resolution.value !== 'boolean') {
            throw new WorkflowReachabilityError(
                `Workflow step "${node.id}" immutable when expression did not resolve to a boolean.`,
            );
        }
        if (!resolution.value) return 'pruned';
    }
    return status;
}

export function workflowStepWhenExpressions(step: WorkflowStep): readonly string[] {
    return [
        ...('when' in step && step.when !== undefined ? [step.when] : []),
        ...('questionSet' in step && step.questionSet.when !== undefined
            ? [step.questionSet.when]
            : []),
    ];
}

function* resolveImmutableExpression(
    expression: string,
    inputs: WorkflowValue | undefined,
): ReachabilityProgram<ExpressionResolution> {
    const roots = collectWorkflowExpressionPathRoots(expression);
    if (roots.size > 0 && (
        inputs === undefined
        || [...roots].some((root) => root !== 'inputs')
    )) {
        return {kind: 'dynamic'};
    }
    try {
        return {
            kind: 'known',
            value: yield {source: expression, scope: inputs === undefined ? {} : {inputs}},
        };
    } catch (error) {
        throw new WorkflowReachabilityError(
            `Immutable workflow expression "${expression}" could not be evaluated.`,
            error,
        );
    }
}

function combineNodeReachability(
    stepId: string,
    initial: ReachabilityStatus,
    sources: readonly BranchSelection[],
): ReachabilityStatus {
    if (initial === 'pruned') return 'pruned';
    const applicableSources = sources.filter(({kind}) => kind !== 'inactive');
    if (sources.length > 0 && applicableSources.length === 0) return 'pruned';
    let dynamic = initial === 'dynamic';
    for (const selection of applicableSources) {
        if (selection.kind === 'dynamic') {
            dynamic = true;
            continue;
        }
        if (selection.kind !== 'step' || selection.stepId !== stepId) return 'pruned';
    }
    return dynamic ? 'dynamic' : 'reachable';
}

function* resolveBranchSelection(
    node: CompiledWorkflowNode,
    status: ReachabilityStatus,
    inputs: WorkflowValue | undefined,
): ReachabilityProgram<BranchSelection> {
    if (!('branch' in node.definition)) {
        throw new WorkflowReachabilityError(`Step "${node.id}" is not a branch.`);
    }
    if (status === 'pruned') return {kind: 'inactive'};
    if (status === 'dynamic') return {kind: 'dynamic'};
    const resolution = yield* resolveImmutableExpression(node.definition.branch.value, inputs);
    if (resolution.kind === 'dynamic') return resolution;
    const branch = node.definition.branch;
    if (
        branch.allowedValues !== undefined
        && !branch.allowedValues.some((value) =>
            stableJson(value) === stableJson(resolution.value)
        )
    ) {
        throw new WorkflowReachabilityError(
            `Branch step "${node.id}" immutable value is outside allowedValues.`,
        );
    }
    const match = branch.cases.find((candidate) =>
        stableJson(candidate.value) === stableJson(resolution.value)
    );
    const target = match?.target ?? branch.default;
    if (target === undefined) {
        throw new WorkflowReachabilityError(
            `Branch step "${node.id}" immutable value has no target.`,
        );
    }
    return 'step' in target
        ? {kind: 'step', stepId: target.step}
        : {kind: 'workflow', workflowName: target.workflow};
}

function collectChildReferenceStatuses(
    node: CompiledWorkflowNode,
    status: ReachabilityStatus,
    branchSelection: BranchSelection | undefined,
    result: Map<string, ReachabilityStatus[]>,
): void {
    const add = (name: string, referenceStatus: ReachabilityStatus): void => {
        const statuses = result.get(name);
        if (statuses === undefined) {
            throw new WorkflowReachabilityError(
                `Step "${node.id}" references undeclared child workflow "${name}".`,
            );
        }
        statuses.push(referenceStatus);
    };
    if ('workflow' in node.definition) {
        add(node.definition.workflow, status);
        return;
    }
    if ('forEach' in node.definition) {
        add(node.definition.forEach.workflow, status);
        return;
    }
    if ('repeat' in node.definition) {
        add(node.definition.repeat.workflow, status);
        return;
    }
    if (!('branch' in node.definition)) return;
    const childNames = node.definition.branch.cases.flatMap(({target}) =>
        'workflow' in target ? [target.workflow] : []
    );
    if (
        node.definition.branch.default !== undefined
        && 'workflow' in node.definition.branch.default
    ) {
        childNames.push(node.definition.branch.default.workflow);
    }
    for (const childName of childNames) {
        const referenceStatus = status === 'pruned'
            ? 'pruned'
            : branchSelection?.kind === 'dynamic'
                ? 'dynamic'
                : branchSelection?.kind === 'workflow'
                    && branchSelection.workflowName === childName
                    ? 'reachable'
                    : 'pruned';
        add(childName, referenceStatus);
    }
}

function topologicalNodeOrder(graph: CompiledWorkflowGraph): string[] {
    const incoming = new Map(graph.nodes.map((node) => [node.id, 0]));
    const outgoing = new Map(graph.nodes.map((node) => [node.id, [] as string[]]));
    for (const edge of graph.edges) {
        incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
        outgoing.get(edge.from)?.push(edge.to);
    }
    const ordinal = new Map(graph.nodes.map((node) => [node.id, node.ordinal]));
    const ready = graph.nodes
        .filter((node) => incoming.get(node.id) === 0)
        .map((node) => node.id)
        .sort((left, right) =>
            (ordinal.get(left) ?? 0) - (ordinal.get(right) ?? 0)
            || left.localeCompare(right)
        );
    const result: string[] = [];
    while (ready.length > 0) {
        const nodeId = ready.shift();
        if (nodeId === undefined) break;
        result.push(nodeId);
        for (const target of outgoing.get(nodeId) ?? []) {
            const next = (incoming.get(target) ?? 0) - 1;
            incoming.set(target, next);
            if (next !== 0) continue;
            ready.push(target);
            ready.sort((left, right) =>
                (ordinal.get(left) ?? 0) - (ordinal.get(right) ?? 0)
                || left.localeCompare(right)
            );
        }
    }
    if (result.length !== graph.nodes.length) {
        throw new WorkflowReachabilityError(
            `Workflow "${graph.name}" reachability graph is cyclic.`,
        );
    }
    return result;
}

function idsWithStatus(
    statuses: ReadonlyMap<string, ReachabilityStatus>,
    status: ReachabilityStatus,
): string[] {
    return [...statuses.entries()]
        .filter(([, candidate]) => candidate === status)
        .map(([id]) => id)
        .sort();
}

function reachabilityAttestationBody(
    value: Pick<
        WorkflowEngineReachabilityAttestation,
        'acceptedInputDigest' | 'definitions'
    >,
): Pick<
    WorkflowEngineReachabilityAttestation,
    'acceptedInputDigest' | 'definitions'
> {
    return {
        acceptedInputDigest: value.acceptedInputDigest,
        definitions: value.definitions,
    };
}

function assertSortedUnique(
    values: readonly string[],
    context: z.RefinementCtx,
    path: PropertyKey[],
): void {
    const sorted = [...new Set(values)].sort();
    if (stableJson(sorted) === stableJson(values)) return;
    context.addIssue({
        code: 'custom',
        path,
        message: 'must contain unique values in lexical order',
    });
}

function assertDisjoint(
    groups: readonly (readonly string[])[],
    context: z.RefinementCtx,
    path: PropertyKey[],
): void {
    const values = groups.flat();
    if (new Set(values).size === values.length) return;
    context.addIssue({
        code: 'custom',
        path,
        message: 'reachability categories must be disjoint',
    });
}
