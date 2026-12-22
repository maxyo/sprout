import assert from 'node:assert/strict';
import test from 'node:test';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {
    canonicalClaimSlotDigest,
    canonicalClaimSubjectDigest,
    canonicalPersonKey,
    canonicalTeamKey,
} from '../../../src/features/memory/memory-canonical-keys';
import {
    MEMORY_CLAIM_ATTRIBUTE_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_CLAIM_TITLE_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {isCurrentKnowledge} from '../../../src/features/memory/memory-dimensions';
import {isLiveMemoryRelationAssertion} from '../../../src/features/memory/memory-relation-validity';
import {MemoryUserContextService} from '../../../src/features/memory/retrieval/memory-user-context.service';
import type {MemoryFormationProvenance} from '../../../src/features/memory/memory.service';
import type {MemoryEvidenceRegistry} from '../../../src/shared/contracts/memory-evidence';
import {context, createHarness} from './memory-harness';

const JOB_IDS = [
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000004',
    '10000000-0000-4000-8000-000000000005',
    '10000000-0000-4000-8000-000000000006',
    '10000000-0000-4000-8000-000000000007',
    '10000000-0000-4000-8000-000000000008',
] as const;

const ENTITY_NAMES = new Set([
    'Fact',
    'Preference',
    'Person',
    'PrincipalIdentity',
    'ConversationSource',
    'MessageSource',
    'ExternalSource',
    'AgentRunSource',
]);
const RELATION_NAMES = new Set([
    'messageInConversation',
    'authoredBy',
    'evidencedBy',
    'about',
    'aliasOf',
]);

function formationContext(jobId: string, userId: string): McpToolContext {
    return context({
        origin: {kind: 'agent', agentName: 'memory-curator'},
        agentName: 'memory-curator',
        teamId: 'T1',
        userId,
        idempotencyKey: jobId,
    });
}

function provenance(jobId: string): MemoryFormationProvenance {
    return {
        jobId,
        maxImportance: 0.5,
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
    };
}

function evidence(input: Readonly<{
    index: number;
    platform: string;
    externalId: string;
    canonicalUserId?: string;
    displayName: string;
    handle?: string;
    email?: string;
    identityConfirmation?: string;
}>): MemoryEvidenceRegistry {
    return {
        version: 1,
        entries: [{
            kind: 'message',
            ref: 'source:m1',
            sourceType: input.platform,
            sessionId: `identity-session-${String(input.index)}`,
            messageId: `identity-message-${String(input.index)}`,
            sessionNumber: input.index,
            messageNumber: 1,
            role: 'user',
            contentDigest: `sha256:${input.index.toString(16).padStart(64, '0')}`,
            ...(input.identityConfirmation === undefined
                ? {}
                : {personIdentityConfirmation: {identifier: input.identityConfirmation}}),
            author: {
                ref: 'subject:a1',
                platform: input.platform,
                externalId: input.externalId,
                ...(input.canonicalUserId === undefined
                    ? {}
                    : {canonicalUserId: input.canonicalUserId}),
                displayName: input.displayName,
                ...(input.handle === undefined ? {} : {handle: input.handle}),
                ...(input.email === undefined ? {} : {email: input.email}),
            },
        }],
    };
}

function fact(ref: string, statement: string): MemoryCandidate {
    return {
        ref,
        entity: 'Fact',
        data: {statement, tags: []},
        attribute: 'responsibility',
        subject: {kind: 'refs', refs: ['subject:a1']},
        evidenceRefs: ['source:m1'],
        relations: [],
    };
}

function preference(ref: string, statement: string): MemoryCandidate {
    return {
        ref,
        entity: 'Preference',
        data: {statement, category: 'tooling', tags: []},
        attribute: 'editor_theme',
        subject: {kind: 'refs', refs: ['subject:a1']},
        evidenceRefs: ['source:m1'],
        relations: [],
    };
}

async function harness() {
    return createHarness(undefined, {
        entities: CORE_ENTITIES.filter(({name}) => ENTITY_NAMES.has(name)),
        relations: KNOWLEDGE_RELATIONS.filter(({name}) => RELATION_NAMES.has(name)),
    });
}

void test('trusted Slack and Telegram identities alias one canonical Person', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    for (const [index, identity] of [{
        platform: 'slack',
        externalId: 'U-IRINA',
    }, {
        platform: 'telegram',
        externalId: '900100',
    }].entries()) {
        const jobId = JOB_IDS[index];
        const registry = evidence({
            index: index + 1,
            ...identity,
            canonicalUserId: 'user-irina',
            displayName: 'Ирина',
        });
        await memory.memory.rememberForFormation({
            candidates: [fact(`fact-${String(index)}`, `Ирина ведёт Billing ${String(index)}.`)],
            evidenceRegistry: registry,
        }, formationContext(jobId, 'user-irina'), provenance(jobId));
    }

    const people = await memory.store.nodes.Person.find();
    assert.equal(people.length, 1);
    assert.equal(people[0]?.key, canonicalPersonKey('user-irina'));
    const identities = await memory.store.nodes.PrincipalIdentity.find();
    assert.equal(identities.length, 2);
    const targets = await Promise.all(identities.map(async (identity) => (
        await memory.store.edges.aliasOf.findFrom({kind: 'PrincipalIdentity', id: identity.id})
    )));
    assert.deepEqual(new Set(targets.flat().map(({toId}) => toId)), new Set([people[0]?.id]));
});

