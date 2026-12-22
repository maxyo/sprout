import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {MemoryEvidenceRegistry} from '../../../src/shared/contracts/memory-evidence';
import {buildMemoryFormationConsolidationMaterial} from '../../../src/features/memory/formation/memory-formation-consolidation-material';
import type {MemoryFormationJob} from '../../../src/features/memory/formation/memory-formation.contracts';
import {memoryFormationCandidateIntent} from '../../../src/features/memory/formation/memory-formation-observation';

const DIGEST = `sha256:${'a'.repeat(64)}`;

void test('consolidation preserves the cited source clock rather than refreshing an old observation', () => {
    const first = {...formationJob(1, 'Check the queue', 'Three jobs are pending.'),
        createdAt: new Date('2026-01-01T10:00:00Z')};
    const second = {...formationJob(2, 'What did we find?', 'The earlier check found three jobs.'),
        createdAt: new Date('2026-01-01T11:00:00Z')};
    const material = buildMemoryFormationConsolidationMaterial([second, first]);
    assert.ok(material);
    const consolidated = {...second, ...material, createdAt: new Date('2026-01-01T12:00:00Z')};
    const intent = memoryFormationCandidateIntent({
        ref: 'queue', entity: 'Note', data: {title: 'Queue snapshot', body: 'Three pending jobs'},
        relations: [], evidenceRefs: ['source:r1'], observation: 'current',
    }, consolidated);
    assert.equal(intent.observedAt, '2026-01-01T10:00:00.000Z');
    assert.equal(intent.volatility, 'live');
});

void test('consolidation material keeps turn boundaries and reindexes exact provenance', () => {
    const first = formationJob(1, 'Первый аргумент', 'Рассмотрим его.');
    const second = formationJob(2, 'Выбираем Atlas из-за цены', 'Решение принято.');

    const result = buildMemoryFormationConsolidationMaterial([second, first]);

    assert.ok(result);
    assert.deepEqual(result.sourceJobIds, [first.id, second.id]);
    assert.deepEqual(
        result.sourceMaterial.messages.map(({turnIndex, role, evidenceRefs}) => ({
            turnIndex,
            role,
            evidenceRefs,
        })),
        [
            {turnIndex: 1, role: 'user', evidenceRefs: ['source:m1']},
            {turnIndex: 1, role: 'assistant', evidenceRefs: ['source:r1']},
            {turnIndex: 2, role: 'user', evidenceRefs: ['source:m2']},
            {turnIndex: 2, role: 'assistant', evidenceRefs: ['source:r2']},
        ],
    );
    assert.deepEqual(
        result.evidenceRegistry.entries.map(({ref}) => ref),
        ['source:m1', 'source:r1', 'source:m2', 'source:r2'],
    );
    const authors = result.evidenceRegistry.entries.flatMap((entry) => (
        entry.kind === 'message' && entry.author !== undefined ? [entry.author.ref] : []
    ));
    assert.deepEqual(authors, ['subject:a1', 'subject:a1']);
});

void test('consolidation material is a bounded latest-turn window', () => {
    const chronological = Array.from(
        {length: 40},
        (_unused, index) => formationJob(index + 1, `Факт ${index + 1}`, ''),
    );

    const result = buildMemoryFormationConsolidationMaterial([...chronological].reverse());

    assert.ok(result);
    assert.equal(result.sourceJobIds.length, 32);
    assert.deepEqual(result.sourceJobIds, chronological.slice(8).map(({id}) => id));
    assert.equal(result.sourceMaterial.messages.length, 32);
    assert.ok(result.sourceMaterial.storedBytes <= 64 * 1_024);
    assert.equal(result.sourceMaterial.messages[0]?.content, 'Факт 9');
    assert.equal(result.sourceMaterial.messages.at(-1)?.content, 'Факт 40');
});

void test('consolidation requires two independently evidenced turns', () => {
    assert.equal(buildMemoryFormationConsolidationMaterial([
        formationJob(1, 'Только один turn', ''),
    ]), null);
});

void test('consolidation merges stable linkage without backfilling a later profile snapshot', () => {
    const unresolved = withAuthor(formationJob(1, 'Первое сообщение', ''), {
        displayName: 'Alex',
        handle: '@ALEX',
        email: 'Alex@example.com',
    });
    const resolved = withAuthor(formationJob(2, 'Второе сообщение', ''), {
        canonicalUserId: 'user-1',
        displayName: 'Alex',
        handle: 'alex',
        email: 'alex@EXAMPLE.com',
        timezone: 'Europe/Nicosia',
    });

    const result = buildMemoryFormationConsolidationMaterial([resolved, unresolved]);

    assert.ok(result);
    const authors = result.evidenceRegistry.entries.flatMap((entry) => (
        entry.kind === 'message' && entry.author !== undefined ? [entry.author] : []
    ));
    assert.equal(authors.length, 2);
    assert.ok(authors.every((author) => author.ref === 'subject:a1'));
    assert.ok(authors.every((author) => author.canonicalUserId === 'user-1'));
    assert.deepEqual(authors.map((author) => ({
        displayName: author.displayName,
        handle: author.handle,
        email: author.email,
        timezone: author.timezone,
    })), [
        {
            displayName: 'Alex',
            handle: '@ALEX',
            email: 'Alex@example.com',
            timezone: undefined,
        },
        {
            displayName: 'Alex',
            handle: 'alex',
            email: 'alex@EXAMPLE.com',
            timezone: 'Europe/Nicosia',
        },
    ]);
});

