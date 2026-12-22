import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {MemoryFormationJobRepository} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {
    defineEntity,
    defineRelation,
    MEMORY_EMBEDDING_FIELD,
    type SproutEntity,
    type SproutRelation,
} from '@sprout/sdk';
import {z} from 'zod';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MemoryCandidateSchema, type MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import {
    restrictMemoryGraphDefinitions,
    type MemoryGraphDefinitions,
} from '../../../src/features/memory/memory-graph-definitions';
import {computeMemoryDefinitionDigest} from '../../../src/features/memory/memory-candidate-compiler';
import {
    EMPTY_MEMORY_ENTRY_SYSTEM,
    MemoryAccessDeniedError,
    MemoryRequestError,
    MemoryUnavailableError,
    type MemoryNode,
} from '../../../src/features/memory/memory.contracts';
import type {
    MemoryFormationProvenance,
    MemoryFormationExpectedNode,
    MemoryFormationPublishRequest,
    MemoryFormationPublishResult,
    MemoryService,
} from '../../../src/features/memory/memory.service';
import {
    MemoryFormationPublisherService,
} from '../../../src/features/memory/formation/memory-formation-publisher.service';
import {
    MemoryFormationPermanentError,
    isPermanentMemoryFormationError,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    memoryFormationEntryStateDigest,
    memoryFormationOperationId,
    MemoryFormationExecutionPlanSchema,
} from '../../../src/features/memory/formation/memory-formation-publication';
import {compareContradictionRank} from '../../../src/features/memory/retention/memory-retention-ranking';
import {MEMORY_FORMATION_JOURNAL_KIND} from '../../../src/features/memory/formation/memory-formation-journal';
import type {
    MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {snapshotMemoryFormationPolicy} from '../../../src/features/memory/formation/memory-formation-policy';
import {createHarness, context, FULL_ACCESS_POLICY} from './memory-harness';
import {MemoryHistoryChangeSnapshotSchema} from '../../../src/features/memory/history/memory-history.contracts';

const JOB_ID = 'd6f6e5b1-1c2a-4f3d-9a0b-7e5c4d3b2a19';

function formationContext(jobId = JOB_ID): McpToolContext {
    return context({
        origin: {kind: 'agent', agentName: 'memory-curator'},
        agentName: 'memory-curator',
        teamId: 'T1',
        userId: 'user-1',
        scopeId: 'slack:C1:thread-1',
        idempotencyKey: jobId,
    });
}

function provenance(maxImportance = 0.5, jobId = JOB_ID) {
    return {
        jobId,
        maxImportance,
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
    };
}

async function expectedNode(
    memory: MemoryService,
    ref: Readonly<{entity: string; id: string}>,
    readContext: McpToolContext = formationContext(),
): Promise<MemoryFormationExpectedNode> {
    const snapshots = await memory.listForFormationSnapshots(
        {entities: [ref.entity], limit: 200},
        readContext,
    );
    const snapshot = snapshots.find(({entry}) => entry.id === ref.id);
    assert.ok(snapshot);
    const {entry, revision} = snapshot;
    return {
        entity: entry.entity,
        id: entry.id,
        expectedVersion: revision,
        expectedStateDigest: memoryFormationEntryStateDigest(entry),
    };
}

function note(ref: string, title: string): MemoryCandidate {
    return {ref, entity: 'Note', data: {title, body: `${title} — подробности`}, relations: []};
}

void test('V2 formation receipt links the exact committed snapshot and replay adds no events', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const input = {candidates: [note('a', 'Frozen formation snapshot')]};
    const published = await harness.memory.rememberForFormation(input, formationContext(), provenance());
    assert.equal(published.receipt.version, 2);
    assert.equal(published.receipt.historyStatus, 'available');
    const change = published.receipt.changes?.[0]; assert.ok(change?.snapshotId);
    const snapshot = await harness.history.getSnapshot('T1', change.snapshotId);
    assert.equal(snapshot.status, 'available');
    const {action: _action, ...entry} = published.entries[0];
    if (snapshot.status === 'available') assert.deepEqual(MemoryHistoryChangeSnapshotSchema.parse(snapshot.payload),
        {version:2,kind:'memory_change',before:null,after:entry});
    assert.equal((await harness.history.listEvents({teamId:'T1'})).total, 1);
    const replayed = await harness.memory.rememberForFormation(input, formationContext(), provenance());
    assert.deepEqual(replayed.receipt, published.receipt);
    assert.equal((await harness.history.listEvents({teamId:'T1'})).total, 1);
});

for (const reason of ['changed','wrong'] as const) void test(`formation successor receipt (${reason}) retains the committed predecessor and replacement through replay`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(),'sprout-correction-receipt-'));
    const options = {history:true,databasePath:join(directory,'graph.sqlite'),appDatabasePath:join(directory,'app.sqlite')};
    let harness = await createHarness(undefined,options);
    t.after(() => { harness.close(); rmSync(directory,{recursive:true,force:true}); });
    const first = await harness.memory.rememberForFormation({candidates:[note('first','Original assertion')]},formationContext(),provenance());
    const {action: _action, ...original} = first.entries[0];
    const nextJob = '77b5ac3d-d415-46d7-8bfa-4b8ea3b8b2cc';
    const input = {candidates:[note('next','Replacement assertion')],targets:{next:{...await expectedNode(harness.memory,original),reason}}};
    const changed = await harness.memory.rememberForFormation(input,formationContext(nextJob),provenance(0.5,nextJob));
    assert.equal(changed.receipt.changes?.length,1);
    const receiptChange = changed.receipt.changes?.[0]; assert.ok(receiptChange?.snapshotId);
    assert.equal(receiptChange.action,'changed');
    const saved = await harness.history.getSnapshot('T1',receiptChange.snapshotId);
    if (saved.status !== 'available') assert.fail('Committed correction snapshot must exist.');
    const payload = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
    const {action: _changedAction, ...replacement} = changed.entries[0];
    assert.deepEqual(payload.before,original);
    assert.deepEqual(payload.after,replacement);
    assert.notEqual(payload.before?.id,payload.after?.id);
    harness.close();
    harness = await createHarness(undefined,options);
    const replay = await harness.memory.rememberForFormation(input,formationContext(nextJob),provenance(0.5,nextJob));
    assert.deepEqual(replay.receipt,changed.receipt);
    const reopenedSnapshot = await harness.history.getSnapshot('T1',receiptChange.snapshotId);
    if (reopenedSnapshot.status !== 'available') assert.fail('Both receipt versions must survive a disk reopen.');
    assert.deepEqual(reopenedSnapshot.payload,payload);
    const events = await harness.history.listEvents({teamId:'T1'});
    assert.equal(events.items.filter((event) => event.operation === 'created' || event.operation === 'changed').length, 2);
    assert.equal(events.items.filter((event) => event.operation === 'relation_added').length, reason === 'changed' ? 1 : 0);
    assert.equal(events.items.find((event)=>event.operation==='changed')?.snapshotId,receiptChange.snapshotId);
});

void test('formation identity update receipt preserves both committed versions of the same node', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const initialInput = {candidates:[{ref:'ticket',entity:'Ticket',data:{id:'ID-1',kind:'bug',title:'Initial identity value'},relations:[]}]};
    const initial = await harness.memory.rememberForFormation(initialInput,formationContext(),provenance());
    const {action: _action, ...original} = initial.entries[0];
    const nextJob = '46c4a1bb-d0bc-46a4-9a94-6f56cf383fdf';
    const updated = await harness.memory.rememberForFormation({candidates:[{...initialInput.candidates[0],data:{id:'ID-1',kind:'bug',title:'Updated identity value'}}],
        targets:{ticket:{...await expectedNode(harness.memory,original),reason:'changed'}}},
        formationContext(nextJob),provenance(0.5,nextJob));
    const change = updated.receipt.changes?.[0]; assert.ok(change?.snapshotId);
    assert.equal(change.action,'changed');
    const saved = await harness.history.getSnapshot('T1',change.snapshotId);
    if (saved.status !== 'available') assert.fail('Both versions must be retained.');
    const payload = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
    const {action: _updatedAction, ...current} = updated.entries[0];
    assert.deepEqual(payload.before,original);
    assert.deepEqual(payload.after,current);
    assert.equal(payload.before?.id,payload.after?.id);
});

void test('the formation commit journal stays outside public memory definitions and reads', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    await harness.memory.rememberForFormation(
        {candidates: [note('a', 'Journal publication boundary')]},
        formationContext(),
        provenance(),
    );

    const catalog = await harness.memory.describe(owner);
    assert.equal(
        catalog.entities.some(({entity}) => entity === MEMORY_FORMATION_JOURNAL_KIND),
        false,
    );
    assert.equal(
        (await harness.memory.list({}, owner))
            .some(({entity}) => entity === MEMORY_FORMATION_JOURNAL_KIND),
        false,
    );
});

void test('formation stamps every entry it writes as automatic and clamps its importance', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    const published = await harness.memory.rememberForFormation(
        {candidates: [note('a', 'Работает в UTC+3')], intent: {importance: 1}},
        formationContext(),
        provenance(0.4),
    );

    assert.equal(published.entries.length, 1);
    const entry = published.entries[0];
    assert.ok(entry);
    assert.equal(entry.system.sourceKind, 'formation_auto');
    assert.equal(entry.system.importance, 0.4);
    assert.deepEqual(published.blocked, []);
});

