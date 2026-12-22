import type {z} from 'zod';

export type WorkflowJsonSchema = Parameters<typeof z.fromJSONSchema>[0];

export type WorkflowSchemaDescriptionQualityRule =
    | 'recorded-for-this'
    | 'applies-to-this'
    | 'associated-with-this'
    | 'collection-associated-with-this'
    | 'numeric-value-measured';

export type WorkflowSchemaDescriptionTraversalResult = {
    propertyCount: number;
    missingPaths: string[];
    genericDescriptions: Array<{
        path: string;
        description: string;
        rule: WorkflowSchemaDescriptionQualityRule;
    }>;
};

export const MISSING_SCHEMA_DESCRIPTION_SUMMARY =
    'Property schema is missing a non-empty description.';
export const GENERIC_SCHEMA_DESCRIPTION_SUMMARY =
    'Property description is template-like and does not explain domain semantics.';

const GENERIC_DESCRIPTION_RULES: ReadonlyArray<{
    rule: WorkflowSchemaDescriptionQualityRule;
    pattern: RegExp;
}> = [
    {rule: 'collection-associated-with-this', pattern: /^Collection of .+ entries associated with this\b/i},
    {rule: 'associated-with-this', pattern: /^Structured .+ (?:details )?associated with this\b/i},
    {rule: 'numeric-value-measured', pattern: /^Numeric .+ value measured for this\b/i},
    {rule: 'applies-to-this', pattern: /^Whether .+ applies to this\b/i},
    {rule: 'recorded-for-this', pattern: /^.+ recorded for this\b/i},
];
const SCHEMA_MAP_KEYS = ['$defs', 'definitions'] as const;
const PROPERTY_MAP_KEYS = ['properties', 'patternProperties'] as const;
const SCHEMA_VALUE_KEYS = [
    'additionalProperties',
    'propertyNames',
    'items',
] as const;
const SCHEMA_ARRAY_KEYS = ['prefixItems', 'anyOf', 'oneOf', 'allOf'] as const;

export function findMissingWorkflowSchemaPropertyDescriptions(
    schema: WorkflowJsonSchema,
    rootPath = '$',
    referenceDocuments: ReadonlyMap<string, WorkflowJsonSchema> = new Map(),
): WorkflowSchemaDescriptionTraversalResult {
    const missingPaths: string[] = [];
    const genericDescriptions: WorkflowSchemaDescriptionTraversalResult['genericDescriptions'] = [];
    let propertyCount = 0;

    const visit = (current: unknown, currentPath: string): void => {
        if (!isRecord(current)) return;

        for (const key of PROPERTY_MAP_KEYS) {
            const properties = current[key];
            if (!isRecord(properties)) continue;
            for (const [name, propertySchema] of sortedEntries(properties)) {
                const propertyPath = appendJsonPath(appendJsonPath(currentPath, key), name);
                propertyCount += 1;
                const description = findEffectiveDescription(
                    propertySchema,
                    schema,
                    new Set(),
                    referenceDocuments,
                );
                if (description === undefined) {
                    missingPaths.push(propertyPath);
                } else {
                    const rule = classifyGenericDescription(description);
                    if (rule !== undefined) {
                        genericDescriptions.push({path: propertyPath, description, rule});
                    }
                }
                visit(propertySchema, propertyPath);
            }
        }

        for (const key of SCHEMA_MAP_KEYS) {
            const schemas = current[key];
            if (!isRecord(schemas)) continue;
            for (const [name, nestedSchema] of sortedEntries(schemas)) {
                visit(nestedSchema, appendJsonPath(appendJsonPath(currentPath, key), name));
            }
        }

        for (const key of SCHEMA_VALUE_KEYS) {
            visit(current[key], appendJsonPath(currentPath, key));
        }
        for (const key of SCHEMA_ARRAY_KEYS) {
            const schemas = current[key];
            if (!Array.isArray(schemas)) continue;
            schemas.forEach((nestedSchema, index) => {
                visit(nestedSchema, `${appendJsonPath(currentPath, key)}[${index}]`);
            });
        }
    };

    visit(schema, rootPath);
    return {propertyCount, missingPaths, genericDescriptions};
}

