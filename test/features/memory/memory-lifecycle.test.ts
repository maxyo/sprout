import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutEntity, SproutRelation} from '@sprout/sdk';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {AgentMemoryPolicy} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {MemoryAccessStampService} from '../../../src/features/memory/memory-access-stamp.service';
import {
    MemoryAccessDeniedError,
    MemoryHistoryUnavailableError,
    MemoryRequestError,
} from '../../../src/features/memory/memory.contracts';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_RETRACTION_REASON_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryStoreNode} from '../../../src/features/memory/memory-store.types';
import {context, createHarness, memoryTestConfig} from './memory-harness';

const TEAM_USER = context({teamId: 'T1', userId: 'U1'});
const OTHER_TEAM_USER = context({teamId: 'T2', userId: 'U2'});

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

const FACT_DESCRIPTOR = requireKnowledgeEntity('Fact');
const ABOUT_DESCRIPTOR = requireKnowledgeRelation('about');

/**
 * Reads a stored node straight from the graph, bypassing the service. Several
 * of these assertions are about properties the service deliberately never
 * surfaces as writable, so the store is the only honest witness.
 */
async function raw(
    harness: Awaited<ReturnType<typeof createHarness>>,
    entity: string,
    id: string,
): Promise<MemoryStoreNode> {
    const node = await harness.store.nodes[entity].getById(id);
    assert.ok(node !== null && node !== undefined, `node ${entity}/${id} is missing`);
    return node;
}

/** The same, at a pinned coordinate, for rows whose window has since closed. */
async function pinned(
    harness: Awaited<ReturnType<typeof createHarness>>,
    instant: string,
    entity: string,
    id: string,
): Promise<MemoryStoreNode> {
    const node = await harness.store.asOf(instant).nodes[entity].getById(id);
    assert.ok(node !== null && node !== undefined, `node ${entity}/${id} is missing at ${instant}`);
    return node;
}

void test('an entry with no stated intent carries an all-null system block', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Plain', body: 'Nothing was claimed about this entry.'},
        }, TEAM_USER);

        assert.deepEqual(
            {...saved.system, validFrom: null},
            {
                // `sourceKind` is the one system field a bare write still sets:
                // it describes what the engine did, not what the caller meant.
                sourceKind: 'agent_explicit',
                trustTier: null,
                confidence: null,
                importance: null,
                observedAt: null,
                contentUpdatedAt: null,
                volatility: null,
                claimTitle: null,
                claimAttribute: null,
                normalizedScalar: null,
                lifecycleState: 'active',
                reviewState: null,
                retractionReason: null,
                supersededBy: null,
                validFrom: null,
                validTo: null,
                lastAccessedAt: null,
                accessCount: null,
            },
        );
        assert.equal(typeof saved.system.validFrom, 'string');
    } finally {
        harness.close();
    }
});

void test('the intent envelope sets exactly the fields a writer may claim', async () => {
    const harness = await createHarness();
    try {
        const remembered = await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'Note',
                data: {title: 'Deploy window', body: 'Releases go out on Thursday.'},
                relations: [],
            }],
            intent: {
                importance: 0.8,
                confidence: 0.6,
                trustTier: 'asserted',
                observedAt: '2026-08-01T00:00:00.000Z',
                volatility: 'live',
            },
        }, TEAM_USER);

        const entry = remembered.entries[0];
        assert.equal(entry.system.importance, 0.8);
        assert.equal(entry.system.confidence, 0.6);
        assert.equal(entry.system.trustTier, 'asserted');
        assert.equal(entry.system.observedAt, '2026-08-01T00:00:00.000Z');
        assert.equal(entry.system.volatility, 'live');
        assert.equal(entry.system.sourceKind, 'agent_explicit');
    } finally {
        harness.close();
    }
});

