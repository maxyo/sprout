import {z, type ZodType} from 'zod';

/**
 * Property names the memory engine materializes onto every entity node and
 * every relation edge.
 */
export const MEMORY_SHARED_SYSTEM_PROPERTY_NAMES = Object.freeze([
] as const);

/**
 * Property names the memory engine materializes onto entity NODES only: an
 * entry's lifecycle — where it came from, how far it is trusted, when it was
 * observed, how often it has been recalled, and whether something replaced it.
 * An edge carries no independent trust, so it does not get these.
 *
 * Every one is stored loosely — `z.string()`, `z.number()`, `z.boolean()` —
 * and never as a `z.enum`. Adding a member to an enum is a property *type*
 * change to the graph store and fails migration with a `MigrationError`, which
 * would make growing the vocabulary a breaking schema change. The closed
 * vocabularies live in the service-boundary schemas instead, where they can
 * grow freely and never reach the store's type system.
 */
export const MEMORY_ENTRY_SYSTEM_PROPERTY_NAMES = Object.freeze([
    'sproutSourceKind',
    'sproutTrustTier',
    'sproutConfidence',
    'sproutImportance',
    'sproutLastAccessedAt',
    'sproutAccessCount',
    'sproutObservedAt',
    'sproutContentUpdatedAt',
    'sproutVolatility',
    'sproutReviewState',
    'sproutContradicted',
    'sproutClaimTitle',
    'sproutClaimAttribute',
    'sproutClaimSlotDigest',
    'sproutScalarValue',
    'sproutScalarUnit',
    'sproutSupersededBy',
    'sproutInvalidatedReason',
    'sproutRetractionReason',
    'sproutExplicitlyForgotten',
    'sproutFormationOperationId',
    'sproutRetracted',
] as const);

/**
 * Every memory-owned property name. A package schema must not declare any of
 * them: the engine stamps them itself and rejects caller-supplied values.
 */
export const MEMORY_SYSTEM_PROPERTY_NAMES = Object.freeze([
    ...MEMORY_SHARED_SYSTEM_PROPERTY_NAMES,
    ...MEMORY_ENTRY_SYSTEM_PROPERTY_NAMES,
] as const);

/** No identity dimensions are embedded in rows; the graph namespace is the boundary. */
export const MEMORY_DIMENSION_PROPERTY_NAMES = Object.freeze([
] as const);

export type MemoryDimensionProperty = typeof MEMORY_DIMENSION_PROPERTY_NAMES[number];

/** Property names the graph store itself owns on a node. */
export const MEMORY_RESERVED_PROPERTY_NAMES = Object.freeze([
    'id',
    'kind',
    'meta',
] as const);

export const ENTITY_EMBEDDING_MIN_DIMENSIONS = 1;
export const ENTITY_EMBEDDING_MAX_DIMENSIONS = 4_096;

/**
 * The one embedding slot name every entity that carries a vector declares, and
 * the one dimension count it is declared at.
 *
 * Both are constants rather than per-entity choices because the graph store
 * fixes a field's dimensions at schema time: changing them is not a migration
 * but an `EmbeddingDimensionChangedError` plus a full `reembedVectorField`.
 * Sharing one name also lets retrieval address the slot without a per-entity
 * lookup table.
 *
 * The slot itself never appears in an entity's payload schema — the memory
 * feature materializes it, together with a `${field}Digest` companion, on the
 * graph node. That is deliberate: an agent must be structurally unable to hand
 * the store a raw vector.
 */
export const MEMORY_EMBEDDING_FIELD = 'sproutEmbedding';

/**
 * 1024 rather than the model's native 1536: OpenAI's `text-embedding-3-small`
 * supports Matryoshka truncation through its `dimensions` parameter, and the
 * vector is stored twice — in the vec0 table and inline in the node's props
 * JSON, where it is read and validated on every hydration.
 */
export const MEMORY_EMBEDDING_DIMENSIONS = 1_024;

export const EntityNameSchema = z.string()
    .min(1)
    .max(64)
    .regex(/^[A-Z][A-Za-z0-9]*$/u, 'Entity names must be PascalCase identifiers.');

