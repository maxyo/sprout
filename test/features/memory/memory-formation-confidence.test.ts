import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutEntity} from '@sprout/sdk';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {
    MemoryNodeCollection,
    MemoryStore,
} from '../../../src/features/memory/memory-store.types';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {canonicalPersonKey} from '../../../src/features/memory/memory-canonical-keys';
import {computeMemoryDefinitionDigest} from '../../../src/features/memory/memory-candidate-compiler';
import type {
    MemoryEntityRegistryService,
} from '../../../src/features/memory/memory-entity-registry.service';
import {
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {
    memoryFormationEntryStateDigest,
} from '../../../src/features/memory/formation/memory-formation-publication';
import {
    MemoryFormationPublisherService,
} from '../../../src/features/memory/formation/memory-formation-publisher.service';
import type {
    MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import type {
    MemoryFormationExpectedNode,
    MemoryFormationPublishRequest,
} from '../../../src/features/memory/memory.service';
import {
    MemoryReviewConfirmationEvidenceSchema,
    type MemoryEvidenceRegistry,
    type MemoryReviewConfirmationDirective,
} from '../../../src/shared/contracts/memory-evidence';
import {context, createHarness, type Harness} from './memory-harness';

const SOURCE_ENTITY_NAMES = new Set([
    'AgentRunSource',
    'ConversationSource',
    'ExternalSource',
    'MessageSource',
    'PrincipalIdentity',
]);
const CONFIDENCE_RELATION_NAMES = new Set([
    'about',
    'aliasOf',
    'authoredBy',
    'contradicts',
    'evidencedBy',
    'messageInConversation',
]);

const CONFIDENCE_ENTITIES: readonly SproutEntity[] = [
    ...CORE_ENTITIES.filter(({name}) => name === 'Person'),
    ...KNOWLEDGE_ENTITIES.filter(({name}) => (
        SOURCE_ENTITY_NAMES.has(name)
        || name === 'Fact'
        || name === 'OperatingRule'
        || name === 'Preference'
    )),
];

function formationContext(jobId: string): McpToolContext {
    return context({
        agentName: 'memory-curator',
        origin: {kind: 'agent', agentName: 'memory-curator'},
        teamId: 'T1',
        userId: 'requesting-user',
        idempotencyKey: jobId,
    });
}

function provenance(jobId: string) {
    return {
        jobId,
        maxImportance: 0.5,
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
    };
}

function messageEvidence(input: Readonly<{
    index: number;
    platform: string;
    externalId: string;
    canonicalUserId?: string;
    authorRef?: string;
    evidenceRef?: string;
    handle?: string;
    email?: string;
    reviewConfirmation?: MemoryReviewConfirmationDirective;
}>): MemoryEvidenceRegistry {
    return {
        version: 1,
        entries: [{
            kind: 'message',
            ref: input.evidenceRef ?? 'source:m1',
            sourceType: input.platform,
            sessionId: `session-${String(input.index)}`,
            messageId: `message-${String(input.index)}`,
            sessionNumber: input.index,
            messageNumber: 1,
            role: 'user',
            observedAt: `2026-08-${String(input.index).padStart(2, '0')}T10:00:00.000Z`,
            contentDigest: `sha256:${input.index.toString(16).padStart(64, '0')}`,
            ...(input.reviewConfirmation === undefined
                ? {}
                : {reviewConfirmation: input.reviewConfirmation}),
            author: {
                ref: input.authorRef ?? 'subject:a1',
                platform: input.platform,
                externalId: input.externalId,
                displayName: input.externalId,
                ...(input.canonicalUserId === undefined
                    ? {}
                    : {canonicalUserId: input.canonicalUserId}),
                ...(input.handle === undefined ? {} : {handle: input.handle}),
                ...(input.email === undefined ? {} : {email: input.email}),
            },
        }],
    };
}

function confirmationContext(
    registry: MemoryEvidenceRegistry,
    userId: string,
): McpToolContext {
    const confirmation = MemoryReviewConfirmationEvidenceSchema.parse(registry.entries[0]);
    return context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId,
        memoryReviewConfirmations: [confirmation],
    });
}

function noteCandidate(): MemoryCandidate {
    return {
        ref: 'claim',
        entity: 'Note',
        data: {title: 'Atlas database', body: 'Atlas uses PostgreSQL.'},
        relations: [],
        evidenceRefs: ['source:m1'],
    };
}

async function currentExpected(
    harness: Harness,
    entity: string,
    id: string,
): Promise<MemoryFormationExpectedNode> {
    const snapshots = await harness.memory.listForFormationSnapshots(
        {entities: [entity], limit: 50},
        formationContext('snapshot-read'),
    );
    const snapshot = snapshots.find(({entry}) => entry.id === id);
    assert.ok(snapshot);
    return {
        entity,
        id,
        expectedVersion: snapshot.revision,
        expectedStateDigest: memoryFormationEntryStateDigest(snapshot.entry),
    };
}

async function publish(
    harness: Harness,
    jobId: string,
    candidate: MemoryCandidate,
    evidenceRegistry: MemoryEvidenceRegistry,
    evidenceTarget?: MemoryFormationExpectedNode,
) {
    const request: MemoryFormationPublishRequest = {
        candidates: [candidate],
        evidenceRegistry,
        intent: {confidence: 1, trustTier: 'verified'},
        ...(evidenceTarget === undefined
            ? {}
            : {evidenceTargets: {[candidate.ref]: evidenceTarget}}),
    };
    return harness.memory.rememberForFormation(
        request,
        formationContext(jobId),
        provenance(jobId),
    );
}

async function confidenceHarness(
    decorateStore?: (store: MemoryStore) => MemoryStore,
): Promise<Harness> {
    return createHarness(undefined, {
        entities: CONFIDENCE_ENTITIES,
        relations: KNOWLEDGE_RELATIONS.filter(({name}) => (
            CONFIDENCE_RELATION_NAMES.has(name)
        )),
        ...(decorateStore === undefined ? {} : {decorateStore}),
    });
}

function failReviewActivation(store: MemoryStore): MemoryStore {
    const transaction: MemoryStore['transaction'] = <T>(
        run: (current: Parameters<Parameters<MemoryStore['transaction']>[0]>[0]) => Promise<T>,
    ): Promise<T> => store.transaction(async (current) => {
        const operatingRules = current.nodes.OperatingRule;
        if (operatingRules === undefined) throw new Error('OperatingRule collection is missing.');
        const update: MemoryNodeCollection['update'] = async (id, props, options) => {
            if (props[MEMORY_REVIEW_STATE_PROPERTY] === 'active') {
                throw new Error('Synthetic activation failure.');
            }
            return operatingRules.update(id, props, options);
        };
        const guarded = new Proxy(operatingRules, {
            get(target, property, receiver): unknown {
                if (property === 'update') return update;
                return Reflect.get(target, property, receiver) as unknown;
            },
        });
        return run({
            nodes: new Proxy(current.nodes, {
                get(target, property, receiver): unknown {
                    if (property === 'OperatingRule') return guarded;
                    return Reflect.get(target, property, receiver) as unknown;
                },
            }),
            edges: current.edges,
        });
    });
    return new Proxy(store, {
        get(target, property, receiver): unknown {
            if (property === 'transaction') return transaction;
            return Reflect.get(target, property, receiver) as unknown;
        },
    });
}

function publisherJob(
    harness: Harness,
    id: string,
    evidenceRegistry: MemoryEvidenceRegistry,
): MemoryFormationJob {
    const now = new Date('2026-08-20T10:00:00.000Z');
    return {
        id,
        jobKind: 'turn',
        observationKey: `message:${id}`,
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-extract',
        reconcileModel: 'gpt-reconcile',
        sourceRunId: 42,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: 'T1',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: 'Atlas uses PostgreSQL.',
                evidenceRefs: ['source:m1'],
                truncated: false,
            }],
            originalBytes: 22,
            storedBytes: 22,
            truncated: false,
        },
        evidenceRegistry,
        source: {
            provider: 'openai',
            model: 'gpt-test',
            reasoningEffort: null,
            llmParameters: null,
        },
        requestingUserId: 'requesting-user',
        credentialOwnerUserId: 'requesting-user',
        credentialSource: 'personal',
        memoryDefinitionDigest: computeMemoryDefinitionDigest(harness.definitions),
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'formation-worker',
        leaseToken: '60000000-0000-4000-8000-000000000001',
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

