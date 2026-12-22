import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MemoryAccessDeniedError, MemoryRequestError} from '../../../src/features/memory/memory.contracts';
import {MemoryRecallInputSchema, MemoryRememberInputSchema, MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import type {MemoryRememberPrecondition} from '../../../src/features/memory/memory-remember-precondition';
import {createHarness} from './memory-harness';

const Counter = defineEntity({id: 'sprout://entities/eval-counter', name: 'Counter', description: 'A natural-key counter.',
    schema: z.object({key: z.string().min(1), value: z.number().int()}).strict(), identity: ['key'], searchable: ['key']});
const when = '2026-09-15T10:00:00.000Z';

function writer(id: string, teamId = 'T1'): McpToolContext {
    return {origin: {kind: 'workflow', workflowName: 'counter', runId: id, stepId: 'remember'},
        teamId, userId: 'U1', idempotencyKey: id};
}

function request(value: number, expected: MemoryRememberPrecondition['expected'], observedAt = when) {
    return MemoryRememberInputSchema.parse({candidates: [{ref: 'counter', entity: 'Counter', data: {key: 'counter', value}}],
        preconditions: [{ref: 'counter', expected}], intent: {trustTier: 'asserted', volatility: 'stable', observedAt}});
}

void test('simultaneous absent writes create once and replay the losing conflict without touching the winner', async () => {
    const harness = await createHarness(undefined, {entities: [Counter]});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const attempts = [request(1, null), request(2, null)];
        const results = await Promise.all(attempts.map((input, index) => tools.remember(input, writer(`create-${index}`))));
        const winner = results.find((result) => result.conflict === undefined);
        const loserIndex = results.findIndex((result) => result.conflict !== undefined);
        assert.ok(winner);
        assert.notEqual(loserIndex, -1);
        assert.equal(winner.entries.length, 1);
        assert.equal(winner.entries[0].system.trustTier, 'observed');
        assert.deepEqual(results[loserIndex].conflict, {ref: 'counter'});
        assert.deepEqual(results[loserIndex].entries, []);
        assert.deepEqual(results[loserIndex].relations, []);
        const replay = await tools.remember(attempts[loserIndex], writer(`create-${loserIndex}`));
        assert.deepEqual(replay, results[loserIndex]);
        const entries = await harness.memory.listForWorkflow({entities: ['Counter']}, writer('read'));
        assert.equal(entries.length, 1);
        assert.equal(entries[0].id, winner.entries[0].id);
        assert.equal(entries[0].version, winner.entries[0].version);
    } finally { harness.close(); }
});

void test('two updates of a recalled version conflict and a fresh recall permits the exact second increment', async () => {
    const harness = await createHarness(undefined, {entities: [Counter], config: {memoryAccessStampEnabled: false}});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        await tools.remember(request(1, null), writer('seed'));
        const recall = () => tools.recall(MemoryRecallInputSchema.parse({query: 'counter', entities: ['Counter'],
            filter: {key: 'counter'}, includeRelations: false, limit: 1}), writer('read'));
        const previous = (await recall()).hits[0];
        assert.ok(previous);
        const expected = {id: previous.id, version: previous.version};
        const results = await Promise.all([
            tools.remember(request(2, expected), writer('update-a')),
            tools.remember(request(2, expected), writer('update-b')),
        ]);
        assert.equal(results.filter((result) => result.conflict === undefined).length, 1);
        assert.equal(results.filter((result) => result.conflict !== undefined).length, 1);
        const current = (await recall()).hits[0];
        assert.equal(current.data.value, 2);
        const retry = await tools.remember(request(3, {id: current.id, version: current.version}), writer('retry'));
        assert.equal(retry.conflict, undefined);
        assert.equal(retry.entries[0].data.value, 3);
        assert.equal(retry.entries[0].id, previous.id);
    } finally { harness.close(); }
});

void test('a conflicting later candidate rolls back earlier candidates and a missing expected entry is not created', async () => {
    const harness = await createHarness(undefined, {entities: [Counter]});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        await tools.remember(request(1, null), writer('seed'));
        const conflict = await tools.remember(MemoryRememberInputSchema.parse({
            candidates: [{ref: 'first', entity: 'Counter', data: {key: 'new-counter', value: 1}},
                {ref: 'second', entity: 'Counter', data: {key: 'counter', value: 99}}],
            preconditions: [{ref: 'first', expected: null}, {ref: 'second', expected: null}],
        }), writer('atomic'));
        assert.deepEqual(conflict.conflict, {ref: 'second'});
        assert.deepEqual(conflict.entries, []);
        const missing = await tools.remember(MemoryRememberInputSchema.parse({
            candidates: [{ref: 'counter', entity: 'Counter', data: {key: 'missing-counter', value: 1}}],
            preconditions: [{ref: 'counter', expected: {id: 'missing-entry', version: 1}}],
        }), writer('missing'));
        assert.deepEqual(missing.conflict, {ref: 'counter'});
        const entries = await harness.memory.listForWorkflow({entities: ['Counter']}, writer('read'));
        assert.deepEqual(entries.map(({data}) => data), [{key: 'counter', value: 1}]);
    } finally { harness.close(); }
});

