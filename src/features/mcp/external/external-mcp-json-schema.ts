import Ajv2020, {type ErrorObject, type ValidateFunction} from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {z, type ZodType} from 'zod';
import {isRecord} from '../../../shared/utils/unknown.utils';

const ajv = new Ajv2020({
    allErrors: true,
    allowUnionTypes: true,
    strict: true,
    validateFormats: true,
});

addFormats(ajv);

const compiledValidators = new Map<string, ValidateFunction>();

export function externalMcpInputSchemaToZod(schema: Record<string, unknown>): ZodType {
    const validator = compileExternalMcpInputSchema(schema);
    return z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
        if (validator(value)) return;
        for (const issue of validator.errors ?? []) {
            ctx.addIssue({
                code: 'custom',
                path: instancePath(issue),
                message: externalSchemaErrorMessage(issue),
            });
        }
    });
}

export function normalizeExternalMcpInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
    if (schema.type !== 'object') {
        throw new Error('External MCP tool inputSchema must be an object schema.');
    }
    return normalizeSchema(schema) as Record<string, unknown>;
}

export function compileExternalMcpInputSchema(schema: Record<string, unknown>): ValidateFunction {
    if (schema.type !== 'object') {
        throw new Error('External MCP tool inputSchema must be an object schema.');
    }
    const cacheKey = stableSchemaJson(schema);
    const cached = compiledValidators.get(cacheKey);
    if (cached) return cached;
    const validator = ajv.compile(schema);
    compiledValidators.set(cacheKey, validator);
    return validator;
}

function normalizeSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => normalizeSchema(item));
    if (!isRecord(value)) return value;
    const out = Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, normalizeSchema(nested)]),
    ) as Record<string, unknown>;
    if (out.type === 'object' && !isRecord(out.properties)) out.properties = {};
    return out;
}

function stableSchemaJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableSchemaJson).join(',')}]`;
    if (!isRecord(value)) return JSON.stringify(value);
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableSchemaJson(value[key])}`).join(',')}}`;
}

function instancePath(issue: ErrorObject): Array<string | number> {
    const path = issue.instancePath.split('/').filter(Boolean).map(unescapeJsonPointer);
    if (issue.keyword === 'required' && typeof issue.params.missingProperty === 'string') {
        path.push(issue.params.missingProperty);
    }
    return path.map((segment) => /^0$|^[1-9][0-9]*$/u.test(segment) ? Number(segment) : segment);
}

function unescapeJsonPointer(segment: string): string {
    return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function externalSchemaErrorMessage(issue: ErrorObject): string {
    if (issue.keyword === 'required') return 'Required.';
    if (issue.keyword === 'type' && typeof issue.params.type === 'string') {
        return `Expected ${issue.params.type}.`;
    }
    if (issue.keyword === 'enum') return 'Value is not in enum.';
    return issue.message ?? 'Input does not match the external MCP JSON Schema.';
}
