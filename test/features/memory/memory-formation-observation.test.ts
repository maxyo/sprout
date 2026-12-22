import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {MemoryCandidateBatchEnvelopeSchema} from '../../../src/features/memory/memory-candidate';
import {normalizeAndFilterMemoryCandidates} from '../../../src/features/memory/formation/memory-formation-candidates';
import {MemoryRequestError} from '../../../src/features/memory/memory.contracts';
import type {CompiledMemoryCandidateContract} from '../../../src/features/memory/memory-candidate-compiler';
import {createHarness, context, FULL_ACCESS_POLICY} from './memory-harness';

const contract: CompiledMemoryCandidateContract = {
    memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
    schema: MemoryCandidateBatchEnvelopeSchema, jsonSchema: {},
    parse: (input: unknown) => MemoryCandidateBatchEnvelopeSchema.parse(input),
};

void test('current observations expire from actual reads while dated historical observations remain', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        config: {memoryRetentionLiveObservationTtlMs: 60_000},
    });
    t.after(harness.close);
    const jobId = randomUUID();
    const observedAt = new Date(Date.now() - 120_000).toISOString();
    const result = await harness.memory.rememberForFormation({
        candidates: [{ref: 'live', entity: 'Note', data: {title: 'Current queue', body: 'Three queued jobs'},
            relations: [], observation: 'current'},
        {ref: 'history', entity: 'Note', data: {title: 'Dated queue measurement', body: 'Three jobs in a past snapshot'},
            relations: [], observation: 'historical'}],
        intent: {observedAt},
    }, context({idempotencyKey: jobId, agentName: 'memory-curator'}), {
        jobId, maxImportance: 0.5, memoryDefinitionDigest: contract.memoryDefinitionDigest,
    });
    assert.equal(result.entries[0]?.system.volatility, 'live');
    assert.equal(result.entries[1]?.system.volatility, 'stable');
    const visible = await harness.memory.list({entities: ['Note']}, context());
    assert.deepEqual(visible.map((entry) => entry.data.title), ['Dated queue measurement']);
    const live = result.entries[0];
    assert.ok(live);
    assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [live.id]}, context()), []);
});

void test('a mutable formation claim cannot become timeless when its source clock is missing', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const jobId = randomUUID();
    await assert.rejects(harness.memory.rememberForFormation({candidates: [{
        ref: 'live', entity: 'Note', data: {title: 'Queue', body: 'Queue is empty'},
        relations: [], observation: 'current',
    }]}, context({idempotencyKey: jobId, agentName: 'memory-curator'}), {
        jobId, maxImportance: 0.5, memoryDefinitionDigest: contract.memoryDefinitionDigest,
    }), (error: unknown) => error instanceof MemoryRequestError);
    assert.deepEqual(await harness.memory.list({entities: ['Note']}, context()), []);
});

void test('self-recalled statements do not create a fresh team claim or surviving references', () => {
    const result = normalizeAndFilterMemoryCandidates(contract, {candidates: [{
        ref: 'retelling', entity: 'Note', data: {title: 'Recalled preference', body: 'A scoped old preference'},
        observation: 'recalled', subject: {kind: 'team'}, relations: [],
    }, {
        ref: 'new', entity: 'Note', data: {title: 'New fact', body: 'A new independent observation'},
        relations: [{relation: 'relatesTo', direction: 'out', target: {candidateRef: 'retelling'}}],
    }]}, []);
    assert.equal(result.droppedCandidateCount, 1);
    assert.deepEqual(result.batch.candidates.map(({ref, relations}) => ({ref, relations})), [{ref: 'new', relations: []}]);
});

void test('current_user is bound to the cited author rather than the final speaker of a shared conversation', () => {
    const registry = {version: 1 as const, entries: [1, 2].map((index) => ({
        kind: 'message' as const, ref: `source:m${index}`, sourceType: 'slack', sessionId: 'thread',
        messageId: `message-${index}`, sessionNumber: 1, messageNumber: index, role: 'user' as const,
        contentDigest: `sha256:${'a'.repeat(64)}`,
        author: {ref: `subject:a${index}`, platform: 'slack', externalId: `author-${index}`},
    }))};
    const candidate = {ref: 'preference', entity: 'Preference', data: {statement: 'Prefers concise answers'},
        subject: {kind: 'refs', refs: ['current_user']}, relations: [], evidenceRefs: ['source:m1']};
    const result = normalizeAndFilterMemoryCandidates(contract, {candidates: [candidate]}, [], registry,
        new Set(['source:m1', 'source:m2']));
    assert.deepEqual(result.batch.candidates[0]?.subject, {kind: 'refs', refs: ['subject:a1']});
    const ambiguous = normalizeAndFilterMemoryCandidates(contract, {candidates: [{
        ...candidate, evidenceRefs: ['source:m1', 'source:m2'],
    }]}, [], registry, new Set(['source:m1', 'source:m2']));
    assert.equal(ambiguous.batch.candidates.length, 0);
});