function publisher(harness: Harness): MemoryFormationPublisherService {
    return new MemoryFormationPublisherService(
        harness.memory,
        {collect: () => harness.definitions} as unknown as MemoryEntityRegistryService,
        {
            ...harness.config,
            memoryFormationMaxAutoImportance: 0.5,
        } as AppConfig,
    );
}

void test('repetition by one canonical author adds evidence without raising confidence', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);

    const first = await publish(
        harness,
        '00000000-0000-4000-8000-000000000031',
        noteCandidate(),
        messageEvidence({index: 1, platform: 'slack', externalId: 'U-A', canonicalUserId: 'alice'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    assert.equal(first.entries[0]?.system.confidence, 0.6);
    assert.equal(first.entries[0]?.system.trustTier, 'observed');

    for (let index = 2; index <= 5; index += 1) {
        await publish(
            harness,
            `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
            noteCandidate(),
            messageEvidence({
                index,
                platform: index % 2 === 0 ? 'jira' : 'slack',
                externalId: index % 2 === 0 ? 'alice-jira' : 'U-A',
                canonicalUserId: 'alice',
            }),
            await currentExpected(harness, 'Note', id),
        );
    }

    const node = await harness.store.nodes.Note.getById(id);
    assert.ok(node);
    assert.equal(node[MEMORY_CONFIDENCE_PROPERTY], 0.6);
    assert.equal((await harness.store.nodes.Note.find()).length, 1);
    assert.equal((await harness.store.nodes.Person.find()).length, 1);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({
        kind: 'Note',
        id,
    })).length, 5);
});

void test('publisher stages a targeted NOOP with an optimistic evidence-only fence', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '61000000-0000-4000-8000-000000000001',
        noteCandidate(),
        messageEvidence({index: 18, platform: 'slack', externalId: 'U-A'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const snapshot = (await harness.memory.listForFormationSnapshots(
        {entities: ['Note'], limit: 50},
        formationContext('publisher-snapshot'),
    )).find(({entry}) => entry.id === id);
    assert.ok(snapshot);
    const registry = messageEvidence({index: 19, platform: 'slack', externalId: 'U-A'});
    const job = publisherJob(
        harness,
        '61000000-0000-4000-8000-000000000002',
        registry,
    );

    const staged = publisher(harness).preparePublication({
        job,
        claims: [noteCandidate()],
        decisions: [{
            ref: 'claim',
            action: 'NOOP',
            target: {entity: 'Note', id},
        }],
        existing: [snapshot],
    });

    assert.deepEqual(staged.request.targets, {});
    assert.deepEqual(staged.request.evidenceTargets, {
        claim: {
            entity: 'Note',
            id,
            expectedVersion: snapshot.revision,
            expectedStateDigest: memoryFormationEntryStateDigest(snapshot.entry),
        },
    });
    assert.deepEqual(staged.request.candidates.map(({ref}) => ref), ['claim']);
});

void test('a second canonical author raises confidence while aliases of one Person do not', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '10000000-0000-4000-8000-000000000001',
        noteCandidate(),
        messageEvidence({index: 6, platform: 'slack', externalId: 'U-A', canonicalUserId: 'alice'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);

    await publish(
        harness,
        '10000000-0000-4000-8000-000000000002',
        noteCandidate(),
        messageEvidence({index: 7, platform: 'jira', externalId: 'alice-jira', canonicalUserId: 'alice'}),
        await currentExpected(harness, 'Note', id),
    );
    assert.equal(
        (await harness.store.nodes.Note.getById(id))?.[MEMORY_CONFIDENCE_PROPERTY],
        0.6,
    );

    await publish(
        harness,
        '10000000-0000-4000-8000-000000000003',
        noteCandidate(),
        messageEvidence({index: 8, platform: 'slack', externalId: 'U-B', canonicalUserId: 'bob'}),
        await currentExpected(harness, 'Note', id),
    );
    assert.equal(
        (await harness.store.nodes.Note.getById(id))?.[MEMORY_CONFIDENCE_PROPERTY],
        0.7,
    );
    assert.equal((await harness.store.nodes.Person.find()).length, 2);
    assert.equal((await harness.store.nodes.PrincipalIdentity.find()).length, 3);
});

void test('unlinked PrincipalIdentity is the independent-author fallback', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '20000000-0000-4000-8000-000000000001',
        noteCandidate(),
        messageEvidence({index: 9, platform: 'slack', externalId: 'U-A'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    await publish(
        harness,
        '20000000-0000-4000-8000-000000000002',
        noteCandidate(),
        messageEvidence({index: 10, platform: 'slack', externalId: 'U-A'}),
        await currentExpected(harness, 'Note', id),
    );
    assert.equal(
        (await harness.store.nodes.Note.getById(id))?.[MEMORY_CONFIDENCE_PROPERTY],
        0.6,
    );
    await publish(
        harness,
        '20000000-0000-4000-8000-000000000003',
        noteCandidate(),
        messageEvidence({index: 11, platform: 'slack', externalId: 'U-B'}),
        await currentExpected(harness, 'Note', id),
    );
    assert.equal(
        (await harness.store.nodes.Note.getById(id))?.[MEMORY_CONFIDENCE_PROPERTY],
        0.7,
    );
});

void test('stale evidence-only target is blocked before evidence attachment', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '30000000-0000-4000-8000-000000000001',
        noteCandidate(),
        messageEvidence({index: 12, platform: 'slack', externalId: 'U-A'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const stale = await currentExpected(harness, 'Note', id);
    await harness.store.nodes.Note.update(id, {[MEMORY_CONFIDENCE_PROPERTY]: 0.61});

    const attempted = await publish(
        harness,
        '30000000-0000-4000-8000-000000000002',
        noteCandidate(),
        messageEvidence({index: 13, platform: 'slack', externalId: 'U-B'}),
        stale,
    );

    assert.deepEqual(attempted.blocked, [{entity: 'Note', id}]);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: 'Note', id})).length, 1);
});

void test('retrying an evidence-only publication is idempotent', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '31000000-0000-4000-8000-000000000001',
        noteCandidate(),
        messageEvidence({index: 20, platform: 'slack', externalId: 'U-A'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    const target = await currentExpected(harness, 'Note', id);
    const registry = messageEvidence({index: 21, platform: 'slack', externalId: 'U-B'});
    const jobId = '31000000-0000-4000-8000-000000000002';

    const attached = await publish(harness, jobId, noteCandidate(), registry, target);
    const replayed = await publish(harness, jobId, noteCandidate(), registry, target);

    assert.deepEqual(attached.entries, []);
    assert.deepEqual(replayed.entries, []);
    assert.deepEqual(replayed.relations, []);
    assert.deepEqual(replayed.receipt, attached.receipt);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: 'Note', id})).length, 2);
});

function teamRuleCandidate(
    ref: string,
    statement = 'Every production deploy requires two reviewers.',
    attribute = 'production_deploy_review',
): MemoryCandidate {
    return {
        ref,
        entity: 'OperatingRule',
        data: {statement, exceptions: [], tags: []},
        relations: [],
        attribute,
        subject: {kind: 'team'},
        evidenceRefs: ['source:m1'],
    };
}

function formationFactCandidate(
    ref: string,
    statement: string,
    attribute: string,
): MemoryCandidate {
    return {
        ref,
        entity: 'Fact',
        data: {statement, tags: []},
        relations: [],
        attribute,
        subject: {kind: 'team'},
        evidenceRefs: ['source:m1'],
    };
}

function explicitTeamRuleCandidate(
    ref: string,
    statement: string,
    attribute = 'production_deploy_review',
): MemoryCandidate {
    return {
        ref,
        entity: 'OperatingRule',
        data: {statement, exceptions: [], tags: []},
        relations: [],
        attribute,
        subject: {kind: 'team'},
    };
}

function teamPreferenceCandidate(
    ref: string,
    statement: string,
    withEvidence: boolean,
): MemoryCandidate {
    return {
        ref,
        entity: 'Preference',
        data: {statement, category: 'scm', tags: []},
        relations: [],
        attribute: 'merge_strategy',
        subject: {kind: 'team'},
        ...(withEvidence ? {evidenceRefs: ['source:m1']} : {}),
    };
}

async function reviewedTeamRule(
    harness: Harness,
    input: Readonly<{
        state: 'proposed' | 'active';
        attribute: string;
        firstJobId: string;
        confirmationJobId?: string;
        firstEvidenceIndex: number;
        confirmationEvidenceIndex?: number;
    }>,
) {
    const candidate = teamRuleCandidate(
        'rule',
        `The ${input.attribute} rule requires two reviewers.`,
        input.attribute,
    );
    const first = await publish(
        harness,
        input.firstJobId,
        candidate,
        messageEvidence({
            index: input.firstEvidenceIndex,
            platform: 'slack',
            externalId: `alice-${input.attribute}`,
            canonicalUserId: 'alice',
        }),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    if (input.state === 'active') {
        assert.ok(input.confirmationJobId);
        assert.ok(input.confirmationEvidenceIndex);
        await publish(
            harness,
            input.confirmationJobId,
            candidate,
            messageEvidence({
                index: input.confirmationEvidenceIndex,
                platform: 'slack',
                externalId: `bob-${input.attribute}`,
                canonicalUserId: 'bob',
            }),
            await currentExpected(harness, 'OperatingRule', id),
        );
    }
    const node = await harness.store.nodes.OperatingRule.getById(id);
    assert.ok(node);
    assert.equal(node[MEMORY_REVIEW_STATE_PROPERTY], input.state);
    return {candidate, id, node};
}

const PROPOSED_POLICY_MUTATION_ERROR = /requires verified confirmation/u;

void test('semantic writes and the test seed port cannot rewrite a proposed team rule', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '39000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 13,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const proposed = formed.entries[0];
    assert.ok(proposed);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });
    const before = await harness.store.nodes.OperatingRule.getById(proposed.id);

    await assert.rejects(harness.memory.correct({
        entity: 'OperatingRule',
        id: proposed.id,
        expectedVersion: proposed.version,
        data: {},
        reason: 'changed',
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);
    await assert.rejects(harness.seed.save({
        entity: 'OperatingRule',
        id: proposed.id,
        data: {statement: 'Every production deploy may skip review.'},
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);
    await assert.rejects(harness.seed.update({
        entity: 'OperatingRule',
        id: proposed.id,
        data: {statement: 'Every production deploy may skip review.'},
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);

    assert.deepEqual(await harness.store.nodes.OperatingRule.getById(proposed.id), before);
});

void test('ordinary remember paths cannot replace or promote a proposed automatic team rule', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '39000000-0000-4000-8000-000000000002',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 13,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const proposed = formed.entries[0];
    assert.ok(proposed);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });
    const workflowWriter = context({
        origin: {
            kind: 'workflow',
            workflowName: 'proposed-policy-test',
            runId: 'workflow-run',
            stepId: 'remember',
        },
        teamId: 'T1',
        userId: 'alice',
    });
    const before = await harness.store.nodes.OperatingRule.getById(proposed.id);
    const exact = explicitTeamRuleCandidate(
        'exact-rule',
        'Every production deploy requires two reviewers.',
    );
    const conflicting = explicitTeamRuleCandidate(
        'conflicting-rule',
        'Every production deploy may skip review.',
    );

    for (const mode of ['invalidate', 'erase'] as const) {
        await assert.rejects(harness.memory.forget({
            entity: 'OperatingRule',
            id: proposed.id,
            mode,
        }, writer), PROPOSED_POLICY_MUTATION_ERROR);
    }
    await assert.rejects(
        harness.memory.remember({candidates: [exact]}, writer),
        PROPOSED_POLICY_MUTATION_ERROR,
    );
    await assert.rejects(
        harness.memory.remember({candidates: [conflicting]}, writer),
        PROPOSED_POLICY_MUTATION_ERROR,
    );
    await assert.rejects(
        harness.memory.rememberForWorkflow({candidates: [conflicting]}, workflowWriter),
        PROPOSED_POLICY_MUTATION_ERROR,
    );
    await assert.rejects(
        harness.memory.rememberForProjection({candidates: [conflicting]}, workflowWriter),
        PROPOSED_POLICY_MUTATION_ERROR,
    );

    assert.deepEqual(await harness.store.nodes.OperatingRule.getById(proposed.id), before);
    assert.equal((await harness.store.nodes.OperatingRule.find()).length, 1);
});

void test('direct correction and remember cannot bypass a proposed team preference', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '39000000-0000-4000-8000-000000000003',
        teamPreferenceCandidate('team-preference', 'The team prefers squash merges.', true),
        messageEvidence({
            index: 13,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const proposed = formed.entries[0];
    assert.ok(proposed);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });

    await assert.rejects(harness.memory.correct({
        entity: 'Preference',
        id: proposed.id,
        expectedVersion: proposed.version,
        data: {},
        reason: 'changed',
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);
    await assert.rejects(harness.memory.remember({
        candidates: [teamPreferenceCandidate(
            'preference-conflict',
            'The team prefers merge commits.',
            false,
        )],
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);

    const stored = await harness.store.nodes.Preference.getById(proposed.id);
    assert.equal(stored?.[MEMORY_REVIEW_STATE_PROPERTY], 'proposed');
    assert.equal((await harness.store.nodes.Preference.find()).length, 1);
});

void test('formation Fact claims cannot displace proposed or confirmed reviewed claims', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const cases = [{
        state: 'proposed' as const,
        attribute: 'reviewed_slot_proposed',
        firstJobId: '61000000-0000-4000-8000-000000000001',
        conflictJobId: '61000000-0000-4000-8000-000000000002',
        firstEvidenceIndex: 1,
        conflictEvidenceIndex: 2,
    }, {
        state: 'active' as const,
        attribute: 'reviewed_slot_active',
        firstJobId: '62000000-0000-4000-8000-000000000001',
        confirmationJobId: '62000000-0000-4000-8000-000000000002',
        conflictJobId: '62000000-0000-4000-8000-000000000003',
        firstEvidenceIndex: 3,
        confirmationEvidenceIndex: 4,
        conflictEvidenceIndex: 5,
    }];

    for (const current of cases) {
        const rule = await reviewedTeamRule(harness, current);
        const conflict = await publish(
            harness,
            current.conflictJobId,
            formationFactCandidate(
                `fact-${current.state}`,
                `A conflicting ${current.state} value.`,
                current.attribute,
            ),
            messageEvidence({
                index: current.conflictEvidenceIndex,
                platform: 'slack',
                externalId: `alice-conflict-${current.state}`,
                canonicalUserId: 'alice',
            }),
        );
        const fact = conflict.entries[0];
        assert.ok(fact);
        assert.equal(
            (await harness.store.nodes.Fact.getById(
                fact.id,
                {temporalMode: 'includeEnded'},
            ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
            rule.id,
        );
        assert.deepEqual(await harness.store.nodes.OperatingRule.getById(rule.id), rule.node);
    }
});

void test('a new proposed claim is retired behind a pre-existing reviewed incumbent', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const incumbent = await reviewedTeamRule(harness, {
        state: 'proposed',
        attribute: 'reviewed_incumbent_slot',
        firstJobId: '62500000-0000-4000-8000-000000000001',
        firstEvidenceIndex: 13,
    });
    const challenger = await publish(
        harness,
        '62500000-0000-4000-8000-000000000002',
        teamRuleCandidate(
            'challenger',
            'The reviewed incumbent rule permits deployment without review.',
            'reviewed_incumbent_slot',
        ),
        messageEvidence({
            index: 14,
            platform: 'slack',
            externalId: 'alice-challenger',
            canonicalUserId: 'alice',
        }),
    );
    const challengerEntry = challenger.entries[0];
    assert.ok(challengerEntry);

    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(
            challengerEntry.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        incumbent.id,
    );
    assert.deepEqual(
        (await harness.store.nodes.OperatingRule.find()).map(({id}) => id),
        [incumbent.id],
    );
});

void test('formation UPDATE and INVALIDATE cannot mutate proposed or confirmed claims', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const cases = [{
        state: 'proposed' as const,
        attribute: 'mutation_fence_proposed',
        firstJobId: '63000000-0000-4000-8000-000000000001',
        updateJobId: '63000000-0000-4000-8000-000000000002',
        invalidateJobId: '63000000-0000-4000-8000-000000000003',
        firstEvidenceIndex: 6,
        updateEvidenceIndex: 7,
    }, {
        state: 'active' as const,
        attribute: 'mutation_fence_active',
        firstJobId: '64000000-0000-4000-8000-000000000001',
        confirmationJobId: '64000000-0000-4000-8000-000000000002',
        updateJobId: '64000000-0000-4000-8000-000000000003',
        invalidateJobId: '64000000-0000-4000-8000-000000000004',
        firstEvidenceIndex: 8,
        confirmationEvidenceIndex: 9,
        updateEvidenceIndex: 10,
    }];

    for (const current of cases) {
        const rule = await reviewedTeamRule(harness, current);
        const expected = await currentExpected(harness, 'OperatingRule', rule.id);
        const candidate = teamRuleCandidate(
            `update-${current.state}`,
            `The ${current.attribute} rule no longer requires review.`,
            current.attribute,
        );
        const updated = await harness.memory.rememberForFormation({
            candidates: [candidate],
            targets: {
                [candidate.ref]: {...expected, reason: 'changed'},
            },
            evidenceRegistry: messageEvidence({
                index: current.updateEvidenceIndex,
                platform: 'slack',
                externalId: `alice-update-${current.state}`,
                canonicalUserId: 'alice',
            }),
        }, formationContext(current.updateJobId), provenance(current.updateJobId));
        assert.deepEqual(updated.entries, []);
        assert.deepEqual(updated.blocked, [{entity: 'OperatingRule', id: rule.id}]);
        assert.deepEqual(await harness.store.nodes.OperatingRule.getById(rule.id), rule.node);

        const invalidated = await harness.memory.rememberForFormation({
            candidates: [],
            invalidate: [{...expected, reason: 'wrong'}],
            invalidatedAt: '2026-08-31T10:00:00.000Z',
        }, formationContext(current.invalidateJobId), provenance(current.invalidateJobId));
        assert.deepEqual(invalidated.invalidated, []);
        assert.deepEqual(invalidated.blocked, [{entity: 'OperatingRule', id: rule.id}]);
        assert.deepEqual(await harness.store.nodes.OperatingRule.getById(rule.id), rule.node);
    }
});

void test('explicit APIs can remember, correct and forget a confirmed reviewed claim', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });
    const correctionTarget = await reviewedTeamRule(harness, {
        state: 'active',
        attribute: 'explicit_correction_after_review',
        firstJobId: '64500000-0000-4000-8000-000000000001',
        confirmationJobId: '64500000-0000-4000-8000-000000000002',
        firstEvidenceIndex: 1,
        confirmationEvidenceIndex: 2,
    });

    const corrected = await harness.memory.correct({
        entity: 'OperatingRule',
        id: correctionTarget.id,
        expectedVersion: correctionTarget.node.meta.version,
        data: {statement: 'Every production deploy requires three reviewers.'},
        reason: 'changed',
    }, writer);

    assert.equal(corrected.entry.data.statement, 'Every production deploy requires three reviewers.');
    assert.equal(corrected.entry.system.sourceKind, 'agent_explicit');
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(
            correctionTarget.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        corrected.entry.id,
    );

    const forgetTarget = await reviewedTeamRule(harness, {
        state: 'active',
        attribute: 'explicit_forget_after_review',
        firstJobId: '64600000-0000-4000-8000-000000000001',
        confirmationJobId: '64600000-0000-4000-8000-000000000002',
        firstEvidenceIndex: 3,
        confirmationEvidenceIndex: 4,
    });
    const forgotten = await harness.memory.forget({
        entity: 'OperatingRule',
        id: forgetTarget.id,
        reason: 'The team explicitly retired this rule.',
    }, writer);

    assert.equal(forgotten.forgotten, true);
    assert.equal(forgotten.mode, 'invalidate');
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(
            forgetTarget.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY],
        true,
    );

    const rememberTarget = await reviewedTeamRule(harness, {
        state: 'active',
        attribute: 'explicit_remember_after_review',
        firstJobId: '64800000-0000-4000-8000-000000000001',
        confirmationJobId: '64800000-0000-4000-8000-000000000002',
        firstEvidenceIndex: 7,
        confirmationEvidenceIndex: 8,
    });
    const remembered = (await harness.memory.remember({
        candidates: [explicitTeamRuleCandidate(
            'explicit-rule-after-review',
            'The team explicitly replaced the confirmed automatic rule.',
            'explicit_remember_after_review',
        )],
    }, writer)).entries[0];
    assert.ok(remembered);
    assert.equal(remembered.system.sourceKind, 'agent_explicit');
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(
            rememberTarget.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        remembered.id,
    );
});

void test('an unknown automatic review state fails closed for every mutation authority', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const rule = await reviewedTeamRule(harness, {
        state: 'proposed',
        attribute: 'future_review_state',
        firstJobId: '64700000-0000-4000-8000-000000000001',
        firstEvidenceIndex: 5,
    });
    const unknown = await harness.store.nodes.OperatingRule.update(rule.id, {
        [MEMORY_REVIEW_STATE_PROPERTY]: 'future-review-state',
    });
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });

    await assert.rejects(harness.memory.correct({
        entity: 'OperatingRule',
        id: rule.id,
        expectedVersion: unknown.meta.version,
        data: {statement: 'A corrupt review state must not grant write authority.'},
        reason: 'wrong',
    }, writer), PROPOSED_POLICY_MUTATION_ERROR);
    await assert.rejects(
        harness.memory.forget({entity: 'OperatingRule', id: rule.id}, writer),
        PROPOSED_POLICY_MUTATION_ERROR,
    );

    const conflicting = await publish(
        harness,
        '64700000-0000-4000-8000-000000000002',
        formationFactCandidate(
            'future-state-conflict',
            'A corrupt review state permits an automatic replacement.',
            'future_review_state',
        ),
        messageEvidence({
            index: 6,
            platform: 'slack',
            externalId: 'alice-future-state',
            canonicalUserId: 'alice',
        }),
    );
    const loser = conflicting.entries[0];
    assert.ok(loser);
    assert.equal(
        (await harness.store.nodes.Fact.getById(
            loser.id,
            {temporalMode: 'includeEnded'},
        ))?.[MEMORY_SUPERSEDED_BY_PROPERTY],
        rule.id,
    );
    assert.deepEqual(await harness.store.nodes.OperatingRule.getById(rule.id), unknown);
});

void test('claim subjects cannot be changed through caller-supplied about relations', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    });
    const cases = [{
        state: 'proposed' as const,
        attribute: 'relation_fence_proposed',
        firstJobId: '65000000-0000-4000-8000-000000000001',
        relationJobId: '65000000-0000-4000-8000-000000000002',
        firstEvidenceIndex: 11,
        relationEvidenceIndex: 12,
    }, {
        state: 'active' as const,
        attribute: 'relation_fence_active',
        firstJobId: '66000000-0000-4000-8000-000000000001',
        confirmationJobId: '66000000-0000-4000-8000-000000000002',
        relationJobId: '66000000-0000-4000-8000-000000000003',
        firstEvidenceIndex: 13,
        confirmationEvidenceIndex: 14,
        relationEvidenceIndex: 15,
    }];

    for (const current of cases) {
        const rule = await reviewedTeamRule(harness, current);
        const noteCountBefore = (await harness.store.nodes.Note.find()).length;
        const inboundRelation = {
            relation: 'about',
            direction: 'in' as const,
            target: {entity: 'OperatingRule', id: rule.id},
            data: {status: 'asserted', reason: 'model_supplied_subject'},
        };
        const formationCandidate: MemoryCandidate = {
            ref: `formation-relation-carrier-${current.state}`,
            entity: 'Note',
            data: {
                title: `Formation carrier ${current.state}`,
                body: 'Must not become a policy subject.',
                tags: [],
            },
            relations: [inboundRelation],
            evidenceRefs: ['source:m1'],
        };
        await assert.rejects(
            publish(
                harness,
                current.relationJobId,
                formationCandidate,
                messageEvidence({
                    index: current.relationEvidenceIndex,
                    platform: 'slack',
                    externalId: `alice-relation-${current.state}`,
                    canonicalUserId: 'alice',
                }),
            ),
            /about.+claim entity.+engine-owned/u,
        );

        await assert.rejects(
            harness.memory.remember({
                candidates: [{
                    ref: `ordinary-relation-carrier-${current.state}`,
                    entity: 'Note',
                    data: {
                        title: `Ordinary carrier ${current.state}`,
                        body: 'Must not become a policy subject.',
                        tags: [],
                    },
                    relations: [inboundRelation],
                }],
            }, writer),
            /about.+claim entity.+engine-owned/u,
        );

        const correctionTarget = await harness.seed.save({
            entity: 'Note',
            data: {
                title: `Correction carrier ${current.state}`,
                body: 'Before correction.',
                tags: [],
            },
        }, writer);
        await assert.rejects(
            harness.memory.correct({
                entity: 'Note',
                id: correctionTarget.id,
                expectedVersion: correctionTarget.version,
                data: {body: 'After correction.'},
                reason: 'changed',
                relations: [{
                    relation: 'about',
                    direction: 'in',
                    target: {entity: 'OperatingRule', id: rule.id},
                    data: {status: 'asserted', reason: 'model_supplied_subject'},
                }],
            }, writer),
            /about.+claim entity.+engine-owned/u,
        );

        const relatedNotes = (await harness.store.edges.about.findFrom({
            kind: 'OperatingRule',
            id: rule.id,
        })).filter(({toKind}) => toKind === 'Note');
        assert.deepEqual(relatedNotes, []);
        assert.equal((await harness.store.nodes.Note.find()).length, noteCountBefore + 1);
        assert.equal(
            (await harness.store.nodes.Note.getById(correctionTarget.id))?.body,
            'Before correction.',
        );
    }
});

void test('a team rule stays proposed until a second canonical author confirms it', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const reader = context({agentName: 'assistant', teamId: 'T1', userId: 'alice'});
    const first = await publish(
        harness,
        '40000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({index: 14, platform: 'slack', externalId: 'U-A', canonicalUserId: 'alice'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    assert.equal(first.entries[0]?.system.reviewState, 'proposed');
    assert.deepEqual(
        (await harness.memory.recall({
            query: 'production deploy requires two reviewers',
            entities: ['OperatingRule'],
        }, reader)).hits,
        [],
    );
    assert.deepEqual(
        (await harness.memory.recall({
            anchor: {entity: 'OperatingRule', id},
        }, reader)).hits,
        [],
    );
    assert.deepEqual(await harness.memory.searchForPromptContext({
        query: 'production deploy requires two reviewers',
        entities: ['OperatingRule'],
        detail: 'summary',
    }, reader), []);
    assert.deepEqual(await harness.memory.listForStandingContext({
        entities: ['OperatingRule'],
        detail: 'summary',
        limit: 25,
    }, reader), []);

    await publish(
        harness,
        '40000000-0000-4000-8000-000000000002',
        teamRuleCandidate('rule'),
        messageEvidence({index: 15, platform: 'jira', externalId: 'alice-jira', canonicalUserId: 'alice'}),
        await currentExpected(harness, 'OperatingRule', id),
    );
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );

    await publish(
        harness,
        '40000000-0000-4000-8000-000000000003',
        teamRuleCandidate('rule'),
        messageEvidence({index: 16, platform: 'slack', externalId: 'U-B', canonicalUserId: 'bob'}),
        await currentExpected(harness, 'OperatingRule', id),
    );
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'active',
    );
    assert.deepEqual(
        (await harness.memory.recall({
            anchor: {entity: 'OperatingRule', id},
        }, reader)).hits.map((entry) => entry.id),
        [id],
    );
    assert.deepEqual(
        (await harness.memory.listForStandingContext({
            entities: ['OperatingRule'],
            detail: 'summary',
            limit: 25,
        }, reader)).map((entry) => entry.id),
        [id],
    );
});

void test('an unbound identity cannot independently activate a team rule', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '40100000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 17,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);

    await publish(
        harness,
        '40100000-0000-4000-8000-000000000002',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 18,
            platform: 'external-chat',
            externalId: 'unbound-participant',
        }),
        await currentExpected(harness, 'OperatingRule', id),
    );
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );

    await publish(
        harness,
        '40100000-0000-4000-8000-000000000003',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 19,
            platform: 'slack',
            externalId: 'bob-slack',
            canonicalUserId: 'bob',
        }),
        await currentExpected(harness, 'OperatingRule', id),
    );
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'active',
    );
});

void test('targeted evidence and updates cannot cross personal claim subjects or slots', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const candidate: MemoryCandidate = {ref: 'personal', entity: 'Fact',
        data: {statement: 'Prefers morning meetings.', tags: []}, relations: [],
        attribute: 'meeting-time', subject: {kind: 'refs', refs: ['subject:a1']}, evidenceRefs: ['source:m1']};
    const alice = messageEvidence({index: 1, platform: 'slack', externalId: 'alice', canonicalUserId: 'alice'});
    const bob = messageEvidence({index: 2, platform: 'slack', externalId: 'bob', canonicalUserId: 'bob'});
    const first = await publish(harness, '40400000-0000-4000-8000-000000000001', candidate, alice);
    const entry = first.entries[0];
    assert.ok(entry);
    const target = await currentExpected(harness, 'Fact', entry.id);
    await assert.rejects(publish(harness, '40400000-0000-4000-8000-000000000002', candidate, bob, target),
        /must match the candidate subject and claim slot/u);
    await assert.rejects(publish(harness, '40400000-0000-4000-8000-000000000003',
        {...candidate, attribute: 'lunch-time'}, alice, target), /must match the candidate subject and claim slot/u);
    const updateJob = '40400000-0000-4000-8000-000000000004';
    await assert.rejects(harness.memory.rememberForFormation({candidates: [candidate], evidenceRegistry: bob,
        targets: {personal: {...target, reason: 'changed'}}}, formationContext(updateJob), provenance(updateJob)),
    /must match the candidate subject/u);
    assert.equal((await harness.store.nodes.Fact.find()).length, 1);
    assert.equal((await harness.store.edges.evidencedBy.findFrom({kind: 'Fact', id: entry.id})).length, 1);
    const same = await publish(harness, '40400000-0000-4000-8000-000000000005', candidate, alice, target);
    assert.equal(same.receipt.blockedCount, 0);
});

void test('external source labels may vary while the source identity remains immutable', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const source = {kind: 'issue', locator: 'https://jira.example/browse/TEST-42', externalId: 'TEST-42'};
    const candidate = (ref: string, label: string, externalId = source.externalId): MemoryCandidate => ({
        ref, entity: 'Fact', data: {statement: `Observation ${ref}.`, tags: []},
        relations: [], attribute: ref, subject: {kind: 'team'},
        externalEvidence: [{...source, label, externalId}],
    });
    const firstJob = '40300000-0000-4000-8000-000000000001';
    await harness.memory.rememberForFormation({
        candidates: [candidate('initial-status', 'Issue before transition')],
    }, formationContext(firstJob), provenance(firstJob));
    const secondJob = '40300000-0000-4000-8000-000000000002';
    const published = await harness.memory.rememberForFormation({
        candidates: [candidate('completed-status', 'TEST-42')],
    }, formationContext(secondJob), provenance(secondJob));
    assert.equal(published.receipt.entryCount, 1);
    const sources = await harness.store.nodes.ExternalSource.find();
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.label, 'Issue before transition');
    const evidence = await harness.store.edges.evidencedBy.findFrom({
        kind: 'Fact', id: published.entries[0]?.id ?? '',
    });
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.toId, sources[0]?.id);

    const thirdJob = '40300000-0000-4000-8000-000000000003';
    await assert.rejects(harness.memory.rememberForFormation({
        candidates: [candidate('invalid-source', 'TEST-99', 'TEST-99')],
    }, formationContext(thirdJob), provenance(thirdJob)),
    /ExternalSource address was reused with different immutable metadata/u);
    assert.equal((await harness.store.nodes.Fact.find()).length, 2);
});

void test('one exact source message cannot be replayed under a second author', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const candidate = teamRuleCandidate('immutable-message-author');
    const first = await publish(
        harness,
        '40200000-0000-4000-8000-000000000001',
        candidate,
        messageEvidence({
            index: 22,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const rule = first.entries[0];
    assert.ok(rule);

    await assert.rejects(
        publish(
            harness,
            '40200000-0000-4000-8000-000000000002',
            candidate,
            messageEvidence({
                index: 22,
                platform: 'slack',
                externalId: 'bob-slack',
                canonicalUserId: 'bob',
            }),
            await currentExpected(harness, 'OperatingRule', rule.id),
        ),
        /source message author binding is immutable/u,
    );

    const originalEvidence = messageEvidence({
        index: 22,
        platform: 'slack',
        externalId: 'alice-slack',
        canonicalUserId: 'alice',
    });
    await assert.rejects(
        publish(
            harness,
            '40200000-0000-4000-8000-000000000003',
            candidate,
            {
                ...originalEvidence,
                entries: originalEvidence.entries.map((entry) => entry.kind === 'message'
                    ? {...entry, role: 'assistant' as const, author: undefined}
                    : entry),
            },
            await currentExpected(harness, 'OperatingRule', rule.id),
        ),
        /MessageSource address was reused with different immutable metadata/u,
    );
    await assert.rejects(
        publish(
            harness,
            '40200000-0000-4000-8000-000000000004',
            candidate,
            {
                ...originalEvidence,
                entries: originalEvidence.entries.map((entry) => {
                    if (entry.kind !== 'message') return entry;
                    const {author: _author, ...withoutAuthor} = entry;
                    return _author === undefined ? entry : withoutAuthor;
                }),
            },
            await currentExpected(harness, 'OperatingRule', rule.id),
        ),
        /source message author binding is immutable/u,
    );

    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(rule.id))
            ?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
    const evidence = await harness.store.edges.evidencedBy.findFrom({
        kind: 'OperatingRule',
        id: rule.id,
    });
    assert.equal(evidence.length, 1);
    const authors = await harness.store.edges.authoredBy.findFrom({
        kind: 'MessageSource',
        id: evidence[0]?.toId ?? '',
    });
    assert.equal(authors.length, 1);
    const author = await harness.store.nodes.PrincipalIdentity.getById(authors[0]?.toId ?? '');
    assert.equal(author?.externalId, 'alice-slack');
    assert.equal(
        (await harness.store.nodes.PrincipalIdentity.find()).some(
            ({externalId}) => externalId === 'bob-slack',
        ),
        false,
        'the rejected replay must roll back the forged identity and its alias',
    );
});

void test('later messages reuse a conversation source without changing its start', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const firstEvidence = messageEvidence({
        index: 20,
        platform: 'slack',
        externalId: 'alice-slack',
        canonicalUserId: 'alice',
    });
    await publish(
        harness,
        '40300000-0000-4000-8000-000000000001',
        teamRuleCandidate(
            'first-conversation-rule',
            'The first conversation rule applies.',
            'first_conversation_rule',
        ),
        firstEvidence,
    );
    const laterEvidence: MemoryEvidenceRegistry = {
        version: 1,
        entries: firstEvidence.entries.map((entry) => entry.kind === 'message'
            ? {
                ...entry,
                ref: 'source:m2',
                messageId: 'message-21',
                messageNumber: 2,
                observedAt: '2026-08-21T10:00:00.000Z',
                contentDigest: `sha256:${'b'.repeat(64)}`,
            }
            : entry),
    };
    await publish(
        harness,
        '40300000-0000-4000-8000-000000000002',
        {
            ...teamRuleCandidate(
                'second-conversation-rule',
                'The second conversation rule applies.',
                'second_conversation_rule',
            ),
            evidenceRefs: ['source:m2'],
        },
        laterEvidence,
    );

    const conversations = await harness.store.nodes.ConversationSource.find();
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0]?.startedAt, '2026-08-20T10:00:00.000Z');
    assert.equal((await harness.store.nodes.MessageSource.find()).length, 2);
});

void test('a legacy automatic team rule fails closed and remains discoverable only to its author', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '40500000-0000-4000-8000-000000000001',
        teamRuleCandidate('legacy-rule'),
        messageEvidence({
            index: 27,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const formedId = formed.entries[0]?.id;
    assert.ok(formedId);
    const formedNode = await harness.store.nodes.OperatingRule.getById(formedId);
    assert.ok(formedNode);
    const legacyProps = Object.fromEntries(Object.entries(formedNode).filter(([key]) => (
        key !== 'id'
        && key !== 'kind'
        && key !== 'meta'
        && key !== MEMORY_REVIEW_STATE_PROPERTY
    )));
    const legacy = await harness.store.nodes.OperatingRule.create(legacyProps);
    const id = legacy.id;
    const about = await harness.store.edges.about.findFrom({
        kind: 'OperatingRule',
        id: formedId,
    });
    const evidence = await harness.store.edges.evidencedBy.findFrom({
        kind: 'OperatingRule',
        id: formedId,
    });
    assert.equal(about.length, 1);
    assert.equal(evidence.length, 1);
    await harness.store.edges.about.create(
        {kind: 'OperatingRule', id},
        {kind: about[0]?.toKind ?? '', id: about[0]?.toId ?? ''},
        {status: 'asserted', reason: 'claim_subject'},
    );
    await harness.store.edges.evidencedBy.create(
        {kind: 'OperatingRule', id},
        {kind: evidence[0]?.toKind ?? '', id: evidence[0]?.toId ?? ''},
        {},
    );
    const alice = context({agentName: 'assistant', teamId: 'T1', userId: 'alice'});
    const bob = context({agentName: 'assistant', teamId: 'T1', userId: 'bob'});
    const beforeLegacyMutation = await harness.store.nodes.OperatingRule.getById(id);
    assert.equal(beforeLegacyMutation?.[MEMORY_REVIEW_STATE_PROPERTY], undefined);

    await assert.rejects(
        harness.memory.forget({entity: 'OperatingRule', id}, alice),
        PROPOSED_POLICY_MUTATION_ERROR,
    );
    await assert.rejects(harness.memory.correct({
        entity: 'OperatingRule',
        id,
        expectedVersion: legacy.meta.version,
        data: {},
        reason: 'changed',
    }, alice), PROPOSED_POLICY_MUTATION_ERROR);
    await assert.rejects(harness.memory.remember({
        candidates: [explicitTeamRuleCandidate(
            'legacy-conflict',
            'Every production deploy may skip review.',
        )],
    }, alice), PROPOSED_POLICY_MUTATION_ERROR);
    assert.deepEqual(
        await harness.store.nodes.OperatingRule.getById(id),
        beforeLegacyMutation,
    );

    assert.deepEqual((await harness.memory.recall({
        anchor: {entity: 'OperatingRule', id},
    }, alice)).hits, []);
    assert.deepEqual(await harness.memory.searchForPromptContext({
        query: 'production deploy requires two reviewers',
        entities: ['OperatingRule'],
        detail: 'summary',
    }, alice), []);
    assert.deepEqual(await harness.memory.listForStandingContext({
        entities: ['OperatingRule'],
        detail: 'summary',
        limit: 25,
    }, alice), []);

    const coordinate = {
        entity: 'OperatingRule' as const,
        id,
        expectedVersion: legacy.meta.version,
    };
    assert.ok((await harness.memory.listPendingReviewConfirmations(alice)).some((pending) => (
        pending.entity === coordinate.entity
        && pending.id === coordinate.id
        && pending.expectedVersion === coordinate.expectedVersion
    )));
    assert.deepEqual(await harness.memory.listPendingReviewConfirmations(bob), []);

    const command = messageEvidence({
        index: 28,
        platform: 'jira',
        externalId: 'alice-jira',
        canonicalUserId: 'alice',
        reviewConfirmation: coordinate,
    });
    const confirmed = await harness.memory.confirm(
        coordinate,
        confirmationContext(command, 'alice'),
    );
    assert.equal(confirmed.entry.system.reviewState, 'active');
});

void test('the original author explicitly confirms a proposed team rule with durable alias-backed evidence', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const first = await publish(
        harness,
        '41000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 27,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const id = first.entries[0]?.id;
    const expectedVersion = first.entries[0]?.version;
    assert.ok(id);
    assert.ok(expectedVersion);
    const commandEvidence = messageEvidence({
        index: 28,
        platform: 'jira',
        externalId: 'alice-jira',
        canonicalUserId: 'alice',
        reviewConfirmation: {entity: 'OperatingRule', id, expectedVersion},
    });

    const confirmed = await harness.memory.confirm(
        {entity: 'OperatingRule', id, expectedVersion},
        confirmationContext(commandEvidence, 'alice'),
    );

    assert.equal(confirmed.confirmed, true);
    assert.equal(confirmed.entry.system.reviewState, 'active');
    assert.equal(confirmed.entry.system.sourceKind, 'formation_auto');
    assert.equal(confirmed.actor.entity, 'Person');
    assert.equal(confirmed.evidence.entity, 'MessageSource');
    const evidenceEdges = await harness.store.edges.evidencedBy.findFrom({
        kind: 'OperatingRule',
        id,
    });
    assert.equal(evidenceEdges.length, 2);
    assert.ok(evidenceEdges.some(({toId}) => toId === confirmed.evidence.id));
    const authoredBy = await harness.store.edges.authoredBy.findFrom({
        kind: 'MessageSource',
        id: confirmed.evidence.id,
    });
    assert.equal(authoredBy.length, 1);
    const aliases = await harness.store.edges.aliasOf.findFrom({
        kind: 'PrincipalIdentity',
        id: authoredBy[0]?.toId ?? '',
    });
    assert.deepEqual(
        aliases.map(({toKind, toId}) => ({entity: toKind, id: toId})),
        [confirmed.actor],
    );
});

void test('an agent call, another current user, and a non-author cannot confirm a team rule', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '42000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 27,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const id = formed.entries[0]?.id;
    const expectedVersion = formed.entries[0]?.version;
    assert.ok(id);
    assert.ok(expectedVersion);
    const request = {entity: 'OperatingRule' as const, id, expectedVersion};

    await assert.rejects(
        harness.memory.confirm(request, context({
            agentName: 'assistant',
            origin: {kind: 'agent', agentName: 'assistant'},
            teamId: 'T1',
            userId: 'alice',
        })),
        /exact current-message directive/u,
    );

    const bobCommand = messageEvidence({
        index: 28,
        platform: 'slack',
        externalId: 'bob-slack',
        canonicalUserId: 'bob',
        reviewConfirmation: request,
    });
    await assert.rejects(
        harness.memory.confirm(request, confirmationContext(bobCommand, 'alice')),
        /exact current-message directive/u,
    );
    await publish(
        harness,
        '42000000-0000-4000-8000-000000000002',
        {
            ref: 'bob-own-preference',
            entity: 'Preference',
            data: {statement: 'Bob prefers tabs.', category: 'editor', tags: []},
            relations: [],
            attribute: 'indentation',
            subject: {kind: 'refs', refs: ['subject:a1']},
            evidenceRefs: ['source:m1'],
        },
        messageEvidence({
            index: 29,
            platform: 'slack',
            externalId: 'bob-slack',
            canonicalUserId: 'bob',
        }),
    );
    await assert.rejects(
        harness.memory.confirm(request, confirmationContext(bobCommand, 'bob')),
        /original canonical author/u,
    );

    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
    assert.equal(
        (await harness.store.edges.evidencedBy.findFrom({kind: 'OperatingRule', id})).length,
        1,
    );
});

void test('an exact identifier match cannot transfer confirmation authority between principals', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '42500000-0000-4000-8000-000000000001',
        teamRuleCandidate('alice-rule'),
        messageEvidence({
            index: 21,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const id = formed.entries[0]?.id;
    const expectedVersion = formed.entries[0]?.version;
    assert.ok(id);
    assert.ok(expectedVersion);
    const alice = (await harness.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('alice'));
    assert.ok(alice);
    await harness.store.nodes.Person.update(alice.id, {aliases: ['@bob']});

    await publish(
        harness,
        '42500000-0000-4000-8000-000000000002',
        {
            ref: 'bob-preference',
            entity: 'Preference',
            data: {statement: 'Bob prefers tabs.', category: 'editor', tags: []},
            relations: [],
            attribute: 'indentation',
            subject: {kind: 'refs', refs: ['subject:a1']},
            evidenceRefs: ['source:m1'],
        },
        messageEvidence({
            index: 22,
            platform: 'slack',
            externalId: 'bob-slack',
            canonicalUserId: 'bob',
            handle: '@bob',
        }),
    );

    const people = await harness.store.nodes.Person.find();
    const preservedAlice = people.find(({key}) => key === canonicalPersonKey('alice'));
    const bob = people.find(({key}) => key === canonicalPersonKey('bob'));
    assert.equal(preservedAlice?.id, alice.id);
    assert.ok(bob);
    assert.notEqual(bob.id, alice.id);

    const request = {entity: 'OperatingRule' as const, id, expectedVersion};
    const bobCommand = messageEvidence({
        index: 23,
        platform: 'slack',
        externalId: 'bob-slack',
        canonicalUserId: 'bob',
        handle: '@bob',
        reviewConfirmation: request,
    });
    await assert.rejects(
        harness.memory.confirm(request, confirmationContext(bobCommand, 'bob')),
        /original canonical author/u,
    );
    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
});

void test('confirmation rejects stale, non-automatic, non-proposed, and non-team targets', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const formed = await publish(
        harness,
        '43000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 27,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const ruleId = formed.entries[0]?.id;
    const staleVersion = formed.entries[0]?.version;
    assert.ok(ruleId);
    assert.ok(staleVersion);
    await harness.store.nodes.OperatingRule.update(ruleId, {[MEMORY_CONFIDENCE_PROPERTY]: 0.61});
    const staleRequest = {
        entity: 'OperatingRule' as const,
        id: ruleId,
        expectedVersion: staleVersion,
    };
    const staleCommand = messageEvidence({
        index: 28,
        platform: 'slack',
        externalId: 'alice-slack',
        canonicalUserId: 'alice',
        reviewConfirmation: staleRequest,
    });
    await assert.rejects(
        harness.memory.confirm(staleRequest, confirmationContext(staleCommand, 'alice')),
        /version changed/u,
    );

    const explicit = await harness.memory.remember({
        candidates: [{
            ref: 'explicit-rule',
            entity: 'OperatingRule',
            data: {
                statement: 'Every release note requires an owner.',
                exceptions: [],
                tags: [],
            },
            relations: [],
            attribute: 'release_note_owner',
            subject: {kind: 'team'},
        }],
    }, context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'alice',
    }));
    const explicitEntry = explicit.entries[0];
    assert.ok(explicitEntry);
    assert.equal(explicitEntry.system.sourceKind, 'agent_explicit');
    const explicitRequest = {
        entity: 'OperatingRule' as const,
        id: explicitEntry.id,
        expectedVersion: explicitEntry.version,
    };
    const explicitCommand = messageEvidence({
        index: 29,
        platform: 'slack',
        externalId: 'alice-slack',
        canonicalUserId: 'alice',
        reviewConfirmation: explicitRequest,
    });
    await assert.rejects(
        harness.memory.confirm(explicitRequest, confirmationContext(explicitCommand, 'alice')),
        /proposed automatically formed/u,
    );

    const bobIdentity = messageEvidence({
        index: 30,
        platform: 'slack',
        externalId: 'bob-slack',
        canonicalUserId: 'bob',
        authorRef: 'subject:a2',
        evidenceRef: 'source:m2',
    });
    const personal = await publish(
        harness,
        '43000000-0000-4000-8000-000000000002',
        {
            ref: 'bob-preference',
            entity: 'Preference',
            data: {statement: 'Bob prefers dark mode.', category: 'editor', tags: []},
            relations: [],
            attribute: 'editor_theme',
            subject: {kind: 'refs', refs: ['subject:a2']},
            evidenceRefs: ['source:m1'],
        },
        {
            version: 1,
            entries: [
                ...messageEvidence({
                    index: 29,
                    platform: 'slack',
                    externalId: 'alice-slack',
                    canonicalUserId: 'alice',
                }).entries,
                ...bobIdentity.entries,
            ],
        },
    );
    const personalEntry = personal.entries[0];
    assert.ok(personalEntry);
    assert.equal(personalEntry.system.reviewState, 'proposed');
    const personalRequest = {
        entity: 'Preference' as const,
        id: personalEntry.id,
        expectedVersion: personalEntry.version,
    };
    const personalCommand = messageEvidence({
        index: 31,
        platform: 'slack',
        externalId: 'alice-slack',
        canonicalUserId: 'alice',
        reviewConfirmation: personalRequest,
    });
    await assert.rejects(
        harness.memory.confirm(personalRequest, confirmationContext(personalCommand, 'alice')),
        /current team root/u,
    );

    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(ruleId))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
    assert.equal(
        (await harness.store.nodes.Preference.getById(personalEntry.id))
            ?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
});

void test('confirmation activation failure rolls back its durable evidence', async (t) => {
    const harness = await confidenceHarness(failReviewActivation);
    t.after(harness.close);
    const formed = await publish(
        harness,
        '44000000-0000-4000-8000-000000000001',
        teamRuleCandidate('rule'),
        messageEvidence({
            index: 27,
            platform: 'slack',
            externalId: 'alice-slack',
            canonicalUserId: 'alice',
        }),
    );
    const id = formed.entries[0]?.id;
    const expectedVersion = formed.entries[0]?.version;
    assert.ok(id);
    assert.ok(expectedVersion);
    const beforeMessageCount = (await harness.store.nodes.MessageSource.find()).length;
    const beforeConversationCount = (await harness.store.nodes.ConversationSource.find()).length;
    const beforeIdentityCount = (await harness.store.nodes.PrincipalIdentity.find()).length;
    const beforeEvidenceCount = (await harness.store.edges.evidencedBy.findFrom({
        kind: 'OperatingRule',
        id,
    })).length;
    const request = {entity: 'OperatingRule' as const, id, expectedVersion};
    const command = messageEvidence({
        index: 28,
        platform: 'jira',
        externalId: 'alice-jira',
        canonicalUserId: 'alice',
        reviewConfirmation: request,
    });

    await assert.rejects(
        harness.memory.confirm(request, confirmationContext(command, 'alice')),
        /Synthetic activation failure/u,
    );

    assert.equal(
        (await harness.store.nodes.OperatingRule.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'proposed',
    );
    assert.equal((await harness.store.nodes.MessageSource.find()).length, beforeMessageCount);
    assert.equal(
        (await harness.store.nodes.ConversationSource.find()).length,
        beforeConversationCount,
    );
    assert.equal(
        (await harness.store.nodes.PrincipalIdentity.find()).length,
        beforeIdentityCount,
    );
    assert.equal(
        (await harness.store.edges.evidencedBy.findFrom({kind: 'OperatingRule', id})).length,
        beforeEvidenceCount,
    );
});

void test('a personal preference is active after its author states it once', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const candidate: MemoryCandidate = {
        ref: 'preference',
        entity: 'Preference',
        data: {statement: 'Alice prefers dark mode.', category: 'editor', tags: []},
        relations: [],
        attribute: 'editor_theme',
        subject: {kind: 'refs', refs: ['subject:a1']},
        evidenceRefs: ['source:m1'],
    };
    const formed = await publish(
        harness,
        '50000000-0000-4000-8000-000000000001',
        candidate,
        messageEvidence({index: 17, platform: 'slack', externalId: 'U-A', canonicalUserId: 'alice'}),
    );

    assert.equal(formed.entries[0]?.system.reviewState, 'active');
    assert.equal(formed.entries[0]?.system.confidence, 0.6);
    assert.equal(formed.entries[0]?.system.trustTier, 'observed');
    assert.equal(
        (await harness.store.nodes.Preference.getById(formed.entries[0]?.id ?? ''))
            ?.[MEMORY_TRUST_TIER_PROPERTY],
        'observed',
    );
});

void test('a preference attributed by someone else stays proposed until its subject confirms it', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const reader = context({agentName: 'assistant', teamId: 'T1', userId: 'alice'});
    const candidate: MemoryCandidate = {
        ref: 'bob-preference',
        entity: 'Preference',
        data: {statement: 'Bob prefers dark mode.', category: 'editor', tags: []},
        relations: [],
        attribute: 'editor_theme',
        subject: {kind: 'refs', refs: ['subject:a2']},
        evidenceRefs: ['source:m1'],
    };
    const aliceEvidence = messageEvidence({
        index: 24,
        platform: 'slack',
        externalId: 'U-A',
        canonicalUserId: 'alice',
    });
    const bobIdentity = messageEvidence({
        index: 25,
        platform: 'slack',
        externalId: 'U-B',
        canonicalUserId: 'bob',
        authorRef: 'subject:a2',
        evidenceRef: 'source:m2',
    });
    const first = await publish(
        harness,
        '52000000-0000-4000-8000-000000000001',
        candidate,
        {version: 1, entries: [...aliceEvidence.entries, ...bobIdentity.entries]},
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    assert.equal(first.entries[0]?.system.reviewState, 'proposed');
    assert.deepEqual((await harness.memory.recall({
        anchor: {entity: 'Preference', id},
    }, reader)).hits, []);

    const bobEvidence = messageEvidence({
        index: 26,
        platform: 'slack',
        externalId: 'U-B',
        canonicalUserId: 'bob',
        authorRef: 'subject:a2',
    });
    await publish(
        harness,
        '52000000-0000-4000-8000-000000000002',
        candidate,
        bobEvidence,
        await currentExpected(harness, 'Preference', id),
    );

    assert.equal(
        (await harness.store.nodes.Preference.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'active',
    );
});

void test('a team preference requires two canonical authors before activation', async (t) => {
    const harness = await confidenceHarness();
    t.after(harness.close);
    const reader = context({agentName: 'assistant', teamId: 'T1', userId: 'alice'});
    const candidate: MemoryCandidate = {
        ref: 'team-preference',
        entity: 'Preference',
        data: {statement: 'The team prefers squash merges.', category: 'scm', tags: []},
        relations: [],
        attribute: 'merge_strategy',
        subject: {kind: 'team'},
        evidenceRefs: ['source:m1'],
    };
    const first = await publish(
        harness,
        '51000000-0000-4000-8000-000000000001',
        candidate,
        messageEvidence({index: 22, platform: 'slack', externalId: 'U-A', canonicalUserId: 'alice'}),
    );
    const id = first.entries[0]?.id;
    assert.ok(id);
    assert.equal(first.entries[0]?.system.reviewState, 'proposed');
    assert.deepEqual(
        (await harness.memory.recall({
            anchor: {entity: 'Preference', id},
        }, reader)).hits,
        [],
    );
    assert.deepEqual(await harness.memory.searchForPromptContext({
        query: 'team squash merges',
        entities: ['Preference'],
        detail: 'summary',
    }, reader), []);

    await publish(
        harness,
        '51000000-0000-4000-8000-000000000002',
        candidate,
        messageEvidence({index: 23, platform: 'slack', externalId: 'U-B', canonicalUserId: 'bob'}),
        await currentExpected(harness, 'Preference', id),
    );

    assert.equal(
        (await harness.store.nodes.Preference.getById(id))?.[MEMORY_REVIEW_STATE_PROPERTY],
        'active',
    );
    assert.deepEqual(
        (await harness.memory.recall({
            anchor: {entity: 'Preference', id},
        }, reader)).hits.map((entry) => entry.id),
        [id],
    );
});
