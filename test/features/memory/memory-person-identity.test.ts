import assert from 'node:assert/strict';
import test from 'node:test';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {
    authorIdentifierTokens,
    exactPersonIdentifiersMatch,
    personPayloadIdentifierTokens,
    resolveTrustedPersonLink,
} from '../../../src/features/memory/formation/memory-person-identity';
import {
    MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
    memoryCuratorExtractionPrompt,
} from '../../../src/features/memory/formation/memory-formation-prompts';
import type {MemoryEvidenceRegistry} from '../../../src/shared/contracts/memory-evidence';

const registry: MemoryEvidenceRegistry = {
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
        contentDigest: `sha256:${'a'.repeat(64)}`,
        author: {
            ref: 'subject:a1',
            platform: 'slack',
            externalId: 'U012345',
            canonicalUserId: 'user-irina',
            displayName: 'Alex',
            handle: '@irina',
            email: 'irina@example.com',
            timezone: 'Europe/Nicosia',
        },
    }],
};

function person(overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
    return {
        ref: 'person',
        entity: 'Person',
        data: {
            key: 'irina',
            fullName: 'Ирина',
            aliases: ['@irina'],
            email: 'irina@example.com',
            summary: 'Ведёт Billing.',
            tags: [],
        },
        relations: [],
        evidenceRefs: ['source:m1'],
        ...overrides,
    };
}

void test('exact handle and email identifiers match independently of spelling case', () => {
    const payload = personPayloadIdentifierTokens(person().data, ['slack']);
    const author = authorIdentifierTokens({
        platform: 'slack',
        externalId: 'U012345',
        handle: 'IRINA',
        email: 'IRINA@EXAMPLE.COM',
    });
    assert.equal(exactPersonIdentifiersMatch(payload, author), true);
});

void test('equal handles on different platforms are not the same identifier', () => {
    const slackMention = personPayloadIdentifierTokens({
        aliases: ['@alex'],
    }, ['slack']);
    const slackAuthor = authorIdentifierTokens({
        platform: 'slack',
        externalId: 'U-ALEX',
        handle: '@alex',
    });
    const telegramAuthor = authorIdentifierTokens({
        platform: 'telegram',
        externalId: '12345',
        handle: '@alex',
    });

    assert.equal(exactPersonIdentifiersMatch(slackMention, slackAuthor), true);
    assert.equal(exactPersonIdentifiersMatch(slackMention, telegramAuthor), false);
});

void test('a display name alone is never an exact person identifier', () => {
    const payload = personPayloadIdentifierTokens({
        key: 'alex',
        fullName: 'Alex',
        aliases: ['Alex'],
        summary: 'First Alex.',
        tags: [],
    });
    const author = authorIdentifierTokens({
        platform: 'slack',
        externalId: 'U999999',
    });
    assert.equal(exactPersonIdentifiersMatch(payload, author), false);
});

void test('an exact person link requires a shared identifier and same-author evidence', () => {
    const linked = resolveTrustedPersonLink(person({
        personLink: {
            subjectRef: 'subject:a1',
            basis: 'exact_identifier',
            identifier: '@irina',
        },
    }), registry);
    assert.deepEqual(linked, {
        canonicalUserId: 'user-irina',
        basis: 'exact_identifier',
    });

    assert.equal(resolveTrustedPersonLink(person({
        personLink: {
            subjectRef: 'subject:a1',
            basis: 'exact_identifier',
            identifier: '@alex',
        },
    }), registry), null);
    assert.equal(resolveTrustedPersonLink(person({
        evidenceRefs: [],
        personLink: {
            subjectRef: 'subject:a1',
            basis: 'explicit_confirmation',
        },
    }), registry), null);
});

void test('explicit confirmation requires an exact engine-parsed identity command', () => {
    const candidate = person({
        personLink: {
            subjectRef: 'subject:a1',
            basis: 'explicit_confirmation',
            identifier: '@irina',
        },
    });
    assert.equal(resolveTrustedPersonLink(candidate, registry), null);
    const confirmedRegistry: MemoryEvidenceRegistry = {
        ...registry,
        entries: registry.entries.map((entry) => entry.kind !== 'message'
            ? entry
            : {
                ...entry,
                personIdentityConfirmation: {identifier: '@irina'},
            }),
    };
    assert.deepEqual(resolveTrustedPersonLink(candidate, confirmedRegistry), {
        canonicalUserId: 'user-irina',
        basis: 'explicit_confirmation',
    });
    const unlinkedRegistry: MemoryEvidenceRegistry = {
        ...registry,
        entries: registry.entries.map((entry) => entry.kind !== 'message'
            ? entry
            : {...entry, author: entry.author === undefined
                ? undefined
                : {...entry.author, canonicalUserId: undefined}}),
    };
    assert.equal(resolveTrustedPersonLink(person({
        personLink: {
            subjectRef: 'subject:a1',
            basis: 'explicit_confirmation',
            identifier: '@irina',
        },
    }), {
        ...unlinkedRegistry,
        entries: unlinkedRegistry.entries.map((entry) => entry.kind !== 'message'
            ? entry
            : {
                ...entry,
                personIdentityConfirmation: {identifier: '@irina'},
            }),
    }), null);
});

void test('the extraction prompt exposes only available trusted author identifiers', () => {
    const prompt = memoryCuratorExtractionPrompt(5, {
        version: 1,
        messages: [{
            role: 'user',
            content: 'Мой рабочий адрес irina@example.com.',
            evidenceRefs: ['source:m1'],
            truncated: false,
        }],
        originalBytes: Buffer.byteLength('Мой рабочий адрес irina@example.com.', 'utf8'),
        storedBytes: Buffer.byteLength('Мой рабочий адрес irina@example.com.', 'utf8'),
        truncated: false,
    }, registry);

    assert.match(
        prompt,
        /author=subject:a1 role=user handle="@irina" email="irina@example\.com"/u,
    );
    assert.match(prompt, /timezone="Europe\/Nicosia" session=1 message=1/u);
    assert.match(
        MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
        /Never calculate calendar-relative dates yourself.+exact cited source message's observedAt.+same message author's registered IANA timezone/u,
    );
    assert.doesNotMatch(prompt, /displayName=Alex/u);
});
