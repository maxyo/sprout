import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutEntity, SproutRelation} from '@sprout/sdk';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    MEMORY_CLAIM_ATTRIBUTE_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {
    canonicalClaimSlotDigest,
    canonicalClaimSubjectDigest,
} from '../../../src/features/memory/memory-canonical-keys';
import {MEMORY_TOMBSTONE_KIND} from '../../../src/features/memory/memory-tombstone';
import {MemoryRequestError} from '../../../src/features/memory/memory.contracts';
import type {
    MemoryFormationExpectedNode,
    MemoryService,
} from '../../../src/features/memory/memory.service';
import {memoryFormationEntryStateDigest} from '../../../src/features/memory/formation/memory-formation-publication';
import {context, createHarness, FULL_ACCESS_POLICY} from './memory-harness';

const OWNER = context({teamId: 'T1', userId: 'U1'});

function requireKnowledgeEntity(name: string): SproutEntity {
    const descriptor = KNOWLEDGE_ENTITIES.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `knowledge entity ${name} is missing`);
    return descriptor;
}

function requireKnowledgeRelation(name: string): SproutRelation {
    const descriptor = KNOWLEDGE_RELATIONS.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `knowledge relation ${name} is missing`);
    return descriptor;
}

const FACT = requireKnowledgeEntity('Fact');
const DECISION = requireKnowledgeEntity('Decision');
const ABOUT = requireKnowledgeRelation('about');
const CONTRADICTS = requireKnowledgeRelation('contradicts');

const CLAIM_RELATIONS = [ABOUT, CONTRADICTS] as const;

function fact(ref: string, statement: string, attribute = 'runtime') {
    return {
        ref,
        entity: 'Fact',
        data: {statement, tags: []},
        relations: [],
        attribute,
        subject: {kind: 'team'},
    } as const;
}

function permutations<T>(values: readonly T[]): T[][] {
    if (values.length <= 1) return [[...values]];
    return values.flatMap((value, index) => permutations([
        ...values.slice(0, index),
        ...values.slice(index + 1),
    ]).map((tail) => [value, ...tail]));
}

function formationContext(jobId: string): McpToolContext {
    return context({
        origin: {kind: 'agent', agentName: 'memory-curator'},
        agentName: 'memory-curator',
        teamId: 'T1',
        userId: 'U1',
        scopeId: 'slack:C1:thread-1',
        idempotencyKey: jobId,
    });
}

function workflowContext(runId: string, stepId: string): McpToolContext {
    return context({
        origin: {kind: 'workflow', workflowName: 'memory-test', runId, stepId},
        teamId: 'T1',
        userId: 'U1',
    });
}

function provenance(jobId: string) {
    return {
        jobId,
        maxImportance: 0.5,
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
    };
}

async function expectedNode(
    memory: MemoryService,
    ref: Readonly<{entity: string; id: string}>,
): Promise<MemoryFormationExpectedNode> {
    const snapshots = await memory.listForFormationSnapshots(
        {entities: [ref.entity], limit: 100},
        formationContext('snapshot'),
    );
    const snapshot = snapshots.find(({entry}) => entry.id === ref.id);
    assert.ok(snapshot);
    return {
        entity: snapshot.entry.entity,
        id: snapshot.entry.id,
        expectedVersion: snapshot.revision,
        expectedStateDigest: memoryFormationEntryStateDigest(snapshot.entry),
    };
}

void test('claim writes require both a concrete subject and a stable attribute', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    await assert.rejects(
        harness.memory.remember({
            candidates: [{
                ref: 'missing-subject',
                entity: 'Fact',
                data: {statement: 'Sprout uses Node 22.', tags: []},
                relations: [],
                attribute: 'runtime',
            }],
        }, OWNER),
        MemoryRequestError,
    );
    await assert.rejects(
        harness.memory.remember({
            candidates: [{
                ref: 'missing-attribute',
                entity: 'Fact',
                data: {statement: 'Sprout uses Node 22.', tags: []},
                relations: [],
                subject: {kind: 'team'},
            }],
        }, OWNER),
        MemoryRequestError,
    );

    assert.deepEqual(await harness.store.nodes.Fact.find(), []);
    assert.deepEqual(await harness.store.nodes.Team.find(), []);
});

void test('claim subject about edges are engine-owned at the candidate boundary', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const forgedCandidateRelation = {
        relation: 'about',
        direction: 'in',
        target: {candidateRef: 'claim'},
        data: {status: 'asserted', reason: 'forged subject'},
    } as const;
    await assert.rejects(
        harness.memory.remember({
            candidates: [
                fact('claim', 'Sprout uses SQLite.', 'database'),
                {
                    ref: 'carrier',
                    entity: 'Note',
                    data: {title: 'Carrier', body: 'Attempts to rewire a claim.', tags: []},
                    relations: [forgedCandidateRelation],
                },
            ],
        }, OWNER),
        (error: unknown) => error instanceof MemoryRequestError
            && /Relation "about" from claim entity "Fact" is engine-owned/u.test(error.message),
    );
    assert.deepEqual(await harness.store.nodes.Fact.find(), []);
    assert.deepEqual(await harness.store.nodes.Note.find(), []);
    assert.deepEqual(await harness.store.nodes.Team.find(), []);

    const claim = (await harness.memory.remember({
        candidates: [fact('real-claim', 'Sprout uses SQLite.', 'database')],
    }, OWNER)).entries[0];
    assert.ok(claim);
    const mechanicalAbout = await harness.store.edges.about.findFrom({
        kind: claim.entity,
        id: claim.id,
    });
    assert.equal(mechanicalAbout.length, 1);
    assert.equal(mechanicalAbout[0]?.toKind, 'Team');

    await assert.rejects(
        harness.memory.remember({
            candidates: [{
                ref: 'carrier-existing-target',
                entity: 'Note',
                data: {title: 'Carrier', body: 'Attempts to rewire a claim.', tags: []},
                relations: [{
                    relation: 'about',
                    direction: 'in',
                    target: {entity: 'Fact', id: claim.id},
                    data: {status: 'asserted', reason: 'forged subject'},
                }],
            }],
        }, OWNER),
        (error: unknown) => error instanceof MemoryRequestError
            && /Relation "about" from claim entity "Fact" is engine-owned/u.test(error.message),
    );
    assert.deepEqual(await harness.store.nodes.Note.find(), []);
    assert.deepEqual(
        await harness.store.edges.about.findFrom({kind: claim.entity, id: claim.id}),
        mechanicalAbout,
    );
});