void test('equal display names never merge two principals or their about edges', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const principals = [{userId: 'alex-one', externalId: 'U-ALEX-1'}, {
        userId: 'alex-two', externalId: 'U-ALEX-2',
    }];
    const facts = [];
    for (const [index, principal] of principals.entries()) {
        const jobId = JOB_IDS[index + 2];
        const published = await memory.memory.rememberForFormation({
            candidates: [fact(`alex-fact-${String(index)}`, `Alex preference ${String(index)}.`)],
            evidenceRegistry: evidence({
                index: index + 3,
                platform: 'slack',
                externalId: principal.externalId,
                canonicalUserId: principal.userId,
                displayName: 'Alex',
            }),
        }, formationContext(jobId, principal.userId), provenance(jobId));
        const saved = published.entries[0];
        assert.ok(saved);
        facts.push(saved);
    }

    const people = await memory.store.nodes.Person.find();
    assert.equal(people.length, 2);
    const aboutTargets = await Promise.all(facts.map(async (entry) => (
        await memory.store.edges.about.findFrom({kind: 'Fact', id: entry.id})
    )));
    assert.equal(aboutTargets[0]?.length, 1);
    assert.equal(aboutTargets[1]?.length, 1);
    assert.notEqual(aboutTargets[0]?.[0]?.toId, aboutTargets[1]?.[0]?.toId);
});

void test('a later participant adopts a mention Person only by exact handle', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const aliceEvidence = evidence({
        index: 5,
        platform: 'slack',
        externalId: 'U-ALICE',
        canonicalUserId: 'user-alice',
        displayName: 'Алиса',
    });
    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'mentioned-irina',
            entity: 'Person',
            data: {
                key: 'irina-billing',
                fullName: 'Forged mention name',
                aliases: ['@irina', '@mallory'],
                email: 'mallory@example.com',
                summary: 'Ведёт Billing.',
                tags: [],
            },
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: aliceEvidence,
    }, formationContext(JOB_IDS[4], 'user-alice'), provenance(JOB_IDS[4]));
    const mentioned = (await memory.store.nodes.Person.find())
        .find(({key}) => key === 'irina-billing');
    assert.ok(mentioned);

    const published = await memory.memory.rememberForFormation({
        candidates: [fact('irina-responsibility', 'Ирина ведёт Billing.')],
        evidenceRegistry: evidence({
            index: 6,
            platform: 'slack',
            externalId: 'U-IRINA',
            canonicalUserId: 'user-irina',
            displayName: 'Ирина Соколова',
            handle: '@irina',
            email: 'irina@example.com',
        }),
    }, formationContext(JOB_IDS[5], 'user-irina'), provenance(JOB_IDS[5]));

    const adopted = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('user-irina'));
    assert.equal(adopted?.id, mentioned.id);
    assert.equal(adopted?.fullName, 'Ирина Соколова');
    assert.equal(adopted?.email, 'irina@example.com');
    assert.deepEqual(adopted?.aliases, ['U-IRINA', '@irina']);
    assert.equal((await memory.store.nodes.Person.find()).length, 2);
    const savedFact = published.entries[0];
    assert.ok(savedFact);
    const about = await memory.store.edges.about.findFrom({kind: 'Fact', id: savedFact.id});
    assert.equal(about[0]?.toId, mentioned.id);
});

