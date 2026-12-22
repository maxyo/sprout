import {Injectable, Logger} from '@nestjs/common';
import {ConfigurationError} from '@nicia-ai/typegraph';
import {AppConfig} from '../../../platform/config/app.config';
import {MemoryUnavailableError, type MemorySearchHit} from '../memory.contracts';
import type {MemoryEntityDefinition} from '../memory-graph-schema';
import {toMemoryNode} from '../memory-node-mapping';
import type {
    MemoryNodeAccessor,
    MemoryPredicate,
    MemoryStore,
    MemoryStoreNode,
} from '../memory-store.types';
import {
    fuseMemoryCandidates,
    memoryFusionKey,
    type MemoryFusionCandidate,
    type MemoryFusionSource,
} from './memory-fusion';
import {expandMemoryQuery} from './memory-query-expansion';
import {
    compareMemoryRankingOrder,
    memoryImportanceSignal,
    memoryRankingOrderForStoreNode,
    scoreMemoryCandidate,
    type MemoryRankingSignals,
} from './memory-ranking';

export type MemoryRetrievalRequest = Readonly<{
    store: MemoryStore;
    entities: readonly MemoryEntityDefinition[];
    query: string;
    limit: number;
    where: (accessor: MemoryNodeAccessor) => MemoryPredicate;
    /** Entity-aware predicate applied by the backend before each retrieval leg's limit. */
    preLimitWhere?: (
        entity: MemoryEntityDefinition,
        accessor: MemoryNodeAccessor,
    ) => MemoryPredicate;
    /** Applied before fusion and the final limit on model-facing reads. */
    accept?: (entity: MemoryEntityDefinition, node: MemoryStoreNode) => boolean;
    /**
     * The embedded query. Absent when embedding is off, unavailable, or failed:
     * recall then runs its lexical legs only, which is the designed degradation
     * rather than an error path.
     */
    queryVector?: readonly number[];
}>;

type Retrieved = Readonly<{
    entity: MemoryEntityDefinition;
    node: MemoryStoreNode;
    snippet?: string;
    /** Cosine similarity from the vector leg, when that leg ranked this node. */
    similarity?: number;
}>;

/**
 * Retrieval: expand the query, run the available legs per entity kind, fuse the
 * rankings and score the survivors.
 *
 * The lexical passes are separate store calls on purpose. A strict conjunction
 * is precise but brittle — one inflected word nobody indexed and it returns
 * nothing — while the loose disjunction always returns something and is mostly
 * noise. Running both and fusing them lets the precise pass decide the head of
 * the list while the loose one supplies a tail, which is exactly what a single
 * blended expression cannot do. When a vector is available, strict lexical
 * retrieval also remains an independent fusion source instead of being hidden
 * inside the hybrid source. That extra vote keeps an exact named match ahead of
 * a merely similar vector neighbour even when the backend's internal hybrid
 * limit or fusion ranking would otherwise omit the exact row.
 *
 * The vector leg is what the lexical legs structurally cannot be. FTS5 is
 * created with `porter unicode61`, which stems Latin only, and its tokenizer is
 * fixed at table creation, so `ё` never folds to `е`. Query expansion covers
 * Russian morphology by prefix-trimming, which is a guess; a vector does not
 * have to guess. It is fused rather than substituted because a prefix match on
 * an exact term still beats an approximate neighbour.
 */
@Injectable()
export class MemoryRetrievalService {
    private readonly logger = new Logger(MemoryRetrievalService.name);

    constructor(private readonly config: AppConfig) {}

