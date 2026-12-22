import {Injectable} from '@nestjs/common';
import {
    SPROUT_CONTRACT_REF_METADATA_KEY,
} from '@sprout/sdk';
import * as zodCore from 'zod/v4/core';
import {
    createExactPackageModuleZodContractRegistry,
    type ExactZodContractSchema,
    type PackageModuleArtifactSnapshot,
} from '../../catalog/package-module-loader';
import {
    PackageRuntimeRegistryService,
} from '../../catalog/package-runtime-registry.service';
import {
    WORKFLOW_ENGINE_ZOD_SCHEMAS,
} from '../../catalog/workflow-engine-tool-catalog';
import {
    stableSha256,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../common';
import {
    assertSafeWorkflowObjectKeys,
    materializeWorkflowObjectValue,
} from '../object-materialization';
import {
    ZodContractRegistry,
    type ZodContractIdentity,
} from '../zod-contract-registry';
import type {
    WorkflowEngineExecutableSnapshot,
} from '../workflow-engine-launch.service';

const MAX_CACHED_CATALOG_SNAPSHOTS = 32;
const MAX_EXACT_ZOD_PARSE_DEPTH = 256;

const ENGINE_TOOL_ZOD_SCHEMAS: readonly ExactZodContractSchema[] =
    WORKFLOW_ENGINE_ZOD_SCHEMAS;

type ExecutableSnapshotZodSource = Readonly<{
    catalogSnapshotId: WorkflowEngineExecutableSnapshot['catalogSnapshotId'];
    packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
    /**
     * The run's contract closure. It is not derivable from the artifacts: two
     * runs of the same catalog snapshot carry different closures, and any
     * contract authored as JSON Schema exists only here.
     */
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    allowPackageFreeSnapshot?: boolean;
}>;

type SchemaDefinition = Readonly<Record<string, unknown>> & Readonly<{
    type: string;
}>;

export class WorkflowZodRuntimeRegistryError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowZodRuntimeRegistryError';
    }
}

@Injectable()
export class WorkflowZodRuntimeRegistryService {
    private readonly registriesBySnapshot = new Map<
        string,
        Promise<ZodContractRegistry>
    >();

    public constructor(
        private readonly packageRuntime: PackageRuntimeRegistryService,
    ) {}

    public forExecutableSnapshot(
        snapshot: ExecutableSnapshotZodSource,
    ): Promise<ZodContractRegistry> {
        const catalogSnapshotId = requireCatalogSnapshotId(snapshot.catalogSnapshotId);
        const embeddedArtifacts = Object.freeze([
            ...snapshot.packageModuleArtifacts,
        ]);
        const contracts = snapshot.contracts;
        const cacheKey = snapshotCacheKey(
            catalogSnapshotId,
            embeddedArtifacts,
            contracts,
            snapshot.allowPackageFreeSnapshot === true,
        );
        const cached = this.registriesBySnapshot.get(cacheKey);
        if (cached !== undefined) return cached;

        const pending = this.loadExactRegistry(
            catalogSnapshotId,
            embeddedArtifacts,
            contracts,
            snapshot.allowPackageFreeSnapshot === true,
        ).catch((error: unknown) => {
            if (this.registriesBySnapshot.get(cacheKey) === pending) {
                this.registriesBySnapshot.delete(cacheKey);
            }
            throw error;
        });
        if (this.registriesBySnapshot.size >= MAX_CACHED_CATALOG_SNAPSHOTS) {
            const oldestKey = this.registriesBySnapshot.keys().next().value;
            if (oldestKey !== undefined) this.registriesBySnapshot.delete(oldestKey);
        }
        this.registriesBySnapshot.set(cacheKey, pending);
        return pending;
    }

    private loadExactRegistry(
        catalogSnapshotId: string,
        _embeddedArtifacts: readonly PackageModuleArtifactSnapshot[],
        contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
        allowPackageFreeSnapshot: boolean,
    ): Promise<ZodContractRegistry> {
        try {
            const active = this.packageRuntime.activeSnapshot();
            if (active === null && !allowPackageFreeSnapshot) {
                throw new WorkflowZodRuntimeRegistryError(
                    'The live package runtime is unavailable.',
                );
            }
            return Promise.resolve(createExactPackageModuleZodContractRegistry(
                active?.modules ?? [],
                ENGINE_TOOL_ZOD_SCHEMAS,
                contracts,
            ));
        } catch (error) {
            return Promise.reject(
                error instanceof WorkflowZodRuntimeRegistryError
                    ? error
                    : new WorkflowZodRuntimeRegistryError(
                        `Exact live Zod registry for catalog snapshot "${catalogSnapshotId}" `
                        + `is unavailable: ${errorMessage(error)}`,
                        error,
                    ),
            );
        }
    }
}

