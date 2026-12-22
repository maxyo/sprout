import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MigrationError, createStoreWithSchema} from '@nicia-ai/typegraph';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {getCommittedSchemaVersion, migrateSchema} from '@nicia-ai/typegraph/schema';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {defineEntity, z} from '@sprout/sdk/package';
import type {SproutEntity} from '@sprout/sdk/package';
import {buildEntityDefinition} from '../../../src/features/memory/memory-graph-schema';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import {MEMORY_FORMATION_JOURNAL_KIND} from '../../../src/features/memory/formation/memory-formation-journal';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryGraphDefinitions} from '../../../src/features/memory/memory-entity-registry.service';
import {isEmbeddingSerializationArtifact} from '../../../src/features/memory/memory-schema-migration';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {MemoryGraphService} from '../../../src/features/memory/memory-graph.service';
import {MemoryUnavailableError} from '../../../src/features/memory/memory.contracts';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import type {AppConfig} from '../../../src/platform/config/app.config';

const GRAPH_ID = 'sprout_memory_migration_test';

const NoteSchema = z.object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(2_000),
}).strict();

function descriptor(withEmbedding: boolean): SproutEntity {
    return defineEntity({
        id: 'sprout://entities/migration-note',
        name: 'MigrationNote',
        description: 'A note used to exercise the embedding migration artifact.',
        schema: NoteSchema,
        searchable: ['title', 'body'],
        ...(withEmbedding
            ? {embeddings: [{field: 'sproutEmbedding', dimensions: 8}]}
            : {}),
    });
}

function teamDefinition(): MemoryEntityDefinition {
    return buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://entities/migration-team',
        name: 'Team',
        description: 'The canonical team boundary used by migration tests.',
        schema: z.object({key: z.string(), name: z.string()}).strict(),
        identity: ['key'],
    }), () => undefined);
}

function withTeam(
    entities: Map<string, MemoryEntityDefinition>,
): Map<string, MemoryEntityDefinition> {
    entities.set('Team', teamDefinition());
    return entities;
}

function definitions(withEmbedding: boolean): MemoryGraphDefinitions {
    const entities = withTeam(new Map<string, MemoryEntityDefinition>());
    const built = buildEntityDefinition('@sprout/test', descriptor(withEmbedding), () => undefined);
    entities.set(built.name, built);
    return {
        activationDigest: withEmbedding ? 'with-embedding' : 'plain',
        entities,
        relations: new Map<string, MemoryRelationDefinition>(),
    };
}

function graphFor(withEmbedding: boolean): ReturnType<typeof defineGraph> {
    return defineGraph({
        id: GRAPH_ID,
        ...buildMemoryGraphConfig(definitions(withEmbedding)),
    });
}

void test('adding the internal formation journal migrates an existing memory graph safely', async () => {
    const database = new Database(':memory:');
    try {
        const graphId = 'sprout_memory_formation_journal_migration_test';
        const plain = definitions(false);
        const entity = plain.entities.get('MigrationNote');
        assert.ok(entity);
        const backend = createSqliteBackend(drizzle(database));
        const [legacy] = await createStoreWithSchema(defineGraph({
            id: graphId,
            nodes: {MigrationNote: {type: entity.nodeType, onDelete: 'cascade'}},
            edges: {},
        }), backend);
        const existing = await legacy.nodes.MigrationNote.create({
            title: 'kept',
            body: 'survives adding the internal journal kind',
        });

        const [migrated, result] = await createStoreWithSchema(defineGraph({
            id: graphId,
            ...buildMemoryGraphConfig(plain),
        }), backend);

        assert.notEqual(result.status, 'error');
        assert.ok(await migrated.nodes.MigrationNote.getById(existing.id));
        const receipt = await migrated.nodes[MEMORY_FORMATION_JOURNAL_KIND].create(
            {version: 1, entryCount: 1, invalidatedCount: 0, blockedCount: 0},
        );
        assert.equal(receipt.entryCount, 1);
    } finally {
        database.close();
    }
});

/**
 * The whole point of this file: declaring an embedding slot on a materialized entity is
 * an additive change that the library reports as breaking. If that ever stops being
 * true, these tests fail and the guard can go.
 */
