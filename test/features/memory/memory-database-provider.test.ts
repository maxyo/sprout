import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import {
    SqliteMemoryDatabaseProvider,
    type MemoryDatabaseHandle,
    type MemoryDatabaseProvider,
} from '../../../src/features/memory/memory-database.provider';
import {MemoryGraphService} from '../../../src/features/memory/memory-graph.service';
import {MemoryUnavailableError} from '../../../src/features/memory/memory.contracts';
import {buildEntityDefinition} from '../../../src/features/memory/memory-graph-schema';

function graphDefinitions(): MemoryEntityRegistryService {
    const note = defineEntity({
        id: 'sprout://entities/database-provider-note',
        name: 'Note',
        description: 'A note used to verify the injected database seam.',
        schema: z.object({title: z.string()}).strict(),
        searchable: ['title'],
    });
    const team = defineEntity({
        id: 'sprout://entities/database-provider-team',
        name: 'Team',
        description: 'Canonical team for database seam testing.',
        schema: z.object({
            key: z.string(),
            name: z.string(),
            summary: z.string(),
            platformTeamId: z.string().optional(),
            links: z.array(z.string()).default([]),
            tags: z.array(z.string()).default([]),
        }).strict(),
        identity: ['key'],
    });
    const definitions = [note, team].map((entry) =>
        buildEntityDefinition('@sprout/test', entry, () => undefined));
    return {
        collect: () => ({
            activationDigest: 'database-provider-seam',
            entities: new Map(definitions.map((entry) => [entry.name, entry])),
            relations: new Map(),
        }),
    } as unknown as MemoryEntityRegistryService;
}

function configFor(storagePath: string): AppConfig {
    return {
        memoryEnabled: true,
        memoryStoragePath: storagePath,
        memoryVectorEnabled: false,
        memoryHistoryEnabled: false,
        memorySchemaAutoMigrateVectorSlots: false,
    } as AppConfig;
}

void test('sqlite memory database provider opens the configured path with the expected pragmas', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-db-provider-'));
    const storagePath = path.join(directory, 'nested', 'memory.sqlite');
    const provider = new SqliteMemoryDatabaseProvider(configFor(storagePath));
    let database: MemoryDatabaseHandle | null = null;
    try {
        database = provider.open();
        assert.equal(fs.existsSync(path.dirname(storagePath)), true);
        assert.equal(fs.existsSync(storagePath), true);
        assert.equal(database.pragma('journal_mode', {simple: true}), 'wal');
        assert.equal(database.pragma('synchronous', {simple: true}), 1);
        assert.equal(database.pragma('busy_timeout', {simple: true}), 5000);
        assert.equal(database.pragma('foreign_keys', {simple: true}), 1);
    } finally {
        database?.close();
        fs.rmSync(directory, {recursive: true, force: true});
    }
});

void test('memory graph service takes its handle from the injected provider', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-db-stub-'));
    const storagePath = path.join(directory, 'never-created', 'memory.sqlite');
    let opens = 0;
    const provider: MemoryDatabaseProvider = {
        open: () => {
            opens += 1;
            const database = new Database(':memory:');
            database.pragma('foreign_keys = ON');
            return database;
        },
    };
    const graph = new MemoryGraphService(configFor(storagePath), graphDefinitions(), provider);
    t.after(async () => {
        await graph.onApplicationShutdown();
        fs.rmSync(directory, {recursive: true, force: true});
    });

    const active = await graph.requireForTeam('seam-team');

    assert.equal(opens, 1);
    assert.equal(active.definitions.entities.has('Note'), true);
    assert.equal(graph.status().ready, true);
    assert.equal(
        fs.existsSync(path.dirname(storagePath)),
        false,
        'the injected provider must be the only thing that touches sqlite',
    );
});

void test('a failing database provider degrades the graph instead of crashing bootstrap', async (t) => {
    const provider: MemoryDatabaseProvider = {
        open: () => {
            throw new Error('memory database is unavailable');
        },
    };
    const graph = new MemoryGraphService(
        configFor('/tmp/sprout-memory-db-unavailable.sqlite'),
        graphDefinitions(),
        provider,
    );
    t.after(async () => {
        await graph.onApplicationShutdown();
    });

    await graph.onApplicationBootstrap();
    await assert.rejects(
        graph.requireForTeam('seam-team'),
        (error: unknown) => error instanceof MemoryUnavailableError
            && /memory database is unavailable/u.test(error.message),
    );
    const status = graph.status();
    assert.equal(status.ready, false);
    assert.equal(status.activeGraphCount, 0);
    assert.equal(status.lastError, 'memory database is unavailable');
});