export function parseWorkflowZodContractValue(
    registry: ZodContractRegistry,
    identity: ZodContractIdentity,
    value: unknown,
    label: string,
): WorkflowValue {
    const normalizedLabel = requireValueLabel(label);
    try {
        assertSafeWorkflowObjectKeys(value);
        const exactParser = new ExactZodContractValueParser(registry);
        const exactValue = exactParser.parse(identity, value);
        assertSafeWorkflowObjectKeys(exactValue);
        const workflowValue = WorkflowValueSchema.parse(exactValue);
        return materializeWorkflowObjectValue(
            workflowValue,
            `$[${JSON.stringify(normalizedLabel)}]`,
        ) as WorkflowValue;
    } catch (error) {
        throw new WorkflowZodRuntimeRegistryError(
            `${normalizedLabel} does not satisfy exact live Zod contract `
            + `"${identity.contractId}" (${identity.schemaDigest}): ${errorMessage(error)}`,
            error,
        );
    }
}

class ExactZodContractValueParser {
    private readonly contractDigests = new Map<string, string>();

    public constructor(private readonly registry: ZodContractRegistry) {
        for (const contract of registry.list()) {
            const previous = this.contractDigests.get(contract.contractId);
            if (previous !== undefined && previous !== contract.schemaDigest) {
                throw new WorkflowZodRuntimeRegistryError(
                    `Live Zod registry contains ambiguous digests for contract `
                    + `"${contract.contractId}".`,
                );
            }
            this.contractDigests.set(contract.contractId, contract.schemaDigest);
        }
    }

    public parse(identity: ZodContractIdentity, value: unknown): unknown {
        const root = this.registry.require(identity);
        const exactValue = this.parseSchema(root.schema, value, 0);
        return this.registry.parse(identity, exactValue);
    }

    private parseSchema(
        schema: zodCore.$ZodType,
        value: unknown,
        depth: number,
    ): unknown {
        if (depth > MAX_EXACT_ZOD_PARSE_DEPTH) {
            throw new WorkflowZodRuntimeRegistryError(
                `Exact Zod contract reference depth exceeds `
                + `${MAX_EXACT_ZOD_PARSE_DEPTH}.`,
            );
        }
        const referencedContractId = contractRefId(schema);
        if (referencedContractId !== null) {
            const referencedDigest = this.contractDigests.get(referencedContractId);
            if (referencedDigest === undefined) {
                throw new WorkflowZodRuntimeRegistryError(
                    `Contract reference "${referencedContractId}" has no unique exact live `
                    + 'Zod schema in this catalog snapshot.',
                );
            }
            const referenced = this.registry.resolveContractRef(
                referencedContractId,
                referencedDigest,
            );
            return this.parseSchema(referenced.schema, value, depth + 1);
        }

        const definition = schemaDefinition(schema);
        switch (definition.type) {
            case 'array':
                return this.parseArray(schema, definition, value, depth);
            case 'tuple':
                return this.parseTuple(schema, definition, value, depth);
            case 'record':
                return this.parseRecord(schema, definition, value, depth);
            case 'object':
                return this.parseObject(schema, definition, value, depth);
            case 'union':
                return this.parseUnion(schema, definition, value, depth);
            case 'intersection':
                return this.parseIntersection(schema, definition, value, depth);
            case 'optional':
            case 'default':
            case 'prefault':
            case 'nullable':
            case 'nonoptional':
            case 'readonly':
            case 'success':
                return this.parseWrapper(schema, definition, value, depth);
            case 'lazy':
                return this.parseLazy(definition, value, depth);
            case 'pipe':
                return this.parsePipe(schema, definition, value, depth);
            case 'string':
            case 'number':
            case 'int':
            case 'boolean':
            case 'bigint':
            case 'symbol':
            case 'null':
            case 'undefined':
            case 'void':
            case 'never':
            case 'any':
            case 'unknown':
            case 'date':
            case 'file':
            case 'enum':
            case 'literal':
            case 'nan':
            case 'template_literal':
            case 'custom':
                return zodCore.parse(schema, value);
            default:
                throw new WorkflowZodRuntimeRegistryError(
                    `Exact Zod node "${definition.type}" is unsupported because its `
                    + 'nested schemas cannot be traversed safely.',
                );
        }
    }

    private parseArray(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (!Array.isArray(value)) return zodCore.parse(schema, value);
        const element = requireSchema(definition.element, 'array element');
        const parsed = value.map((item) =>
            this.parseSchema(element, item, depth + 1)
        );
        return zodCore.parse(schema, parsed);
    }

