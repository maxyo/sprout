import ts from 'typescript';
import {z} from 'zod';
import type {WorkflowDevCatalog} from '../../../src/features/workflows/workflow-dev-catalog';
import type {CompiledWorkflowNode} from '../../../src/features/workflows/engine/compiler';
import {isRecord, stableSha256} from '../../../src/features/workflows/engine/common';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {compileZodScriptType} from '../../../src/features/workflows/engine/zod-script-bridge';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
    inspectWorkflowScriptType,
    workflowScriptEnvironmentDeclarations,
    type WorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {EvalWorkflowCheckpointObservationSchema} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import type {EvalCase, EvalCheck, WorkflowEvalCase} from './case-schema';

export type SelectorPathVerdict = {
    status: 'valid' | 'invalid' | 'unverifiable';
    reason: string | null;
};
type TypePathVerdict = SelectorPathVerdict & {types?: readonly ts.Type[]};
export type WorkflowSelector = {
    caseId: string;
    phase: 'main' | 'prelude';
    label: string;
    workflowName: string;
    stepId: string | null;
    field: string;
    kind: 'step' | 'output' | 'input' | 'workspace' | 'checkpoint' | 'checkpoint_wait';
    searchDescendants?: boolean;
};
export type WorkflowSelectorAudit = {
    catalogHash: string;
    workflowCases: number;
    selectors: Array<WorkflowSelector & SelectorPathVerdict>;
    dynamic: Array<{caseId: string; reason: string}>;
};
const valid = (): SelectorPathVerdict => ({status: 'valid', reason: null});
const invalid = (reason: string): SelectorPathVerdict => ({status: 'invalid', reason});
const unverifiable = (reason: string): SelectorPathVerdict => ({status: 'unverifiable', reason});

export function createWorkflowSelectorTypeInspector(environment: WorkflowScriptTypeEnvironmentDescriptor) {
    const resultType = environment.contractBindings.find(binding => binding.role === 'returns')?.scriptType ?? 'unknown';
    const declarations = workflowScriptEnvironmentDeclarations(environment)
        + ['steps', 'inputs'].filter(name => !environment.variables.some(variable => variable.name === name))
            .map(name => `\ndeclare const ${name}: unknown;`).join('')
        + `\ndeclare const __audit_output: ${resultType};`;
    const inspected = inspectWorkflowScriptType('({steps, inputs, result: __audit_output})', declarations);
    const walk = (type: ts.Type, segments: readonly string[]): TypePathVerdict => {
        if (type.flags & ts.TypeFlags.Never) return invalid('the selected type has no possible values');
        if (segments.length === 0) return {...valid(), types: [type]};
        if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return unverifiable('unknown value type');
        if (type.isUnion()) {
            const branches = type.types.filter(member => !(member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)))
                .map(member => walk(member, segments));
            const matches = branches.filter(branch => branch.status === 'valid');
            if (matches.length > 0) return {...valid(), types: matches.flatMap(match => match.types ?? [])};
            return branches.find(branch => branch.status === 'unverifiable')
                ?? branches[0] ?? invalid('no non-null branch contains the field');
        }
        const [field, ...rest] = segments;
        const symbol = inspected.checker.getPropertyOfType(type, field!);
        if (symbol) return walk(inspected.checker.getTypeOfSymbolAtLocation(symbol, inspected.expression), rest);
        const numeric = /^\d+$/u.test(field!);
        const index = inspected.checker.getIndexTypeOfType(type, numeric ? ts.IndexKind.Number : ts.IndexKind.String);
        if (index !== undefined) return numeric ? walk(index, rest) : unverifiable('open dictionary property');
        return invalid(`field ${field} is absent from closed type ${inspected.checker.typeToString(type).slice(0, 160)}`);
    };
    return (segments: readonly string[], workspace = false): SelectorPathVerdict => {
        const result = walk(inspected.type, segments);
        if (result.status !== 'valid' || !workspace) return {status: result.status, reason: result.reason};
        const variants = (result.types ?? []).map(type => {
            const fields = ['storage', 'path'].map(field => walk(type, [field]));
            return fields.find(field => field.status === 'invalid')
                ?? fields.find(field => field.status === 'unverifiable') ?? valid();
        });
        const verdict = variants.find(variant => variant.status === 'valid')
            ?? variants.find(variant => variant.status === 'unverifiable')
            ?? variants[0] ?? unverifiable('workspace type unavailable');
        return {status: verdict.status, reason: verdict.reason};
    };
}