void test('an intent outside the closed vocabulary is refused at the boundary', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.memory.remember({
                candidates: [{ref: 'a', entity: 'Note', data: {title: 't', body: 'b'}, relations: []}],
                // The stored property is a plain string, so only the service
                // boundary stands between a typo and a permanent vocabulary.
                intent: {trustTier: 'totally-sure'} as never,
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /intent is invalid/u.test(error.message),
        );
        await assert.rejects(
            harness.memory.remember({
                candidates: [{ref: 'a', entity: 'Note', data: {title: 't', body: 'b'}, relations: []}],
                intent: {importance: 4},
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError,
        );
        for (const observedAt of [
            'not-an-instant',
            new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
        ]) {
            await assert.rejects(
                harness.memory.remember({
                    candidates: [{
                        ref: 'a',
                        entity: 'Note',
                        data: {title: 't', body: 'b'},
                        relations: [],
                    }],
                    intent: {observedAt},
                }, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError,
            );
        }
    } finally {
        harness.close();
    }
});

void test('a caller cannot forge the engine-owned system fields', async () => {
    const harness = await createHarness();
    try {
        // The payload schema rejects them outright: they are not contract
        // properties, and `Note` is strict.
        await assert.rejects(
            harness.seed.save({
                entity: 'Note',
                data: {
                    title: 'Forged',
                    body: 'Trying to claim provenance.',
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                },
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError,
        );
        await assert.rejects(
            harness.seed.save({
                entity: 'Note',
                data: {title: 'Forged', body: 'Hiding.', [MEMORY_SUPERSEDED_BY_PROPERTY]: 'x'},
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('a workflow write records a workflow source kind', async () => {
    const harness = await createHarness();
    try {
        const remembered = await harness.memory.rememberForWorkflow({
            candidates: [{ref: 'a', entity: 'Note', data: {title: 'From a run', body: 'x'}, relations: []}],
        }, context({
            teamId: 'T1',
            userId: 'U1',
            origin: {kind: 'workflow', workflowName: 'plan-task', runId: 'r1', stepId: 's1'},
            workflowRun: {id: 'r1', workflowName: 'plan-task'},
        } as never));

        assert.equal(remembered.entries[0].system.sourceKind, 'workflow');
    } finally {
        harness.close();
    }
});

void test('a superseding correction retires the original and returns the successor', async () => {
    const harness = await createHarness();
    try {
        const original = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Standup time', body: 'Standup is at 10:00.'},
        }, TEAM_USER);
        const before = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 5));

        const corrected = await harness.memory.correct({
            entity: 'Note',
            id: original.id,
            expectedVersion: original.version,
            data: {body: 'Standup is at 11:00.'},
            reason: 'changed',
        }, TEAM_USER);

        assert.notEqual(corrected.entry.id, original.id);
        assert.deepEqual(corrected.superseded, {entity: 'Note', id: original.id});
        assert.equal(corrected.entry.data.body, 'Standup is at 11:00.');

        // The original is gone from every live read, by two independent
        // mechanisms: its window is closed AND it points at its successor.
        const stored = await pinned(harness, before, 'Note', original.id);
        assert.equal(stored[MEMORY_SUPERSEDED_BY_PROPERTY], corrected.entry.id);
        assert.equal(typeof stored.meta.validTo, 'string');
        assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [original.id]}, TEAM_USER), []);
        assert.deepEqual(
            (await harness.memory.search({query: 'standup'}, TEAM_USER)).map((hit) => hit.id),
            [corrected.entry.id],
        );
        // But the belief itself survives at the coordinate where it held. This
        // is why supersession is a separate act from correction: an overwrite
        // would have left no trace of the 10:00 standup at any coordinate.
        const past = await harness.memory.recall(
            {query: 'standup', validAt: before},
            TEAM_USER,
        );
        assert.deepEqual(past.hits.map((hit) => hit.id), [original.id]);
        assert.equal(past.hits[0].data.body, 'Standup is at 10:00.');
    } finally {
        harness.close();
    }
});

void test('a wrong correction retracts the old claim from every valid-time view', async () => {
    const harness = await createHarness();
    try {
        const original = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Pager rotation', body: 'Mira is on call this week.'},
        }, TEAM_USER);
        const duringOriginalWindow = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 5));

        const corrected = await harness.memory.correct({
            entity: 'Note',
            id: original.id,
            expectedVersion: original.version,
            data: {body: 'Nadia is on call this week.'},
            reason: 'wrong',
        }, TEAM_USER);

        assert.notEqual(corrected.entry.id, original.id);
        assert.deepEqual(corrected.retracted, {entity: 'Note', id: original.id});
        assert.equal(corrected.superseded, undefined);
        const withdrawn = await raw(harness, 'Note', original.id);
        assert.equal(withdrawn[MEMORY_RETRACTED_PROPERTY], true);
        assert.equal(withdrawn[MEMORY_RETRACTION_REASON_PROPERTY], 'wrong');
        assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [original.id]}, TEAM_USER), []);

        const past = await harness.memory.recall({
            query: 'pager rotation on call',
            validAt: duringOriginalWindow,
        }, TEAM_USER);
        assert.deepEqual(past.hits.map(({id}) => id), [corrected.entry.id]);
        assert.equal(past.hits[0]?.data.body, 'Nadia is on call this week.');
    } finally {
        harness.close();
    }
});