void test('a second memory_remember cannot replace a live explicit claim', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const first = await harness.memory.remember({
        candidates: [fact('node-20', 'Sprout runs on Node 20.')],
    }, OWNER);
    const second = await harness.memory.remember({
        candidates: [fact('node-22', 'Sprout runs on Node 22.')],
    }, OWNER);
    const explicitEntry = first.entries[0];
    const rejectedEntry = second.entries[0];
    assert.ok(explicitEntry);
    assert.ok(rejectedEntry);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [explicitEntry.id],
    );
    const retired = await harness.store.nodes.Fact.getById(
        rejectedEntry.id,
        {temporalMode: 'includeEnded'},
    );
    assert.equal(retired?.[MEMORY_SUPERSEDED_BY_PROPERTY], explicitEntry.id);
    assert.equal(
        retired?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
        (await harness.store.nodes.Fact.getById(explicitEntry.id))
            ?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
    );
    const edges = await harness.store.edges.supersedes.findFrom({
        kind: 'Fact',
        id: explicitEntry.id,
    });
    assert.deepEqual(edges.map(({toKind, toId}) => [toKind, toId]), [
        ['Fact', rejectedEntry.id],
    ]);
    assert.equal(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: rejectedEntry.id},
        {kind: 'Fact', id: explicitEntry.id},
    ), undefined, 'same-kind disagreement is represented only by supersession');
});