    async search(request: MemoryRetrievalRequest): Promise<readonly MemorySearchHit[]> {
        const expansion = expandMemoryQuery(request.query);
        // A query of nothing but punctuation tokenizes to nothing. There is no
        // safe expression for it, and `raw` would raise a bare SqliteError, so
        // the honest answer is no hits and no store call.
        if (expansion.strict === null) return Object.freeze([]);

        const fetchLimit = Math.max(
            request.limit,
            request.limit * this.config.memoryRetrievalOverFetch,
        );
        const retrieved = new Map<string, Retrieved>();
        const sources: MemoryFusionSource[] = [];
        let attemptedPasses = 0;

        for (const entity of request.entities) {
            if (entity.searchable.length === 0) continue;
            const hybridSlot = this.hybridSlot(entity, request.queryVector);
            if (hybridSlot !== null) {
                attemptedPasses += 1;
                await this.runHybridPass({
                    request,
                    entity,
                    fieldPath: hybridSlot.field,
                    queryVector: hybridSlot.queryVector,
                    expression: expansion.strict,
                    fetchLimit,
                    retrieved,
                    sources,
                });
            }
            const passes: readonly (readonly [string, string, number])[] = [
                [`${entity.name}:strict`, expansion.strict, 1] as const,
                ...(expansion.loose === null
                    ? []
                    : [[
                        `${entity.name}:loose`,
                        expansion.loose,
                        this.config.memoryRetrievalLooseWeight,
                    ] as const]),
            ];
            for (const [name, expression, weight] of passes) {
                if (weight <= 0) continue;
                attemptedPasses += 1;
                await this.runFulltextPass({
                    request,
                    entity,
                    name,
                    expression,
                    weight,
                    fetchLimit,
                    retrieved,
                    sources,
                });
            }
        }

        if (attemptedPasses > 0 && sources.length === 0) {
            throw new MemoryUnavailableError('all retrieval passes failed');
        }

        const fused = fuseMemoryCandidates(sources, {
            k: this.config.memoryRetrievalRrfK,
            poolMax: this.config.memoryRetrievalCandidatePoolMax,
        });
        if (fused.length === 0) return Object.freeze([]);

        const topFusionScore = fused[0].score;
        const weights = this.config.memoryRetrievalWeights;

        const scored = fused.flatMap((candidate) => {
            const hit = retrieved.get(memoryFusionKey(candidate));
            if (hit === undefined) return [];
            const importance = memoryImportanceSignal(
                hit.node,
                this.config.memoryProjectionMaxImportance,
            );
            const signals: MemoryRankingSignals = {
                relevance: topFusionScore === 0 ? 0 : candidate.score / topFusionScore,
                // Left undefined rather than zeroed: the scorer divides by the
                // present weight, so a lexical-only hit must not be pushed below
                // a worse hit that happens to carry a vector.
                ...(hit.similarity === undefined ? {} : {similarity: hit.similarity}),
                // Same rule for importance: an entry whose writer made no claim
                // about it must not be read as an entry claimed to be worthless.
                ...(importance === undefined ? {} : {importance}),
            };
            const mapped = {
                ...toMemoryNode(hit.entity, hit.node),
                score: scoreMemoryCandidate(signals, weights),
                ...(hit.snippet === undefined ? {} : {snippet: hit.snippet}),
            } satisfies MemorySearchHit;
            return [{
                hit: mapped,
                order: memoryRankingOrderForStoreNode(hit.entity, hit.node, mapped.score),
            }];
        });

        return Object.freeze(
            scored
                .sort((left, right) => compareMemoryRankingOrder(left.order, right.order))
                .slice(0, request.limit)
                .map(({hit}) => hit),
        );
    }

    /**
     * The vector leg applies to a kind only when it declares an embedding slot
     * and the caller managed to embed the query. `search.hybrid` on a kind with
     * no slot throws `ConfigurationError`, so the branch is mandatory rather
     * than an optimization; the dimension check catches the other half of the
     * same problem, a slot declared at a width the configured model no longer
     * produces.
     */
    private hybridSlot(
        entity: MemoryEntityDefinition,
        queryVector: readonly number[] | undefined,
    ): Readonly<{field: string; queryVector: readonly number[]}> | null {
        if (queryVector === undefined || queryVector.length === 0) return null;
        const slot = entity.embeddings.find((declared) => declared.dimensions === queryVector.length);
        if (slot === undefined) return null;
        return {field: slot.field, queryVector};
    }

