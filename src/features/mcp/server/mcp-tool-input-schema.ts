import type {McpToolArgRule, McpToolDefinition, McpToolPolicy} from '@sprout/sdk';
import {z} from 'zod';
import {isRecord} from '../../../shared/utils/unknown.utils';

const UNSUPPORTED_OBJECT_PROJECTION_KEY_SET = new Set([
    '$ref',
    '$dynamicRef',
    '$recursiveRef',
    'allOf',
    'anyOf',
    'oneOf',
    'not',
    'if',
    'then',
    'else',
]);
const ARG_POLICY_PLACEHOLDER = /\$\{[A-Za-z][A-Za-z0-9]*\}/u;
const SCALAR_SCHEMA_TYPE_SET = new Set(['string', 'number', 'integer', 'boolean']);

type ResolvedPathSegment = Readonly<{
    schema: Record<string, unknown>;
    properties: Record<string, unknown>;
    field: string;
    fieldSchema: unknown;
}>;

export function buildMcpToolInputSchema(
    tool: McpToolDefinition,
    policies: readonly McpToolPolicy[] | undefined,
): Record<string, unknown> {
    const schema = normalizeObjectSchema(
        tool.name,
        tool.jsonSchema ?? (z.toJSONSchema(tool.parameters, {
            target: 'draft-2020-12',
            io: 'input',
        }) as Record<string, unknown>),
    );
    const policy = policies?.find((item) => item.name === tool.name);
    const projected = policy === undefined
        ? schema
        : projectArgPolicy(schema, policy.args);
    return tool.jsonSchema === undefined
        ? describeOwnedToolInput(projected)
        : projected;
}

function normalizeObjectSchema(
    toolName: string,
    schema: Record<string, unknown>,
): Record<string, unknown> {
    const normalized = normalizeJsonSchema(schema, true) as Record<string, unknown>;
    if (normalized.type === undefined && isObjectOnlyUnion(normalized)) {
        normalized.type = 'object';
        normalized.properties = {};
    }
    assertObjectSchema(toolName, normalized);
    return normalized;
}

function isObjectOnlyUnion(schema: Record<string, unknown>): boolean {
    return ['oneOf', 'anyOf'].some((keyword) => {
        const branches = schema[keyword];
        return Array.isArray(branches)
            && branches.length > 0
            && branches.every(isObjectSchema);
    });
}

function isObjectSchema(value: unknown): boolean {
    return isRecord(value)
        && (value.type === 'object' || isObjectOnlyUnion(value));
}

function normalizeJsonSchema(
    value: unknown,
    root: boolean = false,
): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => normalizeJsonSchema(item));
    }
    if (!isRecord(value)) return value;

    const normalized = Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => !root || key !== '$schema')
            .map(([key, nested]) => [
                key,
                normalizeJsonSchema(nested),
            ]),
    ) as Record<string, unknown>;
    if (normalized.type === 'object' && !isRecord(normalized.properties)) {
        normalized.properties = {};
    }
    return normalized;
}

function describeOwnedToolInput(schema: Record<string, unknown>): Record<string, unknown> {
    return describeOwnedToolSchemaNode(schema, true) as Record<string, unknown>;
}

function describeOwnedToolSchemaNode(value: unknown, root: boolean = false): unknown {
    if (Array.isArray(value)) return value.map((item) => describeOwnedToolSchemaNode(item));
    if (!isRecord(value)) return value;
    const required = new Set(
        Array.isArray(value.required)
            ? value.required.filter((item): item is string => typeof item === 'string')
            : [],
    );
    const properties = isRecord(value.properties)
        ? Object.fromEntries(Object.entries(value.properties).map(([name, property]) => {
            const described = describeOwnedToolSchemaNode(property);
            if (!isRecord(described) || typeof described.description === 'string') {
                return [name, described];
            }
            return [name, {
                ...described,
                description: fallbackPropertyDescription(name, required.has(name)),
            }];
        }))
        : value.properties;
    const normalized = Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [
            key,
            key === 'properties'
                ? properties
                : describeOwnedToolSchemaNode(nested),
        ]),
    ) as Record<string, unknown>;
    if (root || normalized.type !== 'object') return normalized;
    return normalized;
}

