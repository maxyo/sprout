import type {IndexDeclaration} from '@nicia-ai/typegraph';
import type {EdgeRegistration, NodeRegistration, NodeType} from '@nicia-ai/typegraph/core';
import type {SproutSchema} from '@sprout/sdk';
import type {PackageModuleRegistries} from '../workflows/catalog/package-module-loader';
import {
    MEMORY_FORMATION_JOURNAL_KIND,
    MEMORY_FORMATION_JOURNAL_NODE,
} from './formation/memory-formation-journal';
import {
    MEMORY_REMEMBER_JOURNAL_KIND,
    MEMORY_REMEMBER_JOURNAL_NODE,
} from './memory-remember-journal';
import {
    MEMORY_TOMBSTONE_IDENTITY,
    MEMORY_TOMBSTONE_KIND,
    MEMORY_TOMBSTONE_NODE,
} from './memory-tombstone';
import {
    assertNoSystemPropertyCollision,
    buildEntityDefinition,
    buildRelationDefinition,
    MemorySchemaError,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from './memory-graph-schema';

export type MemoryGraphDefinitions = Readonly<{
    activationDigest: string;
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
}>;

export const EMPTY_MEMORY_GRAPH_DEFINITIONS: MemoryGraphDefinitions = Object.freeze({
    activationDigest: '',
    entities: new Map<string, MemoryEntityDefinition>(),
    relations: new Map<string, MemoryRelationDefinition>(),
});

export function hasModelWritableMemoryEntity(
    definitions: MemoryGraphDefinitions,
): boolean {
    return [...definitions.entities.values()].some((entity) => entity.model.write === 'allowed');
}

const MEMORY_RUNTIME_ENTITY_NAMES = Object.freeze([
    MEMORY_FORMATION_JOURNAL_KIND,
    MEMORY_REMEMBER_JOURNAL_KIND,
    MEMORY_TOMBSTONE_KIND,
]);

/** Restricts a definition snapshot to the entity boundary declared by an agent. */
export function restrictMemoryGraphDefinitions(
    definitions: MemoryGraphDefinitions,
    allowedEntities: readonly string[] | undefined,
): MemoryGraphDefinitions {
    if (allowedEntities === undefined) return definitions;
    const allowed = new Set(allowedEntities);
    const entities = new Map(
        [...definitions.entities].filter(([name]) => allowed.has(name)),
    );
    const endpointAllowed = (names: readonly string[]): boolean =>
        names.length === 0 || names.some((name) => allowed.has(name));
    const relations = new Map(
        [...definitions.relations].filter(([, relation]) =>
            endpointAllowed(relation.from) && endpointAllowed(relation.to)),
    );
    return Object.freeze({
        activationDigest: definitions.activationDigest,
        entities,
        relations,
    });
}

/**
 * Builds the cross-package entity/relation set for a package registry snapshot.
 *
 * Entity and relation names share one global namespace across packages: a
 * collision is a hard failure, matching the descriptor id policy. Catalog
 * validation calls this to keep declaration errors fail-closed at build time,
 * while the runtime graph service tolerates a failure and degrades.
 */
export function buildMemoryGraphDefinitions(
    snapshot: PackageModuleRegistries,
): MemoryGraphDefinitions {
    const resolveContract = (contractId: string): SproutSchema | undefined =>
        snapshot.contracts.get(contractId)?.descriptor.schema;

    const entities = new Map<string, MemoryEntityDefinition>();
    for (const loaded of [...snapshot.entities.values()].sort(compareById)) {
        if (MEMORY_RUNTIME_ENTITY_NAMES.includes(loaded.descriptor.name)) {
            throw new MemorySchemaError(
                `Memory entity name "${loaded.descriptor.name}" is reserved by the runtime.`,
            );
        }
        assertNoSystemPropertyCollision(loaded.descriptor);
        const existing = entities.get(loaded.descriptor.name);
        if (existing !== undefined) {
            throw new MemorySchemaError(
                `Memory entity name "${loaded.descriptor.name}" is declared by both `
                + `"${existing.packageName}" and "${loaded.packageName}".`,
            );
        }
        entities.set(
            loaded.descriptor.name,
            buildEntityDefinition(loaded.packageName, loaded.descriptor, resolveContract),
        );
    }

    const relations = new Map<string, MemoryRelationDefinition>();
    for (const loaded of [...snapshot.relations.values()].sort(compareById)) {
        const existing = relations.get(loaded.descriptor.name);
        if (existing !== undefined) {
            throw new MemorySchemaError(
                `Memory relation name "${loaded.descriptor.name}" is declared by both `
                + `"${existing.packageName}" and "${loaded.packageName}".`,
            );
        }
        relations.set(
            loaded.descriptor.name,
            buildRelationDefinition(loaded.packageName, loaded.descriptor, entities),
        );
    }

    return Object.freeze({
        activationDigest: snapshot.activationDigest,
        entities,
        relations,
    });
}

function compareById(
    left: Readonly<{descriptor: Readonly<{id: string}>}>,
    right: Readonly<{descriptor: Readonly<{id: string}>}>,
): number {
    return left.descriptor.id.localeCompare(right.descriptor.id);
}

/**
 * Builds the `defineGraph` node/edge configuration for a definition set. Shared
 * so the runtime store and any harness cannot diverge on registration details
 * such as uniqueness constraints.
 */
export function buildMemoryGraphConfig(
    definitions: MemoryGraphDefinitions,
): Readonly<{
    nodes: Record<string, NodeRegistration>;
    edges: Record<string, EdgeRegistration>;
    indexes: readonly IndexDeclaration[];
}> {
    const reservedName = MEMORY_RUNTIME_ENTITY_NAMES.find((name) => definitions.entities.has(name));
    if (reservedName !== undefined) {
        throw new MemorySchemaError(
            `Memory entity name "${reservedName}" is reserved by the runtime.`,
        );
    }
    const allNodeTypes = [...definitions.entities.values()].map((entity) => entity.nodeType);
    const resolveEndpointTypes = (names: readonly string[]): readonly NodeType[] => (
        names.length === 0
            ? allNodeTypes
            : names.map((name) => {
                const entity = definitions.entities.get(name);
                if (entity === undefined) {
                    throw new MemorySchemaError(
                        `Memory relation endpoint references unknown entity "${name}".`,
                    );
                }
                return entity.nodeType;
            })
    );

    return {
        indexes: [],
        nodes: {
            [MEMORY_FORMATION_JOURNAL_KIND]: {
                type: MEMORY_FORMATION_JOURNAL_NODE,
                onDelete: 'cascade',
            },
            [MEMORY_REMEMBER_JOURNAL_KIND]: {
                type: MEMORY_REMEMBER_JOURNAL_NODE,
                onDelete: 'cascade',
            },
            [MEMORY_TOMBSTONE_KIND]: {
                type: MEMORY_TOMBSTONE_NODE,
                onDelete: 'cascade',
                unique: [MEMORY_TOMBSTONE_IDENTITY],
            },
            ...Object.fromEntries(
                [...definitions.entities.values()].map((entity) => [
                    entity.name,
                    {
                        type: entity.nodeType,
                        // Forgetting is a real delete, and an edge whose endpoint is
                        // gone means nothing, so connected edges go with the node.
                        onDelete: 'cascade',
                        ...(entity.identityConstraint === null
                            ? {}
                            : {unique: [entity.identityConstraint]}),
                    },
                ]),
            ),
        } as Record<string, NodeRegistration>,
        edges: {
            ...Object.fromEntries(
                [...definitions.relations.values()].map((relation) => [
                    relation.name,
                    {
                        type: relation.edgeType,
                        from: resolveEndpointTypes(relation.from),
                        to: resolveEndpointTypes(relation.to),
                        ...(relation.descriptor.cardinality === undefined
                            ? {}
                            : {cardinality: relation.descriptor.cardinality}),
                    },
                ]),
            ),
        } as Record<string, EdgeRegistration>,
    };
}