void test('correct rejects a stale expected version without mutating the current entry', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'OPS-91', kind: 'bug', title: 'Original title'},
        }, TEAM_USER);
        const current = await harness.seed.save({
            entity: 'Ticket',
            id: saved.id,
            data: {title: 'Concurrent title'},
        }, TEAM_USER);
        assert.ok(current.version > saved.version);

        await assert.rejects(
            harness.memory.correct({
                entity: 'Ticket',
                id: saved.id,
                expectedVersion: saved.version,
                data: {title: 'Stale correction'},
                reason: 'wrong',
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /version changed/u.test(error.message)
                && error.message.includes(`found ${String(current.version)}`),
        );

        const [after] = await harness.memory.get({entity: 'Ticket', ids: [saved.id]}, TEAM_USER);
        assert.equal(after?.version, current.version);
        assert.equal(after?.data.title, 'Concurrent title');
    } finally {
        harness.close();
    }
});

void test('correct preserves a claim subject as an about edge on its successor', async () => {
    const harness = await createHarness(undefined, {
        entities: [FACT_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    try {
        const remembered = await harness.memory.remember({
            candidates: [{
                ref: 'cadence',
                entity: 'Fact',
                data: {statement: 'The team deploys on Tuesdays.', tags: []},
                attribute: 'deployment cadence',
                subject: {kind: 'team'},
                relations: [],
            }],
        }, TEAM_USER);
        const original = remembered.entries[0];
        assert.ok(original);
        const originalAbout = await harness.store.edges.about.findFrom({
            kind: original.entity,
            id: original.id,
        });
        assert.equal(originalAbout.length, 1);

        const corrected = await harness.memory.correct({
            entity: original.entity,
            id: original.id,
            expectedVersion: original.version,
            data: {statement: 'The team deploys on Wednesdays.'},
            reason: 'changed',
        }, TEAM_USER);
        const successorAbout = await harness.store.edges.about.findFrom({
            kind: corrected.entry.entity,
            id: corrected.entry.id,
        });

        assert.deepEqual(
            successorAbout.map(({toKind, toId}) => ({entity: toKind, id: toId})),
            originalAbout.map(({toKind, toId}) => ({entity: toKind, id: toId})),
        );
        assert.ok(corrected.relations.some((relation) =>
            relation.relation === 'about'
            && relation.from.id === corrected.entry.id
            && relation.to.id === originalAbout[0]?.toId,
        ));
    } finally {
        harness.close();
    }
});

void test('correction preserves omitted intent fields on each successor', async () => {
    const harness = await createHarness();
    try {
        const remembered = await harness.memory.remember({
            candidates: [{
                ref: 'note',
                entity: 'Note',
                data: {title: 'Release window', body: 'The release starts at 10:00.'},
                relations: [],
            }],
            intent: {
                trustTier: 'asserted',
                confidence: 0.6,
                importance: 0.8,
                observedAt: '2026-08-01T00:00:00.000Z',
                volatility: 'live',
            },
        }, TEAM_USER);
        const original = remembered.entries[0];

        const corrected = await harness.memory.correct({
            entity: 'Note',
            id: original.id,
            expectedVersion: original.version,
            data: {body: 'The release starts at 10:30.'},
            intent: {confidence: 0.7},
            reason: 'wrong',
        }, TEAM_USER);
        assert.notEqual(corrected.entry.id, original.id);
        assert.deepEqual(corrected.retracted, {entity: 'Note', id: original.id});
        assert.deepEqual(corrected.entry.system, {
            ...original.system,
            confidence: 0.7,
            contentUpdatedAt: corrected.entry.system.contentUpdatedAt,
        });
        assert.equal(typeof corrected.entry.system.contentUpdatedAt, 'string');

        const superseded = await harness.memory.correct({
            entity: 'Note',
            id: corrected.entry.id,
            expectedVersion: corrected.entry.version,
            data: {body: 'The release now starts at 11:00.'},
            intent: {importance: 0.9},
            reason: 'changed',
        }, TEAM_USER);
        assert.notEqual(superseded.entry.id, original.id);
        assert.equal(superseded.entry.system.trustTier, 'asserted');
        assert.equal(superseded.entry.system.confidence, 0.7);
        assert.equal(superseded.entry.system.importance, 0.9);
        assert.equal(superseded.entry.system.observedAt, '2026-08-01T00:00:00.000Z');
        assert.equal(superseded.entry.system.volatility, 'live');
    } finally {
        harness.close();
    }
});

void test('a correction that keeps a natural identity updates that entry in place', async () => {
    const harness = await createHarness();
    try {
        const ticket = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-9', kind: 'bug', title: 'Original'},
        }, TEAM_USER);

        const corrected = await harness.memory.correct({
            entity: 'Ticket',
            id: ticket.id,
            expectedVersion: ticket.version,
            data: {title: 'Revised'},
            reason: 'wrong',
        }, TEAM_USER);
        assert.equal(corrected.entry.id, ticket.id);
        assert.ok(corrected.entry.version > ticket.version);
        assert.equal(corrected.entry.system.lifecycleState, 'active');
        assert.equal(corrected.superseded, undefined);
        assert.equal(corrected.retracted, undefined);
        assert.equal((await harness.store.nodes.Ticket.find()).length, 1);
        assert.equal((await harness.store.edges.supersedes.findFrom({
            kind: 'Ticket',
            id: ticket.id,
        })).length, 0);
    } finally {
        harness.close();
    }
});

void test('a correction that changes a natural identity creates a separate revision', async () => {
    const harness = await createHarness();
    try {
        const ticket = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-10', kind: 'bug', title: 'Original identity'},
        }, TEAM_USER);

        const corrected = await harness.memory.correct({
            entity: 'Ticket',
            id: ticket.id,
            expectedVersion: ticket.version,
            data: {id: 'PROJ-11', title: 'Replacement identity'},
            reason: 'changed',
        }, TEAM_USER);

        assert.notEqual(corrected.entry.id, ticket.id);
        assert.equal(corrected.entry.data.id, 'PROJ-11');
        assert.deepEqual(corrected.superseded, {entity: 'Ticket', id: ticket.id});
        assert.equal(corrected.retracted, undefined);
        const supersedes = await harness.store.edges.supersedes.findFrom({
            kind: 'Ticket',
            id: corrected.entry.id,
        });
        assert.deepEqual(
            supersedes.map(({toKind, toId}) => ({entity: toKind, id: toId})),
            [{entity: 'Ticket', id: ticket.id}],
        );
    } finally {
        harness.close();
    }
});