function findEffectiveDescription(
    schema: unknown,
    documentRoot: WorkflowJsonSchema,
    activeReferences: Set<unknown>,
    referenceDocuments: ReadonlyMap<string, WorkflowJsonSchema>,
): string | undefined {
    if (!isRecord(schema)) return undefined;
    if (typeof schema.description === 'string' && schema.description.trim().length > 0) {
        return schema.description.trim();
    }

    if (typeof schema.$ref === 'string') {
        const referenced = resolveSchemaReference(
            documentRoot,
            schema.$ref,
            referenceDocuments,
        );
        if (referenced !== undefined && !activeReferences.has(referenced.schema)) {
            const nextReferences = new Set(activeReferences);
            nextReferences.add(referenced.schema);
            const referencedDescription = findEffectiveDescription(
                referenced.schema,
                referenced.documentRoot,
                nextReferences,
                referenceDocuments,
            );
            if (referencedDescription !== undefined) return referencedDescription;
        }
    }

    if (Array.isArray(schema.allOf)) {
        for (const member of schema.allOf) {
            const description = findEffectiveDescription(
                member,
                documentRoot,
                new Set(activeReferences),
                referenceDocuments,
            );
            if (description !== undefined) return description;
        }
    }
    return undefined;
}

function resolveSchemaReference(
    documentRoot: WorkflowJsonSchema,
    reference: string,
    referenceDocuments: ReadonlyMap<string, WorkflowJsonSchema>,
): {schema: unknown; documentRoot: WorkflowJsonSchema} | undefined {
    if (reference.startsWith('#')) {
        const schema = resolveLocalReference(documentRoot, reference);
        return schema === undefined ? undefined : {schema, documentRoot};
    }
    const fragmentIndex = reference.indexOf('#');
    const documentId = fragmentIndex < 0 ? reference : reference.slice(0, fragmentIndex);
    const referencedRoot = referenceDocuments.get(documentId);
    if (referencedRoot === undefined) return undefined;
    const fragment = fragmentIndex < 0 ? '#' : reference.slice(fragmentIndex);
    const schema = resolveLocalReference(referencedRoot, fragment);
    return schema === undefined
        ? undefined
        : {schema, documentRoot: referencedRoot};
}

function classifyGenericDescription(
    description: string,
): WorkflowSchemaDescriptionQualityRule | undefined {
    return GENERIC_DESCRIPTION_RULES.find(({pattern}) => pattern.test(description))?.rule;
}

function resolveLocalReference(documentRoot: WorkflowJsonSchema, reference: string): unknown {
    if (reference === '#') return documentRoot;
    if (!reference.startsWith('#/')) return undefined;
    let current: unknown = documentRoot;
    for (const encodedToken of reference.slice(2).split('/')) {
        const token = decodeJsonPointerToken(encodedToken);
        if (token === undefined) return undefined;
        if (Array.isArray(current)) {
            const index = Number(token);
            if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
            current = current[index];
            continue;
        }
        if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, token)) return undefined;
        current = current[token];
    }
    return current;
}

function decodeJsonPointerToken(token: string): string | undefined {
    let decoded: string;
    try {
        decoded = decodeURIComponent(token);
    } catch {
        return undefined;
    }
    if (/~(?:[^01]|$)/u.test(decoded)) return undefined;
    return decoded.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

function appendJsonPath(basePath: string, segment: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)
        ? `${basePath}.${segment}`
        : `${basePath}[${JSON.stringify(segment)}]`;
}

function sortedEntries<T>(record: Readonly<Record<string, T>>): Array<[string, T]> {
    return Object.entries(record).sort(([left], [right]) => left.localeCompare(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
