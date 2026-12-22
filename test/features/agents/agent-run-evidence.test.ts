import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    appendAgentRunEvidence,
    buildConversationEvidenceRegistry,
    parseMemoryPersonIdentityConfirmationDirective,
    parseMemoryReviewConfirmationDirective,
    reviewConfirmationEvidence,
} from '../../../src/features/agents/runtime/agent-run-evidence';
import {MemoryEvidenceRegistrySchema} from '../../../src/shared/contracts/memory-evidence';
import {toMcpToolContext} from '../../../src/features/agents/llm/executors/api/api-executor.helpers';

void test('explicit API memory writes receive the current trusted run as an evidence source', () => {
    const context = toMcpToolContext({agent: 'research-writer', mode: 'direct', parentRunId: 42, model: 'test-model'});
    assert.deepEqual(context.memoryEvidenceRegistry?.entries, [{
        kind: 'agent_run', ref: 'source:r1', runId: '42', agentName: 'research-writer', model: 'test-model',
    }]);
});

void test('conversation evidence assigns stable message and author tokens', () => {
    const registry = buildConversationEvidenceRegistry([
        {
            role: 'user',
            content: 'Запомни: релиз по вторникам.',
            source: {
                sourceType: 'slack',
                sessionId: 'C1:thread-1',
                messageId: '1710000000.001',
                sessionNumber: 1,
                messageNumber: 4,
                observedAt: '2026-08-30T10:00:00.000Z',
            },
            authorIdentity: {
                platform: 'slack',
                externalId: 'U-ext',
                canonicalUserId: 'U-canonical',
                displayName: 'Макс',
                handle: '@max',
                email: 'max@example.com',
                timezone: 'Europe/Nicosia',
            },
        },
        {
            role: 'assistant',
            content: 'Запомнил.',
            source: {
                sourceType: 'slack',
                sessionId: 'C1:thread-1',
                messageId: '1710000000.002',
                sessionNumber: 1,
                messageNumber: 5,
                observedAt: '2026-08-30T10:00:01.000Z',
            },
            authorIdentity: {
                platform: 'slack',
                externalId: 'U-ext',
                canonicalUserId: 'U-canonical',
                displayName: 'Макс',
            },
        },
    ]);

    assert.deepEqual(registry.entries.map(({ref}) => ref), ['source:m1', 'source:m2']);
    const [first, second] = registry.entries;
    assert.equal(first?.kind, 'message');
    assert.equal(second?.kind, 'message');
    if (first?.kind !== 'message' || second?.kind !== 'message') return;
    assert.equal(first.author?.ref, 'subject:a1');
    assert.equal(first.author?.handle, '@max');
    assert.equal(first.author?.email, 'max@example.com');
    assert.equal(first.author?.timezone, 'Europe/Nicosia');
    assert.equal(second.author?.ref, 'subject:a1');
    assert.equal(first.sessionId, 'C1:thread-1');
    assert.equal(first.messageNumber, 4);
    assert.match(first.contentDigest, /^sha256:[a-f0-9]{64}$/u);
});

void test('conversation evidence keeps each canonical author timezone on its own messages', () => {
    const registry = buildConversationEvidenceRegistry([
        sourcedUserMessage('m1', 1, 'U-alice', 'alice', 'Europe/Nicosia'),
        sourcedUserMessage('m2', 2, 'U-bob', 'bob', 'America/New_York'),
        sourcedUserMessage('m3', 3, 'U-alice', 'alice', 'Europe/Nicosia'),
    ]);
    const messages = registry.entries.filter((entry) => entry.kind === 'message');
    assert.deepEqual(messages.map((entry) => ({
        messageId: entry.messageId,
        authorRef: entry.author?.ref,
        canonicalUserId: entry.author?.canonicalUserId,
        timezone: entry.author?.timezone,
    })), [
        {messageId: 'm1', authorRef: 'subject:a1', canonicalUserId: 'alice', timezone: 'Europe/Nicosia'},
        {messageId: 'm2', authorRef: 'subject:a2', canonicalUserId: 'bob', timezone: 'America/New_York'},
        {messageId: 'm3', authorRef: 'subject:a1', canonicalUserId: 'alice', timezone: 'Europe/Nicosia'},
    ]);
});

void test('evidence rejects an unbound timezone but allows per-message timezone snapshots', () => {
    const unbound = buildConversationEvidenceRegistry([
        sourcedUserMessage('m1', 1, 'U-alice', undefined, 'Europe/Nicosia'),
    ]);
    const message = unbound.entries[0];
    assert.equal(message?.kind === 'message' ? message.author?.timezone : undefined, undefined);

    const changed = MemoryEvidenceRegistrySchema.safeParse({
        version: 1,
        entries: [
            evidenceMessage('source:m1', 'm1', 1, 'Europe/Nicosia'),
            evidenceMessage('source:m2', 'm2', 2, 'America/New_York'),
        ],
    });
    assert.equal(changed.success, true);
});