void test('the same handle on another platform never adopts a mention Person', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const mentionJobId = '10000000-0000-4000-8000-000000000101';
    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'slack-alex-mention',
            entity: 'Person',
            data: {
                key: 'slack-alex',
                fullName: 'Slack Alex',
                aliases: ['@alex'],
                summary: 'Mentioned in Slack.',
                tags: [],
            },
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: evidence({
            index: 101,
            platform: 'slack',
            externalId: 'U-ALICE',
            canonicalUserId: 'user-alice',
            displayName: 'Alice',
        }),
    }, formationContext(mentionJobId, 'user-alice'), provenance(mentionJobId));
    const mentioned = (await memory.store.nodes.Person.find())
        .find(({key}) => key === 'slack-alex');
    assert.ok(mentioned);

    const telegramJobId = '10000000-0000-4000-8000-000000000102';
    await memory.memory.rememberForFormation({
        candidates: [fact('telegram-alex-fact', 'Telegram Alex owns a bot.')],
        evidenceRegistry: evidence({
            index: 102,
            platform: 'telegram',
            externalId: '12345',
            canonicalUserId: 'user-telegram-alex',
            displayName: 'Alex',
            handle: '@alex',
        }),
    }, formationContext(telegramJobId, 'user-telegram-alex'), provenance(telegramJobId));

    const canonical = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('user-telegram-alex'));
    assert.ok(canonical);
    assert.notEqual(canonical.id, mentioned.id);
});

void test('canonical account linkage migrates claims from PrincipalIdentity to Person', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const firstJobId = '10000000-0000-4000-8000-000000000201';
    const first = await memory.memory.rememberForFormation({
        candidates: [fact('unbound-owner', 'The participant owns Atlas.')],
        evidenceRegistry: evidence({
            index: 201,
            platform: 'telegram',
            externalId: 'telegram-777',
            displayName: 'Participant',
        }),
    }, formationContext(firstJobId, 'requesting-user'), provenance(firstJobId));
    const claim = first.entries[0];
    assert.ok(claim);
    const identity = (await memory.store.nodes.PrincipalIdentity.find())
        .find(({externalId}) => externalId === 'telegram-777');
    assert.ok(identity);
    assert.deepEqual(
        (await memory.store.edges.about.findFrom({kind: 'Fact', id: claim.id}))
            .filter((edge) => isLiveMemoryRelationAssertion(edge))
            .map(({toKind, toId}) => ({entity: toKind, id: toId})),
        [{entity: 'PrincipalIdentity', id: identity.id}],
    );

    const linkJobId = '10000000-0000-4000-8000-000000000202';
    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'link-trigger',
            entity: 'Fact',
            data: {statement: 'The participant now has a canonical account.', tags: []},
            attribute: 'account_link_status',
            subject: {kind: 'refs', refs: ['subject:a1']},
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: evidence({
            index: 202,
            platform: 'telegram',
            externalId: 'telegram-777',
            canonicalUserId: 'user-telegram-777',
            displayName: 'Canonical Participant',
        }),
    }, formationContext(linkJobId, 'user-telegram-777'), provenance(linkJobId));

    const person = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('user-telegram-777'));
    assert.ok(person);
    assert.deepEqual(
        (await memory.store.edges.about.findFrom({kind: 'Fact', id: claim.id}))
            .filter((edge) => isLiveMemoryRelationAssertion(edge))
            .map(({toKind, toId}) => ({entity: toKind, id: toId})),
        [{entity: 'Person', id: person.id}],
    );
    const migrated = await memory.store.nodes.Fact.getById(claim.id);
    const responsibilitySlot = canonicalClaimSlotDigest({
        subjectDigest: canonicalClaimSubjectDigest({
            kind: 'refs',
            refs: [{entity: 'Person', id: person.id}],
        }),
        attribute: 'responsibility',
    });
    assert.equal(migrated?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY], responsibilitySlot);

    const updateJobId = '10000000-0000-4000-8000-000000000203';
    await memory.memory.rememberForFormation({
        candidates: [fact('canonical-owner', 'The participant owns Borealis.')],
        evidenceRegistry: evidence({
            index: 203,
            platform: 'telegram',
            externalId: 'telegram-777',
            canonicalUserId: 'user-telegram-777',
            displayName: 'Canonical Participant',
        }),
    }, formationContext(updateJobId, 'user-telegram-777'), provenance(updateJobId));
    assert.equal(
        (await memory.store.nodes.Fact.find())
            .filter((node) => (
                node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === responsibilitySlot
                && isCurrentKnowledge(node)
            ))
            .length,
        1,
    );
});

