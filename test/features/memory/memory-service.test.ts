import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity, defineRelation, type SproutEntity, type SproutRelation} from '@sprout/sdk';
import {z} from 'zod';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {AgentMemoryPolicy} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {MemoryService} from '../../../src/features/memory/memory.service';
import {MEMORY_REMEMBER_JOURNAL_KIND} from '../../../src/features/memory/memory-remember-journal';
import {MemoryAccessDeniedError, MemoryRequestError} from '../../../src/features/memory/memory.contracts';
import type {
    MemoryStore,
    MemoryStoreTransaction,
} from '../../../src/features/memory/memory-store.types';
import {context, createHarness, FULL_ACCESS_POLICY} from './memory-harness';

const TEAM_USER = context({teamId: 'T1', userId: 'U1'});
const OTHER_TEAM_USER = context({teamId: 'T2', userId: 'U2'});
const RAW_WRITE_METHODS_ARE_INTERNAL:
    Extract<'save' | 'update' | 'link', keyof MemoryService> extends never ? true : false = true;

void test('low-level graph writes are absent from the production MemoryService surface', () => {
    assert.equal(RAW_WRITE_METHODS_ARE_INTERNAL, true);
    for (const method of [
        'save',
        'update',
        'link',
        'seedEntryForTest',
        'updateEntryForTest',
        'linkEntriesForTest',
    ]) {
        assert.equal(method in MemoryService.prototype, false, `${method} leaked onto the prototype`);
    }
});

function requireKnowledgeEntity(name: string): SproutEntity {
    const descriptor = KNOWLEDGE_ENTITIES.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `knowledge entity ${name} is missing`);
    return descriptor;
}

const FACT_DESCRIPTOR = requireKnowledgeEntity('Fact');

function requireKnowledgeRelation(name: string): SproutRelation {
    const descriptor = KNOWLEDGE_RELATIONS.find((candidate) => candidate.name === name);
    assert.ok(descriptor, `knowledge relation ${name} is missing`);
    return descriptor;
}

const ABOUT_DESCRIPTOR = requireKnowledgeRelation('about');

function transactionInterleaver(): Readonly<{
    decorateStore(store: MemoryStore): MemoryStore;
    beforeNext(action: (store: MemoryStore) => Promise<void>): void;
    fired(): number;
}> {
    let next: ((store: MemoryStore) => Promise<void>) | null = null;
    let fired = 0;
    return {
        decorateStore: (store) => new Proxy(store, {
            get: (target, key) => {
                if (key === 'transaction') {
                    return async <T>(
                        run: (transaction: MemoryStoreTransaction) => Promise<T>,
                    ): Promise<T> => {
                        const action = next;
                        next = null;
                        if (action !== null) {
                            fired += 1;
                            await action(target);
                        }
                        return target.transaction(run);
                    };
                }
                const value = Reflect.get(target, key, target) as unknown;
                return typeof value === 'function' ? value.bind(target) : value;
            },
        }),
        beforeNext: (action) => {
            assert.equal(next, null, 'an interleaving is already armed');
            next = action;
        },
        fired: () => fired,
    };
}

const LOOSE_NOTE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-loose-note',
    name: 'LooseNote',
    description: 'A deliberately passthrough entity used to verify the store boundary.',
    schema: z.object({text: z.string().min(1)}).passthrough(),
    searchable: ['text'],
});

const LOOSE_RELATION_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/test-loose-relation',
    name: 'looseRelation',
    description: 'A deliberately passthrough relation used to verify retry ownership.',
    from: ['LooseNote'],
    to: ['LooseNote'],
    schema: z.object({label: z.string().min(1)}).passthrough(),
});

const CATALOG_MARKER_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-catalog-marker',
    name: 'CatalogMarker',
    description: 'A test-only additive entity used to change the active memory catalogue.',
    schema: z.object({value: z.string().min(1)}).strict(),
});

const ENGINE_OWNED_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-engine-owned',
    name: 'EngineOwned',
    description: 'A test-only entity writable by the engine but not by a model.',
    schema: z.object({value: z.string().min(1)}).strict(),
    model: {visibility: 'visible', write: 'denied'},
});

const ENGINE_OWNED_RELATION_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/test-engine-owned',
    name: 'engineOwnedRelation',
    description: 'A test-only relation writable by the engine but not by a model.',
    from: ['Note'],
    to: ['Note'],
    model: {visibility: 'visible', write: 'denied'},
});

const TEMPORAL_RELATION_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/test-temporal-relation',
    name: 'temporalRelation',
    description: 'A relation with an asserted world-time window.',
    from: ['Note'],
    to: ['Note'],
    expansion: {direction: 'out', transit: false, priority: 10},
    schema: z.object({
        validFrom: z.iso.datetime({offset: true}).optional(),
        validUntil: z.iso.datetime({offset: true}).optional(),
        status: z.string().min(1).max(32).optional(),
    }).strict(),
});

void test('a saved entry round-trips through the declared schema', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'WAL mode', body: 'Memory opens its database with WAL journaling.'},
        }, TEAM_USER);

        assert.equal(saved.entity, 'Note');
        assert.deepEqual(saved.data, {
            title: 'WAL mode',
            body: 'Memory opens its database with WAL journaling.',
            tags: [],
        });

        const [read] = await harness.memory.get({entity: 'Note', ids: [saved.id]}, TEAM_USER);
        assert.deepEqual(read.data, saved.data);
    } finally {
        harness.close();
    }
});

void test('semantic write facades reject model-write-denied graph definitions', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [ENGINE_OWNED_DESCRIPTOR],
        relations: [ENGINE_OWNED_RELATION_DESCRIPTOR],
    });
    t.after(harness.close);
    const engineOwned = await harness.seed.save({
        entity: 'EngineOwned',
        data: {value: 'projected'},
    }, TEAM_USER);
    const note = await harness.seed.save({
        entity: 'Note',
        data: {title: 'Seed', body: 'Only the test seed port may bypass model write policy.'},
    }, TEAM_USER);

    await assert.rejects(harness.memory.remember({
        candidates: [{
            ref: 'forbidden-entity',
            entity: 'EngineOwned',
            data: {value: 'model-authored'},
            relations: [],
        }],
    }, TEAM_USER), MemoryRequestError);
    await assert.rejects(harness.memory.correct({
        entity: 'EngineOwned',
        id: engineOwned.id,
        expectedVersion: engineOwned.version,
        data: {value: 'model-corrected'},
        reason: 'changed',
    }, TEAM_USER), MemoryRequestError);
    await assert.rejects(harness.memory.remember({
        candidates: [{
            ref: 'forbidden-relation',
            entity: 'Note',
            data: {title: 'Candidate', body: 'The relation is engine-owned.'},
            relations: [{
                relation: 'engineOwnedRelation',
                direction: 'out',
                target: {entity: 'Note', id: note.id},
            }],
        }],
    }, TEAM_USER), MemoryRequestError);
});

void test('a payload that violates the entity schema is rejected', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.seed.save({entity: 'Note', data: {title: 'no body'}}, TEAM_USER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.seed.save(
                {entity: 'Note', data: {title: 'a', body: 'b', unexpected: true}},
                TEAM_USER,
            ),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('passthrough package schemas cannot write engine-owned node or edge fields', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [LOOSE_NOTE_DESCRIPTOR],
        relations: [LOOSE_RELATION_DESCRIPTOR],
    });
    const retrying = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'loose-package-boundary',
    });
    try {
        const saved = await harness.seed.save({
            entity: 'LooseNote',
            data: {
                text: 'owned by U1',
                sproutUserId: 'U2',
                sproutSupersededBy: 'forged',
                sproutPropText: 'alias overwrite',
            },
        }, retrying);
        assert.deepEqual(saved.data, {text: 'owned by U1'});

        const request = {
            candidates: [
                {
                    ref: 'from',
                    entity: 'LooseNote',
                    data: {text: 'from'},
                    relations: [{
                        relation: 'looseRelation',
                        direction: 'out' as const,
                        target: {candidateRef: 'to'},
                        data: {label: 'safe', sproutUserId: 'U2'},
                    }],
                },
                {ref: 'to', entity: 'LooseNote', data: {text: 'to'}, relations: []},
            ],
        };
        const first = await harness.memory.remember(request, retrying);
        const retried = await harness.memory.remember(request, retrying);

        assert.equal(retried.relations[0]?.id, first.relations[0]?.id);
        assert.deepEqual(retried.relations[0]?.data, {label: 'safe'});
        const edges = await harness.store.edges.looseRelation.findFrom({
            kind: 'LooseNote',
            id: first.entries[0]?.id ?? '',
        });
        assert.equal(edges.length, 1);
        assert.equal(edges[0]?.data, undefined);
    } finally {
        harness.close();
    }
});

void test('an unknown entity is rejected with the known set', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.seed.save({entity: 'Absent', data: {}}, TEAM_USER),
            /Known entities: Team, Note, Ticket/u,
        );
    } finally {
        harness.close();
    }
});

void test('contract properties that collide with graph-reserved names survive a round trip', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-1', kind: 'bug', title: 'Crash on startup'},
        }, TEAM_USER);

        assert.deepEqual(saved.data, {id: 'PROJ-1', kind: 'bug', title: 'Crash on startup'});
        assert.notEqual(saved.id, 'PROJ-1');

        const hits = await harness.memory.search({query: 'crash', entities: ['Ticket']}, TEAM_USER);
        assert.equal(hits.length, 1);
        assert.deepEqual(hits[0].data, {id: 'PROJ-1', kind: 'bug', title: 'Crash on startup'});
    } finally {
        harness.close();
    }
});

void test('fulltext search ranks matches and ignores non-matching entries', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Deploy registry', body: 'The droplet deploy pushes tags into DOCR.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Approval policy', body: 'Critical actions require an explicit approval.'},
        }, TEAM_USER);

        const hits = await harness.memory.search({query: 'droplet DOCR'}, TEAM_USER);
        assert.equal(hits.length, 1);
        assert.equal(hits[0].data.title, 'Deploy registry');
    } finally {
        harness.close();
    }
});

