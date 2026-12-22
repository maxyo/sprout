import {createStoreWithSchema, sqliteVecStrategy} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {createHash} from 'node:crypto';
import {
    defineEntity,
    defineRelation,
    type SproutEntity,
    type SproutRelation,
} from '@sprout/sdk';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {z} from 'zod';
import {DataSource} from 'typeorm';
import {MemoryHistoryService} from '../../../src/features/memory/history/memory-history.service';
import {initializeMemoryHistoryDatabase} from '../../../src/features/memory/history/memory-history.database';
import {MemoryHistory1789603000000} from '../../../src/platform/persistence/migrations/1789603000000-memory-history';
import {MemoryRelationHistory1789606000000} from '../../../src/platform/persistence/migrations/1789606000000-memory-relation-history';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {AgentMemoryPolicy} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    memoryVectorStorageRequested,
    type MemoryGraphService,
} from '../../../src/features/memory/memory-graph.service';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import {
    buildMemoryGraphConfig,
    type MemoryGraphDefinitions,
} from '../../../src/features/memory/memory-graph-definitions';
import {MemoryEmbeddingService} from '../../../src/features/memory/embedding/memory-embedding.service';
import {MemoryEmbeddingMetricsService} from '../../../src/features/memory/embedding/memory-embedding.metrics';
import type {EmbeddingProvider} from '../../../src/features/memory/embedding/embedding-provider';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import {MemoryService} from '../../../src/features/memory/memory.service';
import type {
    MemoryEdge,
    MemoryNode,
    MemoryNodeRef,
    MemorySaveResult,
} from '../../../src/features/memory/memory.contracts';
import {MemoryAccessStampService} from '../../../src/features/memory/memory-access-stamp.service';
import {MemoryExpansionService} from '../../../src/features/memory/retrieval/memory-expansion.service';
import {MemoryRetrievalService} from '../../../src/features/memory/retrieval/memory-retrieval.service';
import {MemoryUserContextService} from '../../../src/features/memory/retrieval/memory-user-context.service';
import {MemoryStandingContextService} from '../../../src/features/memory/retrieval/memory-standing-context.service';
import {DEFAULT_MEMORY_RANKING_WEIGHTS} from '../../../src/features/memory/retrieval/memory-ranking';
import type {MemoryStore} from '../../../src/features/memory/memory-store.types';

/**
 * The one memory harness. It lives outside a `*.test.ts` file so several suites
 * can share it without re-registering each other's tests, and it builds the
 * graph through the runtime's own `buildMemoryGraphConfig` so registration
 * details cannot drift between the store under test and production.
 */

const NoteSchema = z.object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(4_000),
    tags: z.array(z.string()).max(8).default([]),
}).strict();

const TicketContractSchema = z.object({
    id: z.string().min(1),
    kind: z.enum(['bug', 'feature']),
    title: z.string().min(1),
}).strict();

export const NOTE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-note',
    name: 'Note',
    description: 'A remembered fact.',
    schema: NoteSchema,
    searchable: ['title', 'body'],
    preview: {title: {kind: 'field', field: 'title'}, summaryField: 'body'},
});

export const TICKET_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-ticket',
    name: 'Ticket',
    description: 'A contract-backed ticket that uses reserved property names.',
    contractId: 'sprout://contracts/test-ticket',
    searchable: ['title'],
    identity: ['id'],
    preview: {title: {kind: 'field', field: 'title'}},
});

const TEAM_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-team',
    name: 'Team',
    description: 'The canonical team boundary required by the memory runtime.',
    schema: z.object({
        key: z.string().trim().min(1),
        name: z.string().trim().min(1),
        summary: z.string().trim().min(1),
        platformTeamId: z.string().trim().min(1).optional(),
        links: z.array(z.string()).default([]),
        tags: z.array(z.string()).default([]),
    }).strict(),
    searchable: ['name', 'summary'],
    identity: ['key'],
});

export const RELATES_TO_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/test-relates-to',
    name: 'relatesTo',
    description: 'Associates two remembered entries.',
    from: [],
    to: [],
    schema: z.object({reason: z.string().min(1).optional()}).strict(),
    expansion: {direction: 'both', transit: true, priority: 10},
});

