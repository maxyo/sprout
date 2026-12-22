import {isRecord} from './common';
import {
    evaluateWorkflowExpression,
    evaluateWorkflowExpressionAsync,
    extractWorkflowExpressions,
    type WorkflowExpressionScope,
} from './expression';
import {
    isWorkflowValueSelect,
    type WorkflowReturns,
    type WorkflowSelectableValue,
    type WorkflowValueSelectRow,
    type WorkflowWith,
} from './dsl';
import {
    compileWorkflowJsonSchema,
    formatWorkflowJsonSchemaValidationError,
    type CompiledWorkflowJsonSchema,
} from './json-schema-validation';
import {
    assertSafeWorkflowObjectKey,
    materializeWorkflowObjectValue,
    WorkflowObjectMaterializationError,
} from './object-materialization';

export type WorkflowDataTransfer = {
    with?: WorkflowWith;
};

export class WorkflowDataTransferError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowDataTransferError';
    }
}

export class WorkflowValueSelectError extends WorkflowDataTransferError {
    public constructor(
        message: string,
        public readonly kind: 'condition' | 'invariant',
    ) {
        super(message);
        this.name = 'WorkflowValueSelectError';
    }
}

export type AsyncWorkflowExpressionEvaluator = (
    source: string,
    scope: WorkflowExpressionScope,
) => Promise<unknown>;

export const DEFAULT_WORKFLOW_SELECT_LABEL = 'Workflow select';

const WORKFLOW_WITH_SELECT_LABEL = 'Workflow with select';

export function resolveWorkflowValue(
    value: WorkflowSelectableValue,
    scope: WorkflowExpressionScope,
    label: string = DEFAULT_WORKFLOW_SELECT_LABEL,
    path = '$',
): unknown {
    if (isWorkflowValueSelect(value)) {
        return resolveWorkflowValueSelect(value.select, scope, label, path);
    }
    if (typeof value === 'string') return resolveWorkflowString(value, scope);
    if (Array.isArray(value)) {
        return value.map((entry, index) =>
            resolveWorkflowValue(entry, scope, label, `${path}[${index}]`)
        );
    }
    if (isRecord(value)) {
        const resolved = Object.create(null) as Record<string, unknown>;
        for (const [key, entry] of Object.entries(value)) {
            assertSafeDataTransferKey(key);
            const keyPath = `${path}[${JSON.stringify(key)}]`;
            const nested = resolveWorkflowValue(entry, scope, label, keyPath);
            if (nested !== undefined) {
                resolved[key] = materializeDataTransferValue(nested, keyPath);
            }
        }
        return resolved;
    }
    return value;
}

export async function resolveWorkflowValueAsync(
    value: WorkflowSelectableValue,
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator = evaluateWorkflowExpressionAsync,
    label: string = DEFAULT_WORKFLOW_SELECT_LABEL,
    path = '$',
): Promise<unknown> {
    if (isWorkflowValueSelect(value)) {
        return resolveWorkflowSelectAsync(value.select, scope, evaluate, label, path);
    }
    if (typeof value === 'string') return resolveWorkflowStringAsync(value, scope, evaluate);
    if (Array.isArray(value)) {
        const resolved: unknown[] = [];
        for (const [index, entry] of value.entries()) {
            resolved.push(await resolveWorkflowValueAsync(
                entry,
                scope,
                evaluate,
                label,
                `${path}[${index}]`,
            ));
        }
        return resolved;
    }
    if (isRecord(value)) {
        const resolved = Object.create(null) as Record<string, unknown>;
        for (const [key, entry] of Object.entries(value)) {
            assertSafeDataTransferKey(key);
            const keyPath = `${path}[${JSON.stringify(key)}]`;
            const nested = await resolveWorkflowValueAsync(
                entry,
                scope,
                evaluate,
                label,
                keyPath,
            );
            if (nested !== undefined) {
                resolved[key] = materializeDataTransferValue(nested, keyPath);
            }
        }
        return resolved;
    }
    return value;
}

export async function resolveWorkflowObjectExpressionAsync(
    expression: string,
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator = evaluateWorkflowExpressionAsync,
): Promise<Record<string, unknown>> {
    const materialized = materializeDataTransferValue(
        await evaluate(expression, scope),
        '$',
    );
    if (!isRecord(materialized)) {
        throw new WorkflowDataTransferError(
            'workflow object expression must resolve to an object.',
        );
    }
    return materialized;
}

export function resolveWorkflowObjectExpression(
    expression: string,
    scope: WorkflowExpressionScope,
): Record<string, unknown> {
    const materialized = materializeDataTransferValue(
        evaluateWorkflowExpression(expression, scope),
        '$',
    );
    if (!isRecord(materialized)) {
        throw new WorkflowDataTransferError(
            'workflow object expression must resolve to an object.',
        );
    }
    return materialized;
}