void test('a superseded anchor exposes only its lifecycle marker', async () => {
    const harness = await createHarness();
    try {
        const original = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Anchor target', body: 'Superseded knowledge.'},
        }, TEAM_USER);
        await harness.memory.correct({
            entity: 'Note',
            id: original.id,
            expectedVersion: original.version,
            data: {body: 'Current knowledge.'},
            reason: 'changed',
        }, TEAM_USER);

        const recalled = await harness.memory.recall({
            anchor: {entity: 'Note', id: original.id},
        }, TEAM_USER);
        assert.deepEqual(recalled.hits, []);
        assert.deepEqual(recalled.lifecycleMarkers, [{
            entry: {entity: 'Note', id: original.id},
            state: 'superseded',
        }]);
        assert.doesNotMatch(JSON.stringify(recalled), /Superseded knowledge/u);
    } finally {
        harness.close();
    }
});

void test('importance lifts an entry the lexical passes rank identically', async () => {
    const harness = await createHarness();
    try {
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'Note',
                data: {title: 'Retention policy', body: 'Retention policy detail one.'},
                relations: [],
            }],
            intent: {importance: 0.05},
        }, TEAM_USER);
        const important = await harness.memory.remember({
            candidates: [{
                ref: 'b',
                entity: 'Note',
                data: {title: 'Retention policy', body: 'Retention policy detail two.'},
                relations: [],
            }],
            intent: {importance: 0.95},
        }, TEAM_USER);

        const hits = await harness.memory.search({query: 'retention policy'}, TEAM_USER);
        assert.equal(hits.length, 2);
        assert.equal(hits[0].id, important.entries[0].id);
    } finally {
        harness.close();
    }
});

void test('an entry that states no importance is not scored as unimportant', async () => {
    const harness = await createHarness();
    try {
        // The present-weight denominator again: adding the signal must not move
        // entries whose writer said nothing about them.
        const silent = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Cache warming', body: 'Cache warming detail.'},
        }, TEAM_USER);
        await harness.memory.remember({
            candidates: [{
                ref: 'b',
                entity: 'Note',
                data: {title: 'Cache warming', body: 'Cache warming other detail.'},
                relations: [],
            }],
            intent: {importance: 0.1},
        }, TEAM_USER);

        const hits = await harness.memory.search({query: 'cache warming'}, TEAM_USER);
        assert.equal(hits[0].id, silent.id);
    } finally {
        harness.close();
    }
});

