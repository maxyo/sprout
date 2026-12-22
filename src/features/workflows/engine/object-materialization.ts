import {isRecord} from './common';

const FORBIDDEN_WORKFLOW_OBJECT_KEYS = new Set([
    '__proto__',
    'prototype',
    'constructor',
]);

export class WorkflowObjectMaterializationError extends TypeError {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowObjectMaterializationError';
    }
}

export function materializeWorkflowObjectValue(
    value: unknown,
    path: string = '$',
): unknown {
    if (Array.isArray(value)) {
        return value.map((entry, index) =>
            materializeWorkflowObjectValue(entry, `${path}[${index}]`)
        );
    }
    if (!isRecord(value)) return value;

    const materialized = Object.create(null) as Record<string, unknown>;
    for (const [key, nested] of Object.entries(value)) {
        assertSafeWorkflowObjectKey(key, path);
        materialized[key] = materializeWorkflowObjectValue(
            nested,
            appendWorkflowObjectPath(path, key),
        );
    }
    return materialized;
}

export function assertSafeWorkflowObjectKeys(
    value: unknown,
    path: string = '$',
): void {
    if (Array.isArray(value)) {
        value.forEach((entry, index) => {
            assertSafeWorkflowObjectKeys(entry, `${path}[${index}]`);
        });
        return;
    }
    if (!isRecord(value)) return;

    for (const [key, nested] of Object.entries(value)) {
        assertSafeWorkflowObjectKey(key, path);
        assertSafeWorkflowObjectKeys(nested, appendWorkflowObjectPath(path, key));
    }
}

export function assertSafeWorkflowObjectKey(
    key: string,
    parentPath: string,
): void {
    if (!FORBIDDEN_WORKFLOW_OBJECT_KEYS.has(key)) return;
    throw new WorkflowObjectMaterializationError(
        `Unsafe workflow object key "${key}" at ${appendWorkflowObjectPath(parentPath, key)}.`,
    );
}

function appendWorkflowObjectPath(path: string, key: string): string {
    return `${path}[${JSON.stringify(key)}]`;
}
