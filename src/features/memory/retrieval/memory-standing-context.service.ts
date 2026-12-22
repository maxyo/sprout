import {Injectable} from '@nestjs/common';
import type {MemoryNode, MemoryNodeRef} from '../memory.contracts';
import {currentKnowledgePredicate} from '../memory-dimensions';
import {
    MEMORY_SOURCE_KIND_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../memory-graph-schema';
import {toMemoryNode} from '../memory-node-mapping';
import {isMemoryModelVisibleEntrySafe} from '../memory-privacy';
import {isLiveMemoryRelationAssertion} from '../memory-relation-validity';
import type {MemoryStore, MemoryStoreEdge, MemoryStoreNode} from '../memory-store.types';
import {canonicalPersonKey, canonicalTeamKey} from '../memory-canonical-keys';
import {
    isActiveForModelFacingMemory,
    modelFacingMemoryReviewPredicate,
} from './memory-preparation-lanes';
import {projectMemoryPreviewNodes, type MemoryPreviewDetail} from './memory-preview';
import {memoryImportanceSignal} from './memory-ranking';

export type MemoryStandingContextRequest = Readonly<{
    store: MemoryStore;
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
    requestedEntities?: readonly string[];
    teamId: string;
    userId?: string;
    activeSubjects?: readonly MemoryNodeRef[];
    activeProjects?: readonly MemoryNodeRef[];
    limit: number;
    detail: MemoryPreviewDetail;
    signal?: AbortSignal;
    isReadable: (node: MemoryStoreNode) => boolean;
}>;

const STANDING_ENTITIES = new Set(['GlossaryTerm', 'OperatingRule', 'Preference']);
const SUBJECT_SCOPED_STANDING_ENTITIES = new Set(['OperatingRule', 'Preference']);
const STANDING_SCAN_CAP = 500;
const STANDING_RELATION_SCAN_CAP = 32;

/** Resolves the standing lane against the current participant and active topical subjects. */
@Injectable()
export class MemoryStandingContextService {
    async find(request: MemoryStandingContextRequest): Promise<readonly MemoryNode[]> {
        request.signal?.throwIfAborted();
        const selectedNames = request.requestedEntities === undefined
            ? STANDING_ENTITIES
            : new Set(request.requestedEntities);
        const selected = [...selectedNames]
            .map((name) => request.entities.get(name))
            .filter((entity): entity is MemoryEntityDefinition => entity !== undefined)
            .filter((entity) => entity.preview !== null && entity.model.visibility === 'visible');
        if (selected.length === 0 || request.limit <= 0) return Object.freeze([]);

        const candidates: Candidate[] = [];
        for (const entity of selected) {
            const nodes = await request.store.nodes[entity.name].find({
                where: (node) => currentKnowledgePredicate(node).and(
                    modelFacingMemoryReviewPredicate(entity, node),
                ),
                limit: STANDING_SCAN_CAP + 1,
            });
            if (nodes.length > STANDING_SCAN_CAP) {
                throw new Error(
                    `Standing memory scan exceeded ${STANDING_SCAN_CAP} ${entity.name} entries.`,
                );
            }
            for (const node of nodes) {
                if (
                    !request.isReadable(node)
                    || !isActiveForModelFacingMemory(entity, node)
                    || !isModelSafe(entity, node)
                ) continue;
                candidates.push({entity, node});
            }
        }
        request.signal?.throwIfAborted();

        const subjectScoped = candidates.filter((candidate) =>
            SUBJECT_SCOPED_STANDING_ENTITIES.has(candidate.entity.name));
        const activeTargets = subjectScoped.length === 0
            ? new Set<string>()
            : await this.activeTargets(request);
        const about = await this.relationEdges(request, subjectScoped, 'about');
        const appliesTo = await this.relationEdges(request, subjectScoped, 'appliesTo');
        const applicable = candidates.filter((candidate) => {
            if (!SUBJECT_SCOPED_STANDING_ENTITIES.has(candidate.entity.name)) return true;
            const key = refKey(candidate.entity.name, candidate.node.id);
            const subjects = about.get(key) ?? [];
            const scopes = appliesTo.get(key) ?? [];
            const subjectApplies = subjects.length > 0 && subjects.some((edge) => activeTargets.has(
                refKey(edge.toKind, edge.toId),
            ));
            const scopeApplies = scopes.length === 0 || scopes.some((edge) => activeTargets.has(
                refKey(edge.toKind, edge.toId),
            ));
            return subjectApplies && scopeApplies;
        });
        const ordered = applicable
            .sort((left, right) => (memoryImportanceSignal(right.node) ?? 0.5)
                - (memoryImportanceSignal(left.node) ?? 0.5)
                || left.entity.name.localeCompare(right.entity.name)
                || left.node.id.localeCompare(right.node.id))
            .map(({entity, node}) => toMemoryNode(entity, node));
        return projectMemoryPreviewNodes(ordered, request.entities, request.detail)
            .slice(0, request.limit);
    }

    private async activeTargets(
        request: MemoryStandingContextRequest,
    ): Promise<ReadonlySet<string>> {
        const targets = new Set((request.activeSubjects ?? request.activeProjects ?? [])
            .filter((ref) => request.entities.get(ref.entity)?.descriptor.contextSubject !== undefined)
            .map((ref) => refKey(ref.entity, ref.id)));
        const userId = request.userId?.trim();
        const person = request.entities.get('Person');
        if (userId !== undefined && userId.length > 0 && person !== undefined) {
            const found = await request.store.nodes[person.name].find({
                where: (node) => node.key.eq(canonicalPersonKey(userId))
                    .and(node[MEMORY_SOURCE_KIND_PROPERTY].eq('system'))
                    .and(currentKnowledgePredicate(node))
                    .and(modelFacingMemoryReviewPredicate(person, node)),
                limit: 1,
            });
            const node = found.at(0);
            if (node !== undefined && request.isReadable(node)) {
                targets.add(refKey(person.name, node.id));
            }
        }
        const team = request.entities.get('Team');
        const teamId = request.teamId.trim();
        if (team !== undefined && teamId.length > 0) {
            const found = await request.store.nodes[team.name].find({
                where: (node) => node.key.eq(canonicalTeamKey(teamId))
                    .and(node[MEMORY_SOURCE_KIND_PROPERTY].eq('system'))
                    .and(currentKnowledgePredicate(node))
                    .and(modelFacingMemoryReviewPredicate(team, node)),
                limit: 1,
            });
            const node = found.at(0);
            if (node !== undefined && request.isReadable(node)) {
                targets.add(refKey(team.name, node.id));
            }
        }
        return targets;
    }

    private async relationEdges(
        request: MemoryStandingContextRequest,
        candidates: readonly Candidate[],
        relationName: 'about' | 'appliesTo',
    ): Promise<ReadonlyMap<string, readonly MemoryStoreEdge[]>> {
        const refs = candidates.map(({entity, node}) => ({kind: entity.name, id: node.id}));
        const bySource = new Map<string, MemoryStoreEdge[]>();
        if (refs.length === 0) return bySource;
        const relation = request.relations.get(relationName);
        if (relation === undefined) return bySource;
        const now = Date.now();
        const batches = await request.store.edges[relation.name].bulkFindFrom(refs, {
            limitPerInput: STANDING_RELATION_SCAN_CAP + 1,
        });
        for (const [index, edges] of batches.entries()) {
            const source = refs[index];
            if (edges.length > STANDING_RELATION_SCAN_CAP) {
                throw new Error(
                    `Standing memory ${relationName} scan exceeded `
                    + `${STANDING_RELATION_SCAN_CAP} edges for ${source.kind}/${source.id}.`,
                );
            }
            const key = refKey(source.kind, source.id);
            const live = edges.filter((edge) => isLiveMemoryRelationAssertion(edge, now));
            if (live.length > 0) bySource.set(key, live);
        }
        return bySource;
    }
}

type Candidate = Readonly<{entity: MemoryEntityDefinition; node: MemoryStoreNode}>;

function isModelSafe(entity: MemoryEntityDefinition, node: MemoryStoreNode): boolean {
    const mapped = toMemoryNode(entity, node);
    return isMemoryModelVisibleEntrySafe({
        entity: mapped.entity,
        id: mapped.id,
        updatedAt: mapped.updatedAt,
        observedAt: mapped.system.observedAt,
        data: mapped.data,
    });
}

function refKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}
