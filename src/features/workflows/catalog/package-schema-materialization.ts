import {z, type ZodType} from 'zod';
import {SPROUT_CONTRACT_REF_METADATA_KEY} from '@sprout/sdk';
import {stableSha256} from '../engine/common';
import {
    bundleWorkflowContractSchema,
    createWorkflowContractSchemaCompilationRegistry,
} from '../engine/json-schema-validation';
import {createWorkflowContractSchemaIdentity} from './workflow-contract-schema-identity';

export type PackageSchemaIo = 'input' | 'output';

export type MaterializedPackageSchema = Readonly<{
    source: 'zod' | 'contract';
    contractId: string;
    schemaDigest: string;
    effectiveSchemaId: string;
    jsonSchema: Readonly<Record<string, unknown>>;
}>;

export class PackageSchemaMaterializationError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'PackageSchemaMaterializationError';
    }
}

export type MaterializedPackageSchemaCompiler = (
    schema: Readonly<Record<string, unknown>>,
) => unknown;

export function materializePackageZodSchema(
    schema: ZodType,
    contractId: string,
    io: PackageSchemaIo,
): MaterializedPackageSchema {
    let generated: unknown;
    try {
        generated = z.toJSONSchema(schema, {
            target: 'draft-2020-12',
            io,
            cycles: 'ref',
            reused: 'inline',
            override: ({zodSchema, jsonSchema}) => {
                const metadata = z.globalRegistry.get(zodSchema);
                const contractRef = metadata?.[SPROUT_CONTRACT_REF_METADATA_KEY];
                if (typeof contractRef !== 'string') return;
                for (const key of Object.keys(jsonSchema)) {
                    Reflect.deleteProperty(jsonSchema, key);
                }
                jsonSchema.$ref = contractRef;
            },
        });
    } catch (error) {
        throw new PackageSchemaMaterializationError(
            `Zod schema "${contractId}" is not representable as Draft 2020-12 JSON Schema.`,
            error,
        );
    }
    if (!isRecord(generated)) {
        throw new PackageSchemaMaterializationError(
            `Zod schema "${contractId}" did not produce a JSON Schema object.`,
        );
    }
    const jsonSchema = cloneJsonObject(generated);
    delete jsonSchema.$schema;
    jsonSchema.$id = contractId;
    return materializedSchema('zod', contractId, jsonSchema);
}

export function materializePackageContractSchema(
    contractId: string,
    schema: Readonly<Record<string, unknown>>,
): MaterializedPackageSchema {
    const jsonSchema = cloneJsonObject(schema);
    if (jsonSchema.$id !== contractId) {
        throw new PackageSchemaMaterializationError(
            `Contract "${contractId}" JSON Schema $id does not match its identity.`,
        );
    }
    if (
        jsonSchema.$schema !== undefined
        && jsonSchema.$schema !== 'https://json-schema.org/draft/2020-12/schema'
    ) {
        throw new PackageSchemaMaterializationError(
            `Contract "${contractId}" must use Draft 2020-12 when $schema is present.`,
        );
    }
    return materializedSchema('contract', contractId, jsonSchema);
}

export function validateMaterializedPackageSchema(
    schema: MaterializedPackageSchema,
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
): void {
    createMaterializedPackageSchemaValidator(contracts)(schema);
}

export function createMaterializedPackageSchemaValidator(
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
    compiler?: MaterializedPackageSchemaCompiler,
): (schema: MaterializedPackageSchema) => void {
    const customCompiler = compiler;
    const contractSchemas = Object.freeze(Object.fromEntries(
        [...contracts].map(([contractId, contract]) => [
            contractId,
            contract.jsonSchema,
        ]),
    ) as Readonly<Record<string, Readonly<Record<string, unknown>>>>);
    const validatedSchemaDigests = new Set<string>();
    const registry = customCompiler === undefined
        ? createWorkflowContractSchemaCompilationRegistry(contractSchemas)
        : null;

    return (schema: MaterializedPackageSchema): void => {
        if (validatedSchemaDigests.has(schema.schemaDigest)) return;
        const registeredSchema = contracts.get(schema.contractId);
        if (
            registeredSchema !== undefined
            && registeredSchema.schemaDigest !== schema.schemaDigest
        ) {
            throw new PackageSchemaMaterializationError(
                `Schema "${schema.contractId}" does not match its registered contract digest.`,
            );
        }

        try {
            if (registry !== null) {
                if (Object.prototype.hasOwnProperty.call(contractSchemas, schema.contractId)) {
                    registry.assertContractValid(schema.contractId);
                } else {
                    registry.assertCompiles(schema.contractId, schema.jsonSchema);
                }
            } else {
                const compilerImpl = customCompiler;
                if (compilerImpl === undefined) {
                    throw new Error('Custom package schema compiler is unavailable.');
                }
                const bundledContracts =
                    Object.prototype.hasOwnProperty.call(contractSchemas, schema.contractId)
                        ? contractSchemas
                        : Object.freeze({
                            ...contractSchemas,
                            [schema.contractId]: schema.jsonSchema,
                        });
                compilerImpl(bundleWorkflowContractSchema(schema.contractId, bundledContracts));
            }
        } catch (error) {
            throw new PackageSchemaMaterializationError(
                `Schema "${schema.contractId}" does not compile as bundled Draft 2020-12 JSON Schema.`,
                error,
            );
        }
        validatedSchemaDigests.add(schema.schemaDigest);
    };
}

export function syntheticPackageSchemaId(
    packageName: string,
    descriptorKind: string,
    descriptorId: string,
    slot: string,
): string {
    const digest = stableSha256({
        packageName,
        descriptorKind,
        descriptorId,
        slot,
    }).slice('sha256:'.length);
    return `sprout://package-modules/schemas/${digest}`;
}

function materializedSchema(
    source: MaterializedPackageSchema['source'],
    contractId: string,
    jsonSchema: Readonly<Record<string, unknown>>,
): MaterializedPackageSchema {
    const identity = createWorkflowContractSchemaIdentity(
        contractId,
        stableSha256(jsonSchema),
    );
    return Object.freeze({
        source,
        contractId: identity.contractId,
        schemaDigest: identity.schemaDigest,
        effectiveSchemaId: identity.effectiveSchemaId,
        jsonSchema: freezeJsonObject(jsonSchema),
    });
}

function freezeJsonObject(
    value: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
    for (const nested of Object.values(value)) {
        freezeJsonValue(nested);
    }
    return Object.freeze(value);
}

function freezeJsonValue(value: unknown): void {
    if (Array.isArray(value)) {
        for (const nested of value) freezeJsonValue(nested);
        Object.freeze(value);
        return;
    }
    if (!isRecord(value)) return;
    freezeJsonObject(value);
}

function cloneJsonObject(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const cloned: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        const normalized = cloneJsonValue(nested);
        if (normalized !== undefined) cloned[key] = normalized;
    }
    return cloned;
}

function cloneJsonValue(value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new PackageSchemaMaterializationError(
                'JSON Schema contains a non-finite number.',
            );
        }
        return Object.is(value, -0) ? 0 : value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => cloneJsonValue(item));
    }
    if (isRecord(value)) return cloneJsonObject(value);
    if (value === undefined) return undefined;
    throw new PackageSchemaMaterializationError(
        `JSON Schema contains a non-JSON value of type ${typeof value}.`,
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
