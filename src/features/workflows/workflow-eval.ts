import {isRecord, WorkflowValueSchema, type WorkflowValue} from './engine/common';
import {
    WorkflowToolExecutionSchema,
    type CompiledWorkflowNode,
    type WorkflowToolExecution,
} from './engine/compiler';
import {projectWorkflowMutationReport} from './engine/mutation-report';
import {WorkflowStepRuntimeSchema, type WorkflowStepRuntime} from './engine/workflow-step-runtime';
import {
    resolveWorkflowValueAsync,
    buildWorkflowStepInputAsync,
    resolveWorkflowValueSelectAsync,
} from './engine/data-transfer';
import {
    evaluateWorkflowExpression,
    evaluateWorkflowExpressionAsync,
    evaluateWorkflowCodeAsync,
    type WorkflowExpressionScope,
} from './engine/expression';
import {
    checkWorkflowScriptExpression,
} from './engine/workflow-script-type-environment';
import {
    collectConditionalWorkflowDevSteps,
    errorMessage,
    normalizeWorkflowDevContractValue,
    requireWorkflowDevRecord,
    resolveWorkflowDevStepOutputBinding,
    WorkflowDevToolError,
    type WorkflowDevStepOutputBinding,
    type WorkflowDevTarget,
} from './workflow-dev-catalog';
import {
    collectWorkflowStepEvaluables,
    type WorkflowStepEvaluable,
} from './workflow-step-expressions';

const DEV_RUN_ID = '00000000-0000-4000-8000-000000000000';
const DEV_RUN_STARTED_AT = '1970-01-01T00:00:00.000Z';

const STEP_ENVELOPE_OUTPUT = '$output';
const STEP_ENVELOPE_EXECUTION = '$execution';
const STEP_ENVELOPE_SESSION_REF = '$sessionRef';
const STEP_ENVELOPE_RUNTIME = '$runtime';

export type WorkflowEvalSlotResult = Readonly<{
    slot: string;
    kind: WorkflowStepEvaluable['kind'];
    status: 'evaluated' | 'skipped';
    value?: unknown;
    reason?: string;
}>;

export type WorkflowEvalStepResult = Readonly<{
    mode: 'step';
    workflow: string;
    environmentDigest: string;
    step: string;
    stepKind: CompiledWorkflowNode['kind'];
    admitted: boolean;
    slots: readonly WorkflowEvalSlotResult[];
}>;

export type WorkflowEvalExpressionResult = Readonly<{
    mode: 'expr';
    workflow: string;
    environmentDigest: string;
    source: string;
    type: string;
    value: unknown;
}>;

export type WorkflowEvalResult =
    | WorkflowEvalStepResult
    | WorkflowEvalExpressionResult;

export type WorkflowEvalFixture = Readonly<{
    inputs: unknown;
    steps?: Readonly<Record<string, unknown>>;
    roots?: Readonly<Record<string, unknown>>;
}>;

/**
 * The evaluation scope a run would see, assembled from a fixture instead of
 * from executed steps. Same roots, same shape: `steps.<id>` carries `output`,
 * `sessionRef`, `execution`, `runtime`, and the non-null `outcome` alias.
 */
export function buildWorkflowEvalScope(
    target: WorkflowDevTarget,
    fixture: WorkflowEvalFixture,
): WorkflowExpressionScope {
    const inputs = normalizeWorkflowDevContractValue(
        target,
        target.workflow.graph.inputSchema,
        fixture.inputs,
        'Workflow inputs',
    );
    const conditional = collectConditionalWorkflowDevSteps(target.workflow);
    const nodesById = new Map(
        target.workflow.graph.nodes.map((node) => [node.id, node]),
    );
    const steps: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [stepId, raw] of Object.entries(fixture.steps ?? {})) {
        const node = nodesById.get(stepId);
        if (node === undefined) {
            throw new WorkflowDevToolError(
                `Step fixture names "${stepId}", which workflow `
                + `"${target.workflow.name}" does not declare.`,
            );
        }
        const envelope = readStepEnvelope(raw);
        const output = normalizeStepOutput(
            target,
            node,
            envelope.output,
            conditional.has(stepId),
        );
        steps[stepId] = {
            output,
            sessionRef: envelope.sessionRef,
            runtime: normalizeStepRuntime(envelope.runtime, stepId),
            execution: envelope.execution,
            outcome: {output, execution: envelope.execution, failure: null},
            report: projectWorkflowMutationReport(
                normalizeStepExecution(envelope.execution, stepId),
            ),
        };
    }

    const roots = fixture.roots ?? {};
    const scope: Record<string, unknown> = {
        inputs,
        context: roots['context'] ?? {},
        run: roots['run'] ?? {
            id: DEV_RUN_ID,
            workflowName: target.workflow.name,
            startedAt: DEV_RUN_STARTED_AT,
        },
        steps,
    };
    for (const name of ['item', 'index', 'accumulator', 'iteration', 'session']) {
        if (name in roots) scope[name] = roots[name];
    }
    return Object.freeze(scope);
}