void test('the canonical Team root has one slot across team and resolved-ref subjects', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const first = (await harness.memory.remember({
        candidates: [fact('team-subject', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(first);
    const teamRoot = (await harness.store.nodes.Team.find()).at(0);
    assert.ok(teamRoot);

    const second = (await harness.memory.remember({
        candidates: [{
            ...fact('team-ref-subject', 'Sprout runs on Node 22.'),
            subject: {
                kind: 'refs',
                refs: [{entity: 'Team', id: teamRoot.id}],
            },
        }],
    }, OWNER)).entries[0];
    assert.ok(second);

    const storedFirst = await harness.store.nodes.Fact.getById(first.id);
    const storedSecond = await harness.store.nodes.Fact.getById(
        second.id,
        {temporalMode: 'includeEnded'},
    );
    assert.equal(
        storedSecond?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
        storedFirst?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
    );
    assert.equal(storedSecond?.[MEMORY_SUPERSEDED_BY_PROPERTY], first.id);
    assert.deepEqual(
        (await harness.store.nodes.Fact.find()).map(({id}) => id),
        [first.id],
    );
});

void test('a repeated rejected explicit claim converges on its ended audit row', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const winner = (await harness.memory.remember({
        candidates: [fact('winner', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(winner);
    const firstAttempt = (await harness.memory.remember({
        candidates: [fact('first-attempt', 'Sprout runs on Node 22.')],
    }, OWNER)).entries[0];
    assert.ok(firstAttempt);
    const beforeReplay = await harness.store.nodes.Fact.getById(
        firstAttempt.id,
        {temporalMode: 'includeEnded'},
    );

    const replay = (await harness.memory.remember({
        candidates: [fact('second-attempt', 'Sprout runs on Node 22.')],
    }, OWNER)).entries[0];
    assert.ok(replay);

    assert.equal(replay.action, 'found');
    assert.equal(replay.id, firstAttempt.id);
    assert.deepEqual(
        await harness.store.nodes.Fact.getById(
            firstAttempt.id,
            {temporalMode: 'includeEnded'},
        ),
        beforeReplay,
    );
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [winner.id],
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            firstAttempt.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        winner.id,
    );
});

void test('an idempotent retry returns the same superseded claim audit row', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const winner = (await harness.memory.remember({
        candidates: [fact('winner', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(winner);
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'claim-slot-rejected-retry',
    });
    const request = {
        candidates: [fact('attempt', 'Sprout runs on Node 22.')],
    } as const;

    const firstAttempt = (await harness.memory.remember(request, retryContext)).entries[0];
    const replay = (await harness.memory.remember(request, retryContext)).entries[0];
    assert.ok(firstAttempt);
    assert.ok(replay);

    assert.equal(replay.action, firstAttempt.action);
    assert.equal(replay.id, firstAttempt.id);
    assert.equal(replay.system.lifecycleState, 'superseded');
    assert.equal(replay.system.supersededBy, winner.id);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [winner.id],
    );
});

void test('memory_correct is the explicit path that replaces a live explicit claim', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const original = (await harness.memory.remember({
        candidates: [fact('node-20', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(original);

    const corrected = await harness.memory.correct({
        entity: original.entity,
        id: original.id,
        expectedVersion: original.version,
        data: {statement: 'Sprout runs on Node 22.'},
        reason: 'changed',
    }, OWNER);

    assert.notEqual(corrected.entry.id, original.id);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [corrected.entry.id],
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            original.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        corrected.entry.id,
    );
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: corrected.entry.id},
        {kind: 'Fact', id: original.id},
    ));
});

void test('memory_correct wins and heals a legacy slot with multiple explicit values', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const original = (await harness.memory.remember({
        candidates: [fact('original', 'Sprout runs on Node 20.')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(original);
    const storedOriginal = await harness.store.nodes.Fact.getById(original.id);
    const slotDigest = storedOriginal?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    assert.equal(typeof slotDigest, 'string');
    const legacyCompetitor = await harness.store.nodes.Fact.create({
        statement: 'Sprout runs on Node 21.',
        tags: [],
        [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: 'runtime',
        [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
        [MEMORY_OBSERVED_AT_PROPERTY]: '2026-08-15T10:00:00.000Z',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
    });

    const corrected = await harness.memory.correct({
        entity: original.entity,
        id: original.id,
        expectedVersion: original.version,
        data: {statement: 'Sprout runs on Node 22.'},
        reason: 'changed',
    }, OWNER);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [corrected.entry.id],
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            original.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        corrected.entry.id,
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            legacyCompetitor.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        corrected.entry.id,
    );
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: corrected.entry.id},
        {kind: 'Fact', id: legacyCompetitor.id},
    ));
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: corrected.entry.id},
        {kind: 'Fact', id: original.id},
    ));
});

void test('memory_correct retargets the original when its payload converges on a live value', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const original = (await harness.memory.remember({
        candidates: [fact('original', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(original);
    const storedOriginal = await harness.store.nodes.Fact.getById(original.id);
    const slotDigest = storedOriginal?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    assert.equal(typeof slotDigest, 'string');
    const existingCorrection = await harness.store.nodes.Fact.create({
        statement: 'Sprout runs on Node 22.',
        tags: [],
        [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: 'runtime',
        [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
    });

    const corrected = await harness.memory.correct({
        entity: original.entity,
        id: original.id,
        expectedVersion: original.version,
        data: {statement: 'Sprout runs on Node 22.'},
        reason: 'changed',
    }, OWNER);

    assert.equal(corrected.entry.id, existingCorrection.id);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [existingCorrection.id],
    );
    const retiredOriginal = await harness.store.nodes.Fact.getById(
        original.id,
        {temporalMode: 'includeEnded'},
    );
    assert.equal(retiredOriginal?.[MEMORY_SUPERSEDED_BY_PROPERTY], existingCorrection.id);
    assert.ok(await harness.store.nodes.Fact.getById(
        retiredOriginal?.[MEMORY_SUPERSEDED_BY_PROPERTY] ?? '',
        {temporalMode: 'includeEnded'},
    ));
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: existingCorrection.id},
        {kind: 'Fact', id: original.id},
    ));
});

void test('concurrent memory_remember cannot outlive memory_correct in one slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const original = (await harness.memory.remember({
        candidates: [fact('original', 'Sprout runs on Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(original);

    const [attempt, corrected] = await Promise.all([
        harness.memory.remember({
            candidates: [fact('attempt', 'Sprout runs on Node 21.')],
        }, OWNER),
        harness.memory.correct({
            entity: original.entity,
            id: original.id,
            expectedVersion: original.version,
            data: {statement: 'Sprout runs on Node 22.'},
            reason: 'changed',
        }, OWNER),
    ]);
    const attemptedEntry = attempt.entries[0];
    assert.ok(attemptedEntry);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [corrected.entry.id],
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            original.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        corrected.entry.id,
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            attemptedEntry.id,
            {temporalMode: 'includeEnded'},
        ))?.meta.validTo === undefined,
        false,
    );
});

void test('formation resolves aggregate and increment semantics into one numeric scalar slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const aggregate = (
        value: number,
        statement: string,
        ref: string,
    ) => ({
        ...fact(ref, statement, 'flaky-test-count'),
        scalar: {operation: 'aggregate' as const, value, unit: 'count'},
    });

    const firstJob = '31000000-0000-4000-8000-000000000001';
    const first = await harness.memory.rememberForFormation({
        candidates: [aggregate(12, 'There are 12 flaky tests.', 'total-12')],
    }, formationContext(firstJob), provenance(firstJob));
    const firstEntry = first.entries[0];
    assert.ok(firstEntry);

    const secondJob = '31000000-0000-4000-8000-000000000002';
    const second = await harness.memory.rememberForFormation({
        candidates: [aggregate(15, 'Теперь всего 15 flaky tests.', 'total-15')],
        targets: {
            'total-15': {
                ...await expectedNode(harness.memory, firstEntry),
                reason: 'changed',
            },
        },
    }, formationContext(secondJob), provenance(secondJob));
    const secondEntry = second.entries[0];
    assert.ok(secondEntry);
    assert.deepEqual(secondEntry.system.normalizedScalar, {value: 15, unit: 'count'});

    const incrementJob = '31000000-0000-4000-8000-000000000003';
    const increment = await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('plus-three', 'Появилось ещё 3 flaky tests.', 'flaky-test-count'),
            scalar: {operation: 'increment', value: 3, unit: 'count'},
        }],
        targets: {
            'plus-three': {
                ...await expectedNode(harness.memory, secondEntry),
                reason: 'changed',
            },
        },
    }, formationContext(incrementJob), provenance(incrementJob));
    const current = increment.entries[0];
    assert.ok(current);
    assert.deepEqual(current.system.normalizedScalar, {value: 18, unit: 'count'});
    assert.equal(current.data.statement, 'Появилось ещё 3 flaky tests.');

    const equivalentJob = '31000000-0000-4000-8000-000000000004';
    const equivalent = await harness.memory.rememberForFormation({
        candidates: [aggregate(18, 'There are now 18 flaky tests in total.', 'total-18')],
    }, formationContext(equivalentJob), provenance(equivalentJob));
    assert.equal(equivalent.entries[0]?.action, 'found');
    assert.equal(equivalent.entries[0]?.id, current.id);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [current.id],
    );
});