void test('declaring an embedding on a materialized entity is reported as a breaking change', async () => {
    const database = new Database(':memory:');
    try {
        const backend = createSqliteBackend(drizzle(database));
        const [store] = await createStoreWithSchema(graphFor(false), backend);
        await store.nodes.MigrationNote.create({title: 'kept', body: 'survives the migration'});

        const error = await createStoreWithSchema(graphFor(true), backend).then(
            () => null,
            (caught: unknown) => caught,
        );

        assert.ok(error instanceof MigrationError, 'expected a MigrationError');
        assert.equal(error.details.reason, 'breaking-change');
        // The evidence behind the guard: the node's serialized schema collapsed to a
        // bare `{type: "object"}` because `z.toJSONSchema` cannot represent the
        // `embedding()` brand, so the differ reads an additive change as a removal.
        // The human-readable message varies between library versions; this shape does
        // not, which is why the guard keys off it instead of the text.
        const diff = 'diff' in error.details ? error.details.diff : undefined;
        assert.ok(diff, 'the migration error must carry a diff');
        const modified = diff.nodes.find((change) => change.kind === 'MigrationNote');
        assert.ok(modified);
        assert.equal(modified.severity, 'breaking');
        assert.deepEqual(
            Object.keys((modified.after as {properties?: Record<string, unknown>}).properties ?? {}),
            ['type'],
        );
    } finally {
        database.close();
    }
});

void test('the guard recognises the embedding artifact and migrateSchema commits it', async () => {
    const database = new Database(':memory:');
    try {
        const backend = createSqliteBackend(drizzle(database));
        const [store] = await createStoreWithSchema(graphFor(false), backend);
        const created = await store.nodes.MigrationNote.create({
            title: 'kept',
            body: 'survives the migration',
        });

        const error = await createStoreWithSchema(graphFor(true), backend).then(
            () => null,
            (caught: unknown) => caught,
        );
        assert.ok(isEmbeddingSerializationArtifact(error, definitions(true)));

        const version = await getCommittedSchemaVersion(backend, GRAPH_ID);
        assert.ok(version !== undefined);
        await migrateSchema(backend, graphFor(true), version);

        const [migrated, result] = await createStoreWithSchema(graphFor(true), backend);
        assert.notEqual(result.status, 'error');
        const survivor = await migrated.nodes.MigrationNote.getById(created.id);
        assert.ok(survivor, 'the pre-migration row must survive');
        assert.equal(survivor.title, 'kept');
    } finally {
        database.close();
    }
});

void test('the guard refuses a genuinely breaking change', async () => {
    const database = new Database(':memory:');
    try {
        const backend = createSqliteBackend(drizzle(database));
        const [store] = await createStoreWithSchema(graphFor(false), backend);
        await store.nodes.MigrationNote.create({title: 'kept', body: 'still here'});

        // Dropping a property is breaking for real, and it must not be auto-healed.
        const narrowed = defineEntity({
            id: 'sprout://entities/migration-note',
            name: 'MigrationNote',
            description: 'A note whose body was removed.',
            schema: z.object({title: z.string().trim().min(1).max(200)}).strict(),
            searchable: ['title'],
            embeddings: [{field: 'sproutEmbedding', dimensions: 8}],
        });
        const narrowedEntities = withTeam(new Map<string, MemoryEntityDefinition>());
        const built = buildEntityDefinition('@sprout/test', narrowed, () => undefined);
        narrowedEntities.set(built.name, built);
        const narrowedDefinitions: MemoryGraphDefinitions = {
            activationDigest: 'narrowed',
            entities: narrowedEntities,
            relations: new Map<string, MemoryRelationDefinition>(),
        };

        const error = await createStoreWithSchema(
            defineGraph({id: GRAPH_ID, ...buildMemoryGraphConfig(narrowedDefinitions)}),
            backend,
        ).then(() => null, (caught: unknown) => caught);

        // A removed property collapses the serialized schema exactly as the embedding
        // brand does. The guard reconstructs the proposed schema without embeddings and
        // compares it with the committed shape, so this mixed change must fail closed.
        assert.ok(error instanceof MigrationError);
        assert.equal(error.details.reason, 'breaking-change');
        assert.equal(isEmbeddingSerializationArtifact(error, narrowedDefinitions), false);
    } finally {
        database.close();
    }
});

