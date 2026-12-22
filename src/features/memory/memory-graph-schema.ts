import {
    defineEdge,
    defineNode,
    embedding,
    searchable,
    type EdgeType,
    type NodeType,
} from '@nicia-ai/typegraph/core';
import {
    MEMORY_RESERVED_PROPERTY_NAMES,
    MEMORY_SYSTEM_PROPERTY_NAMES,
    type SproutEntity,
    type SproutEntityClaim,
    type SproutEntityPreview,
    type SproutEntityReview,
    type SproutEntityRetention,
    type SproutModelPolicy,
    type SproutRelation,
    type SproutRelationExpansion,
    type SproutSchema,
} from '@sprout/sdk';
import {z} from 'zod';

/** How the entry came to exist. Engine-set; never settable from a request. */
export const MEMORY_SOURCE_KIND_PROPERTY = 'sproutSourceKind';
/** How far the entry is trusted. Stated by the caller through the intent envelope. */
export const MEMORY_TRUST_TIER_PROPERTY = 'sproutTrustTier';
export const MEMORY_CONFIDENCE_PROPERTY = 'sproutConfidence';
export const MEMORY_IMPORTANCE_PROPERTY = 'sproutImportance';
/** Throttled recall stamps. Engine-owned; see `MemoryAccessStampService`. */
export const MEMORY_LAST_ACCESSED_AT_PROPERTY = 'sproutLastAccessedAt';
export const MEMORY_ACCESS_COUNT_PROPERTY = 'sproutAccessCount';
/** When the fact was observed, as distinct from when it was written. */
export const MEMORY_OBSERVED_AT_PROPERTY = 'sproutObservedAt';
/** Last semantic payload mutation; access and embedding maintenance never change it. */
export const MEMORY_CONTENT_UPDATED_AT_PROPERTY = 'sproutContentUpdatedAt';
export const MEMORY_VOLATILITY_PROPERTY = 'sproutVolatility';
/** Review gate for normative automatic memory: proposed, active or rejected. */
export const MEMORY_REVIEW_STATE_PROPERTY = 'sproutReviewState';
/** Set while a live contradiction involving this entry remains unresolved. */
export const MEMORY_CONTRADICTED_PROPERTY = 'sproutContradicted';
/** Engine-rendered subject and attribute label used only as a claim preview. */
export const MEMORY_CLAIM_TITLE_PROPERTY = 'sproutClaimTitle';
/** Normalized attribute label supplied in the engine-owned claim envelope. */
export const MEMORY_CLAIM_ATTRIBUTE_PROPERTY = 'sproutClaimAttribute';
/** Stable digest of entity kind, concrete subjects and normalized attribute. */
export const MEMORY_CLAIM_SLOT_DIGEST_PROPERTY = 'sproutClaimSlotDigest';
/** Canonical resolved numeric value for a scalar claim slot. */
export const MEMORY_SCALAR_VALUE_PROPERTY = 'sproutScalarValue';
/** Stable machine unit for the canonical scalar, including `count` for dimensionless totals. */
export const MEMORY_SCALAR_UNIT_PROPERTY = 'sproutScalarUnit';
/** Id of the entry that replaced this one. Hidden from current-knowledge reads. */
export const MEMORY_SUPERSEDED_BY_PROPERTY = 'sproutSupersededBy';
export const MEMORY_INVALIDATED_REASON_PROPERTY = 'sproutInvalidatedReason';
export const MEMORY_RETRACTION_REASON_PROPERTY = 'sproutRetractionReason';
/** Set only by an explicit user-facing forget; automatic formation may never revive it. */
export const MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY = 'sproutExplicitlyForgotten';
/** Durable proof that one automatic formation graph transaction reached this node. */
export const MEMORY_FORMATION_OPERATION_ID_PROPERTY = 'sproutFormationOperationId';
/** Set only by retraction (source withdrawn). Hidden from every knowledge read. */
export const MEMORY_RETRACTED_PROPERTY = 'sproutRetracted';

/**
 * Materialized on entity NODES only: the entry lifecycle fields.
 *
 * Deliberately loose. `trustTier`, `volatility` and `sourceKind` are closed
 * vocabularies at the service boundary but plain `z.string()` here, because
 * adding a member to a `z.enum` is a property *type* change to the graph store
 * and fails migration with a `MigrationError` — growing the vocabulary would
 * become a breaking schema change on a populated database. The numbers are
 * unbounded here for the same reason and clamped where they are accepted.
 *
 * All of them are optional, which is what makes adding this block to an
 * already materialized kind an automatic `status: 'migrated'` rather than a
 * migration failure.
 */