void test('formation can replace an aggregate under a renamed claim slot atomically with other observations', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const baseJob = '33000000-0000-4000-8000-000000000001';
    const base = (await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('old-total', 'There are 6 transaction callbacks.', 'transaction-count'),
            scalar: {operation: 'aggregate', value: 6, unit: 'count'},
        }],
    }, formationContext(baseJob), provenance(baseJob))).entries[0];
    assert.ok(base);

    const updateJob = '33000000-0000-4000-8000-000000000002';
    const update = await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('new-total', 'There are 8 database transaction callbacks.', 'database-transaction-count'),
            scalar: {operation: 'aggregate', value: 8, unit: 'count'},
        }, fact('issue-status', 'The issue is complete.', 'issue-status')],
        targets: {
            'new-total': {
                ...await expectedNode(harness.memory, base),
                reason: 'changed',
            },
        },
    }, formationContext(updateJob), provenance(updateJob));

    assert.equal(update.entries.length, 2);
    const aggregate = update.entries.find((entry) => entry.data.statement === 'There are 8 database transaction callbacks.');
    assert.ok(aggregate);
    assert.deepEqual(aggregate.system.normalizedScalar, {value: 8, unit: 'count'});
    const current = await harness.memory.list({entities: ['Fact']}, OWNER);
    assert.equal(current.length, 2);
    assert.equal(current.some((entry) => entry.id === base.id), false);
    assert.equal(current.some((entry) => entry.data.statement === 'The issue is complete.'), true);
});

void test('formation cannot borrow an increment base from another claim slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const baseJob = '32000000-0000-4000-8000-000000000001';
    const base = (await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('retry-total', 'There are 5 retries.', 'retry-count'),
            scalar: {operation: 'aggregate', value: 5, unit: 'count'},
        }],
    }, formationContext(baseJob), provenance(baseJob))).entries[0];
    assert.ok(base);

    const wrongSlotJob = '32000000-0000-4000-8000-000000000002';
    await assert.rejects(
        harness.memory.rememberForFormation({
            candidates: [{
                ...fact('flaky-delta', 'Three more flaky tests appeared.', 'flaky-test-count'),
                scalar: {operation: 'increment', value: 3, unit: 'count'},
            }],
            targets: {
                'flaky-delta': {
                    ...await expectedNode(harness.memory, base),
                    reason: 'changed',
                },
            },
        }, formationContext(wrongSlotJob), provenance(wrongSlotJob)),
        /targets an incompatible claim slot/u,
    );

    const current = await harness.memory.list({entities: ['Fact']}, OWNER);
    assert.equal(current.length, 1);
    assert.equal(current[0]?.id, base.id);
    assert.deepEqual(current[0]?.system.normalizedScalar, {value: 5, unit: 'count'});
});

void test('different claim kinds in one slot choose one live value and retain the conflict marker', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT, DECISION],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const first = await harness.memory.remember({
        candidates: [fact('old-runtime', 'Sprout uses Node 20.')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER);
    const conflicting = await harness.memory.remember({
        candidates: [{
            ref: 'runtime-decision',
            entity: 'Decision',
            data: {
                statement: 'Sprout uses Node 22.',
                rationale: 'Node 20 reached end of support.',
                alternatives: [],
                tags: [],
            },
            relations: [],
            attribute: 'runtime',
            subject: {kind: 'team'},
        }],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER);
    const oldEntry = first.entries[0];
    const conflictingEntry = conflicting.entries[0];
    assert.ok(oldEntry);
    assert.ok(conflictingEntry);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact', 'Decision']}, OWNER))
            .map(({entity, id}) => ({entity, id})),
        [{entity: 'Fact', id: oldEntry.id}],
    );
    assert.equal(
        (await harness.store.nodes.Decision.getById(
            conflictingEntry.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        oldEntry.id,
    );
    assert.ok(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: oldEntry.id},
        {kind: 'Decision', id: conflictingEntry.id},
    ), 'cross-kind scalar conflict must be represented in the graph');
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: oldEntry.id},
        {kind: 'Decision', id: conflictingEntry.id},
    ));

    const recalled = await harness.memory.recall({
        anchor: {entity: 'Fact', id: oldEntry.id},
    }, OWNER);
    assert.deepEqual(recalled.lifecycleMarkers, [{
        entry: {entity: 'Fact', id: oldEntry.id},
        state: 'contradicted',
    }]);
});

void test('claim-slot arbitration crosses disjoint agent entity allowlists', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT, DECISION],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const factWriter = harness.withPolicy({
        read: true,
        write: true,
        forget: false,
        maxImportance: 1,
        entities: ['Fact', 'Team'],
    });
    const decisionWriter = harness.withPolicy({
        read: true,
        write: true,
        forget: false,
        maxImportance: 1,
        entities: ['Decision', 'Team'],
    });

    const oldFact = (await factWriter.remember({
        candidates: [fact('fact-runtime', 'Sprout uses Node 20.')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(oldFact);
    const decisionRequest = {
        candidates: [{
            ref: 'decision-runtime',
            entity: 'Decision',
            data: {
                statement: 'Sprout uses Node 22.',
                rationale: 'Node 20 reached end of support.',
                alternatives: [],
                tags: [],
            },
            relations: [],
            attribute: 'runtime',
            subject: {kind: 'team'},
        }],
        intent: {observedAt: '2026-08-02T10:00:00.000Z'},
    } as const;
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'disjoint-claim-slot-retry',
    });
    const currentDecision = (await decisionWriter.remember(
        decisionRequest,
        retryContext,
    )).entries[0];
    assert.ok(currentDecision);
    const replayedDecision = (await decisionWriter.remember(
        decisionRequest,
        retryContext,
    )).entries[0];
    assert.ok(replayedDecision);

    for (const result of [currentDecision, replayedDecision]) {
        assert.equal(result.system.lifecycleState, 'superseded');
        assert.equal(result.system.supersededBy, null);
        assert.equal(JSON.stringify(result).includes(oldFact.id), false);
    }
    assert.equal(replayedDecision.id, currentDecision.id);
    assert.equal(replayedDecision.action, currentDecision.action);

    await assert.rejects(
        decisionWriter.list({entities: ['Fact']}, OWNER),
        /Unknown memory entity "Fact"/u,
        'arbitration must not widen the caller-visible catalogue',
    );
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact', 'Decision']}, OWNER))
            .map(({entity, id}) => ({entity, id})),
        [{entity: 'Fact', id: oldFact.id}],
    );
    assert.equal(
        (await harness.store.nodes.Decision.getById(
            currentDecision.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        oldFact.id,
    );
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Fact', id: oldFact.id},
        {kind: 'Decision', id: currentDecision.id},
    ));
    assert.ok(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: oldFact.id},
        {kind: 'Decision', id: currentDecision.id},
    ));
});