void test('formation resolves source and subject tokens into canonical graph evidence', async (t) => {
    const claimNote = defineEntity({
        id: 'sprout://entities/test-claim-note',
        name: 'Note',
        description: 'A subject-bearing remembered claim.',
        schema: z.object({
            title: z.string().trim().min(1).max(200),
            body: z.string().trim().min(1).max(4_000),
            tags: z.array(z.string()).max(8).default([]),
        }).strict(),
        searchable: ['title', 'body'],
        preview: {title: {kind: 'claim'}, summaryField: 'body'},
        claim: {},
    });
    const entityNames = new Set([
        'Person',
        'PrincipalIdentity',
        'ConversationSource',
        'MessageSource',
        'AgentRunSource',
        'ExternalSource',
    ]);
    const relationNames = new Set([
        'messageInConversation',
        'authoredBy',
        'evidencedBy',
        'about',
        'aliasOf',
    ]);
    const harness = await createHarness(undefined, {
        entities: [claimNote, ...CORE_ENTITIES.filter(({name}) => entityNames.has(name))],
        relations: KNOWLEDGE_RELATIONS.filter(({name}) => relationNames.has(name)),
    });
    t.after(harness.close);
    const published = await harness.memory.rememberForFormation({
        candidates: [{
            ...note('claim', 'Релиз по вторникам'),
            attribute: 'release_schedule',
            evidenceRefs: ['source:m1'],
            subject: {kind: 'refs', refs: ['subject:a1']},
            externalEvidence: [{
                kind: 'confluence',
                locator: 'https://confluence.example/space/release-policy',
                externalId: 'release-policy',
                label: 'Release policy',
            }],
        }],
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m1',
                sourceType: 'slack',
                sessionId: 'C1:thread-1',
                messageId: '1710000000.001',
                sessionNumber: 3,
                messageNumber: 7,
                role: 'user',
                observedAt: '2026-08-30T10:00:00.000Z',
                contentDigest: `sha256:${'a'.repeat(64)}`,
                author: {
                    ref: 'subject:a1',
                    platform: 'slack',
                    externalId: 'U-ext',
                    canonicalUserId: 'U-canonical',
                    displayName: 'Макс',
                },
            }, {
                kind: 'agent_run',
                ref: 'source:r1',
                runId: '42',
                agentName: 'assistant',
                model: 'gpt-5.4',
            }],
        },
    }, formationContext(), provenance());

    const claim = published.entries[0];
    assert.ok(claim);
    const secondJobId = 'e68c49a1-acde-4ed8-a88a-90d39277d8a8';
    const second = await harness.memory.rememberForFormation({
        candidates: [{
            ...note('second-claim', 'Релиз согласует тот же пользователь'),
            attribute: 'release_approver',
            evidenceRefs: ['source:m2'],
            subject: {kind: 'refs', refs: ['subject:a1']},
        }],
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m2',
                sourceType: 'slack',
                sessionId: 'C1:thread-1',
                messageId: '1710000000.002',
                sessionNumber: 3,
                messageNumber: 8,
                role: 'user',
                observedAt: '2026-08-30T10:01:00.000Z',
                contentDigest: `sha256:${'b'.repeat(64)}`,
                author: {
                    ref: 'subject:a1',
                    platform: 'slack',
                    externalId: 'U-ext',
                    canonicalUserId: 'U-canonical',
                    displayName: 'Макс',
                },
            }],
        },
    }, formationContext(secondJobId), provenance(0.5, secondJobId));
    assert.equal(second.entries.length, 1);
    const messages = await harness.store.nodes.MessageSource.find();
    assert.equal(messages.length, 2);
    const firstMessage = messages.find(({messageId}) => messageId === '1710000000.001');
    assert.equal(firstMessage?.sessionId, 'C1:thread-1');
    assert.equal(firstMessage?.sessionNumber, 3);
    assert.equal(firstMessage?.messageNumber, 7);
    assert.equal(firstMessage?.[MEMORY_SOURCE_KIND_PROPERTY], 'system');
    assert.equal((await harness.store.nodes.ConversationSource.find()).length, 1);
    const identities = await harness.store.nodes.PrincipalIdentity.find();
    assert.equal(identities.length, 1);
    assert.equal((await harness.store.nodes.Person.find()).length, 1);
    assert.equal((await harness.store.nodes.AgentRunSource.find()).length, 1);
    assert.equal((await harness.store.nodes.ExternalSource.find()).length, 1);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({
        kind: 'Note',
        id: claim.id,
    })).length, 2);
    assert.equal((await harness.store.edges.about.findFrom({
        kind: 'Note',
        id: claim.id,
    })).length, 1);
    assert.equal((await harness.store.edges.authoredBy.findFrom({
        kind: 'MessageSource',
        id: firstMessage?.id ?? '',
    })).length, 1);
    assert.equal((await harness.store.edges.aliasOf.findFrom({
        kind: 'PrincipalIdentity',
        id: identities[0]?.id ?? '',
    })).length, 1);

    const readable = harness.withPolicy(FULL_ACCESS_POLICY);
    const topicalMiss = await readable.searchForPromptContext({
        query: 'telephone accessories',
        entities: ['Note'],
    }, context({userId: 'U-canonical'}));
    assert.deepEqual(topicalMiss, []);
    const personalized = await readable.searchForPromptContext({
        query: 'telephone accessories',
        entities: ['Note'],
        fallback: 'user',
    }, context({userId: 'U-canonical'}));
    assert.deepEqual(
        personalized.map((entry) => entry.data.title).sort(),
        ['Макс: release_approver', 'Макс: release_schedule'],
    );
    const supplemented = await readable.searchForPromptContext({
        query: 'согласует пользователь',
        entities: ['Note'],
        fallback: 'user',
        limit: 2,
    }, context({userId: 'U-canonical'}));
    assert.deepEqual(
        supplemented.map((entry) => entry.data.title),
        ['Макс: release_approver', 'Макс: release_schedule'],
        'the topical hit stays first while user fallback fills the reserved tail',
    );
    const otherUser = await readable.searchForPromptContext({
        query: 'telephone accessories',
        entities: ['Note'],
        fallback: 'user',
    }, context({userId: 'U-other'}));
    assert.deepEqual(otherUser, []);

    await readable.remember({
        candidates: [{
            ...note('team-phone', 'Telephone accessories are stored in the team cabinet.'),
            attribute: 'storage_location',
            subject: {kind: 'team'},
        }],
    }, context({userId: 'U-other'}));
    const saturated = await readable.searchForPromptContext({
        query: 'telephone accessories',
        entities: ['Note'],
        fallback: 'user',
        limit: 1,
    }, context({userId: 'U-canonical'}));
    assert.equal(
        saturated[0]?.data.title,
        'Team: storage_location',
        'a single result slot belongs to the matching topical hit',
    );
});

void test('automatic writers cannot persist verified trust', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const workflowContext = context({
        agentName: 'assistant',
        userId: 'user-1',
        origin: {
            kind: 'workflow',
            workflowName: 'memory-clamp',
            runId: 'workflow-run-1',
            stepId: 'remember',
        },
        workflowRun: {id: 'workflow-run-1', workflowName: 'memory-clamp'},
    });
    const request = {
        candidates: [note('verified', 'Automatic trust claim')],
        intent: {trustTier: 'verified' as const},
    };

    const formation = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const workflow = await harness.memory.rememberForWorkflow(request, workflowContext);
    const projection = await harness.memory.rememberForProjection(request, {
        ...workflowContext,
        idempotencyKey: 'projection-trust-clamp',
    });

    assert.deepEqual(
        [formation.entries[0], workflow.entries[0], projection.entries[0]]
            .map((entry) => entry?.system.trustTier),
        ['observed', 'observed', 'observed'],
    );
});

void test('formation cannot win contradiction ranking with verified trust', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const explicit = await harness.memory.remember({
        candidates: [note('explicit', 'Releases are allowed on Friday')],
        intent: {trustTier: 'asserted'},
    }, context({agentName: 'assistant', userId: 'user-1'}));
    const jobId = '9c086b7e-7955-47d7-bcab-67220f74f715';
    const automatic = await harness.memory.rememberForFormation({
        candidates: [note('automatic', 'Releases are blocked on Friday')],
        intent: {trustTier: 'verified'},
    }, formationContext(jobId), provenance(0.5, jobId));
    const explicitNode = await harness.store.nodes.Note.getById(explicit.entries[0]?.id ?? '');
    const automaticNode = await harness.store.nodes.Note.getById(automatic.entries[0]?.id ?? '');
    assert.ok(explicitNode && automaticNode);

    assert.equal(automaticNode[MEMORY_TRUST_TIER_PROPERTY], 'observed');
    assert.ok(compareContradictionRank(explicitNode, automaticNode) > 0);
});

void test('formation aborts document embedding before its graph transaction starts', async (t) => {
    const controller = new AbortController();
    let providerCalled = false;
    const vectorNote = defineEntity({
        id: 'sprout://entities/test-formation-vector-note',
        name: 'FormationVectorNote',
        description: 'A formation write with a vector slot.',
        schema: z.object({title: z.string(), body: z.string()}).strict(),
        searchable: ['title', 'body'],
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: 3}],
    });
    const harness = await createHarness(undefined, {
        embeddingProvider: {
            model: 'test-formation-abort',
            dimensions: 3,
            async embed(texts, options) {
                providerCalled = true;
                assert.equal(options?.signal, controller.signal);
                controller.abort(new Error('stop staged publication'));
                return texts.map(() => [1, 2, 3]);
            },
        },
        entities: [vectorNote],
    });
    t.after(harness.close);

    await assert.rejects(
        harness.memory.rememberForFormation(
            {candidates: [{
                ref: 'a',
                entity: 'FormationVectorNote',
                data: {title: 'Must not reach the graph', body: 'Aborted before commit'},
                relations: [],
            }]},
            formationContext(),
            provenance(),
            {signal: controller.signal},
        ),
        /stop staged publication/u,
    );
    assert.equal(providerCalled, true);
    assert.deepEqual(
        await harness.memory.list(
            {entities: ['FormationVectorNote']},
            context({agentName: 'assistant', userId: 'user-1'}),
        ),
        [],
    );
});

void test('formation places historical keyless claims on their semantic valid-time axis', async (t) => {
    const historicalEpisode = defineEntity({
        id: 'sprout://entities/test-historical-episode',
        name: 'Episode',
        description: 'A completed historical event extracted by formation.',
        schema: z.object({
            title: z.string(),
            summary: z.string(),
            occurredAt: z.iso.datetime({offset: true}),
            observedAt: z.iso.datetime({offset: true}),
        }).strict(),
        searchable: ['title', 'summary'],
    });
    const harness = await createHarness(undefined, {entities: [historicalEpisode]});
    t.after(harness.close);

    const published = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'gps-repair',
            entity: 'Episode',
            data: {
                title: 'Honda Civic GPS repaired',
                summary: 'The dealership replaced the malfunctioning GPS system.',
                occurredAt: '2023-03-22T12:00:00.000Z',
                observedAt: '2023-04-10T14:47:00.000Z',
            },
            relations: [],
        }],
        intent: {observedAt: '2026-08-28T09:00:00.000Z'},
    }, formationContext(), provenance());

    assert.equal(published.entries[0]?.system.validFrom, '2023-03-22T12:00:00.000Z');
    assert.equal(published.entries[0]?.system.observedAt, '2023-04-10T14:47:00.000Z');
    assert.deepEqual(
        await harness.memory.list(
            {entities: ['Episode'], validAt: '2023-04-10T15:00:00.000Z'},
            context({agentName: 'assistant', userId: 'user-1'}),
        ).then((entries) => entries.map(({data}) => data.title)),
        ['Honda Civic GPS repaired'],
    );
});

void test('a Fact validAt takes precedence over its later observation time', async (t) => {
    const historicalFact = defineEntity({
        id: 'sprout://entities/test-historical-fact',
        name: 'Fact',
        description: 'A dated assertion extracted after it became valid.',
        schema: z.object({
            statement: z.string(),
            validAt: z.iso.datetime({offset: true}),
            observedAt: z.iso.datetime({offset: true}),
        }).strict(),
        searchable: ['statement'],
    });
    const harness = await createHarness(undefined, {entities: [historicalFact]});
    t.after(harness.close);

    const published = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'main-branch',
            entity: 'Fact',
            data: {
                statement: 'Atlas used main as its default branch.',
                validAt: '2026-01-01T00:00:00.000Z',
                observedAt: '2026-02-01T00:00:00.000Z',
            },
            relations: [],
        }],
    }, formationContext(), provenance());

    assert.equal(published.entries[0]?.system.validFrom, '2026-01-01T00:00:00.000Z');
    assert.equal(published.entries[0]?.system.observedAt, '2026-02-01T00:00:00.000Z');
});

void test('a new natural-key formation entry is created once with its final provenance', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    const published = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'MEM-1', kind: 'feature', title: 'Typed formation fact'},
            relations: [],
        }],
    }, formationContext(), provenance());

    assert.equal(published.entries[0]?.action, 'created');
    assert.equal(published.entries[0]?.system.sourceKind, 'formation_auto');
});

void test('formation updates natural-key object metadata in place when identity is unchanged', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const first = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'MEM-M3', kind: 'feature', title: 'Original metadata'},
            relations: [],
        }],
    }, formationContext(), provenance());
    const original = first.entries[0];
    assert.ok(original);
    const target = await expectedNode(harness.memory, original);
    const updateJobId = '5b2fb625-6bdb-4ef3-b155-f00743c3f4b4';

    const updated = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket-update',
            entity: 'Ticket',
            data: {id: 'MEM-M3', kind: 'feature', title: 'Updated metadata'},
            relations: [],
        }],
        targets: {'ticket-update': {...target, reason: 'changed'}},
    }, formationContext(updateJobId), provenance(0.5, updateJobId));

    assert.equal(updated.entries[0]?.id, original.id);
    assert.equal(updated.entries[0]?.action, 'updated');
    assert.equal(updated.entries[0]?.data.title, 'Updated metadata');
    assert.equal(updated.entries[0]?.system.lifecycleState, 'active');
    assert.equal((await harness.store.nodes.Ticket.find()).length, 1);
    assert.equal((await harness.store.edges.supersedes.findFrom({
        kind: 'Ticket',
        id: original.id,
    })).length, 0);
});

void test('a retried natural-key publication converges on the first committed row', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const request = {
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'MEM-RETRY', kind: 'feature' as const, title: 'Durable plan'},
            relations: [],
        }],
    };

    const first = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal(
        (await harness.memory.list(
            {entities: ['Ticket']},
            context({agentName: 'assistant', userId: 'user-1'}),
        )).length,
        1,
    );
});

void test('a retried publication converges on the entries the first one wrote', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    const first = await harness.memory.rememberForFormation(
        {candidates: [note('a', 'Релизы по вторникам')]},
        formationContext(),
        provenance(),
    );
    const second = await harness.memory.rememberForFormation(
        {candidates: [note('a', 'Релизы по вторникам')]},
        formationContext(),
        provenance(),
    );

    assert.equal(first.entries[0]?.action, 'created');
    assert.deepEqual(second.entries, []);
    assert.deepEqual(second.receipt, first.receipt);
});

void test('a keyless replay preserves a user edit made after the first commit', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const request = {candidates: [note('keyless', 'Original automatic value')]};
    const committed = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const id = committed.entries[0]?.id;
    assert.ok(id);

    await harness.seed.update(
        {entity: 'Note', id, data: {title: 'Human edit after commit'}},
        owner,
    );
    const beforeReplay = await harness.store.nodes.Note.getById(id);
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const afterReplay = await harness.store.nodes.Note.getById(id);

    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, committed.receipt);
    assert.equal(afterReplay?.meta.version, beforeReplay?.meta.version);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner))[0]?.data.title,
        'Human edit after commit');
});

