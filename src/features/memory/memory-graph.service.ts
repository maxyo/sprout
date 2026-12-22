import path from 'node:path';
import {createHash} from 'node:crypto';
import {
    Inject,
    Injectable,
    Logger,
    Optional,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {getCommittedSchemaVersion, migrateSchema} from '@nicia-ai/typegraph/schema';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {AppConfig} from '../../platform/config/app.config';
import {TeamService} from '../identity/users/team.service';
import {MEMORY_GRAPH_ID, MemoryUnavailableError} from './memory.contracts';
import {MemoryEntityRegistryService, type MemoryGraphDefinitions} from './memory-entity-registry.service';
import {buildMemoryGraphConfig} from './memory-graph-definitions';
import {
    MEMORY_DATABASE_PROVIDER,
    SqliteMemoryDatabaseProvider,
    type MemoryDatabaseProvider,
} from './memory-database.provider';
import {
    describeMigrationError,
    isEmbeddingSerializationArtifact,
} from './memory-schema-migration';
import type {MemoryStore} from './memory-store.types';
import {initializeMemoryHistoryDatabase} from './history/memory-history.database';

type ActiveMemoryGraph = Readonly<{
    graphId: string;
    activationDigest: string;
    definitions: MemoryGraphDefinitions;
    store: MemoryStore;
    vectorEnabled: boolean;
    /** Whether recorded-time capture is actually running, not merely requested. */
    historyEnabled: boolean;
}>;

export type MemoryGraphStatus = Readonly<{
    enabled: boolean;
    ready: boolean;
    vectorEnabled: boolean;
    historyEnabled: boolean;
    entityCount: number;
    relationCount: number;
    databasePath: string;
    lastError: string | null;
    activeGraphCount: number;
    failedGraphCount: number;
}>;

type MemoryGraphInitializationFailure = Readonly<{
    lastError: string;
    retryAfter: number;
}>;

/**
 * Owns the memory graph database. It is a second SQLite file, opened with its
 * own driver: the main application database is TypeORM over the same
 * better-sqlite3 binding, and its fresh-only baseline must not see foreign
 * tables.
 *
 * Initialization is fail-open on purpose — memory is auxiliary, and a broken
 * entity declaration must not stop workflows from running. Build-time
 * validation is where entity problems are meant to be fatal.
 */
/** ~30s of cheap polling: long enough for catalog activation, short enough to give up. */
const MEMORY_WARMUP_ATTEMPTS = 60;
const MEMORY_WARMUP_INTERVAL_MS = 500;
const MEMORY_INITIALIZATION_RETRY_BACKOFF_MS = 30_000;
const EMPTY_CATALOG_ERROR = 'no package declares a memory entity.';

@Injectable()
export class MemoryGraphService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(MemoryGraphService.name);
    private database: Database.Database | null = null;
    private readonly active = new Map<string, ActiveMemoryGraph>();
    private readonly initializing = new Map<string, Promise<ActiveMemoryGraph | null>>();
    private readonly failures = new Map<string, MemoryGraphInitializationFailure>();
    private readonly warmupTimers = new Set<NodeJS.Timeout>();
    private stopping = false;

    constructor(
        private readonly config: AppConfig,
        private readonly registry: MemoryEntityRegistryService,
        @Optional() @Inject(MEMORY_DATABASE_PROVIDER)
        private readonly databaseProvider?: MemoryDatabaseProvider,
        @Optional() private readonly teams?: TeamService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        this.stopping = false;
        if (!this.config.memoryEnabled) return;
        const teams = await this.teams?.list() ?? [];
        for (const team of teams) {
            const graphId = memoryTeamGraphId(team.teamId);
            if (await this.tryEnsureStore(graphId) !== null) continue;
            if (this.failures.get(graphId)?.lastError === EMPTY_CATALOG_ERROR) {
                this.scheduleWarmup(graphId);
            }
        }
    }

    /**
     * Entities are package declarations, and the package catalog activates in its own
     * `onApplicationBootstrap`. `MemoryModule` is registered first, so this service
     * **always** loses that race and its eager attempt always fails with "no package
     * declares a memory entity" — by design, since initialization is fail-open.
     *
     * Lazy retry on first use closes that window eventually, but it closes it by making
     * somebody pay: the first agent to ask gets a hard tool failure, and an agent that
     * has just been told memory is unavailable does not ask twice. That is a real
     * window after every restart and deploy, not a test artifact — it is what made every
     * memory eval case fail on its first `memory_recall`.
     *
     * So warm up in the background instead: cheap polls, bounded, unref'd, stopping the
     * moment the graph is live or a real error (as opposed to an empty catalog) appears.
     */
    private scheduleWarmup(graphId: string, attempt = 0): void {
        if (this.stopping || attempt >= MEMORY_WARMUP_ATTEMPTS) return;
        const timer = setTimeout(() => {
            this.warmupTimers.delete(timer);
            void this.tryEnsureStore(graphId).then((active) => {
                if (
                    active === null
                    && this.failures.get(graphId)?.lastError === EMPTY_CATALOG_ERROR
                ) {
                    this.scheduleWarmup(graphId, attempt + 1);
                }
            });
        }, MEMORY_WARMUP_INTERVAL_MS);
        timer.unref();
        this.warmupTimers.add(timer);
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopping = true;
        for (const timer of this.warmupTimers) clearTimeout(timer);
        this.warmupTimers.clear();
        await Promise.all(this.initializing.values());
        this.close();
    }

    status(): MemoryGraphStatus {
        const lastError = [...this.failures.entries()]
            .sort(([left], [right]) => left.localeCompare(right))[0]?.[1].lastError ?? null;
        return Object.freeze({
            enabled: this.config.memoryEnabled,
            ready: this.active.size > 0 && this.failures.size === 0,
            vectorEnabled: [...this.active.values()].some((entry) => entry.vectorEnabled),
            historyEnabled: [...this.active.values()].some((entry) => entry.historyEnabled),
            entityCount: this.active.values().next().value?.definitions.entities.size ?? 0,
            relationCount: this.active.values().next().value?.definitions.relations.size ?? 0,
            databasePath: path.resolve(this.config.memoryStoragePath),
            lastError,
            activeGraphCount: this.active.size,
            failedGraphCount: this.failures.size,
        });
    }

    /** Resolves the physically isolated graph namespace for one canonical team. */
    async requireForTeam(teamId: string): Promise<ActiveMemoryGraph> {
        const normalized = teamId.trim();
        if (!normalized) throw new MemoryUnavailableError('a canonical team is required.');
        return this.requireGraph(memoryTeamGraphId(normalized));
    }

    private async requireGraph(graphId: string): Promise<ActiveMemoryGraph> {
        if (this.stopping) {
            throw new MemoryUnavailableError('the memory graph is shutting down.');
        }
        if (!this.config.memoryEnabled) {
            throw new MemoryUnavailableError('memory.enabled is false in the runtime config.');
        }
        const active = await this.tryEnsureStore(graphId);
        if (active === null) {
            throw new MemoryUnavailableError(
                this.failures.get(graphId)?.lastError ?? 'the memory graph is not initialized.',
            );
        }
        return active;
    }

    private async tryEnsureStore(graphId: string): Promise<ActiveMemoryGraph | null> {
        if (this.stopping) return null;
        const failure = this.failures.get(graphId);
        if (
            !this.active.has(graphId)
            && failure !== undefined
            && failure.lastError !== EMPTY_CATALOG_ERROR
            && Date.now() < failure.retryAfter
        ) return null;
        const pending = this.initializing.get(graphId) ?? this.ensureStore(graphId)
            .catch((error: unknown) => {
                const lastError = error instanceof Error ? error.message : String(error);
                this.failures.set(graphId, {
                    lastError,
                    retryAfter: lastError === EMPTY_CATALOG_ERROR
                        ? 0
                        : Date.now() + MEMORY_INITIALIZATION_RETRY_BACKOFF_MS,
                });
                this.active.delete(graphId);
                if (lastError === EMPTY_CATALOG_ERROR) {
                    this.logger.debug(`Memory graph is waiting for the package catalog: ${lastError}`);
                } else {
                    this.logger.error(
                        `Memory graph initialization failed graphId=${graphId}: ${lastError}`,
                    );
                }
                return null;
            })
            .finally(() => {
                this.initializing.delete(graphId);
            });
        this.initializing.set(graphId, pending);
        return pending;
    }

    private async ensureStore(graphId: string): Promise<ActiveMemoryGraph> {
        const definitions = this.registry.collect();
        const current = this.active.get(graphId);
        if (
            current !== undefined
            && current.activationDigest === definitions.activationDigest
        ) {
            return current;
        }
        if (definitions.entities.size === 0) {
            throw new Error(EMPTY_CATALOG_ERROR);
        }

        const database = this.database ?? this.openDatabase();
        this.database = database;
        const vectorStrategy = memoryVectorStorageRequested(this.config)
            ? loadVectorStrategy(database, this.logger)
            : undefined;

        const graph = defineGraph({
            id: graphId,
            ...buildMemoryGraphConfig(definitions),
        });

        const backend = createSqliteBackend(
            drizzle(database),
            vectorStrategy === undefined ? {} : {vector: vectorStrategy},
        );
        const {store, status, historyEnabled} = await this.openStore(
            graph,
            backend,
            definitions,
            graphId,
        );
        // Index DDL is not part of the schema commit. Materialization is
        // explicit and idempotent even when this catalog currently declares no
        // additional indexes.
        await store.materializeIndexes();
        this.logger.log(
            `Memory graph ready: ${definitions.entities.size} entities, `
            + `${definitions.relations.size} relations, schema ${status}, `
            + `history ${historyEnabled ? 'on' : 'off'}.`,
        );

        this.failures.delete(graphId);
        const active = Object.freeze({
            graphId,
            activationDigest: definitions.activationDigest,
            definitions,
            store,
            vectorEnabled: vectorStrategy !== undefined,
            historyEnabled,
        });
        this.active.set(graphId, active);
        return active;
    }

    /**
     * Opens the store, healing exactly one failure mode: the `MigrationError` that
     * declaring an embedding slot produces on an already materialized entity. See
     * `isEmbeddingSerializationArtifact` for why that change is additive despite being
     * reported as breaking.
     *
     * Everything else keeps the surrounding fail-open behaviour, which matters: this
     * service swallows initialization failures on purpose, so an unrecognised migration
     * failure must stay a failure rather than be papered over.
     */
    private async openStore(
        graph: ReturnType<typeof defineGraph>,
        backend: ReturnType<typeof createSqliteBackend>,
        definitions: MemoryGraphDefinitions,
        graphId: string,
    ): Promise<Readonly<{store: MemoryStore; status: string; historyEnabled: boolean}>> {
        const history = this.config.memoryHistoryEnabled;
        try {
            return await this.openStoreWithHistory(graph, backend, history);
        } catch (error) {
            if (
                !this.config.memorySchemaAutoMigrateVectorSlots
                || !isEmbeddingSerializationArtifact(error, definitions)
            ) throw error;
            this.logger.warn(
                'Memory schema migration reported a breaking change that is the known '
                + 'embedding-serialization artifact '
                + `(${describeMigrationError(error)}); migrating explicitly.`,
            );
            const version = await getCommittedSchemaVersion(backend, graphId);
            if (version === undefined) {
                // No committed schema means there is nothing to migrate from, so the
                // artifact cannot be what we just saw. Surface the original failure.
                throw error;
            }
            await migrateSchema(backend, graph, version);
            return await this.openStoreWithHistory(graph, backend, history);
        }
    }

    /**
     * Opens with recorded-time capture when it is asked for, and degrades to a
     * plain live store when the backend cannot provide it.
     *
     * The degradation matters because history is not a feature memory depends
     * on: `asOf` reads lose their recorded axis, every other read is unchanged,
     * and a store that refuses to open at all would take the whole subsystem
     * down for a capability nothing on the hot path uses. The failure is logged
     * loudly and surfaced through `historyEnabled` in the health probe, so the
     * silent half of "silently degraded" does not apply.
     */
    private async openStoreWithHistory(
        graph: ReturnType<typeof defineGraph>,
        backend: ReturnType<typeof createSqliteBackend>,
        history: boolean,
    ): Promise<Readonly<{store: MemoryStore; status: string; historyEnabled: boolean}>> {
        if (!history) {
            return {...await createMemoryStore(graph, backend), historyEnabled: false};
        }
        try {
            return {...await createMemoryStore(graph, backend, {history: true}), historyEnabled: true};
        } catch (error) {
            if (isMigrationFailure(error)) throw error;
            this.logger.warn(
                'memory.history.enabled is set but recorded-time capture could not be started '
                + `(${error instanceof Error ? error.message : String(error)}); `
                + 'continuing without history. asOf reads will see current rows only.',
            );
            return {...await createMemoryStore(graph, backend), historyEnabled: false};
        }
    }

    private openDatabase(): Database.Database {
        const provider = this.databaseProvider
            ?? new SqliteMemoryDatabaseProvider(this.config);
        const database = provider.open();
        initializeMemoryHistoryDatabase(database);
        return database;
    }

    historyDatabase(): Database.Database | null { return this.database; }

    private close(): void {
        this.active.clear();
        this.initializing.clear();
        this.failures.clear();
        if (this.database === null) return;
        this.database.close();
        this.database = null;
    }
}