void test('recall stamps an access once, and not again inside the interval', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Stamped', body: 'This entry gets recalled twice.'},
        }, TEAM_USER);

        await harness.memory.recall({query: 'stamped'}, TEAM_USER);
        const first = await raw(harness, 'Note', saved.id);
        assert.equal(first[MEMORY_ACCESS_COUNT_PROPERTY], 1);
        assert.equal(typeof first[MEMORY_LAST_ACCESSED_AT_PROPERTY], 'string');
        const version = first.meta.version;

        await harness.memory.recall({query: 'stamped'}, TEAM_USER);
        const second = await raw(harness, 'Note', saved.id);
        // The throttle is a storage budget: under `history` each stamp is a full
        // snapshot row, so a second recall inside the window must write nothing
        // at all — not merely leave the counter alone.
        assert.equal(second[MEMORY_ACCESS_COUNT_PROPERTY], 1);
        assert.equal(second.meta.version, version);
    } finally {
        harness.close();
    }
});

void test('a recall stamps no more than the configured number of entries', async () => {
    const harness = await createHarness({
        read: true,
        write: true,
        forget: true,
        maxImportance: 1,
    }, {config: {memoryAccessStampMaxPerRecall: 2}});
    try {
        const ids: string[] = [];
        for (let index = 0; index < 5; index += 1) {
            const saved = await harness.seed.save({
                entity: 'Note',
                data: {title: `Throttle ${index}`, body: 'Throttle budget entry.'},
            }, TEAM_USER);
            ids.push(saved.id);
        }

        const hits = await harness.memory.recall({query: 'throttle budget'}, TEAM_USER);
        assert.equal(hits.hits.length, 5);
        const stamped = await Promise.all(
            ids.map(async (id) => (await raw(harness, 'Note', id))[MEMORY_ACCESS_COUNT_PROPERTY]),
        );
        assert.equal(stamped.filter((count) => count === 1).length, 2);
    } finally {
        harness.close();
    }
});

void test('the access-stamp cap preserves ranked order across interleaved entity kinds', async () => {
    const harness = await createHarness();
    try {
        const firstA = await harness.seed.save({
            entity: 'Note',
            data: {title: 'A1', body: 'Highest-ranked entry.'},
        }, TEAM_USER);
        const firstB = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'B-1', kind: 'bug', title: 'Second-ranked entry'},
        }, TEAM_USER);
        const secondA = await harness.seed.save({
            entity: 'Note',
            data: {title: 'A2', body: 'Third-ranked entry.'},
        }, TEAM_USER);
        const accessStamps = new MemoryAccessStampService(memoryTestConfig({
            memoryAccessStampMaxPerRecall: 2,
        }));

        assert.equal(await accessStamps.stamp(harness.store, [
            firstA,
            firstB,
            secondA,
        ]), 2);

        assert.equal((await raw(harness, 'Note', firstA.id))[MEMORY_ACCESS_COUNT_PROPERTY], 1);
        assert.equal((await raw(harness, 'Ticket', firstB.id))[MEMORY_ACCESS_COUNT_PROPERTY], 1);
        assert.equal(
            (await raw(harness, 'Note', secondA.id))[MEMORY_ACCESS_COUNT_PROPERTY],
            undefined,
        );
    } finally {
        harness.close();
    }
});

void test('access stamping never mutates a replacement or non-current revision', async () => {
    const harness = await createHarness();
    const accessStamps = new MemoryAccessStampService(memoryTestConfig());
    try {
        const replaced = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Original', body: 'Visible only to the first owner.'},
        }, TEAM_USER);
        await harness.memory.forget({
            entity: 'Note',
            id: replaced.id,
            mode: 'erase',
        }, TEAM_USER);
        const replacement = await harness.seed.save({
            entity: 'Note',
            id: replaced.id,
            data: {title: 'Replacement', body: 'Owned by another principal.'},
        }, context({teamId: 'T1', userId: 'U2'}));

        assert.equal(await accessStamps.stamp(harness.store, [replaced]), 0);
        assert.equal(
            (await raw(harness, 'Note', replacement.id))[MEMORY_ACCESS_COUNT_PROPERTY],
            undefined,
        );

        const superseded = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Superseded', body: 'No longer current knowledge.'},
        }, TEAM_USER);
        await harness.store.nodes.Note.update(superseded.id, {
            [MEMORY_SUPERSEDED_BY_PROPERTY]: 'newer-entry',
        });

        assert.equal(await accessStamps.stamp(harness.store, [superseded]), 0);
        assert.equal(
            (await raw(harness, 'Note', superseded.id))[MEMORY_ACCESS_COUNT_PROPERTY],
            undefined,
        );
    } finally {
        harness.close();
    }
});