void test('an exact repeat heals a pre-upgrade cross-kind split-brain slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT, DECISION],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const factWriter = harness.withPolicy({
        read: true,
        write: true,
        forget: false,
        maxImportance: 1,
        entities: ['Fact', 'Team'],
    });
    const decisionWriter = harness.withPolicy({
        read: true,
        write: true,
        forget: false,
        maxImportance: 1,
        entities: ['Decision', 'Team'],
    });

    const staleFact = (await factWriter.remember({
        candidates: [fact('fact-runtime', 'Sprout uses Node 20.')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(staleFact);
    const storedFact = await harness.store.nodes.Fact.getById(staleFact.id);
    const slotDigest = storedFact?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    assert.equal(typeof slotDigest, 'string');
    const decisionData = {
        statement: 'Sprout uses Node 22.',
        rationale: 'Node 20 reached end of support.',
        alternatives: [],
        tags: [],
    };
    const legacyWinner = await harness.store.nodes.Decision.create({
        ...decisionData,
        [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
        [MEMORY_OBSERVED_AT_PROPERTY]: '2026-08-02T10:00:00.000Z',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
    });
    assert.deepEqual(
        new Set((await harness.memory.list({entities: ['Fact', 'Decision']}, OWNER))
            .map(({entity, id}) => `${entity}/${id}`)),
        new Set([`Fact/${staleFact.id}`, `Decision/${legacyWinner.id}`]),
    );

    const repeated = (await decisionWriter.remember({
        candidates: [{
            ref: 'decision-runtime-repeat',
            entity: 'Decision',
            data: decisionData,
            relations: [],
            attribute: 'runtime',
            subject: {kind: 'team'},
        }],
        intent: {observedAt: '2026-08-03T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(repeated);

    assert.equal(repeated.action, 'found');
    assert.equal(repeated.id, legacyWinner.id);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact', 'Decision']}, OWNER))
            .map(({entity, id}) => ({entity, id})),
        [{entity: 'Decision', id: legacyWinner.id}],
    );
    assert.equal((await harness.store.nodes.Decision.find()).length, 1);
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            staleFact.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        legacyWinner.id,
    );
    assert.ok(await harness.store.edges.supersedes.findByEndpoints(
        {kind: 'Decision', id: legacyWinner.id},
        {kind: 'Fact', id: staleFact.id},
    ));
    assert.ok(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Decision', id: legacyWinner.id},
        {kind: 'Fact', id: staleFact.id},
    ));
});

void test('legacy cross-kind conflict edges originate at the selected slot winner', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT, DECISION],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const winner = (await harness.memory.remember({
        candidates: [fact('winner', 'Sprout uses Node 22.')],
        intent: {observedAt: '2026-08-20T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(winner);
    const storedWinner = await harness.store.nodes.Fact.getById(winner.id);
    const slotDigest = storedWinner?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    assert.equal(typeof slotDigest, 'string');
    const legacyDecision = await harness.store.nodes.Decision.create({
        statement: 'Sprout uses Node 20.',
        rationale: 'Legacy decision.',
        alternatives: [],
        tags: [],
        [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: 'runtime',
        [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
        [MEMORY_OBSERVED_AT_PROPERTY]: '2026-08-01T10:00:00.000Z',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
    });
    const jobId = '38000000-0000-4000-8000-000000000001';
    const incoming = (await harness.memory.rememberForFormation({
        candidates: [fact('incoming', 'Sprout uses Node 24.')],
        intent: {observedAt: '2026-08-30T10:00:00.000Z'},
    }, formationContext(jobId), provenance(jobId))).entries[0];
    assert.ok(incoming);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact', 'Decision']}, OWNER))
            .map(({entity, id}) => ({entity, id})),
        [{entity: 'Fact', id: winner.id}],
    );
    for (const [entity, id] of [
        ['Decision', legacyDecision.id],
        ['Fact', incoming.id],
    ] as const) {
        assert.equal(
            (await harness.store.nodes[entity].getById(
                id,
                {temporalMode: 'includeEnded'},
            ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
            winner.id,
        );
    }
    assert.ok(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: winner.id},
        {kind: 'Decision', id: legacyDecision.id},
    ));
    assert.equal(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: incoming.id},
        {kind: 'Decision', id: legacyDecision.id},
    ), undefined);
});

void test('legacy slotless claims remain isolated instead of receiving a guessed slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const legacy = await harness.store.nodes.Fact.create({
        statement: 'Sprout uses an unknown legacy runtime.',
        tags: [],
    });

    const current = (await harness.memory.remember({
        candidates: [fact('known-runtime', 'Sprout uses Node 22.')],
    }, OWNER)).entries[0];
    assert.ok(current);

    const unchangedLegacy = await harness.store.nodes.Fact.getById(legacy.id);
    assert.equal(unchangedLegacy?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY], undefined);
    assert.equal(unchangedLegacy?.[MEMORY_SUPERSEDED_BY_PROPERTY], undefined);
    assert.deepEqual(
        new Set((await harness.store.nodes.Fact.find()).map(({id}) => id)),
        new Set([legacy.id, current.id]),
    );
});

void test('claim-slot arbitration fails closed when a slot exceeds its scan bound', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const original = (await harness.memory.remember({
        candidates: [fact('original-runtime', 'Sprout uses Node 20.')],
    }, OWNER)).entries[0];
    assert.ok(original);
    const storedOriginal = await harness.store.nodes.Fact.getById(original.id);
    const slotDigest = storedOriginal?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    assert.equal(typeof slotDigest, 'string');
    await harness.store.transaction(async (transaction) => {
        for (let index = 0; index < 499; index += 1) {
            await transaction.nodes.Fact.create({
                statement: `Conflicting legacy runtime ${String(index)}.`,
                tags: [],
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
            });
        }
    });

    await assert.rejects(
        harness.memory.remember({
            candidates: [fact('overflow-runtime', 'Sprout uses Node 22.')],
        }, OWNER),
        /claim slot arbitration exceeds the safe scan limit of 500/u,
    );
    assert.equal(
        (await harness.store.nodes.Fact.find({limit: 1_000})).length,
        500,
        'the overflowing write must roll back instead of choosing among a partial scan',
    );
});