void test('consolidation preserves changed mutable author profile fields per message', () => {
    const first = withAuthor(formationJob(1, 'Первое сообщение', ''), {
        canonicalUserId: 'user-1',
        displayName: 'Alex Old',
        handle: 'alex-old',
        email: 'old@example.com',
        timezone: 'Europe/Nicosia',
    });
    const second = withAuthor(formationJob(2, 'Второе сообщение', ''), {
        canonicalUserId: 'user-1',
        displayName: 'Alex New',
        handle: 'alex-new',
        email: 'new@example.com',
        timezone: 'America/New_York',
    });

    const result = buildMemoryFormationConsolidationMaterial([second, first]);

    assert.ok(result);
    const authors = result.evidenceRegistry.entries.flatMap((entry) => (
        entry.kind === 'message' && entry.author !== undefined ? [entry.author] : []
    ));
    assert.deepEqual(authors.map((author) => ({
        displayName: author.displayName,
        handle: author.handle,
        email: author.email,
        timezone: author.timezone,
    })), [
        {
            displayName: 'Alex Old',
            handle: 'alex-old',
            email: 'old@example.com',
            timezone: 'Europe/Nicosia',
        },
        {
            displayName: 'Alex New',
            handle: 'alex-new',
            email: 'new@example.com',
            timezone: 'America/New_York',
        },
    ]);
});

void test('consolidation fails closed on conflicting exact author identities', () => {
    const first = withAuthor(formationJob(1, 'Первое сообщение', ''), {
        canonicalUserId: 'user-1',
    });
    const second = withAuthor(formationJob(2, 'Второе сообщение', ''), {
        canonicalUserId: 'user-2',
    });

    assert.throws(
        () => buildMemoryFormationConsolidationMaterial([second, first]),
        /Conflicting canonical user id/u,
    );
});

function formationJob(
    sequence: number,
    userContent: string,
    assistantContent: string,
): MemoryFormationJob {
    const id = randomUUID();
    const messages = [
        ...(userContent === '' ? [] : [{
            role: 'user' as const,
            content: userContent,
            evidenceRefs: ['source:m1'],
            truncated: false,
        }]),
        ...(assistantContent === '' ? [] : [{
            role: 'assistant' as const,
            content: assistantContent,
            evidenceRefs: ['source:r1'],
            truncated: false,
        }]),
    ];
    const evidenceRegistry: MemoryEvidenceRegistry = {
        version: 1,
        entries: [
            ...(userContent === '' ? [] : [{
                kind: 'message' as const,
                ref: 'source:m1',
                sourceType: 'slack',
                sessionId: 'thread-1',
                messageId: `message-${sequence}`,
                sessionNumber: 1,
                messageNumber: sequence,
                role: 'user' as const,
                observedAt: new Date(Date.UTC(2026, 7, 1, 12, sequence)).toISOString(),
                contentDigest: sha256(userContent),
                author: {
                    ref: 'subject:a1',
                    platform: 'slack',
                    externalId: 'U1',
                    canonicalUserId: 'user-1',
                },
            }]),
            ...(assistantContent === '' ? [] : [{
                kind: 'agent_run' as const,
                ref: 'source:r1',
                runId: String(sequence),
                agentName: 'assistant',
                model: 'gpt-source',
            }]),
        ],
    };
    const storedBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    const createdAt = new Date(Date.UTC(2026, 7, 1, 12, sequence));
    return {
        id,
        jobKind: 'turn',
        observationKey: `turn-${sequence}`,
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-fast',
        reconcileModel: 'gpt-balanced',
        sourceRunId: sequence,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: 'team-1',
        conversationKey: DIGEST,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages,
            originalBytes: storedBytes,
            storedBytes,
            truncated: false,
        },
        evidenceRegistry,
        source: {
            provider: 'openai',
            model: 'gpt-source',
            reasoningEffort: 'medium',
            llmParameters: null,
        },
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: DIGEST,
        status: 'completed',
        availableAt: createdAt,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        candidatesJson: '{"candidates":[]}',
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: createdAt,
        finishedAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + 60_000),
        createdAt,
        updatedAt: createdAt,
    };
}

function withAuthor(
    job: MemoryFormationJob,
    identity: Readonly<{
        canonicalUserId?: string;
        displayName?: string;
        handle?: string;
        email?: string;
        timezone?: string;
    }>,
): MemoryFormationJob {
    return {
        ...job,
        evidenceRegistry: {
            version: 1,
            entries: job.evidenceRegistry?.entries.map((entry) => (
                entry.kind !== 'message' || entry.author === undefined
                    ? entry
                    : {
                        ...entry,
                        author: {
                            ref: entry.author.ref,
                            platform: entry.author.platform,
                            externalId: entry.author.externalId,
                            ...identity,
                        },
                    }
            )) ?? [],
        },
    };
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
