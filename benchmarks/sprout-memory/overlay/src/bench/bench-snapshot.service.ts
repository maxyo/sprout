import {Injectable, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {asRecordedInstant} from '@nicia-ai/typegraph';
import {MemoryGraphService} from '../features/memory/memory-graph.service';
import {MEMORY_TOMBSTONE_KIND} from '../features/memory/memory-tombstone';
import {entrySystem, toPayload} from '../features/memory/memory-node-mapping';
import {
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_FORMATION_OPERATION_ID_PROPERTY,
    MEMORY_INVALIDATED_REASON_PROPERTY,
} from '../features/memory/memory-graph-schema';
import type {MemoryStoreEdge, MemoryStoreNode} from '../features/memory/memory-store.types';
import type {BenchSnapshotRequest} from './bench-request-contracts';

/**
 * A deterministic dump of one team graph, the substrate for every memory-layer check.
 *
 * Ordering is part of the contract, not a nicety: the benchmark fingerprints a snapshot
 * and diffs two of them, so nodes come out ordered by (entity, id), relations by
 * (kind, fromId, toId, id) and tombstones by id.
 */

const BENCH_DIAGNOSTIC_SYSTEM_PROPERTIES: readonly (readonly [string, string])[] = [
    ['claimSlotDigest', MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
    ['invalidatedReason', MEMORY_INVALIDATED_REASON_PROPERTY],
    ['explicitlyForgotten', MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY],
    ['formationOperationId', MEMORY_FORMATION_OPERATION_ID_PROPERTY],
] as const;

const NODE_PAGE_LIMIT = 1_000;
const NODE_SCAN_PAGES = 100;

export type BenchSnapshotNode = Readonly<{
    entity: string;
    id: string;
    data: Record<string, unknown>;
    system: Record<string, unknown>;
    meta: Readonly<{
        version: number;
        createdAt: string;
        updatedAt: string;
        deletedAt?: string;
        validFrom?: string;
        validTo?: string;
    }>;
}>;

export type BenchSnapshotRelation = Readonly<{
    kind: string;
    id: string;
    fromEntity: string;
    fromId: string;
    toEntity: string;
    toId: string;
    props: Record<string, unknown>;
}>;

export type BenchSnapshotTombstone = Readonly<{
    id: string;
    entity: string;
    keyDigest: string;
    reason: string;
    createdAt: string;
}>;

export type BenchSnapshotResponse = Readonly<{
    graphId: string;
    capturedAt: string;
    recordedCheckpoint: string | null;
    nodes: readonly BenchSnapshotNode[];
    relations: readonly BenchSnapshotRelation[];
    tombstones: readonly BenchSnapshotTombstone[];
    counts: Readonly<{nodes: number; relations: number; tombstones: number}>;
    /**
     * Set when the snapshot came from a recorded-time view. That view exposes nodes only
     * — the store's recorded lens has no relation or tombstone read and no predicate
     * ordering — so relations and tombstones are empty and a recorded snapshot is never
     * diffed against a current one.
     */
    recordedAsOfLimited?: true;
}>;

@Injectable()
export class BenchSnapshotService implements OnModuleInit {
    private graphs: MemoryGraphService | null = null;

    constructor(private readonly moduleRef: ModuleRef) {}

    onModuleInit(): void {
        this.graphs = this.moduleRef.get(MemoryGraphService, {strict: false});
    }

    async snapshot(request: BenchSnapshotRequest): Promise<BenchSnapshotResponse> {
        if (this.graphs === null) throw new Error('Bench snapshots are not initialized.');
        const graph = await this.graphs.requireForTeam(request.principal.teamId);
        const entityNames = (request.entities ?? [...graph.definitions.entities.keys()])
            .filter((name) => graph.definitions.entities.has(name))
            .sort((left, right) => left.localeCompare(right));
        const capturedAt = new Date().toISOString();
        const checkpoint = await graph.store.recordedNow();

        if (request.recordedAsOf !== undefined) {
            const view = graph.store.asOfRecorded(asRecordedInstant(request.recordedAsOf));
            const nodes: BenchSnapshotNode[] = [];
            for (const name of entityNames) {
                const entity = graph.definitions.entities.get(name);
                if (entity === undefined) continue;
                const collection = view.nodes[name];
                if (collection === undefined) continue;
                let after: string | undefined;
                for (let page = 0; page < NODE_SCAN_PAGES; page += 1) {
                    const result = await collection.scan({
                        limit: NODE_PAGE_LIMIT,
                        ...(after === undefined ? {} : {after}),
                    });
                    for (const node of result.data) {
                        nodes.push(snapshotNode(name, node, toPayload(entity, node)));
                    }
                    if (!result.hasNextPage || result.nextCursor === undefined) break;
                    after = result.nextCursor;
                }
            }
            nodes.sort(compareNodes);
            return {
                graphId: graph.graphId,
                capturedAt,
                recordedCheckpoint: checkpoint ?? null,
                nodes,
                relations: [],
                tombstones: [],
                counts: {nodes: nodes.length, relations: 0, tombstones: 0},
                recordedAsOfLimited: true,
            };
        }

        const nodes: BenchSnapshotNode[] = [];
        const refs: {id: string; kind: string}[] = [];
        for (const name of entityNames) {
            const entity = graph.definitions.entities.get(name);
            if (entity === undefined) continue;
            const stored = await findAllNodes(graph.store.nodes[name], name);
            for (const node of stored) {
                nodes.push(snapshotNode(name, node, toPayload(entity, node)));
                refs.push({id: node.id, kind: name});
            }
        }
        nodes.sort(compareNodes);

        const relations: BenchSnapshotRelation[] = [];
        const seenEdges = new Set<string>();
        for (const relationName of [...graph.definitions.relations.keys()].sort()) {
            const collection = graph.store.edges[relationName];
            if (collection === undefined || refs.length === 0) continue;
            const perRef = await collection.bulkFindFrom(refs);
            for (const edges of perRef) {
                for (const edge of edges) {
                    if (seenEdges.has(edge.id)) continue;
                    seenEdges.add(edge.id);
                    relations.push(snapshotRelation(relationName, edge));
                }
            }
        }
        relations.sort(compareRelations);

        const tombstones: BenchSnapshotTombstone[] = [];
        const tombstoneCollection = graph.store.nodes[MEMORY_TOMBSTONE_KIND];
        if (tombstoneCollection !== undefined) {
            const stored = await findAllNodes(tombstoneCollection, MEMORY_TOMBSTONE_KIND);
            for (const node of stored) {
                tombstones.push({
                    id: node.id,
                    entity: asString(node.entityKind),
                    keyDigest: asString(node.keyDigest),
                    // The tombstone node carries no reason column; the seeded reason is
                    // fixture-side metadata, so the snapshot reports the policy instead.
                    reason: asString(node.reassertionPolicy),
                    createdAt: asString(node.createdAt),
                });
            }
        }
        tombstones.sort((left, right) => left.id.localeCompare(right.id));

        return {
            graphId: graph.graphId,
            capturedAt,
            recordedCheckpoint: checkpoint ?? null,
            nodes,
            relations,
            tombstones,
            counts: {
                nodes: nodes.length,
                relations: relations.length,
                tombstones: tombstones.length,
            },
        };
    }
}

/**
 * The snapshot is a whole-graph dump, so a single bounded `find` would silently truncate it
 * and every diff and digest built on it would compare partial graphs. Paging is bounded too,
 * but a hit bound throws instead of returning a partial snapshot.
 */
async function findAllNodes(
    collection: {find(options?: {limit?: number; offset?: number}): Promise<readonly MemoryStoreNode[]>} | undefined,
    label: string,
): Promise<readonly MemoryStoreNode[]> {
    if (collection === undefined) return [];
    const nodes: MemoryStoreNode[] = [];
    for (let page = 0; page < NODE_SCAN_PAGES; page += 1) {
        const stored = await collection.find({limit: NODE_PAGE_LIMIT, offset: page * NODE_PAGE_LIMIT});
        nodes.push(...stored);
        if (stored.length < NODE_PAGE_LIMIT) return nodes;
    }
    throw new Error(
        `Bench snapshot for ${label} exceeded ${String(NODE_SCAN_PAGES * NODE_PAGE_LIMIT)} nodes.`,
    );
}

function snapshotNode(
    entity: string,
    node: MemoryStoreNode,
    data: Record<string, unknown>,
): BenchSnapshotNode {
    const system: Record<string, unknown> = {...entrySystem(node)};
    for (const [name, property] of BENCH_DIAGNOSTIC_SYSTEM_PROPERTIES) {
        if (!Object.prototype.hasOwnProperty.call(node, property)) continue;
        const value = node[property];
        if (value === undefined || value === null) continue;
        system[name] = value;
    }
    return {
        entity,
        id: node.id,
        data,
        system,
        meta: {
            version: node.meta.version,
            createdAt: node.meta.createdAt,
            updatedAt: node.meta.updatedAt,
            ...(node.meta.deletedAt === undefined ? {} : {deletedAt: node.meta.deletedAt}),
            ...(node.meta.validFrom === undefined ? {} : {validFrom: node.meta.validFrom}),
            ...(node.meta.validTo === undefined ? {} : {validTo: node.meta.validTo}),
        },
    };
}

function snapshotRelation(kind: string, edge: MemoryStoreEdge): BenchSnapshotRelation {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(edge)) {
        if (['id', 'kind', 'fromKind', 'fromId', 'toKind', 'toId', 'meta'].includes(key)) continue;
        props[key] = value;
    }
    return {
        kind,
        id: edge.id,
        fromEntity: edge.fromKind,
        fromId: edge.fromId,
        toEntity: edge.toKind,
        toId: edge.toId,
        props,
    };
}

function compareNodes(left: BenchSnapshotNode, right: BenchSnapshotNode): number {
    return left.entity === right.entity
        ? left.id.localeCompare(right.id)
        : left.entity.localeCompare(right.entity);
}

function compareRelations(left: BenchSnapshotRelation, right: BenchSnapshotRelation): number {
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    if (left.fromId !== right.fromId) return left.fromId.localeCompare(right.fromId);
    if (left.toId !== right.toId) return left.toId.localeCompare(right.toId);
    return left.id.localeCompare(right.id);
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}
