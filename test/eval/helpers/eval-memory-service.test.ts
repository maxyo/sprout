import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {AgentMemoryPolicy} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {EMPTY_MEMORY_ENTRY_SYSTEM, MemoryAccessDeniedError, MemoryRequestError, type MemoryNode} from '../../../src/features/memory/memory.contracts';
import {MEMORY_RETRACTED_PROPERTY} from '../../../src/features/memory/memory-graph-schema';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {ABOUT_DESCRIPTOR, context, createHarness, FULL_ACCESS_POLICY} from '../../features/memory/memory-harness';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const MEMORY_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-memory.service.ts');

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

type MemoryModule = {
    EvalMemoryQueryRequestSchema: {
        parse(value: unknown): {
            principal: {userId: string};
            agentName: string;
            scope?: 'user';
            limit: number;
            complete: boolean;
            includeHistorical?: boolean;
            includeEnded?: boolean;
            includeRelations?: boolean;
        };
    };
    EvalMemoryService: new(
        memory: MemoryService,
        agents: AgentConfigService,
        config: AppConfig,
    ) => {
        query(request: ReturnType<MemoryModule['EvalMemoryQueryRequestSchema']['parse']>): Promise<{
            entries: unknown[];
            entryCount: number;
            truncated: boolean;
            historicalValidAt?: string;
            temporalMode?: 'includeEnded';
            relations?: Array<{from: {entity: string; id: string}; to: {entity: string; id: string};
                relation: string; data?: Record<string, unknown>; evidenceStatus?: string}>;
            relationsTruncated?: boolean;
        }>;
    };
};

let memoryModule: MemoryModule;
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(
                    path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)),
                    parent,
                    isMain,
                    options,
                );
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    memoryModule = require(MEMORY_MODULE_PATH) as MemoryModule;
});