void test('a staged keyless operation stays stable across additive schema defaults', async (t) => {
    const oldDescriptor = defineEntity({
        id: 'sprout://entities/test-note-before-default',
        name: 'Note',
        description: 'The schema present when publication was staged.',
        schema: z.object({
            title: z.string(),
            body: z.string(),
            tags: z.array(z.string()).default([]),
        }).strict(),
        searchable: ['title', 'body'],
    });
    const newDescriptor = defineEntity({
        id: 'sprout://entities/test-note-after-default',
        name: 'Note',
        description: 'A compatible schema with one additive default.',
        schema: z.object({
            title: z.string(),
            body: z.string(),
            tags: z.array(z.string()).default([]),
            category: z.string().default('general'),
        }).strict(),
        searchable: ['title', 'body'],
    });
    const harness = await createHarness(undefined, {entities: [newDescriptor]});
    t.after(harness.close);
    const entities = harness.definitions.entities as Map<string, MemoryEntityDefinition>;
    const newDefinition = entities.get('Note');
    assert.ok(newDefinition);
    entities.set(
        'Note',
        buildEntityDefinition('@sprout/test', oldDescriptor, () => undefined),
    );
    const request = {
        candidates: [{
            ref: 'schema-drift',
            entity: 'Note',
            data: {title: 'Pinned identity', body: 'Survives an additive default', tags: []},
            relations: [],
        }],
        targets: {},
        invalidate: [],
        intent: {
            trustTier: 'observed' as const,
            confidence: 0.6,
            importance: 0.5,
            observedAt: '2026-08-28T09:00:00.000Z',
        },
        invalidatedAt: '2026-08-28T09:00:00.000Z',
    };
    const formationProvenance = {
        ...provenance(),
        operationId: memoryFormationOperationId(
            JOB_ID,
            provenance().memoryDefinitionDigest,
            request,
        ),
    };
    const first = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        formationProvenance,
    );
    const firstId = first.entries[0]?.id;
    assert.ok(firstId);

    entities.set('Note', newDefinition);
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        formationProvenance,
    );

    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal((await harness.store.nodes.Note.find()).length, 1);
});

void test('semantic natural-key convergence records the operation and its relation once', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const firstJobId = '0e1e40f8-2524-410d-b7ca-26a0b196de01';
    const secondJobId = '0e1e40f8-2524-410d-b7ca-26a0b196de02';
    const first = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'SEMANTIC-1', kind: 'feature', title: 'Same desired state'},
            relations: [],
        }],
    }, formationContext(firstJobId), provenance(0.5, firstJobId));
    const ticket = first.entries[0];
    assert.ok(ticket);
    const related = await harness.memory.remember(
        {candidates: [note('related', 'External relation target')]},
        owner,
    );
    const relatedId = related.entries[0]?.id;
    assert.ok(relatedId);
    const request = {
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'SEMANTIC-1', kind: 'feature' as const, title: 'Same desired state'},
            relations: [{
                relation: 'relatesTo',
                direction: 'out' as const,
                target: {entity: 'Note', id: relatedId},
            }],
        }],
    };

    const converged = await harness.memory.rememberForFormation(
        request,
        formationContext(secondJobId),
        provenance(0.5, secondJobId),
    );
    const afterConvergence = await harness.store.nodes.Ticket.getById(ticket.id);
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(secondJobId),
        provenance(0.5, secondJobId),
    );
    const afterReplay = await harness.store.nodes.Ticket.getById(ticket.id);
    const neighbours = await harness.memory.neighbors(
        {entity: 'Ticket', id: ticket.id},
        owner,
    );

    assert.equal(converged.entries[0]?.id, ticket.id);
    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, converged.receipt);
    assert.equal(afterReplay?.meta.version, afterConvergence?.meta.version);
    assert.deepEqual(neighbours.map(({node}) => node.id), [relatedId]);
});

void test('formation rejects two candidates for the same natural identity atomically', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    await assert.rejects(
        harness.memory.rememberForFormation({
            candidates: [{
                ref: 'first',
                entity: 'Ticket',
                data: {id: 'DUPLICATE-KEY', kind: 'feature', title: 'First value'},
                relations: [],
            }, {
                ref: 'second',
                entity: 'Ticket',
                data: {id: 'DUPLICATE-KEY', kind: 'bug', title: 'Conflicting value'},
                relations: [],
            }],
        }, formationContext(), provenance()),
        /each natural identity only once/u,
    );
    assert.deepEqual(await harness.store.nodes.Ticket.find(), []);
});

void test('a natural ADD cannot alias and suppress an UPDATE target in the same batch', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'seed',
            entity: 'Ticket',
            data: {id: 'ALIAS-OLD', kind: 'feature', title: 'Original target'},
            relations: [],
        }],
    }, formationContext(), provenance());
    const target = first.entries[0];
    assert.ok(target);
    const snapshot = await expectedNode(harness.memory, target);
    const updateJobId = '760ca733-ab4f-4620-906b-0831128da373';

    const result = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'aliasing-add',
            entity: 'Ticket',
            data: {id: 'ALIAS-OLD', kind: 'bug', title: 'Must be blocked'},
            relations: [],
        }, {
            ref: 'targeted-update',
            entity: 'Ticket',
            data: {id: 'ALIAS-NEW', kind: 'feature', title: 'Targeted update wins'},
            relations: [],
        }],
        targets: {'targeted-update': {...snapshot, reason: 'changed'}},
    }, formationContext(updateJobId), provenance(0.5, updateJobId));

    const successor = result.entries[0];
    assert.ok(successor);
    assert.notEqual(successor.id, target.id);
    assert.equal(successor.action, 'created');
    assert.deepEqual(result.blocked, [{entity: 'Ticket', id: target.id}]);
    assert.deepEqual(await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner), []);
    const [stored] = await harness.memory.get({entity: 'Ticket', ids: [successor.id]}, owner);
    assert.equal(stored?.data.id, 'ALIAS-NEW');
    assert.equal(stored?.data.title, 'Targeted update wins');
});

void test('publication is refused without the job id as its idempotency key', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    await assert.rejects(
        harness.memory.rememberForFormation(
            {candidates: [note('a', 'x')]},
            context({
                origin: {kind: 'agent', agentName: 'memory-curator'},
                agentName: 'memory-curator',
                userId: 'user-1',
            }),
            provenance(),
        ),
        /requires the job id as its idempotency key/u,
    );
});

void test('formation never rewrites an entry a person asked for, and says which it refused', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});

    const explicit = await harness.memory.remember(
        {candidates: [{
            ref: 'human',
            entity: 'Ticket',
            data: {id: 'PROJ-1', kind: 'bug', title: 'Падает деплой'},
            relations: [],
        }]},
        owner,
    );
    const target = explicit.entries[0];
    assert.ok(target);
    assert.equal(target.system.sourceKind, 'agent_explicit');

    // Two ways in, both closed: an explicit rewrite of that entry, and a write
    // whose natural key converges on it without naming it.
    const targeted = await harness.memory.rememberForFormation(
        {
            candidates: [{
                ref: 'auto',
                entity: 'Ticket',
                data: {id: 'PROJ-1', kind: 'feature', title: 'Переписано автоматикой'},
                relations: [],
            }],
            targets: {
                auto: {
                    ...await expectedNode(harness.memory, target),
                    reason: 'changed',
                },
            },
        },
        formationContext(),
        provenance(),
    );
    assert.deepEqual(targeted.entries, []);
    assert.deepEqual(targeted.blocked, [{entity: 'Ticket', id: target.id}]);

    const converging = await harness.memory.rememberForFormation(
        {
            candidates: [{
                ref: 'auto',
                entity: 'Ticket',
                data: {id: 'PROJ-1', kind: 'feature', title: 'Переписано через ключ'},
                relations: [],
            }],
        },
        formationContext(),
        provenance(),
    );
    assert.deepEqual(converging.entries, []);
    assert.deepEqual(converging.blocked, [{entity: 'Ticket', id: target.id}]);

    const [survivor] = await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner);
    assert.equal(survivor?.data.title, 'Падает деплой');
    assert.equal(survivor?.system.sourceKind, 'agent_explicit');
});

void test('a mixed commit replays its atomic receipt after a blocked identity is erased', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const explicit = await harness.memory.remember({
        candidates: [{
            ref: 'human',
            entity: 'Ticket',
            data: {id: 'RECEIPT-MIXED', kind: 'bug', title: 'Human blocker'},
            relations: [],
        }],
    }, owner);
    const blocker = explicit.entries[0];
    assert.ok(blocker);
    const request = {
        candidates: [
            note('kept', 'Committed before SQL receipt'),
            {
                ref: 'blocked',
                entity: 'Ticket',
                data: {
                    id: 'RECEIPT-MIXED',
                    kind: 'feature' as const,
                    title: 'Must stay blocked on replay',
                },
                relations: [],
            },
        ],
    };

    const first = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    assert.deepEqual({version: first.receipt.version, entryCount: first.receipt.entryCount,
        invalidatedCount: first.receipt.invalidatedCount, blockedCount: first.receipt.blockedCount}, {
        version: 2,
        entryCount: 1,
        invalidatedCount: 0,
        blockedCount: 1,
    });
    await harness.memory.forget(
        {entity: 'Ticket', id: blocker.id, mode: 'erase'},
        owner,
    );

    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    assert.deepEqual(replay.receipt, first.receipt);
    assert.deepEqual(replay.entries, []);
    assert.deepEqual(await harness.memory.list({entities: ['Ticket']}, owner), []);
    assert.equal((await harness.memory.list({entities: ['Note']}, owner)).length, 1);
});

void test('an all-blocked commit journals its outcome before any retry', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const explicit = await harness.memory.remember({
        candidates: [{
            ref: 'human',
            entity: 'Ticket',
            data: {id: 'RECEIPT-BLOCKED', kind: 'bug', title: 'Only blocker'},
            relations: [],
        }],
    }, owner);
    const blocker = explicit.entries[0];
    assert.ok(blocker);
    const request = {
        candidates: [{
            ref: 'blocked',
            entity: 'Ticket',
            data: {
                id: 'RECEIPT-BLOCKED',
                kind: 'feature' as const,
                title: 'Must never appear from this operation',
            },
            relations: [],
        }],
    };
    const first = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    assert.deepEqual({version: first.receipt.version, entryCount: first.receipt.entryCount,
        invalidatedCount: first.receipt.invalidatedCount, blockedCount: first.receipt.blockedCount}, {
        version: 2,
        entryCount: 0,
        invalidatedCount: 0,
        blockedCount: 1,
    });
    await harness.memory.forget(
        {entity: 'Ticket', id: blocker.id, mode: 'erase'},
        owner,
    );

    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    assert.deepEqual(replay.receipt, first.receipt);
    assert.deepEqual(await harness.memory.list({entities: ['Ticket']}, owner), []);
});

/**
 * The third way in, and the one a scan through `find` cannot see: an entry the person
 * already forgot. `find` hides a closed validity window; the uniqueness registry does not,
 * so the natural-key write still lands on that exact row. Unguarded, formation overwrites
 * a forgotten human fact, stamps it automatic, and reopens its window — the fact comes back,
 * rewritten, with its provenance gone.
 */
void test('formation cannot resurrect an entry a person forgot', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});

    const explicit = await harness.memory.remember(
        {candidates: [{
            ref: 'human',
            entity: 'Ticket',
            data: {id: 'PROJ-9', kind: 'bug', title: 'Личная заметка о деплое'},
            relations: [],
        }]},
        owner,
    );
    const target = explicit.entries[0];
    assert.ok(target);

    await harness.memory.forget({entity: 'Ticket', id: target.id}, owner);
    assert.deepEqual(await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner), []);

    const converging = await harness.memory.rememberForFormation(
        {
            candidates: [{
                ref: 'auto',
                entity: 'Ticket',
                data: {id: 'PROJ-9', kind: 'feature', title: 'Воскрешено автоматикой'},
                relations: [],
            }],
        },
        formationContext(),
        provenance(),
    );

    assert.deepEqual(converging.entries, [], 'a forgotten human entry is not formation\'s to write');
    assert.equal(converging.blocked.length, 1);
    assert.deepEqual(
        await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner),
        [],
        'the forgotten entry must stay forgotten',
    );
});

