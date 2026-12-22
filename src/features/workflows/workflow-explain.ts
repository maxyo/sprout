import type {CompiledWorkflowNode} from './engine/compiler';
import {
    collectConditionalWorkflowDevSteps,
    resolveWorkflowDevStepOutputBinding,
    topologicalWorkflowDevSteps,
    WorkflowDevToolError,
    type WorkflowDevTarget,
} from './workflow-dev-catalog';
import {
    createWorkflowScriptTypeView,
    type WorkflowScriptFieldView,
    type WorkflowScriptTypeView,
} from './workflow-script-type-view';
import {
    collectWorkflowStepEvaluables,
    workflowStepEvaluableSources,
} from './workflow-step-expressions';

export type WorkflowExplainEdgeView = Readonly<{
    stepId: string;
    kind: 'branch' | 'data' | 'sequence';
}>;

export type WorkflowExplainTypeView = Readonly<{
    scriptType: string;
    display: string;
    contractId: string | null;
    fields: readonly WorkflowScriptFieldView[];
}>;

export type WorkflowExplainStepView = Readonly<{
    id: string;
    kind: CompiledWorkflowNode['kind'];
    ordinal: number;
    detail: string;
    report: string;
    effectKinds: readonly string[];
    conditional: boolean;
    conditionalReasons: readonly string[];
    dependsOn: readonly WorkflowExplainEdgeView[];
    feeds: readonly WorkflowExplainEdgeView[];
    producesContractId: string | null;
    output: WorkflowExplainTypeView;
    expressions: readonly Readonly<{
        slot: string;
        kind: 'expression' | 'template' | 'select' | 'code';
        sources: readonly string[];
    }>[];
}>;

export type WorkflowExplainView = Readonly<{
    name: string;
    entrypoint: boolean;
    packageName: string;
    packageVersion: string;
    relativePath: string;
    graphDigest: string;
    definitionDigest: string;
    inputSchema: string;
    outputSchema: string;
    inputType: WorkflowExplainTypeView;
    outputType: WorkflowExplainTypeView;
    environmentDigest: string;
    namedTypeCount: number;
    roots: readonly Readonly<{name: string; scriptType: string; display: string}>[];
    preflightAssertions: readonly string[];
    steps: readonly WorkflowExplainStepView[];
}>;

export function buildWorkflowExplainView(
    target: WorkflowDevTarget,
): WorkflowExplainView {
    const {workflow, environment} = target;
    const types = createWorkflowScriptTypeView(environment);
    const conditional = collectConditionalWorkflowDevSteps(workflow);
    const branchOwners = collectBranchOwners(workflow.graph.nodes);
    const stepScriptTypes = resolveStepScriptTypes(environment, types);

    const incoming = new Map<string, WorkflowExplainEdgeView[]>();
    const outgoing = new Map<string, WorkflowExplainEdgeView[]>();
    for (const edge of workflow.graph.edges) {
        incoming.set(edge.to, [
            ...(incoming.get(edge.to) ?? []),
            {stepId: edge.from, kind: edge.kind},
        ]);
        outgoing.set(edge.from, [
            ...(outgoing.get(edge.from) ?? []),
            {stepId: edge.to, kind: edge.kind},
        ]);
    }

    const steps = topologicalWorkflowDevSteps(workflow).map((node) => {
        const reasons: string[] = [];
        const definition = node.definition;
        if ('when' in definition && definition.when !== undefined) reasons.push('when');
        if (
            'questionSet' in definition
            && definition.questionSet.when !== undefined
        ) {
            reasons.push('questionSet.when');
        }
        for (const owner of branchOwners.get(node.id) ?? []) {
            reasons.push(`branch target of "${owner}"`);
        }
        const binding = resolveWorkflowDevStepOutputBinding(target, node);
        return Object.freeze({
            id: node.id,
            kind: node.kind,
            ordinal: node.ordinal,
            detail: describeStepDetail(node),
            report: definition.report,
            effectKinds: node.effectKinds,
            conditional: conditional.has(node.id),
            conditionalReasons: Object.freeze(reasons),
            dependsOn: Object.freeze(sortEdges(incoming.get(node.id) ?? [])),
            feeds: Object.freeze(sortEdges(outgoing.get(node.id) ?? [])),
            producesContractId: binding.kind === 'contract'
                ? binding.contractId
                : binding.kind === 'forEach'
                    ? binding.itemContractId
                    : binding.kind === 'repeat'
                        ? binding.accumulatorContractId
                        : null,
            output: describeType(types, stepScriptTypes.get(node.id) ?? 'unknown'),
            expressions: Object.freeze(collectWorkflowStepEvaluables(node)
                .map((evaluable) => Object.freeze({
                    slot: evaluable.slot,
                    kind: evaluable.kind,
                    sources: Object.freeze([...workflowStepEvaluableSources(evaluable)]),
                }))),
        });
    });

    return Object.freeze({
        name: workflow.name,
        entrypoint: workflow.entrypoint,
        packageName: workflow.packageName,
        packageVersion: workflow.packageVersion,
        relativePath: workflow.relativePath,
        graphDigest: workflow.graph.graphDigest,
        definitionDigest: workflow.graph.definitionDigest,
        inputSchema: workflow.graph.inputSchema,
        outputSchema: workflow.graph.outputSchema,
        inputType: describeType(
            types,
            environment.variables.find((variable) => variable.name === 'inputs')?.type
            ?? 'unknown',
        ),
        outputType: describeType(
            types,
            environment.contractBindings.find((binding) => binding.role === 'returns')
                ?.scriptType ?? 'unknown',
        ),
        environmentDigest: environment.digest,
        namedTypeCount: environment.namedTypes.length,
        roots: Object.freeze(environment.variables.map((variable) => Object.freeze({
            name: variable.name,
            scriptType: variable.type,
            display: types.describe(variable.type),
        }))),
        preflightAssertions: Object.freeze(
            workflow.graph.preflight.assert.map((assertion) => assertion.message),
        ),
        steps: Object.freeze(steps),
    });
}