void test('remember applies typed candidates and relations atomically in the team graph', async () => {
    const harness = await createHarness();
    try {
        const remembered = await harness.memory.remember({
            candidates: [
                {
                    ref: 'note',
                    entity: 'Note',
                    data: {title: 'Deploy cause', body: 'The registry credentials expired.'},
                    relations: [{
                        relation: 'relatesTo',
                        direction: 'out',
                        target: {candidateRef: 'ticket'},
                        data: {reason: 'root cause'},
                    }],
                },
                {
                    ref: 'ticket',
                    entity: 'Ticket',
                    data: {id: 'PROJ-500', kind: 'bug', title: 'Deploy fails'},
                    relations: [],
                },
            ],
        }, TEAM_USER);

        assert.equal(remembered.entries.length, 2);
        assert.equal(remembered.relations.length, 1);

        const recalled = await harness.memory.recall({
            query: 'deploy',
            includeRelations: true,
            includeContract: true,
        }, TEAM_USER);
        assert.equal(recalled.hits.length, 2);
        assert.ok((recalled.relations?.length ?? 0) >= 1);
        assert.match(recalled.contract?.memoryDefinitionDigest ?? '', /^sha256:[a-f0-9]{64}$/u);
        assert.equal(recalled.contract?.jsonSchema.type, 'object');
        assert.equal(recalled.contract?.omittedEntities, undefined);
    } finally {
        harness.close();
    }
});

void test('naming entities narrows the published contract but not the digest', async () => {
    const harness = await createHarness();
    try {
        const whole = await harness.memory.recall({
            query: 'deploy',
            includeRelations: false,
            includeContract: true,
        }, TEAM_USER);
        const narrow = await harness.memory.recall({
            query: 'deploy',
            entities: ['Note'],
            includeRelations: false,
            includeContract: true,
        }, TEAM_USER);

        const wholeJson = JSON.stringify(whole.contract?.jsonSchema);
        const narrowJson = JSON.stringify(narrow.contract?.jsonSchema);
        assert.ok(narrowJson.length < wholeJson.length, 'naming one kind must publish less');
        assert.match(narrowJson, /"Note"/u);
        assert.doesNotMatch(narrowJson, /"Ticket"/u);
        // The digest identifies the active definitions, so narrowing the view of them
        // must not make the caller think it is looking at a different graph.
        assert.equal(narrow.contract?.memoryDefinitionDigest, whole.contract?.memoryDefinitionDigest);
    } finally {
        harness.close();
    }
});

void test('a contract that cannot fit the result budget names what it left out', async () => {
    // The floor `mcp.toolResultMaxBytes` allows: too small for even one kind's schema and
    // its relation block, which is exactly the case that used to return
    // `tool_result_too_large` instead of a contract.
    const harness = await createHarness(undefined, {config: {mcpToolResultMaxBytes: 4_096}});
    try {
        const recalled = await harness.memory.recall({
            query: 'deploy',
            includeRelations: false,
            includeContract: true,
        }, TEAM_USER);

        const bytes = Buffer.byteLength(JSON.stringify(recalled.contract?.jsonSchema), 'utf8');
        assert.ok(bytes <= 2_048, `published ${bytes} bytes against a 4096-byte result budget`);
        const described = JSON.stringify(recalled.contract?.jsonSchema);
        for (const name of ['Note', 'Ticket']) {
            const isDescribed = described.includes(`"${name}"`);
            const isOmitted = (recalled.contract?.omittedEntities ?? []).includes(name);
            assert.ok(
                isDescribed !== isOmitted,
                `${name} must be either described or named as omitted, never both or neither`,
            );
        }
    } finally {
        harness.close();
    }
});

void test('workflow memory uses its explicit principal policy without an agent profile', async () => {
    const harness = await createHarness();
    try {
        const memory = harness.withoutPolicy();
        const workflowContext: McpToolContext = {
            origin: {
                kind: 'workflow',
                workflowName: 'plan-task',
                runId: 'workflow-run-1',
                stepId: 'memory-context',
            },
            teamId: 'T1',
            userId: 'U1',
            workflowName: 'plan-task',
            workflowRun: {id: 'workflow-run-1', workflowName: 'plan-task'},
            idempotencyKey: 'memory-action-1',
        };
        const remembered = await memory.rememberForWorkflow({
            candidates: [{
                ref: 'note',
                entity: 'Note',
                data: {title: 'Repository layout', body: 'Tests live under test/features.'},
                relations: [],
            }],
        }, workflowContext);

        const recalled = await memory.recallForWorkflow({
            anchor: {
                entity: 'Note',
                id: remembered.entries[0]?.id ?? '',
            },
            includeRelations: true,
        }, workflowContext);
        assert.equal(recalled.hits.length, 1);
        assert.equal(recalled.hits[0]?.data.title, 'Repository layout');
    } finally {
        harness.close();
    }
});

void test('workflow team memory still requires a team principal', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.withoutPolicy().rememberForWorkflow({
                candidates: [{
                    ref: 'note',
                    entity: 'Note',
                    data: {title: 'Repository layout', body: 'Tests live under test/features.'},
                    relations: [],
                }],
            }, {
                origin: {
                    kind: 'workflow',
                    workflowName: 'plan-task',
                    runId: 'workflow-run-1',
                    stepId: 'remember',
                },
                userId: 'U1',
                workflowName: 'plan-task',
                workflowRun: {id: 'workflow-run-1', workflowName: 'plan-task'},
            }),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('remember validates candidates against the active dynamic contract', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.memory.remember({
                candidates: [{
                    ref: 'invalid',
                    entity: 'Note',
                    data: {title: 'Missing body'},
                    relations: [],
                }],
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /active memory contract/u.test(error.message),
        );
    } finally {
        harness.close();
    }
});

void test('remember rolls back candidate nodes when a relation target is missing', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.memory.remember({
                candidates: [{
                    ref: 'rollback-note',
                    entity: 'Note',
                    data: {title: 'Atomic rollback marker', body: 'Must not survive.'},
                    relations: [{
                        relation: 'relatesTo',
                        direction: 'out',
                        target: {entity: 'Note', id: 'missing-target'},
                    }],
                }],
            }, TEAM_USER),
            /does not exist/u,
        );

        assert.deepEqual(
            await harness.memory.search({query: 'Atomic rollback marker'}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('remember may link to a readable target but rejects it once retired and rolls back', async () => {
    const harness = await createHarness();
    try {
        const target = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Shared target', body: 'Readable but not writable by the agent.'},
        }, TEAM_USER);
        const restricted = harness.withPolicy({
            read: true,
            write: true,
            forget: true,
            maxImportance: 1,
        });
        const linked = await restricted.remember({
            candidates: [{
                ref: 'valid-link',
                entity: 'Note',
                data: {title: 'Personal source', body: 'May link to shared knowledge.'},
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {entity: 'Note', id: target.id},
                }],
            }],
        }, TEAM_USER);
        assert.equal(linked.relations.length, 1);

        await harness.store.nodes.Note.update(target.id, {[MEMORY_RETRACTED_PROPERTY]: true});

        await assert.rejects(
            restricted.remember({
                candidates: [{
                    ref: 'must-rollback',
                    entity: 'Note',
                    data: {title: 'Atomic current guard', body: 'Must not survive.'},
                    relations: [{
                        relation: 'relatesTo',
                        direction: 'out',
                        target: {entity: 'Note', id: target.id},
                    }],
                }],
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /does not exist/u.test(error.message),
        );

        assert.deepEqual(
            await restricted.search({query: 'Atomic current guard'}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('public remember and correct reject deterministic sensitive content atomically', async () => {
    const harness = await createHarness();
    try {
        const target = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Safe target', body: 'This value must remain unchanged.'},
        }, TEAM_USER);
        const unsafeValues = [
            'Connect with postgres://sprout:super-secret@db.internal/app',
            'Charge card 4111 1111 1111 1111 for the renewal.',
            'Use provider token sk-abcdefghijklmnop for this request.',
        ];

        for (const [index, unsafe] of unsafeValues.entries()) {
            await assert.rejects(
                harness.memory.remember({
                    candidates: [{
                        ref: `unsafe-${index}`,
                        entity: 'Note',
                        data: {title: `Unsafe ${index}`, body: unsafe},
                        relations: [],
                    }],
                }, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError
                    && /sensitive content/u.test(error.message),
            );
            await assert.rejects(
                harness.memory.correct({
                    entity: 'Note',
                    id: target.id,
                    expectedVersion: target.version,
                    data: {body: unsafe},
                    reason: 'wrong',
                }, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError
                    && /sensitive content/u.test(error.message),
            );
        }

        const entries = await harness.memory.list({entities: ['Note'], limit: 25}, TEAM_USER);
        assert.equal(entries.length, 1);
        assert.equal(entries[0]?.id, target.id);
        assert.equal(entries[0]?.data.body, 'This value must remain unchanged.');
    } finally {
        harness.close();
    }
});

void test('model-facing reads omit legacy unsafe entries before relation expansion and stamping', async () => {
    const harness = await createHarness();
    try {
        const remembered = await harness.memory.remember({
            candidates: [{
                ref: 'safe',
                entity: 'Note',
                data: {title: 'Legacy safe source', body: 'Safe model-visible content.'},
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {candidateRef: 'unsafe'},
                }],
            }, {
                ref: 'unsafe',
                entity: 'Note',
                data: {title: 'Legacy unsafe target', body: 'Initially safe content.'},
                relations: [],
            }],
        }, TEAM_USER);
        const safe = remembered.entries.find((entry) => entry.data.title === 'Legacy safe source');
        const unsafe = remembered.entries.find((entry) => entry.data.title === 'Legacy unsafe target');
        assert.ok(safe);
        assert.ok(unsafe);
        await harness.store.nodes.Note.update(unsafe.id, {
            body: 'Authorization: Bearer sk-legacy-private-token-12345',
        });

        const raw = await harness.memory.list({entities: ['Note'], limit: 25}, TEAM_USER);
        assert.deepEqual(
            new Set(raw.map(({id}) => id)),
            new Set([safe.id, unsafe.id]),
            'generic state inspection must remain raw',
        );
        const standing = await harness.memory.listForStandingContext(
            {entities: ['Note'], limit: 25, detail: 'summary'},
            TEAM_USER,
        );
        assert.deepEqual(standing.map(({id}) => id), [safe.id]);

        const recalled = await harness.memory.recall({
            query: 'Legacy',
            includeRelations: true,
        }, TEAM_USER);
        assert.deepEqual(recalled.hits.map(({id}) => id), [safe.id]);
        assert.deepEqual(recalled.relations, []);

        const [safeAfter] = await harness.memory.get({entity: 'Note', ids: [safe.id]}, TEAM_USER);
        const [unsafeAfter] = await harness.memory.get({entity: 'Note', ids: [unsafe.id]}, TEAM_USER);
        assert.equal(safeAfter?.system.accessCount, 1);
        assert.equal(unsafeAfter?.system.accessCount, null);
        assert.match(String(unsafeAfter?.data.body), /legacy-private-token/u);
    } finally {
        harness.close();
    }
});

void test('unsafe legacy rows cannot consume recall or standing-context limits', async () => {
    const harness = await createHarness();
    try {
        const safe = await harness.memory.remember({
            candidates: [{
                ref: 'safe-tail',
                entity: 'Note',
                data: {title: 'Privacy ranked memory', body: 'Safe lower-ranked content.'},
                relations: [],
            }],
            intent: {importance: 0.1},
        }, TEAM_USER);
        const unsafe = await harness.memory.remember({
            candidates: [{
                ref: 'unsafe-head',
                entity: 'Note',
                data: {title: 'Privacy ranked memory', body: 'Initially safe top-ranked content.'},
                relations: [],
            }],
            intent: {importance: 0.9},
        }, TEAM_USER);
        const safeEntry = safe.entries[0];
        const unsafeEntry = unsafe.entries[0];
        assert.ok(safeEntry);
        assert.ok(unsafeEntry);
        await harness.store.nodes.Note.update(unsafeEntry.id, {
            body: 'Authorization: Bearer sk-legacy-ranked-private-12345',
        });

        const raw = await harness.memory.search({query: 'Privacy ranked memory', limit: 1}, TEAM_USER);
        assert.deepEqual(raw.map(({id}) => id), [unsafeEntry.id], 'the unsafe row must own the raw head');

        const recalled = await harness.memory.recall({
            query: 'Privacy ranked memory',
            limit: 1,
        }, TEAM_USER);
        assert.deepEqual(recalled.hits.map(({id}) => id), [safeEntry.id]);

        const standing = await harness.memory.listForStandingContext(
            {entities: ['Note'], limit: 1, detail: 'summary'},
            TEAM_USER,
        );
        assert.deepEqual(standing.map(({id}) => id), [safeEntry.id]);
    } finally {
        harness.close();
    }
});

void test('unsafe legacy neighbours cannot consume the model-facing relation budget', async () => {
    const harness = await createHarness(undefined, {
        config: {memoryRetrievalRelationLimit: 1},
    });
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Privacy relation hub', body: 'The safe anchor.'},
        }, TEAM_USER);
        const first = await harness.seed.save({
            entity: 'Note',
            data: {title: 'First relation neighbour', body: 'Initially safe content.'},
        }, TEAM_USER);
        const second = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Second relation neighbour', body: 'Initially safe content.'},
        }, TEAM_USER);
        for (const target of [first, second]) {
            await harness.seed.link({
                relation: 'relatesTo',
                from: {entity: 'Note', id: hub.id},
                to: {entity: 'Note', id: target.id},
            }, TEAM_USER);
        }
        const ordered = await harness.memory.neighbors({
            entity: 'Note',
            id: hub.id,
            direction: 'out',
            limit: 2,
        }, TEAM_USER);
        assert.equal(ordered.length, 2);
        const unsafeId = ordered[0]?.node.id;
        const safeId = ordered[1]?.node.id;
        assert.ok(unsafeId);
        assert.ok(safeId);
        await harness.store.nodes.Note.update(unsafeId, {
            body: 'Authorization: Bearer sk-legacy-related-private-12345',
        });

        const raw = await harness.memory.neighbors({
            entity: 'Note',
            id: hub.id,
            direction: 'out',
            limit: 1,
        }, TEAM_USER);
        assert.deepEqual(raw.map(({node}) => node.id), [unsafeId], 'the unsafe edge must be first');

        const recalled = await harness.memory.recall({
            anchor: {entity: 'Note', id: hub.id},
            includeRelations: true,
        }, TEAM_USER);
        assert.deepEqual(
            recalled.relations?.map(({node}) => node.id),
            [safeId],
        );
    } finally {
        harness.close();
    }
});

