import {z} from 'zod';
import {
    compileWorkflowJsonSchema as compileDraft202012Schema,
    formatWorkflowJsonSchemaValidationError,
    type CompiledWorkflowJsonSchema,
    type WorkflowJsonSchema,
    type WorkflowJsonSchemaValidationError,
} from '../engine/json-schema-validation';

export type {WorkflowJsonSchema} from '../engine/json-schema-validation';

const JsonSchemaValueSchema = z.union([
    z.boolean(),
    z.record(z.string(), z.unknown()),
]);

export const WorkflowJsonSchemaSchema: z.ZodType<WorkflowJsonSchema> = JsonSchemaValueSchema.superRefine(
    (schema, ctx) => {
        const definition = schema as WorkflowJsonSchema;
        try {
            compileWorkflowJsonSchema(definition);
        } catch (error) {
            ctx.addIssue({
                code: 'custom',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    },
) as z.ZodType<WorkflowJsonSchema>;

export const WorkflowObjectJsonSchemaSchema = WorkflowJsonSchemaSchema.superRefine((schema, ctx) => {
    if (!isRecord(schema) || (schema.type !== 'object' && schema.$ref === undefined && schema.allOf === undefined)) {
        ctx.addIssue({
            code: 'custom',
            message: 'must describe a JSON object using type=object, $ref or allOf',
        });
    }
});

export function compileWorkflowJsonSchema(
    schema: WorkflowJsonSchema,
): CompiledWorkflowJsonSchema {
    return compileDraft202012Schema(schema);
}

export function formatWorkflowJsonSchemaError(
    error: WorkflowJsonSchemaValidationError,
): string {
    return formatWorkflowJsonSchemaValidationError(error);
}

export function workflowSchemaProperties(schema: WorkflowJsonSchema): Record<string, WorkflowJsonSchema> {
    const properties: Record<string, WorkflowJsonSchema> = {};
    for (const objectSchema of collectRootObjectSchemas(schema)) {
        if (!isRecord(objectSchema.properties)) continue;
        for (const [name, value] of Object.entries(objectSchema.properties)) {
            if (isJsonSchema(value)) properties[name] = value;
        }
    }
    return properties;
}

export function workflowSchemaRequired(schema: WorkflowJsonSchema): ReadonlySet<string> {
    const required = new Set<string>();
    for (const objectSchema of collectRootObjectSchemas(schema)) {
        if (!Array.isArray(objectSchema.required)) continue;
        for (const value of objectSchema.required) {
            if (typeof value === 'string') required.add(value);
        }
    }
    return required;
}

function collectRootObjectSchemas(schema: WorkflowJsonSchema): Record<string, unknown>[] {
    if (!isRecord(schema)) return [];
    const collected: Record<string, unknown>[] = [];
    const visited = new Set<object>();
    const visit = (candidate: WorkflowJsonSchema): void => {
        if (!isRecord(candidate) || visited.has(candidate)) return;
        visited.add(candidate);
        if (isRecord(candidate.properties) || Array.isArray(candidate.required)) collected.push(candidate);
        if (typeof candidate.$ref === 'string') {
            const resolved = resolveLocalSchemaReference(schema, candidate.$ref);
            if (resolved !== undefined) visit(resolved);
        }
        if (Array.isArray(candidate.allOf)) {
            for (const nested of candidate.allOf) {
                if (isJsonSchema(nested)) visit(nested);
            }
        }
    };
    visit(schema);
    return collected;
}

function resolveLocalSchemaReference(
    rootSchema: Record<string, unknown>,
    reference: string,
): WorkflowJsonSchema | undefined {
    if (reference === '#') return rootSchema;
    if (!reference.startsWith('#/')) return undefined;
    let current: unknown = rootSchema;
    for (const encodedSegment of reference.slice(2).split('/')) {
        if (!isRecord(current)) return undefined;
        const segment = encodedSegment.replace(/~1/g, '/').replace(/~0/g, '~');
        current = current[segment];
    }
    return isJsonSchema(current) ? current : undefined;
}

function isJsonSchema(value: unknown): value is WorkflowJsonSchema {
    return typeof value === 'boolean' || isRecord(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