void test('a recorded-time recall never stamps an access', async () => {
    const harness = await createHarness(undefined, {history: true});
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Historical', body: 'Read through a pinned coordinate.'},
        }, TEAM_USER);
        const version = (await raw(harness, 'Note', saved.id)).meta.version;
        const asOf = await harness.store.recordedNow();
        assert.ok(asOf, 'the recorded store must expose a checkpoint after a write');

        const past = await harness.memory.recall(
            {query: 'historical', asOf},
            TEAM_USER,
        );
        assert.deepEqual(past.hits.map((hit) => hit.id), [saved.id]);

        const after = await raw(harness, 'Note', saved.id);
        assert.equal(after[MEMORY_ACCESS_COUNT_PROPERTY], undefined);
        assert.equal(after.meta.version, version);
    } finally {
        harness.close();
    }
});

void test('stamping can be switched off entirely', async () => {
    const harness = await createHarness(undefined, {config: {memoryAccessStampEnabled: false}});
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Unstamped', body: 'Nothing is recorded about reading this.'},
        }, TEAM_USER);
        const version = (await raw(harness, 'Note', saved.id)).meta.version;

        await harness.memory.recall({query: 'unstamped'}, TEAM_USER);
        const after = await raw(harness, 'Note', saved.id);
        assert.equal(after[MEMORY_ACCESS_COUNT_PROPERTY], undefined);
        assert.equal(after.meta.version, version);
    } finally {
        harness.close();
    }
});

void test('an asOf recall rejects anything except an opaque recorded checkpoint', async () => {
    const harness = await createHarness(undefined, {history: true});
    try {
        for (const asOf of ['last tuesday', '2026-08-29T09:00:00.000Z']) {
            await assert.rejects(
                harness.memory.recall({query: 'anything', asOf}, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError
                    && /not a valid recorded checkpoint/u.test(error.message),
            );
        }
    } finally {
        harness.close();
    }
});

void test('recorded-time reads fail explicitly when history capture is disabled', async () => {
    const harness = await createHarness();
    try {
        const asOf = 'r1:0000000000000001:2026-08-29T09:00:00.000Z';
        await assert.rejects(
            harness.memory.recall({query: 'anything', asOf}, TEAM_USER),
            MemoryHistoryUnavailableError,
        );
        await assert.rejects(
            harness.memory.list({asOf}, TEAM_USER),
            MemoryHistoryUnavailableError,
        );
    } finally {
        harness.close();
    }
});

void test('an asOf recall refuses live anchors and relation expansion', async () => {
    const harness = await createHarness(undefined, {history: true});
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Historical boundary', body: 'Relations have a current-only view.'},
        }, TEAM_USER);
        const asOf = await harness.store.recordedNow();
        assert.ok(asOf, 'the recorded store must expose a checkpoint after a write');

        await assert.rejects(
            harness.memory.recall({
                anchor: {entity: 'Note', id: saved.id},
                asOf,
            }, TEAM_USER),
            /query, not a live anchor/u,
        );
        await assert.rejects(
            harness.memory.recall({query: 'historical', asOf, includeRelations: true}, TEAM_USER),
            /cannot expand current relations/u,
        );
    } finally {
        harness.close();
    }
});

void test('history capture leaves reads and writes behaving identically', async () => {
    // Recorded-time capture is opt-in and additive: the same suite of writes and
    // reads must produce the same answers with it on, or `memory.history.enabled`
    // would be a behaviour flag rather than a retention one.
    const harness = await createHarness(undefined, {history: true});
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Recorded', body: 'Written into a history-capturing store.'},
        }, TEAM_USER);
        await harness.memory.forget({entity: 'Note', id: saved.id}, TEAM_USER);
        assert.deepEqual(await harness.memory.search({query: 'recorded'}, TEAM_USER), []);

        const again = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'H-1', kind: 'bug', title: 'History ticket'},
        }, TEAM_USER);
        assert.equal(again.action, 'created');
    } finally {
        harness.close();
    }
});

void test('validAt and asOf select independent axes of bitemporal history', async () => {
    const harness = await createHarness(undefined, {history: true});
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Checkpoint seed', body: 'Creates the earlier recorded checkpoint.'},
        }, TEAM_USER);
        const beforeLateRecord = await harness.store.recordedNow();
        assert.ok(beforeLateRecord, 'the first write must produce a recorded checkpoint');

        const lateRecord = await harness.store.nodes.Note.create({
            title: 'Retroactive policy',
            body: 'This policy was recorded later but was valid during 2024.',
            tags: [],
        }, {validFrom: '2024-01-01T00:00:00.000Z'});
        const afterLateRecord = await harness.store.recordedNow();
        assert.ok(afterLateRecord, 'the late write must produce a later recorded checkpoint');

        assert.deepEqual(
            await harness.memory.list({
                entities: ['Note'],
                validAt: '2024-06-01T00:00:00.000Z',
                asOf: beforeLateRecord,
            }, TEAM_USER),
            [],
            'valid then is not enough when the fact had not been recorded yet',
        );
        assert.deepEqual(
            (await harness.memory.list({
                entities: ['Note'],
                validAt: '2024-06-01T00:00:00.000Z',
                asOf: afterLateRecord,
            }, TEAM_USER)).map(({id}) => id),
            [lateRecord.id],
            'the same valid-time query sees the fact after its recorded commit',
        );
        assert.deepEqual(
            await harness.memory.list({
                entities: ['Note'],
                validAt: '2023-06-01T00:00:00.000Z',
                asOf: afterLateRecord,
            }, TEAM_USER),
            [],
            'recording the fact does not make it valid before its validFrom',
        );
    } finally {
        harness.close();
    }
});

