import type {RecordedInstant} from '@nicia-ai/typegraph';

/**
 * Narrow structural view over the TypeGraph store surface the memory feature
 * uses. The graph is assembled at runtime from package descriptors, so the
 * library's compile-time generics cannot describe it; this interface pins the
 * exact operations we depend on and keeps the rest of the feature typed.
 */

export type MemoryStoreNodeMeta = Readonly<{
    version: number;
    createdAt: string;
    updatedAt: string;
    deletedAt?: string;
    validFrom?: string;
    validTo?: string;
}>;

export type MemoryStoreNode = Readonly<{
    id: string;
    kind: string;
    meta: MemoryStoreNodeMeta;
}> & Readonly<Record<string, unknown>>;

export type MemoryStoreEdge = Readonly<{
    id: string;
    kind: string;
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    meta: Readonly<Record<string, unknown>>;
}> & Readonly<Record<string, unknown>>;

export type MemoryPredicate = Readonly<{
    and(other: MemoryPredicate): MemoryPredicate;
    or(other: MemoryPredicate): MemoryPredicate;
}>;

export type MemoryFieldAccessor = Readonly<{
    eq(value: unknown): MemoryPredicate;
    neq(value: unknown): MemoryPredicate;
    gte(value: string): MemoryPredicate;
    in(values: readonly unknown[]): MemoryPredicate;
    isNull(): MemoryPredicate;
    isNotNull(): MemoryPredicate;
}>;

export type MemoryNodeAccessor = Readonly<Record<string, MemoryFieldAccessor>>;

export type MemoryFulltextHit = Readonly<{
    node: MemoryStoreNode;
    score: number;
    rank: number;
    snippet?: string;
}>;

export type MemoryFulltextOptions = Readonly<{
    query: string;
    limit: number;
    mode?: 'websearch' | 'phrase' | 'plain' | 'raw';
    includeSnippets?: boolean;
    where?: (accessor: MemoryNodeAccessor) => MemoryPredicate;
}>;

export type MemoryVectorHit = Readonly<{
    node: MemoryStoreNode;
    /** Similarity, higher is better. Cosine on sqlite-vec. */
    score: number;
    rank: number;
}>;

export type MemoryHybridHit = Readonly<{
    node: MemoryStoreNode;
    /** RRF-fused score across the two legs. */
    score: number;
    rank: number;
    vector?: MemoryVectorHit;
    fulltext?: MemoryFulltextHit;
}>;

/**
 * `where` is applied to BOTH legs, inside the engine's top-k rather than by
 * post-filtering a ranked list, so the current-knowledge predicate holds for
 * vectors exactly as it does for fulltext.
 */
export type MemoryHybridOptions = Readonly<{
    limit: number;
    vector: Readonly<{
        fieldPath: string;
        queryEmbedding: readonly number[];
        k?: number;
        metric?: 'cosine' | 'l2' | 'inner_product';
        minScore?: number;
    }>;
    fulltext: Readonly<{
        query: string;
        k?: number;
        mode?: 'websearch' | 'phrase' | 'plain' | 'raw';
        includeSnippets?: boolean;
        minScore?: number;
    }>;
    fusion?: Readonly<{k?: number; vectorWeight?: number; fulltextWeight?: number}>;
    where?: (accessor: MemoryNodeAccessor) => MemoryPredicate;
}>;

export type MemoryNodeFindOptions = Readonly<{
    where?: (accessor: MemoryNodeAccessor) => MemoryPredicate;
    limit?: number;
    offset?: number;
}>;

export type MemoryGetOrCreateAction = 'created' | 'found' | 'updated' | 'resurrected';

/**
 * An explicit validity-end mutation. Omitting both keys preserves the stored
 * window, `validTo` closes it, and `clearValidTo` reopens it. The two are
 * mutually exclusive in the store's own type and stay so here.
 *
 * `clearValidTo` is not an optional nicety. After a valid-time invalidation
 * `getOrCreateByConstraint` still resolves to the expired row — the uniqueness
 * entry outlives the validity window — and returns it with `validTo` intact, so
 * a "new" entry written through the natural key is born invisible. Reopening
 * the window is what turns that into a resurrection, and it preserves the
 * original `validFrom`.
 */