function fallbackPropertyDescription(name: string, required: boolean): string {
    const words = name
        .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
        .replace(/[_-]+/gu, ' ')
        .trim();
    const normalized = words.toLocaleLowerCase('en-US');
    const label = normalized.length === 0
        ? 'Input value'
        : `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
    return required
        ? `${label} is required.`
        : `${label}. Omit when it is not needed.`;
}

function projectArgPolicy(
    schema: Record<string, unknown>,
    rules: Readonly<Record<string, McpToolArgRule>>,
): Record<string, unknown> {
    for (const [path, rule] of Object.entries(rules)) {
        projectArgRule(schema, path.split('.'), rule);
    }
    return schema;
}

function projectArgRule(
    schema: Record<string, unknown>,
    path: readonly string[],
    rule: McpToolArgRule,
): void {
    const segments = resolveProjectablePath(schema, path);
    if (segments === null) return;
    const leaf = segments.at(-1);
    if (leaf === undefined) return;
    if (rule.forbidden === true) {
        Reflect.deleteProperty(leaf.properties, leaf.field);
        removeRequiredField(leaf.schema, leaf.field);
        return;
    }
    if (rule.required === true || rule.const !== undefined || rule.regex !== undefined) {
        if (!segments.every(canRequirePathSegment)) return;
        for (const segment of segments) {
            addRequiredField(segment.schema, segment.field);
        }
    }
    projectStaticConst(leaf.fieldSchema, rule.const);
}

function projectStaticConst(
    schema: unknown,
    value: McpToolArgRule['const'],
): void {
    if (
        value === undefined
        || typeof value === 'string' && ARG_POLICY_PLACEHOLDER.test(value)
        || !isRecord(schema)
    ) return;
    if (schema.type === 'array') {
        projectStaticConstToScalarSchema(schema.items, value);
        return;
    }
    projectStaticConstToScalarSchema(schema, value);
}

function projectStaticConstToScalarSchema(
    schema: unknown,
    value: Exclude<McpToolArgRule['const'], undefined>,
): void {
    if (
        !isRecord(schema)
        || typeof schema.type !== 'string'
        || !SCALAR_SCHEMA_TYPE_SET.has(schema.type)
        || schema.const !== undefined
    ) return;
    schema.const = value;
}

function resolveProjectablePath(
    schema: Record<string, unknown>,
    path: readonly string[],
): readonly ResolvedPathSegment[] | null {
    if (path.length === 0) return null;
    const segments: ResolvedPathSegment[] = [];
    let current = schema;
    for (const [index, field] of path.entries()) {
        const properties = projectableObjectProperties(current);
        if (
            properties === null
            || !Object.prototype.hasOwnProperty.call(properties, field)
        ) return null;
        const fieldSchema = properties[field];
        segments.push({schema: current, properties, field, fieldSchema});
        if (index === path.length - 1) continue;
        if (!isRecord(fieldSchema)) return null;
        current = fieldSchema;
    }
    return segments;
}

function projectableObjectProperties(
    schema: Record<string, unknown>,
): Record<string, unknown> | null {
    if (schema.type !== 'object' || !isRecord(schema.properties)) return null;
    for (const key of UNSUPPORTED_OBJECT_PROJECTION_KEY_SET) {
        if (Object.prototype.hasOwnProperty.call(schema, key)) return null;
    }
    return schema.properties;
}

function canRequirePathSegment(segment: ResolvedPathSegment): boolean {
    if (isProvablyUnsatisfiableSchema(segment.fieldSchema)) return false;
    return segment.schema.required === undefined || isStringArray(segment.schema.required);
}

function isProvablyUnsatisfiableSchema(schema: unknown): boolean {
    if (schema === false) return true;
    if (!isRecord(schema)) return false;
    if (Array.isArray(schema.enum) && schema.enum.length === 0) return true;
    if (Array.isArray(schema.type) && schema.type.length === 0) return true;
    return isRecord(schema.not) && Object.keys(schema.not).length === 0;
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function addRequiredField(schema: Record<string, unknown>, field: string): void {
    const required = Array.isArray(schema.required)
        ? schema.required.filter((value): value is string => typeof value === 'string')
        : [];
    if (!required.includes(field)) required.push(field);
    schema.required = required;
}

function removeRequiredField(schema: Record<string, unknown>, field: string): void {
    if (!Array.isArray(schema.required)) return;
    const required = schema.required.filter((value) => value !== field);
    if (required.length === 0) {
        delete schema.required;
        return;
    }
    schema.required = required;
}

function assertObjectSchema(toolName: string, schema: Record<string, unknown>): void {
    if (schema.type !== 'object') {
        throw new Error(
            `Tool "${toolName}" produced a non-object JSON Schema (type=${String(schema.type)}); ` +
            'Direct-mode executors require object-shaped tool inputs.',
        );
    }
}
