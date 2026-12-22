import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import {MemoryEvidenceRegistrySchema} from '../../../src/shared/contracts/memory-evidence';
import {memoryEvidenceContentDigest} from '../../../src/features/memory/memory-evidence-content';
import {memoryFormationEntryStateDigest} from '../../../src/features/memory/formation/memory-formation-publication';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {context, createHarness, FULL_ACCESS_POLICY} from './memory-harness';

const entities = CORE_ENTITIES.filter((entity) => [
    'Service', 'OperatingRule', 'MessageSource', 'AgentRunSource', 'ExternalSource', 'Person',
    'PrincipalIdentity', 'ConversationSource', 'Team',
].includes(entity.name));
const relations = KNOWLEDGE_RELATIONS.filter((relation) => [
    'about', 'appliesTo', 'evidencedBy', 'supersedes', 'contradicts', 'messageInConversation', 'authoredBy',
].includes(relation.name));
const owner = context({userId: 'U1'});
const service = (ref: string) => ({ref, entity: 'Service',
    data: {key: ref, name: ref, summary: `API for ${ref}`}, relations: []});
const rule = (ref: string, target: string) => ({ref, entity: 'OperatingRule',
    attribute: 'policy-registration', subject: {kind: 'refs' as const, refs: [{candidateRef: target}]},
    data: {statement: `Register policies manually for ${target}.`, severity: 'required'}, relations: []});