void test('linked turns continue a bounded identity-subject migration while fallback follows aliases', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const identity = await memory.store.nodes.PrincipalIdentity.create({
        platform: 'telegram',
        externalId: 'telegram-batch-identity',
        displayName: 'Batch Participant',
        tags: [],
        [MEMORY_SOURCE_KIND_PROPERTY]: 'system',
    }, {id: 'batch-principal-identity'});
    const identitySubjectDigest = canonicalClaimSubjectDigest({
        kind: 'refs',
        refs: [{entity: 'PrincipalIdentity', id: identity.id}],
    });
    const claimCount = 65;
    await memory.store.transaction(async (transaction) => {
        for (let index = 0; index < claimCount; index += 1) {
            const attribute = `legacy_attribute_${String(index).padStart(3, '0')}`;
            const statement = `Legacy personal claim ${String(index).padStart(3, '0')}.`;
            const claim = await transaction.nodes.Fact.create({
                statement,
                tags: [],
                [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: attribute,
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: canonicalClaimSlotDigest({
                    subjectDigest: identitySubjectDigest,
                    attribute,
                }),
                [MEMORY_CLAIM_TITLE_PROPERTY]: `Batch Participant: ${attribute}`,
                [MEMORY_IMPORTANCE_PROPERTY]: index === claimCount - 1 ? 0.99 : 0.1,
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            }, {id: `legacy-personal-claim-${String(index).padStart(3, '0')}`});
            await transaction.edges.about.create(
                {kind: 'Fact', id: claim.id},
                {kind: 'PrincipalIdentity', id: identity.id},
                {status: 'asserted', reason: 'legacy_claim_subject'},
                {id: `legacy-personal-about-${String(index).padStart(3, '0')}`},
            );
        }
    });

    const firstJobId = '10000000-0000-4000-8000-000000000301';
    await memory.memory.rememberForFormation({
        candidates: [],
        evidenceRegistry: evidence({
            index: 301,
            platform: 'telegram',
            externalId: 'telegram-batch-identity',
            canonicalUserId: 'batch-user',
            displayName: 'Batch Participant',
        }),
    }, formationContext(firstJobId, 'batch-user'), provenance(firstJobId));

    const person = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('batch-user'));
    assert.ok(person);
    const liveIdentityClaimsAfterFirst = (await memory.store.edges.about.find({
        to: {kind: 'PrincipalIdentity', id: identity.id},
        limit: claimCount,
    })).filter((edge) => isLiveMemoryRelationAssertion(edge));
    assert.equal(liveIdentityClaimsAfterFirst.length, 1);
    const remainingId = liveIdentityClaimsAfterFirst[0]?.fromId;
    assert.equal(remainingId, 'legacy-personal-claim-064');
    assert.ok(remainingId);

    await memory.store.edges.about.create(
        {kind: 'Fact', id: remainingId},
        {kind: 'Person', id: person.id},
        {status: 'asserted', reason: 'overlapping_migration_window'},
        {id: 'duplicate-live-person-subject'},
    );
    await memory.store.nodes.Fact.update('legacy-personal-claim-062', {
        [MEMORY_REVIEW_STATE_PROPERTY]: 'proposed',
    });
    await memory.store.nodes.Fact.update('legacy-personal-claim-063', {
        statement: 'Authorization: Bearer sk-legacy-personal-secret-12345',
    });
    await memory.store.transaction(async (transaction) => {
        for (const adversary of [{
            id: 'forged-principal-identity',
            externalId: 'forged-account',
            sourceKind: 'agent_explicit',
            aliasReason: 'trusted_account_linkage',
        }, {
            id: 'untrusted-alias-principal-identity',
            externalId: 'untrusted-alias-account',
            sourceKind: 'system',
            aliasReason: 'display_name_match',
        }]) {
            const adversarialIdentity = await transaction.nodes.PrincipalIdentity.create({
                platform: 'telegram',
                externalId: adversary.externalId,
                displayName: 'Forged Participant',
                tags: [],
                [MEMORY_SOURCE_KIND_PROPERTY]: adversary.sourceKind,
            }, {id: adversary.id});
            const adversarialClaim = await transaction.nodes.Fact.create({
                statement: `Poisoned preference from ${adversary.externalId}.`,
                tags: [],
                [MEMORY_CLAIM_TITLE_PROPERTY]: 'Poisoned preference',
                [MEMORY_IMPORTANCE_PROPERTY]: 1,
                [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
            }, {id: `claim-${adversary.id}`});
            await transaction.edges.aliasOf.create(
                {kind: 'PrincipalIdentity', id: adversarialIdentity.id},
                {kind: 'Person', id: person.id},
                {status: 'asserted', reason: adversary.aliasReason},
                {id: `alias-${adversary.id}`},
            );
            await transaction.edges.about.create(
                {kind: 'Fact', id: adversarialClaim.id},
                {kind: 'PrincipalIdentity', id: adversarialIdentity.id},
                {status: 'asserted', reason: 'claim_subject'},
                {id: `about-${adversary.id}`},
            );
        }
    });
    const userContext = new MemoryUserContextService();
    const aliasAware = await userContext.find({
        store: memory.store,
        entities: memory.definitions.entities,
        relations: memory.definitions.relations,
        requestedEntities: ['Fact'],
        userId: 'batch-user',
        limit: 100,
        isReadable: () => true,
    });
    assert.equal(aliasAware.length, claimCount - 2);
    assert.equal(new Set(aliasAware.map(({id}) => id)).size, aliasAware.length);
    assert.equal(aliasAware.filter(({id}) => id === remainingId).length, 1);
    assert.ok(!aliasAware.some(({id}) => id === 'legacy-personal-claim-062'));
    assert.ok(!aliasAware.some(({id}) => id === 'legacy-personal-claim-063'));
    assert.ok(!aliasAware.some(({id}) => id.startsWith('claim-')));
    const readFiltered = await userContext.find({
        store: memory.store,
        entities: memory.definitions.entities,
        relations: memory.definitions.relations,
        requestedEntities: ['Fact'],
        userId: 'batch-user',
        limit: 100,
        isReadable: (node) => node.id !== remainingId,
    });
    assert.ok(!readFiltered.some(({id}) => id === remainingId));

    const personalized = await memory.memory.searchForPromptContext({
        query: 'ultraviolet xylophone zephyr',
        entities: ['Fact'],
        fallback: 'user',
        limit: 1,
    }, context({teamId: 'T1', userId: 'batch-user'}));
    assert.deepEqual(
        personalized.map(({id}) => id),
        [remainingId],
        'the personal lane must follow the live identity alias before migration finishes',
    );

    const secondJobId = '10000000-0000-4000-8000-000000000302';
    await memory.memory.rememberForFormation({
        candidates: [],
        evidenceRegistry: evidence({
            index: 302,
            platform: 'telegram',
            externalId: 'telegram-batch-identity',
            canonicalUserId: 'batch-user',
            displayName: 'Batch Participant',
        }),
    }, formationContext(secondJobId, 'batch-user'), provenance(secondJobId));

    assert.deepEqual(
        (await memory.store.edges.about.find({
            to: {kind: 'PrincipalIdentity', id: identity.id},
            limit: claimCount,
        })).filter((edge) => isLiveMemoryRelationAssertion(edge)),
        [],
    );
    const livePersonClaims = (await memory.store.edges.about.find({
        to: {kind: 'Person', id: person.id},
        limit: claimCount,
    })).filter((edge) => isLiveMemoryRelationAssertion(edge));
    assert.equal(livePersonClaims.length, claimCount);
    assert.equal(new Set(livePersonClaims.map(({fromId}) => fromId)).size, claimCount);
});