void test('one subject token allows mutable profile snapshots for the same stable identity', () => {
    const firstBase = evidenceMessage('source:m1', 'm1', 1, 'Europe/Nicosia');
    const secondBase = evidenceMessage('source:m2', 'm2', 2, 'America/New_York');
    const first = {
        ...firstBase,
        author: {
            ...firstBase.author,
            displayName: 'Alex Old',
            handle: '@alex-old',
            email: 'old@example.com',
        },
    };
    const second = {
        ...secondBase,
        author: {
            ...secondBase.author,
            displayName: 'Alex New',
            handle: '@alex-new',
            email: 'new@example.com',
        },
    };

    const parsed = MemoryEvidenceRegistrySchema.safeParse({
        version: 1,
        entries: [first, second],
    });

    assert.equal(parsed.success, true);
});

void test('agent run evidence is appended without replacing exact message sources', () => {
    const registry = buildConversationEvidenceRegistry([{
        role: 'user',
        content: 'One source message',
        source: {
            sourceType: 'longmemeval',
            sessionId: 'question-1:session-2',
            messageId: 'message-3',
            sessionNumber: 2,
            messageNumber: 3,
        },
    }]);
    const completed = appendAgentRunEvidence(registry, {
        runId: 42,
        agentName: 'assistant',
        model: 'gpt-5.4',
        continuationId: 'continuation-42',
    });

    assert.deepEqual(completed.entries.map(({ref}) => ref), ['source:m1', 'source:r1']);
});

void test('one subject token cannot resolve to two canonical users', () => {
    const parsed = MemoryEvidenceRegistrySchema.safeParse({
        version: 1,
        entries: [1, 2].map((messageNumber) => ({
            kind: 'message',
            ref: `source:m${String(messageNumber)}`,
            sourceType: 'slack',
            sessionId: 'C1',
            messageId: String(messageNumber),
            sessionNumber: 1,
            messageNumber,
            role: 'user',
            contentDigest: `sha256:${'a'.repeat(64)}`,
            author: {
                ref: 'subject:a1',
                platform: 'slack',
                externalId: 'U-ext',
                canonicalUserId: `U-${String(messageNumber)}`,
            },
        })),
    });
    assert.equal(parsed.success, false);
});

void test('review confirmation is recognized only as an exact channel-neutral command', () => {
    assert.deepEqual(
        parseMemoryReviewConfirmationDirective(
            ' /memory confirm OperatingRule 11111111-1111-4111-8111-111111111111 7 ',
        ),
        {
            entity: 'OperatingRule',
            id: '11111111-1111-4111-8111-111111111111',
            expectedVersion: 7,
        },
    );
    for (const content of [
        '/memory confirm Fact node-1 1',
        '/memory confirm OperatingRule node-1 0',
        'Please run /memory confirm OperatingRule node-1 1',
        '/memory confirm OperatingRule node with spaces 1',
        '/memory confirm OperatingRule node-1 1 now',
    ]) {
        assert.equal(parseMemoryReviewConfirmationDirective(content), null, content);
    }
});

void test('person identity confirmation is recognized only as an exact identifier command', () => {
    assert.deepEqual(
        parseMemoryPersonIdentityConfirmationDirective('/memory identify @irina'),
        {identifier: '@irina'},
    );
    assert.deepEqual(
        parseMemoryPersonIdentityConfirmationDirective('/memory identify irina@example.com'),
        {identifier: 'irina@example.com'},
    );
    for (const content of [
        '/memory identify Irina',
        'Please /memory identify @irina',
        '/memory identify @irina now',
        '/memory identify @',
    ]) {
        assert.equal(parseMemoryPersonIdentityConfirmationDirective(content), null, content);
    }
});

void test('tool context receives only canonical user evidence carrying an exact directive', () => {
    const registry = buildConversationEvidenceRegistry([
        {
            role: 'user',
            content: '/memory confirm Preference preference-1 3',
            source: {
                sourceType: 'telegram',
                sessionId: 'chat-1',
                messageId: 'message-1',
                sessionNumber: 1,
                messageNumber: 1,
            },
            authorIdentity: {
                platform: 'telegram',
                externalId: 'tg-1',
                canonicalUserId: 'user-1',
            },
        },
        {
            role: 'user',
            content: '/memory confirm OperatingRule rule-2 4',
            source: {
                sourceType: 'telegram',
                sessionId: 'chat-1',
                messageId: 'message-2',
                sessionNumber: 1,
                messageNumber: 2,
            },
            authorIdentity: {platform: 'telegram', externalId: 'unbound'},
        },
        {
            role: 'user',
            content: 'Just discussing a rule.',
            source: {
                sourceType: 'telegram',
                sessionId: 'chat-1',
                messageId: 'message-3',
                sessionNumber: 1,
                messageNumber: 3,
            },
            authorIdentity: {
                platform: 'telegram',
                externalId: 'tg-1',
                canonicalUserId: 'user-1',
            },
        },
        {
            role: 'user',
            content: '/memory confirm Preference preference-1 3',
            source: {
                sourceType: 'telegram',
                sessionId: 'chat-1',
                messageId: 'message-4',
                sessionNumber: 1,
                messageNumber: 4,
            },
            authorIdentity: {
                platform: 'telegram',
                externalId: 'tg-1',
                canonicalUserId: 'user-1',
            },
        },
    ]);

    const selected = reviewConfirmationEvidence(registry);

    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.messageId, 'message-4');
    assert.deepEqual(selected[0]?.reviewConfirmation, {
        entity: 'Preference',
        id: 'preference-1',
        expectedVersion: 3,
    });
    assert.equal('content' in (selected[0] ?? {}), false);
    assert.match(selected[0]?.contentDigest ?? '', /^sha256:[a-f0-9]{64}$/u);

    const toolContext = toMcpToolContext({
        agent: 'assistant',
        mode: 'direct',
        userId: 'user-1',
        teamId: 'team-1',
        parentRunId: 42,
        memoryEvidenceRegistry: registry,
    });
    assert.equal(toolContext.userId, 'user-1');
    assert.deepEqual(toolContext.memoryReviewConfirmations, selected);
});