export const MemoryEntrySystemPropsShape = {
    sproutAdministratorActorId: z.string().max(256).optional(),
    sproutAdministratorAuditId: z.string().max(256).optional(),
    [MEMORY_SOURCE_KIND_PROPERTY]: z.string().max(64).optional(),
    [MEMORY_TRUST_TIER_PROPERTY]: z.string().max(32).optional(),
    [MEMORY_CONFIDENCE_PROPERTY]: z.number().optional(),
    [MEMORY_IMPORTANCE_PROPERTY]: z.number().optional(),
    [MEMORY_LAST_ACCESSED_AT_PROPERTY]: z.string().max(64).optional(),
    [MEMORY_ACCESS_COUNT_PROPERTY]: z.number().optional(),
    [MEMORY_OBSERVED_AT_PROPERTY]: z.string().max(64).optional(),
    [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: z.string().max(64).optional(),
    [MEMORY_VOLATILITY_PROPERTY]: z.string().max(32).optional(),
    [MEMORY_REVIEW_STATE_PROPERTY]: z.string().max(32).optional(),
    [MEMORY_CONTRADICTED_PROPERTY]: z.boolean().optional(),
    [MEMORY_CLAIM_TITLE_PROPERTY]: z.string().max(200).optional(),
    [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: z.string().max(128).optional(),
    [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: z.string().max(71).optional(),
    [MEMORY_SCALAR_VALUE_PROPERTY]: z.number().optional(),
    [MEMORY_SCALAR_UNIT_PROPERTY]: z.string().max(32).optional(),
    [MEMORY_SUPERSEDED_BY_PROPERTY]: z.string().max(256).optional(),
    [MEMORY_INVALIDATED_REASON_PROPERTY]: z.string().max(2_000).optional(),
    [MEMORY_RETRACTION_REASON_PROPERTY]: z.string().max(2_000).optional(),
    [MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY]: z.boolean().optional(),
    [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: z.string().max(256).optional(),
    [MEMORY_RETRACTED_PROPERTY]: z.boolean().optional(),
} as const;

/**
 * Companion property for an embedding slot: a versioned digest of the model,
 * dimensions, input limit and exact provider input used for the stored vector.
 *
 * It makes staleness explicit, makes backfill idempotent, and ensures changes
 * to the model or truncation limit cannot silently reuse an incompatible vector.
 */
export function embeddingDigestProperty(field: string): string {
    return `${field}Digest`;
}

const MemoryEmbeddingDigestSchema = z.string().max(128).optional();

/**
 * Every stored property an embedding slot owns. Both are engine-owned: neither
 * appears in an entity's payload schema, and both are dropped on the way in and
 * on the way out.
 */
export function embeddingSlotProperties(
    entity: Readonly<{embeddings: readonly Readonly<{field: string}>[]}>,
): readonly string[] {
    return entity.embeddings.flatMap((slot) => [slot.field, embeddingDigestProperty(slot.field)]);
}

export class MemorySchemaError extends Error {
    readonly code = 'memory_schema_invalid' as const;

    constructor(message: string) {
        super(message);
        this.name = 'MemorySchemaError';
    }
}

/**
 * The graph store owns `id`, `kind` and `meta` on every node. Contracts reused
 * as entities routinely declare those names, so conflicting properties are
 * stored under a prefixed alias and translated back on every read. Callers
 * always see the contract property names.
 */
export const MEMORY_ALIASED_PROPERTY_PREFIX = 'sproutProp';

export function aliasedPropertyName(property: string): string {
    return `${MEMORY_ALIASED_PROPERTY_PREFIX}${property[0].toUpperCase()}${property.slice(1)}`;
}

export function buildPropertyAliases(
    payloadSchema: z.ZodObject,
): ReadonlyMap<string, string> {
    const properties = new Set(objectShapeEntries(payloadSchema).map(([property]) => property));
    const aliases = new Map<string, string>();
    for (const [property] of objectShapeEntries(payloadSchema)) {
        if (!(MEMORY_RESERVED_PROPERTY_NAMES as readonly string[]).includes(property)) continue;
        const alias = aliasedPropertyName(property);
        if (properties.has(alias)) {
            throw new MemorySchemaError(
                `Memory entity property "${property}" aliases to already declared property `
                + `"${alias}".`,
            );
        }
        aliases.set(property, alias);
    }
    return aliases;
}

/**
 * A uniqueness constraint materialized from an entity `identity`. Each team has
 * its own graph namespace, so the business identity fields are the complete key.
 */
export type MemoryIdentityConstraint = Readonly<{
    name: string;
    fields: readonly string[];
    scope: 'kind';
    collation: 'binary';
}>;

export type MemoryEntityDefinition = Readonly<{
    packageName: string;
    descriptor: SproutEntity;
    name: string;
    description: string;
    /** Exact package schema used to validate caller payloads before writing. */
    payloadSchema: z.ZodObject;
    /** Contract property name to stored node property name, for reserved names only. */
    propertyAliases: ReadonlyMap<string, string>;
    searchable: readonly string[];
    embeddings: readonly Readonly<{field: string; dimensions: number}>[];
    identity: readonly string[];
    preview: SproutEntityPreview | null;
    claim: SproutEntityClaim | null;
    review: SproutEntityReview | null;
    retention: SproutEntityRetention;
    model: SproutModelPolicy;
    /** Present only when the entity declares an `identity`. */
    identityConstraint: MemoryIdentityConstraint | null;
    nodeType: NodeType;
}>;

export type MemoryRelationDefinition = Readonly<{
    packageName: string;
    descriptor: SproutRelation;
    name: string;
    description: string;
    from: readonly string[];
    to: readonly string[];
    expansion: SproutRelationExpansion | null;
    model: SproutModelPolicy;
    /** Exact package schema used to validate caller edge payloads before writing. */
    payloadSchema: z.ZodObject;
    edgeType: EdgeType;
}>;

function objectShapeEntries(
    schema: z.ZodObject,
): readonly (readonly [string, z.ZodType])[] {
    const shape = schema.shape as Readonly<Record<string, z.ZodType>>;
    return Object.entries(shape);
}

function asObjectSchema(schema: SproutSchema, path: string): z.ZodObject {
    const candidate = schema as unknown as {shape?: unknown};
    if (typeof candidate.shape !== 'object' || candidate.shape === null) {
        throw new MemorySchemaError(`${path} must be a Zod object schema.`);
    }
    return schema as unknown as z.ZodObject;
}

function unwrapOptional(schema: z.ZodType): z.ZodType {
    const def = (schema as unknown as {_zod?: {def?: {type?: string; innerType?: z.ZodType}}})._zod?.def;
    if (def === undefined) return schema;
    if (def.type === 'optional' || def.type === 'nullable' || def.type === 'default') {
        return def.innerType === undefined ? schema : unwrapOptional(def.innerType);
    }
    return schema;
}

function isStringSchema(schema: z.ZodType): boolean {
    const inner = unwrapOptional(schema);
    return (inner as unknown as {_zod?: {def?: {type?: string}}})._zod?.def?.type === 'string';
}

function isOptionalSchema(schema: z.ZodType): boolean {
    const type = (schema as unknown as {_zod?: {def?: {type?: string}}})._zod?.def?.type;
    return type === 'optional' || type === 'default';
}

function hasSchemaWrapper(schema: z.ZodType, wrapper: string): boolean {
    const def = (schema as unknown as {_zod?: {def?: {type?: string; innerType?: z.ZodType}}})
        ._zod?.def;
    if (def === undefined) return false;
    if (def.type === wrapper) return true;
    if (def.type !== 'optional' && def.type !== 'nullable' && def.type !== 'default') return false;
    return def.innerType !== undefined && hasSchemaWrapper(def.innerType, wrapper);
}

/**
 * Materializes the graph node schema for one entity: the package schema with
 * fulltext/vector overlays applied and the memory-owned system props appended.
 */
export function buildEntityNodeSchema(
    payloadSchema: z.ZodObject,
    descriptor: SproutEntity,
    aliases: ReadonlyMap<string, string>,
): z.ZodObject {
    const shape: Record<string, z.ZodType> = {};
    for (const [property, propertySchema] of objectShapeEntries(payloadSchema)) {
        shape[aliases.get(property) ?? property] = propertySchema;
    }

    for (const field of descriptor.searchable ?? []) {
        const stored = aliases.get(field) ?? field;
        if (!Object.prototype.hasOwnProperty.call(shape, stored)) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" declares searchable field "${field}" `
                + 'that is missing from its schema.',
            );
        }
        const declared = shape[stored];
        if (!isStringSchema(declared)) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" searchable field "${field}" must be a string property.`,
            );
        }
        if (hasSchemaWrapper(declared, 'nullable')) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" searchable field "${field}" must not be nullable.`,
            );
        }
        const indexed = searchable();
        shape[stored] = isOptionalSchema(declared) ? indexed.optional() : indexed;
    }

    for (const slot of descriptor.embeddings ?? []) {
        const digestField = embeddingDigestProperty(slot.field);
        for (const field of [slot.field, digestField]) {
            if (Object.prototype.hasOwnProperty.call(shape, field)) {
                throw new MemorySchemaError(
                    `Entity "${descriptor.name}" embedding field "${field}" collides with a schema property.`,
                );
            }
        }
        shape[slot.field] = embedding(slot.dimensions).optional();
        shape[digestField] = MemoryEmbeddingDigestSchema;
    }

    for (const property of Object.keys(MemoryEntrySystemPropsShape)) {
        if (Object.prototype.hasOwnProperty.call(shape, property)) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" declares memory-owned property "${property}".`,
            );
        }
    }

    const systemShape: Record<string, z.ZodType> = {...MemoryEntrySystemPropsShape};
    if (descriptor.claim !== undefined) {
        systemShape[MEMORY_CLAIM_TITLE_PROPERTY] = searchable().optional();
        systemShape[MEMORY_CLAIM_ATTRIBUTE_PROPERTY] = z.string().min(1).max(128).optional();
        systemShape[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] = z.string()
            .regex(/^sha256:[a-f0-9]{64}$/u)
            .optional();
    }
    return z.object({...shape, ...systemShape});
}