void test('formation cannot resurrect its natural-key entry after an explicit forget', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const request = {
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'AUTO-FORGOTTEN', kind: 'feature' as const, title: 'Retired fact'},
            relations: [],
        }],
    };
    const created = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const target = created.entries[0];
    assert.ok(target);
    assert.equal(target.system.sourceKind, 'formation_auto');

    await harness.memory.forget({entity: 'Ticket', id: target.id}, owner);
    const forgotten = await harness.store.nodes.Ticket.getById(
        target.id,
        {temporalMode: 'includeEnded'},
    );
    assert.equal(forgotten?.[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY], true);
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, created.receipt);
    assert.deepEqual(replay.blocked, []);
    assert.deepEqual(await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner), []);
    const afterReplay = await harness.store.nodes.Ticket.getById(
        target.id,
        {temporalMode: 'includeEnded'},
    );
    assert.equal(afterReplay?.meta.version, forgotten?.meta.version);
    assert.equal(afterReplay?.[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY], true);
});

void test('a deliberate explicit save clears the no-resurrection fence', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const created = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'AUTO-RESTORE', kind: 'feature', title: 'Retired fact'},
            relations: [],
        }],
    }, formationContext(), provenance());
    const target = created.entries[0];
    assert.ok(target);

    await harness.memory.forget({entity: 'Ticket', id: target.id}, owner);
    const restored = await harness.seed.save({
        entity: 'Ticket',
        data: {id: 'AUTO-RESTORE', kind: 'feature', title: 'Restored deliberately'},
    }, owner);

    assert.equal(restored.id, target.id);
    assert.equal(restored.action, 'resurrected');
    assert.equal(restored.system.sourceKind, 'agent_explicit');
    const raw = await harness.store.nodes.Ticket.getById(target.id);
    assert.equal(raw?.[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY], undefined);
});

void test('workflow projection cannot resurrect an explicitly forgotten automatic key', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const created = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'ticket',
            entity: 'Ticket',
            data: {id: 'AUTO-PROJECTION-FENCE', kind: 'feature', title: 'Retired fact'},
            relations: [],
        }],
    }, formationContext(), provenance());
    const target = created.entries[0];
    assert.ok(target);
    await harness.memory.forget({entity: 'Ticket', id: target.id}, owner);

    await assert.rejects(
        harness.memory.rememberForProjection({
            candidates: [{
                ref: 'projected',
                entity: 'Ticket',
                data: {
                    id: 'AUTO-PROJECTION-FENCE',
                    kind: 'bug',
                    title: 'Projection must not revive it',
                },
                relations: [],
            }],
        }, context({
            origin: {
                kind: 'workflow',
                workflowName: 'projection-test',
                runId: 'projection-run',
                stepId: 'project-memory',
            },
            workflowRun: {id: 'projection-run', workflowName: 'projection-test'},
            userId: 'user-1',
            idempotencyKey: 'projection:projection-run',
        })),
        MemoryAccessDeniedError,
    );
    assert.deepEqual(await harness.memory.get({entity: 'Ticket', ids: [target.id]}, owner), []);
});

void test('formation retires only its own entries', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});

    const human = await harness.memory.remember(
        {candidates: [note('human', 'Написано человеком')]},
        owner,
    );
    const auto = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Написано автоматикой')]},
        formationContext(),
        provenance(),
    );
    const humanId = human.entries[0]?.id;
    const autoId = auto.entries[0]?.id;
    assert.ok(humanId);
    assert.ok(autoId);
    const humanExpected = await expectedNode(harness.memory, {entity: 'Note', id: humanId});
    const autoExpected = await expectedNode(harness.memory, {entity: 'Note', id: autoId});

    const result = await harness.memory.rememberForFormation(
        {
            candidates: [],
            invalidate: [
                {...humanExpected, reason: 'changed', explanation: 'Устарело.'},
                {...autoExpected, reason: 'changed', explanation: 'Устарело.'},
            ],
            invalidatedAt: '2026-08-28T09:00:00.000Z',
        },
        formationContext(),
        provenance(),
    );

    assert.deepEqual(result.invalidated, [{entity: 'Note', id: autoId}]);
    assert.deepEqual(result.blocked, [{entity: 'Note', id: humanId}]);
    assert.deepEqual(
        (await harness.memory.get({entity: 'Note', ids: [humanId, autoId]}, owner))
            .map(({id}) => id),
        [humanId],
        'the invalidated automatic entry disappears; the human one stays',
    );
});

void test('replaying a staged invalidation reports the already-retired target as success', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const auto = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Устаревающее правило')]},
        formationContext(),
        provenance(),
    );
    const id = auto.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    const request = {
        candidates: [],
        invalidate: [{...target, reason: 'changed' as const, explanation: 'Заменено.'}],
        invalidatedAt: '2026-08-29T12:00:00.000Z',
    };

    const first = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    assert.deepEqual(first.invalidated, [{entity: 'Note', id}]);
    assert.deepEqual(replay.invalidated, []);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [id]}, owner), []);
});

void test('formation rejects a sensitive invalidation explanation without retiring the entry', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const auto = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Остаётся актуальным')]},
        formationContext(),
        provenance(),
    );
    const id = auto.entries[0]?.id;
    assert.ok(id);
    const before = await harness.store.nodes.Note.getById(id);
    assert.ok(before !== null && before !== undefined);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});

    await assert.rejects(
        harness.memory.rememberForFormation({
            candidates: [],
            invalidate: [{
                ...target,
                reason: 'wrong',
                explanation: 'Use token sk-formation-secret-123456 to verify retirement.',
            }],
            invalidatedAt: '2026-08-28T09:00:00.000Z',
        }, formationContext(), provenance()),
        /sensitive content/u,
    );

    const after = await harness.store.nodes.Note.getById(id);
    assert.ok(after !== null && after !== undefined);
    assert.equal(after.meta.version, before.meta.version);
    assert.equal(after.meta.validTo, undefined);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner)).length, 1);
});

void test('a targeted rewrite of a keyless formation entry creates its successor', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});

    const first = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Работает в Москве')]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});

    const rewritten = await harness.memory.rememberForFormation(
        {
            candidates: [note('rewrite', 'Работает в Берлине')],
            targets: {rewrite: {...target, reason: 'changed'}},
        },
        context({
            origin: {kind: 'agent', agentName: 'memory-curator'},
            agentName: 'memory-curator',
            userId: 'user-1',
            idempotencyKey: JOB_ID,
        }),
        provenance(),
    );

    const successor = rewritten.entries[0];
    assert.ok(successor);
    assert.notEqual(successor.id, id);
    assert.equal(successor.action, 'created');
    assert.deepEqual(await harness.memory.get({entity: 'Note', ids: [id]}, owner), []);
    const [stored] = await harness.memory.get({entity: 'Note', ids: [successor.id]}, owner);
    assert.equal(stored?.data.title, 'Работает в Берлине');
});

void test('replaying a staged keyless successor publication is idempotent', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Работает в Москве')]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    const request = {
        candidates: [note('rewrite', 'Работает в Берлине')],
        targets: {rewrite: {...target, reason: 'changed' as const}},
    };

    const committed = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );
    const replay = await harness.memory.rememberForFormation(
        request,
        formationContext(),
        provenance(),
    );

    const successor = committed.entries[0];
    assert.ok(successor);
    assert.notEqual(successor.id, id);
    assert.equal(successor.action, 'created');
    assert.deepEqual(replay.entries, []);
    assert.deepEqual(replay.receipt, committed.receipt);
    assert.equal(
        (await harness.memory.list({entities: ['Note']}, owner)).length,
        1,
    );
    assert.equal(
        (await harness.memory.list({entities: ['Note']}, owner))[0]?.id,
        successor.id,
    );
});

void test('a staged target update cannot overwrite a later user edit', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Original state')]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    await harness.seed.update(
        {entity: 'Note', id, data: {title: 'Later user edit'}},
        owner,
    );
    const updateJobId = '39e1d334-4d99-46ef-89b4-13cca48abbf1';

    const attempted = await harness.memory.rememberForFormation({
        candidates: [note('rewrite', 'Stale automatic rewrite')],
        targets: {rewrite: {...target, reason: 'changed'}},
    }, formationContext(updateJobId), provenance(0.5, updateJobId));

    assert.deepEqual(attempted.entries, []);
    assert.deepEqual(attempted.blocked, [{entity: 'Note', id}]);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner))[0]?.data.title,
        'Later user edit');
});

void test('a staged target identity collision is a permanent-classifiable request error', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation({
        candidates: [{
            ref: 'first',
            entity: 'Ticket',
            data: {id: 'COLLISION-A', kind: 'feature', title: 'First ticket'},
            relations: [],
        }, {
            ref: 'second',
            entity: 'Ticket',
            data: {id: 'COLLISION-B', kind: 'bug', title: 'Second ticket'},
            relations: [],
        }],
    }, formationContext(), provenance());
    const firstEntry = first.entries[0];
    const secondEntry = first.entries[1];
    assert.ok(firstEntry);
    assert.ok(secondEntry);
    const target = await expectedNode(harness.memory, firstEntry);
    const updateJobId = '70d97e5f-38c6-4c52-9c2f-a63b1f879d1f';

    await assert.rejects(
        harness.memory.rememberForFormation({
            candidates: [{
                ref: 'rewrite',
                entity: 'Ticket',
                data: {id: 'COLLISION-B', kind: 'feature', title: 'Illegal collision'},
                relations: [],
            }],
            targets: {rewrite: {...target, reason: 'changed'}},
        }, formationContext(updateJobId), provenance(0.5, updateJobId)),
        MemoryRequestError,
    );

    assert.deepEqual(
        (await harness.memory.get(
            {entity: 'Ticket', ids: [firstEntry.id, secondEntry.id]},
            owner,
        )).map(({data}) => [data.id, data.title]),
        [['COLLISION-A', 'First ticket'], ['COLLISION-B', 'Second ticket']],
    );
});

void test('target CAS rejects ABA even when the semantic payload returns to its snapshot', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const original = note('auto', 'Original state');
    const first = await harness.memory.rememberForFormation(
        {candidates: [original]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    await harness.seed.update({entity: 'Note', id, data: {title: 'Intermediate edit'}}, owner);
    await harness.seed.update({entity: 'Note', id, data: {title: 'Original state'}}, owner);
    const updateJobId = '9bc50e93-74ee-48e8-91c1-3076610d4ba1';

    const attempted = await harness.memory.rememberForFormation({
        candidates: [note('rewrite', 'Stale write after ABA')],
        targets: {rewrite: {...target, reason: 'changed'}},
    }, formationContext(updateJobId), provenance(0.5, updateJobId));

    assert.deepEqual(attempted.entries, []);
    assert.deepEqual(attempted.blocked, [{entity: 'Note', id}]);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner))[0]?.data.title,
        'Original state');
});

void test('formation rejects duplicate target mutations before changing the graph', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Mutation target')]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    const before = await harness.store.nodes.Note.getById(id);
    const duplicateRequests: readonly MemoryFormationPublishRequest[] = [{
        candidates: [note('one', 'First update'), note('two', 'Second update')],
        targets: {
            one: {...target, reason: 'changed'},
            two: {...target, reason: 'changed'},
        },
        invalidate: [],
    }, {
        candidates: [],
        targets: {},
        invalidate: [
            {...target, reason: 'changed'},
            {...target, reason: 'changed'},
        ],
        invalidatedAt: '2026-08-28T09:00:00.000Z',
    }, {
        candidates: [note('one', 'Update and invalidate')],
        targets: {one: {...target, reason: 'changed'}},
        invalidate: [{...target, reason: 'changed'}],
        invalidatedAt: '2026-08-28T09:00:00.000Z',
    }];

    for (const request of duplicateRequests) {
        await assert.rejects(
            harness.memory.rememberForFormation(request, formationContext(), provenance()),
            /mutate each target only once/u,
        );
    }
    const after = await harness.store.nodes.Note.getById(id);
    assert.equal(after?.meta.version, before?.meta.version);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner))[0]?.data.title,
        'Mutation target');
});

void test('invalidation CAS rejects ABA even when payload returns to its snapshot', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});
    const first = await harness.memory.rememberForFormation(
        {candidates: [note('auto', 'Still current')]},
        formationContext(),
        provenance(),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await expectedNode(harness.memory, {entity: 'Note', id});
    await harness.seed.update({entity: 'Note', id, data: {title: 'Temporary edit'}}, owner);
    await harness.seed.update({entity: 'Note', id, data: {title: 'Still current'}}, owner);
    const invalidateJobId = 'a339454f-51a0-48d6-a766-45ee41f58d35';

    const attempted = await harness.memory.rememberForFormation({
        candidates: [],
        invalidate: [{...target, reason: 'changed'}],
        invalidatedAt: '2026-08-28T09:00:00.000Z',
    }, formationContext(invalidateJobId), provenance(0.5, invalidateJobId));

    assert.deepEqual(attempted.invalidated, []);
    assert.deepEqual(attempted.blocked, [{entity: 'Note', id}]);
    assert.equal((await harness.memory.get({entity: 'Note', ids: [id]}, owner))[0]?.data.title,
        'Still current');
});