function requireCoreRelation(name: string): SproutRelation {
    const descriptor = KNOWLEDGE_RELATIONS.find((relation) => relation.name === name);
    if (descriptor === undefined) {
        throw new Error(`The core ${name} relation is missing.`);
    }
    return descriptor;
}

const SUPERSEDES_DESCRIPTOR = requireCoreRelation('supersedes');
export const ABOUT_DESCRIPTOR = requireCoreRelation('about');

export type Harness = Readonly<{
    history: MemoryHistoryService;
    appDataSource: DataSource;
    memory: MemoryService;
    seed: MemoryTestSeedWriter;
    definitions: MemoryGraphDefinitions;
    graph: MemoryGraphService;
    config: AppConfig;
    /** The same store the service reads, for tests that seed or count directly. */
    store: MemoryStore;
    /** A second service over the same store, with a different agent policy. */
    withPolicy(policy: AgentMemoryPolicy): MemoryService;
    withoutPolicy(): MemoryService;
    seedFor(memory: MemoryService): MemoryTestSeedWriter;
    close(): void;
}>;

export type MemoryTestSeedWriter = Readonly<{
    save(request: MemoryTestSaveRequest, context: McpToolContext): Promise<MemorySaveResult>;
    update(request: MemoryTestUpdateRequest, context: McpToolContext): Promise<MemoryNode>;
    link(request: MemoryTestLinkRequest, context: McpToolContext): Promise<MemoryEdge>;
}>;

type MemoryTestSaveRequest = Readonly<{
    entity: string;
    data: Readonly<Record<string, unknown>>;
    id?: string;
}>;

type MemoryTestUpdateRequest = Readonly<{
    entity: string;
    id: string;
    data: Readonly<Record<string, unknown>>;
}>;

type MemoryTestLinkRequest = Readonly<{
    relation: string;
    from: MemoryNodeRef;
    to: MemoryNodeRef;
    data?: Readonly<Record<string, unknown>>;
}>;

type MemoryTestSeedRegistrar = (writer: MemoryTestSeedWriter) => void;

const seedWriters = new WeakMap<MemoryService, MemoryTestSeedWriter>();

export function memoryServiceWithTestSeed(
    factory: (register: MemoryTestSeedRegistrar) => MemoryService,
): MemoryService {
    let captured: MemoryTestSeedWriter | undefined;
    const memory = factory((writer) => {
        captured = writer;
    });
    if (captured === undefined) {
        throw new Error('MemoryService did not register its test seed writer.');
    }
    seedWriters.set(memory, captured);
    return memory;
}

export function memoryTestSeedWriter(memory: MemoryService): MemoryTestSeedWriter {
    const writer = seedWriters.get(memory);
    if (writer === undefined) {
        throw new Error('MemoryService was constructed without the test seed registrar.');
    }
    return writer;
}

/** Runtime defaults, so the harness exercises the shipped retrieval behaviour. */
export function memoryTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
        memorySearchMaxResults: 25,
        memoryRetrievalRrfK: 60,
        memoryRetrievalOverFetch: 3,
        memoryRetrievalCandidatePoolMax: 500,
        memoryRetrievalLooseWeight: 0.4,
        memoryRetrievalRecencyHalfLifeDays: 30,
        memoryRetrievalWeights: DEFAULT_MEMORY_RANKING_WEIGHTS,
        memoryRetrievalRelationLimit: 20,
        memoryRetrievalExpansionDepth: 1,
        memoryRecallContextMaxBytes: 12_000,
        mcpToolResultMaxBytes: 200_000,
        memoryHistoryEnabled: false,
        memoryAccessStampEnabled: true,
        memoryAccessStampIntervalMs: 21_600_000,
        memoryAccessStampMaxPerRecall: 10,
        memoryVectorEnabled: false,
        memoryEmbeddingEnabled: false,
        memoryEmbeddingModel: 'text-embedding-3-small',
        memoryEmbeddingDimensions: 1_024,
        memoryEmbeddingQueryCacheSize: 256,
        memoryEmbeddingQueryCacheTtlMs: 600_000,
        memoryProjectionMaxImportance: 0.25,
        integrationEncryptionKey: {reveal: () => Buffer.alloc(32, 7).toString('base64')},
        ...overrides,
    } as AppConfig;
}