void test('an explicit slot value always wins over automatic formation regardless of time', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const olderExplicit = (await harness.memory.remember({
        candidates: [fact('explicit-old', 'Sprout uses Node 20.', 'runtime-a')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(olderExplicit);
    const newerAutoJob = '33000000-0000-4000-8000-000000000001';
    const newerAutomatic = (await harness.memory.rememberForFormation({
        candidates: [fact('auto-new', 'Sprout uses Node 22.', 'runtime-a')],
        intent: {observedAt: '2026-08-20T10:00:00.000Z'},
    }, formationContext(newerAutoJob), provenance(newerAutoJob))).entries[0];
    assert.ok(newerAutomatic);

    const newerAuto = (await harness.memory.rememberForFormation({
        candidates: [fact('auto-first', 'Sprout uses Node 24.', 'runtime-b')],
        intent: {observedAt: '2026-08-20T10:00:00.000Z'},
    }, formationContext('33000000-0000-4000-8000-000000000002'), provenance(
        '33000000-0000-4000-8000-000000000002',
    ))).entries[0];
    assert.ok(newerAuto);
    const olderExplicitWrittenLater = (await harness.memory.remember({
        candidates: [fact('explicit-late', 'Sprout uses Node 18.', 'runtime-b')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(olderExplicitWrittenLater);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER))
            .map(({id}) => id)
            .sort(),
        [olderExplicit.id, olderExplicitWrittenLater.id].sort(),
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            newerAutomatic.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        olderExplicit.id,
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            newerAuto.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        olderExplicitWrittenLater.id,
    );
});

void test('workflow and projection writes cannot replace a live explicit claim', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const workflowExplicit = (await harness.memory.remember({
        candidates: [fact('workflow-explicit', 'Workflow runtime is Node 20.', 'workflow-runtime')],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(workflowExplicit);
    const workflowAttempt = (await harness.memory.rememberForWorkflow({
        candidates: [fact('workflow-attempt', 'Workflow runtime is Node 22.', 'workflow-runtime')],
        intent: {observedAt: '2026-08-20T10:00:00.000Z'},
    }, workflowContext('workflow-run', 'remember'))).entries[0];
    assert.ok(workflowAttempt);
    assert.equal(workflowAttempt.system.sourceKind, 'workflow');

    const projectionExplicit = (await harness.memory.remember({
        candidates: [fact(
            'projection-explicit',
            'Projection runtime is Node 20.',
            'projection-runtime',
        )],
        intent: {observedAt: '2026-08-01T10:00:00.000Z'},
    }, OWNER)).entries[0];
    assert.ok(projectionExplicit);
    const projectionAttempt = (await harness.memory.rememberForProjection({
        candidates: [fact(
            'projection-attempt',
            'Projection runtime is Node 22.',
            'projection-runtime',
        )],
        intent: {observedAt: '2026-08-20T10:00:00.000Z'},
    }, workflowContext('projection-run', 'project'))).entries[0];
    assert.ok(projectionAttempt);
    assert.equal(projectionAttempt.system.sourceKind, 'projection');

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id).sort(),
        [workflowExplicit.id, projectionExplicit.id].sort(),
    );
    for (const [loser, winner] of [
        [workflowAttempt, workflowExplicit],
        [projectionAttempt, projectionExplicit],
    ] as const) {
        assert.equal(
            (await harness.store.nodes.Fact.getById(
                loser.id,
                {temporalMode: 'includeEnded'},
            ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
            winner.id,
        );
        assert.ok(await harness.store.edges.supersedes.findByEndpoints(
            {kind: 'Fact', id: winner.id},
            {kind: 'Fact', id: loser.id},
        ));
    }
});

void test('automatic formation cannot retire any pre-existing foreign slot owner', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const sources = ['workflow', 'system', 'projection', null] as const;

    for (const [index, sourceKind] of sources.entries()) {
        const attribute = `foreign-runtime-${String(index)}`;
        const slotDigest = canonicalClaimSlotDigest({
            subjectDigest: canonicalClaimSubjectDigest({kind: 'team'}),
            attribute,
        });
        const incumbent = await harness.store.nodes.Fact.create({
            statement: `Foreign ${sourceKind ?? 'legacy'} value.`,
            tags: [],
            [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: attribute,
            [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
            [MEMORY_OBSERVED_AT_PROPERTY]: '2026-08-01T10:00:00.000Z',
            ...(sourceKind === null ? {} : {[MEMORY_SOURCE_KIND_PROPERTY]: sourceKind}),
        }, {id: `foreign-${sourceKind ?? 'legacy'}`});
        const suffix = String(index + 1).padStart(12, '0');
        const jobId = `36000000-0000-4000-8000-${suffix}`;
        const automatic = (await harness.memory.rememberForFormation({
            candidates: [fact(
                `auto-${String(index)}`,
                `Newer automatic value ${String(index)}.`,
                attribute,
            )],
            intent: {observedAt: '2026-08-30T10:00:00.000Z'},
        }, formationContext(jobId), provenance(jobId))).entries[0];
        assert.ok(automatic);

        const current = (await harness.store.nodes.Fact.find({limit: 100}))
            .filter((node) => node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === slotDigest);
        assert.deepEqual(current.map(({id}) => id), [incumbent.id]);
        assert.equal(
            (await harness.store.nodes.Fact.getById(
                automatic.id,
                {temporalMode: 'includeEnded'},
            ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
            incumbent.id,
        );
    }
});

void test('claim arbitration ranks semantic validAt before a later observation', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const current = (await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('current', 'The release runtime is Node 22.', 'release-runtime'),
            data: {
                statement: 'The release runtime is Node 22.',
                validAt: '2026-08-20T10:00:00.000Z',
                tags: [],
            },
        }],
        intent: {observedAt: '2026-08-20T11:00:00.000Z'},
    }, formationContext(
        '37000000-0000-4000-8000-000000000001',
    ), provenance('37000000-0000-4000-8000-000000000001'))).entries[0];
    assert.ok(current);
    const lateOldObservation = (await harness.memory.rememberForFormation({
        candidates: [{
            ...fact('historical', 'The release runtime was Node 20.', 'release-runtime'),
            data: {
                statement: 'The release runtime was Node 20.',
                validAt: '2026-08-01T10:00:00.000Z',
                tags: [],
            },
        }],
        intent: {observedAt: '2026-08-30T10:00:00.000Z'},
    }, formationContext(
        '37000000-0000-4000-8000-000000000002',
    ), provenance('37000000-0000-4000-8000-000000000002'))).entries[0];
    assert.ok(lateOldObservation);

    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [current.id],
    );
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            lateOldObservation.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        current.id,
    );
});

void test('full-catalog arbitration deterministically repairs legacy source-order splits', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const sources = [
        {kind: 'agent_explicit', observedAt: '2026-08-01T10:00:00.000Z'},
        {kind: 'projection', observedAt: '2026-08-10T10:00:00.000Z'},
        {kind: 'system', observedAt: '2026-08-15T10:00:00.000Z'},
        {kind: 'workflow', observedAt: '2026-08-20T10:00:00.000Z'},
    ] as const;

    for (const [permutationIndex, ordered] of permutations(sources).entries()) {
        const attribute = `runtime-order-${String(permutationIndex)}`;
        const slotDigest = canonicalClaimSlotDigest({
            subjectDigest: canonicalClaimSubjectDigest({kind: 'team'}),
            attribute,
        });
        const ids = new Map<string, string>();
        for (const [position, source] of ordered.entries()) {
            const id = `slot-${String(permutationIndex).padStart(2, '0')}-`
                + `${String(position)}-${source.kind}`;
            ids.set(source.kind, id);
            await harness.store.nodes.Fact.create({
                statement: `${source.kind} runtime value for permutation ${String(permutationIndex)}.`,
                tags: [],
                [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: attribute,
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
                [MEMORY_OBSERVED_AT_PROPERTY]: source.observedAt,
                [MEMORY_SOURCE_KIND_PROPERTY]: source.kind,
            }, {id});
        }

        const suffix = String(permutationIndex + 1).padStart(12, '0');
        const jobId = `35000000-0000-4000-8000-${suffix}`;
        await harness.memory.rememberForFormation({
            candidates: [fact(
                `automatic-${String(permutationIndex)}`,
                `Newest automatic runtime value for permutation ${String(permutationIndex)}.`,
                attribute,
            )],
            intent: {observedAt: '2026-08-30T10:00:00.000Z'},
        }, formationContext(jobId), provenance(jobId));

        const current = (await harness.store.nodes.Fact.find({limit: 1_000}))
            .filter((node) => node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === slotDigest);
        assert.deepEqual(
            current.map(({id}) => id),
            [ids.get('agent_explicit')],
            `permutation ${ordered.map(({kind}) => kind).join(',')}`,
        );
    }
});

void test('an exact normalized explicit repeat converges as found', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const first = await harness.memory.remember({
        candidates: [fact('first', 'Ежик.')],
    }, OWNER);
    const repeat = await harness.memory.remember({
        candidates: [fact('repeat', 'ёжик')],
    }, OWNER);

    assert.equal(first.entries[0]?.action, 'created');
    assert.equal(repeat.entries[0]?.action, 'found');
    assert.equal(repeat.entries[0]?.id, first.entries[0]?.id);
    assert.equal((await harness.store.nodes.Fact.find()).length, 1);
    assert.equal((await harness.store.edges.about.findFrom({
        kind: 'Fact',
        id: first.entries[0]?.id ?? '',
    })).length, 1);
});

void test('an exact explicit repeat promotes its stated intent onto an automatic claim', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const jobId = '38000000-0000-4000-8000-000000000001';
    const automatic = (await harness.memory.rememberForFormation({
        candidates: [fact('automatic', 'Sprout uses Node 22.')],
        intent: {
            importance: 0.2,
            confidence: 0.3,
            trustTier: 'verified',
            observedAt: '2025-08-01T10:00:00.000Z',
            volatility: 'live',
        },
    }, formationContext(jobId), provenance(jobId))).entries[0];
    assert.ok(automatic);
    assert.equal(automatic.system.trustTier, 'observed');

    const promoted = (await harness.memory.remember({
        candidates: [fact('explicit', 'Sprout uses Node 22.')],
        intent: {
            importance: 0.9,
            confidence: 0.95,
            trustTier: 'verified',
            observedAt: '2025-08-02T10:00:00.000Z',
            volatility: 'stable',
        },
    }, OWNER)).entries[0];
    assert.ok(promoted);
    assert.equal(promoted.action, 'found');
    assert.equal(promoted.id, automatic.id);
    assert.equal(promoted.system.sourceKind, 'agent_explicit');
    assert.equal(promoted.system.importance, 0.9);
    assert.equal(promoted.system.confidence, 0.95);
    assert.equal(promoted.system.trustTier, 'verified');
    assert.equal(promoted.system.observedAt, '2025-08-02T10:00:00.000Z');
    assert.equal(promoted.system.volatility, 'stable');
});