export function collectWorkflowEvalSelectors(evalCase: WorkflowEvalCase): WorkflowSelector[] {
    const result: WorkflowSelector[] = [];
    const collectPhase = (
        content: Pick<WorkflowEvalCase, 'checks' | 'evidence'>,
        phase: WorkflowSelector['phase'],
    ): void => {
        const add = (label: string, workflowName: string, stepId: string | null, field = '',
            kind: WorkflowSelector['kind'] = 'output', searchDescendants = false): void => {
            result.push({caseId: evalCase.id, phase, label, workflowName, stepId, field, kind,
                ...(searchDescendants ? {searchDescendants} : {})});
        };
        const predicates = (check: {where: Record<string, unknown>; whereMatches: Record<string, string>},
            label: string, stepId: string | null, field: string): void => {
            for (const key of [...Object.keys(check.where), ...Object.keys(check.whereMatches)]) {
                add(`${label}.predicate`, evalCase.workflow.name, stepId, `${field}.0.${key}`);
            }
        };
        const collectCheck = (check: EvalCheck, index: number): void => {
            const label = `${phase}.checks[${index}].${check.kind}`;
            switch (check.kind) {
                case 'workflow_checkpoint': {
                    const assertion = check.assertion;
                    add(label, evalCase.workflow.name, null, assertion.field, 'checkpoint');
                    if (assertion.kind === 'output_collection_contains') {
                        for (const key of [...Object.keys(assertion.where), ...Object.keys(assertion.whereMatches)]) {
                            add(`${label}.predicate`, evalCase.workflow.name, null,
                                `${assertion.field}.0.${key}`, 'checkpoint');
                        }
                    }
                    break;
                }
                case 'workflow_step_output_equals':
                case 'workflow_step_output_number_range':
                case 'workflow_step_output_collection_contains':
                    add(label, evalCase.workflow.name, check.stepId, check.field ?? '');
                    if (check.kind === 'workflow_step_output_collection_contains') {
                        predicates(check, label, check.stepId, check.field);
                    }
                    break;
                case 'output_field_equals':
                case 'output_field_contains':
                case 'output_field_matches':
                case 'generated_code_cases':
                case 'output_collection_contains':
                    add(label, evalCase.workflow.name, null, check.field);
                    if (check.kind === 'output_collection_contains') predicates(check, label, null, check.field);
                    break;
                case 'llm_judge':
                    if ('outputFields' in check) for (const field of check.outputFields ?? []) {
                        add(`${label}.outputFields`, evalCase.workflow.name, null, field);
                    }
                    if ('evidenceSteps' in check) for (const step of check.evidenceSteps ?? []) {
                        add(`${label}.evidenceSteps`, step.workflowName, step.stepId, '', 'step');
                    }
                    if ('workspaceStepId' in check && check.workspaceStepId) {
                        add(`${label}.workspaceStepId`, evalCase.workflow.name, check.workspaceStepId, '', 'workspace');
                    }
                    break;
                case 'workflow_agent_call_count':
                    if (check.stepId) add(label, check.workflowName ?? evalCase.workflow.name,
                        check.stepId, '', 'step', check.workflowName === undefined);
                    break;
                case 'workflow_model_selection':
                    for (const rule of check.rules) if (rule.when) add(`${label}.when`,
                        rule.when.workflowName, rule.when.stepId, rule.when.outputField);
                    break;
                case 'workflow_evidence_transition':
                    for (const field of [check.field, check.ordinalField]) {
                        const [source, ...path] = field.split('.');
                        if (source === 'input' || source === 'output') {
                            add(label, check.workflowName, check.stepId, path.join('.'), source);
                        } else add(label, check.workflowName, check.stepId, '', 'step');
                    }
                    break;
            }
        };
        content.checks.forEach(collectCheck);
        for (const step of content.evidence?.steps ?? []) {
            add(`${phase}.evidence.steps`, step.workflowName, step.stepId, '', 'step');
            for (const field of step.outputFields) add(`${phase}.evidence.outputFields`, step.workflowName, step.stepId, field);
            for (const field of step.inputFields) add(`${phase}.evidence.inputFields`, step.workflowName, step.stepId, field, 'input');
        }
        const workspace = content.evidence?.workspace;
        if (workspace) for (const name of workspace.workflowNames ?? [workspace.workflowName!]) {
            add(`${phase}.evidence.workspace`, name, workspace.stepId, workspace.outputPath ?? '', 'workspace');
        }
    };
    collectPhase(evalCase, 'main');
    if (evalCase.checkpoint) {
        const {workflowName, stepId, captures} = evalCase.checkpoint;
        result.push({caseId: evalCase.id, phase: 'main', label: 'checkpoint.pending',
            workflowName, stepId, field: '', kind: 'checkpoint_wait'});
        for (const capture of captures) result.push({caseId: evalCase.id, phase: 'main',
            label: `checkpoint.captures.${capture.name}`, workflowName: capture.workflowName,
            stepId: capture.stepId, field: '', kind: 'step'});
    }
    if (evalCase.prelude) collectPhase(evalCase.prelude, 'prelude');
    return result;
}