export function buildEntityDefinition(
    packageName: string,
    descriptor: SproutEntity,
    resolveContract: (contractId: string) => SproutSchema | undefined,
): MemoryEntityDefinition {
    const source = descriptor.schema === undefined
        ? resolveContract(descriptor.contractId)
        : descriptor.schema;
    if (source === undefined) {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" references unknown contract `
            + `"${String(descriptor.contractId)}".`,
        );
    }
    const payloadSchema = asObjectSchema(source, `entity "${descriptor.name}" schema`);
    const propertyAliases = buildPropertyAliases(payloadSchema);
    const nodeSchema = buildEntityNodeSchema(payloadSchema, descriptor, propertyAliases);

    const payloadShape = new Map(objectShapeEntries(payloadSchema));
    for (const field of descriptor.identity ?? []) {
        const declared = payloadShape.get(field);
        if (declared === undefined) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" declares identity field "${field}" `
                + 'that is missing from its schema.',
            );
        }
        // A nullable key would need a partial constraint, and a constraint
        // predicate does not survive schema serialization in the graph store.
        if (isOptionalSchema(declared) || hasSchemaWrapper(declared, 'nullable')) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" identity field "${field}" must be required.`,
            );
        }
    }
    validatePreview(descriptor, payloadShape);
    validateClaim(descriptor, payloadShape);
    validateReview(descriptor);
    for (const field of descriptor.contextSubject?.fields ?? []) {
        const declared = payloadShape.get(field);
        const inner = declared === undefined ? undefined : unwrapOptional(declared);
        if (inner === undefined || (!isStringSchema(inner)
            && !(inner instanceof z.ZodArray && inner.element instanceof z.ZodType
                && isStringSchema(inner.element)))) {
            throw new MemorySchemaError(`Entity "${descriptor.name}" context subject field "${field}" must be a string or string array.`);
        }
    }

    const claim = descriptor.claim ?? null;
    const searchableFields = [
        ...(claim === null ? [] : [MEMORY_CLAIM_TITLE_PROPERTY]),
        ...(descriptor.searchable ?? []),
    ];

    return Object.freeze({
        packageName,
        descriptor,
        name: descriptor.name,
        description: descriptor.description,
        payloadSchema,
        propertyAliases,
        searchable: Object.freeze(searchableFields),
        embeddings: Object.freeze((descriptor.embeddings ?? []).map((slot) =>
            Object.freeze({field: slot.field, dimensions: slot.dimensions})
        )),
        identity: Object.freeze([...(descriptor.identity ?? [])]),
        preview: descriptor.preview ?? null,
        claim,
        review: descriptor.review ?? null,
        retention: descriptor.retention ?? Object.freeze({quarantine: 'eligible' as const}),
        model: descriptor.model ?? Object.freeze({
            visibility: 'visible' as const,
            write: 'allowed' as const,
        }),
        identityConstraint: buildIdentityConstraint(descriptor, propertyAliases),
        nodeType: defineNode(descriptor.name, {
            schema: nodeSchema,
            description: descriptor.description,
        }) as NodeType,
    });
}