void test('formation deterministically repairs multiple reviewed slot incumbents', async (t) => {
    const preference = requireKnowledgeEntity('Preference');
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [preference],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);
    const slotDigest = canonicalClaimSlotDigest({
        subjectDigest: canonicalClaimSubjectDigest({kind: 'team'}),
        attribute: 'editor_theme',
    });
    for (const [index, statement] of [
        'The team prefers dark mode.',
        'The team prefers light mode.',
    ].entries()) {
        await harness.store.nodes.Preference.create({
            statement,
            category: 'tooling',
            tags: [],
            [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: 'editor_theme',
            [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
            [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            [MEMORY_REVIEW_STATE_PROPERTY]: 'active',
            [MEMORY_OBSERVED_AT_PROPERTY]: `2025-08-0${String(index + 1)}T10:00:00.000Z`,
        }, {id: `reviewed-incumbent-${String(index)}`});
    }

    const jobId = '38000000-0000-4000-8000-000000000002';
    await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'new-preference',
            entity: 'Preference',
            data: {
                statement: 'The team prefers high-contrast mode.',
                category: 'tooling',
                tags: [],
            },
            relations: [],
            attribute: 'editor_theme',
            subject: {kind: 'team'},
        }],
    }, formationContext(jobId), provenance(jobId));

    const live = (await harness.store.nodes.Preference.find({limit: 10}))
        .filter((node) => node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === slotDigest);
    assert.equal(live.length, 1);
    const historical = await Promise.all([
        'reviewed-incumbent-0',
        'reviewed-incumbent-1',
    ].map(async (id) => await harness.store.nodes.Preference.getById(
        id,
        {temporalMode: 'includeEnded'},
    )));
    assert.equal(
        historical.filter((node) => node?.[MEMORY_SUPERSEDED_BY_PROPERTY] !== undefined).length,
        1,
    );
});