/** Drops every metric, so a suite never has to stand up the real registry. */
export function nullMetricsSink(): MetricsSink {
    return {recordOperation: () => undefined, recordMeasurement: () => undefined};
}

/**
 * The embedding service the harness wires by default: enabled only when a
 * provider is handed in, so the shipped suites exercise the lexical path
 * unchanged and a vector test opts in explicitly.
 */
export function memoryEmbeddingService(
    provider?: EmbeddingProvider,
    overrides: Partial<AppConfig> = {},
): MemoryEmbeddingService {
    const config = memoryTestConfig({
        memoryEmbeddingEnabled: provider !== undefined,
        ...(provider === undefined ? {} : {memoryEmbeddingDimensions: provider.dimensions}),
        ...overrides,
    });
    return new MemoryEmbeddingService(
        config,
        new MemoryEmbeddingMetricsService(nullMetricsSink()),
        provider,
    );
}

export const FULL_ACCESS_POLICY: AgentMemoryPolicy = {
    read: true,
    write: true,
    forget: true,
    maxImportance: 1,
};

function agentConfigs(policy: AgentMemoryPolicy | undefined): AgentConfigService {
    return {
        byName: (name: string) => name === 'assistant' ? {memory: policy} : undefined,
    } as unknown as AgentConfigService;
}

export type HarnessOptions = Readonly<{
    databasePath?: string;
    appDatabasePath?: string;
    /** Opting in turns on the vector leg for this harness. */
    embeddingProvider?: EmbeddingProvider;
    config?: Partial<AppConfig>;
    /** Extra descriptors beside `Note` and `Ticket`, for vector-slot suites. */
    entities?: readonly SproutEntity[];
    /** Extra relation descriptors beside `relatesTo`. */
    relations?: readonly SproutRelation[];
    /** Opens the store with recorded-time capture, as `memory.history.enabled` does. */
    history?: boolean;
    /** Test-only wrapper for observing or interleaving calls made by `MemoryService`. */
    decorateStore?: (store: MemoryStore) => MemoryStore;
    /** Test-only catalogue drift while retaining the already-open graph store. */
    resolveDefinitions?: (base: MemoryGraphDefinitions) => MemoryGraphDefinitions;
}>;