void test('CAS preserves projection stale-observation policy, source ownership and team boundaries', async () => {
    const harness = await createHarness(undefined, {entities: [Counter]});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const seed = await harness.memory.rememberForProjection(request(2, null, '2026-09-15T11:00:00.000Z'), writer('seed'));
        const entry = seed.entries[0];
        const stale = await harness.memory.rememberForProjection(request(1, {id: entry.id, version: entry.version}), writer('stale'));
        assert.equal(stale.conflict, undefined);
        assert.equal(stale.entries[0].action, 'found');
        assert.equal(stale.entries[0].data.value, 2);
        const otherTeam = await tools.remember(request(99, {id: entry.id, version: entry.version}), writer('other-team', 'T2'));
        assert.deepEqual(otherTeam.conflict, {ref: 'counter'});
        assert.deepEqual(await harness.memory.listForWorkflow({entities: ['Counter']}, writer('other-read', 'T2')), []);

        const explicit = await tools.remember(MemoryRememberInputSchema.parse({
            candidates: [{ref: 'counter', entity: 'Counter', data: {key: 'explicit', value: 1}}],
        }), {teamId: 'T1', userId: 'U1', agentName: 'assistant', origin: {kind: 'agent', agentName: 'assistant'}});
        await assert.rejects(harness.memory.rememberForProjection(MemoryRememberInputSchema.parse({
            candidates: [{ref: 'counter', entity: 'Counter', data: {key: 'explicit', value: 2}}],
            preconditions: [{ref: 'counter', expected: {id: explicit.entries[0].id, version: explicit.entries[0].version}}],
        }), writer('foreign-source')), MemoryAccessDeniedError);
    } finally { harness.close(); }
});

void test('preconditions reject unknown refs, repeated refs and entities without a natural key', async () => {
    const harness = await createHarness();
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const candidates = [{ref: 'note', entity: 'Note', data: {text: 'A note'}}];
        assert.equal(MemoryRememberInputSchema.safeParse({candidates,
            preconditions: [{ref: 'note', expected: null}, {ref: 'note', expected: null}]}).success, false);
        for (const ref of ['missing', 'note']) {
            await assert.rejects(tools.remember(MemoryRememberInputSchema.parse({candidates,
                preconditions: [{ref, expected: null}]}), writer(`invalid-${ref}`)), MemoryRequestError);
        }
    } finally { harness.close(); }
});

void test('default recall stamping consumes one CAS retry but a debounced fresh read preserves payload-version consistency', async () => {
    const harness = await createHarness(undefined, {entities: [Counter]});
    try {
        assert.equal(harness.config.memoryAccessStampEnabled, true);
        assert.ok(harness.config.memoryAccessStampIntervalMs > 0);
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const seed = await tools.remember(request(1, null), writer('stamp-seed'));
        const recall = () => tools.recall(MemoryRecallInputSchema.parse({query: 'counter', entities: ['Counter'],
            filter: {key: 'counter'}, includeRelations: false, limit: 1}), writer('stamp-read'));
        const first = (await recall()).hits[0];
        const afterStamp = (await harness.memory.listForWorkflow({entities: ['Counter']}, writer('stamp-peek')))[0];
        assert.equal(first.version, seed.entries[0].version);
        assert.ok(afterStamp.version > first.version);
        const firstRequest = request(Number(first.data.value) + 1, {id: first.id, version: first.version});
        const conflict = await tools.remember(firstRequest, writer('stamp-first-write'));
        assert.deepEqual(conflict.conflict, {ref: 'counter'});

        const fresh = (await recall()).hits[0];
        const afterDebounce = (await harness.memory.listForWorkflow({entities: ['Counter']}, writer('stamp-second-peek')))[0];
        assert.equal(fresh.version, afterStamp.version);
        assert.equal(afterDebounce.version, fresh.version);
        assert.deepEqual(fresh.data, afterDebounce.data);
        const saved = await tools.remember(request(Number(fresh.data.value) + 1, {id: fresh.id, version: fresh.version}),
            writer('stamp-fresh-write'));
        assert.equal(saved.conflict, undefined);
        assert.equal(saved.entries[0].data.value, 2);
        assert.equal(saved.entries[0].id, seed.entries[0].id);
        assert.deepEqual(await tools.remember(firstRequest, writer('stamp-first-write')), conflict);
    } finally { harness.close(); }
});
