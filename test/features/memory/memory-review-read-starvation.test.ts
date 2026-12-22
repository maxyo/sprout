import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {SproutEntity, SproutRelation} from '@sprout/sdk';
import {
    canonicalPersonKey,
    canonicalTeamKey,
} from '../../../src/features/memory/memory-canonical-keys';
import {
    MEMORY_CLAIM_TITLE_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryStoreTransaction} from '../../../src/features/memory/memory-store.types';
import {context, createHarness, FULL_ACCESS_POLICY, type Harness} from './memory-harness';

const OWNER = context({teamId: 'T1', userId: 'U1'});
const SEARCH_TEXT = 'review starvation sentinel';
const HIDDEN_LIVE_ROWS = 72;
const HIDDEN_RECORDED_ROWS = 501;

function requireEntity(descriptors: readonly SproutEntity[], name: string): SproutEntity {
    const descriptor = descriptors.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `memory entity ${name} is missing`);
    return descriptor;
}

function requireRelation(name: string): SproutRelation {
    const descriptor = KNOWLEDGE_RELATIONS.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `memory relation ${name} is missing`);
    return descriptor;
}

const OPERATING_RULE = requireEntity(KNOWLEDGE_ENTITIES, 'OperatingRule');
const TEAM = requireEntity(KNOWLEDGE_ENTITIES, 'Team');
const PERSON = requireEntity(CORE_ENTITIES, 'Person');
const ABOUT = requireRelation('about');

function reviewedRuleProps(
    reviewState: string | null,
    importance: number,
    statement = SEARCH_TEXT,
): Readonly<Record<string, unknown>> {
    return {
        statement,
        exceptions: [],
        tags: [],
        [MEMORY_CLAIM_TITLE_PROPERTY]: statement,
        [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
        [MEMORY_IMPORTANCE_PROPERTY]: importance,
        ...(reviewState === null ? {} : {[MEMORY_REVIEW_STATE_PROPERTY]: reviewState}),
    };
}

async function seedLiveAdversarialRows(
    harness: Harness,
): Promise<Readonly<{activeId: string; explicitId: string}>> {
    return harness.store.transaction(async (transaction) => {
        const person = await transaction.nodes.Person.create({
            key: canonicalPersonKey('U1'),
            fullName: 'Current User',
            aliases: [],
            summary: 'Canonical test user.',
            tags: [],
            [MEMORY_SOURCE_KIND_PROPERTY]: 'system',
        }, {id: 'person-current-user'});
        await seedHiddenRuleRange(transaction, person.id, 'a');
        const active = await transaction.nodes.OperatingRule.create(
            reviewedRuleProps('active', 0.9),
            {id: 'm-active-reviewed-rule'},
        );
        await linkToPerson(transaction, active.id, person.id, 'm-active');
        await seedHiddenRuleRange(transaction, person.id, 'z');
        const explicit = await transaction.nodes.OperatingRule.create({
            ...reviewedRuleProps(null, 0.1, 'nonautomatic review survivor'),
            [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
        }, {id: 'zz-explicit-rule'});
        await linkToPerson(transaction, explicit.id, person.id, 'zz-explicit');
        return {activeId: active.id, explicitId: explicit.id};
    });
}

async function seedHiddenRuleRange(
    transaction: MemoryStoreTransaction,
    personId: string,
    prefix: 'a' | 'z',
): Promise<void> {
    for (let index = 0; index < HIDDEN_LIVE_ROWS; index += 1) {
        const reviewState = index % 3 === 0
            ? 'proposed'
            : index % 3 === 1 ? null : 'future_review_state';
        const suffix = `${prefix}-hidden-${String(index).padStart(3, '0')}`;
        const hidden = await transaction.nodes.OperatingRule.create(
            reviewedRuleProps(reviewState, 1),
            {id: suffix},
        );
        await linkToPerson(transaction, hidden.id, personId, suffix);
    }
}

async function linkToPerson(
    transaction: MemoryStoreTransaction,
    ruleId: string,
    personId: string,
    suffix: string,
): Promise<void> {
    await transaction.edges.about.create(
        {kind: 'OperatingRule', id: ruleId},
        {kind: 'Person', id: personId},
        {status: 'asserted', reason: 'claim_subject'},
        {id: `about-${suffix}`},
    );
}

void test('hidden reviewed rows cannot starve live model-facing read lanes', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [OPERATING_RULE, PERSON],
        relations: [ABOUT],
    });
    t.after(harness.close);
    const {activeId, explicitId} = await seedLiveAdversarialRows(harness);

    const recalled = await harness.memory.recall({
        query: SEARCH_TEXT,
        entities: ['OperatingRule'],
        limit: 1,
    }, OWNER);
    assert.deepEqual(recalled.hits.map(({id}) => id), [activeId]);

    const prepared = await harness.memory.searchForPromptContext({
        query: SEARCH_TEXT,
        entities: ['OperatingRule'],
        limit: 1,
        detail: 'title',
    }, OWNER);
    assert.deepEqual(prepared.map(({id}) => id), [activeId]);

    const standing = await harness.memory.listForStandingContext({
        entities: ['OperatingRule'],
        limit: 1,
        detail: 'title',
    }, OWNER);
    assert.deepEqual(standing.map(({id}) => id), [activeId]);

    const personalized = await harness.memory.searchForPromptContext({
        query: 'no topical match exists',
        entities: ['OperatingRule'],
        fallback: 'user',
        limit: 1,
        detail: 'title',
    }, OWNER);
    assert.deepEqual(personalized.map(({id}) => id), [activeId]);

    const validTime = await harness.memory.recall({
        query: SEARCH_TEXT,
        entities: ['OperatingRule'],
        validAt: new Date(Date.now() + 60_000).toISOString(),
        limit: 1,
    }, OWNER);
    assert.deepEqual(validTime.hits.map(({id}) => id), [activeId]);

    const explicit = await harness.memory.recall({
        query: 'nonautomatic review survivor',
        entities: ['OperatingRule'],
        limit: 1,
    }, OWNER);
    assert.deepEqual(explicit.hits.map(({id}) => id), [explicitId]);
});