void test('remember uses deterministic node and relation ids for retries', async () => {
    const harness = await createHarness();
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'memory-call-1',
    });
    const request = {
        candidates: [
            {
                ref: 'stable-note',
                entity: 'Note',
                data: {title: 'Stable retry', body: 'One logical memory call.'},
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {candidateRef: 'stable-target'},
                    data: {reason: 'same logical operation'},
                }],
            },
            {
                ref: 'stable-target',
                entity: 'Note',
                data: {title: 'Separate anchor', body: 'The endpoint for the relation.'},
                relations: [],
            },
        ],
    } as const;
    try {
        const first = await harness.memory.remember(request, retryContext);
        const retry = await harness.memory.remember(request, retryContext);

        assert.deepEqual(
            retry.entries.map((entry) => entry.id),
            first.entries.map((entry) => entry.id),
        );
        assert.deepEqual(retry.entries.map((entry) => entry.action), ['created', 'created']);
        assert.equal(retry.historyStatus, 'available');
        assert.equal(retry.relations[0].id, first.relations[0].id);
        assert.equal((await harness.memory.search({query: 'Stable retry'}, TEAM_USER)).length, 1);
        const recalled = await harness.memory.recall({
            query: 'Stable retry',
            includeRelations: true,
        }, TEAM_USER);
        assert.equal(recalled.relations?.length, 1);
    } finally {
        harness.close();
    }
});

void test('remember writes one relation and history event for identical assertions from both endpoints', async (t) => {
    for (const idempotencyKey of ['duplicate-relations', undefined]) {
        await t.test(idempotencyKey === undefined ? 'without retry identity' : 'with retry identity', async (st) => {
            const harness = await createHarness();
            st.after(harness.close);
            const caller = context({teamId: 'T1', userId: 'U1', idempotencyKey});
            const request = {candidates: [
                {ref: 'from', entity: 'Note', data: {title: 'Source', body: 'One assertion.'}, relations: [
                    {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}},
                    {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}, data: {}},
                ]},
                {ref: 'to', entity: 'Note', data: {title: 'Target', body: 'The same assertion.'}, relations: [
                    {relation: 'relatesTo', direction: 'in', target: {candidateRef: 'from'}, data: {}},
                ]},
            ]} as const;
            const first = await harness.memory.remember(request, caller);
            assert.equal(first.relations.length, 1);
            const stored = await harness.store.edges.relatesTo.find();
            assert.equal(stored.length, 1);
            assert.equal(stored[0].id, first.relations[0].id);
            const history = await harness.history.listEvents({teamId: 'T1', operation: 'relation_added'});
            assert.equal(history.total, 1);
            assert.equal((await harness.history.listEvents({teamId: 'T1', operation: 'relation_changed'})).total, 0);
            if (idempotencyKey !== undefined) {
                const journal = (await harness.store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].find())[0];
                assert.deepEqual(journal.relations, first.relations.map(({relation, id}) => ({relation, id})));
                const replay = await harness.memory.remember(request, caller);
                assert.deepEqual(replay.relations, first.relations);
                assert.equal(replay.historyStatus, 'available');
                assert.deepEqual(await harness.store.edges.relatesTo.find(), stored);
                assert.deepEqual((await harness.history.listEvents({teamId: 'T1', operation: 'relation_added'})).items, history.items);
            }
        });
    }
});

void test('remember preserves different relation payloads, targets, types and endpoint order', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {relations: [TEMPORAL_RELATION_DESCRIPTOR]});
    t.after(harness.close);
    const result = await harness.memory.remember({candidates: [
        {ref: 'from', entity: 'Note', data: {title: 'Source', body: 'Distinct assertions.'}, relations: [
            {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}},
            {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}, data: {}},
            {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}, data: {reason: 'Another reason'}},
            {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'other'}},
            {relation: 'temporalRelation', direction: 'out', target: {candidateRef: 'to'}},
            {relation: 'relatesTo', direction: 'in', target: {candidateRef: 'to'}},
        ]},
        {ref: 'to', entity: 'Note', data: {title: 'Target', body: 'First endpoint.'}, relations: []},
        {ref: 'other', entity: 'Note', data: {title: 'Other', body: 'Second endpoint.'}, relations: []},
    ]}, context({teamId: 'T1', userId: 'U1', idempotencyKey: 'distinct-relations'}));
    assert.equal(result.relations.length, 5);
    assert.equal(new Set(result.relations.map(({id}) => id)).size, 5);
    assert.equal((await harness.store.edges.relatesTo.find()).length, 4);
    assert.equal((await harness.store.edges.temporalRelation.find()).length, 1);
    assert.equal((await harness.history.listEvents({teamId: 'T1', operation: 'relation_added'})).total, 5);
});

void test('remember replays preexisting duplicate relation receipts without rewriting their IDs or graph', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const caller = context({teamId: 'T1', userId: 'U1', idempotencyKey: 'historical-duplicate-relations'});
    const request = {candidates: [
        {ref: 'from', entity: 'Note', data: {title: 'Source', body: 'Historical assertion.'}, relations: [
            {relation: 'relatesTo', direction: 'out', target: {candidateRef: 'to'}},
        ]},
        {ref: 'to', entity: 'Note', data: {title: 'Target', body: 'Same historical assertion.'}, relations: [
            {relation: 'relatesTo', direction: 'in', target: {candidateRef: 'from'}},
        ]},
    ]} as const;
    const first = await harness.memory.remember(request, caller);
    const edge = first.relations[0];
    const duplicate = await harness.store.edges.relatesTo.create(
        {kind: edge.from.entity, id: edge.from.id},
        {kind: edge.to.entity, id: edge.to.id},
        edge.data,
        {id: 'preexisting-duplicate-edge'},
    );
    const historical = {...first, relations: [...first.relations, {...edge, id: duplicate.id}]};
    const journal = (await harness.store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].find())[0];
    const replayReceiptId = `${journal.id}:before-batch-deduplication`;
    assert.equal(harness.history.saveReplay('T1', replayReceiptId, historical), true);
    await harness.store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].update(journal.id, {
        replayReceiptId,
        relations: historical.relations.map(({relation, id}) => ({relation, id})),
    });
    const before = await harness.store.edges.relatesTo.find();
    const beforeHistory = await harness.history.listEvents({teamId: 'T1'});
    const replay = await harness.memory.remember(request, caller);
    assert.deepEqual(replay, {...historical, historyStatus: 'available'});
    assert.deepEqual(await harness.store.edges.relatesTo.find(), before);
    assert.deepEqual((await harness.history.listEvents({teamId: 'T1'})).items, beforeHistory.items);
});