export async function resolveWorkflowValueSelectAsync(
    rows: readonly WorkflowValueSelectRow[],
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator = evaluateWorkflowExpressionAsync,
    label: string = DEFAULT_WORKFLOW_SELECT_LABEL,
): Promise<unknown> {
    return resolveWorkflowSelectAsync(rows, scope, evaluate, label, '$');
}

export async function resolveWorkflowReturnsAsync(
    value: WorkflowReturns,
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator = evaluateWorkflowExpressionAsync,
    label = 'Workflow returns select',
): Promise<unknown> {
    return resolveWorkflowValueAsync(value, scope, evaluate, label, '$');
}

/** Labels a nested table by its authoring position; a root table keeps its label. */
function workflowSelectLabel(label: string, path: string): string {
    return path === '$' ? label : `${label} at ${path}`;
}

function resolveWorkflowValueSelect(
    rows: readonly WorkflowValueSelectRow[],
    scope: WorkflowExpressionScope,
    label: string,
    path: string,
): unknown {
    const selectLabel = workflowSelectLabel(label, path);
    assertWorkflowValueSelectInvariant(rows, selectLabel);
    for (const [index, row] of rows.entries()) {
        if (row.when !== undefined) {
            const condition = evaluateWorkflowExpression(row.when, scope);
            if (typeof condition !== 'boolean') {
                throw new WorkflowValueSelectError(
                    `${selectLabel} row ${index + 1} when must resolve to a boolean.`,
                    'condition',
                );
            }
            if (!condition) continue;
        }
        return resolveWorkflowValue(
            row.value,
            scope,
            label,
            `${path}.select[${index}].value`,
        );
    }
    throw new WorkflowValueSelectError(
        `${selectLabel} did not select a value despite its required default row.`,
        'invariant',
    );
}

async function resolveWorkflowSelectAsync(
    rows: readonly WorkflowValueSelectRow[],
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator,
    label: string,
    path: string,
): Promise<unknown> {
    const selectLabel = workflowSelectLabel(label, path);
    assertWorkflowValueSelectInvariant(rows, selectLabel);
    for (const [index, row] of rows.entries()) {
        if (row.when !== undefined) {
            const condition = await evaluate(row.when, scope);
            if (typeof condition !== 'boolean') {
                throw new WorkflowValueSelectError(
                    `${selectLabel} row ${index + 1} when must resolve to a boolean.`,
                    'condition',
                );
            }
            if (!condition) continue;
        }
        return resolveWorkflowValueAsync(
            row.value,
            scope,
            evaluate,
            label,
            `${path}.select[${index}].value`,
        );
    }
    throw new WorkflowValueSelectError(
        `${selectLabel} did not select a value despite its required default row.`,
        'invariant',
    );
}

function assertWorkflowValueSelectInvariant(
    rows: readonly {readonly when?: string}[],
    label: string,
): void {
    if (rows.length < 1 || rows.length > 256) {
        throw new WorkflowValueSelectError(
            `${label} must contain between 1 and 256 rows.`,
            'invariant',
        );
    }
    const unconditional = rows
        .map((row, index) => row.when === undefined ? index : null)
        .filter((index): index is number => index !== null);
    if (unconditional.length !== 1) {
        throw new WorkflowValueSelectError(
            `${label} must contain exactly one unconditional row.`,
            'invariant',
        );
    }
    if (unconditional[0] !== rows.length - 1) {
        throw new WorkflowValueSelectError(
            `${label} unconditional row must be last.`,
            'invariant',
        );
    }
}

export function buildWorkflowStepInput(
    transfer: WorkflowDataTransfer,
    scope: WorkflowExpressionScope,
    inputSchema?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const candidate = transfer.with === undefined
        ? Object.create(null) as Record<string, unknown>
        : typeof transfer.with === 'string'
            ? resolveWorkflowObjectExpression(transfer.with, scope)
            : resolveWorkflowMap(transfer.with, scope);
    return inputSchema === undefined
        ? candidate
        : validateWorkflowData(candidate, inputSchema, 'step input');
}

export async function buildWorkflowStepInputAsync(
    transfer: WorkflowDataTransfer,
    scope: WorkflowExpressionScope,
    inputSchema?: Readonly<Record<string, unknown>>,
    evaluate: AsyncWorkflowExpressionEvaluator = evaluateWorkflowExpressionAsync,
): Promise<Record<string, unknown>> {
    const candidate = transfer.with === undefined
        ? Object.create(null) as Record<string, unknown>
        : typeof transfer.with === 'string'
            ? await resolveWorkflowObjectExpressionAsync(transfer.with, scope, evaluate)
            : await resolveWorkflowMapAsync(transfer.with, scope, evaluate);
    return inputSchema === undefined
        ? candidate
        : validateWorkflowData(candidate, inputSchema, 'step input');
}