void test('formation may supersede a teammate automatic entry in the shared team graph', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const foreignJobId = 'a46c4880-a47b-4e88-aee3-34a8e46783d0';
    const foreignContext = context({
        origin: {kind: 'agent', agentName: 'memory-curator'},
        agentName: 'memory-curator',
        userId: 'user-2',
        idempotencyKey: foreignJobId,
    });
    const foreign = await harness.memory.rememberForFormation(
        {candidates: [note('foreign', 'Принадлежит другому пользователю')]},
        foreignContext,
        {
            jobId: foreignJobId,
            maxImportance: 0.5,
            memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        },
    );
    const foreignId = foreign.entries[0]?.id;
    assert.ok(foreignId);
    const foreignTarget = await expectedNode(
        harness.memory,
        {entity: 'Note', id: foreignId},
        foreignContext,
    );

    const attempted = await harness.memory.rememberForFormation(
        {
            candidates: [note('rewrite', 'Попытка переноса')],
            targets: {rewrite: {...foreignTarget, reason: 'changed'}},
        },
        formationContext(),
        provenance(),
    );

    const successor = attempted.entries[0];
    assert.ok(successor);
    assert.notEqual(successor.id, foreignId);
    assert.equal(successor.action, 'created');
    assert.deepEqual(attempted.blocked, []);
    assert.deepEqual(
        await harness.memory.get(
            {entity: 'Note', ids: [foreignId]},
            context({agentName: 'assistant', userId: 'user-2'}),
        ),
        [],
    );
    const [updated] = await harness.memory.get(
        {entity: 'Note', ids: [successor.id]},
        context({agentName: 'assistant', userId: 'user-2'}),
    );
    assert.equal(updated?.data.title, 'Попытка переноса');
});

void test('a candidate dropped by the rule takes its dangling relations with it', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({agentName: 'assistant', userId: 'user-1'});

    const explicit = await harness.memory.remember(
        {candidates: [{
            ref: 'human',
            entity: 'Ticket',
            data: {id: 'PROJ-2', kind: 'bug', title: 'Человеческая запись'},
            relations: [],
        }]},
        owner,
    );
    assert.ok(explicit.entries[0]);

    const result = await harness.memory.rememberForFormation(
        {
            candidates: [
                {
                    ref: 'blocked',
                    entity: 'Ticket',
                    data: {id: 'PROJ-2', kind: 'feature', title: 'Перезапись'},
                    relations: [],
                },
                {
                    ref: 'kept',
                    entity: 'Note',
                    data: {title: 'Уцелевшая запись', body: 'Ссылается на отброшенную'},
                    relations: [{
                        relation: 'relatesTo',
                        direction: 'out',
                        target: {candidateRef: 'blocked'},
                    }],
                },
            ],
        },
        formationContext(),
        provenance(),
    );

    assert.deepEqual(result.entries.map(({entity}) => entity), ['Note']);
    assert.deepEqual(result.relations, []);
    assert.equal(result.blocked.length, 1);
});

void test('formation relation constraint failures are permanent-classifiable and atomic', async (t) => {
    const oneLink = defineRelation({
        id: 'sprout://relations/test-formation-one-link',
        name: 'oneLink',
        description: 'Allows one outgoing link per source.',
        from: ['Note'],
        to: ['Note'],
        cardinality: 'one',
        schema: z.object({}).strict(),
    });
    const harness = await createHarness(undefined, {relations: [oneLink]});
    t.after(harness.close);

    await assert.rejects(
        harness.memory.rememberForFormation({
            candidates: [{
                ...note('source', 'Source'),
                relations: [{
                    relation: 'oneLink',
                    direction: 'out',
                    target: {candidateRef: 'first-target'},
                }, {
                    relation: 'oneLink',
                    direction: 'out',
                    target: {candidateRef: 'second-target'},
                }],
            }, note('first-target', 'First target'), note('second-target', 'Second target')],
        }, formationContext(), provenance()),
        MemoryRequestError,
    );
    assert.deepEqual(await harness.store.nodes.Note.find(), []);
});

void test('formation may link to a teammate entry in the shared team graph', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const foreign = await harness.memory.remember(
        {candidates: [note('foreign', 'Private to another user')]},
        context({agentName: 'assistant', userId: 'user-2'}),
    );
    const foreignId = foreign.entries[0]?.id;
    assert.ok(foreignId);

    const published = await harness.memory.rememberForFormation({
            candidates: [{
                ...note('source', 'Must roll back'),
                relations: [{
                    relation: 'relatesTo',
                    direction: 'out',
                    target: {entity: 'Note', id: foreignId},
                }],
            }],
        }, formationContext(), provenance());
    assert.equal(published.entries.length, 1);
    assert.equal(published.relations.length, 1);
});

/**
 * The publisher half: what the model's decisions turn into before the store
 * sees them, including the provenance triangle. It runs against a recording
 * stub rather than the harness because the harness graph declares neither
 * `Episode` nor `Derivation`, and the point here is the shape of the batch.
 */
class RecordingMemory {
    readonly contexts: McpToolContext[] = [];
    readonly publications: MemoryFormationPublishRequest[] = [];
    readonly publicationProvenance: MemoryFormationProvenance[] = [];
    readonly snapshotRequests: Array<
        Parameters<MemoryService['searchForFormationSnapshots']>[0]
    > = [];
    existing: readonly MemoryNode[] = [];
    failure: Error | null = null;
    snapshotFailure: Error | null = null;

    async searchForFormationSnapshots(
        request: Parameters<MemoryService['searchForFormationSnapshots']>[0],
        context: McpToolContext,
    ) {
        if (this.snapshotFailure !== null) throw this.snapshotFailure;
        this.snapshotRequests.push(request);
        this.contexts.push(context);
        return this.existing.map((entry) => ({entry, revision: 1}));
    }

    async rememberForFormation(
        request: MemoryFormationPublishRequest,
        context: McpToolContext,
        provenance: MemoryFormationProvenance,
    ): Promise<MemoryFormationPublishResult> {
        if (this.failure !== null) throw this.failure;
        this.publications.push(request);
        this.contexts.push(context);
        this.publicationProvenance.push(provenance);
        return {
            memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
            entries: request.candidates.map((candidate) => ({
                entity: candidate.entity,
                id: `${candidate.ref}-id`,
            })) as unknown as MemoryFormationPublishResult['entries'],
            relations: [],
            invalidated: (request.invalidate ?? []).map(({entity, id}) => ({entity, id})),
            blocked: [],
            receipt: {
                version: 1,
                entryCount: request.candidates.length,
                invalidatedCount: request.invalidate?.length ?? 0,
                blockedCount: 0,
            },
        };
    }
}

function publisherJob(knowledge: boolean): MemoryFormationJob {
    const now = new Date('2026-08-28T09:00:00.000Z');
    return {
        id: JOB_ID,
        jobKind: 'turn',
        observationKey: 'slack:event:1',
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-extract',
        reconcileModel: 'gpt-cheap',
        sourceRunId: 42,
        sourceAgentName: 'assistant',
        formationPolicy: snapshotMemoryFormationPolicy({
            read: true,
            write: true,
            formation: true,
            maxImportance: 1,
            entities: [...publisherDefinitions(knowledge).entities.keys()],
        }),
        teamId: 'team-1',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: 'Remember this.',
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: 14,
            storedBytes: 14,
            truncated: false,
        },
        source: {provider: 'openai', model: 'gpt-big', reasoningEffort: null, llmParameters: null},
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: computeMemoryDefinitionDigest(publisherDefinitions(knowledge)),
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'worker',
        leaseToken: 'a5f1cbe0-0d1e-4a35-9f21-4f6a1b2c3d4e',
        leaseExpiresAt: now,
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: now,
        finishedAt: null,
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
    };
}

function publisherDefinitions(knowledge: boolean): MemoryGraphDefinitions {
    const descriptors: SproutEntity[] = [defineEntity({
        id: 'sprout://entities/publisher-note',
        name: 'Note',
        description: 'A formation claim.',
        schema: z.object({title: z.string(), body: z.string()}).strict(),
    })];
    if (knowledge) {
        descriptors.push(
            defineEntity({
                id: 'sprout://entities/publisher-fact',
                name: 'Fact',
                description: 'A temporal or timeless assertion.',
                schema: z.object({
                    title: z.string(),
                    statement: z.string(),
                    validAt: z.string().optional(),
                    relativeAnchor: z.string().optional(),
                }).strict().superRefine((fact, context) => {
                    if (fact.validAt === undefined || fact.relativeAnchor === undefined) return;
                    context.addIssue({
                        code: 'custom',
                        path: ['relativeAnchor'],
                        message: 'A fact cannot be both resolved and unresolved.',
                    });
                }),
            }),
            defineEntity({
                id: 'sprout://entities/publisher-episode',
                name: 'Episode',
                description: 'A semantic event used by temporal reconciliation tests.',
                schema: z.object({
                    title: z.string(),
                    summary: z.string(),
                    occurredAt: z.string().optional(),
                    recurrence: z.string().optional(),
                    participants: z.array(z.string()),
                    runId: z.string().optional(),
                    observedAt: z.string().optional(),
                }).strict().superRefine((episode, context) => {
                    if (
                        (episode.occurredAt === undefined)
                        === (episode.recurrence === undefined)
                    ) {
                        context.addIssue({
                            code: 'custom',
                            path: ['occurredAt'],
                            message: 'An episode requires exactly one temporal representation.',
                        });
                    }
                }),
            }),
            defineEntity({
                id: 'sprout://entities/publisher-derivation',
                name: 'Derivation',
                description: 'A derivation entity available in the test catalog.',
                schema: z.object({
                    key: z.string(),
                    method: z.string(),
                    summary: z.string(),
                    derivedAt: z.string(),
                    agentName: z.string(),
                    modelRef: z.string(),
                    runId: z.string(),
                    jobId: z.string(),
                    observedAt: z.string(),
                }).strict(),
            }),
        );
    }
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of descriptors) {
        entities.set(
            descriptor.name,
            buildEntityDefinition('@sprout/test', descriptor, () => undefined),
        );
    }
    const relationDescriptors: SproutRelation[] = [defineRelation({
        id: 'sprout://relations/publisher-contradicts',
        name: 'contradicts',
        description: 'Contradictory claims.',
        from: [],
        to: [],
        schema: z.object({status: z.string().optional()}).strict(),
    })];
    if (knowledge) {
        relationDescriptors.push(
            defineRelation({
                id: 'sprout://relations/publisher-premise-of',
                name: 'premiseOf',
                description: 'Episode premise.',
                from: ['Episode'],
                to: ['Derivation'],
                schema: z.object({status: z.string().optional()}).strict(),
            }),
            defineRelation({
                id: 'sprout://relations/publisher-derives',
                name: 'derives',
                description: 'Derived fact.',
                from: ['Derivation'],
                to: [],
                schema: z.object({status: z.string().optional()}).strict(),
            }),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of relationDescriptors) {
        relations.set(
            descriptor.name,
            buildRelationDefinition('@sprout/test', descriptor, entities),
        );
    }
    return {activationDigest: 'test', entities, relations};
}

function publisher(memory: RecordingMemory, knowledge: boolean): MemoryFormationPublisherService {
    const definitions = publisherDefinitions(knowledge);
    return new MemoryFormationPublisherService(
        memory as unknown as MemoryService,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {memoryFormationMaxAutoImportance: 0.5} as AppConfig,
    );
}

void test('formation recall and publication retain the source run for embedding usage joins', async () => {
    const memory = new RecordingMemory();
    const service = publisher(memory, false);
    const job = publisherJob(false);
    const claims = [note('new', 'New observation')];
    await service.recallExisting(job, claims);
    await service.publish({job, claims, decisions: [{ref: 'new', action: 'ADD'}], existing: []});
    assert.equal(memory.contexts.length, 2);
    assert.deepEqual(memory.contexts.map((context) => context.parentRunId), [job.sourceRunId, job.sourceRunId]);
});