void test('a delayed keyless remember replay does not resurrect a retracted revision', async () => {
    const harness = await createHarness();
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'delayed-keyless-remember',
    });
    const request = {
        candidates: [
            {
                ref: 'claim',
                entity: 'Note',
                data: {title: 'Deploy window', body: 'Deploy at 09:00.'},
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {candidateRef: 'anchor'},
                    data: {reason: 'same rollout'},
                }],
            },
            {
                ref: 'anchor',
                entity: 'Note',
                data: {title: 'Rollout', body: 'Production rollout.'},
                relations: [],
            },
        ],
    } as const;
    try {
        const first = await harness.memory.remember(request, retryContext);
        const claim = first.entries[0];
        const relation = first.relations[0];
        assert.ok(claim);
        assert.ok(relation);

        const corrected = await harness.memory.correct({
            entity: claim.entity,
            id: claim.id,
            expectedVersion: claim.version,
            data: {body: 'Deploy at 11:00.'},
            reason: 'wrong',
        }, TEAM_USER);
        const edgeBeforeReplay = await harness.store.edges.relatesTo.getById(relation.id);

        const replay = await harness.memory.remember(request, retryContext);

        assert.deepEqual(replay.entries, first.entries);
        assert.deepEqual(replay.relations, first.relations);
        assert.equal(replay.historyStatus, 'available');
        assert.deepEqual(
            await harness.store.edges.relatesTo.getById(relation.id),
            edgeBeforeReplay,
        );
        assert.equal(
            (await harness.memory.get({
                entity: corrected.entry.entity,
                ids: [corrected.entry.id],
            }, TEAM_USER))[0]
                ?.data.body,
            'Deploy at 11:00.',
        );
        assert.deepEqual(
            await harness.memory.get({entity: claim.entity, ids: [claim.id]}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('a delayed natural-key remember replay preserves a later correction', async () => {
    const harness = await createHarness();
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'delayed-natural-key-remember',
    });
    const request = {
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'OPS-71', kind: 'bug', title: 'Old incident title'},
            relations: [],
        }],
    } as const;
    try {
        const first = await harness.memory.remember(request, retryContext);
        const ticket = first.entries[0];
        assert.ok(ticket);

        await harness.memory.correct({
            entity: ticket.entity,
            id: ticket.id,
            expectedVersion: ticket.version,
            data: {title: 'Corrected incident title'},
            reason: 'wrong',
        }, TEAM_USER);

        const replay = await harness.memory.remember(request, retryContext);

        assert.equal(replay.entries[0]?.id, ticket.id);
        assert.equal(replay.entries[0]?.action, 'created');
        assert.equal(replay.entries[0]?.data.title, 'Old incident title');
        assert.equal(
            (await harness.memory.get({entity: ticket.entity, ids: [ticket.id]}, TEAM_USER))[0]
                ?.data.title,
            'Corrected incident title',
        );
    } finally {
        harness.close();
    }
});

void test('a remember idempotency key cannot be reused for a different request', async () => {
    const harness = await createHarness();
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'conflicting-remember-request',
    });
    const firstRequest = {
        candidates: [{
            ref: 'claim',
            entity: 'Note',
            data: {title: 'Immutable request', body: 'The first payload wins.'},
            relations: [],
        }],
    } as const;
    try {
        const first = await harness.memory.remember(firstRequest, retryContext);

        await assert.rejects(
            harness.memory.remember({
                candidates: [{
                    ...firstRequest.candidates[0],
                    data: {title: 'Immutable request', body: 'A conflicting replay.'},
                }],
            }, retryContext),
            /idempotency key was already committed with a different request/u,
        );

        const [stored] = await harness.memory.get(
            {entity: 'Note', ids: [first.entries[0]?.id ?? '']},
            TEAM_USER,
        );
        assert.equal(stored?.data.body, 'The first payload wins.');
    } finally {
        harness.close();
    }
});

void test('an exact remember replay stays a no-op after additive catalogue drift', async () => {
    let drifted = false;
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [CATALOG_MARKER_DESCRIPTOR],
        resolveDefinitions: (base) => drifted
            ? {...base, activationDigest: 'after-additive-drift'}
            : {
                ...base,
                activationDigest: 'before-additive-drift',
                entities: new Map(
                    [...base.entities].filter(([name]) => name !== 'CatalogMarker'),
                ),
            },
    });
    const retryContext = context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: 'remember-across-catalogue-drift',
    });
    const request = {
        candidates: [{
            ref: 'claim',
            entity: 'Note',
            data: {title: 'Stable replay', body: 'Original statement.'},
            relations: [],
        }],
    } as const;
    try {
        const first = await harness.memory.remember(request, retryContext);
        const claim = first.entries[0];
        assert.ok(claim);
        const corrected = await harness.memory.correct({
            entity: claim.entity,
            id: claim.id,
            expectedVersion: claim.version,
            data: {body: 'Corrected after the first commit.'},
            reason: 'wrong',
        }, TEAM_USER);

        drifted = true;
        assert.equal(
            (await harness.memory.describe(TEAM_USER)).entities
                .some(({entity}) => entity === 'CatalogMarker'),
            true,
        );
        const replay = await harness.memory.remember(request, retryContext);

        assert.equal(replay.memoryDefinitionDigest, first.memoryDefinitionDigest);
        assert.deepEqual(replay.entries, first.entries);
        assert.equal(
            (await harness.memory.get({
                entity: corrected.entry.entity,
                ids: [corrected.entry.id],
            }, TEAM_USER))[0]?.data.body,
            'Corrected after the first commit.',
        );
        assert.equal((await harness.store.nodes.Note.find()).length, 2);
    } finally {
        harness.close();
    }
});

void test('workflow-local retry keys cannot collide across run origins', async () => {
    const harness = await createHarness();
    const request = {
        candidates: [{
            ref: 'claim',
            entity: 'Note',
            data: {title: 'Workflow-local key', body: 'One independent execution.'},
            relations: [],
        }],
    } as const;
    const workflowContext = (runId: string): McpToolContext => context({
        origin: {
            kind: 'workflow',
            workflowName: 'deploy',
            runId,
            stepId: 'remember',
        },
        userId: 'U1',
        idempotencyKey: 'step-local-key',
    });
    try {
        const first = await harness.memory.remember(request, workflowContext('run-1'));
        const second = await harness.memory.remember(request, workflowContext('run-2'));

        assert.notEqual(second.entries[0]?.id, first.entries[0]?.id);
        assert.deepEqual(second.entries.map(({action}) => action), ['created']);
        assert.equal((await harness.store.nodes.Note.find()).length, 2);
    } finally {
        harness.close();
    }
});

void test('projection natural-key collisions cannot overwrite foreign provenance', async () => {
    const harness = await createHarness();
    const projectionContext = (runId: string): McpToolContext => context({
        teamId: 'T1',
        userId: 'U1',
        idempotencyKey: `projection:${runId}`,
        origin: {
            kind: 'workflow',
            workflowName: 'projection-test',
            runId,
            stepId: 'project-memory',
        },
        workflowRun: {id: runId, workflowName: 'projection-test'},
    });
    try {
        const owned = await harness.memory.rememberForProjection({
            candidates: [{
                ref: 'owned',
                entity: 'Ticket',
                data: {id: 'PROJ-WORKFLOW', kind: 'bug', title: 'Original workflow value'},
                relations: [],
            }],
        }, projectionContext('seed-workflow'));
        const explicit = await harness.memory.remember({
            candidates: [{
                ref: 'explicit',
                entity: 'Ticket',
                data: {id: 'PROJ-EXPLICIT', kind: 'bug', title: 'Explicit value'},
                relations: [],
            }],
        }, TEAM_USER);
        const formation = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-FORMATION', kind: 'bug', title: 'Formation value'},
        }, TEAM_USER);
        await harness.store.nodes.Ticket.update(formation.id, {
            [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
        });

        await assert.rejects(
            harness.memory.rememberForProjection({
                candidates: [{
                    ref: 'owned-update',
                    entity: 'Ticket',
                    data: {id: 'PROJ-WORKFLOW', kind: 'feature', title: 'Must roll back'},
                    relations: [],
                }, {
                    ref: 'explicit-collision',
                    entity: 'Ticket',
                    data: {id: 'PROJ-EXPLICIT', kind: 'feature', title: 'Must be refused'},
                    relations: [],
                }],
            }, projectionContext('explicit-collision')),
            MemoryAccessDeniedError,
        );
        await assert.rejects(
            harness.memory.rememberForProjection({
                candidates: [{
                    ref: 'formation-collision',
                    entity: 'Ticket',
                    data: {id: 'PROJ-FORMATION', kind: 'feature', title: 'Must be refused'},
                    relations: [],
                }],
            }, projectionContext('formation-collision')),
            MemoryAccessDeniedError,
        );

        const survivors = await harness.memory.get({
            entity: 'Ticket',
            ids: [owned.entries[0].id, explicit.entries[0].id, formation.id],
        }, TEAM_USER);
        assert.deepEqual(
            survivors.map((entry) => [entry.data.id, entry.data.title, entry.system.sourceKind]),
            [
                ['PROJ-WORKFLOW', 'Original workflow value', 'projection'],
                ['PROJ-EXPLICIT', 'Explicit value', 'agent_explicit'],
                ['PROJ-FORMATION', 'Formation value', 'formation_auto'],
            ],
        );
    } finally {
        harness.close();
    }
});

void test('team remember succeeds when policy allows team writes', async () => {
    const harness = await createHarness();
    const request = {
        candidates: [{
            ref: 'team-note',
            entity: 'Note',
            data: {title: 'Team convention', body: 'Use imperative commit messages.'},
            relations: [],
        }],
    };
    try {
        const remembered = await harness.memory.remember(request, TEAM_USER);
        assert.equal(remembered.entries[0]?.action, 'created');
    } finally {
        harness.close();
    }
});

void test('search without a query is rejected', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({entity: 'Note', data: {title: 'a', body: 'one'}}, TEAM_USER);
        await harness.seed.save({entity: 'Note', data: {title: 'b', body: 'two'}}, TEAM_USER);

        await assert.rejects(
            harness.memory.search({query: '', entities: ['Note']}, TEAM_USER),
            /requires a non-empty query/u,
        );
    } finally {
        harness.close();
    }
});

void test('canonical teammates share one team memory graph', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team preference', body: 'The team prefers concise answers.'},
        }, TEAM_USER);

        const teammate = context({teamId: 'T1', userId: 'U7'});
        assert.equal((await harness.memory.search({query: 'concise'}, teammate)).length, 1);
        assert.equal(
            (await harness.memory.get({entity: 'Note', ids: [saved.id]}, teammate)).length,
            1,
        );
    } finally {
        harness.close();
    }
});