export const RelationNameSchema = z.string()
    .min(1)
    .max(64)
    .regex(/^[a-z][A-Za-z0-9]*$/u, 'Relation names must be camelCase identifiers.');

export const EntityPropertyNameSchema = z.string()
    .min(1)
    .max(128)
    .regex(
        /^[A-Za-z_][A-Za-z0-9_]*$/u,
        'Entity property names must be top-level identifiers.',
    );

export const RELATION_CARDINALITIES = ['many', 'one', 'unique', 'oneActive'] as const;

export const RelationCardinalitySchema = z.enum(RELATION_CARDINALITIES);

export type RelationCardinality = z.infer<typeof RelationCardinalitySchema>;

export type SproutEntityEmbedding = Readonly<{
    field: string;
    dimensions: number;
}>;

export type SproutEntityPreview = Readonly<{
    title:
        | Readonly<{kind: 'field'; field: string}>
        | Readonly<{kind: 'claim'}>;
    summaryField?: string;
}>;

export type SproutEntityClaim = Readonly<{
    effectiveAtField?: string;
}>;

const MemoryGuidanceRulesSchema = z.array(z.string().trim().min(1).max(1_000)).min(1).max(8);

export const EntityMemoryGuidanceSchema = z.strictObject({
    write: MemoryGuidanceRulesSchema,
    recall: MemoryGuidanceRulesSchema,
    update: MemoryGuidanceRulesSchema,
});

export type SproutEntityMemoryGuidance = Readonly<{
    write: readonly string[];
    recall: readonly string[];
    update: readonly string[];
}>;

export const EntityContextSubjectSchema = z.strictObject({
    fields: z.array(EntityPropertyNameSchema).min(1).max(8).refine(
        (fields) => new Set(fields).size === fields.length,
        'Context subject fields must not repeat.',
    ),
    labels: z.array(z.string().trim().min(1).max(64)).min(1).max(8).optional(),
});

export type SproutEntityContextSubject = Readonly<{fields: readonly string[]; labels?: readonly string[]}>;

export type SproutEntityRetention = Readonly<{
    quarantine: 'eligible' | 'protected';
}>;

/** Review policy applied by the engine to entries created by automatic formation. */
export type SproutEntityReview = Readonly<{
    automaticFormation: 'confirmation_required';
    /** A claim about only its supporting authors may bypass team-level confirmation. */
    selfAuthoredSubject?: 'active';
}>;

export type SproutModelPolicy = Readonly<{
    visibility: 'visible' | 'hidden';
    write: 'allowed' | 'denied';
}>;

export type SproutRelationExpansion = Readonly<{
    direction: 'out' | 'in' | 'both';
    transit: boolean;
    priority: number;
}>;

type SproutEntitySchemaSelection<T> =
    | Readonly<{schema: ZodType<T>; contractId?: never}>
    | Readonly<{schema?: never; contractId: string}>;

type SproutEntityBase = Readonly<{
    kind: 'entity';
    id: string;
    name: string;
    description: string;
    searchable?: readonly string[];
    embeddings?: readonly SproutEntityEmbedding[];
    identity?: readonly string[];
    preview?: SproutEntityPreview;
    claim?: SproutEntityClaim;
    memoryGuidance?: SproutEntityMemoryGuidance;
    contextSubject?: SproutEntityContextSubject;
    review?: SproutEntityReview;
    retention?: SproutEntityRetention;
    model?: SproutModelPolicy;
}>;

export type SproutEntity<T = unknown> =
    SproutEntityBase
    & SproutEntitySchemaSelection<T>;

export type SproutEntityDefinition<T = unknown> =
    Omit<SproutEntityBase, 'kind'>
    & SproutEntitySchemaSelection<T>;

export type SproutRelation<T = unknown> = Readonly<{
    kind: 'relation';
    id: string;
    name: string;
    description: string;
    from: readonly string[];
    to: readonly string[];
    cardinality?: RelationCardinality;
    schema?: ZodType<T>;
    expansion?: SproutRelationExpansion;
    model?: SproutModelPolicy;
}>;

export type SproutRelationDefinition<T = unknown> = Omit<SproutRelation<T>, 'kind'>;

export type SproutEntitiesContribution = Readonly<{
    entities: readonly SproutEntity[];
    relations: readonly SproutRelation[];
}>;