    private async runHybridPass(input: Readonly<{
        request: MemoryRetrievalRequest;
        entity: MemoryEntityDefinition;
        fieldPath: string;
        queryVector: readonly number[];
        expression: string;
        fetchLimit: number;
        retrieved: Map<string, Retrieved>;
        sources: MemoryFusionSource[];
    }>): Promise<void> {
        const name = `${input.entity.name}:hybrid`;
        try {
            const found = await input.request.store.search.hybrid(input.entity.name, {
                limit: input.fetchLimit,
                // The predicate is applied to both legs, so an entry the caller
                // may not see cannot surface through the vector half.
                where: this.whereForEntity(input.request, input.entity),
                vector: {
                    fieldPath: input.fieldPath,
                    queryEmbedding: input.queryVector,
                    metric: 'cosine',
                },
                fulltext: {
                    query: input.expression,
                    mode: 'raw',
                    includeSnippets: true,
                },
            });
            const ranked: MemoryFusionCandidate[] = [];
            for (const hit of found) {
                if (input.request.accept?.(input.entity, hit.node) === false) continue;
                const candidate = {entity: input.entity.name, id: hit.node.id};
                const key = memoryFusionKey(candidate);
                const existing = input.retrieved.get(key);
                const snippet = hit.fulltext?.snippet ?? existing?.snippet;
                input.retrieved.set(key, {
                    entity: input.entity,
                    node: hit.node,
                    ...(snippet === undefined ? {} : {snippet}),
                    ...(hit.vector === undefined ? {} : {similarity: hit.vector.score}),
                });
                ranked.push(candidate);
            }
            input.sources.push({name, weight: 1, ranked});
            return;
        } catch (error) {
            // A kind whose slot is missing or whose vector storage was never
            // materialized must cost that kind its vector leg, not its hits: the
            // caller falls back to the strict lexical pass below.
            if (error instanceof ConfigurationError) {
                this.logger.warn(
                    `Memory recall vector leg for "${input.entity.name}" is unavailable and was `
                    + `skipped: ${error.message}`,
                );
                return;
            }
            this.logger.warn(
                `Memory recall pass "${name}" failed and was skipped: `
                + (error instanceof Error ? error.message : String(error)),
            );
            return;
        }
    }

    private async runFulltextPass(input: Readonly<{
        request: MemoryRetrievalRequest;
        entity: MemoryEntityDefinition;
        name: string;
        expression: string;
        weight: number;
        fetchLimit: number;
        retrieved: Map<string, Retrieved>;
        sources: MemoryFusionSource[];
    }>): Promise<void> {
        // Per kind and per pass: an entity whose index is missing or whose
        // expression the engine rejects must cost that kind its hits, never the
        // whole recall.
        try {
            const found = await input.request.store.search.fulltext(input.entity.name, {
                query: input.expression,
                limit: input.fetchLimit,
                mode: 'raw',
                includeSnippets: true,
                where: this.whereForEntity(input.request, input.entity),
            });
            const ranked = found.flatMap((hit) => {
                if (input.request.accept?.(input.entity, hit.node) === false) return [];
                const candidate = {entity: input.entity.name, id: hit.node.id};
                const key = memoryFusionKey(candidate);
                if (!input.retrieved.has(key)) {
                    input.retrieved.set(key, {
                        entity: input.entity,
                        node: hit.node,
                        ...(hit.snippet === undefined ? {} : {snippet: hit.snippet}),
                    });
                }
                return [candidate];
            });
            input.sources.push({name: input.name, weight: input.weight, ranked});
        } catch (error) {
            this.logger.warn(
                `Memory recall pass "${input.name}" failed and was skipped: `
                + (error instanceof Error ? error.message : String(error)),
            );
        }
    }

    private whereForEntity(
        request: MemoryRetrievalRequest,
        entity: MemoryEntityDefinition,
    ): (accessor: MemoryNodeAccessor) => MemoryPredicate {
        const preLimitWhere = request.preLimitWhere;
        if (preLimitWhere === undefined) return request.where;
        return (accessor) => request.where(accessor).and(
            preLimitWhere(entity, accessor),
        );
    }
}