const formationOwner = context({...owner, idempotencyKey: 'formation-subject-collision'});
const formationProvenance = {jobId: 'formation-subject-collision', maxImportance: 0.5,
    memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`};
const ruleEvidence = MemoryEvidenceRegistrySchema.parse({version: 1, entries: [{
    kind: 'message', ref: 'source:m1', sourceType: 'slack', sessionId: 'session', messageId: 'rule-message',
    sessionNumber: 1, messageNumber: 1, role: 'user', observedAt: '2026-09-17T10:00:00.000Z',
    contentDigest: `sha256:${'a'.repeat(64)}`,
}]});
const formationCandidates = (): MemoryCandidate[] => [{...rule('rule', 'api-a'), evidenceRefs: ['source:m1'],
    relations: [{relation: 'appliesTo', direction: 'out', target: {candidateRef: 'api-a'}, data: {}}]},
{...service('api-a'), data: {...service('api-a').data, summary: 'A model-proposed replacement summary'},
    evidenceRefs: ['source:m1']}];

void test('formation reuses a protected service identity as subject without rewriting or certifying its card', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const seed = (await harness.memory.remember({candidates: [service('api-a')]}, owner)).entries[0]!;
    const before = await harness.store.nodes.Service.getById(seed.id);
    const request = {candidates: formationCandidates(), evidenceRegistry: ruleEvidence};
    const saved = await harness.memory.rememberForFormation(request, formationOwner, formationProvenance);
    assert.deepEqual(saved.blocked, [{entity: 'Service', id: seed.id}]);
    assert.deepEqual(saved.entries.map(({entity}) => entity), ['OperatingRule']);
    assert.deepEqual(await harness.store.nodes.Service.getById(seed.id), before);
    assert.equal((await harness.store.nodes.Service.find({})).length, 1);
    const claim = saved.entries[0]!;
    for (const relation of ['about', 'appliesTo']) {
        const edges = await harness.store.edges[relation].findFrom({kind: claim.entity, id: claim.id});
        assert.deepEqual(edges.map(({toKind, toId}) => [toKind, toId]), [['Service', seed.id]]);
    }
    assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: 'Service', id: seed.id})).length, 0);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: claim.entity, id: claim.id})).length, 1);
    const replay = await harness.memory.rememberForFormation(request, formationOwner, formationProvenance);
    assert.deepEqual(replay.receipt, saved.receipt);
    assert.deepEqual(await harness.store.nodes.Service.getById(seed.id), before);
});

for (const state of ['expired', 'forgotten', 'retracted', 'superseded', 'proposed'] as const) {
    void test(`formation drops dependent claims when the colliding subject is ${state}`, async (t) => {
        const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
        t.after(harness.close);
        const seed = (await harness.memory.remember({candidates: [service('api-a')]}, owner)).entries[0]!;
        const props = state === 'forgotten' ? {sproutExplicitlyForgotten: true}
            : state === 'retracted' ? {sproutRetracted: true}
                : state === 'superseded' ? {sproutSupersededBy: 'replacement'}
                    : state === 'proposed' ? {sproutReviewState: 'proposed'} : {};
        await harness.store.nodes.Service.update(seed.id, props,
            state === 'expired' ? {validTo: seed.createdAt} : undefined);
        const before = await harness.store.nodes.Service.getById(seed.id, {temporalMode: 'includeEnded'});
        const candidates = [...formationCandidates(), rule('dependent', 'rule')];
        const saved = await harness.memory.rememberForFormation({candidates, evidenceRegistry: ruleEvidence},
            formationOwner, formationProvenance);
        assert.equal(saved.entries.length, 0);
        assert.equal((await harness.store.nodes.OperatingRule.find({})).length, 0);
        assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: 'Service', id: seed.id})).length, 0);
        assert.deepEqual(await harness.store.nodes.Service.getById(seed.id, {temporalMode: 'includeEnded'}), before);
    });
}

for (const mutation of ['target', 'invalidate'] as const) {
    void test(`formation cannot rebind a failed explicit ${mutation} as a read-only subject`, async (t) => {
        const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
        t.after(harness.close);
        const seed = (await harness.memory.remember({candidates: [service('api-a')]}, owner)).entries[0]!;
        const expected = {entity: seed.entity, id: seed.id, expectedVersion: seed.version,
            expectedStateDigest: memoryFormationEntryStateDigest(seed), reason: 'changed' as const};
        const before = await harness.store.nodes.Service.getById(seed.id);
        const request = {candidates: formationCandidates(), evidenceRegistry: ruleEvidence,
            ...(mutation === 'target' ? {targets: {'api-a': expected}}
                : {invalidate: [expected], invalidatedAt: '2026-09-17T10:00:00.000Z'})};
        const saved = await harness.memory.rememberForFormation(request, formationOwner, formationProvenance);
        assert.equal(saved.entries.length, 0);
        assert.equal((await harness.store.nodes.OperatingRule.find({})).length, 0);
        assert.deepEqual(await harness.store.nodes.Service.getById(seed.id), before);
    });
}

void test('an unused runtime source does not broaden or break a restricted entity policy', async (t) => {
    const harness = await createHarness({...FULL_ACCESS_POLICY, entities: ['Service']}, {entities, relations});
    t.after(harness.close);
    const sourced = context({...owner, memoryEvidenceRegistry: MemoryEvidenceRegistrySchema.parse({version: 1, entries: [{
        kind: 'agent_run', ref: 'source:r1', runId: '42', agentName: 'writer', model: 'test',
    }]} )});
    const saved = await harness.memory.remember({candidates: [service('api-a')]}, sourced);
    assert.equal(saved.entries.length, 1);
    assert.equal((await harness.store.nodes.AgentRunSource.find({})).length, 0);
    await assert.rejects(harness.memory.remember({candidates: [{...service('api-b'), evidenceRefs: ['source:r1']}]}, sourced));
    assert.equal((await harness.memory.list({entities: ['Service']}, sourced)).length, 1);
});

void test('same-batch subjects bind rules to distinct services without a team-wide slot collision', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const result = await harness.memory.remember({candidates: [
        rule('rule-a', 'api-a'), service('api-a'), rule('rule-b', 'api-b'), service('api-b'),
    ]}, owner);
    assert.equal(result.entries.filter((entry) => entry.entity === 'OperatingRule').length, 2);
    for (const entry of result.entries.filter((item) => item.entity === 'OperatingRule')) {
        const neighbors = await harness.memory.neighbors({entity: entry.entity, id: entry.id}, owner);
        assert.equal(neighbors.filter((neighbor) => neighbor.relation === 'about').length, 1);
        const subject = neighbors.find((neighbor) => neighbor.relation === 'about');
        assert.equal(subject?.node.entity, 'Service');
        assert.ok(String(entry.data.statement).includes(String(subject?.node.data.key)));
    }
});

void test('correcting a mistaken team subject creates a linked revision in the service claim slot', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const saved = await harness.memory.remember({candidates: [service('api-a'), {
        ...rule('rule-a', 'api-a'), subject: {kind: 'team'},
    }]}, owner);
    const original = saved.entries.find((entry) => entry.entity === 'OperatingRule');
    const subject = saved.entries.find((entry) => entry.entity === 'Service');
    assert.ok(original && subject);
    const corrected = await harness.memory.correct({entity: original.entity, id: original.id,
        expectedVersion: original.version, data: {}, reason: 'wrong',
        subject: {kind: 'refs', refs: [{entity: subject.entity, id: subject.id}]},
    }, owner);
    assert.notEqual(corrected.entry.id, original.id);
    assert.equal(corrected.retracted?.id, original.id);
    const neighbors = await harness.memory.neighbors({entity: corrected.entry.entity, id: corrected.entry.id}, owner);
    assert.deepEqual(neighbors.filter((neighbor) => neighbor.relation === 'about').map((neighbor) => neighbor.node.id), [subject.id]);
    const oldNode = await harness.store.nodes.OperatingRule.getById(original.id, {temporalMode: 'includeEnded'});
    const newNode = await harness.store.nodes.OperatingRule.getById(corrected.entry.id);
    assert.notEqual(oldNode?.sproutClaimSlotDigest, newNode?.sproutClaimSlotDigest);
    await assert.rejects(harness.memory.correct({entity: subject.entity, id: subject.id,
        expectedVersion: subject.version + 1, data: {summary: 'Changed'}, reason: 'changed'}, owner));
});

void test('batch aliases cannot merge rules for different subjects and existing subject refs converge', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const batch = (key: string) => [{...rule('rule', 'service'), data: {statement: 'Register policies manually.', severity: 'required'}},
        {...service(key), ref: 'service'}];
    const first = await harness.memory.remember({candidates: batch('api-a')}, owner);
    const second = await harness.memory.remember({candidates: batch('api-b')}, owner);
    const firstRule = first.entries.find((entry) => entry.entity === 'OperatingRule');
    const secondRule = second.entries.find((entry) => entry.entity === 'OperatingRule');
    const firstService = first.entries.find((entry) => entry.entity === 'Service');
    assert.ok(firstRule && secondRule && firstService);
    assert.notEqual(firstRule.id, secondRule.id);
    for (const entry of [firstRule, secondRule]) {
        assert.equal((await harness.memory.neighbors(entry, owner)).filter((neighbor) => neighbor.relation === 'about').length, 1);
    }
    const repeated = await harness.memory.remember({candidates: [{...batch('api-a')[0],
        subject: {kind: 'refs', refs: [{entity: firstService.entity, id: firstService.id}]},
    }]}, owner);
    assert.equal(repeated.entries[0]?.id, firstRule.id);
});

void test('explicit writes use trusted sources and preserve old evidence as historical on correction', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const registry = MemoryEvidenceRegistrySchema.parse({version: 1, entries: [1, 2].map((number) => ({
        kind: 'message', ref: `source:m${number}`, sourceType: 'slack', sessionId: 'session',
        messageId: `message-${number}`, sessionNumber: 1, messageNumber: number, role: 'user',
        observedAt: `2026-09-17T10:0${number}:00.000Z`, contentDigest: `sha256:${String(number).repeat(64)}`,
    }))});
    const sourced = context({...owner, memoryEvidenceRegistry: registry});
    const saved = await harness.memory.remember({candidates: [{...service('api-a'), evidenceRefs: ['source:m1']}]}, sourced);
    const original = saved.entries.find((entry) => entry.entity === 'Service');
    assert.ok(original);
    const corrected = await harness.memory.correct({entity: original.entity, id: original.id,
        expectedVersion: original.version, data: {summary: 'Updated architecture from the new research.'},
        reason: 'changed', evidenceRefs: ['source:m2'],
    }, sourced);
    const neighbors = (await harness.memory.neighbors({entity: original.entity, id: original.id}, sourced))
        .filter((neighbor) => neighbor.relation === 'evidencedBy');
    assert.equal(neighbors.filter((neighbor) => neighbor.evidenceStatus === 'current').length, 1);
    assert.equal(neighbors.filter((neighbor) => neighbor.evidenceStatus === 'historical').length, 1);
    assert.equal(neighbors.find((neighbor) => neighbor.evidenceStatus === 'current')?.data?.contentDigest,
        memoryEvidenceContentDigest(corrected.entry.entity, corrected.entry.data));
    await assert.rejects(harness.memory.remember({candidates: [{...service('api-b'), evidenceRefs: ['source:m3']}]}, sourced));
    assert.equal((await harness.memory.list({entities: ['Service']}, owner)).length, 1);
});

void test('a running source can gain its completed continuation once without changing identity', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities, relations});
    t.after(harness.close);
    const withContinuation = (continuationId?: string) => context({...owner,
        memoryEvidenceRegistry: MemoryEvidenceRegistrySchema.parse({version: 1, entries: [{
            kind: 'agent_run', ref: 'source:r1', runId: '42', agentName: 'writer', model: 'test',
            ...(continuationId === undefined ? {} : {continuationId}),
        }]}),
    });
    await harness.memory.remember({candidates: [{...service('api-a'), evidenceRefs: ['source:r1']}]}, withContinuation());
    await harness.memory.remember({candidates: [{...service('api-b'), evidenceRefs: ['source:r1']}]}, withContinuation('session-42'));
    const sources = await harness.store.nodes.AgentRunSource.find({});
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.continuationId, 'session-42');
    await assert.rejects(harness.memory.remember({candidates: [{...service('api-c'), evidenceRefs: ['source:r1']}]}, withContinuation('other')));
    assert.equal((await harness.memory.list({entities: ['Service']}, owner)).length, 2);
    await assert.rejects(harness.memory.remember({candidates: [{...service('collision'), ref: 'source:r1', evidenceRefs: ['source:r1']}]}, withContinuation('session-42')));
    assert.equal((await harness.memory.list({entities: ['Service']}, owner)).length, 2);
});
