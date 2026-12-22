import {Injectable} from '@nestjs/common';
import type {MemoryNodeRef, MemorySearchHit} from '../memory.contracts';
import {currentKnowledgePredicate} from '../memory-dimensions';
import {
    MEMORY_SOURCE_KIND_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../memory-graph-schema';
import {canonicalPersonKey} from '../memory-canonical-keys';
import {toMemoryNode} from '../memory-node-mapping';
import {isMemoryModelVisibleEntrySafe} from '../memory-privacy';
import {isLiveMemoryRelationAssertion} from '../memory-relation-validity';
import type {MemoryStore, MemoryStoreEdge, MemoryStoreNode} from '../memory-store.types';
import {resolveSearchEntities} from './memory-read-policy';
import {memoryImportanceSignal} from './memory-ranking';
import {
    isActiveForModelFacingMemory,
    modelFacingMemoryReviewPredicate,
} from './memory-preparation-lanes';

const USER_CONTEXT_EDGE_PAGE_SIZE = 64;
const TRUSTED_PERSON_ALIAS_REASONS = new Set([
    'trusted_account_linkage',
    'exact_identifier',
    'explicit_confirmation',
]);

export type MemoryUserContextRequest = Readonly<{
    store: MemoryStore;
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
    requestedEntities?: readonly string[];
    userId: string;
    limit: number;
    signal?: AbortSignal;
    isReadable: (node: MemoryStoreNode) => boolean;
}>;

@Injectable()
export class MemoryUserContextService {
    async find(request: MemoryUserContextRequest): Promise<readonly MemorySearchHit[]> {
        request.signal?.throwIfAborted();
        const person = request.entities.get('Person');
        const about = request.relations.get('about');
        if (person === undefined || about === undefined) return Object.freeze([]);

        const people = await request.store.nodes[person.name].find({
            where: (node) => node.key.eq(canonicalPersonKey(request.userId))
                .and(node[MEMORY_SOURCE_KIND_PROPERTY].eq('system'))
                .and(currentKnowledgePredicate(node))
                .and(modelFacingMemoryReviewPredicate(person, node)),
            limit: 1,
        });
        request.signal?.throwIfAborted();
        const canonical = people.at(0);
        if (
            canonical === undefined
            || !request.isReadable(canonical)
            || !isModelVisible(person, canonical)
        ) return Object.freeze([]);

        const subjects = await this.personalSubjects(request, person, canonical);

        const selected = new Map(
            resolveSearchEntities(request.entities, request.requestedEntities)
                .map((entity) => [entity.name, entity] as const),
        );
        const candidateTarget = Math.max(request.limit, 1) * 4;
        const candidates = new Map<string, Readonly<{
            entity: MemoryEntityDefinition;
            node: MemoryStoreNode;
        }>>();
        for (const subject of subjects) {
            let edgeOffset = 0;
            const subjectCandidates = new Set<string>();
            while (subjectCandidates.size < candidateTarget) {
                request.signal?.throwIfAborted();
                const edges = await request.store.edges[about.name].find({
                    to: {kind: subject.entity, id: subject.id},
                    limit: USER_CONTEXT_EDGE_PAGE_SIZE,
                    offset: edgeOffset,
                });
                if (edges.length === 0) break;
                edgeOffset += edges.length;
                const idsByEntity = new Map<string, Set<string>>();
                for (const edge of edges) {
                    if (!isLiveMemoryRelationAssertion(edge) || !selected.has(edge.fromKind)) {
                        continue;
                    }
                    const ids = idsByEntity.get(edge.fromKind) ?? new Set<string>();
                    ids.add(edge.fromId);
                    idsByEntity.set(edge.fromKind, ids);
                }
                for (const [entityName, ids] of idsByEntity) {
                    request.signal?.throwIfAborted();
                    const entity = selected.get(entityName);
                    if (entity === undefined) continue;
                    const nodes = await request.store.nodes[entity.name].find({
                        where: (node) => node.id.in([...ids])
                            .and(currentKnowledgePredicate(node))
                            .and(modelFacingMemoryReviewPredicate(entity, node)),
                        limit: ids.size,
                    });
                    for (const node of nodes) {
                        if (
                            !request.isReadable(node)
                            || !isActiveForModelFacingMemory(entity, node)
                            || !isModelVisible(entity, node)
                        ) continue;
                        const key = `${entity.name}\u0000${node.id}`;
                        subjectCandidates.add(key);
                        if (!candidates.has(key)) candidates.set(key, {entity, node});
                        if (subjectCandidates.size >= candidateTarget) break;
                    }
                    if (subjectCandidates.size >= candidateTarget) break;
                }
                if (edges.length < USER_CONTEXT_EDGE_PAGE_SIZE) break;
            }
        }
        request.signal?.throwIfAborted();
        return Object.freeze(
            [...candidates.values()]
                .sort((left, right) => importance(right.node) - importance(left.node)
                    || left.entity.name.localeCompare(right.entity.name)
                    || left.node.id.localeCompare(right.node.id))
                .slice(0, request.limit)
                .map((candidate, index) => Object.freeze({
                    ...toMemoryNode(candidate.entity, candidate.node),
                    score: 1 / (index + 2),
                })),
        );
    }

    private async personalSubjects(
        request: MemoryUserContextRequest,
        person: MemoryEntityDefinition,
        canonical: MemoryStoreNode,
    ): Promise<readonly MemoryNodeRef[]> {
        const subjects = new Map<string, MemoryNodeRef>([[
            `${person.name}\u0000${canonical.id}`,
            {entity: person.name, id: canonical.id},
        ]]);
        const identity = request.entities.get('PrincipalIdentity');
        const aliasOf = request.relations.get('aliasOf');
        if (identity === undefined || aliasOf === undefined) return [...subjects.values()];

        let edgeOffset = 0;
        for (;;) {
            request.signal?.throwIfAborted();
            const edges = await request.store.edges[aliasOf.name].find({
                to: {kind: person.name, id: canonical.id},
                limit: USER_CONTEXT_EDGE_PAGE_SIZE,
                offset: edgeOffset,
            });
            if (edges.length === 0) break;
            edgeOffset += edges.length;
            const identityIds = [...new Set(edges.flatMap((edge) => (
                edge.fromKind === identity.name && isTrustedPersonAlias(edge)
                    ? [edge.fromId]
                    : []
            )))];
            if (identityIds.length > 0) {
                const identities = await request.store.nodes[identity.name].find({
                    where: (node) => node.id.in(identityIds)
                        .and(node[MEMORY_SOURCE_KIND_PROPERTY].eq('system'))
                        .and(currentKnowledgePredicate(node))
                        .and(modelFacingMemoryReviewPredicate(identity, node)),
                    limit: identityIds.length,
                });
                for (const node of identities) {
                    if (
                        !request.isReadable(node)
                        || !isActiveForModelFacingMemory(identity, node)
                        || !isModelVisible(identity, node)
                    ) continue;
                    subjects.set(
                        `${identity.name}\u0000${node.id}`,
                        {entity: identity.name, id: node.id},
                    );
                }
            }
            if (edges.length < USER_CONTEXT_EDGE_PAGE_SIZE) break;
        }
        return [...subjects.values()];
    }
}

function isModelVisible(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): boolean {
    const memory = toMemoryNode(entity, node);
    return isMemoryModelVisibleEntrySafe({
        entity: memory.entity,
        id: memory.id,
        updatedAt: memory.updatedAt,
        observedAt: memory.system.observedAt,
        data: memory.data,
    });
}

function importance(node: MemoryStoreNode): number {
    return memoryImportanceSignal(node) ?? 0.5;
}

function isTrustedPersonAlias(edge: MemoryStoreEdge): boolean {
    return isLiveMemoryRelationAssertion(edge)
        && typeof edge.reason === 'string'
        && TRUSTED_PERSON_ALIAS_REASONS.has(edge.reason);
}