void test('explicit migration removes a synthetic identity without losing assertion rows', async () => {
    const database = new Database(':memory:');
    try {
        const backend = createSqliteBackend(drizzle(database));
        const assertionDescriptor = (withKey: boolean): SproutEntity => defineEntity({
            id: 'sprout://entities/migration-assertion',
            name: 'MigrationAssertion',
            description: 'An assertion used to verify removal of a synthetic key.',
            schema: withKey
                ? z.object({
                    key: z.string().trim().min(1),
                    title: z.string().trim().min(1),
                    statement: z.string().trim().min(1),
                }).strict()
                : z.object({
                    title: z.string().trim().min(1),
                    statement: z.string().trim().min(1),
                }).strict(),
            searchable: ['title', 'statement'],
            ...(withKey ? {identity: ['key']} : {}),
        });
        const graph = (withKey: boolean) => {
            const entity = buildEntityDefinition(
                '@sprout/test',
                assertionDescriptor(withKey),
                () => undefined,
            );
            const assertionDefinitions: MemoryGraphDefinitions = {
                activationDigest: withKey ? 'keyed-assertion' : 'keyless-assertion',
                entities: withTeam(new Map([[entity.name, entity]])),
                relations: new Map(),
            };
            return defineGraph({
                id: 'sprout_memory_assertion_migration_test',
                ...buildMemoryGraphConfig(assertionDefinitions),
            });
        };
        const [legacy] = await createStoreWithSchema(graph(true), backend);
        const created = await legacy.nodes.MigrationAssertion.create({
            key: 'use-sqlite',
            title: 'Use SQLite',
            statement: 'The team decided to use SQLite.',
        });

        const error = await createStoreWithSchema(graph(false), backend).then(
            () => null,
            (caught: unknown) => caught,
        );
        assert.ok(error instanceof MigrationError);
        assert.equal(error.details.reason, 'breaking-change');

        const version = await getCommittedSchemaVersion(
            backend,
            'sprout_memory_assertion_migration_test',
        );
        assert.ok(version !== undefined);
        await migrateSchema(backend, graph(false), version);

        const [keyless] = await createStoreWithSchema(graph(false), backend);
        const survivor = await keyless.nodes.MigrationAssertion.getById(created.id);
        assert.ok(survivor);
        assert.equal(survivor.title, 'Use SQLite');
        const corrected = await keyless.nodes.MigrationAssertion.create({
            title: 'Use SQLite',
            statement: 'The same title can represent a later corrected assertion.',
        });
        assert.notEqual(corrected.id, survivor.id);
    } finally {
        database.close();
    }
});

/**
 * The auto-heal is a flag because it writes schema on boot, and an operator who wants that
 * done by hand — `npm run memory:schema:migrate` — must be able to say so. Turning it off has
 * to leave the failure visible rather than half-heal: memory initialization is fail-open by
 * design, so the only signal an operator gets is `lastError` on the health probe.
 */
void test('the auto-migrate flag decides whether the artifact is healed on boot', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-memory-migration-'));
    const databasePath = path.join(directory, 'memory.sqlite');
    try {
        const registryFor = (withEmbedding: boolean) => ({
            collect: () => definitions(withEmbedding),
        }) as unknown as MemoryEntityRegistryService;
        const configFor = (autoMigrate: boolean) => ({
            memoryEnabled: true,
            memoryStoragePath: databasePath,
            memoryVectorEnabled: false,
            memoryHistoryEnabled: false,
            memorySchemaAutoMigrateVectorSlots: autoMigrate,
        }) as AppConfig;

        const plain = new MemoryGraphService(configFor(true), registryFor(false));
        await plain.requireForTeam('test-team');
        await plain.onApplicationShutdown();

        const refusing = new MemoryGraphService(configFor(false), registryFor(true));
        await assert.rejects(refusing.requireForTeam('test-team'), (error: unknown) =>
            error instanceof MemoryUnavailableError);
        assert.match(refusing.status().lastError ?? '', /Schema migration required/u);
        await refusing.onApplicationShutdown();

        const healing = new MemoryGraphService(configFor(true), registryFor(true));
        const active = await healing.requireForTeam('test-team');
        assert.equal(active.definitions.entities.size, 2);
        assert.equal(healing.status().ready, true);
        await healing.onApplicationShutdown();
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});

/**
 * Turning `memory.history.enabled` on happens against a populated `memory.sqlite`, not a
 * fresh one, and the operator has no way to rehearse it. Opening an existing store with
 * recorded-time capture must therefore be a non-event: the rows stay, and nothing needs a
 * reset. What it cannot do is invent history for what came before — recorded time starts
 * at the moment capture does.
 */
void test('history can be enabled on a populated store without a reset', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-memory-history-'));
    const databasePath = path.join(directory, 'memory.sqlite');
    try {
        const registry = {
            collect: () => definitions(false),
        } as unknown as MemoryEntityRegistryService;
        const configFor = (history: boolean) => ({
            memoryEnabled: true,
            memoryStoragePath: databasePath,
            memoryVectorEnabled: false,
            memoryHistoryEnabled: history,
            memorySchemaAutoMigrateVectorSlots: true,
        }) as AppConfig;

        const before = new MemoryGraphService(configFor(false), registry);
        const plain = await before.requireForTeam('test-team');
        assert.equal(plain.historyEnabled, false);
        const created = await plain.store.nodes.MigrationNote.create({
            title: 'written before history',
            body: 'This row predates recorded-time capture.',
        });
        await before.onApplicationShutdown();

        const after = new MemoryGraphService(configFor(true), registry);
        const capturing = await after.requireForTeam('test-team');
        assert.equal(capturing.historyEnabled, true);
        const survivor = await capturing.store.nodes.MigrationNote.getById(created.id);
        assert.ok(survivor, 'enabling history must not cost the existing rows');
        assert.equal(survivor.title, 'written before history');
        await after.onApplicationShutdown();
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