type SelectorInspector = ReturnType<typeof createWorkflowSelectorTypeInspector>;
function createCheckpointInspector(schema: z.ZodType, name: string): SelectorInspector {
    const compiled = compileZodScriptType(schema, {
        contractId: `sprout://contracts/eval-selector-${name}`,
        schemaDigest: stableSha256(z.toJSONSchema(schema)), registry: new ZodContractRegistry(),
    });
    return createWorkflowSelectorTypeInspector(createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: compiled.namedTypes, variables: [], contractBindings: [{
            contractId: compiled.contractId, schemaDigest: compiled.schemaDigest,
            scriptType: compiled.scriptType, environmentDigest: compiled.environmentDigest, role: 'returns',
        }],
    }));
}
function inspectInput(selector: WorkflowSelector, node: CompiledWorkflowNode, inspect: SelectorInspector): SelectorPathVerdict {
    let value: unknown = 'with' in node.definition ? node.definition.with : undefined;
    if (value === undefined) return unverifiable('journal input is not described by with');
    const segments = selector.field.split('.');
    for (const [index, field] of segments.entries()) {
        if (typeof value === 'string' && value.startsWith('${')) {
            const directInput = /^\$\{(inputs(?:\.[A-Za-z_$][\w$]*)*)\}$/u.exec(value);
            return directInput ? inspect([...directInput[1]!.split('.'), ...segments.slice(index)])
                : unverifiable('input projected from an expression');
        }
        if (Array.isArray(value)) {
            if (!/^\d+$/u.test(field) || !Object.prototype.hasOwnProperty.call(value, field)) {
                return invalid(`input array has no index ${field}`);
            }
            value = value[Number(field)];
        } else {
            if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, field)) return invalid(`input with has no field ${field}`);
            value = value[field];
        }
    }
    return valid();
}