export async function evaluateWorkflowStepExpressions(
    target: WorkflowDevTarget,
    scope: WorkflowExpressionScope,
    stepId: string,
): Promise<WorkflowEvalStepResult> {
    const node = target.workflow.graph.nodes.find((entry) => entry.id === stepId);
    if (node === undefined) {
        throw new WorkflowDevToolError(
            `Workflow "${target.workflow.name}" has no step "${stepId}". `
            + `Steps: ${target.workflow.graph.nodes.map((entry) => entry.id).join(', ')}.`,
        );
    }
    const slots: WorkflowEvalSlotResult[] = [];
    let admitted = true;
    for (const evaluable of collectWorkflowStepEvaluables(node)) {
        if (!admitted) {
            slots.push({
                slot: evaluable.slot,
                kind: evaluable.kind,
                status: 'skipped',
                reason: 'step is not admitted by its when guard',
            });
            continue;
        }
        const rawValue = await evaluateSlot(evaluable, scope, node.id);
        const value = evaluable.kind === 'code'
            ? normalizeWorkflowDevContractValue(target, evaluable.outputSchema, rawValue, `Step "${node.id}" output`)
            : rawValue;
        slots.push({
            slot: evaluable.slot,
            kind: evaluable.kind,
            status: 'evaluated',
            value,
        });
        if (isWhenSlot(evaluable.slot) && value === false) admitted = false;
    }
    return Object.freeze({
        mode: 'step',
        workflow: target.workflow.name,
        environmentDigest: target.environment.digest,
        step: node.id,
        stepKind: node.kind,
        admitted,
        slots: Object.freeze(slots),
    });
}

export function evaluateWorkflowDevExpression(
    target: WorkflowDevTarget,
    scope: WorkflowExpressionScope,
    source: string,
): WorkflowEvalExpressionResult {
    const wrapped = wrapWorkflowExpression(source);
    const checked = checkWorkflowScriptExpression(wrapped, target.environment);
    let value: unknown;
    try {
        value = evaluateWorkflowExpression(wrapped, scope);
    } catch (error) {
        throw new WorkflowDevToolError(
            `Expression ${wrapped} failed to evaluate: ${errorMessage(error)}`,
            error,
        );
    }
    return Object.freeze({
        mode: 'expr',
        workflow: target.workflow.name,
        environmentDigest: target.environment.digest,
        source: wrapped,
        type: checked.type,
        value,
    });
}

export function wrapWorkflowExpression(source: string): string {
    const trimmed = source.trim();
    if (trimmed.length === 0) {
        throw new WorkflowDevToolError('Expression must not be empty.');
    }
    return trimmed.startsWith('${') && trimmed.endsWith('}')
        ? trimmed
        : `\${${trimmed}}`;
}

async function evaluateSlot(
    evaluable: WorkflowStepEvaluable,
    scope: WorkflowExpressionScope,
    stepId: string,
): Promise<unknown> {
    try {
        if (evaluable.kind === 'expression') {
            const value = await evaluateWorkflowExpressionAsync(evaluable.source, scope);
            if (evaluable.expect === 'bool' && typeof value !== 'boolean') {
                throw new Error(`expected a bool, got ${describeValue(value)}`);
            }
            return value;
        }
        if (evaluable.kind === 'template') {
            return await resolveWorkflowValueAsync(
                evaluable.value, scope, evaluateWorkflowExpressionAsync,
                `Step "${stepId}" ${evaluable.slot} select`,
            );
        }
        if (evaluable.kind === 'code') {
            const inputs = await buildWorkflowStepInputAsync({with: evaluable.with}, scope);
            return await evaluateWorkflowCodeAsync(evaluable.source, inputs);
        }
        return await resolveWorkflowValueSelectAsync(
            evaluable.rows,
            scope,
            undefined,
            `Step "${stepId}" select`,
        );
    } catch (error) {
        throw new WorkflowDevToolError(
            `Step "${stepId}" ${evaluable.slot} failed: ${errorMessage(error)}`,
            error,
        );
    }
}

function describeValue(value: unknown): string {
    if (value === undefined) return 'undefined';
    return JSON.stringify(value);
}

function isWhenSlot(slot: string): boolean {
    return slot === 'when' || slot === 'questionSet.when';
}

