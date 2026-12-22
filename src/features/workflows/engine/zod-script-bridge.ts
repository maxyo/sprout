import {SPROUT_CONTRACT_REF_METADATA_KEY} from '@sprout/sdk';
import * as zodCore from 'zod/v4/core';
import {stableSha256} from './common';
import type {
    RegisteredZodContract,
    ZodContractIdentity,
    ZodContractRegistry,
} from './zod-contract-registry';

export type ZodScriptLiteralValue = null | boolean | number | string;

export type ZodScriptConstraintValue =
    | ZodScriptLiteralValue
    | readonly ZodScriptConstraintValue[]
    | ZodScriptConstraintObject;

export interface ZodScriptConstraintObject {
    readonly [key: string]: ZodScriptConstraintValue;
}

export type ZodScriptRefinementMetadata = Readonly<{
    kind: string;
    custom: boolean;
    parameters: Readonly<Record<string, ZodScriptConstraintValue>>;
}>;

type ZodScriptMetadataBase = Readonly<{
    scriptType: string;
    refinements: readonly ZodScriptRefinementMetadata[];
}>;

export type ZodScriptPrimitiveMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'string' | 'bool' | 'double' | 'null';
}>;

export type ZodScriptDynamicMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'dynamic';
    reason: string;
}>;

export type ZodScriptLiteralMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'literal';
    values: readonly ZodScriptLiteralValue[];
}>;

export type ZodScriptEnumMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'enum';
    values: readonly (number | string)[];
}>;

export type ZodScriptArrayMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'array';
    element: ZodScriptTypeMetadata;
}>;

export type ZodScriptRecordMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'record';
    key: ZodScriptTypeMetadata;
    value: ZodScriptTypeMetadata;
}>;

export type ZodScriptObjectFieldMetadata = Readonly<{
    inputRequired: boolean;
    outputRequired: boolean;
    type: ZodScriptTypeMetadata;
}>;

export type ZodScriptObjectStrictness = 'strip' | 'strict' | 'passthrough' | 'catchall';

export type ZodScriptObjectMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'object';
    name: string;
    fields: Readonly<Record<string, ZodScriptObjectFieldMetadata>>;
    strictness: ZodScriptObjectStrictness;
    catchall?: ZodScriptTypeMetadata;
}>;

export type ZodScriptUnionMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'union';
    alternatives: readonly ZodScriptTypeMetadata[];
    discriminator: string | null;
}>;

export type ZodScriptWrapperKind =
    | 'optional'
    | 'default'
    | 'prefault'
    | 'nullable'
    | 'nonoptional'
    | 'readonly'
    | 'lazy';

export type ZodScriptWrapperMetadata = ZodScriptMetadataBase & Readonly<{
    kind: ZodScriptWrapperKind;
    inner: ZodScriptTypeMetadata;
    inputOptional: boolean;
    outputOptional: boolean;
}>;

export type ZodScriptPipeMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'pipe';
    input: ZodScriptTypeMetadata;
    output: ZodScriptTypeMetadata;
}>;

export type ZodScriptReferenceMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'reference';
    targetContractId: string;
    targetSchemaDigest: string;
    targetPath: string;
    recursive: boolean;
}>;

export type ZodScriptContractRefMetadata = ZodScriptMetadataBase & Readonly<{
    kind: 'contract_ref';
    contractId: string;
    schemaDigest: string;
    target: ZodScriptTypeMetadata;
}>;

export type ZodScriptTypeMetadata =
    | ZodScriptPrimitiveMetadata
    | ZodScriptDynamicMetadata
    | ZodScriptLiteralMetadata
    | ZodScriptEnumMetadata
    | ZodScriptArrayMetadata
    | ZodScriptRecordMetadata
    | ZodScriptObjectMetadata
    | ZodScriptUnionMetadata
    | ZodScriptWrapperMetadata
    | ZodScriptPipeMetadata
    | ZodScriptReferenceMetadata
    | ZodScriptContractRefMetadata;

export type ZodScriptNamedType = Readonly<{
    name: string;
    fields: Readonly<Record<string, string>>;
    optionalFields?: readonly string[];
    additionalType?: string;
}>;

export type ZodScriptCompilation = ZodContractIdentity & Readonly<{
    scriptType: string;
    metadata: ZodScriptTypeMetadata;
    namedTypes: readonly ZodScriptNamedType[];
    environmentDigest: string;
}>;

