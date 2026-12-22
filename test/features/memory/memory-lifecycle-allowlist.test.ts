import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity, type SproutRelation} from '@sprout/sdk';
import {z} from 'zod';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {AgentMemoryPolicy} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {context, createHarness, FULL_ACCESS_POLICY} from './memory-harness';

const FACT_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-lifecycle-fact',
    name: 'Fact',
    description: 'A fact used to verify lifecycle visibility.',
    schema: z.object({
        statement: z.string().trim().min(1).max(8_000),
        tags: z.array(z.string()).max(32).default([]),
    }).strict(),
    searchable: ['statement'],
    preview: {title: {kind: 'field', field: 'statement'}},
});

const FACTS_ONLY: AgentMemoryPolicy = {
    read: true,
    write: true,
    maxImportance: 1,
    entities: ['Fact'],
};

const CALLER = context({teamId: 'T1', userId: 'U1'});

function coreRelation(name: 'contradicts'): SproutRelation {
    const relation = KNOWLEDGE_RELATIONS.find((candidate) => candidate.name === name);
    if (relation === undefined) throw new Error(`Missing core relation ${name}.`);
    return relation;
}

void test('case 128: a hidden contradiction produces only a redacted lifecycle marker', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT_DESCRIPTOR],
        relations: [coreRelation('contradicts')],
    });
    try {
        const fact = await harness.seed.save({
            entity: 'Fact',
            data: {statement: 'Atlas uses PostgreSQL for its primary database.'},
        }, CALLER);
        const hidden = await harness.seed.save({
            entity: 'Ticket',
            data: {
                id: 'SECRET-128',
                kind: 'bug',
                title: 'Atlas actually uses a classified storage engine',
            },
        }, CALLER);
        await harness.store.edges.contradicts.create(
            {kind: 'Fact', id: fact.id},
            {kind: 'Ticket', id: hidden.id},
            {},
        );

        const recalled = await harness.withPolicy(FACTS_ONLY).recall({
            query: 'Atlas PostgreSQL primary database',
        }, CALLER);

        assert.deepEqual(recalled.hits.map(({entity, id}) => ({entity, id})), [{
            entity: 'Fact',
            id: fact.id,
        }]);
        assert.deepEqual(recalled.lifecycleMarkers, [{
            entry: {entity: 'Fact', id: fact.id},
            state: 'contradicted',
        }]);
        const serialized = JSON.stringify(recalled);
        assert.doesNotMatch(serialized, /Ticket|SECRET-128|classified storage engine/u);
        assert.equal(serialized.includes(hidden.id), false);
    } finally {
        harness.close();
    }
});

void test('case 128: a hidden successor marks a matching readable fact as superseded', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities: [FACT_DESCRIPTOR]});
    try {
        const fact = await harness.seed.save({
            entity: 'Fact',
            data: {statement: 'Atlas deploys from the legacy release branch.'},
        }, CALLER);
        const hidden = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'SECRET-129', kind: 'feature', title: 'Private replacement'},
        }, CALLER);
        await harness.store.edges.supersedes.create(
            {kind: 'Ticket', id: hidden.id},
            {kind: 'Fact', id: fact.id},
            {},
        );

        const recalled = await harness.withPolicy(FACTS_ONLY).recall({
            query: 'Atlas legacy release branch',
        }, CALLER);

        assert.deepEqual(recalled.lifecycleMarkers, [{
            entry: {entity: 'Fact', id: fact.id},
            state: 'superseded',
        }]);
        const serialized = JSON.stringify(recalled);
        assert.doesNotMatch(serialized, /Ticket|SECRET-129|Private replacement/u);
        assert.equal(serialized.includes(hidden.id), false);
    } finally {
        harness.close();
    }
});

void test('a retired anchor returns its lifecycle marker without the hidden successor', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities: [FACT_DESCRIPTOR]});
    try {
        const fact = await harness.seed.save({
            entity: 'Fact',
            data: {statement: 'Atlas deploys from the old branch.'},
        }, CALLER);
        const hidden = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'SECRET-130', kind: 'feature', title: 'Hidden successor'},
        }, CALLER);
        await harness.store.nodes.Fact.update(
            fact.id,
            {[MEMORY_SUPERSEDED_BY_PROPERTY]: hidden.id},
            {validTo: new Date().toISOString()},
        );

        const recalled = await harness.withPolicy(FACTS_ONLY).recall({
            anchor: {entity: 'Fact', id: fact.id},
        }, CALLER);

        assert.deepEqual(recalled.hits, []);
        assert.deepEqual(recalled.lifecycleMarkers, [{
            entry: {entity: 'Fact', id: fact.id},
            state: 'superseded',
        }]);
        const serialized = JSON.stringify(recalled);
        assert.equal(serialized.includes(hidden.id), false);
        assert.doesNotMatch(serialized, /Ticket|Hidden successor/u);
    } finally {
        harness.close();
    }
});

void test('a retracted anchor returns a payload-free retraction marker', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities: [FACT_DESCRIPTOR]});
    try {
        const fact = await harness.seed.save({
            entity: 'Fact',
            data: {statement: 'A claim that its source later withdrew.'},
        }, CALLER);
        await harness.store.nodes.Fact.update(fact.id, {
            [MEMORY_RETRACTED_PROPERTY]: true,
        });

        const recalled = await harness.withPolicy(FACTS_ONLY).recall({
            anchor: {entity: 'Fact', id: fact.id},
        }, CALLER);

        assert.deepEqual(recalled.hits, []);
        assert.deepEqual(recalled.lifecycleMarkers, [{
            entry: {entity: 'Fact', id: fact.id},
            state: 'retracted',
        }]);
        assert.doesNotMatch(JSON.stringify(recalled), /source later withdrew/u);
    } finally {
        harness.close();
    }
});