void test('writes always target team and require a canonical team context', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save(
            {entity: 'Note', data: {title: 'a', body: 'one'}},
            TEAM_USER,
        );
        assert.equal(saved.action, 'created');

        await assert.rejects(
            harness.seed.save(
                {entity: 'Note', data: {title: 'b', body: 'two'}},
                context({teamId: undefined, userId: 'U5'}),
            ),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('update merges into the existing entry and keeps untouched properties', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Original', body: 'Body text', tags: ['deploy']},
        }, TEAM_USER);

        const updated = await harness.seed.update({
            entity: 'Note',
            id: saved.id,
            data: {title: 'Corrected'},
        }, TEAM_USER);

        assert.deepEqual(updated.data, {
            title: 'Corrected',
            body: 'Body text',
            tags: ['deploy'],
        });
    } finally {
        harness.close();
    }
});

void test('correct merges data in the selected team graph', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Original', body: 'Body text', tags: ['deploy']},
        }, TEAM_USER);

        const corrected = await harness.memory.correct({
            entity: 'Note',
            id: saved.id,
            expectedVersion: saved.version,
            data: {title: 'Corrected'},
            reason: 'wrong',
        }, TEAM_USER);

        assert.deepEqual(corrected.entry.data, {
            title: 'Corrected',
            body: 'Body text',
            tags: ['deploy'],
        });
    } finally {
        harness.close();
    }
});

void test('correct rolls back its data update when a relation cannot be applied', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Original correction target', body: 'Body text'},
        }, TEAM_USER);

        await assert.rejects(
            harness.memory.correct({
                entity: 'Note',
                id: saved.id,
                expectedVersion: saved.version,
                data: {title: 'Must roll back'},
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {entity: 'Note', id: 'missing-target'},
                }],
                reason: 'wrong',
            }, TEAM_USER),
            /does not exist/u,
        );

        const [after] = await harness.memory.get({entity: 'Note', ids: [saved.id]}, TEAM_USER);
        assert.equal(after.data.title, 'Original correction target');
    } finally {
        harness.close();
    }
});

void test('a teammate may update an existing explicit id in the shared team graph', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team note', body: 'Any authorized teammate may change it.'},
        }, TEAM_USER);

        const teammateUpdate = await harness.seed.save({
            entity: 'Note',
            id: saved.id,
            data: {title: 'Teammate correction'},
        }, context({teamId: 'T1', userId: 'U2'}));
        assert.equal(teammateUpdate.action, 'updated');

        const updated = await harness.seed.save({
            entity: 'Note',
            id: saved.id,
            data: {title: 'Corrected'},
        }, TEAM_USER);
        assert.equal(updated.action, 'updated');
        assert.deepEqual(updated.data, {
            title: 'Corrected',
            body: 'Any authorized teammate may change it.',
            tags: [],
        });
    } finally {
        harness.close();
    }
});

void test('correct and test seed writes reject a superseded id without mutating it', async () => {
    const harness = await createHarness();
    try {
        const stale = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Superseded exact target', body: 'Must remain untouched.'},
        }, TEAM_USER);
        const marked = await harness.store.nodes.Note.update(stale.id, {
            [MEMORY_SUPERSEDED_BY_PROPERTY]: 'replacement-id',
        });

        await assert.rejects(
            harness.memory.correct({
                entity: 'Note',
                id: stale.id,
                expectedVersion: marked.meta.version,
                data: {title: 'Changed by correct'},
                reason: 'wrong',
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /does not exist/u.test(error.message),
        );
        await assert.rejects(
            harness.seed.save({
                entity: 'Note',
                id: stale.id,
                data: {title: 'Changed by save'},
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /does not exist/u.test(error.message),
        );
        await assert.rejects(
            harness.seed.update({
                entity: 'Note',
                id: stale.id,
                data: {title: 'Changed by update'},
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /does not exist/u.test(error.message),
        );

        const after = await harness.store.nodes.Note.getById(stale.id);
        assert.ok(after !== null && after !== undefined);
        assert.equal(after.meta.version, marked.meta.version);
        assert.equal(after[MEMORY_SUPERSEDED_BY_PROPERTY], 'replacement-id');

        const retracted = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'RETRACTED-1', kind: 'bug', title: 'Withdrawn source'},
        }, TEAM_USER);
        const retractedMark = await harness.store.nodes.Ticket.update(retracted.id, {
            [MEMORY_RETRACTED_PROPERTY]: true,
        });
        await assert.rejects(
            harness.seed.save({
                entity: 'Ticket',
                data: {id: 'RETRACTED-1', kind: 'feature', title: 'Must not revive'},
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /does not exist/u.test(error.message),
        );
        const afterRetracted = await harness.store.nodes.Ticket.getById(retracted.id);
        assert.ok(afterRetracted !== null && afterRetracted !== undefined);
        assert.equal(afterRetracted.meta.version, retractedMark.meta.version);
        assert.equal(afterRetracted[MEMORY_RETRACTED_PROPERTY], true);
    } finally {
        harness.close();
    }
});

void test('linked entries are reachable in both directions', async () => {
    const harness = await createHarness();
    try {
        const note = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Cause', body: 'The registry credentials expired.'},
        }, TEAM_USER);
        const ticket = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-2', kind: 'bug', title: 'Deploy fails'},
        }, TEAM_USER);

        const edge = await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: note.id},
            to: {entity: 'Ticket', id: ticket.id},
            data: {reason: 'root cause'},
        }, TEAM_USER);
        assert.deepEqual(edge.from, {entity: 'Note', id: note.id});
        assert.deepEqual(edge.data, {reason: 'root cause'});

        const outgoing = await harness.memory.neighbors(
            {entity: 'Note', id: note.id, direction: 'out'},
            TEAM_USER,
        );
        assert.equal(outgoing.length, 1);
        assert.equal(outgoing[0].node.entity, 'Ticket');

        const incoming = await harness.memory.neighbors(
            {entity: 'Ticket', id: ticket.id, direction: 'in'},
            TEAM_USER,
        );
        assert.equal(incoming.length, 1);
        assert.equal(incoming[0].node.entity, 'Note');
    } finally {
        harness.close();
    }
});

void test('asserted relation windows are enforced before live relation limits', async () => {
    const harness = await createHarness(undefined, {
        relations: [TEMPORAL_RELATION_DESCRIPTOR],
        config: {memoryRetrievalRelationLimit: 1},
    });
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Temporal relation hub', body: 'The anchor.'},
        }, TEAM_USER);
        const expired = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Expired relation target', body: 'Historical only.'},
        }, TEAM_USER);
        const live = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Live relation target', body: 'Current relation.'},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'temporalRelation',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: expired.id},
            data: {validUntil: new Date(Date.now() - 60_000).toISOString()},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'temporalRelation',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: live.id},
            data: {status: 'asserted'},
        }, TEAM_USER);

        const neighbors = await harness.memory.neighbors({
            entity: 'Note',
            id: hub.id,
            direction: 'out',
            relations: ['temporalRelation'],
            limit: 1,
        }, TEAM_USER);
        assert.deepEqual(neighbors.map(({node}) => node.id), [live.id]);

        const recalled = await harness.memory.recall({
            anchor: {entity: 'Note', id: hub.id},
            includeRelations: true,
        }, TEAM_USER);
        assert.deepEqual(recalled.relations?.map(({node}) => node.id), [live.id]);
    } finally {
        harness.close();
    }
});

void test('link rechecks both endpoints and accepts a teammate replacement', async () => {
    const interleaver = transactionInterleaver();
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        decorateStore: interleaver.decorateStore,
    });
    try {
        const from = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Source', body: 'Owned by the original caller.'},
        }, TEAM_USER);
        const to = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Target', body: 'Will be replaced before the edge write.'},
        }, TEAM_USER);
        interleaver.beforeNext(async () => {
            await harness.memory.forget({entity: 'Note', id: to.id, mode: 'erase'}, TEAM_USER);
            await harness.seed.save({
                entity: 'Note',
                id: to.id,
                data: {title: 'Replacement', body: 'Belongs to another caller.'},
            }, context({teamId: 'T1', userId: 'U2'}));
        });

        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: from.id},
            to: {entity: 'Note', id: to.id},
        }, TEAM_USER);

        assert.equal(interleaver.fired(), 1);
        assert.equal(
            (await harness.store.edges.relatesTo.findFrom({kind: 'Note', id: from.id})).length,
            1,
        );
    } finally {
        harness.close();
    }
});

void test('link rejects sensitive relation data without writing an edge', async () => {
    const harness = await createHarness();
    try {
        const from = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Safe source', body: 'Must remain unlinked.'},
        }, TEAM_USER);
        const to = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Safe target', body: 'Must remain unlinked.'},
        }, TEAM_USER);

        for (const reason of [
            'Connect through redis://sprout:super-secret@cache.internal/0',
            'Use token sk-link-secret-123456 for this relation.',
        ]) {
            await assert.rejects(
                harness.seed.link({
                    relation: 'relatesTo',
                    from: {entity: 'Note', id: from.id},
                    to: {entity: 'Note', id: to.id},
                    data: {reason},
                }, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError
                    && /sensitive content/u.test(error.message),
            );
        }
        for (const endpoints of [{
            from: {entity: 'Note', id: 'sk-unsafe-source-id-123456'},
            to: {entity: 'Note', id: to.id},
        }, {
            from: {entity: 'Note', id: from.id},
            to: {entity: 'Note', id: 'sk-unsafe-target-id-123456'},
        }]) {
            await assert.rejects(
                harness.seed.link({relation: 'relatesTo', ...endpoints}, TEAM_USER),
                (error: unknown) => error instanceof MemoryRequestError
                    && /sensitive content/u.test(error.message),
            );
        }

        assert.deepEqual(
            await harness.store.edges.relatesTo.findFrom({id: from.id, kind: 'Note'}),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('forget rejects a sensitive reason before invalidation or erasure', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Keep me', body: 'Unsafe audit text must not retire this.'},
        }, TEAM_USER);
        const before = await harness.store.nodes.Note.getById(saved.id);
        assert.ok(before !== null && before !== undefined);

        await assert.rejects(
            harness.memory.forget({
                entity: 'Note',
                id: saved.id,
                reason: 'Authorization: Bearer token-secret-123456',
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /sensitive content/u.test(error.message),
        );
        await assert.rejects(
            harness.memory.forget({
                entity: 'Note',
                id: saved.id,
                mode: 'erase',
                reason: 'postgres://sprout:super-secret@db.internal/app',
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /sensitive content/u.test(error.message),
        );

        const after = await harness.store.nodes.Note.getById(saved.id);
        assert.ok(after !== null && after !== undefined);
        assert.equal(after.meta.version, before.meta.version);
        assert.equal(after.meta.validTo, undefined);
        assert.equal(after[MEMORY_INVALIDATED_REASON_PROPERTY], undefined);
    } finally {
        harness.close();
    }
});

void test('neighbors exposes team edges to a teammate', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Note', data: {title: 'a', body: 'one'},
        }, TEAM_USER);
        const second = await harness.seed.save({
            entity: 'Note', data: {title: 'b', body: 'two'},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: first.id},
            to: {entity: 'Note', id: second.id},
        }, TEAM_USER);

        assert.equal(
            (await harness.memory.neighbors({entity: 'Note', id: first.id}, TEAM_USER)).length,
            1,
        );
        assert.equal(
            (await harness.memory.neighbors(
                {entity: 'Note', id: first.id},
                context({teamId: 'T1', userId: 'U2'}),
            )).length,
            1,
        );
    } finally {
        harness.close();
    }
});

