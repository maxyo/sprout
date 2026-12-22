import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    defineEntity,
    defineRelation,
    MEMORY_EMBEDDING_FIELD,
} from '@sprout/sdk';
import {z} from 'zod';
import type {EmbeddingProvider} from '../../../src/features/memory/embedding/embedding-provider';
import {canonicalPersonKey} from '../../../src/features/memory/memory-canonical-keys';
import {MemoryRequestError} from '../../../src/features/memory/memory.contracts';
import type {MemoryEvidenceRegistry} from '../../../src/shared/contracts/memory-evidence';
import {context, createHarness} from './memory-harness';

const DIMENSIONS = 4;

const PERSON_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/formation-retrieval-person',
    name: 'Person',
    description: 'A canonical person used as a claim subject.',
    schema: z.object({
        key: z.string().min(1),
        fullName: z.string().min(1),
        aliases: z.array(z.string()).default([]),
        summary: z.string().min(1),
        tags: z.array(z.string()).default([]),
    }).strict(),
    searchable: ['fullName', 'summary'],
    preview: {title: {kind: 'field', field: 'fullName'}, summaryField: 'summary'},
    identity: ['key'],
});

const PREFERENCE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/formation-retrieval-preference',
    name: 'Preference',
    description: 'A subject-bound preference without a natural key.',
    schema: z.object({statement: z.string().min(1)}).strict(),
    searchable: ['statement'],
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {},
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: DIMENSIONS}],
});

const ABOUT_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/formation-retrieval-about',
    name: 'about',
    description: 'Connects an assertion to its concrete subject.',
    from: [],
    to: [],
    schema: z.object({
        status: z.string().optional(),
        reason: z.string().optional(),
    }).strict(),
});

const AUTHOR_REGISTRY: MemoryEvidenceRegistry = {
    version: 1,
    entries: [{
        kind: 'message',
        ref: 'source:m1',
        sourceType: 'slack',
        sessionId: 'thread-1',
        messageId: 'message-1',
        sessionNumber: 1,
        messageNumber: 1,
        role: 'user',
        contentDigest: `sha256:${'a'.repeat(64)}`,
        author: {
            ref: 'subject:a1',
            platform: 'slack',
            externalId: 'U-ALICE',
            canonicalUserId: 'alice',
            displayName: 'Alice',
        },
    }],
};

function semanticVector(text: string): readonly number[] {
    const normalized = text.toLowerCase();
    if (
        normalized.includes('темн')
        || normalized.includes('dark')
        || normalized.includes('appearance')
    ) return [1, 0, 0, 0];
    return [0, 1, 0, 0];
}