void test('account linkage converges duplicate and conflicting reviewed preferences', async (t) => {
    for (const [index, linkedStatement] of [
        'The participant prefers dark mode.',
        'The participant prefers light mode.',
    ].entries()) {
        const memory = await harness();
        t.after(memory.close);
        const suffix = String(index + 1).padStart(12, '0');
        const externalId = `telegram-reviewed-${String(index)}`;
        const userId = `reviewed-user-${String(index)}`;
        const firstJobId = `11000000-0000-4000-8000-${suffix}`;
        const first = await memory.memory.rememberForFormation({
            candidates: [preference(
                'unbound-preference',
                'The participant prefers dark mode.',
            )],
            evidenceRegistry: evidence({
                index: 210 + index * 2,
                platform: 'telegram',
                externalId,
                displayName: 'Participant',
            }),
        }, formationContext(firstJobId, 'requesting-user'), provenance(firstJobId));
        const incumbent = first.entries[0];
        assert.ok(incumbent);
        assert.equal(incumbent.system.reviewState, 'active');

        const linkJobId = `12000000-0000-4000-8000-${suffix}`;
        await memory.memory.rememberForFormation({
            candidates: [preference('linked-preference', linkedStatement)],
            evidenceRegistry: evidence({
                index: 211 + index * 2,
                platform: 'telegram',
                externalId,
                canonicalUserId: userId,
                displayName: 'Canonical Participant',
            }),
        }, formationContext(linkJobId, userId), provenance(linkJobId));

        const person = (await memory.store.nodes.Person.find())
            .find(({key}) => key === canonicalPersonKey(userId));
        assert.ok(person);
        const slotDigest = canonicalClaimSlotDigest({
            subjectDigest: canonicalClaimSubjectDigest({
                kind: 'refs',
                refs: [{entity: 'Person', id: person.id}],
            }),
            attribute: 'editor_theme',
        });
        const live = (await memory.store.nodes.Preference.find())
            .filter((node) => (
                node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === slotDigest
                && isCurrentKnowledge(node)
            ));
        assert.deepEqual(live.map(({id}) => id), [incumbent.id]);
        assert.deepEqual(
            (await memory.store.edges.about.findFrom({
                kind: 'Preference',
                id: incumbent.id,
            }))
                .filter((edge) => isLiveMemoryRelationAssertion(edge))
                .map(({toKind, toId}) => ({entity: toKind, id: toId})),
            [{entity: 'Person', id: person.id}],
        );
    }
});