export function memoryTeamGraphId(teamId: string): string {
    const digest = createHash('sha256').update(teamId).digest('hex').slice(0, 32);
    return `${MEMORY_GRAPH_ID}_team_${digest}`;
}

type VectorStrategy = NonNullable<
    Parameters<typeof createSqliteBackend>[1]
> extends Readonly<{vector?: infer TStrategy}> ? TStrategy : never;

/**
 * sqlite-vec ships its loadable extension through optional platform packages,
 * and some installations may omit optional dependencies. A missing
 * extension degrades to graph + fulltext instead of failing the whole store.
 */
function loadVectorStrategy(
    database: Database.Database,
    logger: Logger,
): VectorStrategy | undefined {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const sqliteVec = require('sqlite-vec') as {load(db: Database.Database): void};
        sqliteVec.load(database);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const {sqliteVecStrategy} = require('@nicia-ai/typegraph') as {
            sqliteVecStrategy: VectorStrategy;
        };
        return sqliteVecStrategy;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(
            `Memory vector storage was requested but sqlite-vec is unavailable (${reason}); `
            + 'continuing with graph and fulltext search only.',
        );
        return undefined;
    }
}

/**
 * `memory.vector.enabled` controls the model-facing retrieval leg, not whether
 * the store is capable of holding/searching vectors at all. Embeddings are also
 * consumed by automatic formation reconciliation, so enabling their provider
 * must materialize the same vector storage even when interactive recall stays
 * lexical-only.
 */
export function memoryVectorStorageRequested(
    config: Pick<AppConfig, 'memoryVectorEnabled' | 'memoryEmbeddingEnabled'>,
): boolean {
    return config.memoryVectorEnabled || config.memoryEmbeddingEnabled;
}

/**
 * One narrow adapter over the heavily overloaded `createStoreWithSchema`, so the rest of
 * the service works against `MemoryStore` and never against `any`.
 */
async function createMemoryStore(
    graph: ReturnType<typeof defineGraph>,
    backend: ReturnType<typeof createSqliteBackend>,
    options?: Readonly<{history: true}>,
): Promise<Readonly<{store: MemoryStore; status: string}>> {
    const [store, result] = options === undefined
        ? await createStoreWithSchema(graph, backend)
        : await createStoreWithSchema(graph, backend, options);
    return Object.freeze({
        store: store as unknown as MemoryStore,
        status: result.status,
    });
}

/**
 * A schema problem is not a history problem: retrying the same graph without
 * `history` would hit it again, and swallowing it here would hide exactly the
 * migration failure `openStore` exists to classify.
 */
function isMigrationFailure(error: unknown): boolean {
    return error instanceof Error && error.name.includes('Migration');
}