void test('standing rules activate only for the current graph canonical system Team root', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [OPERATING_RULE, TEAM],
        relations: [ABOUT],
    });
    t.after(harness.close);
    const seeded = await harness.store.transaction(async (transaction) => {
        const rootLookalike = await transaction.nodes.Team.create({
            key: canonicalTeamKey('T1'),
            name: 'Root lookalike',
            summary: 'Uses the canonical key without system ownership.',
            links: [],
            tags: [],
            [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
        }, {id: 'team-root-lookalike'});
        const businessTeam = await transaction.nodes.Team.create({
            key: 'payments-business-team',
            name: 'Payments',
            summary: 'A business team that is not the graph root.',
            links: [],
            tags: [],
            [MEMORY_SOURCE_KIND_PROPERTY]: 'system',
        }, {id: 'team-business'});
        const rootRule = await transaction.nodes.OperatingRule.create(
            reviewedRuleProps('active', 0.8, 'The graph root rule.'),
            {id: 'rule-for-root'},
        );
        const businessRule = await transaction.nodes.OperatingRule.create(
            reviewedRuleProps('active', 0.9, 'The business team rule.'),
            {id: 'rule-for-business-team'},
        );
        await transaction.edges.about.create(
            {kind: 'OperatingRule', id: rootRule.id},
            {kind: 'Team', id: rootLookalike.id},
            {status: 'asserted', reason: 'claim_subject'},
            {id: 'about-root-rule'},
        );
        await transaction.edges.about.create(
            {kind: 'OperatingRule', id: businessRule.id},
            {kind: 'Team', id: businessTeam.id},
            {status: 'asserted', reason: 'claim_subject'},
            {id: 'about-business-rule'},
        );
        return {rootLookalike, rootRule};
    });

    const beforeTakeover = await harness.memory.listForStandingContext({
        entities: ['OperatingRule'],
        limit: 10,
        detail: 'title',
    }, OWNER);
    assert.deepEqual(beforeTakeover, [], 'a canonical key alone must not grant root authority');

    await harness.store.nodes.Team.update(seeded.rootLookalike.id, {
        [MEMORY_SOURCE_KIND_PROPERTY]: 'system',
    });
    const afterTakeover = await harness.memory.listForStandingContext({
        entities: ['OperatingRule'],
        limit: 10,
        detail: 'title',
    }, OWNER);
    assert.deepEqual(
        afterTakeover.map(({id}) => id),
        [seeded.rootRule.id],
        'a business Team is not globally active without explicit active context',
    );
});

void test('hidden reviewed rows do not consume the recorded-time candidate budget', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [OPERATING_RULE],
        history: true,
    });
    t.after(harness.close);
    await harness.store.transaction(async (transaction) => {
        for (let index = 0; index < HIDDEN_RECORDED_ROWS; index += 1) {
            await transaction.nodes.OperatingRule.create(
                reviewedRuleProps('proposed', 1),
                {id: `a-recorded-hidden-${String(index).padStart(3, '0')}`},
            );
        }
        await transaction.nodes.OperatingRule.create(
            reviewedRuleProps('active', 0.9),
            {id: 'z-recorded-active'},
        );
    });
    const asOf = await harness.store.recordedNow();
    assert.ok(asOf);

    const recalled = await harness.memory.recall({
        query: SEARCH_TEXT,
        entities: ['OperatingRule'],
        asOf,
        limit: 1,
    }, OWNER);
    assert.deepEqual(recalled.hits.map(({id}) => id), ['z-recorded-active']);
});