export function validateWorkflowData(
    value: unknown,
    jsonSchema: Readonly<Record<string, unknown>>,
    label: string,
): Record<string, unknown> {
    let schema: CompiledWorkflowJsonSchema;
    try {
        schema = compileWorkflowJsonSchema(jsonSchema, {
            projectAdditionalProperties: true,
        });
    } catch (error) {
        throw new WorkflowDataTransferError(`${label} schema cannot be compiled: ${errorMessage(error)}`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowDataTransferError(
            `${label} does not match its schema: `
            + formatWorkflowJsonSchemaValidationError(parsed.error),
        );
    }
    if (!isRecord(parsed.data)) {
        throw new WorkflowDataTransferError(`${label} schema must produce an object.`);
    }
    return materializeDataTransferObject(parsed.data, '$');
}

function resolveWorkflowMap(
    values: Exclude<WorkflowWith, string>,
    scope: WorkflowExpressionScope,
): Record<string, unknown> {
    const resolved = resolveWorkflowValue(values, scope, WORKFLOW_WITH_SELECT_LABEL);
    if (!isRecord(resolved)) {
        throw new WorkflowDataTransferError('workflow with mapping must resolve to an object.');
    }
    return resolved;
}

async function resolveWorkflowMapAsync(
    values: Exclude<WorkflowWith, string>,
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator,
): Promise<Record<string, unknown>> {
    const resolved = await resolveWorkflowValueAsync(
        values,
        scope,
        evaluate,
        WORKFLOW_WITH_SELECT_LABEL,
    );
    if (!isRecord(resolved)) {
        throw new WorkflowDataTransferError('workflow with mapping must resolve to an object.');
    }
    return resolved;
}

function materializeDataTransferObject(
    value: Readonly<Record<string, unknown>>,
    path: string,
): Record<string, unknown> {
    const materialized = materializeDataTransferValue(value, path);
    if (!isRecord(materialized)) {
        throw new WorkflowDataTransferError('workflow data must resolve to an object.');
    }
    return materialized;
}

function materializeDataTransferValue(value: unknown, path: string): unknown {
    try {
        return materializeWorkflowObjectValue(value, path);
    } catch (error) {
        throwDataTransferMaterializationError(error);
    }
}

function assertSafeDataTransferKey(key: string): void {
    try {
        assertSafeWorkflowObjectKey(key, '$');
    } catch (error) {
        throwDataTransferMaterializationError(error);
    }
}

function throwDataTransferMaterializationError(error: unknown): never {
    if (error instanceof WorkflowObjectMaterializationError) {
        throw new WorkflowDataTransferError(error.message);
    }
    throw error;
}

function resolveWorkflowString(
    source: string,
    scope: WorkflowExpressionScope,
): unknown {
    if (!source.includes('${')) return source;
    const trimmed = source.trim();
    const expressions = extractWorkflowExpressions(source);
    if (expressions.length === 1 && expressions[0] === trimmed) {
        return materializeDataTransferValue(
            evaluateWorkflowExpression(trimmed, scope),
            '$',
        );
    }
    let cursor = 0;
    let resolved = '';
    for (const expression of expressions) {
        const start = source.indexOf(expression, cursor);
        if (start < 0) {
            throw new WorkflowDataTransferError(
                'Interpolated workflow expression could not be materialized.',
            );
        }
        resolved += source.slice(cursor, start);
        resolved += interpolatedScalar(
            evaluateWorkflowExpression(expression, scope),
        );
        cursor = start + expression.length;
    }
    return resolved + source.slice(cursor);
}

async function resolveWorkflowStringAsync(
    source: string,
    scope: WorkflowExpressionScope,
    evaluate: AsyncWorkflowExpressionEvaluator,
): Promise<unknown> {
    if (!source.includes('${')) return source;
    const trimmed = source.trim();
    const expressions = extractWorkflowExpressions(source);
    if (expressions.length === 1 && expressions[0] === trimmed) {
        return materializeDataTransferValue(
            await evaluate(trimmed, scope),
            '$',
        );
    }
    let cursor = 0;
    let resolved = '';
    for (const expression of expressions) {
        const start = source.indexOf(expression, cursor);
        if (start < 0) {
            throw new WorkflowDataTransferError(
                'Interpolated workflow expression could not be materialized.',
            );
        }
        resolved += source.slice(cursor, start);
        resolved += interpolatedScalar(await evaluate(expression, scope));
        cursor = start + expression.length;
    }
    return resolved + source.slice(cursor);
}

function interpolatedScalar(value: unknown): string {
    if (
        value === null
        || typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
    ) {
        return String(value);
    }
    throw new WorkflowDataTransferError(
        'Interpolated expressions must resolve to scalar values.',
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