void test('publisher changes an ineligible targeted NOOP into an independent add', () => {
    const service = publisher(new RecordingMemory(), false);
    const other: MemoryNode = {entity: 'Note', id: 'other-person', version: 1,
        data: {title: 'Other person', body: 'Same phrase'}, system: EMPTY_MEMORY_ENTRY_SYSTEM,
        createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z'};
    const plan = service.preparePublication({job: publisherJob(false), claims: [note('bob', 'Same phrase')],
        decisions: [{ref: 'bob', action: 'NOOP', target: {entity: 'Note', id: other.id}}],
        existing: [{entry: other, revision: 1, candidateRefs: ['alice'], sameSlotCandidateRefs: ['alice']}]});
    assert.equal(plan.request.candidates.length, 1);
    assert.deepEqual(plan.request.evidenceTargets, {});
    assert.equal(plan.records[0]?.action, 'ADD');
});

void test('temporal claims reconcile against both Fact and Episode entries', async () => {
    const memory = new RecordingMemory();
    const service = publisher(memory, true);

    const claim = {
        ref: 'booking',
        entity: 'Fact',
        data: {title: 'Booking', statement: 'Booked three months before the trip.'},
        relations: [],
    } as const;
    await service.recallExisting(publisherJob(true), [claim]);

    assert.deepEqual(memory.snapshotRequests, [{
        claims: [claim],
        entities: ['Derivation', 'Episode', 'Fact', 'Note'],
        limit: 30,
    }]);
});

void test('formation recall boundary failures are permanent and do not expose payloads', async () => {
    const cases = [{
        failure: new MemoryRequestError('private candidate payload'),
        code: 'formation_recall_request_invalid',
    }, {
        failure: new MemoryAccessDeniedError('private team coordinate'),
        code: 'formation_recall_access_denied',
    }] as const;

    for (const item of cases) {
        const memory = new RecordingMemory();
        memory.snapshotFailure = item.failure;
        await assert.rejects(
            publisher(memory, false).recallExisting(
                publisherJob(false),
                [note('claim', 'Formation recall boundary')],
            ),
            (error: unknown) => {
                assert.ok(error instanceof MemoryFormationPermanentError);
                assert.equal(isPermanentMemoryFormationError(error), true);
                assert.equal(error.code, item.code);
                assert.ok(!error.message.includes(item.failure.message));
                return true;
            },
        );
    }
});

void test('publication preserves unresolved Fact anchors and recurring Episodes', async () => {
    const memory = new RecordingMemory();
    const published = await publisher(memory, true).publish({
        job: publisherJob(true),
        claims: [{
            ref: 'release-window',
            entity: 'Fact',
            data: {
                title: 'Release window',
                statement: 'The release is due next sprint.',
                relativeAnchor: 'next sprint',
            },
            relations: [],
        }, {
            ref: 'standup',
            entity: 'Episode',
            data: {
                title: 'Team standup',
                summary: 'The team meets every weekday.',
                recurrence: 'Every weekday at 10:00 Europe/Moscow',
                participants: [],
            },
            relations: [],
        }],
        decisions: [{
            ref: 'release-window',
            action: 'ADD',
        }, {
            ref: 'standup',
            action: 'ADD',
        }],
        existing: [],
    });

    assert.deepEqual(memory.publications[0]?.candidates.map(({ref, data}) => ({ref, data})), [{
        ref: 'release-window',
        data: {
            title: 'Release window',
            statement: 'The release is due next sprint.',
            relativeAnchor: 'next sprint',
        },
    }, {
        ref: 'standup',
        data: {
            title: 'Team standup',
            summary: 'The team meets every weekday.',
            recurrence: 'Every weekday at 10:00 Europe/Moscow',
            participants: [],
        },
    }]);
    assert.equal(published.entryCount, 2);
});

void test('a publication keeps semantic claims free of synthetic prose provenance records', async () => {
    const memory = new RecordingMemory();
    const published = await publisher(memory, true).publish({
        job: publisherJob(true),
        claims: [note('a', 'Факт')],
        decisions: [{ref: 'a', action: 'ADD'}],
        existing: [],
    });

    const request = memory.publications[0];
    assert.ok(request);
    assert.deepEqual(
        request.candidates.map(({ref, entity, relations}) => ({ref, entity, relations})),
        [{ref: 'a', entity: 'Note', relations: []}],
    );
    assert.equal(memory.publicationProvenance[0]?.jobId, JOB_ID);
    assert.equal(published.entryCount, 1);
});

void test('staged formation mutations preserve lifecycle reason and expected state', () => {
    const memory = new RecordingMemory();
    const service = publisher(memory, false);
    const changed: MemoryNode = {
        entity: 'Note',
        id: 'changed-note',
        version: 3,
        system: {...EMPTY_MEMORY_ENTRY_SYSTEM, sourceKind: 'formation_auto'},
        data: {title: 'Old office', body: 'The office was in Berlin.'},
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
    };
    const wrong: MemoryNode = {
        entity: 'Note',
        id: 'wrong-note',
        version: 4,
        system: {...EMPTY_MEMORY_ENTRY_SYSTEM, sourceKind: 'formation_auto'},
        data: {title: 'Wrong repository', body: 'This repository never existed.'},
        createdAt: '2026-08-02T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
    };
    const staged = service.preparePublication({
        job: publisherJob(false),
        claims: [note('changed', 'New office'), note('wrong', 'Repository correction')],
        decisions: [{
            ref: 'changed',
            action: 'UPDATE',
            target: {entity: 'Note', id: changed.id},
            reason: 'changed',
            explanation: 'The team moved after the old observation.',
        }, {
            ref: 'wrong',
            action: 'INVALIDATE',
            target: {entity: 'Note', id: wrong.id},
            reason: 'wrong',
            explanation: 'The repository name was recorded incorrectly.',
        }],
        existing: [{entry: changed, revision: 3}, {entry: wrong, revision: 4}],
    });

    assert.deepEqual(staged.request.targets.changed, {
        entity: 'Note',
        id: changed.id,
        reason: 'changed',
        explanation: 'The team moved after the old observation.',
        expectedVersion: 3,
        expectedStateDigest: memoryFormationEntryStateDigest(changed),
    });
    assert.deepEqual(staged.request.invalidate, [{
        entity: 'Note',
        id: wrong.id,
        reason: 'wrong',
        explanation: 'The repository name was recorded incorrectly.',
        expectedVersion: 4,
        expectedStateDigest: memoryFormationEntryStateDigest(wrong),
    }]);
    assert.deepEqual(staged.records, [{
        ref: 'changed',
        action: 'UPDATE',
        outcome: 'updated',
        reason: 'changed',
    }, {
        ref: 'wrong',
        action: 'INVALIDATE',
        outcome: 'invalidated',
        reason: 'wrong',
    }]);
});

void test('staged publication pins authorization and effective intent across config drift', async () => {
    const memory = new RecordingMemory();
    const definitions = publisherDefinitions(false);
    const config = {memoryFormationMaxAutoImportance: 0.4};
    let definitionsLookups = 0;
    const service = new MemoryFormationPublisherService(
        memory as unknown as MemoryService,
        {
            collect: () => {
                definitionsLookups += 1;
                return definitions;
            },
        } as unknown as MemoryEntityRegistryService,
        config as AppConfig,
    );
    const job = publisherJob(false);
    const staged = service.preparePublication({
        job,
        claims: [note('a', 'Pinned publication')],
        decisions: [{ref: 'a', action: 'ADD'}],
        existing: [],
    });
    assert.equal(staged.request.intent.importance, 0.4);

    config.memoryFormationMaxAutoImportance = 0.9;
    await service.publishPrepared(job, staged);

    assert.equal(definitionsLookups, 1, 'publisher replay must not reject compatible definition drift');
    assert.deepEqual(memory.publicationProvenance[0], {
        jobId: job.id,
        maxImportance: 0.4,
        memoryDefinitionDigest: job.memoryDefinitionDigest,
        operationId: staged.operationId,
    });
});

void test('formation publication clamps importance to the source agent memory policy', () => {
    const memory = new RecordingMemory();
    const definitions = publisherDefinitions(false);
    const service = new MemoryFormationPublisherService(
        memory as unknown as MemoryService,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {memoryFormationMaxAutoImportance: 0.8} as AppConfig,
    );

    const staged = service.preparePublication({
        job: {
            ...publisherJob(false),
            formationPolicy: snapshotMemoryFormationPolicy({
                read: true,
                write: true,
                formation: true,
                maxImportance: 0.3,
                entities: ['Note'],
            }),
        },
        claims: [note('bounded', 'Bounded publication')],
        decisions: [{ref: 'bounded', action: 'ADD'}],
        existing: [],
    });

    assert.equal(staged.request.intent.importance, 0.3);
});

void test('staged request and access failures have distinct safe permanent codes while outages stay retryable', async () => {
    const memory = new RecordingMemory();
    const service = publisher(memory, false);
    const job = publisherJob(false);
    const staged = service.preparePublication({
        job,
        claims: [note('a', 'Staged before schema drift')],
        decisions: [{ref: 'a', action: 'ADD'}],
        existing: [],
    });

    memory.failure = new MemoryRequestError(
        'Removed field contained Authorization: Bearer staged-personal-secret-123456.',
        'entity_payload',
    );
    await assert.rejects(
        service.publishPrepared(job, staged),
        (error: unknown) => {
            assert.ok(error instanceof MemoryFormationPermanentError);
            assert.equal(error.code, 'formation_publication_request_invalid');
            assert.equal(error.message, 'The staged memory publication failed request validation (entity_payload).');
            assert.doesNotMatch(error.message, /staged-personal-secret/u);
            return true;
        },
    );

    memory.failure = new MemoryAccessDeniedError(
        'Relation target private-id-staged-personal-secret is unreadable.',
    );
    await assert.rejects(
        service.publishPrepared(job, staged),
        (error: unknown) => {
            assert.ok(error instanceof MemoryFormationPermanentError);
            assert.equal(error.code, 'formation_publication_access_denied');
            assert.doesNotMatch(error.message, /staged-personal-secret/u);
            return true;
        },
    );

    memory.failure = new MemoryUnavailableError('temporary graph outage');
    await assert.rejects(
        service.publishPrepared(job, staged),
        (error: unknown) => error instanceof MemoryUnavailableError,
    );
});

void test('publisher preserves curator refs without allocating synthetic formation refs', async () => {
    const memory = new RecordingMemory();
    await publisher(memory, true).publish({
        job: publisherJob(true),
        claims: [note('sprout-formation-episode', 'Факт')],
        decisions: [{ref: 'sprout-formation-episode', action: 'ADD'}],
        existing: [],
    });

    const request = memory.publications[0];
    assert.ok(request);
    assert.deepEqual(request.candidates.map(({ref}) => ref), ['sprout-formation-episode']);
});

void test('formation publication respects the source agent entity allowlist', async () => {
    const memory = new RecordingMemory();
    const definitions = publisherDefinitions(true);
    const permitted = restrictMemoryGraphDefinitions(definitions, ['Note']);
    const service = new MemoryFormationPublisherService(
        memory as unknown as MemoryService,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {memoryFormationMaxAutoImportance: 0.5} as AppConfig,
    );
    await service.publish({
        job: {
            ...publisherJob(true),
            formationPolicy: snapshotMemoryFormationPolicy({
                read: true,
                write: true,
                formation: true,
                maxImportance: 1,
                entities: ['Note'],
            }),
            memoryDefinitionDigest: computeMemoryDefinitionDigest(permitted),
        },
        claims: [note('a', 'Факт')],
        decisions: [{ref: 'a', action: 'ADD'}],
        existing: [],
    });

    assert.deepEqual(memory.publications[0]?.candidates.map(({entity}) => entity), ['Note']);

    await assert.rejects(
        service.publish({
            job: {
                ...publisherJob(true),
                formationPolicy: snapshotMemoryFormationPolicy({
                    read: true,
                    write: true,
                    formation: true,
                    maxImportance: 1,
                    entities: ['Note'],
                }),
                memoryDefinitionDigest: computeMemoryDefinitionDigest(permitted),
            },
            claims: [{
                ...note('hidden-target', 'Скрытая связь'),
                relations: [{
                    relation: 'contradicts',
                    direction: 'out',
                    target: {entity: 'Episode', id: 'hidden'},
                }],
            }],
            decisions: [{ref: 'hidden-target', action: 'ADD'}],
            existing: [],
        }),
        (error: unknown) => error instanceof MemoryFormationPermanentError
            && error.code === 'memory_claim_not_permitted',
    );
    assert.equal(memory.publications.length, 1);
});

void test('a publication without the knowledge package still publishes its facts', async () => {
    const memory = new RecordingMemory();
    await publisher(memory, false).publish({
        job: publisherJob(false),
        claims: [note('a', 'Факт')],
        decisions: [{ref: 'a', action: 'ADD'}],
        existing: [],
    });

    assert.deepEqual(memory.publications[0]?.candidates.map(({ref}) => ref), ['a']);
});

void test('a plan that decides nothing never reaches the store at all', async () => {
    const memory = new RecordingMemory();
    const published = await publisher(memory, true).publish({
        job: publisherJob(true),
        claims: [note('a', 'Факт')],
        decisions: [{ref: 'a', action: 'NOOP'}],
        existing: [],
    });

    assert.deepEqual(memory.publications, []);
    assert.equal(published.entryCount, 0);
    assert.deepEqual(published.records, [{ref: 'a', action: 'NOOP', outcome: 'noop'}]);
});

void test('equivalent explicit claims with a different attribute produce no write while real conflicts remain additive', async (t) => {
    const factDescriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Fact');
    const aboutDescriptor = KNOWLEDGE_RELATIONS.find(({name}) => name === 'about');
    const contradictsDescriptor = KNOWLEDGE_RELATIONS.find(({name}) => name === 'contradicts');
    assert.ok(factDescriptor);
    assert.ok(aboutDescriptor);
    assert.ok(contradictsDescriptor);
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [factDescriptor], relations: [aboutDescriptor, contradictsDescriptor],
    });
    t.after(harness.close);
    const owner = context({teamId: 'T1', userId: 'user-1'});
    const original: MemoryCandidate = {ref: 'explicit-runtime', entity: 'Fact',
        data: {statement: 'Sprout runs on Node 20.', tags: []}, relations: [],
        attribute: 'runtime', subject: {kind: 'team'}};
    const explicit = (await harness.memory.remember({candidates: [original]}, owner)).entries[0];
    assert.ok(explicit);
    const before = await harness.memory.list({entities: ['Fact']}, owner);
    assert.equal(before.length, 1);
    assert.equal(before[0]?.system.sourceKind, 'agent_explicit');
    const definitions = harness.definitions;
    const job: MemoryFormationJob = {...publisherJob(true), teamId: 'T1',
        formationPolicy: snapshotMemoryFormationPolicy({...FULL_ACCESS_POLICY, formation: true,
            entities: [...definitions.entities.keys()]}),
        memoryDefinitionDigest: computeMemoryDefinitionDigest(definitions)};
    const service = new MemoryFormationPublisherService(harness.memory,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {...harness.config, memoryFormationMaxAutoImportance: 0.5});
    const repeated: MemoryCandidate = {...original, ref: 'automatic-runtime', attribute: 'execution-runtime'};
    const existing = await service.recallExisting(job, [repeated]);
    const target = existing.find(({entry}) => entry.id === explicit.id);
    assert.ok(target);
    assert.ok(target.candidateRefs?.includes(repeated.ref));
    assert.deepEqual(target.sameSlotCandidateRefs, []);
    const input = {job, claims: [repeated], existing,
        decisions: [{ref: repeated.ref, action: 'NOOP' as const, target: null}]};
    const plan = service.preparePublication(input);
    assert.deepEqual(plan.request.candidates, []);
    assert.deepEqual(plan.request.targets, {});
    assert.deepEqual(plan.request.evidenceTargets, {});
    assert.deepEqual(plan.request.invalidate, []);
    const published = await service.publish(input);
    assert.equal(published.entryCount, 0);
    assert.equal(published.invalidatedCount, 0);
    assert.equal(published.receipt, undefined);
    assert.deepEqual(await harness.memory.list({entities: ['Fact']}, owner), before,
        'equivalence must not duplicate, attach evidence, refresh timestamps or change explicit provenance');

    const contradiction: MemoryCandidate = {...original, ref: 'changed-runtime',
        data: {statement: 'Sprout runs on Node 22.', tags: []}};
    const conflict = await service.publish({job, claims: [contradiction],
        existing: await service.recallExisting(job, [contradiction]),
        decisions: [{ref: contradiction.ref, action: 'ADD'}]});
    assert.equal(conflict.entryCount, 1, 'a genuinely contradictory claim is still persisted');
    assert.deepEqual(conflict.records, [{ref: contradiction.ref, action: 'ADD', outcome: 'added'}]);
    assert.deepEqual((await harness.memory.list({entities: ['Fact']}, owner)).map(({id}) => id), [explicit.id]);
    const supersedes = await harness.store.edges.supersedes.findFrom({kind: 'Fact', id: explicit.id});
    assert.equal(supersedes.length, 1);
    const subordinate = await harness.store.nodes.Fact.getById(supersedes[0]?.toId ?? '', {temporalMode: 'includeEnded'});
    assert.equal(subordinate?.[MEMORY_SOURCE_KIND_PROPERTY], 'formation_auto');
    assert.equal(subordinate?.[MEMORY_SUPERSEDED_BY_PROPERTY], explicit.id);
});

