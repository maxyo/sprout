import {randomUUID} from 'node:crypto';
import {Injectable, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {MemoryGraphService} from '../features/memory/memory-graph.service';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CLAIM_ATTRIBUTE_PROPERTY,
    MEMORY_CLAIM_TITLE_PROPERTY,
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_CONTRADICTED_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_FORMATION_OPERATION_ID_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_RETRACTION_REASON_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../features/memory/memory-graph-schema';
import {toNodeProps, toRelationProps} from '../features/memory/memory-node-mapping';
import {MEMORY_TOMBSTONE_KIND, MemoryTombstoneSchema} from '../features/memory/memory-tombstone';
import type {MemoryGraphDefinitions} from '../features/memory/memory-entity-registry.service';
import {canonicalPersonKey} from '../features/memory/memory-canonical-keys';
import {
    benchNormalizeDigest,
    type BenchSeedEndpoint,
    type BenchSeedRequest,
    type BenchSeedSystemFields,
} from './bench-request-contracts';

/**
 * Direct graph seeding for benchmark fixtures.
 *
 * It writes the raw store inside one `store.transaction`, deliberately bypassing
 * `MemoryService`'s policy, importance clamp, content-safety and formation layers: a
 * fixture states the exact graph state a case starts from, including states no policy
 * would produce (importance above an agent's clamp, a `proposed` review state, a
 * pre-existing tombstone). Cases that must exercise those layers go through the agent and
 * its memory tools instead.
 */

export type BenchSeededNode = Readonly<{ref: string; entity: string; id: string}>;
export type BenchSeededRelation = Readonly<{
    ref: string | null;
    type: string;
    id: string;
    fromId: string;
    toId: string;
}>;
export type BenchSeededTombstone = Readonly<{ref: string; id: string}>;

export type BenchSeedResponse = Readonly<{
    graphId: string;
    nodes: readonly BenchSeededNode[];
    relations: readonly BenchSeededRelation[];
    tombstones: readonly BenchSeededTombstone[];
    recordedCheckpoint: string | null;
}>;

@Injectable()
export class BenchSeedService implements OnModuleInit {
    private graphs: MemoryGraphService | null = null;
    private readonly refsByGraph = new Map<
        string,
        Map<string, Readonly<{entity: string; id: string}>>
    >();

    constructor(private readonly moduleRef: ModuleRef) {}

    onModuleInit(): void {
        // `MemoryModule` exports MemoryGraphService but BenchModule declares no imports on
        // purpose: re-declaring memory providers here would create a second instance with
        // its own database handle and its own timers.
        this.graphs = this.moduleRef.get(MemoryGraphService, {strict: false});
    }

    async seed(request: BenchSeedRequest): Promise<BenchSeedResponse> {
        const graph = await this.requireGraphs().requireForTeam(request.principal.teamId);
        const {batch} = request;
        const nodes: BenchSeededNode[] = [];
        const relations: BenchSeededRelation[] = [];
        const tombstones: BenchSeededTombstone[] = [];
        const byRef = new Map(this.refsByGraph.get(graph.graphId));

        await graph.store.transaction(async (transaction) => {
            for (const node of batch.nodes) {
                if (byRef.has(node.ref)) {
                    throw new Error(`Seed node ref "${node.ref}" already exists in this graph.`);
                }
                const entity = requireEntity(graph.definitions, node.entity);
                const payload = parseEntityPayload(entity, node.principalUserId === undefined
                    ? node.data
                    : {...node.data, key: canonicalPersonKey(node.principalUserId)});
                const id = randomUUID();
                const props = {
                    ...toNodeProps(entity, payload),
                    ...systemProps(node.system),
                };
                const validFrom = node.system.validFrom ?? node.system.observedAt;
                const validTo = node.system.validTo ?? undefined;
                await transaction.nodes[entity.name].create(props, {
                    id,
                    validFrom,
                    ...(validTo === undefined || validTo === null ? {} : {validTo}),
                });
                byRef.set(node.ref, {entity: entity.name, id});
                nodes.push({ref: node.ref, entity: entity.name, id});
            }

            for (const relation of batch.relations) {
                const definition = requireRelation(graph.definitions, relation.type);
                const from = resolveEndpoint(relation.from, byRef);
                const to = resolveEndpoint(relation.to, byRef);
                assertRelationEndpoints(graph.definitions, definition, from, to);
                const data = parseRelationPayload(definition, relation.data ?? {});
                const edge = await transaction.edges[definition.name].create(
                    {id: from.id, kind: from.entity},
                    {id: to.id, kind: to.entity},
                    toRelationProps(definition, data),
                );
                relations.push({
                    ref: relation.ref ?? null,
                    type: definition.name,
                    id: edge.id,
                    fromId: from.id,
                    toId: to.id,
                });
            }

            for (const tombstone of batch.tombstones) {
                // The digest is stored verbatim. Production forget digests are HMAC'd with
                // the runtime encryption key, so a seeded tombstone fences exactly what the
                // fixture says and nothing else; a case that needs a production-equivalent
                // fence calls `memory_forget` instead of seeding one.
                const contentDigest = tombstone.contentDigest === undefined
                    ? undefined
                    : benchNormalizeDigest(tombstone.contentDigest);
                const slotDigest = tombstone.attributeSlotDigest === undefined
                    ? undefined
                    : benchNormalizeDigest(tombstone.attributeSlotDigest);
                const keyDigest = contentDigest ?? slotDigest;
                if (keyDigest === undefined) {
                    throw new Error('A seeded tombstone requires contentDigest or attributeSlotDigest.');
                }
                const value = MemoryTombstoneSchema.parse({
                    keyDigest,
                    entityKind: tombstone.entity,
                    // The node schema is strict and requires a content digest, so a
                    // slot-only fence reuses its slot digest in that field.
                    contentDigest: contentDigest ?? keyDigest,
                    ...(slotDigest === undefined ? {} : {slotDigest}),
                    createdAt: new Date().toISOString(),
                    reassertionPolicy: 'explicit_only',
                });
                // Same id formula as `memoryTombstoneId` in memory.service.ts, which is
                // module-private there; the store's uniqueness constraint is on keyDigest.
                const id = `memory_tombstone_${keyDigest.slice('sha256:'.length)}`;
                await transaction.nodes[MEMORY_TOMBSTONE_KIND].create(value, {id});
                tombstones.push({ref: tombstone.ref, id});
            }
        });
        this.refsByGraph.set(graph.graphId, byRef);

        const checkpoint = await graph.store.recordedNow();
        return {
            graphId: graph.graphId,
            nodes,
            relations,
            tombstones,
            recordedCheckpoint: checkpoint ?? null,
        };
    }

    private requireGraphs(): MemoryGraphService {
        if (this.graphs === null) throw new Error('Bench seeding is not initialized.');
        return this.graphs;
    }
}

function parseEntityPayload(
    entity: MemoryEntityDefinition,
    data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    return entity.payloadSchema.strict().parse(data);
}

function parseRelationPayload(
    relation: MemoryRelationDefinition,
    data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    return relation.payloadSchema.strict().parse(data);
}

function systemProps(system: BenchSeedSystemFields): Record<string, unknown> {
    const props: Record<string, unknown> = {
        [MEMORY_SOURCE_KIND_PROPERTY]: system.sourceKind,
        [MEMORY_TRUST_TIER_PROPERTY]: system.trustTier,
        [MEMORY_IMPORTANCE_PROPERTY]: system.importance,
        [MEMORY_OBSERVED_AT_PROPERTY]: system.observedAt,
        [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: system.contentUpdatedAt ?? system.observedAt,
    };
    if (system.confidence !== undefined) {
        props[MEMORY_CONFIDENCE_PROPERTY] = system.confidence;
    }
    if (system.volatility !== undefined) {
        props[MEMORY_VOLATILITY_PROPERTY] = system.volatility;
    }
    if (system.claimTitle !== undefined) {
        props[MEMORY_CLAIM_TITLE_PROPERTY] = system.claimTitle;
    }
    if (system.claimAttribute !== undefined) {
        props[MEMORY_CLAIM_ATTRIBUTE_PROPERTY] = system.claimAttribute;
    }
    if (system.lastAccessedAt !== undefined) {
        props[MEMORY_LAST_ACCESSED_AT_PROPERTY] = system.lastAccessedAt;
    }
    if (system.accessCount !== undefined) {
        props[MEMORY_ACCESS_COUNT_PROPERTY] = system.accessCount;
    }
    if (system.reviewState !== undefined) {
        props[MEMORY_REVIEW_STATE_PROPERTY] = system.reviewState;
    }
    if (system.explicitlyForgotten === true) {
        props[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY] = true;
    }
    if (system.invalidatedReason !== undefined) {
        props[MEMORY_INVALIDATED_REASON_PROPERTY] = system.invalidatedReason;
    }
    if (system.retractionReason !== undefined) {
        props[MEMORY_RETRACTION_REASON_PROPERTY] = system.retractionReason;
    }
    if (system.formationOperationId !== undefined) {
        props[MEMORY_FORMATION_OPERATION_ID_PROPERTY] = system.formationOperationId;
    }
    switch (system.lifecycleState) {
        case 'superseded':
            // A marker rather than a real predecessor id: the seed states the lifecycle
            // state, and current-knowledge reads only test the property for presence.
            props[MEMORY_SUPERSEDED_BY_PROPERTY] = 'bench-seeded-successor';
            break;
        case 'retracted':
            props[MEMORY_RETRACTED_PROPERTY] = true;
            props[MEMORY_RETRACTION_REASON_PROPERTY] = system.retractionReason
                ?? 'bench-seeded retraction';
            break;
        case 'contradicted':
            props[MEMORY_CONTRADICTED_PROPERTY] = true;
            break;
        case 'active':
            break;
    }
    return props;
}

function assertRelationEndpoints(
    definitions: MemoryGraphDefinitions,
    relation: MemoryRelationDefinition,
    from: Readonly<{entity: string; id: string}>,
    to: Readonly<{entity: string; id: string}>,
): void {
    requireEntity(definitions, from.entity);
    requireEntity(definitions, to.entity);
    if (relation.from.length > 0 && !relation.from.includes(from.entity)) {
        throw new Error(
            `Relation "${relation.name}" does not allow source entity "${from.entity}".`,
        );
    }
    if (relation.to.length > 0 && !relation.to.includes(to.entity)) {
        throw new Error(
            `Relation "${relation.name}" does not allow target entity "${to.entity}".`,
        );
    }
}

function requireEntity(
    definitions: MemoryGraphDefinitions,
    name: string,
): MemoryEntityDefinition {
    const entity = definitions.entities.get(name);
    if (entity === undefined) {
        throw new Error(`Unknown memory entity "${name}" for bench seeding.`);
    }
    return entity;
}

function requireRelation(
    definitions: MemoryGraphDefinitions,
    name: string,
): MemoryRelationDefinition {
    const relation = definitions.relations.get(name);
    if (relation === undefined) {
        throw new Error(`Unknown memory relation "${name}" for bench seeding.`);
    }
    return relation;
}

function resolveEndpoint(
    endpoint: BenchSeedEndpoint,
    byRef: ReadonlyMap<string, Readonly<{entity: string; id: string}>>,
): Readonly<{entity: string; id: string}> {
    if (typeof endpoint === 'string') return requireRef(endpoint, byRef);
    if ('ref' in endpoint) return requireRef(endpoint.ref, byRef);
    return {entity: endpoint.entity, id: endpoint.id};
}

function requireRef(
    ref: string,
    byRef: ReadonlyMap<string, Readonly<{entity: string; id: string}>>,
): Readonly<{entity: string; id: string}> {
    const resolved = byRef.get(ref);
    if (resolved === undefined) {
        throw new Error(`Seed relation references unknown node ref "${ref}".`);
    }
    return resolved;
}