async function seedPreferenceSubjects(input: Readonly<{
    provider?: EmbeddingProvider;
}>): Promise<Readonly<{
    harness: Awaited<ReturnType<typeof createHarness>>;
    aliceId: string;
    bobId: string;
    alicePreferenceId: string;
    bobPreferenceId: string;
}>> {
    const harness = await createHarness(undefined, {
        ...(input.provider === undefined ? {} : {embeddingProvider: input.provider}),
        config: {memoryVectorEnabled: false},
        entities: [PERSON_DESCRIPTOR, PREFERENCE_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    const caller = context({userId: 'alice'});
    const alice = await harness.store.nodes.Person.create({
        key: canonicalPersonKey('alice'),
        fullName: 'Alice',
        aliases: [],
        summary: 'A team member.',
        tags: [],
    });
    const bob = await harness.store.nodes.Person.create({
        key: canonicalPersonKey('bob'),
        fullName: 'Bob',
        aliases: [],
        summary: 'A team member.',
        tags: [],
    });
    const saved = await harness.memory.remember({
        candidates: [
            {
                ref: 'alice-preference',
                entity: 'Preference',
                data: {statement: 'Алиса выбирает тёмную цветовую схему.'},
                relations: [],
                attribute: 'editor_theme',
                subject: {kind: 'refs', refs: [{entity: 'Person', id: alice.id}]},
            },
            {
                ref: 'bob-preference',
                entity: 'Preference',
                data: {statement: 'Боб выбирает тёмную цветовую схему.'},
                relations: [],
                attribute: 'editor_theme',
                subject: {kind: 'refs', refs: [{entity: 'Person', id: bob.id}]},
            },
        ],
    }, caller);
    const alicePreference = saved.entries.find((entry) => entry.data.statement
        === 'Алиса выбирает тёмную цветовую схему.');
    const bobPreference = saved.entries.find((entry) => entry.data.statement
        === 'Боб выбирает тёмную цветовую схему.');
    assert.ok(alicePreference);
    assert.ok(bobPreference);
    return {
        harness,
        aliceId: alice.id,
        bobId: bob.id,
        alicePreferenceId: alicePreference.id,
        bobPreferenceId: bobPreference.id,
    };
}

void test('exact subject slots converge without physical vector storage', async () => {
    const seeded = await seedPreferenceSubjects({});
    try {
        const snapshots = await seeded.harness.memory.searchForFormationSnapshots({
            claims: [{
                ref: 'claim',
                entity: 'Preference',
                data: {statement: 'Prefers a dark appearance in development tools.'},
                relations: [],
                attribute: 'editor_theme',
                subject: {kind: 'refs', refs: [{entity: 'Person', id: seeded.aliceId}]},
            }],
            entities: ['Preference'],
            limit: 8,
        }, context({userId: 'alice'}));

        assert.deepEqual(snapshots.map(({entry}) => entry.id), [seeded.alicePreferenceId]);
        assert.ok(!snapshots.some(({entry}) => entry.id === seeded.bobPreferenceId));
    } finally {
        seeded.harness.close();
    }
});

void test('formation semantic recall is bounded, deduplicated and exact-subject aware', async () => {
    let queryCalls = 0;
    const provider: EmbeddingProvider = {
        model: 'semantic-test',
        dimensions: DIMENSIONS,
        embed(texts) {
            if (texts.some((text) => text.includes('Prefers dark appearance'))) queryCalls += 1;
            return Promise.resolve(texts.map(semanticVector));
        },
    };
    const seeded = await seedPreferenceSubjects({provider});
    try {
        const claim = {
            ref: 'claim-1',
            entity: 'Preference',
            data: {statement: 'Prefers dark appearance in development tools.'},
            relations: [],
            // Deliberately differs from the stored slot so only topical semantic
            // recall, not exact-slot enumeration, can find the old assertion.
            attribute: 'development_tool_appearance',
            subject: {kind: 'refs' as const, refs: ['subject:a1' as const]},
        };
        const interactive = await seeded.harness.memory.recall({
            query: claim.data.statement,
            entities: ['Preference'],
        }, context({userId: 'alice'}));

        assert.deepEqual(
            interactive.hits,
            [],
            'the fts profile must not use the formation vector capability for user recall',
        );
        assert.equal(queryCalls, 0, 'interactive FTS-only recall must not call the provider');

        const snapshots = await seeded.harness.memory.searchForFormationSnapshots({
            claims: [claim, {...claim, ref: 'claim-2'}],
            evidenceRegistry: AUTHOR_REGISTRY,
            entities: ['Preference'],
            limit: 1,
        }, context({userId: 'alice'}));

        assert.equal(queryCalls, 1, 'duplicate claim queries should share the embedding cache');
        assert.deepEqual(snapshots.map(({entry}) => entry.id), [seeded.alicePreferenceId]);
        assert.ok(!snapshots.some(({entry}) => entry.id === seeded.bobPreferenceId));
    } finally {
        seeded.harness.close();
    }
});

void test('formation finishes with subject-aware FTS candidates when embeddings are down', async () => {
    let failQueries = false;
    let failedCalls = 0;
    const provider: EmbeddingProvider = {
        model: 'outage-test',
        dimensions: DIMENSIONS,
        embed(texts) {
            if (failQueries) {
                failedCalls += 1;
                return Promise.reject(new Error('embedding provider unavailable'));
            }
            return Promise.resolve(texts.map(semanticVector));
        },
    };
    const seeded = await seedPreferenceSubjects({provider});
    try {
        failQueries = true;
        const snapshots = await seeded.harness.memory.searchForFormationSnapshots({
            claims: [{
                ref: 'claim',
                entity: 'Preference',
                data: {statement: 'Alice prefers a dark theme.'},
                relations: [],
                attribute: 'appearance_preference',
                subject: {kind: 'refs', refs: [{entity: 'Person', id: seeded.aliceId}]},
            }],
            entities: ['Preference'],
            limit: 8,
        }, context({userId: 'alice'}));

        assert.equal(failedCalls, 1);
        assert.deepEqual(snapshots.map(({entry}) => entry.id), [seeded.alicePreferenceId]);
        assert.ok(!snapshots.some(({entry}) => entry.id === seeded.bobPreferenceId));
    } finally {
        seeded.harness.close();
    }
});

void test('formation subject pre-ranking scans beyond the old sixteen-edge window', async (t) => {
    const harness = await createHarness(undefined, {
        config: {memoryVectorEnabled: false},
        entities: [PERSON_DESCRIPTOR, PREFERENCE_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    t.after(harness.close);
    const alice = await harness.store.nodes.Person.create({
        key: canonicalPersonKey('alice'),
        fullName: 'Alice',
        aliases: [],
        summary: 'A team member.',
        tags: [],
    });
    const preferenceIds = await seedDirectPreferences(harness, alice.id, 17, 'old-window');
    const [oldWindow] = await harness.store.edges.about.bulkFindTo(
        [{kind: 'Person', id: alice.id}],
        {limitPerInput: 16},
    );
    const oldWindowIds = new Set(oldWindow?.map(({fromId}) => fromId) ?? []);
    const targetId = preferenceIds.find((id) => !oldWindowIds.has(id));
    assert.ok(targetId, 'the target must sit beyond the former sixteen-edge pre-ranking cap');
    await harness.store.nodes.Preference.update(targetId, {
        statement: 'Ultraviolet narwhal editor appearance.',
    });

    const snapshots = await harness.memory.searchForFormationSnapshots({
        claims: [{
            ref: 'claim',
            entity: 'Preference',
            data: {statement: 'Ultraviolet narwhal editor appearance.'},
            relations: [],
            attribute: 'unrelated_slot',
            subject: {kind: 'refs', refs: [{entity: 'Person', id: alice.id}]},
        }],
        entities: ['Preference'],
        limit: 1,
    }, context({userId: 'alice'}));

    assert.deepEqual(snapshots.map(({entry}) => entry.id), [targetId]);
});

void test('formation subject verification paginates before checking exact equality', async (t) => {
    const harness = await createHarness(undefined, {
        config: {memoryVectorEnabled: false},
        entities: [PERSON_DESCRIPTOR, PREFERENCE_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    t.after(harness.close);
    const seeded = await seedMultiSubjectPreference(
        harness,
        51,
        'multi-subject',
        'Quasar heliotrope editor appearance.',
    );
    const [firstPage = []] = await harness.store.edges.about.bulkFindFrom(
        [{kind: 'Preference', id: seeded.preferenceId}],
        {limitPerInput: 50},
    );
    assert.equal(seeded.edges.length, 51);
    assert.equal(firstPage.length, 50);
    const hiddenEdge = seeded.edges.find((edge) => !firstPage.some(({id}) => id === edge.id));
    const expectedEdge = firstPage[0];
    assert.ok(hiddenEdge);
    assert.ok(expectedEdge);
    for (const edge of firstPage.slice(1)) {
        await harness.store.edges.about.update(edge.id, {status: 'retracted'});
    }

    const snapshots = await harness.memory.searchForFormationSnapshots({
        claims: [{
            ref: 'claim',
            entity: 'Preference',
            data: {statement: 'Quasar heliotrope editor appearance.'},
            relations: [],
            attribute: 'unrelated_slot',
            subject: {
                kind: 'refs',
                refs: [{entity: expectedEdge.toKind, id: expectedEdge.toId}],
            },
        }],
        entities: ['Preference'],
        limit: 1,
    }, context({userId: 'alice'}));

    assert.deepEqual(snapshots, []);
});

void test('formation subject verification fails before ranking on outgoing cap overflow', async (t) => {
    let embeddingCalls = 0;
    const provider: EmbeddingProvider = {
        model: 'overflow-test',
        dimensions: DIMENSIONS,
        embed(texts) {
            embeddingCalls += 1;
            return Promise.resolve(texts.map(semanticVector));
        },
    };
    const harness = await createHarness(undefined, {
        embeddingProvider: provider,
        config: {memoryVectorEnabled: false},
        entities: [PERSON_DESCRIPTOR, PREFERENCE_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    t.after(harness.close);
    const seeded = await seedMultiSubjectPreference(
        harness,
        501,
        'outgoing-overflow',
        'Outgoing overflow lookup.',
    );
    const expected = seeded.edges[0];
    assert.ok(expected);

    await assert.rejects(
        harness.memory.searchForFormationSnapshots({
            claims: [{
                ref: 'claim',
                entity: 'Preference',
                data: {statement: 'Outgoing overflow lookup.'},
                relations: [],
                attribute: 'unrelated_slot',
                subject: {
                    kind: 'refs',
                    refs: [{entity: expected.toKind, id: expected.toId}],
                },
            }],
            entities: ['Preference'],
            limit: 1,
        }, context({userId: 'alice'})),
        (error: unknown) => error instanceof MemoryRequestError
            && /safe about-edge scan limit of 500/u.test(error.message),
    );
    assert.equal(embeddingCalls, 0);
});

void test('formation subject pre-ranking fails closed above its safe edge cap', async (t) => {
    const harness = await createHarness(undefined, {
        config: {memoryVectorEnabled: false},
        entities: [PERSON_DESCRIPTOR, PREFERENCE_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    t.after(harness.close);
    const alice = await harness.store.nodes.Person.create({
        key: canonicalPersonKey('alice'),
        fullName: 'Alice',
        aliases: [],
        summary: 'A team member.',
        tags: [],
    });
    await seedDirectPreferences(harness, alice.id, 501, 'overflow');

    await assert.rejects(
        harness.memory.searchForFormationSnapshots({
            claims: [{
                ref: 'claim',
                entity: 'Preference',
                data: {statement: 'Overflow lookup.'},
                relations: [],
                attribute: 'unrelated_slot',
                subject: {kind: 'refs', refs: [{entity: 'Person', id: alice.id}]},
            }],
            entities: ['Preference'],
            limit: 1,
        }, context({userId: 'alice'})),
        (error: unknown) => error instanceof MemoryRequestError
            && /safe about-edge scan limit of 500/u.test(error.message),
    );
});

async function seedDirectPreferences(
    harness: Awaited<ReturnType<typeof createHarness>>,
    subjectId: string,
    count: number,
    prefix: string,
): Promise<readonly string[]> {
    const ids = Array.from({length: count}, (_unused, index) =>
        `${prefix}-preference-${String(index).padStart(3, '0')}`);
    await harness.store.transaction(async (transaction) => {
        for (const id of ids) {
            await transaction.nodes.Preference.create(
                {statement: `Unrelated preference ${id}.`},
                {id},
            );
            await transaction.edges.about.create(
                {kind: 'Preference', id},
                {kind: 'Person', id: subjectId},
                {status: 'asserted', reason: 'claim_subject'},
                {id: `${prefix}-about-${id}`},
            );
        }
    });
    return ids;
}

async function seedMultiSubjectPreference(
    harness: Awaited<ReturnType<typeof createHarness>>,
    count: number,
    prefix: string,
    statement: string,
): Promise<Readonly<{
    preferenceId: string;
    edges: readonly Readonly<{id: string; toKind: string; toId: string}>[];
}>> {
    const preferenceId = `${prefix}-preference`;
    const edges: Array<Readonly<{id: string; toKind: string; toId: string}>> = [];
    await harness.store.transaction(async (transaction) => {
        await transaction.nodes.Preference.create({statement}, {id: preferenceId});
        for (let index = 0; index < count; index += 1) {
            const suffix = String(index).padStart(3, '0');
            const person = await transaction.nodes.Person.create({
                key: `${prefix}:person:${suffix}`,
                fullName: `${prefix} Person ${suffix}`,
                aliases: [],
                summary: 'A team member.',
                tags: [],
            });
            const edge = await transaction.edges.about.create(
                {kind: 'Preference', id: preferenceId},
                {kind: 'Person', id: person.id},
                {status: 'asserted', reason: 'claim_subject'},
                {id: `${prefix}-about-${suffix}`},
            );
            edges.push({id: edge.id, toKind: edge.toKind, toId: edge.toId});
        }
    });
    return Object.freeze({preferenceId, edges: Object.freeze(edges)});
}