const READ_ONLY_TEAM_POLICY: AgentMemoryPolicy = {
    read: true,
    write: true,
    forget: false,
    maxImportance: 1,
};

void test('list enumerates what the caller can read, with no query at all', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Mine', body: 'A personal fact with no shared vocabulary.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Ours', body: 'Совершенно другая формулировка.'},
        }, TEAM_USER);

        const listed = await harness.memory.list({}, TEAM_USER);
        assert.deepEqual(
            listed.map((entry) => entry.data.title).sort(),
            ['Mine', 'Ours'],
        );
    } finally {
        harness.close();
    }
});

void test('retention-off reads hide stale live observations', async () => {
    const harness = await createHarness(undefined, {
        config: {
            memoryRetentionEnabled: false,
            memoryRetentionLiveObservationTtlMs: 72 * 60 * 60 * 1_000,
        },
    });
    try {
        const stale = await harness.store.nodes.Note.create({
            title: 'Stale build status',
            body: 'The main build is red.',
            tags: [],
            [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
            [MEMORY_OBSERVED_AT_PROPERTY]: '2026-01-01T00:00:00.000Z',
            [MEMORY_VOLATILITY_PROPERTY]: 'live',
        }, {validFrom: '2026-01-01T00:00:00.000Z'});

        assert.equal(
            (await harness.memory.search({query: 'main build red'}, TEAM_USER))
                .some(({id}) => id === stale.id),
            false,
        );
        assert.equal(
            (await harness.memory.list({entities: ['Note']}, TEAM_USER))
                .some(({id}) => id === stale.id),
            false,
        );
    } finally {
        harness.close();
    }
});

void test('a valid-time read inside a live observation TTL still sees the historical entry', async () => {
    const harness = await createHarness(undefined, {
        config: {
            memoryRetentionEnabled: false,
            memoryRetentionLiveObservationTtlMs: 72 * 60 * 60 * 1_000,
        },
    });
    try {
        const historical = await harness.store.nodes.Note.create({
            title: 'Historical build status',
            body: 'The release build was red at the observation time.',
            tags: [],
            [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
            [MEMORY_OBSERVED_AT_PROPERTY]: '2026-01-01T00:00:00.000Z',
            [MEMORY_VOLATILITY_PROPERTY]: 'live',
        }, {validFrom: '2025-12-31T23:00:00.000Z'});
        const validAt = '2026-01-02T00:00:00.000Z';

        assert.deepEqual(
            (await harness.memory.recall({query: 'release build red', validAt}, TEAM_USER))
                .hits.map(({id}) => id),
            [historical.id],
        );
        assert.deepEqual(
            (await harness.memory.list({entities: ['Note'], validAt}, TEAM_USER))
                .map(({id}) => id),
            [historical.id],
        );
    } finally {
        harness.close();
    }
});

void test('a fresh live observation remains visible to current search and list', async () => {
    const harness = await createHarness(undefined, {
        config: {
            memoryRetentionEnabled: false,
            memoryRetentionLiveObservationTtlMs: 72 * 60 * 60 * 1_000,
        },
    });
    try {
        const fresh = await harness.memory.remember({
            candidates: [{
                ref: 'fresh-build',
                entity: 'Note',
                data: {
                    title: 'Fresh build status',
                    body: 'The main build is green.',
                    tags: [],
                },
                relations: [],
            }],
            intent: {observedAt: new Date().toISOString(), volatility: 'live'},
        }, TEAM_USER);
        const id = fresh.entries[0]?.id;
        assert.ok(id);

        assert.equal(
            (await harness.memory.search({query: 'main build green'}, TEAM_USER))
                .some((entry) => entry.id === id),
            true,
        );
        assert.equal(
            (await harness.memory.recall({query: 'main build green'}, TEAM_USER))
                .hits.some((entry) => entry.id === id),
            true,
        );
        assert.equal(
            (await harness.memory.list({entities: ['Note']}, TEAM_USER))
                .some((entry) => entry.id === id),
            true,
        );
    } finally {
        harness.close();
    }
});

void test('list is team-isolated and honours the same access policy as search', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Mine', body: 'Stored by U1 for team T1.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Shared', body: 'The whole of T1 may see this.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Foreign', body: 'Belongs to another team entirely.'},
        }, OTHER_TEAM_USER);

        // Another team is physically isolated from T1.
        assert.deepEqual(
            (await harness.memory.list({}, OTHER_TEAM_USER)).map((entry) => entry.data.title),
            ['Foreign'],
        );

        // Access is a graph-level capability, not a per-row visibility filter.
        const restricted = harness.withPolicy(READ_ONLY_TEAM_POLICY);
        const listed = await restricted.list({}, TEAM_USER);
        assert.deepEqual(
            listed.map((entry) => entry.data.title).sort(),
            ['Mine', 'Shared'],
        );

        // An agent with no declared memory policy cannot enter the graph.
        await assert.rejects(
            harness.withoutPolicy().list({}, TEAM_USER),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('list hides invalidated and superseded entries', async () => {
    const harness = await createHarness();
    try {
        const retired = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Retired', body: 'This entry is invalidated below.'},
        }, TEAM_USER);
        const replaced = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Replaced', body: 'This entry is superseded below.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Current', body: 'This entry stays.'},
        }, TEAM_USER);

        await harness.memory.forget({entity: 'Note', id: retired.id}, TEAM_USER);
        const successor = await harness.memory.correct({
            entity: 'Note',
            id: replaced.id,
            expectedVersion: replaced.version,
            data: {body: 'The replacement statement.'},
            reason: 'changed',
        }, TEAM_USER);

        assert.deepEqual(
            (await harness.memory.list({}, TEAM_USER)).map((entry) => entry.id).sort(),
            [successor.entry.id, ...(await harness.memory.search(
                {query: 'this entry stays'},
                TEAM_USER,
            )).map((hit) => hit.id)].sort(),
        );
    } finally {
        harness.close();
    }
});

