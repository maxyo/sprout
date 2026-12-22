import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import {
    MemoryGraphService,
    memoryTeamGraphId,
    memoryVectorStorageRequested,
} from '../../../src/features/memory/memory-graph.service';
import {MemoryUnavailableError} from '../../../src/features/memory/memory.contracts';
import {buildEntityDefinition} from '../../../src/features/memory/memory-graph-schema';

void test('embedding-backed formation requests vector storage independently of interactive recall', () => {
    assert.equal(memoryVectorStorageRequested({
        memoryVectorEnabled: false,
        memoryEmbeddingEnabled: true,
    }), true);
    assert.equal(memoryVectorStorageRequested({
        memoryVectorEnabled: true,
        memoryEmbeddingEnabled: false,
    }), true);
    assert.equal(memoryVectorStorageRequested({
        memoryVectorEnabled: false,
        memoryEmbeddingEnabled: false,
    }), false);
});

void test('memory graph degrades when collecting active declarations fails', async () => {
    let collections = 0;
    const registry = {
        collect: () => {
            collections += 1;
            throw new Error('broken memory entity declaration');
        },
    } as unknown as MemoryEntityRegistryService;
    const config = {
        memoryEnabled: true,
        memoryStoragePath: '/tmp/sprout-memory-collect-failure.sqlite',
        memoryVectorEnabled: false,
    } as AppConfig;
    const graph = new MemoryGraphService(config, registry);

    await graph.onApplicationBootstrap();
    await assert.rejects(
        graph.requireForTeam('test-team'),
        (error: unknown) => error instanceof MemoryUnavailableError
            && /broken memory entity declaration/u.test(error.message),
    );
    assert.deepEqual(graph.status(), {
        enabled: true,
        ready: false,
        vectorEnabled: false,
        historyEnabled: false,
        entityCount: 0,
        relationCount: 0,
        databasePath: '/tmp/sprout-memory-collect-failure.sqlite',
        lastError: 'broken memory entity declaration',
        activeGraphCount: 0,
        failedGraphCount: 1,
    });
    assert.equal(collections, 1, 'repeated tool calls must not hammer a known-broken initializer');
});

void test('one team initialization failure does not back off another team graph', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-partial-'));
    const descriptor = defineEntity({
        id: 'sprout://entities/graph-test-partial-note',
        name: 'Note',
        description: 'A note used to verify per-team initialization state.',
        schema: z.object({title: z.string()}).strict(),
        searchable: ['title'],
    });
    const teamDescriptor = defineEntity({
        id: 'sprout://entities/graph-test-partial-team',
        name: 'Team',
        description: 'Canonical team for partial initialization testing.',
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
    const definitions = [descriptor, teamDescriptor].map((entry) =>
        buildEntityDefinition('@sprout/test', entry, () => undefined));
    let collections = 0;
    const registry = {
        collect: () => {
            collections += 1;
            if (collections === 1) throw new Error('first team schema unavailable');
            return {
                activationDigest: 'partial-readiness',
                entities: new Map(definitions.map((entry) => [entry.name, entry])),
                relations: new Map(),
            };
        },
    } as unknown as MemoryEntityRegistryService;
    const graph = new MemoryGraphService({
        memoryEnabled: true,
        memoryStoragePath: path.join(directory, 'memory.sqlite'),
        memoryVectorEnabled: false,
        memoryHistoryEnabled: false,
        memorySchemaAutoMigrateVectorSlots: false,
    } as AppConfig, registry);
    t.after(async () => {
        await graph.onApplicationShutdown();
        fs.rmSync(directory, {recursive: true, force: true});
    });

    await assert.rejects(graph.requireForTeam('T1'), /first team schema unavailable/u);
    const second = await graph.requireForTeam('T2');

    assert.equal(second.graphId, memoryTeamGraphId('T2'));
    assert.equal(graph.status().activeGraphCount, 1);
    assert.equal(graph.status().failedGraphCount, 1);
    assert.equal(graph.status().ready, false, 'partial initialization must stay visible to health');
});

void test('canonical teams resolve to physically isolated graph namespaces', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-team-'));
    const databasePath = path.join(directory, 'memory.sqlite');
    const descriptors = [
        defineEntity({
            id: 'sprout://entities/graph-test-team',
            name: 'Team',
            description: 'Canonical test team.',
            schema: z.object({
                key: z.string(),
                name: z.string(),
                summary: z.string(),
                platformTeamId: z.string().optional(),
                links: z.array(z.string()).default([]),
                tags: z.array(z.string()).default([]),
            }).strict(),
            identity: ['key'],
        }),
        defineEntity({
            id: 'sprout://entities/graph-test-note',
            name: 'Note',
            description: 'A team-local note.',
            schema: z.object({title: z.string(), body: z.string()}).strict(),
            searchable: ['title', 'body'],
        }),
    ];
    const entities = new Map(descriptors.map((descriptor) => [
        descriptor.name,
        buildEntityDefinition('@sprout/test', descriptor, () => undefined),
    ]));
    const registry = {
        collect: () => ({activationDigest: 'team-isolation', entities, relations: new Map()}),
    } as unknown as MemoryEntityRegistryService;
    const graph = new MemoryGraphService({
        memoryEnabled: true,
        memoryStoragePath: databasePath,
        memoryVectorEnabled: false,
        memoryHistoryEnabled: false,
        memorySchemaAutoMigrateVectorSlots: false,
    } as AppConfig, registry);
    t.after(async () => {
        await graph.onApplicationShutdown();
        fs.rmSync(directory, {recursive: true, force: true});
    });

    const first = await graph.requireForTeam('T1');
    const second = await graph.requireForTeam('T2');
    await first.store.nodes.Note.create({title: 'Only T1', body: 'Physical boundary'});

    assert.equal((await first.store.nodes.Note.find()).length, 1);
    assert.deepEqual(await second.store.nodes.Note.find(), []);
});