export type MemoryValidityEndMutation =
    | Readonly<{validTo?: string; clearValidTo?: never}>
    | Readonly<{validTo?: never; clearValidTo: true}>;

export type MemoryNodeCollection = Readonly<{
    getOrCreateByConstraint(
        constraintName: string,
        props: Readonly<Record<string, unknown>>,
        options?: Readonly<{ifExists?: 'return' | 'update'}>,
    ): Promise<Readonly<{node: MemoryStoreNode; action: MemoryGetOrCreateAction}>>;
    create(
        props: Readonly<Record<string, unknown>>,
        options?: Readonly<{id?: string; validFrom?: string; validTo?: string}>,
    ): Promise<MemoryStoreNode>;
    upsertById(
        id: string,
        props: Readonly<Record<string, unknown>>,
    ): Promise<MemoryStoreNode>;
    update(
        id: string,
        props: Readonly<Record<string, unknown>>,
        options?: MemoryValidityEndMutation,
    ): Promise<MemoryStoreNode>;
    getById(
        id: string,
        options?: Readonly<{temporalMode?: 'current' | 'includeEnded'}>,
    ): Promise<MemoryStoreNode | null | undefined>;
    getByIds(ids: readonly string[]): Promise<readonly (MemoryStoreNode | null | undefined)[]>;
    find(options?: MemoryNodeFindOptions, temporal?: Readonly<{temporalMode: 'includeEnded'}>): Promise<readonly MemoryStoreNode[]>;
    delete(id: string): Promise<void>;
    hardDelete(id: string): Promise<void>;
}>;

export type MemoryEdgeCollection = Readonly<{
    create(
        from: Readonly<{id: string; kind: string}>,
        to: Readonly<{id: string; kind: string}>,
        props: Readonly<Record<string, unknown>>,
        options?: Readonly<{id?: string}>,
    ): Promise<MemoryStoreEdge>;
    getById(id: string, options?: Readonly<{temporalMode?: 'current' | 'includeEnded' | 'includeTombstones'}>): Promise<MemoryStoreEdge | null | undefined>;
    update(
        id: string,
        props: Readonly<Record<string, unknown>>,
        options?: MemoryValidityEndMutation,
    ): Promise<MemoryStoreEdge>;
    delete(id: string): Promise<void>;
    hardDelete(id: string): Promise<void>;
    findFrom(node: Readonly<{id: string; kind: string}>): Promise<readonly MemoryStoreEdge[]>;
    findTo(node: Readonly<{id: string; kind: string}>): Promise<readonly MemoryStoreEdge[]>;
    find(options?: Readonly<{
        from?: Readonly<{id: string; kind: string}>;
        to?: Readonly<{id: string; kind: string}>;
        limit?: number;
        offset?: number;
    }>): Promise<readonly MemoryStoreEdge[]>;
    findByEndpoints(
        from: Readonly<{id: string; kind: string}>,
        to: Readonly<{id: string; kind: string}>,
    ): Promise<MemoryStoreEdge | null | undefined>;
    /**
     * Edges out of a set of source nodes in one read, aligned to the input
     * order. Accepts refs of different kinds in one array, which is what lets
     * relation expansion cost `O(relations)` store round-trips instead of
     * `O(hits)`.
     */
    bulkFindFrom(
        froms: readonly Readonly<{id: string; kind: string}>[],
        options?: Readonly<{limitPerInput?: number}>,
    ): Promise<readonly (readonly MemoryStoreEdge[])[]>;
    /** Mirror of {@link MemoryEdgeCollection.bulkFindFrom} on the `to` endpoint. */
    bulkFindTo(
        tos: readonly Readonly<{id: string; kind: string}>[],
        options?: Readonly<{limitPerInput?: number}>,
    ): Promise<readonly (readonly MemoryStoreEdge[])[]>;
}>;

export type MemoryStoreCollections = Readonly<{
    nodes: Readonly<Record<string, MemoryNodeCollection>>;
    edges: Readonly<Record<string, MemoryEdgeCollection>>;
}>;