export function auditWorkflowEvalSelectors(
    loaded: Pick<WorkflowDevCatalog, 'catalog' | 'environments'>,
    cases: readonly EvalCase[],
): WorkflowSelectorAudit {
    const workflows = new Map(loaded.catalog.workflows.map(workflow => [workflow.name, workflow]));
    const inspectors = new Map<string, SelectorInspector>();
    let checkpointInspector: SelectorInspector | undefined;
    let captureInspector: SelectorInspector | undefined;
    const reachable = (from: string, to: string, seen = new Set<string>()): boolean => {
        if (from === to) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return (workflows.get(from)?.childWorkflowBindings ?? []).some(child => reachable(child.workflowName, to, seen));
    };
    const evaluate = (selector: WorkflowSelector, evalCase: WorkflowEvalCase): SelectorPathVerdict => {
        const root = evalCase.workflow.name;
        if (selector.kind === 'checkpoint') {
            if (!evalCase.checkpoint) return invalid('checkpoint assertion has no checkpoint specification');
            const [head, name, field, ...rest] = selector.field.split('.');
            if (head === 'captures' && name) {
                const capture = evalCase.checkpoint.captures.find(item => item.name === name);
                if (!capture) return invalid(`capture ${name} is absent from checkpoint specification`);
                if (field === 'output') return evaluate({...selector, kind: 'output',
                    workflowName: capture.workflowName, stepId: capture.stepId, field: rest.join('.')}, evalCase);
                captureInspector ??= createCheckpointInspector(
                    EvalWorkflowCheckpointObservationSchema.shape.captures.valueType, 'checkpoint-capture');
                return captureInspector(['result', ...(field ? [field, ...rest] : [])]);
            }
            checkpointInspector ??= createCheckpointInspector(EvalWorkflowCheckpointObservationSchema, 'checkpoint');
            return checkpointInspector(['result', ...selector.field.split('.')]);
        }
        const workflow = workflows.get(selector.workflowName);
        if (!workflow) return invalid('workflow is absent from compiled catalog');
        if (!reachable(root, workflow.name)) return unverifiable('workflow is not a statically declared descendant');
        const node = selector.stepId === null ? null : workflow.graph.nodes.find(step => step.id === selector.stepId);
        if (selector.stepId !== null && !node) {
            if (selector.searchDescendants && loaded.catalog.workflows.some(child => reachable(root, child.name)
                && child.graph.nodes.some(step => step.id === selector.stepId))) return valid();
            return invalid('step is absent from compiled graph');
        }
        if (selector.kind === 'step') return valid();
        if (selector.kind === 'checkpoint_wait') return node?.kind === 'questionSet'
            ? valid() : invalid('checkpoint pending step is not a questionSet');
        let inspect = inspectors.get(workflow.name);
        if (!inspect) {
            const environment = loaded.environments.get(workflow.name)?.descriptor;
            if (!environment) return unverifiable('compiler type environment is unavailable');
            inspect = createWorkflowSelectorTypeInspector(environment);
            inspectors.set(workflow.name, inspect);
        }
        if (selector.kind === 'input') return node ? inspectInput(selector, node, inspect)
            : unverifiable('input selector has no producer step');
        const prefix = selector.stepId === null ? ['result'] : ['steps', selector.stepId, 'output'];
        return inspect([...prefix, ...(selector.field ? selector.field.split('.') : [])], selector.kind === 'workspace');
    };
    const workflowCases = cases.filter((evalCase): evalCase is WorkflowEvalCase => evalCase.type === 'workflow');
    return {
        catalogHash: loaded.catalog.catalogSnapshotHash,
        workflowCases: workflowCases.length,
        selectors: workflowCases.flatMap(evalCase => collectWorkflowEvalSelectors(evalCase)
            .map(selector => ({...selector, ...evaluate(selector, evalCase)}))),
        dynamic: cases.filter(evalCase => evalCase.type === 'dynamic_workflow').map(evalCase => ({
            caseId: evalCase.id, reason: 'generated graph and output schema require runtime evidence',
        })),
    };
}