    private parseTuple(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (!Array.isArray(value)) return zodCore.parse(schema, value);
        const items = requireSchemaArray(definition.items, 'tuple items');
        const rest = definition.rest === null
            ? undefined
            : optionalSchema(definition.rest, 'tuple rest');
        const parsed: unknown[] = [];
        for (let index = 0; index < items.length; index++) {
            const parsedItem = this.parseSchema(
                items[index],
                value[index],
                depth + 1,
            );
            if (index < value.length || parsedItem !== undefined) {
                parsed.push(parsedItem);
            }
        }
        for (let index = items.length; index < value.length; index++) {
            parsed.push(rest === undefined
                ? value[index]
                : this.parseSchema(rest, value[index], depth + 1));
        }
        return zodCore.parse(schema, parsed);
    }

    private parseRecord(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (!isRecord(value)) return zodCore.parse(schema, value);
        const keyType = requireSchema(definition.keyType, 'record key');
        const valueType = requireSchema(definition.valueType, 'record value');
        const parsed = Object.create(null) as Record<string, unknown>;
        for (const [key, nested] of Object.entries(value)) {
            const parsedKey = this.parseSchema(keyType, key, depth + 1);
            if (typeof parsedKey !== 'string') {
                throw new WorkflowZodRuntimeRegistryError(
                    'Exact Zod record key did not parse to a string.',
                );
            }
            parsed[parsedKey] = this.parseSchema(valueType, nested, depth + 1);
        }
        return zodCore.parse(schema, parsed);
    }

    private parseObject(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (!isRecord(value)) return zodCore.parse(schema, value);
        const shape = requireSchemaRecord(definition.shape, 'object shape');
        const catchall = optionalSchema(definition.catchall, 'object catchall');
        const parsed = Object.create(null) as Record<string, unknown>;
        for (const [key, nested] of Object.entries(value)) {
            parsed[key] = Object.prototype.hasOwnProperty.call(shape, key)
                ? this.parseSchema(shape[key], nested, depth + 1)
                : catchall === undefined
                    ? nested
                    : this.parseSchema(catchall, nested, depth + 1);
        }
        for (const [key, field] of Object.entries(shape)) {
            if (Object.prototype.hasOwnProperty.call(value, key)) continue;
            const fieldValue = this.parseSchema(field, undefined, depth + 1);
            if (fieldValue !== undefined) parsed[key] = fieldValue;
        }
        return zodCore.parse(schema, parsed);
    }

    private parseUnion(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        const options = requireSchemaArray(definition.options, 'union alternatives');
        let firstFailure: unknown;
        for (const option of options) {
            try {
                const candidate = this.parseSchema(option, value, depth + 1);
                if (!zodCore.safeParse(option, candidate).success) continue;
                return zodCore.parse(schema, candidate);
            } catch (error) {
                firstFailure ??= error;
            }
        }
        if (firstFailure instanceof Error) throw firstFailure;
        throw new WorkflowZodRuntimeRegistryError(
            'No exact Zod union alternative accepted the value.',
            firstFailure,
        );
    }

    private parseIntersection(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        const left = requireSchema(definition.left, 'intersection left side');
        const right = requireSchema(definition.right, 'intersection right side');
        const parsedLeft = this.parseSchema(left, value, depth + 1);
        const parsedRight = this.parseSchema(right, value, depth + 1);
        const merged = mergeIntersectionValues(parsedLeft, parsedRight);
        if (!merged.valid) {
            throw new WorkflowZodRuntimeRegistryError(
                `Exact Zod intersection results cannot be merged at `
                + `${JSON.stringify(merged.path)}.`,
            );
        }
        return zodCore.parse(schema, merged.value);
    }

    private parseWrapper(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (definition.type === 'optional' && value === undefined) {
            return zodCore.parse(schema, value);
        }
        if (definition.type === 'nullable' && value === null) {
            return zodCore.parse(schema, value);
        }
        const inner = requireSchema(definition.innerType, `${definition.type} inner type`);
        const innerInput = value === undefined
            && (definition.type === 'default' || definition.type === 'prefault')
            ? definition.defaultValue
            : value;
        const parsed = this.parseSchema(inner, innerInput, depth + 1);
        return zodCore.parse(schema, parsed);
    }

    private parseLazy(
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        if (typeof definition.getter !== 'function') {
            throw new WorkflowZodRuntimeRegistryError(
                'Exact Zod lazy schema getter is unavailable.',
            );
        }
        const getter = definition.getter as () => unknown;
        return this.parseSchema(
            requireSchema(getter(), 'lazy schema result'),
            value,
            depth + 1,
        );
    }

    private parsePipe(
        schema: zodCore.$ZodType,
        definition: SchemaDefinition,
        value: unknown,
        depth: number,
    ): unknown {
        const input = requireSchema(definition.in, 'pipe input');
        const output = requireSchema(definition.out, 'pipe output');
        const parsedInput = this.parseSchema(input, value, depth + 1);
        const piped = zodCore.parse(schema, parsedInput);
        return this.parseSchema(output, piped, depth + 1);
    }
}

