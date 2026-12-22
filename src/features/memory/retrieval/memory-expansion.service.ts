import {Injectable, Logger} from '@nestjs/common';
import {
    AppConfig,
    DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS,
} from '../../../platform/config/app.config';
import type {MemoryNode, MemoryNodeRef} from '../memory.contracts';
import {isCurrentReadableKnowledge} from '../memory-dimensions';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from '../memory-graph-schema';
import {toMemoryNode} from '../memory-node-mapping';
import {isLiveMemoryRelationAssertion} from '../memory-relation-validity';
import type {MemoryStore, MemoryStoreEdge} from '../memory-store.types';

export type MemoryExpandedRelation = Readonly<{
    source: MemoryNodeRef;
    relation: string;
    direction: 'out' | 'in';
    node: MemoryNode;
}>;

export type MemoryExpansionRequest = Readonly<{
    store: MemoryStore;
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
    seeds: readonly MemoryNodeRef[];
    /** Applied before a neighbour consumes relation budget or becomes a traversal seed. */
    accept?: (node: MemoryNode) => boolean;
    /** Overrides `memory.retrieval.relationLimit` for one call. */
    limit?: number;
    /** Overrides `memory.retrieval.expansionDepth`. Clamped to 1..2. */
    depth?: number;
    /** Explicit narrowing over relations whose descriptors allow expansion. */
    relationNames?: readonly string[];
}>;

type StoreRef = Readonly<{id: string; kind: string}>;

/**
 * Neighbourhood expansion around recalled entries.
 *
 * Two properties are load-bearing. First, the store is addressed per relation
 * kind rather than per hit: `bulkFindFrom` / `bulkFindTo` take refs of mixed
 * kinds in one array, so a recall over twenty hits and three relations costs
 * six reads, not sixty. Second, `store.subgraph` is deliberately unused — it
 * takes no `where`, so a traversal would walk through retired or retracted
 * nodes and could surface their neighbours. Every hop here checks current
 * knowledge before it becomes a seed for the next.
 */
@Injectable()
export class MemoryExpansionService {
    private readonly logger = new Logger(MemoryExpansionService.name);

    constructor(private readonly config: AppConfig) {}

    async expand(request: MemoryExpansionRequest): Promise<readonly MemoryExpandedRelation[]> {
        const budget = request.limit ?? this.config.memoryRetrievalRelationLimit;
        const relations = expansionRelations(request);
        if (budget <= 0 || request.seeds.length === 0 || relations.length === 0) {
            return Object.freeze([]);
        }
        const depth = Math.min(2, Math.max(1, request.depth ?? this.config.memoryRetrievalExpansionDepth));
        const now = Date.now();

        const collected: MemoryExpandedRelation[] = [];
        const visited = new Set<string>(request.seeds.map((seed) => refKey(seed.entity, seed.id)));
        let frontier: readonly MemoryNodeRef[] = request.seeds
            .filter((seed) => request.entities.has(seed.entity));

        for (let hop = 0; hop < depth && frontier.length > 0 && collected.length < budget; hop += 1) {
            const next: MemoryNodeRef[] = [];
            const edges = await this.readEdges(request, relations, frontier, now);
            const nodes = await this.hydrate(request, edges, now);

            for (const found of edges) {
                if (collected.length >= budget) break;
                const node = nodes.get(refKey(found.neighborKind, found.neighborId));
                if (node === undefined) continue;
                collected.push({
                    source: found.source,
                    relation: found.relation,
                    direction: found.direction,
                    node,
                });
                // Only current knowledge seeds the next hop, so a second-hop
                // neighbour cannot be reached through a retired entry.
                const key = refKey(node.entity, node.id);
                if (visited.has(key) || !found.transit || isExpansionHub(node.entity)) continue;
                visited.add(key);
                next.push({entity: node.entity, id: node.id});
            }
            frontier = next;
        }

        return Object.freeze(collected.slice(0, budget));
    }