void test('forget fences automatic content and slot replay but permits a new explicit record', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT],
        relations: CLAIM_RELATIONS,
    });
    t.after(harness.close);

    const original = (await harness.memory.remember({
        candidates: [fact('original', 'Sprout uses Node 22.')],
    }, OWNER)).entries[0];
    assert.ok(original);
    await harness.memory.forget({entity: 'Fact', id: original.id}, OWNER);

    const tombstones = await harness.store.nodes[MEMORY_TOMBSTONE_KIND].find();
    assert.equal(tombstones.length, 2, 'forget must fence both exact content and its scalar slot');
    assert.equal(JSON.stringify(tombstones).includes('Sprout uses Node 22.'), false);
    assert.equal(
        (await harness.memory.describe(OWNER)).entities
            .some(({entity}) => entity === MEMORY_TOMBSTONE_KIND),
        false,
    );
    assert.equal(
        (await harness.memory.list({}, OWNER)).some(({entity}) => entity === MEMORY_TOMBSTONE_KIND),
        false,
    );

    assert.deepEqual(
        await harness.memory.findFormationTombstonedCandidateRefs(
            {
                claims: [
                    fact('automatic-exact', '  SPROUT uses node 22  '),
                    fact('automatic-slot', 'Sprout uses Node 24.'),
                ],
            },
            formationContext('00000000-0000-4000-8000-000000000000'),
        ),
        ['automatic-exact', 'automatic-slot'],
        'both the normalized payload digest and the subject/attribute slot fence formation',
    );

    const exactJobId = '11111111-1111-4111-8111-111111111111';
    const exactReplay = await harness.memory.rememberForFormation(
        {candidates: [fact('automatic-exact', 'Sprout uses Node 22.')]},
        formationContext(exactJobId),
        provenance(exactJobId),
    );
    assert.deepEqual(exactReplay.entries, []);
    assert.equal(exactReplay.receipt.entryCount, 0);

    const slotJobId = '22222222-2222-4222-8222-222222222222';
    const slotReplay = await harness.memory.rememberForFormation(
        {candidates: [fact('automatic-slot', 'Sprout uses Node 24.')],
        },
        formationContext(slotJobId),
        provenance(slotJobId),
    );
    assert.deepEqual(slotReplay.entries, []);
    assert.equal(slotReplay.receipt.entryCount, 0);
    assert.deepEqual(await harness.memory.list({entities: ['Fact']}, OWNER), []);

    const restated = (await harness.memory.remember({
        candidates: [fact('explicit-restatement', 'Sprout uses Node 22.')],
    }, OWNER)).entries[0];
    assert.ok(restated);
    assert.equal(restated.action, 'created');
    assert.notEqual(restated.id, original.id);
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            original.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY],
        true,
    );
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, OWNER)).map(({id}) => id),
        [restated.id],
    );
    assert.deepEqual(
        await harness.store.nodes[MEMORY_TOMBSTONE_KIND].find(),
        [],
        'an explicit restatement closes the content and slot fences',
    );
    assert.deepEqual(
        await harness.memory.findFormationTombstonedCandidateRefs(
            {claims: [fact('after-restatement', 'Sprout uses Node 22.')]},
            formationContext('33333333-3333-4333-8333-333333333333'),
        ),
        [],
    );
});