export type CompileZodScriptTypeOptions = ZodContractIdentity & Readonly<{
    registry: ZodContractRegistry;
    contractRefDigests?: ReadonlyMap<string, string>;
}>;

export class ZodScriptBridgeError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'ZodScriptBridgeError';
    }
}

const DYNAMIC_SCRIPT_TYPE = 'unknown';
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function compileZodScriptType(
    schema: zodCore.$ZodType,
    options: CompileZodScriptTypeOptions,
): ZodScriptCompilation {
    const root = options.registry.register(options, schema);
    const compiler = new ZodScriptCompiler(
        options.registry,
        options.contractRefDigests ?? new Map<string, string>(),
    );
    const metadata = compiler.visit(root.schema, root, ['$']);
    const namedTypes = Object.freeze([...compiler.namedTypes]);
    const environmentDigest = stableSha256({
        contractId: root.contractId,
        schemaDigest: root.schemaDigest,
        metadata,
        namedTypes,
    });
    return Object.freeze({
        contractId: root.contractId,
        schemaDigest: root.schemaDigest,
        scriptType: metadata.scriptType,
        metadata,
        namedTypes,
        environmentDigest,
    });
}

type VisitState = {
    readonly identity: RegisteredZodContract;
    readonly path: readonly string[];
    active: boolean;
    metadata?: ZodScriptTypeMetadata;
};

class ZodScriptCompiler {
    public readonly namedTypes: ZodScriptNamedType[] = [];

    private readonly states = new WeakMap<
        zodCore.$ZodType,
        Map<string, VisitState>
    >();

    public constructor(
        private readonly registry: ZodContractRegistry,
        private readonly contractRefDigests: ReadonlyMap<string, string>,
    ) {}