export function selectWorkflowExplainStep(
    view: WorkflowExplainView,
    stepId: string,
): WorkflowExplainStepView {
    const step = view.steps.find((entry) => entry.id === stepId);
    if (step !== undefined) return step;
    throw new WorkflowDevToolError(
        `Workflow "${view.name}" has no step "${stepId}". `
        + `Steps: ${view.steps.map((entry) => entry.id).join(', ')}.`,
    );
}

export function renderWorkflowExplainText(view: WorkflowExplainView): string {
    const lines: string[] = [
        `workflow   ${view.name}${view.entrypoint ? ' (entrypoint)' : ''}`,
        `package    ${view.packageName}@${view.packageVersion}`,
        `source     ${view.relativePath}`,
        `digests    graph ${view.graphDigest} · definition ${view.definitionDigest}`,
        `inputs     ${view.inputSchema}`,
        `returns    ${view.outputSchema}`,
        `js env     ${view.environmentDigest} · ${view.namedTypeCount} named types`,
        '',
        'roots',
    ];
    for (const root of view.roots) {
        lines.push(`  ${root.name.padEnd(12)} ${root.display}`);
    }
    if (view.preflightAssertions.length > 0) {
        lines.push('', 'preflight assertions');
        for (const message of view.preflightAssertions) lines.push(`  ${message}`);
    }
    lines.push('', `steps (topological order, ${view.steps.length})`);
    for (const [index, step] of view.steps.entries()) {
        lines.push('', ...renderStepBlock(view, step, index + 1, false));
    }
    return `${lines.join('\n')}\n`;
}

export function renderWorkflowExplainStepText(
    view: WorkflowExplainView,
    step: WorkflowExplainStepView,
    types: WorkflowScriptTypeView,
): string {
    const position = view.steps.findIndex((entry) => entry.id === step.id) + 1;
    const lines: string[] = [
        `workflow   ${view.name} · step ${step.id}`,
        `package    ${view.packageName}@${view.packageVersion}`,
        `js env     ${view.environmentDigest}`,
        '',
        ...renderStepBlock(view, step, position, true),
        '',
        'roots visible to this step',
    ];
    for (const root of view.roots) {
        lines.push(`  ${root.name.padEnd(12)} ${root.display}`);
        // `steps` gets its own section below; expanding it here would print
        // every step twice.
        if (root.name === 'steps') continue;
        for (const line of types.expand(root.scriptType, 3, '  ')) {
            lines.push(`    ${line}`);
        }
    }
    lines.push('', 'steps visible before this one');
    const preceding = view.steps.slice(0, Math.max(position - 1, 0));
    if (preceding.length === 0) lines.push('  —');
    for (const earlier of preceding) {
        lines.push(
            `  steps.${earlier.id}.output`.padEnd(40)
            + `${earlier.output.display}${earlier.conditional ? ' (nullable)' : ''}`,
        );
    }
    return `${lines.join('\n')}\n`;
}