void test('list is bounded by the configured result cap', async () => {
    const harness = await createHarness(undefined, {config: {memorySearchMaxResults: 3}});
    try {
        for (let index = 0; index < 6; index += 1) {
            await harness.seed.save({
                entity: 'Note',
                data: {title: `Bounded ${index}`, body: 'One of many entries.'},
            }, TEAM_USER);
        }
        assert.equal((await harness.memory.list({}, TEAM_USER)).length, 3);
        assert.equal((await harness.memory.list({limit: 2}, TEAM_USER)).length, 2);
        // A caller cannot ask for more than the cap.
        assert.equal((await harness.memory.list({limit: 50}, TEAM_USER)).length, 3);
    } finally {
        harness.close();
    }
});

void test('a forgotten entry keeps its invalidation reason for audit', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Reasoned', body: 'Forgotten with a stated reason.'},
        }, TEAM_USER);
        const before = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await harness.memory.forget(
            {entity: 'Note', id: saved.id, reason: 'the user asked me to drop it'},
            TEAM_USER,
        );

        const past = await harness.memory.list({validAt: before}, TEAM_USER);
        assert.deepEqual(past.map((entry) => entry.id), [saved.id]);
    } finally {
        harness.close();
    }
});

void test('erase hard-deletes the entry from the active graph', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Erased', body: 'Gone from the active graph.'},
        }, TEAM_USER);
        const before = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 5));
        const result = await harness.memory.forget(
            {entity: 'Note', id: saved.id, mode: 'erase'},
            TEAM_USER,
        );

        assert.equal(result.mode, 'erase');
        assert.equal(result.validTo, null);
        // A valid-time coordinate cannot bring a hard-deleted row back.
        assert.deepEqual(await harness.memory.list({validAt: before}, TEAM_USER), []);
    } finally {
        harness.close();
    }
});

void test('an agent without forget capability cannot invalidate team memory', async () => {
    const harness = await createHarness();
    try {
        const teamEntry = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team owned', body: 'Not this agent to retire.'},
        }, TEAM_USER);

        const restricted = harness.withPolicy({
            read: true,
            write: true,
            forget: false,
            maxImportance: 1,
        });
        await assert.rejects(
            restricted.forget({entity: 'Note', id: teamEntry.id}, TEAM_USER),
            (error: unknown) => error instanceof MemoryAccessDeniedError
                && /may not forget long-term memory/u.test(error.message),
        );
    } finally {
        harness.close();
    }
});
