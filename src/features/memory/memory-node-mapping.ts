import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CLAIM_ATTRIBUTE_PROPERTY,
    MEMORY_CLAIM_TITLE_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_CONTRADICTED_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_RETRACTION_REASON_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SCALAR_UNIT_PROPERTY,
    MEMORY_SCALAR_VALUE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from './memory-graph-schema';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from './memory-graph-schema';
import {
    MemoryJsonObjectSchema,
    type MemoryEdge,
    type MemoryEntrySystem,
    type MemoryNode,
} from './memory.contracts';
import type {MemoryStoreEdge, MemoryStoreNode} from './memory-store.types';
import {MemoryNormalizedScalarSchema, type MemoryNormalizedScalar} from './memory-scalar';

/** Node props back to contract property names, dropping engine-owned fields. */
export function toPayload(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    for (const property of declaredProperties(entity)) {
        const stored = entity.propertyAliases.get(property) ?? property;
        if (!Object.prototype.hasOwnProperty.call(node, stored)) continue;
        data[property] = node[stored];
    }
    return data;
}

/**
 * Contract property names to stored node props.
 *
 * Only declared contract keys cross the boundary. This remains true when a
 * package intentionally uses a loose or passthrough Zod object: unknown values
 * may survive parsing, but they are not graph properties and cannot impersonate
 * engine-owned dimensions, lifecycle fields, aliases, or embedding slots.
 */
export function toNodeProps(
    entity: MemoryEntityDefinition,
    payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const props: Record<string, unknown> = {};
    for (const property of declaredProperties(entity)) {
        if (!Object.prototype.hasOwnProperty.call(payload, property)) continue;
        props[entity.propertyAliases.get(property) ?? property] = payload[property];
    }
    return props;
}

/**
 * Relation payload at the store boundary, restricted to the package-declared
 * shape. A Zod object may deliberately use `.passthrough()`; values preserved
 * by that mode are still not graph properties and, in particular, may never
 * become memory-owned dimensions on a retry update.
 */
export function toRelationProps(
    relation: MemoryRelationDefinition,
    payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const props: Record<string, unknown> = {};
    for (const property of declaredProperties(relation)) {
        if (!Object.prototype.hasOwnProperty.call(payload, property)) continue;
        props[property] = payload[property];
    }
    return props;
}

export function toMemoryNode(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): MemoryNode {
    return {
        entity: entity.name,
        id: node.id,
        version: node.meta.version,
        system: entrySystem(node),
        data: MemoryJsonObjectSchema.parse(toPayload(entity, node)),
        createdAt: node.meta.createdAt,
        updatedAt: node.meta.updatedAt,
    };
}

export function toMemoryEdge(
    relation: MemoryRelationDefinition,
    edge: MemoryStoreEdge,
): MemoryEdge {
    const data = toRelationProps(relation, edge);
    return {
        relation: relation.name,
        id: edge.id,
        from: {entity: edge.fromKind, id: edge.fromId},
        to: {entity: edge.toKind, id: edge.toId},
        data: MemoryJsonObjectSchema.parse(data),
    };
}

function declaredProperties(
    definition: Readonly<{payloadSchema: {shape: Readonly<Record<string, unknown>>}}>,
): readonly string[] {
    return Object.keys(definition.payloadSchema.shape);
}

/**
 * The engine-owned lifecycle block. `validFrom` / `validTo` come from the
 * store's own meta rather than a property: the validity window is the store's,
 * and duplicating it into props would let the two drift.
 */
export function entrySystem(node: MemoryStoreNode): MemoryEntrySystem {
    return {
        sourceKind: asNullableString(node[MEMORY_SOURCE_KIND_PROPERTY]),
        trustTier: asNullableString(node[MEMORY_TRUST_TIER_PROPERTY]),
        confidence: asNullableNumber(node[MEMORY_CONFIDENCE_PROPERTY]),
        importance: asNullableNumber(node[MEMORY_IMPORTANCE_PROPERTY]),
        observedAt: asNullableString(node[MEMORY_OBSERVED_AT_PROPERTY]),
        contentUpdatedAt: asNullableString(node[MEMORY_CONTENT_UPDATED_AT_PROPERTY]),
        volatility: asNullableString(node[MEMORY_VOLATILITY_PROPERTY]),
        claimTitle: asNullableString(node[MEMORY_CLAIM_TITLE_PROPERTY]),
        claimAttribute: asNullableString(node[MEMORY_CLAIM_ATTRIBUTE_PROPERTY]),
        normalizedScalar: normalizedScalar(node),
        lifecycleState: lifecycleState(node),
        reviewState: asNullableString(node[MEMORY_REVIEW_STATE_PROPERTY]),
        ...(typeof node.sproutAdministratorActorId === 'string' && typeof node.sproutAdministratorAuditId === 'string'
            ? {administratorAction: {actorUserId: node.sproutAdministratorActorId, auditId: node.sproutAdministratorAuditId}}
            : {}),
        retractionReason: asNullableString(node[MEMORY_RETRACTION_REASON_PROPERTY]),
        supersededBy: asNullableString(node[MEMORY_SUPERSEDED_BY_PROPERTY]),
        validFrom: node.meta.validFrom ?? null,
        validTo: node.meta.validTo ?? null,
        lastAccessedAt: asNullableString(node[MEMORY_LAST_ACCESSED_AT_PROPERTY]),
        accessCount: asNullableNumber(node[MEMORY_ACCESS_COUNT_PROPERTY]),
    };
}

function normalizedScalar(node: MemoryStoreNode): MemoryNormalizedScalar | null {
    const parsed = MemoryNormalizedScalarSchema.safeParse({
        value: node[MEMORY_SCALAR_VALUE_PROPERTY],
        unit: asNullableString(node[MEMORY_SCALAR_UNIT_PROPERTY]),
    });
    return parsed.success ? parsed.data : null;
}

function lifecycleState(
    node: MemoryStoreNode,
): 'active' | 'contradicted' | 'superseded' | 'retracted' {
    if (node[MEMORY_RETRACTED_PROPERTY] === true) return 'retracted';
    if (asNullableString(node[MEMORY_SUPERSEDED_BY_PROPERTY]) !== null) return 'superseded';
    if (node[MEMORY_CONTRADICTED_PROPERTY] === true) return 'contradicted';
    return 'active';
}

function asNullableString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