    public visit(
        schema: zodCore.$ZodType,
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptTypeMetadata {
        const referencedContractId = contractRefId(schema);
        if (referencedContractId !== null) {
            const referencedDigest = this.contractRefDigests.get(referencedContractId);
            if (referencedDigest === undefined) {
                throw new ZodScriptBridgeError(
                    `Contract reference "${referencedContractId}" has no exact schema digest `
                    + 'binding in the current SCRIPT compilation environment.',
                );
            }
            const referenced = this.registry.resolveContractRef(
                referencedContractId,
                referencedDigest,
            );
            const target = this.visit(referenced.schema, referenced, ['$']);
            return Object.freeze({
                kind: 'contract_ref',
                contractId: referenced.contractId,
                schemaDigest: referenced.schemaDigest,
                scriptType: target.scriptType,
                refinements: Object.freeze([]),
                target,
            });
        }

        const identityKey = `${identity.contractId}\u0000${identity.schemaDigest}`;
        const schemaStates = this.states.get(schema) ?? new Map<string, VisitState>();
        this.states.set(schema, schemaStates);
        const existing = schemaStates.get(identityKey);
        if (existing !== undefined) {
            return Object.freeze({
                kind: 'reference',
                targetContractId: existing.identity.contractId,
                targetSchemaDigest: existing.identity.schemaDigest,
                targetPath: formatPath(existing.path),
                recursive: existing.active,
                scriptType: existing.active
                    ? schema._zod.def.type === 'object'
                        ? objectTypeName(existing.identity, existing.path)
                        : DYNAMIC_SCRIPT_TYPE
                    : existing.metadata?.scriptType ?? DYNAMIC_SCRIPT_TYPE,
                refinements: Object.freeze([]),
            });
        }

        const state: VisitState = {
            identity,
            path,
            active: true,
        };
        schemaStates.set(identityKey, state);
        try {
            const metadata = this.visitNewSchema(schema, identity, path);
            state.metadata = metadata;
            state.active = false;
            return metadata;
        } catch (error) {
            schemaStates.delete(identityKey);
            throw error;
        }
    }

    private visitNewSchema(
        schema: zodCore.$ZodType,
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptTypeMetadata {
        const def = schemaDefinition(schema, identity, path);
        const refinements = extractRefinements(schema);
        switch (def.type) {
            case 'string':
            case 'template_literal':
                return primitiveMetadata('string', 'string', refinements);
            case 'boolean':
                return primitiveMetadata('bool', 'boolean', refinements);
            case 'number':
            case 'int':
                return primitiveMetadata('double', 'number', refinements);
            case 'null':
                return primitiveMetadata('null', 'null', refinements);
            case 'unknown':
                return dynamicMetadata('unconstrained JSON value requiring explicit narrowing');
            case 'literal':
                return this.visitLiteral(def, refinements, identity, path);
            case 'enum':
                return this.visitEnum(schema, refinements, identity, path);
            case 'array':
                return this.visitArray(def, refinements, identity, path);
            case 'record':
                return this.visitRecord(def, refinements, identity, path);
            case 'object':
                return this.visitObject(def, refinements, identity, path);
            case 'union':
                return this.visitUnion(def, refinements, identity, path);
            case 'optional':
            case 'default':
            case 'prefault':
            case 'nullable':
            case 'nonoptional':
            case 'readonly':
                return this.visitWrapper(def.type, def, schema, refinements, identity, path);
            case 'lazy':
                return this.visitLazy(def, schema, refinements, identity, path);
            case 'pipe':
                return this.visitPipe(def, refinements, identity, path);
            case 'success':
                return primitiveMetadata('bool', 'boolean', refinements);
            default:
                throw unsupportedSchema(identity, path, def.type);
        }
    }

    private visitLiteral(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptLiteralMetadata {
        const rawValues = requireArray(def.values, identity, path, 'literal values');
        const values = Object.freeze(rawValues.map((value) =>
            requireJsonLiteral(value, identity, path)
        ));
        return Object.freeze({
            kind: 'literal',
            values,
            scriptType: commonLiteralScriptType(values),
            refinements,
        });
    }

    private visitEnum(
        schema: zodCore.$ZodType,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptEnumMetadata {
        const rawValues = schema._zod.values;
        if (rawValues === undefined) {
            throw invalidSchema(identity, path, 'enum values are unavailable');
        }
        const values = Object.freeze([...rawValues].map((value) => {
            const literal = requireJsonLiteral(value, identity, path);
            if (typeof literal !== 'string' && typeof literal !== 'number') {
                throw invalidSchema(
                    identity,
                    path,
                    'SCRIPT-visible enums may contain only strings or JSON numbers',
                );
            }
            return literal;
        }));
        return Object.freeze({
            kind: 'enum',
            values,
            scriptType: commonLiteralScriptType(values),
            refinements,
        });
    }

    private visitArray(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptArrayMetadata {
        const elementSchema = requireZodSchema(def.element, identity, path, 'array element');
        const element = this.visit(elementSchema, identity, [...path, 'items']);
        return Object.freeze({
            kind: 'array',
            element,
            scriptType: `Array<${element.scriptType}>`,
            refinements,
        });
    }

    private visitRecord(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptRecordMetadata {
        const keySchema = requireZodSchema(def.keyType, identity, path, 'record key');
        const valueSchema = requireZodSchema(def.valueType, identity, path, 'record value');
        const key = this.visit(keySchema, identity, [...path, 'keys']);
        if (key.kind !== 'enum' && key.kind !== 'literal' && key.scriptType !== 'string') {
            throw invalidSchema(
                identity,
                path,
                `record keys must have SCRIPT string type, received "${key.scriptType}"`,
            );
        }
        const value = this.visit(valueSchema, identity, [...path, 'values']);
        return Object.freeze({
            kind: 'record',
            key,
            value,
            scriptType: `Record<string, ${value.scriptType}>`,
            refinements,
        });
    }

    private visitObject(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptObjectMetadata {
        const shape = requireRecord(def.shape, identity, path, 'object shape');
        const name = objectTypeName(identity, path);
        const fields: Record<string, ZodScriptObjectFieldMetadata> =
            Object.create(null) as Record<string, ZodScriptObjectFieldMetadata>;
        const scriptFields: Record<string, string> =
            Object.create(null) as Record<string, string>;

        for (const fieldName of Object.keys(shape).sort()) {
            if (FORBIDDEN_OBJECT_KEYS.has(fieldName)) {
                throw invalidSchema(
                    identity,
                    [...path, fieldName],
                    `object field "${fieldName}" is forbidden in SCRIPT-visible contracts`,
                );
            }
            const fieldSchema = requireZodSchema(
                shape[fieldName],
                identity,
                [...path, fieldName],
                'object field',
            );
            const fieldType = this.visit(
                fieldSchema,
                identity,
                [...path, 'properties', fieldName],
            );
            fields[fieldName] = Object.freeze({
                inputRequired: fieldSchema._zod.optin !== 'optional',
                outputRequired: fieldSchema._zod.optout !== 'optional',
                type: fieldType,
            });
            scriptFields[fieldName] = fieldType.scriptType;
        }

        const {strictness, catchall} = this.visitObjectCatchall(
            def.catchall,
            identity,
            [...path, 'additionalProperties'],
        );
        this.namedTypes.push(Object.freeze({
            name,
            fields: Object.freeze(scriptFields),
            optionalFields: Object.freeze(Object.keys(fields).filter((field) => !fields[field].outputRequired)),
            ...(catchall === undefined ? {} : {additionalType: catchall.scriptType}),
        }));
        return Object.freeze({
            kind: 'object',
            name,
            fields: Object.freeze(fields),
            strictness,
            ...(catchall === undefined ? {} : {catchall}),
            scriptType: name,
            refinements,
        });
    }

    private visitObjectCatchall(
        rawCatchall: unknown,
        identity: RegisteredZodContract,
        path: readonly string[],
    ): Readonly<{
        strictness: ZodScriptObjectStrictness;
        catchall?: ZodScriptTypeMetadata;
    }> {
        if (rawCatchall === undefined) return {strictness: 'strip'};
        const catchallSchema = requireZodSchema(rawCatchall, identity, path, 'object catchall');
        const type = schemaDefinition(catchallSchema, identity, path).type;
        if (type === 'never') return {strictness: 'strict'};
        if (type === 'unknown' || type === 'any') {
            return {
                strictness: 'passthrough',
                catchall: dynamicMetadata('passthrough object properties'),
            };
        }
        return {
            strictness: 'catchall',
            catchall: this.visit(catchallSchema, identity, path),
        };
    }

    private visitUnion(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptUnionMetadata {
        const rawOptions = requireArray(def.options, identity, path, 'union alternatives');
        if (rawOptions.length === 0) {
            throw invalidSchema(identity, path, 'union must contain at least one alternative');
        }
        const alternatives = Object.freeze(rawOptions.map((option, index) =>
            this.visit(
                requireZodSchema(
                    option,
                    identity,
                    [...path, String(index)],
                    'union alternative',
                ),
                identity,
                [...path, 'alternatives', String(index)],
            )
        ));
        const commonScriptType = [...new Set(alternatives.map((alternative) => alternative.scriptType))].join(' | ');
        return Object.freeze({
            kind: 'union',
            alternatives,
            discriminator: typeof def.discriminator === 'string'
                ? def.discriminator
                : null,
            scriptType: commonScriptType,
            refinements,
        });
    }

    private visitWrapper(
        kind: Exclude<ZodScriptWrapperKind, 'lazy'>,
        def: SchemaDefinition,
        schema: zodCore.$ZodType,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptWrapperMetadata {
        const innerSchema = requireZodSchema(def.innerType, identity, path, `${kind} inner type`);
        const inner = this.visit(innerSchema, identity, [...path, kind]);
        return Object.freeze({
            kind,
            inner,
            inputOptional: schema._zod.optin === 'optional',
            outputOptional: schema._zod.optout === 'optional',
            scriptType: kind === 'nullable'
                ? `(${inner.scriptType}) | null`
                : schema._zod.optout === 'optional'
                    ? `(${inner.scriptType}) | undefined`
                    : inner.scriptType,
            refinements,
        });
    }

    private visitLazy(
        def: SchemaDefinition,
        schema: zodCore.$ZodType,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptWrapperMetadata {
        const rawGetter = def.getter;
        if (typeof rawGetter !== 'function') {
            throw invalidSchema(identity, path, 'lazy schema getter is unavailable');
        }
        const getter = rawGetter as () => unknown;
        const resolved = getter();
        const inner = this.visit(
            requireZodSchema(resolved, identity, path, 'lazy schema result'),
            identity,
            [...path, 'lazy'],
        );
        return Object.freeze({
            kind: 'lazy',
            inner,
            inputOptional: schema._zod.optin === 'optional',
            outputOptional: schema._zod.optout === 'optional',
            scriptType: inner.scriptType,
            refinements,
        });
    }

    private visitPipe(
        def: SchemaDefinition,
        refinements: readonly ZodScriptRefinementMetadata[],
        identity: RegisteredZodContract,
        path: readonly string[],
    ): ZodScriptPipeMetadata {
        if (typeof def.transform === 'function' || typeof def.reverseTransform === 'function') {
            throw unsupportedSchema(identity, path, 'transforming pipe');
        }
        const inputSchema = requireZodSchema(def.in, identity, path, 'pipe input');
        const outputSchema = requireZodSchema(def.out, identity, path, 'pipe output');
        if (containsTransform(inputSchema) || containsTransform(outputSchema)) {
            throw unsupportedSchema(identity, path, 'transform');
        }
        const input = this.visit(inputSchema, identity, [...path, 'pipeInput']);
        const output = this.visit(outputSchema, identity, [...path, 'pipeOutput']);
        return Object.freeze({
            kind: 'pipe',
            input,
            output,
            scriptType: output.scriptType,
            refinements,
        });
    }
}

type SchemaDefinition = Readonly<Record<string, unknown>> & Readonly<{
    type: string;
}>;

function schemaDefinition(
    schema: zodCore.$ZodType,
    identity: RegisteredZodContract,
    path: readonly string[],
): SchemaDefinition {
    const def: unknown = schema._zod.def;
    if (!isRecord(def) || typeof def.type !== 'string') {
        throw invalidSchema(identity, path, 'Zod v4 schema definition is unavailable');
    }
    return def as SchemaDefinition;
}

function contractRefId(schema: zodCore.$ZodType): string | null {
    const metadata = zodCore.globalRegistry.get(schema);
    const contractRef: unknown = metadata?.[SPROUT_CONTRACT_REF_METADATA_KEY];
    return typeof contractRef === 'string' ? contractRef : null;
}

function primitiveMetadata(
    kind: ZodScriptPrimitiveMetadata['kind'],
    scriptType: string,
    refinements: readonly ZodScriptRefinementMetadata[],
): ZodScriptPrimitiveMetadata {
    return Object.freeze({
        kind,
        scriptType,
        refinements,
    });
}

function dynamicMetadata(reason: string): ZodScriptDynamicMetadata {
    return Object.freeze({
        kind: 'dynamic',
        reason,
        scriptType: DYNAMIC_SCRIPT_TYPE,
        refinements: Object.freeze([]),
    });
}

function extractRefinements(
    schema: zodCore.$ZodType,
): readonly ZodScriptRefinementMetadata[] {
    const def: unknown = schema._zod.def;
    if (!isRecord(def)) return Object.freeze([]);
    const checkDefinitions: Record<string, unknown>[] = [];
    if (typeof def.check === 'string') checkDefinitions.push(def);
    if (Array.isArray(def.checks)) {
        for (const check of def.checks) {
            if (!isRecord(check) || !isRecord(check._zod)) continue;
            const checkDef: unknown = check._zod.def;
            if (isRecord(checkDef)) checkDefinitions.push(checkDef);
        }
    }
    return Object.freeze(checkDefinitions.map((checkDefinition) => {
        const kind = typeof checkDefinition.check === 'string'
            ? checkDefinition.check
            : typeof checkDefinition.type === 'string'
                ? checkDefinition.type
                : 'unknown';
        const parameters: Record<string, ZodScriptConstraintValue> = {};
        const seen = new WeakSet();
        for (const [key, value] of Object.entries(checkDefinition).sort(([left], [right]) =>
            left.localeCompare(right)
        )) {
            if (key === 'check' || key === 'type') continue;
            const normalized = normalizeConstraintValue(value, seen);
            if (normalized !== undefined) parameters[key] = normalized;
        }
        return Object.freeze({
            kind,
            custom: kind === 'custom',
            parameters: Object.freeze(parameters),
        });
    }));
}

function normalizeConstraintValue(
    value: unknown,
    seen: WeakSet<object>,
): ZodScriptConstraintValue | undefined {
    if (value === undefined) return undefined;
    if (
        value === null
        || typeof value === 'string'
        || typeof value === 'boolean'
    ) {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (typeof value === 'symbol') return value.description ?? '<symbol>';
    if (typeof value === 'function') return '<function>';
    if (value instanceof RegExp) {
        return Object.freeze({
            source: value.source,
            flags: value.flags,
        });
    }
    if (Array.isArray(value)) {
        return Object.freeze(value
            .map((entry) => normalizeConstraintValue(entry, seen))
            .filter((entry): entry is ZodScriptConstraintValue => entry !== undefined));
    }
    if (value instanceof Set) {
        return Object.freeze([...value]
            .map((entry) => normalizeConstraintValue(entry, seen))
            .filter((entry): entry is ZodScriptConstraintValue => entry !== undefined)
            .sort(compareConstraintValues));
    }
    if (!isRecord(value)) return Object.prototype.toString.call(value);
    if (seen.has(value)) return '<circular>';
    if (isZodSchema(value)) {
        return Object.freeze({zodType: value._zod.def.type});
    }
    seen.add(value);
    const output: Record<string, ZodScriptConstraintValue> = {};
    for (const [key, nested] of Object.entries(value).sort(([left], [right]) =>
        left.localeCompare(right)
    )) {
        const normalized = normalizeConstraintValue(nested, seen);
        if (normalized !== undefined) output[key] = normalized;
    }
    seen.delete(value);
    return Object.freeze(output);
}

function compareConstraintValues(
    left: ZodScriptConstraintValue,
    right: ZodScriptConstraintValue,
): number {
    return JSON.stringify(left).localeCompare(JSON.stringify(right));
}

function containsTransform(
    schema: zodCore.$ZodType,
    seen = new WeakSet<zodCore.$ZodType>(),
): boolean {
    if (seen.has(schema)) return false;
    seen.add(schema);
    const def: unknown = schema._zod.def;
    if (!isRecord(def)) return true;
    if (def.type === 'transform') return true;
    if (def.type !== 'pipe') return false;
    if (typeof def.transform === 'function' || typeof def.reverseTransform === 'function') {
        return true;
    }
    return (isZodSchema(def.in) && containsTransform(def.in, seen))
        || (isZodSchema(def.out) && containsTransform(def.out, seen));
}

function objectTypeName(
    identity: RegisteredZodContract,
    path: readonly string[],
): string {
    const digest = stableSha256({
        contractId: identity.contractId,
        schemaDigest: identity.schemaDigest,
        path,
    });
    return `SproutContract_${digest.slice('sha256:'.length, 'sha256:'.length + 24)}`;
}

function commonLiteralScriptType(values: readonly ZodScriptLiteralValue[]): string {
    return [...new Set(values.map((value) => JSON.stringify(value)))].join(' | ') || 'never';
}

function requireJsonLiteral(
    value: unknown,
    identity: RegisteredZodContract,
    path: readonly string[],
): ZodScriptLiteralValue {
    if (
        value === null
        || typeof value === 'string'
        || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value))
    ) {
        return value;
    }
    throw invalidSchema(
        identity,
        path,
        'literal value must be JSON-safe string, boolean, number, or null',
    );
}

function requireZodSchema(
    value: unknown,
    identity: RegisteredZodContract,
    path: readonly string[],
    label: string,
): zodCore.$ZodType {
    if (!isZodSchema(value)) {
        throw invalidSchema(identity, path, `${label} is not a live Zod v4 schema`);
    }
    return value;
}

function requireRecord(
    value: unknown,
    identity: RegisteredZodContract,
    path: readonly string[],
    label: string,
): Readonly<Record<string, unknown>> {
    if (!isRecord(value)) {
        throw invalidSchema(identity, path, `${label} is unavailable`);
    }
    return value;
}

function requireArray(
    value: unknown,
    identity: RegisteredZodContract,
    path: readonly string[],
    label: string,
): readonly unknown[] {
    if (!Array.isArray(value)) {
        throw invalidSchema(identity, path, `${label} are unavailable`);
    }
    return value;
}

function isZodSchema(value: unknown): value is zodCore.$ZodType {
    if (!isRecord(value) || !isRecord(value._zod)) return false;
    return isRecord(value._zod.def) && typeof value._zod.def.type === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidSchema(
    identity: RegisteredZodContract,
    path: readonly string[],
    detail: string,
): ZodScriptBridgeError {
    return new ZodScriptBridgeError(
        `Zod contract "${identity.contractId}" at ${formatPath(path)} is not SCRIPT-visible: `
        + `${detail}.`,
    );
}

function unsupportedSchema(
    identity: RegisteredZodContract,
    path: readonly string[],
    zodType: string,
): ZodScriptBridgeError {
    return invalidSchema(
        identity,
        path,
        `Zod output type "${zodType}" is unsupported or not statically determinable`,
    );
}

function formatPath(path: readonly string[]): string {
    return path.reduce((output, segment, index) => {
        if (index === 0) return segment;
        return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)
            ? `${output}.${segment}`
            : `${output}[${JSON.stringify(segment)}]`;
    }, '');
}