function validatePreview(
    descriptor: SproutEntity,
    payloadShape: ReadonlyMap<string, z.ZodType>,
): void {
    const preview = descriptor.preview;
    if (preview === undefined) return;
    if (preview.title.kind === 'claim') {
        if (descriptor.claim === undefined) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" uses a claim preview without declaring claim metadata.`,
            );
        }
    } else {
        requireStringPayloadField(descriptor, payloadShape, preview.title.field, 'preview title', true);
    }
    if (preview.summaryField !== undefined) {
        requireStringPayloadField(
            descriptor,
            payloadShape,
            preview.summaryField,
            'preview summary',
            false,
        );
    }
}

function validateClaim(
    descriptor: SproutEntity,
    payloadShape: ReadonlyMap<string, z.ZodType>,
): void {
    const claim = descriptor.claim;
    if (claim === undefined) return;
    if ((descriptor.identity?.length ?? 0) > 0) {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" cannot declare both claim metadata and a natural-key `
            + 'identity. Claim revisions require distinct rows so an explicit value can only be '
            + 'changed through memory_correct.',
        );
    }
    if (descriptor.preview?.title.kind !== 'claim') {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" claim metadata requires a claim preview.`,
        );
    }
    if (claim.effectiveAtField !== undefined) {
        requireStringPayloadField(
            descriptor,
            payloadShape,
            claim.effectiveAtField,
            'claim effective time',
            false,
        );
    }
}