type StepEnvelope = Readonly<{
    output: unknown;
    execution: unknown;
    sessionRef: unknown;
    runtime: unknown;
}>;

/**
 * A fixture step value is the step output. The `$output`/`$execution`/
 * `$sessionRef`/`$runtime` envelope supplies metadata a plain output cannot carry.
 */
function readStepEnvelope(raw: unknown): StepEnvelope {
    if (isRecord(raw) && STEP_ENVELOPE_OUTPUT in raw) {
        return {
            output: raw[STEP_ENVELOPE_OUTPUT],
            execution: raw[STEP_ENVELOPE_EXECUTION] ?? null,
            sessionRef: raw[STEP_ENVELOPE_SESSION_REF] ?? null,
            runtime: raw[STEP_ENVELOPE_RUNTIME] ?? {finishedAt: null},
        };
    }
    return {output: raw, execution: null, sessionRef: null, runtime: {finishedAt: null}};
}

function normalizeStepRuntime(value: unknown, stepId: string): WorkflowStepRuntime {
    const parsed = WorkflowStepRuntimeSchema.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowDevToolError(`Step "${stepId}" fixture has invalid "${STEP_ENVELOPE_RUNTIME}": ${parsed.error.message}`);
    }
    return parsed.data;
}

/**
 * `steps.<id>.report` is derived from the execution envelope, so a fixture that
 * carries `$execution` has to carry it in the exact runtime shape — otherwise
 * the report a fixture proves would not be the report a run produces.
 */
function normalizeStepExecution(
    value: unknown,
    stepId: string,
): WorkflowToolExecution | null {
    if (value === null || value === undefined) return null;
    const parsed = WorkflowToolExecutionSchema.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowDevToolError(
            `Step "${stepId}" fixture carries a "${STEP_ENVELOPE_EXECUTION}" value that is `
            + `not a mutation execution envelope: ${parsed.error.message}`,
        );
    }
    return parsed.data;
}

function normalizeStepOutput(
    target: WorkflowDevTarget,
    node: CompiledWorkflowNode,
    value: unknown,
    conditional: boolean,
): WorkflowValue {
    const label = `Step "${node.id}" output`;
    if (value === null) {
        if (conditional) return null;
        throw new WorkflowDevToolError(
            `${label} cannot be null: the step is unconditional and its Tool does `
            + 'not return on failure.',
        );
    }
    const binding = resolveWorkflowDevStepOutputBinding(target, node);
    return normalizeBoundValue(target, binding, value, label);
}

function normalizeBoundValue(
    target: WorkflowDevTarget,
    binding: WorkflowDevStepOutputBinding,
    value: unknown,
    label: string,
): WorkflowValue {
    if (binding.kind === 'contract') {
        return normalizeWorkflowDevContractValue(
            target,
            binding.contractId,
            value,
            label,
        );
    }
    if (binding.kind === 'forEach') {
        const record = requireWorkflowDevRecord(value, label);
        const completed = record['completed'];
        if (!Array.isArray(completed)) {
            throw new WorkflowDevToolError(`${label}.completed must be an array.`);
        }
        return {
            completed: completed.map((entry, index) => {
                const item = requireWorkflowDevRecord(
                    entry,
                    `${label}.completed[${index}]`,
                );
                if (typeof item['key'] !== 'string') {
                    throw new WorkflowDevToolError(
                        `${label}.completed[${index}].key must be a string.`,
                    );
                }
                return {
                    key: item['key'],
                    output: normalizeWorkflowDevContractValue(
                        target,
                        binding.itemContractId,
                        item['output'],
                        `${label}.completed[${index}].output`,
                    ),
                };
            }),
            missingKeys: requireStringArray(
                record['missingKeys'] ?? [],
                `${label}.missingKeys`,
            ),
        };
    }
    if (binding.kind === 'repeat') {
        const record = requireWorkflowDevRecord(value, label);
        return {
            accumulator: normalizeWorkflowDevContractValue(
                target,
                binding.accumulatorContractId,
                record['accumulator'],
                `${label}.accumulator`,
            ),
            iterations: requireNumber(record['iterations'] ?? 0, `${label}.iterations`),
            maxIterationsReached: record['maxIterationsReached'] === true,
        };
    }
    const parsed = WorkflowValueSchema.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowDevToolError(`${label} must be a JSON-safe value.`);
    }
    return parsed.data;
}

function requireStringArray(value: unknown, label: string): string[] {
    if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
        return [...value] as string[];
    }
    throw new WorkflowDevToolError(`${label} must be an array of strings.`);
}

function requireNumber(value: unknown, label: string): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new WorkflowDevToolError(`${label} must be a finite number.`);
}