async function slotSourceHarness() {
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: CORE_ENTITIES.filter(({name}) => ['Fact', 'ExternalSource', 'MessageSource', 'AgentRunSource', 'Project'].includes(name)),
        relations: KNOWLEDGE_RELATIONS.filter(({name}) => ['about', 'evidencedBy'].includes(name)),
    });
    const owner = context({teamId: 'T1', userId: 'user-1'});
    const original: MemoryCandidate = {ref: 'explicit-storage', entity: 'Fact',
        data: {statement: 'The Atlas project uses Redis for its storage engine.', tags: []},
        relations: [], attribute: 'storage-engine:Atlas', subject: {kind: 'team'}};
    const explicit = (await harness.memory.remember({candidates: [original]}, owner)).entries[0];
    assert.ok(explicit);
    const definitions = harness.definitions;
    const job: MemoryFormationJob = {...publisherJob(true), teamId: 'T1', createdAt: new Date(),
        formationPolicy: snapshotMemoryFormationPolicy({...FULL_ACCESS_POLICY, formation: true,
            entities: [...definitions.entities.keys()]}),
        memoryDefinitionDigest: computeMemoryDefinitionDigest(definitions)};
    const publisher = new MemoryFormationPublisherService(harness.memory,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {...harness.config, memoryFormationMaxAutoImportance: 0.5});
    const claim: MemoryCandidate = {...original, ref: 'automatic-storage', attribute: 'project-storage-engine:Atlas',
        data: {statement: 'The Atlas project uses Valkey for its storage engine.', tags: ['project-setting']},
        observation: 'current', evidenceRefs: [],
        externalEvidence: [{kind: 'repository', locator: 'https://example.org/atlas/config', label: 'Atlas config'}]};
    const existing = await publisher.recallExisting(job, [claim]);
    const source = existing.find(({entry}) => entry.id === explicit.id);
    assert.ok(source);
    assert.ok(source?.candidateRefs?.includes(claim.ref));
    assert.deepEqual(source.sameSlotCandidateRefs, []);
    const slotSource = {entity: explicit.entity, id: explicit.id};
    const input = {job, claims: [claim], existing,
        decisions: [{ref: claim.ref, action: 'ADD' as const, slotSource}]};
    const plan = publisher.preparePublication(input);
    return {...harness, owner, explicit, publisher, job, claim, input, plan};
}

void test('ADD slot binding copies only the stored attribute and preserves the explicit winner, payload, time and evidence', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    const before = await h.store.nodes.Fact.getById(h.explicit.id);
    const beforeEvidence = await h.store.edges.evidencedBy.findFrom({kind: 'Fact', id: h.explicit.id});
    assert.deepEqual(h.plan.request.candidates.find(({ref}) => ref === h.claim.ref), h.claim);
    assert.deepEqual(h.plan.request.targets, {});
    assert.deepEqual(h.plan.request.evidenceTargets, {});
    assert.deepEqual(h.plan.request.invalidate, []);
    assert.deepEqual(MemoryFormationExecutionPlanSchema.parse(JSON.parse(JSON.stringify(h.plan))), h.plan);
    const published = await h.publisher.publishPrepared(h.job, h.plan);
    assert.equal(published.entryCount, 1);
    assert.deepEqual(published.records, [{ref: h.claim.ref, action: 'ADD', outcome: 'added'}]);
    const current = await h.memory.list({entities: ['Fact']}, h.owner);
    assert.deepEqual(current.map(({id}) => id), [h.explicit.id]);
    const persisted = await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner);
    const automatic = persisted.find(({id}) => id !== h.explicit.id);
    assert.ok(automatic);
    assert.deepEqual(automatic.data, h.claim.data);
    assert.equal(automatic.system.claimAttribute, 'storage-engine:Atlas');
    assert.equal(automatic.system.sourceKind, 'formation_auto');
    assert.equal(automatic.system.observedAt, h.job.createdAt.toISOString());
    assert.equal(automatic.system.volatility, 'live');
    assert.equal(automatic.system.supersededBy, h.explicit.id);
    const sourceSubjects = await h.store.edges.about.findFrom({kind: 'Fact', id: h.explicit.id});
    const boundSubjects = await h.store.edges.about.findFrom({kind: 'Fact', id: automatic.id});
    assert.deepEqual(boundSubjects.map(({toId}) => toId), sourceSubjects.map(({toId}) => toId));
    const evidence = await h.store.edges.evidencedBy.findFrom({kind: 'Fact', id: automatic.id});
    assert.equal(evidence.length, 1);
    const evidenceNode = await h.store.nodes.ExternalSource.getById(evidence[0].toId);
    assert.equal(evidenceNode?.locator, h.claim.externalEvidence?.[0].locator);
    assert.deepEqual(await h.store.nodes.Fact.getById(h.explicit.id), before);
    assert.deepEqual(await h.store.edges.evidencedBy.findFrom({kind: 'Fact', id: h.explicit.id}), beforeEvidence);
    const eventsBefore = (await h.history.listEvents({teamId: 'T1'})).total;
    const replay = await h.publisher.publishPrepared(h.job, h.plan);
    assert.deepEqual(replay.receipt, published.receipt);
    assert.equal((await h.history.listEvents({teamId: 'T1'})).total, eventsBefore);
    assert.deepEqual(await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner), persisted);
});

void test('slot binding eligibility and durable operation identity cannot be bypassed by changing a staged plan', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    for (const existing of [[], h.input.existing.map((entry) => ({...entry, candidateRefs: []})),
        h.input.existing.map((entry) => ({...entry, claimSlotDigest: null}))]) {
        assert.throws(() => h.publisher.preparePublication({...h.input, existing}), MemoryFormationPermanentError);
    }
    const {slotSources: _slotSources, ...unboundRequest} = h.plan.request;
    assert.notEqual(memoryFormationOperationId(h.job.id, h.plan.memoryDefinitionDigest, unboundRequest), h.plan.operationId);
    await assert.rejects(h.publisher.publishPrepared(h.job, {...h.plan, request: unboundRequest}), /operation identity/u);
    const source = h.plan.request.slotSources?.[h.claim.ref]; assert.ok(source);
    for (const request of [
        {...h.plan.request, slotSources: {unknown: source}},
        {...h.plan.request, slotSources: {[h.claim.ref]: {...source, expectedStateDigest: undefined}}},
        {...h.plan.request, targets: {[h.claim.ref]: {...source, reason: 'changed'}}},
        {...h.plan.request, invalidate: [{...source, reason: 'wrong'}]},
        {...h.plan.request, candidates: [{...h.claim, scalar: {operation: 'increment', value: 1, unit: 'count'}}]},
    ]) assert.equal(MemoryFormationExecutionPlanSchema.safeParse({...h.plan, request}).success, false);
    assert.equal(MemoryCandidateSchema.safeParse({...h.claim, slotSource: h.input.decisions[0].slotSource}).success, false);
    assert.deepEqual((await h.memory.list({entities: ['Fact']}, h.owner)).map(({id}) => id), [h.explicit.id]);
});

