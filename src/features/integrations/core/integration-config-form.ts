import {z, type ZodType} from 'zod';

export type IntegrationConfigFieldType =
    | 'string'
    | 'number'
    | 'boolean'
    | 'enum'
    | 'stringArray';

export type IntegrationConfigField = {
    /** Dot path into the config object, at most one level of nesting. */
    readonly path: string;
    readonly label: string;
    readonly type: IntegrationConfigFieldType;
    readonly required: boolean;
    readonly secret: boolean;
    readonly description: string | null;
    readonly options: readonly string[];
    readonly defaultValue: unknown;
};

export class IntegrationConfigFormError extends Error {}

/**
 * Describes an integration's config as a flat list of fields a chat form can ask
 * for. The shape is deliberately limited to scalars, string arrays and a single
 * level of nested objects: anything deeper cannot be filled in reliably through a
 * chat dialog, and silently dropping it would produce a config that never validates.
 */
export function deriveIntegrationConfigFields(
    schema: ZodType,
    secretFields: readonly string[] = [],
): readonly IntegrationConfigField[] {
    const jsonSchema = toJsonSchema(schema);
    const secrets = new Set(secretFields);
    const fields: IntegrationConfigField[] = [];
    for (const [name, property] of objectProperties(jsonSchema, '<root>')) {
        const required = isRequired(jsonSchema, name);
        const nested = objectPropertiesOrNull(property);
        if (nested === null) {
            fields.push(describeField(name, property, required, secrets));
            continue;
        }
        for (const [childName, childProperty] of nested) {
            const path = `${name}.${childName}`;
            if (objectPropertiesOrNull(childProperty) !== null) {
                throw new IntegrationConfigFormError(
                    `Integration config field "${path}" nests too deeply for a chat form.`,
                );
            }
            fields.push(describeField(
                path,
                childProperty,
                required && isRequired(property, childName),
                secrets,
            ));
        }
    }
    return Object.freeze(fields);
}

/** Rebuilds the nested config object from flat `path -> value` answers. */
export function assembleIntegrationConfig(
    answers: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
    const config: Record<string, unknown> = {};
    for (const [path, value] of answers) {
        if (value === undefined) continue;
        const [head, tail] = splitPath(path);
        if (tail === null) {
            config[head] = value;
            continue;
        }
        const parent = config[head];
        const target = isRecord(parent) ? parent : {};
        target[tail] = value;
        config[head] = target;
    }
    return config;
}

function describeField(
    path: string,
    property: Record<string, unknown>,
    required: boolean,
    secrets: ReadonlySet<string>,
): IntegrationConfigField {
    return {
        path,
        label: path,
        type: fieldType(path, property),
        required,
        secret: secrets.has(path),
        description: typeof property.description === 'string' ? property.description : null,
        options: enumOptions(property),
        defaultValue: property.default,
    };
}

function fieldType(
    path: string,
    property: Record<string, unknown>,
): IntegrationConfigFieldType {
    if (enumOptions(property).length > 0) return 'enum';
    const type = resolveType(property);
    if (type === 'string') return 'string';
    if (type === 'number' || type === 'integer') return 'number';
    if (type === 'boolean') return 'boolean';
    if (type === 'array') {
        const items = property.items;
        if (isRecord(items) && resolveType(items) === 'string') return 'stringArray';
        throw new IntegrationConfigFormError(
            `Integration config field "${path}" is an array a chat form cannot fill.`,
        );
    }
    throw new IntegrationConfigFormError(
        `Integration config field "${path}" has no chat-fillable type.`,
    );
}

// A field the schema allows to be absent shows up as a union with null or as a
// list of types; the fillable type is whatever remains once null is dropped.
function resolveType(property: Record<string, unknown>): string | null {
    const type = property.type;
    if (typeof type === 'string') return type;
    if (Array.isArray(type)) {
        const concrete = type.filter((entry) => entry !== 'null');
        return concrete.length === 1 && typeof concrete[0] === 'string' ? concrete[0] : null;
    }
    const variants = property.anyOf ?? property.oneOf;
    if (Array.isArray(variants)) {
        const concrete = variants
            .filter(isRecord)
            .filter((variant) => variant.type !== 'null');
        if (concrete.length === 1) return resolveType(concrete[0]);
    }
    return null;
}

function enumOptions(property: Record<string, unknown>): readonly string[] {
    const values = property.enum;
    if (!Array.isArray(values)) return [];
    return values.every((value) => typeof value === 'string')
        ? Object.freeze([...values] as string[])
        : [];
}

function objectProperties(
    schema: Record<string, unknown>,
    label: string,
): readonly (readonly [string, Record<string, unknown>])[] {
    const properties = objectPropertiesOrNull(schema);
    if (properties === null) {
        throw new IntegrationConfigFormError(
            `Integration config ${label} is not an object schema.`,
        );
    }
    return properties;
}

function objectPropertiesOrNull(
    schema: unknown,
): readonly (readonly [string, Record<string, unknown>])[] | null {
    if (!isRecord(schema)) return null;
    if (resolveType(schema) !== 'object') return null;
    const properties = schema.properties;
    if (!isRecord(properties)) return null;
    return Object.entries(properties)
        .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
}

function isRequired(schema: Record<string, unknown>, name: string): boolean {
    const required = schema.required;
    return Array.isArray(required) && required.includes(name);
}

function splitPath(path: string): [string, string | null] {
    const separator = path.indexOf('.');
    return separator < 0
        ? [path, null]
        : [path.slice(0, separator), path.slice(separator + 1)];
}

function toJsonSchema(schema: ZodType): Record<string, unknown> {
    let generated: unknown;
    try {
        generated = z.toJSONSchema(schema, {io: 'input', unrepresentable: 'any'});
    } catch (error) {
        throw new IntegrationConfigFormError(
            `Integration config schema cannot be described as a form: ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    }
    if (!isRecord(generated)) {
        throw new IntegrationConfigFormError('Integration config schema is not an object.');
    }
    return generated;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