export async function createHarness(
    policy: AgentMemoryPolicy = FULL_ACCESS_POLICY,
    options: HarnessOptions = {},
): Promise<Harness> {
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of [TEAM_DESCRIPTOR, NOTE_DESCRIPTOR, TICKET_DESCRIPTOR, ...(options.entities ?? [])]) {
        entities.set(
            descriptor.name,
            buildEntityDefinition('@sprout/test', descriptor, () => TicketContractSchema),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of [
        RELATES_TO_DESCRIPTOR,
        SUPERSEDES_DESCRIPTOR,
        ...(options.relations ?? []),
    ]) {
        relations.set(
            descriptor.name,
            buildRelationDefinition('@sprout/test', descriptor, entities),
        );
    }

    // Uses the same builder as the runtime so registration details such as
    // uniqueness constraints cannot diverge between the store and this harness.
    const baseDefinitions: MemoryGraphDefinitions = {
        activationDigest: 'test',
        entities,
        relations,
    };
    const config = memoryTestConfig({
        memoryVectorEnabled: options.embeddingProvider !== undefined,
        memoryEmbeddingEnabled: options.embeddingProvider !== undefined,
        ...(options.embeddingProvider === undefined
            ? {}
            : {memoryEmbeddingDimensions: options.embeddingProvider.dimensions}),
        ...(options.config ?? {}),
    });
    const database = new Database(options.databasePath ?? ':memory:');
    initializeMemoryHistoryDatabase(database);
    // The vector leg is real when a suite asks for it: sqlite-vec is loaded into
    // this connection and the store gets the same strategy the runtime uses, so
    // a hybrid test exercises the engine rather than a stub of it.
    const vectorEnabled = memoryVectorStorageRequested(config);
    if (vectorEnabled) sqliteVec.load(database);
    const backend = createSqliteBackend(
        drizzle(database),
        vectorEnabled ? {vector: sqliteVecStrategy} : {},
    );
    const stores = new Map<string, Readonly<{raw: MemoryStore; service: MemoryStore}>>();
    const storeFor = async (teamId: string) => {
        const existing = stores.get(teamId);
        if (existing !== undefined) return existing;
        const graph = defineGraph({
            id: `sprout_memory_test_${createHash('sha256').update(teamId).digest('hex').slice(0, 16)}`,
            ...buildMemoryGraphConfig(baseDefinitions),
        });
        const [created] = options.history === true
            ? await createStoreWithSchema(graph, backend, {history: true})
            : await createStoreWithSchema(graph, backend);
        const raw = created as unknown as MemoryStore;
        await raw.materializeIndexes();
        const resolved = {raw, service: options.decorateStore?.(raw) ?? raw};
        stores.set(teamId, resolved);
        return resolved;
    };
    const primary = await storeFor('T1');

    const activeGraph = async (teamId = 'T1') => {
        const definitions = options.resolveDefinitions?.(baseDefinitions) ?? baseDefinitions;
        const selected = await storeFor(teamId);
        return {
            activationDigest: definitions.activationDigest,
            definitions,
            store: selected.service,
            vectorEnabled,
            historyEnabled: options.history === true,
        };
    };
    const graphService = {
        historyDatabase: () => database,
        require: activeGraph,
        requireForTeam: activeGraph,
    } as unknown as MemoryGraphService;
    const appDataSource = await new DataSource({type: 'better-sqlite3', database: options.appDatabasePath ?? ':memory:', entities: []}).initialize();
    await appDataSource.query('CREATE TABLE IF NOT EXISTS teams (teamId TEXT PRIMARY KEY)');
    await appDataSource.query('CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, teamId TEXT, conversationTraceId TEXT, scopeId TEXT, parentRunId INTEGER)');
    await appDataSource.query('CREATE TABLE IF NOT EXISTS workflow_runs (id TEXT PRIMARY KEY, attributionTeamId TEXT, direction TEXT, conversationTraceId TEXT, sourceAgentRunId INTEGER)');
    await appDataSource.query('CREATE TABLE IF NOT EXISTS panel_conversation_turns (id TEXT, agentRunId INTEGER, teamId TEXT, conversationId TEXT, channel TEXT, threadId TEXT)');
    if (!await appDataSource.createQueryRunner().hasTable('memory_history_events')) {
        await new MemoryHistory1789603000000().up(appDataSource.createQueryRunner());
        await new MemoryRelationHistory1789606000000().up(appDataSource.createQueryRunner());
    }
    const history = new MemoryHistoryService(graphService, appDataSource, new TokenCipherService(config));
    const retrieval = new MemoryRetrievalService(config);
    const expansion = new MemoryExpansionService(config);
    const embeddings = new MemoryEmbeddingService(
        config,
        new MemoryEmbeddingMetricsService(nullMetricsSink()),
        options.embeddingProvider,
    );
    const accessStamps = new MemoryAccessStampService(config);
    const build = (declared: AgentMemoryPolicy | undefined): MemoryService =>
        memoryServiceWithTestSeed((register) => new MemoryService(
            graphService,
            config,
            agentConfigs(declared),
            retrieval,
            expansion,
            new MemoryUserContextService(),
            new MemoryStandingContextService(),
            embeddings,
            accessStamps,
            register,
            history,
        ));

    const memory = build(policy);
    return {
        history,
        appDataSource,
        memory,
        seed: memoryTestSeedWriter(memory),
        definitions: baseDefinitions,
        graph: graphService,
        config,
        store: primary.raw,
        withPolicy: build,
        withoutPolicy: () => build(undefined),
        seedFor: memoryTestSeedWriter,
        close: () => { database.close(); void appDataSource.destroy(); },
    };
}

export function context(overrides: Partial<McpToolContext> = {}): McpToolContext {
    return {agentName: 'assistant', teamId: 'T1', ...overrides};
}