void test('an earlier directive in a batched turn cannot authorize after a newer message', () => {
    const registry = buildConversationEvidenceRegistry([
        {
            role: 'user',
            content: '/memory confirm OperatingRule rule-1 2',
            source: {
                sourceType: 'slack',
                sessionId: 'C-confirmation',
                messageId: 'message-1',
                sessionNumber: 1,
                messageNumber: 1,
            },
            authorIdentity: {
                platform: 'slack',
                externalId: 'U-alice',
                canonicalUserId: 'alice',
            },
        },
        {
            role: 'user',
            content: 'Cancel that confirmation.',
            source: {
                sourceType: 'slack',
                sessionId: 'C-confirmation',
                messageId: 'message-2',
                sessionNumber: 1,
                messageNumber: 2,
            },
            authorIdentity: {
                platform: 'slack',
                externalId: 'U-alice',
                canonicalUserId: 'alice',
            },
        },
    ]);

    assert.deepEqual(reviewConfirmationEvidence(registry), []);
});

void test('a long conversation keeps only its tail and authorizes only the current directive', () => {
    const messages = Array.from({length: 66}, (_, index) => {
        const messageNumber = index + 1;
        const content = messageNumber === 3
            ? '/memory confirm OperatingRule early-rule 2'
            : messageNumber === 66
                ? '/memory confirm OperatingRule current-rule 7'
                : `Message ${String(messageNumber)}`;
        return {
            role: 'user' as const,
            content,
            source: {
                sourceType: 'slack',
                sessionId: 'C-long-confirmation',
                messageId: `message-${String(messageNumber)}`,
                sessionNumber: 1,
                messageNumber,
            },
            authorIdentity: {
                platform: 'slack',
                externalId: 'U-alice',
                canonicalUserId: 'alice',
            },
        };
    });

    const registry = buildConversationEvidenceRegistry(messages);
    const replay = buildConversationEvidenceRegistry(messages);

    assert.deepEqual(replay, registry, 'opaque message and author refs must be deterministic');
    assert.equal(registry.entries.length, 64);
    assert.deepEqual(
        registry.entries.map(({ref}) => ref),
        Array.from({length: 64}, (_, index) => `source:m${String(index + 1)}`),
    );
    const evidence = registry.entries.filter((entry) => entry.kind === 'message');
    assert.equal(evidence[0]?.messageId, 'message-3');
    assert.equal(evidence[0]?.author?.ref, 'subject:a1');
    assert.equal(evidence.at(-1)?.messageId, 'message-66');
    assert.equal(evidence.at(-1)?.author?.ref, 'subject:a1');
    assert.deepEqual(
        reviewConfirmationEvidence(registry).map(({messageId, reviewConfirmation}) => ({
            messageId,
            reviewConfirmation,
        })),
        [{
            messageId: 'message-66',
            reviewConfirmation: {
                entity: 'OperatingRule',
                id: 'current-rule',
                expectedVersion: 7,
            },
        }],
    );
});

function sourcedUserMessage(
    messageId: string,
    messageNumber: number,
    externalId: string,
    canonicalUserId: string | undefined,
    timezone: string,
) {
    return {
        role: 'user' as const,
        content: messageId,
        source: {
            sourceType: 'slack',
            sessionId: 'C-timezones',
            messageId,
            sessionNumber: 1,
            messageNumber,
            observedAt: '2026-09-02T21:30:00.000Z',
        },
        authorIdentity: {
            platform: 'slack',
            externalId,
            ...(canonicalUserId === undefined ? {} : {canonicalUserId}),
            timezone,
        },
    };
}

function evidenceMessage(
    ref: string,
    messageId: string,
    messageNumber: number,
    timezone: string,
) {
    return {
        kind: 'message' as const,
        ref,
        sourceType: 'slack',
        sessionId: 'C-timezones',
        messageId,
        sessionNumber: 1,
        messageNumber,
        role: 'user' as const,
        contentDigest: `sha256:${'a'.repeat(64)}`,
        author: {
            ref: 'subject:a1',
            platform: 'slack',
            externalId: 'U-alice',
            canonicalUserId: 'alice',
            timezone,
        },
    };
}