after(() => {
    delete require.cache[MEMORY_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('complete eval snapshots enumerate every agent memory kind independently', async () => {
    const calls: Array<{entities?: readonly string[]; limit?: number}> = [];
    const memory = {
        async list(request: {entities?: readonly string[]; limit?: number}) {
            calls.push(request);
            return [];
        },
    } as unknown as MemoryService;
    const agents = {
        byName() {
            return {memory: {entities: ['Fact', 'Preference']}};
        },
    } as unknown as AgentConfigService;
    const service = new memoryModule.EvalMemoryService(
        memory,
        agents,
        {memorySearchMaxResults: 200} as AppConfig,
    );
    const request = memoryModule.EvalMemoryQueryRequestSchema.parse({
        principal: {userId: 'eval:longmemeval:test', teamId: 'eval:team:longmemeval-test'},
        agentName: 'assistant',
        limit: 200,
        complete: true,
    });

    const result = await service.query(request);

    assert.deepEqual(calls.map((call) => call.entities), [['Fact'], ['Preference']]);
    assert.deepEqual(calls.map((call) => call.limit), [200, 200]);
    assert.deepEqual(result, {entries: [], entryCount: 0, truncated: false});
});

void test('eval snapshots expose engine-owned fields needed to classify memory records', async () => {
    const system = {
        ...EMPTY_MEMORY_ENTRY_SYSTEM,
        sourceKind: 'formation_auto',
        claimTitle: 'Atlas: database',
        claimAttribute: 'database',
    };
    const memory = {
        async list() {
            return [{
                entity: 'Fact',
                id: 'fact-1',
                version: 1,
                system,
                data: {statement: 'Atlas uses PostgreSQL'},
                createdAt: '2026-09-02T00:00:00.000Z',
                updatedAt: '2026-09-02T00:00:00.000Z',
            }];
        },
    } as unknown as MemoryService;
    const agents = {
        byName() {
            return {memory: {entities: ['Fact']}};
        },
    } as unknown as AgentConfigService;
    const service = new memoryModule.EvalMemoryService(
        memory,
        agents,
        {memorySearchMaxResults: 200} as AppConfig,
    );
    const request = memoryModule.EvalMemoryQueryRequestSchema.parse({
        principal: {userId: 'eval:longmemeval:test', teamId: 'eval:team:longmemeval-test'},
        agentName: 'assistant',
        entities: ['Fact'],
    });

    const result = await service.query(request);

    assert.deepEqual(result.entries[0], {
        entity: 'Fact',
        id: 'fact-1',
        system,
        data: {statement: 'Atlas uses PostgreSQL'},
        createdAt: '2026-09-02T00:00:00.000Z',
        updatedAt: '2026-09-02T00:00:00.000Z',
    });
});

void test('historical eval evidence sees an actually persisted expired observation while current reads stay empty', async () => {
    const harness = await createHarness(undefined, {config: {memoryRetentionEnabled: false}});
    const principal = {userId: 'eval:historical:user', teamId: 'eval:historical:team'};
    try {
        const saved = await harness.memory.remember({
            candidates: [{ref: 'expired', entity: 'Note',
                data: {title: 'Expired account status', body: 'Account was suspended.'}, relations: []}],
            intent: {observedAt: '2020-01-01T00:00:00.000Z', volatility: 'live'},
        }, context(principal));
        assert.equal(saved.entries.length, 1);
        const service = new memoryModule.EvalMemoryService(harness.memory,
            {byName: () => ({memory: {entities: ['Note']}})} as unknown as AgentConfigService, harness.config);
        const base = {principal, agentName: 'assistant', entities: ['Note'], limit: 25};
        const current = await service.query(memoryModule.EvalMemoryQueryRequestSchema.parse(base));
        const historical = await service.query(memoryModule.EvalMemoryQueryRequestSchema.parse({...base, includeHistorical: true}));
        assert.equal(current.entryCount, 0);
        assert.equal(current.historicalValidAt, undefined);
        assert.equal(historical.entryCount, 1);
        assert.equal((await service.query(memoryModule.EvalMemoryQueryRequestSchema.parse({...base, includeEnded: true}))).entryCount, 1);
        assert.equal((historical.entries[0] as {id: string}).id, saved.entries[0]?.id);
        assert.ok(historical.historicalValidAt !== undefined && Number.isFinite(Date.parse(historical.historicalValidAt)));
        const foreign = await service.query(memoryModule.EvalMemoryQueryRequestSchema.parse({
            ...base, principal: {...principal, teamId: 'eval:historical:other'}, includeHistorical: true,
        }));
        assert.equal(foreign.entryCount, 0, 'historical evidence cannot cross team scope');
        assert.equal((await service.query(memoryModule.EvalMemoryQueryRequestSchema.parse(base))).entryCount, 0);
    } finally {
        harness.close();
    }
});

void test('eval graph capture retains exact edge payload and marks bounded neighbor enumeration incomplete', async () => {
    const node = {entity: 'Service', id: 'service', version: 1, system: EMPTY_MEMORY_ENTRY_SYSTEM,
        data: {key: 'service', summary: 'Current architecture'}, createdAt: '', updatedAt: ''};
    const source = {...node, entity: 'AgentRunSource', id: 'source', data: {key: 'run', summary: 'Source'}};
    const calls: Array<{entity: string; id: string; direction?: string; limit?: number}> = [];
    const memory = {list: async () => [node], neighbors: async (request: (typeof calls)[number]) => {
        calls.push(request);
        return [{relation: 'evidencedBy', direction: 'out', node: source, evidenceStatus: 'current',
            data: {contentDigest: 'sha256:' + 'a'.repeat(64)}}];
    }} as unknown as MemoryService;
    const service = new memoryModule.EvalMemoryService(memory,
        {byName: () => ({memory: {entities: ['Service']}})} as unknown as AgentConfigService,
        {memorySearchMaxResults: 25} as AppConfig);
    const request = memoryModule.EvalMemoryQueryRequestSchema.parse({
        principal: {userId: 'eval:graph:user', teamId: 'eval:graph:team'}, agentName: 'assistant',
        complete: true, includeRelations: true,
    });
    const result = await service.query(request);
    assert.deepEqual(calls, [{entity: 'Service', id: 'service', direction: 'out', limit: 25}]);
    assert.deepEqual(result.relations, [{from: {entity: 'Service', id: 'service'},
        to: {entity: 'AgentRunSource', id: 'source'}, relation: 'evidencedBy', evidenceStatus: 'current',
        data: {contentDigest: 'sha256:' + 'a'.repeat(64)}}]);
    assert.equal(result.relationsTruncated, false);
    const bounded = await service.query({...request, limit: 1});
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.relationsTruncated, true);
});

void test('ended eval evidence retains an automatic loser without changing current reads or agent authority', async (t) => {
    const fact = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Fact');
    assert.ok(fact);
    const harness = await createHarness(undefined, {entities: [fact], relations: [ABOUT_DESCRIPTOR]});
    t.after(harness.close);
    const principal = {userId: 'eval:ended:user', teamId: 'eval:ended:team'};
    const owner = context(principal);
    const claim = {entity: 'Fact', relations: [], attribute: 'storage-engine', subject: {kind: 'team'}} as const;
    const explicit = (await harness.memory.remember({candidates: [{...claim, ref: 'explicit',
        data: {statement: 'The team uses Redis.', tags: []}}]}, owner)).entries[0];
    assert.ok(explicit);
    const jobId = '06a5bff7-2d5f-43dd-92e8-5270ba205596';
    const automatic = (await harness.memory.rememberForFormation({candidates: [{...claim, ref: 'automatic',
        data: {statement: 'The team uses Valkey.', tags: []}}]}, {...owner, idempotencyKey: jobId},
    {jobId, maxImportance: 0.5, memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`})).entries[0];
    assert.ok(automatic);
    const agents = {byName: () => ({memory: {entities: ['Fact']}})} as unknown as AgentConfigService;
    const service = new memoryModule.EvalMemoryService(harness.memory, agents, harness.config);
    const base = {principal, agentName: 'assistant', entities: ['Fact'], limit: 25};
    const query = (extra: Record<string, unknown> = {}) => service.query(
        memoryModule.EvalMemoryQueryRequestSchema.parse({...base, ...extra}));
    const current = await query();
    const historical = await query({includeHistorical: true});
    const ended = await query({includeEnded: true});
    assert.deepEqual(current.entries.map((node) => (node as MemoryNode).id), [explicit.id]);
    assert.deepEqual(historical.entries.map((node) => (node as MemoryNode).id), [explicit.id]);
    assert.equal(ended.temporalMode, 'includeEnded');
    assert.equal(ended.historicalValidAt, undefined);
    assert.equal(ended.truncated, false);
    assert.equal(ended.entryCount, 2);
    const loser = (ended.entries as MemoryNode[]).find(({id}) => id === automatic.id);
    assert.ok(loser);
    assert.equal(loser.system.sourceKind, 'formation_auto');
    assert.equal(loser.system.supersededBy, explicit.id);
    assert.equal(loser.system.lifecycleState, 'superseded');
    assert.ok(loser.system.validTo);
    assert.deepEqual((await query({includeEnded: true, complete: true})).entries, ended.entries);
    assert.equal((await query({includeEnded: true, limit: 1})).truncated, true);
    assert.equal((await query({includeEnded: true, principal: {...principal, teamId: 'eval:other:team'}})).entryCount, 0);
    const deniedPolicies: Array<[AgentMemoryPolicy, typeof MemoryAccessDeniedError | typeof MemoryRequestError]> = [
        [{...FULL_ACCESS_POLICY, read: false}, MemoryAccessDeniedError],
        [{...FULL_ACCESS_POLICY, entities: ['Note']}, MemoryRequestError],
    ];
    for (const [policy, error] of deniedPolicies) {
        const restricted = new memoryModule.EvalMemoryService(harness.withPolicy(policy), agents, harness.config);
        await assert.rejects(restricted.query(memoryModule.EvalMemoryQueryRequestSchema.parse({...base, includeEnded: true})),
            error);
    }
    await assert.rejects(query({includeEnded: true, agentName: 'unconfigured-agent'}), MemoryAccessDeniedError);
    await assert.rejects(harness.memory.list({entities: ['Fact'], temporalMode: 'includeEnded',
        validAt: new Date().toISOString()}, owner), MemoryRequestError);
    await assert.rejects(harness.memory.list({entities: ['Fact'], temporalMode: 'includeEnded', asOf: 'checkpoint'}, owner),
        MemoryRequestError);
    assert.deepEqual(await query(), current, 'the evidence query must not change current reads');
    const {store} = await harness.graph.requireForTeam(principal.teamId);
    await store.nodes.Fact.update(automatic.id, {[MEMORY_RETRACTED_PROPERTY]: true});
    assert.equal((await query({includeEnded: true})).entryCount, 1, 'retractions are not readable evidence');
    await store.nodes.Fact.delete(explicit.id);
    assert.equal((await query({includeEnded: true})).entryCount, 0, 'tombstones are not readable evidence');
});

void test('ended request schema rejects mixed temporal views, current-only relations and non-eval principals', () => {
    const base = {principal: {userId: 'eval:ended:user', teamId: 'eval:ended:team'},
        agentName: 'assistant', includeEnded: true};
    for (const extra of [{includeHistorical: true}, {includeRelations: true},
        {principal: {...base.principal, userId: 'production-user'}},
        {principal: {...base.principal, teamId: 'production-team'}}]) {
        assert.throws(() => memoryModule.EvalMemoryQueryRequestSchema.parse({...base, ...extra}));
    }
});