type IntersectionMergeResult =
    | Readonly<{valid: true; value: unknown}>
    | Readonly<{valid: false; path: readonly (string | number)[]}>;

function mergeIntersectionValues(left: unknown, right: unknown): IntersectionMergeResult {
    if (Object.is(left, right)) return {valid: true, value: left};
    if (left instanceof Date && right instanceof Date && left.getTime() === right.getTime()) {
        return {valid: true, value: left};
    }
    if (isRecord(left) && isRecord(right)) {
        const merged = Object.assign(Object.create(null) as Record<string, unknown>, left, right);
        for (const key of Object.keys(left)) {
            if (!Object.prototype.hasOwnProperty.call(right, key)) continue;
            const nested = mergeIntersectionValues(left[key], right[key]);
            if (!nested.valid) return {valid: false, path: [key, ...nested.path]};
            merged[key] = nested.value;
        }
        return {valid: true, value: merged};
    }
    if (Array.isArray(left) && Array.isArray(right)) {
        if (left.length !== right.length) return {valid: false, path: []};
        const merged: unknown[] = [];
        for (let index = 0; index < left.length; index += 1) {
            const nested = mergeIntersectionValues(left[index], right[index]);
            if (!nested.valid) return {valid: false, path: [index, ...nested.path]};
            merged.push(nested.value);
        }
        return {valid: true, value: merged};
    }
    return {valid: false, path: []};
}

function snapshotCacheKey(
    catalogSnapshotId: string,
    embeddedArtifacts: readonly PackageModuleArtifactSnapshot[],
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
    allowPackageFreeSnapshot: boolean,
): string {
    return stableSha256({
        catalogSnapshotId,
        embeddedArtifactsDigest: embeddedArtifacts.length === 0
            ? null
            : stableSha256(embeddedArtifacts),
        // The closure has to be part of the key: two runs share a catalog
        // snapshot id but carry only their own definitions' contracts, so a
        // key without it would hand one run a registry built for another.
        contractsDigest: stableSha256(contracts),
        allowPackageFreeSnapshot,
    });
}

function requireCatalogSnapshotId(value: string): string {
    if (value.length === 0) {
        throw new WorkflowZodRuntimeRegistryError(
            'Exact live Zod registry requires a catalog snapshot id.',
        );
    }
    return value;
}

function requireValueLabel(value: string): string {
    const normalized = value.trim();
    if (normalized.length === 0) {
        throw new WorkflowZodRuntimeRegistryError(
            'Exact Zod value parsing requires a non-empty label.',
        );
    }
    return normalized;
}

function contractRefId(schema: zodCore.$ZodType): string | null {
    const metadata = zodCore.globalRegistry.get(schema);
    const contractId: unknown = metadata?.[SPROUT_CONTRACT_REF_METADATA_KEY];
    return typeof contractId === 'string' ? contractId : null;
}

function schemaDefinition(schema: zodCore.$ZodType): SchemaDefinition {
    const definition: unknown = schema._zod.def;
    if (!isRecord(definition) || typeof definition.type !== 'string') {
        throw new WorkflowZodRuntimeRegistryError(
            'Exact live Zod schema definition is unavailable.',
        );
    }
    return definition as SchemaDefinition;
}

function requireSchema(value: unknown, label: string): zodCore.$ZodType {
    if (!isZodSchema(value)) {
        throw new WorkflowZodRuntimeRegistryError(
            `Exact Zod ${label} is unavailable.`,
        );
    }
    return value;
}

function optionalSchema(
    value: unknown,
    label: string,
): zodCore.$ZodType | undefined {
    return value === undefined ? undefined : requireSchema(value, label);
}

function requireSchemaArray(
    value: unknown,
    label: string,
): readonly zodCore.$ZodType[] {
    if (!Array.isArray(value)) {
        throw new WorkflowZodRuntimeRegistryError(
            `Exact Zod ${label} are unavailable.`,
        );
    }
    return value.map((schema) => requireSchema(schema, label));
}

function requireSchemaRecord(
    value: unknown,
    label: string,
): Readonly<Record<string, zodCore.$ZodType>> {
    if (!isRecord(value)) {
        throw new WorkflowZodRuntimeRegistryError(
            `Exact Zod ${label} is unavailable.`,
        );
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, schema]) => [
            key,
            requireSchema(schema, `${label} field "${key}"`),
        ]),
    );
}

function isZodSchema(value: unknown): value is zodCore.$ZodType {
    return isRecord(value)
        && isRecord(value._zod)
        && isRecord(value._zod.def);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