function renderStepBlock(
    view: WorkflowExplainView,
    step: WorkflowExplainStepView,
    position: number,
    detailed: boolean,
): readonly string[] {
    const stepsById = new Map(view.steps.map((entry) => [entry.id, entry]));
    const lines: string[] = [
        `${String(position).padStart(3)}  ${step.id}  ·  ${step.detail}`
        + (step.effectKinds.length === 0 ? '' : `  ·  effects ${step.effectKinds.join(', ')}`)
        + (step.report === 'internal' ? '  ·  report internal' : ''),
    ];
    lines.push(`       depends   ${step.dependsOn.length === 0
        ? '—'
        : step.dependsOn
            .map((edge) => `${edge.stepId} (${edge.kind})`)
            .join(', ')}`);
    lines.push(`       feeds     ${step.feeds.length === 0
        ? '—'
        : step.feeds.map((edge) => `${edge.stepId} (${edge.kind})`).join(', ')}`);
    lines.push(`       admission ${step.conditional
        ? `conditional — ${step.conditionalReasons.join(', ')}; output is nullable`
        : 'unconditional'}`);
    const produces = step.producesContractId === null
        || step.producesContractId === step.output.display
        ? ''
        : ` (produces ${step.producesContractId})`;
    lines.push(`       output    ${step.output.display}${produces}`);
    for (const field of step.output.fields) {
        lines.push(`                   ${field.name}: ${field.display}`);
    }
    for (const dependency of step.dependsOn) {
        const earlier = stepsById.get(dependency.stepId);
        if (earlier === undefined || dependency.kind === 'sequence') continue;
        lines.push(
            `       reads     steps.${dependency.stepId}.output`
            + ` → ${earlier.output.display}`,
        );
    }
    if (!detailed) return lines;
    lines.push('       expressions');
    if (step.expressions.length === 0) lines.push('         —');
    for (const expression of step.expressions) {
        lines.push(`         ${expression.slot} (${expression.kind})`);
        for (const source of expression.sources) {
            lines.push(`           ${source.replace(/\s+/gu, ' ')}`);
        }
    }
    return lines;
}

function describeType(
    types: WorkflowScriptTypeView,
    scriptType: string,
): WorkflowExplainTypeView {
    return Object.freeze({
        scriptType,
        display: types.describe(scriptType),
        contractId: types.contractIdOf(scriptType),
        fields: Object.freeze([...(types.fieldsOf(scriptType) ?? [])]),
    });
}

function resolveStepScriptTypes(
    environment: WorkflowDevTarget['environment'],
    types: WorkflowScriptTypeView,
): ReadonlyMap<string, string> {
    const stepsType = environment.variables
        .find((variable) => variable.name === 'steps')?.type;
    const resolved = new Map<string, string>();
    if (stepsType === undefined) return resolved;
    for (const stepField of types.fieldsOf(stepsType) ?? []) {
        const outputField = (types.fieldsOf(stepField.type) ?? [])
            .find((field) => field.name === 'output');
        resolved.set(stepField.name, outputField?.type ?? 'unknown');
    }
    return resolved;
}

function collectBranchOwners(
    nodes: readonly CompiledWorkflowNode[],
): ReadonlyMap<string, readonly string[]> {
    const owners = new Map<string, string[]>();
    for (const node of nodes) {
        const definition = node.definition;
        if (!('branch' in definition)) continue;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
        ]) {
            if (!('step' in target)) continue;
            owners.set(target.step, [...(owners.get(target.step) ?? []), node.id]);
        }
    }
    return owners;
}

function describeStepDetail(node: CompiledWorkflowNode): string {
    const definition = node.definition;
    if ('tool' in definition) {
        const effect = node.toolDescriptor?.effect ?? 'read';
        return `tool ${definition.tool} (${effect})`;
    }
    if ('agent' in definition) return `agent ${definition.agent}`;
    if ('workflow' in definition) {
        return `workflow ${definition.workflow} (${definition.execution})`;
    }
    if ('branch' in definition) {
        return `branch on ${definition.branch.value.replace(/\s+/gu, ' ')}`;
    }
    if ('forEach' in definition) {
        return `forEach ${definition.forEach.workflow}`
            + ` (max ${definition.forEach.maxItems}, concurrency `
            + `${definition.forEach.maxConcurrency})`;
    }
    if ('repeat' in definition) {
        if (definition.repeat.synthesizedBy === 'dialog') {
            return `dialog ${definition.repeat.workflow}`
                + ` (max ${definition.repeat.maxIterations} turns)`;
        }
        return `repeat ${definition.repeat.workflow}`
            + ` (max ${definition.repeat.maxIterations})`;
    }
    if ('questionSet' in definition) {
        return `questionSet (${definition.questionSet.policy}`
            + `${definition.questionSet.mode === 'reply' ? ', reply in thread' : ''})`;
    }
    return 'select' in definition ? 'value (select table)' : 'value';
}

function sortEdges(
    edges: readonly WorkflowExplainEdgeView[],
): WorkflowExplainEdgeView[] {
    return [...edges].sort((left, right) =>
        left.stepId.localeCompare(right.stepId)
        || left.kind.localeCompare(right.kind)
    );
}