export type MemoryStoreTransaction = MemoryStoreCollections;

/** The read surface of one node kind at a pinned valid-time coordinate. */
export type MemoryStoreViewNodeCollection = Readonly<{
    getById(id: string): Promise<MemoryStoreNode | null | undefined>;
    getByIds(ids: readonly string[]): Promise<readonly (MemoryStoreNode | null | undefined)[]>;
    find(options?: MemoryNodeFindOptions): Promise<readonly MemoryStoreNode[]>;
}>;

/**
 * A read-only lens on the store pinned to one valid-time instant.
 *
 * It deliberately exposes no `search`. The store refuses `search.fulltext`,
 * `vector` and `hybrid` on any non-`current` pin with a `ConfigurationError`
 * ("the fulltext / vector index reflects current state only"), so an as-of read
 * is an enumeration with a predicate, never a ranked lexical query. Typing the
 * absence keeps that a compile error rather than a runtime one.
 */
export type MemoryStoreView = Readonly<{
    nodes: Readonly<Record<string, MemoryStoreViewNodeCollection>>;
    asOfRecorded(recordedAsOf: MemoryRecordedInstant): MemoryStoreRecordedView;
}>;

export type MemoryRecordedInstant = RecordedInstant;

export type MemoryRecordedScanPage = Readonly<{
    data: readonly MemoryStoreNode[];
    nextCursor?: string;
    hasNextPage: boolean;
}>;

export type MemoryStoreRecordedNodeCollection = Readonly<{
    getById(id: string): Promise<MemoryStoreNode | null | undefined>;
    getByIds(ids: readonly string[]): Promise<readonly (MemoryStoreNode | null | undefined)[]>;
    scan(options?: Readonly<{limit?: number; after?: string}>): Promise<MemoryRecordedScanPage>;
}>;

export type MemoryStoreRecordedView = Readonly<{
    nodes: Readonly<Record<string, MemoryStoreRecordedNodeCollection>>;
}>;

export type MemoryStore = MemoryStoreCollections & Readonly<{
    historyEnabled: boolean;
    /**
     * Index DDL is not part of the schema commit, so declared indexes must be
     * materialized explicitly. Idempotent.
     */
    materializeIndexes(): Promise<unknown>;
    search: Readonly<{
        fulltext(
            kind: string,
            options: MemoryFulltextOptions,
        ): Promise<readonly MemoryFulltextHit[]>;
        /**
         * Throws `ConfigurationError` for a kind that declares no embedding
         * field, which is why retrieval branches per kind rather than calling
         * this for everything.
         */
        hybrid(
            kind: string,
            options: MemoryHybridOptions,
        ): Promise<readonly MemoryHybridHit[]>;
    }>;
    /**
     * Recomputes and rewrites one vector field for every row of a kind. The only
     * supported path for a dimension or model change — a plain rebuild refuses,
     * because unlike the fulltext index a vector cannot be recomputed from the
     * row alone.
     */
    reembedVectorField(
        kind: string,
        fieldPath: string,
        options?: Readonly<{
            /** `nodeId -> vector`; omit an id to leave that node unembedded. */
            embed?: (nodes: readonly MemoryStoreNode[]) =>
                | Promise<ReadonlyMap<string, readonly number[]>>
                | ReadonlyMap<string, readonly number[]>;
            batchSize?: number;
        }>,
    ): Promise<Readonly<{recreated: boolean; reembedded: number}>>;
    /** A read-only view of the graph as its facts stood at `instant`. */
    asOf(instant: string): MemoryStoreView;
    /** Reconstructs the graph at one opaque recorded-time commit checkpoint. */
    asOfRecorded(recordedAsOf: MemoryRecordedInstant): MemoryStoreRecordedView;
    /** Latest committed recorded-time checkpoint, or undefined when history is disabled/empty. */
    recordedNow(): Promise<MemoryRecordedInstant | undefined>;
    transaction<T>(run: (transaction: MemoryStoreTransaction) => Promise<T>): Promise<T>;
}>;
