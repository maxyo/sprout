import {z} from '@sprout/sdk/package';
import {stableSha256} from '../hashing/stable-json';
import {isRecord} from '../json-values';

export interface WorkflowEngineJsonSchema {
    readonly contractId: string;
    readonly schemaDigest: string;
    readonly effectiveSchemaId: string;
    readonly jsonSchema: Readonly<Record<string, unknown>>;
}

export function generateWorkflowEngineJsonSchema(
    schema: z.ZodType,
    contractId: string,
): WorkflowEngineJsonSchema {
    const generated: unknown = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        io: 'input',
        cycles: 'ref',
        reused: 'inline',
    });
    if (!isRecord(generated)) {
        throw new TypeError('Zod did not produce a JSON Schema object.');
    }
    const jsonSchema = cloneJsonObject(generated);
    delete jsonSchema.$schema;
    jsonSchema.$id = contractId;
    const schemaDigest = stableSha256(jsonSchema);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId:
            `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        jsonSchema,
    };
}

function cloneJsonObject(
    value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const cloned: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        const normalized = cloneJsonValue(nested);
        if (normalized !== undefined) cloned[key] = normalized;
    }
    return cloned;
}

function cloneJsonValue(value: unknown): unknown {
    if (
        value === null
        || typeof value === 'string'
        || typeof value === 'boolean'
    ) {
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('JSON Schema contains a non-finite number.');
        }
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => cloneJsonValue(item));
    }
    if (isRecord(value)) return cloneJsonObject(value);
    if (value === undefined) return undefined;
    throw new TypeError(
        `JSON Schema contains a non-JSON value of type ${typeof value}.`,
    );
}
