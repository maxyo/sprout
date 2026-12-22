import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {MemoryEvidenceRegistrySchema} from '../../../src/shared/contracts/memory-evidence';
import {
    buildMemoryFormationSourceMaterial,
    MEMORY_FORMATION_MAX_MESSAGE_BYTES,
    MEMORY_FORMATION_MAX_SOURCE_BYTES,
    parseMemoryFormationSourceMaterial,
    serializeMemoryFormationSourceMaterial,
} from '../../../src/features/memory/formation/memory-formation-material';

void test('formation material preserves roles and binds only matching evidence', () => {
    const userText = 'Мой ник в GitHub — mx-ivan';
    const registry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [{
            kind: 'message',
            ref: 'source:m1',
            sourceType: 'slack',
            sessionId: 'session-1',
            messageId: 'message-1',
            sessionNumber: 1,
            messageNumber: 1,
            role: 'user',
            contentDigest: sha256(userText),
        }, {
            kind: 'message',
            ref: 'source:m2',
            sourceType: 'slack',
            sessionId: 'session-1',
            messageId: 'message-0',
            sessionNumber: 1,
            messageNumber: 2,
            role: 'user',
            contentDigest: sha256('older text'),
        }, {
            kind: 'agent_run',
            ref: 'source:r1',
            runId: '42',
            agentName: 'assistant',
        }],
    });
    const material = buildMemoryFormationSourceMaterial({
        userText,
        outputText: 'Принял.',
    }, registry);

    assert.ok(material);
    assert.deepEqual(material.messages.map((message) => message.role), ['user', 'assistant']);
    assert.deepEqual(material.messages[0]?.evidenceRefs, ['source:m1', 'source:r1']);
    assert.deepEqual(material.messages[1]?.evidenceRefs, ['source:r1']);
    assert.deepEqual(
        parseMemoryFormationSourceMaterial(serializeMemoryFormationSourceMaterial(material)),
        material,
    );
});

void test('formation material truncates on UTF-8 boundaries without starving either role', () => {
    const material = buildMemoryFormationSourceMaterial({
        userText: 'я'.repeat(MEMORY_FORMATION_MAX_MESSAGE_BYTES),
        outputText: 'ю'.repeat(MEMORY_FORMATION_MAX_MESSAGE_BYTES),
    });

    assert.ok(material);
    assert.equal(material.messages.length, 2);
    assert.equal(material.truncated, true);
    for (const message of material.messages) {
        assert.equal(Buffer.byteLength(message.content, 'utf8'), MEMORY_FORMATION_MAX_MESSAGE_BYTES);
        assert.equal(message.truncated, true);
    }
});

void test('formation material preserves batched messages and binds evidence individually', () => {
    const messages = ['Первое сообщение', 'Второе сообщение'];
    const registry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: messages.map((content, index) => ({
            kind: 'message' as const,
            ref: `source:m${index + 1}`,
            sourceType: 'telegram' as const,
            sessionId: 'session-1',
            messageId: `message-${index + 1}`,
            sessionNumber: 1,
            messageNumber: index + 1,
            role: 'user' as const,
            contentDigest: sha256(content),
        })),
    });

    const material = buildMemoryFormationSourceMaterial({
        userText: messages.join('\n'),
        userMessages: messages,
        outputText: 'Ответ',
    }, registry);

    assert.ok(material);
    assert.deepEqual(material.messages.map((message) => message.content), [...messages, 'Ответ']);
    assert.deepEqual(material.messages[0]?.evidenceRefs, ['source:m1']);
    assert.deepEqual(material.messages[1]?.evidenceRefs, ['source:m2']);
    assert.deepEqual(material.messages[2]?.evidenceRefs, []);
});

void test('formation material keeps distinct addresses for repeated identical messages', () => {
    const repeated = 'Да, именно это';
    const registry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [1, 2, 3].map((messageNumber) => ({
            kind: 'message' as const,
            ref: `source:m${messageNumber}`,
            sourceType: 'slack',
            sessionId: 'session-1',
            messageId: `message-${messageNumber}`,
            sessionNumber: 1,
            messageNumber,
            role: 'user' as const,
            contentDigest: sha256(repeated),
        })),
    });

    const material = buildMemoryFormationSourceMaterial({
        userText: `${repeated}\n${repeated}`,
        userMessages: [repeated, repeated],
        outputText: 'Принял.',
    }, registry);

    assert.ok(material);
    assert.deepEqual(material.messages[0]?.evidenceRefs, ['source:m2']);
    assert.deepEqual(material.messages[1]?.evidenceRefs, ['source:m3']);
    assert.deepEqual(material.messages[2]?.evidenceRefs, []);
});

void test('formation material binds a repeated current turn to its latest source author', () => {
    const repeated = 'Ship it';
    const registry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [{
            kind: 'message',
            ref: 'source:m1',
            sourceType: 'slack',
            sessionId: 'session-1',
            messageId: 'message-1',
            sessionNumber: 1,
            messageNumber: 1,
            role: 'user',
            contentDigest: sha256(repeated),
            author: {
                ref: 'subject:a1',
                platform: 'slack',
                externalId: 'U-ALICE',
                canonicalUserId: 'user-alice',
            },
        }, {
            kind: 'message',
            ref: 'source:m2',
            sourceType: 'slack',
            sessionId: 'session-1',
            messageId: 'message-2',
            sessionNumber: 1,
            messageNumber: 2,
            role: 'user',
            contentDigest: sha256(repeated),
            author: {
                ref: 'subject:a2',
                platform: 'slack',
                externalId: 'U-BOB',
                canonicalUserId: 'user-bob',
            },
        }],
    });

    const material = buildMemoryFormationSourceMaterial({
        userText: repeated,
        outputText: 'Done.',
    }, registry);

    assert.ok(material);
    assert.deepEqual(material.messages[0]?.evidenceRefs, ['source:m2']);
});

void test('formation material shares its total budget across all batched messages', () => {
    const messages = ['короткое', 'я'.repeat(MEMORY_FORMATION_MAX_MESSAGE_BYTES)];
    const material = buildMemoryFormationSourceMaterial({
        userText: messages.join('\n'),
        userMessages: messages,
        outputText: 'ю'.repeat(MEMORY_FORMATION_MAX_MESSAGE_BYTES),
    });

    assert.ok(material);
    assert.ok(material.storedBytes <= MEMORY_FORMATION_MAX_SOURCE_BYTES);
    assert.equal(material.messages[0]?.content, 'короткое');
    assert.ok((material.messages[1]?.content.length ?? 0) > 0);
    assert.ok((material.messages[2]?.content.length ?? 0) > 0);
});

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
