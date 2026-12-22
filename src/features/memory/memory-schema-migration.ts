import {MigrationError} from '@nicia-ai/typegraph';
import {isDeepStrictEqual} from 'node:util';
import type {MemoryGraphDefinitions} from './memory-entity-registry.service';
import {
    buildEntityNodeSchema,
    type MemoryEntityDefinition,
} from './memory-graph-schema';
import {z} from 'zod';

/**
 * Declaring an `embedding()` slot on an entity that is already materialized fails with
 * `MigrationError{reason:'breaking-change'}`, even though the change is purely additive.
 *
 * The cause is in the library, not in our schema. `serializeZodSchema` wraps
 * `z.toJSONSchema` in a bare try/catch, and `z.toJSONSchema` throws on the `embedding()`
 * brand ("Custom types cannot be represented in JSON Schema"). The fallback returns
 * `{type: "object"}` for the whole node, so the differ sees every property disappear and
 * classifies an additive change as breaking.
 *
 * Do not "fix" the entity schema in response to that message. The change really is
 * additive; the serialized form of it is not. `migrateSchema` commits it correctly.
 *
 * This predicate recognises exactly that degenerate shape and nothing else, so a genuine
 * breaking change still fails closed.
 */
export function isEmbeddingSerializationArtifact(
    error: unknown,
    definitions: MemoryGraphDefinitions,
): error is MigrationError {
    if (!(error instanceof MigrationError)) return false;
    const details = error.details;
    if (details.reason !== 'breaking-change') return false;
    const diff = 'diff' in details ? details.diff : undefined;
    if (diff === undefined) return false;

    // Only node schemas can produce the artifact. A breaking edge, index or ontology
    // change is a real one.
    if (diff.edges.some((change) => change.severity === 'breaking')) return false;
    if (diff.indexes.some((change) => change.severity === 'breaking')) return false;
    if (diff.ontology.some((change) => change.severity === 'breaking')) return false;
    if (diff.identity?.severity === 'breaking') return false;
    if (diff.extension?.severity === 'breaking') return false;
    if (diff.deprecatedKinds?.severity === 'breaking') return false;

    const breakingNodes = diff.nodes.filter((change) => change.severity === 'breaking');
    if (breakingNodes.length === 0) return false;

    return breakingNodes.every((change) => {
        if (change.type !== 'modified') return false;
        const entity = definitions.entities.get(change.kind);
        // Only a kind that actually declares an embedding can produce the artifact.
        if (entity === undefined) return false;
        if ((entity.descriptor.embeddings ?? []).length === 0) return false;
        if (!isCollapsedObjectSchema(change.after)) return false;
        // The collapsed `after` cannot tell "added an embedding" from "removed a
        // payload field and added an embedding". Rebuild the exact proposed schema
        // without embedding slots and require it to equal the committed `before`.
        // Any simultaneous payload/searchability/system change therefore fails closed
        // and must go through the explicit migration command.
        return matchesSchemaWithoutEmbeddings(change.before, entity);
    });
}

function matchesSchemaWithoutEmbeddings(
    before: unknown,
    entity: MemoryEntityDefinition,
): boolean {
    if (typeof before !== 'object' || before === null) return false;
    const properties = (before as Readonly<{properties?: unknown}>).properties;
    if (properties === undefined) return false;
    try {
        const descriptor = {...entity.descriptor, embeddings: []};
        const schema = buildEntityNodeSchema(
            entity.payloadSchema,
            descriptor,
            entity.propertyAliases,
        );
        return isDeepStrictEqual(properties, z.toJSONSchema(schema));
    } catch {
        return false;
    }
}

/**
 * The fallback shape `serializeZodSchema` emits when `z.toJSONSchema` throws: the node's
 * properties are gone and replaced by a bare `{type: "object"}`.
 */
function isCollapsedObjectSchema(after: unknown): boolean {
    if (typeof after !== 'object' || after === null) return false;
    const properties = (after as Readonly<Record<string, unknown>>).properties;
    if (typeof properties !== 'object' || properties === null) return false;
    const keys = Object.keys(properties);
    return keys.length === 1
        && keys[0] === 'type'
        && (properties as Readonly<Record<string, unknown>>).type === 'object';
}

export function describeMigrationError(error: MigrationError): string {
    const {fromVersion, toVersion, reason} = error.details;
    return `${reason} ${fromVersion} -> ${toVersion}`;
}