void test('an explicit confirmation may adopt a mention without matching display names', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'mentioned-owner',
            entity: 'Person',
            data: {
                key: 'billing-owner',
                fullName: 'Руководитель Billing',
                aliases: ['@billing-owner'],
                summary: 'Ведёт Billing.',
                tags: [],
            },
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: evidence({
            index: 7,
            platform: 'slack',
            externalId: 'U-ALICE',
            canonicalUserId: 'user-alice',
            displayName: 'Алиса',
        }),
    }, formationContext(JOB_IDS[6], 'user-alice'), provenance(JOB_IDS[6]));
    const mentioned = (await memory.store.nodes.Person.find())
        .find(({key}) => key === 'billing-owner');
    assert.ok(mentioned);

    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'confirmed-owner',
            entity: 'Person',
            data: {
                key: 'billing-owner',
                fullName: 'Руководитель Billing',
                aliases: ['@billing-owner'],
                summary: 'Ведёт Billing.',
                tags: [],
            },
            personLink: {
                subjectRef: 'subject:a1',
                basis: 'explicit_confirmation',
                identifier: '@billing-owner',
            },
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: evidence({
            index: 8,
            platform: 'slack',
            externalId: 'U-IRINA',
            canonicalUserId: 'user-irina',
            displayName: 'Ирина Соколова',
            identityConfirmation: '@billing-owner',
        }),
    }, formationContext(JOB_IDS[7], 'user-irina'), provenance(JOB_IDS[7]));

    const adopted = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('user-irina'));
    assert.equal(adopted?.id, mentioned.id);
    assert.equal((await memory.store.nodes.Person.find()).length, 2);
});