function validateReview(descriptor: SproutEntity): void {
    if (descriptor.review === undefined || descriptor.claim !== undefined) return;
    throw new MemorySchemaError(
        `Entity "${descriptor.name}" cannot require automatic-formation review without `
        + 'declaring claim metadata.',
    );
}

function requireStringPayloadField(
    descriptor: SproutEntity,
    payloadShape: ReadonlyMap<string, z.ZodType>,
    field: string,
    role: string,
    required: boolean,
): void {
    const declared = payloadShape.get(field);
    if (declared === undefined) {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" ${role} field "${field}" is missing from its schema.`,
        );
    }
    if (!isStringSchema(declared) || hasSchemaWrapper(declared, 'nullable')) {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" ${role} field "${field}" must be a non-null string property.`,
        );
    }
    if (required && isOptionalSchema(declared)) {
        throw new MemorySchemaError(
            `Entity "${descriptor.name}" ${role} field "${field}" must be required.`,
        );
    }
}

function buildIdentityConstraint(
    descriptor: SproutEntity,
    aliases: ReadonlyMap<string, string>,
): MemoryIdentityConstraint | null {
    const identity = descriptor.identity ?? [];
    if (identity.length === 0) return null;
    return Object.freeze({
        name: `memory_${descriptor.name}_identity`,
        fields: Object.freeze(identity.map((field) => aliases.get(field) ?? field)),
        scope: 'kind',
        collation: 'binary',
    });
}

export function buildRelationDefinition(
    packageName: string,
    descriptor: SproutRelation,
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): MemoryRelationDefinition {
    const resolveEndpoints = (names: readonly string[], slot: string): readonly NodeType[] =>
        names.map((name) => {
            const entity = entities.get(name);
            if (entity === undefined) {
                throw new MemorySchemaError(
                    `Relation "${descriptor.name}" ${slot} references unknown entity "${name}".`,
                );
            }
            return entity.nodeType;
        });

    const from = resolveEndpoints(descriptor.from, 'from');
    const to = resolveEndpoints(descriptor.to, 'to');
    const declared = descriptor.schema === undefined
        ? z.object({}).strict()
        : asObjectSchema(descriptor.schema, `relation "${descriptor.name}" schema`);
    for (const [property] of objectShapeEntries(declared)) {
        if (!(MEMORY_SYSTEM_PROPERTY_NAMES as readonly string[]).includes(property)) continue;
        throw new MemorySchemaError(
            `Relation "${descriptor.name}" declares memory-owned property "${property}".`,
        );
    }
    const edgeType = from.length > 0 && to.length > 0
        ? defineEdge(descriptor.name, {
            schema: declared,
            description: descriptor.description,
            from,
            to,
        })
        : defineEdge(descriptor.name, {
            schema: declared,
            description: descriptor.description,
        });

    return Object.freeze({
        packageName,
        descriptor,
        name: descriptor.name,
        description: descriptor.description,
        from: Object.freeze([...descriptor.from]),
        to: Object.freeze([...descriptor.to]),
        expansion: descriptor.expansion ?? null,
        model: descriptor.model ?? Object.freeze({
            visibility: 'visible' as const,
            write: 'allowed' as const,
        }),
        payloadSchema: declared,
        edgeType: edgeType as EdgeType,
    });
}

export function assertNoSystemPropertyCollision(descriptor: SproutEntity): void {
    for (const property of MEMORY_SYSTEM_PROPERTY_NAMES) {
        if ((descriptor.searchable ?? []).includes(property)) {
            throw new MemorySchemaError(
                `Entity "${descriptor.name}" cannot index memory-owned property "${property}".`,
            );
        }
    }
}