void test('forgetting a linked entry removes it and its edges', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Note', data: {title: 'a', body: 'one'},
        }, TEAM_USER);
        const second = await harness.seed.save({
            entity: 'Note', data: {title: 'b', body: 'two'},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: first.id},
            to: {entity: 'Note', id: second.id},
        }, TEAM_USER);

        // With restrict semantics this would throw; edges follow their endpoint.
        await harness.memory.forget({entity: 'Note', id: first.id}, TEAM_USER);

        assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [first.id]}, TEAM_USER), []);
        assert.deepEqual(
            await harness.memory.neighbors({entity: 'Note', id: second.id}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('forget rechecks the row and may erase a teammate replacement', async () => {
    const interleaver = transactionInterleaver();
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        decorateStore: interleaver.decorateStore,
    });
    try {
        const original = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Original', body: 'This row may be erased only by U1.'},
        }, TEAM_USER);
        interleaver.beforeNext(async () => {
            await harness.memory.forget({
                entity: 'Note',
                id: original.id,
                mode: 'erase',
            }, TEAM_USER);
            await harness.seed.save({
                entity: 'Note',
                id: original.id,
                data: {title: 'Replacement', body: 'This new row belongs to U2.'},
            }, context({teamId: 'T1', userId: 'U2'}));
        });

        await harness.memory.forget({
            entity: 'Note',
            id: original.id,
            mode: 'erase',
        }, TEAM_USER);

        assert.equal(interleaver.fired(), 1);
        assert.deepEqual(await harness.memory.get({
            entity: 'Note',
            ids: [original.id],
        }, TEAM_USER), []);
    } finally {
        harness.close();
    }
});

void test('erasing frees the natural key for a new entry', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-300', kind: 'bug', title: 'First take'},
        }, TEAM_USER);
        await harness.memory.forget({entity: 'Ticket', id: first.id, mode: 'erase'}, TEAM_USER);

        const second = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-300', kind: 'feature', title: 'Second take'},
        }, TEAM_USER);

        // A hard delete removes the uniqueness entry, so this is a fresh entry
        // rather than a resurrected one.
        assert.equal(second.action, 'created');
        assert.notEqual(second.id, first.id);
        assert.equal(
            (await harness.memory.search({query: 'Second take', entities: ['Ticket']}, TEAM_USER)).length,
            1,
        );
    } finally {
        harness.close();
    }
});

/**
 * The landmine, as a test. The uniqueness entry outlives the validity window,
 * so a natural-key write after an invalidation resolves to the EXPIRED row.
 * Without the revival that row keeps its `validTo`, and the entry the caller
 * believes it just wrote is invisible to every read that follows.
 */
void test('remembering a natural key again after invalidation resurrects the entry', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-301', kind: 'bug', title: 'First take'},
        }, TEAM_USER);
        const forgotten = await harness.memory.forget(
            {entity: 'Ticket', id: first.id, reason: 'closed by mistake'},
            TEAM_USER,
        );
        assert.equal(forgotten.mode, 'invalidate');
        assert.equal(typeof forgotten.validTo, 'string');
        assert.deepEqual(await harness.memory.get({entity: 'Ticket', ids: [first.id]}, TEAM_USER), []);

        const second = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-301', kind: 'feature', title: 'Second take'},
        }, TEAM_USER);

        assert.equal(second.action, 'resurrected');
        assert.equal(second.id, first.id);
        // The window reopens rather than restarting: one entry with one history.
        assert.equal(second.system.validTo, null);
        assert.equal(second.system.validFrom, first.system.validFrom);
        // And the entry is genuinely back: findable, readable, unmarked.
        const found = await harness.memory.get({entity: 'Ticket', ids: [first.id]}, TEAM_USER);
        assert.equal(found.length, 1);
        assert.equal(found[0].data.title, 'Second take');
        assert.equal(
            (await harness.memory.search({query: 'Second take', entities: ['Ticket']}, TEAM_USER)).length,
            1,
        );
    } finally {
        harness.close();
    }
});

void test('an invalidated entry survives for a valid-time read', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Superseded belief', body: 'The deploy window is on Friday.'},
        }, TEAM_USER);
        const before = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await harness.memory.forget({entity: 'Note', id: saved.id}, TEAM_USER);

        assert.deepEqual(await harness.memory.search({query: 'deploy window'}, TEAM_USER), []);
        const past = await harness.memory.recall(
            {query: 'deploy window', validAt: before},
            TEAM_USER,
        );
        assert.deepEqual(past.hits.map((hit) => hit.id), [saved.id]);
    } finally {
        harness.close();
    }
});

void test('a forgotten entry stops appearing in search and reads', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Temporary', body: 'This entry gets forgotten.'},
        }, TEAM_USER);

        await harness.memory.forget({entity: 'Note', id: saved.id}, TEAM_USER);

        assert.deepEqual(await harness.memory.search({query: 'forgotten'}, TEAM_USER), []);
        assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [saved.id]}, TEAM_USER), []);
    } finally {
        harness.close();
    }
});

void test('erase hard-deletes an entry from the active team graph', async () => {
    const harness = await createHarness();
    try {
        const teamEntry = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team retained', body: 'Shared memory can be erased by an authorized agent.'},
        }, TEAM_USER);

        const forgotten = await harness.memory.forget(
            {entity: 'Note', id: teamEntry.id, mode: 'erase'},
            TEAM_USER,
        );
        assert.equal(forgotten.mode, 'erase');
        assert.deepEqual(
            await harness.memory.get({entity: 'Note', ids: [teamEntry.id]}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

const ASSISTANT_POLICY: AgentMemoryPolicy = {
    read: true,
    write: true,
    forget: true,
    maxImportance: 1,
};

void test('an agent with write capability writes into its team graph', async () => {
    const harness = await createHarness(ASSISTANT_POLICY);
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Personal preference', body: 'Prefers concise answers.'},
        }, TEAM_USER);
        assert.equal(saved.action, 'created');
    } finally {
        harness.close();
    }
});

void test('a read-only agent cannot write memory', async () => {
    const harness = await createHarness({
        read: true,
        write: false,
        forget: false,
        maxImportance: 1,
    });
    try {
        await assert.rejects(
            harness.seed.save(
                {entity: 'Note', data: {title: 'a', body: 'b'}},
                TEAM_USER,
            ),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('a read-only agent reads team memory but cannot modify or forget it', async () => {
    const harness = await createHarness();
    try {
        const teamEntry = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team convention', body: 'Commit messages use imperative mood.'},
        }, TEAM_USER);

        const restricted = harness.withPolicy({
            read: true,
            write: false,
            forget: false,
            maxImportance: 1,
        });

        const hits = await restricted.search({query: 'imperative'}, TEAM_USER);
        assert.deepEqual(hits.map((hit) => hit.id), [teamEntry.id]);
        const read = await restricted.get({entity: 'Note', ids: [teamEntry.id]}, TEAM_USER);
        assert.equal(read.length, 1);

        await assert.rejects(
            harness.seedFor(restricted).update(
                {entity: 'Note', id: teamEntry.id, data: {title: 'Hijacked'}},
                TEAM_USER,
            ),
            MemoryAccessDeniedError,
        );
        await assert.rejects(
            restricted.forget({entity: 'Note', id: teamEntry.id}, TEAM_USER),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('an agent without memory policy cannot read the team graph', async () => {
    const harness = await createHarness();
    try {
        const teamEntry = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Org convention', body: 'Normally readable by everyone.'},
        }, TEAM_USER);

        assert.equal((await harness.memory.search({query: 'org convention'}, TEAM_USER)).length, 1);

        const restricted = harness.withoutPolicy();
        await assert.rejects(
            restricted.search({query: 'org convention'}, TEAM_USER),
            MemoryAccessDeniedError,
        );
        await assert.rejects(
            restricted.get({entity: 'Note', ids: [teamEntry.id]}, TEAM_USER),
            MemoryAccessDeniedError,
        );
    } finally {
        harness.close();
    }
});

void test('a team writer may link either direction between team entries', async () => {
    const harness = await createHarness();
    try {
        const teamNote = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team owned', body: 'Visible to the whole team.'},
        }, TEAM_USER);

        const restricted = harness.withPolicy(ASSISTANT_POLICY);
        const restrictedSeed = harness.seedFor(restricted);
        const ownNote = await restrictedSeed.save({
            entity: 'Note',
            data: {title: 'My follow-up', body: 'Relates to the team convention.'},
        }, TEAM_USER);

        const edge = await restrictedSeed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: ownNote.id},
            to: {entity: 'Note', id: teamNote.id},
        }, TEAM_USER);
        assert.deepEqual(edge.from, {entity: 'Note', id: ownNote.id});

        const reverse = await restrictedSeed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: teamNote.id},
            to: {entity: 'Note', id: ownNote.id},
        }, TEAM_USER);
        assert.deepEqual(reverse.from, {entity: 'Note', id: teamNote.id});
    } finally {
        harness.close();
    }
});