void test('public lifecycle APIs cannot mutate or forget canonical Person and Team roots', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const jobId = '90000000-0000-4000-8000-000000000001';
    await memory.memory.rememberForFormation({
        candidates: [{
            ref: 'team-fact',
            entity: 'Fact',
            data: {statement: 'The team owns the release process.', tags: []},
            attribute: 'release_owner',
            subject: {kind: 'team'},
            evidenceRefs: ['source:m1'],
            relations: [],
        }],
        evidenceRegistry: evidence({
            index: 9,
            platform: 'slack',
            externalId: 'U-ALICE',
            canonicalUserId: 'user-alice',
            displayName: 'Alice',
        }),
    }, formationContext(jobId, 'user-alice'), provenance(jobId));

    const person = (await memory.store.nodes.Person.find())
        .find(({key}) => key === canonicalPersonKey('user-alice'));
    const team = (await memory.store.nodes.Team.find())
        .find(({key}) => key === canonicalTeamKey('T1'));
    assert.ok(person);
    assert.ok(team);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'user-bob',
    });
    const protectedMutation = /managed by Sprout/u;

    for (const target of [{
        entity: 'Person' as const,
        node: person,
        data: {key: 'alice-hijacked', fullName: 'Mallory'},
    }, {
        entity: 'Team' as const,
        node: team,
        data: {key: 'team-hijacked', name: 'Mallory team'},
    }]) {
        await assert.rejects(memory.memory.correct({
            entity: target.entity,
            id: target.node.id,
            expectedVersion: target.node.meta.version,
            data: target.data,
            reason: 'changed',
        }, writer), protectedMutation);
        await assert.rejects(memory.seed.save({
            entity: target.entity,
            id: target.node.id,
            data: target.data,
        }, writer), protectedMutation);
        await assert.rejects(memory.seed.update({
            entity: target.entity,
            id: target.node.id,
            data: target.data,
        }, writer), protectedMutation);
        for (const mode of ['invalidate', 'erase'] as const) {
            await assert.rejects(memory.memory.forget({
                entity: target.entity,
                id: target.node.id,
                mode,
            }, writer), protectedMutation);
        }
    }

    assert.deepEqual(await memory.store.nodes.Person.getById(person.id), person);
    assert.deepEqual(await memory.store.nodes.Team.getById(team.id), team);
});

void test('semantic writes and the test seed port cannot claim canonical identity keys', async (t) => {
    const memory = await harness();
    t.after(memory.close);
    const writer = context({
        agentName: 'assistant',
        origin: {kind: 'agent', agentName: 'assistant'},
        teamId: 'T1',
        userId: 'user-bob',
    });

    await assert.rejects(memory.memory.remember({
        candidates: [{
            ref: 'forged-person',
            entity: 'Person',
            data: {
                key: canonicalPersonKey('user-alice'),
                fullName: 'Forged Alice',
                aliases: [],
                summary: 'Untrusted record.',
                tags: [],
            },
            relations: [],
        }],
    }, writer), /reserved for Sprout/u);
    await assert.rejects(memory.seed.save({
        entity: 'Team',
        data: {
            key: canonicalTeamKey('T1'),
            name: 'Forged team',
            summary: 'Untrusted record.',
            links: [],
            tags: [],
        },
    }, writer), /reserved for Sprout/u);
});