for (const failure of ['missing', 'version', 'state-digest', 'ended', 'slot-digest', 'subject-links'] as const) {
    void test(`ADD slot binding fails atomically on ${failure} source drift`, async (t) => {
        const h = await slotSourceHarness(); t.after(h.close);
        const source = h.plan.request.slotSources?.[h.claim.ref]; assert.ok(source);
        let request: MemoryFormationPublishRequest = h.plan.request;
        if (failure === 'missing') {
            request = {...request, slotSources: {[h.claim.ref]: {...source, id: 'missing-source'}}};
        } else if (failure === 'version') {
            await h.store.nodes.Fact.update(h.explicit.id, {statement: 'The Atlas project uses a newer Redis release.'});
        } else if (failure === 'state-digest') {
            request = {...request, slotSources: {[h.claim.ref]: {...source, expectedStateDigest: `sha256:${'0'.repeat(64)}`}}};
        } else if (failure === 'ended') {
            await h.store.nodes.Fact.update(h.explicit.id, {}, {validTo: new Date().toISOString()});
        } else if (failure === 'slot-digest') {
            await h.store.nodes.Fact.update(h.explicit.id, {[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'0'.repeat(64)}`});
            request = {...request, slotSources: {[h.claim.ref]: await expectedNode(h.memory, h.explicit)}};
        } else {
            const about = await h.store.edges.about.findFrom({kind: 'Fact', id: h.explicit.id});
            assert.equal(about.length, 1);
            await h.store.edges.about.delete(about[0].id);
        }
        const before = await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner);
        const journal = await h.store.nodes[MEMORY_FORMATION_JOURNAL_KIND].find();
        const evidence = await h.store.nodes.ExternalSource.find();
        await assert.rejects(h.memory.rememberForFormation(request, formationContext(), provenance()),
            (error: unknown) => error instanceof MemoryRequestError && /slot source/u.test(error.message));
        assert.deepEqual(await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner), before);
        assert.deepEqual(await h.store.nodes[MEMORY_FORMATION_JOURNAL_KIND].find(), journal);
        assert.deepEqual(await h.store.nodes.ExternalSource.find(), evidence);
    });
}

void test('the store rejects slot binding mixed with mutation or increment even without the publisher', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    const source = h.plan.request.slotSources?.[h.claim.ref]; assert.ok(source);
    const before = await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner);
    const requests: readonly MemoryFormationPublishRequest[] = [
        {...h.plan.request, slotSources: {unknown: source}},
        {...h.plan.request, slotSources: {[h.claim.ref]: {...source, entity: 'Project'}}},
        {...h.plan.request, targets: {[h.claim.ref]: {...source, reason: 'changed'}}},
        {...h.plan.request, invalidate: [{...source, reason: 'wrong'}]},
        {...h.plan.request, candidates: [{...h.claim, scalar: {operation: 'increment', value: 1, unit: 'count'}}]},
    ];
    for (const request of requests) {
        await assert.rejects(h.memory.rememberForFormation(request, formationContext(), provenance()), MemoryRequestError);
        assert.deepEqual(await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner), before);
    }
    assert.deepEqual(await h.store.nodes[MEMORY_FORMATION_JOURNAL_KIND].find(), []);
});

void test('prototype-named refs retain their binding or reject before publication instead of dropping it', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    const source = h.plan.request.slotSources?.[h.claim.ref]; assert.ok(source);
    const reservedClaim: MemoryCandidate = {...h.claim, ref: '__proto__'};
    const reservedRequest = {...h.plan.request, candidates: [reservedClaim], candidateIntents: undefined,
        slotSources: Object.fromEntries([['__proto__', source]])};
    const parsed = MemoryFormationExecutionPlanSchema.safeParse({...h.plan, request: reservedRequest});
    assert.equal(parsed.success, false, 'Zod record must not silently strip the requested binding');
    assert.throws(() => h.publisher.preparePublication({...h.input, claims: [reservedClaim],
        existing: h.input.existing.map((entry) => ({...entry, candidateRefs: ['__proto__']})),
        decisions: [{ref: '__proto__', action: 'ADD', slotSource: h.input.decisions[0].slotSource}]}),
    /reserved __proto__/u);
    const constructorClaim: MemoryCandidate = {...h.claim, ref: 'constructor'};
    const published = await h.publisher.publish({...h.input, claims: [constructorClaim],
        existing: await h.publisher.recallExisting(h.job, [constructorClaim]),
        decisions: [{ref: 'constructor', action: 'ADD', slotSource: h.input.decisions[0].slotSource}]});
    assert.equal(published.entryCount, 1);
    assert.deepEqual((await h.memory.list({entities: ['Fact']}, h.owner)).map(({id}) => id), [h.explicit.id]);
    const automatic = (await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner))
        .find(({id}) => id !== h.explicit.id);
    assert.ok(automatic);
    assert.equal(automatic.system.claimAttribute, 'storage-engine:Atlas');
    assert.equal(automatic.system.supersededBy, h.explicit.id);
});

void test('slot binding resolves the candidate subject independently instead of adopting the source subject', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    const project = await h.seed.save({entity: 'Project', data: {key: 'other-project', name: 'Other project',
        summary: 'A separate project.', status: 'active'}}, h.owner);
    const differentSubject: MemoryCandidate = {...h.claim, subject: {kind: 'refs', refs: [{entity: 'Project', id: project.id}]}};
    const before = await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner);
    await assert.rejects(h.memory.rememberForFormation({...h.plan.request, candidates: [differentSubject]},
        formationContext(), provenance()), /trusted candidate subject/u);
    assert.deepEqual(await h.memory.list({entities: ['Fact'], temporalMode: 'includeEnded'}, h.owner), before);
});

void test('unbound ADD keeps separate named applicability scopes and cannot inherit an attribute implicitly', async (t) => {
    const h = await slotSourceHarness(); t.after(h.close);
    const claim: MemoryCandidate = {...h.claim, attribute: 'storage-engine:Orion',
        data: {statement: 'The Orion project uses Valkey for its storage engine.', tags: ['project-setting']}};
    const published = await h.publisher.publish({job: h.job, claims: [claim], existing: h.input.existing,
        decisions: [{ref: claim.ref, action: 'ADD', slotSource: null}]});
    assert.equal(published.entryCount, 1);
    assert.deepEqual((await h.memory.list({entities: ['Fact']}, h.owner)).map(({system}) => system.claimAttribute).sort(),
        ['storage-engine:Atlas', 'storage-engine:Orion']);
});

void test('publisher sends foreign claim conflicts through engine-owned slot arbitration', async (t) => {
    const factDescriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Fact');
    const aboutDescriptor = KNOWLEDGE_RELATIONS.find(({name}) => name === 'about');
    const contradictsDescriptor = KNOWLEDGE_RELATIONS.find(({name}) => name === 'contradicts');
    assert.ok(factDescriptor);
    assert.ok(aboutDescriptor);
    assert.ok(contradictsDescriptor);
    const harness = await createHarness(FULL_ACCESS_POLICY, {
        entities: [factDescriptor],
        relations: [aboutDescriptor, contradictsDescriptor],
    });
    t.after(harness.close);
    const owner = context({teamId: 'T1', userId: 'user-1'});
    const explicit = (await harness.memory.remember({
        candidates: [{
            ref: 'explicit-runtime',
            entity: 'Fact',
            data: {statement: 'Sprout runs on Node 20.', tags: []},
            relations: [],
            attribute: 'runtime',
            subject: {kind: 'team'},
        }],
    }, owner)).entries[0];
    assert.ok(explicit);

    const definitions = harness.definitions;
    const job: MemoryFormationJob = {
        ...publisherJob(true),
        teamId: 'T1',
        formationPolicy: snapshotMemoryFormationPolicy({
            read: true,
            write: true,
            formation: true,
            maxImportance: 1,
            entities: [...definitions.entities.keys()],
        }),
        memoryDefinitionDigest: computeMemoryDefinitionDigest(definitions),
    };
    const service = new MemoryFormationPublisherService(
        harness.memory,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        {...harness.config, memoryFormationMaxAutoImportance: 0.5},
    );
    const claim = {
        ref: 'automatic-runtime',
        entity: 'Fact',
        data: {statement: 'Sprout runs on Node 22.', tags: []},
        relations: [],
        attribute: 'runtime',
        subject: {kind: 'team'},
    } as const;
    const existing = await service.recallExisting(job, [claim]);
    assert.equal(existing.some(({entry}) => entry.id === explicit.id), true);

    const published = await service.publish({
        job,
        claims: [claim],
        decisions: [{
            ref: claim.ref,
            action: 'UPDATE',
            target: {entity: explicit.entity, id: explicit.id},
            reason: 'changed',
        }],
        existing,
    });

    assert.deepEqual(published.records, [{
        ref: claim.ref,
        action: 'UPDATE',
        outcome: 'blocked_foreign',
        reason: 'changed',
    }]);
    assert.equal(published.entryCount, 1);
    assert.equal(published.blockedCount, 0);
    assert.deepEqual(
        (await harness.memory.list({entities: ['Fact']}, owner)).map(({id}) => id),
        [explicit.id],
    );
    const supersedes = await harness.store.edges.supersedes.findFrom({
        kind: 'Fact',
        id: explicit.id,
    });
    assert.equal(supersedes.length, 1);
    const automaticId = supersedes[0]?.toId;
    assert.equal(typeof automaticId, 'string');
    const automatic = await harness.store.nodes.Fact.getById(
        automaticId ?? '',
        {temporalMode: 'includeEnded'},
    );
    assert.equal(automatic?.[MEMORY_SUPERSEDED_BY_PROPERTY], explicit.id);
    assert.equal(await harness.store.edges.contradicts.findByEndpoints(
        {kind: 'Fact', id: automaticId ?? ''},
        {kind: 'Fact', id: explicit.id},
    ), undefined);
});

void test('a consolidation batch may exceed the interactive five-candidate ceiling', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);

    const candidates = Array.from({length: 12}, (_unused, index) =>
        note(`claim-${index}`, `Факт номер ${index}`));
    const published = await harness.memory.rememberForFormation(
        {candidates},
        formationContext(),
        provenance(),
    );

    assert.equal(published.entries.length, 12);
});

void test('real consolidation publisher attributes both source turns and replay after reopen does not double daily counts', async (t) => {
    const directory = mkdtempSync(join(tmpdir(),'sprout-consolidation-history-'));
    t.after(() => rmSync(directory,{recursive:true,force:true}));
    const options = {databasePath:join(directory,'graph.sqlite'),appDatabasePath:join(directory,'app.sqlite')};
    const harness = await createHarness(undefined,options);
    for (const runId of [1,2]) {
        await harness.appDataSource.query('INSERT INTO runs(id,teamId,conversationTraceId,scopeId) VALUES (?,?,?,?)',[runId,'T1','conversation-consolidation','thread']);
        await harness.appDataSource.query('INSERT INTO panel_conversation_turns VALUES (?,?,?,?,?,?)',[`message-${runId}`,runId,'T1','conversation-consolidation','slack','thread']);
    }
    const job: MemoryFormationJob = {...publisherJob(false),teamId:'T1',sourceRunId:2,jobKind:'consolidation',sourceTurnJobIds:['source-1','source-2'],
        memoryDefinitionDigest:computeMemoryDefinitionDigest(harness.definitions),formationPolicy:snapshotMemoryFormationPolicy({...FULL_ACCESS_POLICY,formation:true})};
    const jobs = {findById:(id:string) => Promise.resolve({...job,id,jobKind:'turn',sourceRunId:id==='source-1'?1:2,sourceTurnJobIds:[]})} as unknown as MemoryFormationJobRepository;
    const createPublisher = (target: typeof harness) => new MemoryFormationPublisherService(target.memory,
        {collect:()=>target.definitions} as unknown as MemoryEntityRegistryService,{...target.config,memoryFormationMaxAutoImportance:0.5},jobs);
    const service = createPublisher(harness);
    const input = {job,claims:[note('joined','Combined turn finding')],decisions:[{ref:'joined',action:'ADD' as const}],existing:[]};
    const first = await service.publish(input);
    assert.equal(first.receipt?.version,2);
    assert.deepEqual(first.receipt?.attributions?.map((entry)=>entry.runId),[1,2]);
    harness.close();
    const reopened = await createHarness(undefined,options); t.after(reopened.close);
    const events = await reopened.history.listEvents({teamId:'T1',conversationKey:'conversation-consolidation'});
    assert.equal(events.total,1);
    assert.equal(events.items[0].stage,'consolidation');
    assert.deepEqual(events.items[0].attributions.map((entry)=>entry.messageId),['message-1','message-2']);
    const replayed = await createPublisher(reopened).publish(input);
    assert.deepEqual(replayed.receipt,first.receipt);
    const today = new Date().toISOString().slice(0,10);
    const daily = await reopened.history.daily({teamId:'T1',from:today,to:today,timezone:'UTC'});
    assert.equal(daily.days[0].created,1);
    assert.equal((await reopened.history.listEvents({teamId:'T1',runId:1})).total,1);
    assert.equal((await reopened.history.listEvents({teamId:'T1',runId:2})).total,1);
});