void test('legacy ownership fields are rejected as memory filters', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team fact', body: 'Shared knowledge about deploys.'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Private fact', body: 'Personal knowledge about deploys.'},
        }, TEAM_USER);

        assert.equal((await harness.memory.search({query: 'deploys'}, TEAM_USER)).length, 2);

        await assert.rejects(
            harness.memory.search({query: 'deploys', filter: {teamId: 'T1'}}, TEAM_USER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.memory.search({query: 'deploys', filter: {userId: 'U1'}}, TEAM_USER),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('ownership filters are rejected before policy-specific retrieval', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Team deploy', body: 'Team-only deploy guidance.'},
        }, TEAM_USER);
        const userOnly = harness.withPolicy({read: true, write: false, maxImportance: 1});

        await assert.rejects(
            userOnly.search({query: 'deploy', filter: {teamId: 'T1'}}, TEAM_USER),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('all legacy ownership filter names are retired', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.memory.search({query: 'anything', filter: {userId: 'U-someone-else'}}, TEAM_USER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.memory.search({query: 'anything', filter: {teamId: 'T-other'}}, TEAM_USER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.memory.search({query: 'anything', filter: {sessionId: 'S1'}}, TEAM_USER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.memory.search({query: 'anything', filter: {projectId: 1}}, TEAM_USER),
            /Memory filter does not support projectId/u,
        );
    } finally {
        harness.close();
    }
});

void test('team memory remains visible across conversation sessions', async () => {
    const harness = await createHarness();
    const inSession = context({teamId: 'T1', userId: 'U1', scopeId: 'S1'});
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Session note', body: 'Only this conversation needs it.'},
        }, inSession);

        assert.equal((await harness.memory.search({query: 'conversation'}, inSession)).length, 1);
        assert.equal(
            (await harness.memory.search(
                {query: 'conversation'},
                context({teamId: 'T1', userId: 'U1', scopeId: 'S2'}),
            )).length,
            1,
        );
        assert.equal((await harness.memory.search({query: 'conversation'}, TEAM_USER)).length, 1);
    } finally {
        harness.close();
    }
});

void test('a relation stores only its declared payload', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Note', data: {title: 'a', body: 'one'},
        }, TEAM_USER);
        const second = await harness.seed.save({
            entity: 'Note', data: {title: 'b', body: 'two'},
        }, TEAM_USER);

        const edge = await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: first.id},
            to: {entity: 'Note', id: second.id},
            data: {reason: 'same subject'},
        }, TEAM_USER);

        assert.deepEqual(edge.data, {reason: 'same subject'});
    } finally {
        harness.close();
    }
});

void test('relation neighbours count as recalled for retention access tracking', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note', data: {title: 'hub', body: 'anchor entry'},
        }, TEAM_USER);
        const neighbour = await harness.seed.save({
            entity: 'Note', data: {title: 'neighbour', body: 'used through its relation'},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: neighbour.id},
        }, TEAM_USER);

        await harness.memory.recall({
            anchor: {entity: 'Note', id: hub.id},
            includeRelations: true,
        }, TEAM_USER);

        const [stamped] = await harness.memory.get(
            {entity: 'Note', ids: [neighbour.id]},
            TEAM_USER,
        );
        assert.equal(stamped?.system.accessCount, 1);
        assert.ok(stamped?.system.lastAccessedAt);
    } finally {
        harness.close();
    }
});

void test('concurrent recalls share one throttled access stamp', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Concurrent recall', body: 'Only one access snapshot is due.'},
        }, TEAM_USER);

        await Promise.all(Array.from({length: 12}, () => harness.memory.recall({
            anchor: {entity: 'Note', id: saved.id},
        }, TEAM_USER)));

        const [stamped] = await harness.memory.get({entity: 'Note', ids: [saved.id]}, TEAM_USER);
        assert.equal(stamped?.system.accessCount, 1);
    } finally {
        harness.close();
    }
});

const NOTES_ONLY: AgentMemoryPolicy = {
    read: true,
    write: true,
    maxImportance: 1,
    entities: ['Note'],
};

void test('an entity outside the allowlist is invisible, not merely read-only', async () => {
    const harness = await createHarness();
    try {
        const ticket = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-9', kind: 'bug', title: 'Isolated subsystem ticket'},
        }, TEAM_USER);

        const isolated = harness.withPolicy(NOTES_ONLY);

        // Reported as unknown rather than forbidden, so one subsystem cannot
        // enumerate another subsystem's entity kinds.
        await assert.rejects(
            harness.seedFor(isolated).save(
                {entity: 'Ticket', data: {id: 'X', kind: 'bug', title: 'x'}},
                TEAM_USER,
            ),
            /Known entities: Note/u,
        );
        await assert.rejects(
            isolated.get({entity: 'Ticket', ids: [ticket.id]}, TEAM_USER),
            /Known entities: Note/u,
        );
        await assert.rejects(
            isolated.forget({entity: 'Ticket', id: ticket.id}, TEAM_USER),
            /Known entities: Note/u,
        );
        await assert.rejects(
            harness.seedFor(isolated).update(
                {entity: 'Ticket', id: ticket.id, data: {title: 'y'}},
                TEAM_USER,
            ),
            /Known entities: Note/u,
        );
    } finally {
        harness.close();
    }
});

void test('the catalog hides entities outside the allowlist', async () => {
    const harness = await createHarness();
    try {
        const isolated = harness.withPolicy(NOTES_ONLY);
        const catalog = await isolated.describe(TEAM_USER);
        const availableEntities = await isolated.listAvailableEntities(TEAM_USER);

        assert.deepEqual(catalog.entities.map((entity) => entity.entity), ['Note']);
        assert.deepEqual(availableEntities, [{
            entity: 'Note',
            description: 'A remembered fact.',
            payloadFields: ['title', 'body', 'tags'],
        }]);
    } finally {
        harness.close();
    }
});

void test('search never returns an entity outside the allowlist', async () => {
    const harness = await createHarness();
    try {
        await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-10', kind: 'bug', title: 'Shared keyword deploy'},
        }, TEAM_USER);
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'Shared keyword deploy', body: 'A note about deploy.'},
        }, TEAM_USER);

        assert.equal((await harness.memory.search({query: 'deploy'}, TEAM_USER)).length, 2);

        const isolated = harness.withPolicy(NOTES_ONLY);
        const hits = await isolated.search({query: 'deploy'}, TEAM_USER);
        assert.deepEqual(hits.map((hit) => hit.entity), ['Note']);

        // An explicit request for the hidden kind is rejected, not silently ignored.
        await assert.rejects(
            isolated.search({query: 'deploy', entities: ['Ticket']}, TEAM_USER),
            /Known entities: Note/u,
        );
    } finally {
        harness.close();
    }
});

void test('a relation is unusable when an endpoint kind is hidden', async () => {
    const harness = await createHarness();
    try {
        const noteOnly: AgentMemoryPolicy = {
            read: true,
            write: true,
            maxImportance: 1,
            entities: ['Note'],
        };
        const isolated = harness.withPolicy(noteOnly);
        const catalog = await isolated.describe(TEAM_USER);

        // relatesTo is unconstrained, while the engine-owned lifecycle relation
        // remains visible so a hidden successor cannot make a visible claim look current.
        assert.deepEqual(
            catalog.relations.map((relation) => relation.relation),
            ['relatesTo', 'supersedes'],
        );

        const isolatedSeed = harness.seedFor(isolated);
        const first = await isolatedSeed.save({
            entity: 'Note', data: {title: 'a', body: 'one'},
        }, TEAM_USER);
        const ticket = await harness.seed.save({
            entity: 'Ticket', data: {id: 'PROJ-11', kind: 'bug', title: 'hidden'},
        }, TEAM_USER);

        await assert.rejects(
            isolatedSeed.link({
                relation: 'relatesTo',
                from: {entity: 'Note', id: first.id},
                to: {entity: 'Ticket', id: ticket.id},
            }, TEAM_USER),
            /Known entities: Note/u,
        );
    } finally {
        harness.close();
    }
});

void test('neighbors skips entries of a hidden kind', async () => {
    const harness = await createHarness();
    try {
        const note = await harness.seed.save({
            entity: 'Note', data: {title: 'a', body: 'one'},
        }, TEAM_USER);
        const ticket = await harness.seed.save({
            entity: 'Ticket', data: {id: 'PROJ-12', kind: 'bug', title: 'hidden'},
        }, TEAM_USER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: note.id},
            to: {entity: 'Ticket', id: ticket.id},
        }, TEAM_USER);

        assert.equal(
            (await harness.memory.neighbors({entity: 'Note', id: note.id}, TEAM_USER)).length,
            1,
        );

        const isolated = harness.withPolicy(NOTES_ONLY);
        assert.deepEqual(
            await isolated.neighbors({entity: 'Note', id: note.id}, TEAM_USER),
            [],
        );
    } finally {
        harness.close();
    }
});

void test('an entity with an identity converges on one entry per key', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-100', kind: 'bug', title: 'Crash on startup'},
        }, TEAM_USER);
        assert.equal(first.action, 'created');

        const second = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-100', kind: 'bug', title: 'Crash on startup, reproduced'},
        }, TEAM_USER);
        assert.equal(second.action, 'updated');
        assert.equal(second.id, first.id);
        assert.equal(second.data.title, 'Crash on startup, reproduced');

        const hits = await harness.memory.search({query: 'reproduced', entities: ['Ticket']}, TEAM_USER);
        assert.equal(hits.length, 1);
    } finally {
        harness.close();
    }
});

void test('the same natural key converges inside one team graph', async () => {
    const harness = await createHarness();
    try {
        const teamEntry = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-200', kind: 'bug', title: 'Team view'},
        }, TEAM_USER);
        const ownEntry = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-200', kind: 'bug', title: 'My private view'},
        }, TEAM_USER);
        const otherTeam = await harness.seed.save({
            entity: 'Ticket',
            data: {id: 'PROJ-200', kind: 'bug', title: 'Another team view'},
        }, OTHER_TEAM_USER);

        assert.equal(new Set([teamEntry.id, ownEntry.id, otherTeam.id]).size, 2);
        assert.equal(teamEntry.action, 'created');
        assert.equal(ownEntry.action, 'updated');
        assert.equal(otherTeam.action, 'created');
    } finally {
        harness.close();
    }
});

void test('an entity without an identity creates a new entry every time', async () => {
    const harness = await createHarness();
    try {
        const first = await harness.seed.save({
            entity: 'Note', data: {title: 'same', body: 'same'},
        }, TEAM_USER);
        const second = await harness.seed.save({
            entity: 'Note', data: {title: 'same', body: 'same'},
        }, TEAM_USER);

        assert.equal(first.action, 'created');
        assert.equal(second.action, 'created');
        assert.notEqual(first.id, second.id);
    } finally {
        harness.close();
    }
});

function factCandidate(ref: string, statement: string) {
    return {
        ref,
        entity: 'Fact',
        data: {statement, tags: []},
        relations: [],
        attribute: 'release schedule',
        subject: {kind: 'team'},
    } as const;
}