    private async readEdges(
        request: MemoryExpansionRequest,
        relations: readonly ExpansionRelation[],
        frontier: readonly MemoryNodeRef[],
        now: number,
    ): Promise<readonly FoundEdge[]> {
        const refs: readonly StoreRef[] = frontier.map((ref) => ({id: ref.id, kind: ref.entity}));
        const perInput = Math.max(1, Math.ceil(
            (request.limit ?? this.config.memoryRetrievalRelationLimit) / refs.length,
        ) * 2);
        const found: FoundEdge[] = [];

        for (const selected of relations) {
            for (const direction of selected.directions) {
                try {
                    const collection = request.store.edges[selected.definition.name];
                    const batches = direction === 'out'
                        ? await collection.bulkFindFrom(refs, {limitPerInput: perInput})
                        : await collection.bulkFindTo(refs, {limitPerInput: perInput});
                    for (const [index, edges] of batches.entries()) {
                        const source = frontier[index];
                        for (const edge of edges) {
                            if (!isLiveMemoryRelationAssertion(edge, now)) continue;
                            found.push({
                                source,
                                relation: selected.definition.name,
                                direction,
                                transit: selected.transit,
                                priority: selected.priority,
                                ...neighborOf(edge, direction),
                            });
                        }
                    }
                } catch (error) {
                    this.logger.warn(
                        `Memory relation expansion over "${selected.definition.name}" `
                        + `(${direction}) failed `
                        + `and was skipped: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            }
        }
        return found.sort(compareFoundEdges);
    }

    /** One `getByIds` per neighbour kind, not one `getById` per edge. */
    private async hydrate(
        request: MemoryExpansionRequest,
        edges: readonly FoundEdge[],
        now: number,
    ): Promise<ReadonlyMap<string, MemoryNode>> {
        const byKind = new Map<string, Set<string>>();
        for (const edge of edges) {
            if (!request.entities.has(edge.neighborKind)) continue;
            const ids = byKind.get(edge.neighborKind) ?? new Set<string>();
            ids.add(edge.neighborId);
            byKind.set(edge.neighborKind, ids);
        }

        const hydrated = new Map<string, MemoryNode>();
        for (const [kind, ids] of byKind) {
            const entity = request.entities.get(kind);
            if (entity === undefined) continue;
            const loaded = await request.store.nodes[kind].getByIds([...ids]);
            for (const node of loaded) {
                if (node === null || node === undefined) continue;
                if (!isCurrentReadableKnowledge(
                    node,
                    now,
                    this.liveObservationTtlMs(),
                )) continue;
                const mapped = toMemoryNode(entity, node);
                if (request.accept?.(mapped) === false) continue;
                hydrated.set(refKey(kind, node.id), mapped);
            }
        }
        return hydrated;
    }

    private liveObservationTtlMs(): number {
        const configured = this.config.memoryRetentionLiveObservationTtlMs;
        return Number.isFinite(configured) && configured > 0
            ? configured
            : DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS;
    }
}

type FoundEdge = Readonly<{
    source: MemoryNodeRef;
    relation: string;
    direction: 'out' | 'in';
    transit: boolean;
    priority: number;
    neighborKind: string;
    neighborId: string;
}>;

type ExpansionRelation = Readonly<{
    definition: MemoryRelationDefinition;
    directions: readonly ('out' | 'in')[];
    transit: boolean;
    priority: number;
}>;

const EXPANSION_ENGINE_RELATIONS = new Set([
    'authoredBy',
    'belongsToTeam',
    'evidencedBy',
    'messageInConversation',
]);

const EXPANSION_HUB_ENTITIES = new Set([
    'AgentRunSource',
    'ConversationSource',
    'ExternalSource',
    'MessageSource',
    'Person',
    'PrincipalIdentity',
    'Team',
]);

function expansionRelations(request: MemoryExpansionRequest): readonly ExpansionRelation[] {
    const requested = request.relationNames === undefined
        ? null
        : new Set(request.relationNames);
    return [...request.relations.values()]
        .flatMap((definition): readonly ExpansionRelation[] => {
            if (
                definition.expansion === null
                || definition.model.visibility !== 'visible'
                || EXPANSION_ENGINE_RELATIONS.has(definition.name)
                || (requested !== null && !requested.has(definition.name))
            ) return [];
            const directions = definition.expansion.direction === 'both'
                ? ['out', 'in'] as const
                : [definition.expansion.direction] as const;
            return [{
                definition,
                directions,
                transit: definition.expansion.transit,
                priority: definition.expansion.priority,
            }];
        })
        .sort((left, right) => right.priority - left.priority
            || left.definition.name.localeCompare(right.definition.name));
}

function compareFoundEdges(left: FoundEdge, right: FoundEdge): number {
    return right.priority - left.priority
        || left.relation.localeCompare(right.relation)
        || left.direction.localeCompare(right.direction)
        || left.source.entity.localeCompare(right.source.entity)
        || left.source.id.localeCompare(right.source.id)
        || left.neighborKind.localeCompare(right.neighborKind)
        || left.neighborId.localeCompare(right.neighborId);
}

function isExpansionHub(entity: string): boolean {
    return EXPANSION_HUB_ENTITIES.has(entity);
}

function neighborOf(
    edge: MemoryStoreEdge,
    direction: 'out' | 'in',
): Readonly<{neighborKind: string; neighborId: string}> {
    return direction === 'out'
        ? {neighborKind: edge.toKind, neighborId: edge.toId}
        : {neighborKind: edge.fromKind, neighborId: edge.fromId};
}

function refKey(entity: string, id: string): string {
    return `${entity} ${id}`;
}