void test('identical keyless Facts converge during memory_remember', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    try {
        const first = await harness.memory.remember({
            candidates: [factCandidate('first', 'The release train leaves on Tuesday.')],
        }, TEAM_USER);
        const second = await harness.memory.remember({
            candidates: [factCandidate('second', 'The release train leaves on Tuesday.')],
        }, TEAM_USER);

        assert.equal(first.entries[0]?.action, 'created');
        assert.equal(second.entries[0]?.action, 'found');
        assert.equal(second.entries[0]?.id, first.entries[0]?.id);
        assert.equal((await harness.store.nodes.Fact.find()).length, 1);
    } finally {
        harness.close();
    }
});

void test('an identical keyless Fact stays separate across team graphs', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    try {
        const first = await harness.memory.remember({
            candidates: [factCandidate('first', 'The release train leaves on Tuesday.')],
        }, context({agentName: 'assistant', teamId: 'T1', userId: 'U1'}));
        const second = await harness.memory.remember({
            candidates: [factCandidate('second', 'The release train leaves on Tuesday.')],
        }, context({agentName: 'assistant', teamId: 'T2', userId: 'U2'}));

        assert.equal(first.entries[0]?.action, 'created');
        assert.equal(second.entries[0]?.action, 'created');
        assert.notEqual(second.entries[0]?.id, first.entries[0]?.id);
        assert.equal((await harness.store.nodes.Fact.find()).length, 1);
    } finally {
        harness.close();
    }
});

void test('a newer explicit memory_remember cannot supersede the prior slot value', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    try {
        const first = await harness.memory.remember({
            candidates: [factCandidate('first', 'The release train leaves on Tuesday.')],
        }, TEAM_USER);
        const second = await harness.memory.remember({
            candidates: [factCandidate('second', 'We ship the weekly train every Tuesday.')],
        }, TEAM_USER);

        assert.deepEqual(
            [first.entries[0]?.action, second.entries[0]?.action],
            ['created', 'created'],
        );
        assert.notEqual(second.entries[0]?.id, first.entries[0]?.id);
        assert.deepEqual(
            (await harness.store.nodes.Fact.find()).map(({id}) => id),
            [first.entries[0]?.id],
        );
        assert.equal(
            (await harness.store.nodes.Fact.getById(
                second.entries[0]?.id ?? '',
                {temporalMode: 'includeEnded'},
            ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
            first.entries[0]?.id,
        );
    } finally {
        harness.close();
    }
});

void test('normalized Ежик and ёжик Facts share one digest', async () => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [FACT_DESCRIPTOR],
        relations: [ABOUT_DESCRIPTOR],
    });
    try {
        const first = await harness.memory.remember({
            candidates: [factCandidate('first', 'Ежик')],
        }, TEAM_USER);
        const second = await harness.memory.remember({
            candidates: [factCandidate('second', 'ёжик.')],
        }, TEAM_USER);

        assert.equal(second.entries[0]?.action, 'found');
        assert.equal(second.entries[0]?.id, first.entries[0]?.id);
        assert.equal((await harness.store.nodes.Fact.find()).length, 1);
    } finally {
        harness.close();
    }
});

void test('an explicit id still targets that exact entry', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note', data: {title: 'pinned', body: 'one'}, id: 'note-fixed',
        }, TEAM_USER);

        assert.equal(saved.id, 'note-fixed');
        assert.equal(saved.action, 'created');
        await assert.rejects(
            harness.seed.save({
                entity: 'Note',
                data: {title: 'unsafe id', body: 'Must not be written.'},
                id: 'sk-explicit-entry-id-123456',
            }, TEAM_USER),
            (error: unknown) => error instanceof MemoryRequestError
                && /sensitive content/u.test(error.message),
        );
    } finally {
        harness.close();
    }
});

void test('the catalog reports entities, relations and memory capabilities', async () => {
    const harness = await createHarness();
    try {
        const catalog = await harness.memory.describe(TEAM_USER);

        assert.deepEqual(
            catalog.entities.map((entity) => entity.entity).sort(),
            ['Note', 'Team', 'Ticket'],
        );
        assert.deepEqual(
            catalog.relations.map((relation) => relation.relation),
            ['relatesTo', 'supersedes'],
        );
        assert.deepEqual(catalog.access, {
            read: true,
            write: true,
            forget: true,
        });

        const note = catalog.entities.find((entity) => entity.entity === 'Note');
        assert.ok(note);
        assert.deepEqual(note.searchable, ['title', 'body']);
        assert.deepEqual(
            Object.keys((note.schema as {properties: Record<string, unknown>}).properties).sort(),
            ['body', 'tags', 'title'],
        );
    } finally {
        harness.close();
    }
});

void test('an absent agent memory policy exposes no graph capability', async () => {
    const harness = await createHarness();
    try {
        const denied = harness.withoutPolicy();
        await assert.rejects(denied.describe(TEAM_USER), /may not read/u);
        await assert.rejects(denied.search({query: 'anything'}, TEAM_USER), /may not read/u);
        await assert.rejects(
            harness.seedFor(denied).save(
                {entity: 'Note', data: {title: 'a', body: 'b'}},
                TEAM_USER,
            ),
            /may not read/u,
        );
    } finally {
        harness.close();
    }
});

void test('an entity left out of the published contract can still be written', async () => {
    // Narrowing is a description bound, not an authorization one: `remember` compiles the
    // whole selected contract to validate against, so a kind the caller never saw described
    // is still writable. Getting this wrong would turn a byte budget into a silent
    // permission model.
    const harness = await createHarness(undefined, {config: {mcpToolResultMaxBytes: 4_096}});
    try {
        const recalled = await harness.memory.recall({
            query: 'deploy',
            includeRelations: false,
            includeContract: true,
        }, TEAM_USER);
        const omitted = recalled.contract?.omittedEntities ?? [];
        assert.ok(omitted.length > 0, 'this budget must omit at least one kind');

        const written = await harness.memory.remember({
            candidates: [{
                ref: 'omitted-1',
                entity: omitted[0],
                data: omitted[0] === 'Ticket'
                    ? {id: 'OPS-1', kind: 'bug', title: 'Rotate the deploy key'}
                    : {title: 'Rotate the deploy key', body: 'The deploy key rotates quarterly.'},
                relations: [],
            }],
        }, TEAM_USER);
        assert.equal(written.entries.length, 1);
        assert.equal(written.entries[0].entity, omitted[0]);
    } finally {
        harness.close();
    }
});

/**
 * The store emits no `ORDER BY` once a `where` is present, so asking it for N rows returns
 * an arbitrary window and sorting that window afterwards yields "the newest of the oldest".
 * With more entries than the limit, a caller asking for the most recent ones used to get the
 * least recent ones instead — and formation reconciliation compares against exactly this set,
 * so it could never see what it had written and duplicated facts instead of converging.
 */
void test('list returns the newest entries, not the newest of an arbitrary window', async () => {
    const harness = await createHarness();
    try {
        const total = 12;
        for (let index = 0; index < total; index += 1) {
            await harness.seed.save({
                entity: 'Note',
                data: {title: `note-${String(index).padStart(2, '0')}`, body: `Entry number ${index}.`},
            }, TEAM_USER);
        }
        // Touch the oldest entry so recency and insertion order disagree.
        const oldest = await harness.memory.list({limit: total}, TEAM_USER);
        const target = oldest.find((entry) => entry.data.title === 'note-00');
        assert.ok(target);
        await harness.seed.update({
            entity: 'Note',
            id: target.id,
            data: {title: 'note-00', body: 'Touched last, so it is the most recent.'},
        }, TEAM_USER);

        const recent = await harness.memory.list({limit: 3}, TEAM_USER);
        assert.equal(recent.length, 3);
        assert.equal(recent[0].data.title, 'note-00', 'the most recently updated entry must come first');
        // The rest come from the newest end. Exactly which is not asserted: several writes
        // can land in the same millisecond, and the tie-break is by id.
        const oldestTitles = new Set(['note-01', 'note-02', 'note-03', 'note-04', 'note-05']);
        for (const entry of recent.slice(1)) {
            assert.ok(
                !oldestTitles.has(String(entry.data.title)),
                `${String(entry.data.title)} is from the oldest end and must not be in the newest three`,
            );
        }
    } finally {
        harness.close();
    }
});

/**
 * The standing block is clamped by bytes and its renderer drops the least important tail, so
 * whatever `list` truncates away first never gets a chance to be judged. Ordering the read by
 * recency handed the renderer the newest twenty-five and could evict the standing rule the
 * block exists to carry. Passive prompt injection is not an explicit memory access.
 */
void test('standing context reads by importance without recording an explicit access', async () => {
    const harness = await createHarness();
    try {
        const important = await harness.memory.remember({
            candidates: [{
                ref: 'rule',
                entity: 'Ticket',
                data: {id: 'RULE-1', kind: 'feature', title: 'Релизы уходят по вторникам'},
                relations: [],
            }],
            intent: {importance: 0.95},
        }, TEAM_USER);
        assert.equal(important.entries.length, 1);

        // Newer, and less important: under recency ordering these evict the rule above.
        for (let index = 0; index < 3; index += 1) {
            await harness.memory.remember({
                candidates: [{
                    ref: `noise-${index}`,
                    entity: 'Ticket',
                    data: {id: `NOISE-${index}`, kind: 'bug', title: `Мелочь ${index}`},
                    relations: [],
                }],
                intent: {importance: 0.1},
            }, TEAM_USER);
        }

        const standing = await harness.memory.listForStandingContext(
            {entities: ['Ticket'], limit: 1, detail: 'summary'},
            TEAM_USER,
        );
        assert.equal(standing.length, 1);
        assert.equal(standing[0].data.title, 'Релизы уходят по вторникам');

        const [afterStanding] = await harness.memory.get(
            {entity: 'Ticket', ids: [important.entries[0].id]},
            TEAM_USER,
        );
        assert.ok(afterStanding);
        assert.equal(afterStanding.system.accessCount, null);
        assert.equal(afterStanding.system.lastAccessedAt, null);

        // Plain `list` must not stamp: formation reconciliation reads through it, and a
        // comparison read is not a use.
        await harness.memory.list({entities: ['Ticket'], limit: 25}, TEAM_USER);
        const [afterList] = await harness.memory.get(
            {entity: 'Ticket', ids: [important.entries[0].id]},
            TEAM_USER,
        );
        assert.equal(afterList?.system.accessCount, null, 'enumerating is not recalling');
    } finally {
        harness.close();
    }
});
