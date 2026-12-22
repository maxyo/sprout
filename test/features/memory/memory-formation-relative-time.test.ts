import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {z} from 'zod';
import type {MemoryEvidenceRegistry} from '../../../src/shared/contracts/memory-evidence';
import type {MemoryCandidate, MemoryCandidateBatch} from '../../../src/features/memory/memory-candidate';
import type {MemoryFormationSourceMaterial} from '../../../src/features/memory/formation/memory-formation-material';
import {resolveMemoryFormationCalendarDates} from '../../../src/features/memory/formation/memory-formation-relative-time';

void test('yesterday resolves from the exact cited author calendar across a UTC boundary', () => {
    const source = sourceFixture({
        content: 'Вчера задеплоили Atlas.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
    });
    const candidate = episode({
        occurredAt: '2026-09-01T12:00:00.000Z',
        timePrecision: 'exact',
        timeDescription: 'вчера',
    });

    const resolved = resolve(source, {candidates: [candidate]});

    assert.deepEqual(resolved.candidates[0]?.data, {
        title: 'Atlas deploy',
        summary: 'Вчера задеплоили Atlas.',
        timeDescription: 'вчера',
        occurredAt: '2026-09-02T09:00:00.000Z',
        timePrecision: 'day',
    });
    assert.strictEqual(resolved.candidates[0]?.relations, candidate.relations);
    assert.strictEqual(resolved.candidates[0]?.evidenceRefs, candidate.evidenceRefs);
});

void test('today, yesterday and tomorrow use local noon even across a DST transition', () => {
    const cases = [
        {anchor: 'yesterday', expected: '2026-03-07T17:00:00.000Z'},
        {anchor: 'today', expected: '2026-03-08T16:00:00.000Z'},
        {anchor: 'tomorrow', expected: '2026-03-09T16:00:00.000Z'},
    ] as const;
    for (const item of cases) {
        const source = sourceFixture({
            content: `${item.anchor} Atlas changes.`,
            observedAt: '2026-03-08T05:30:00.000Z',
            timezone: 'America/New_York',
        });
        const resolved = resolve(source, {candidates: [episode({
            timeDescription: item.anchor,
        })]});
        assert.equal(resolved.candidates[0]?.data.occurredAt, item.expected, item.anchor);
        assert.equal(resolved.candidates[0]?.data.timePrecision, 'day', item.anchor);
    }
});

void test('weekday rules are explicit for completed Episodes and scheduled Facts', () => {
    const cases: readonly Readonly<{
        entity: 'Episode' | 'Fact';
        sourceText: string;
        anchor: string;
        expected: string;
    }>[] = [
        {
            entity: 'Episode',
            sourceText: 'On Wednesday Atlas deployed.',
            anchor: 'on Wednesday',
            expected: '2026-09-02T09:00:00.000Z',
        },
        {
            entity: 'Fact',
            sourceText: 'Atlas deploys on Wednesday.',
            anchor: 'on Wednesday',
            expected: '2026-09-09T09:00:00.000Z',
        },
        {
            entity: 'Fact',
            sourceText: 'В эту среду выкатываем Atlas.',
            anchor: 'в эту среду',
            expected: '2026-09-09T09:00:00.000Z',
        },
        {
            entity: 'Episode',
            sourceText: 'В прошлую среду выкатили Atlas.',
            anchor: 'в прошлую среду',
            expected: '2026-09-02T09:00:00.000Z',
        },
    ];
    for (const item of cases) {
        const source = sourceFixture({
            content: item.sourceText,
            observedAt: '2026-09-06T22:30:00.000Z',
            timezone: 'Europe/Moscow',
        });
        const candidate = item.entity === 'Episode'
            ? episode({timeDescription: item.anchor})
            : fact({relativeAnchor: item.anchor});
        const resolved = resolve(source, {candidates: [candidate]});
        assert.equal(
            resolved.candidates[0]?.data[item.entity === 'Episode' ? 'occurredAt' : 'validAt'],
            item.expected,
            `${item.entity} ${item.anchor}`,
        );
        if (item.entity === 'Fact') {
            assert.equal('relativeAnchor' in (resolved.candidates[0]?.data ?? {}), false);
        }
    }
});

void test('missing trusted metadata keeps an explicit anchor unresolved and removes model dates', () => {
    const incomplete = [
        sourceFixture({content: 'Yesterday Atlas deployed.', timezone: 'Europe/Moscow'}),
        sourceFixture({
            content: 'Yesterday Atlas deployed.',
            observedAt: '2026-09-02T21:30:00.000Z',
        }),
        sourceFixture({
            content: 'Yesterday Atlas deployed.',
            observedAt: '2026-09-02T21:30:00.000Z',
            timezone: 'Europe/Moscow',
            canonicalUserId: null,
        }),
        sourceFixture({
            content: 'Yesterday Atlas deployed.',
            observedAt: '2026-09-02T21:30:00.000Z',
            timezone: 'Europe/Moscow',
            truncated: true,
        }),
        sourceFixture({
            content: 'Yesterday Atlas deployed.',
            observedAt: '2026-09-02T21:30:00.000Z',
            timezone: 'Europe/Moscow',
            digest: `sha256:${'0'.repeat(64)}`,
        }),
    ];
    for (const source of incomplete) {
        const resolved = resolve(source, {candidates: [episode({
            timeDescription: 'yesterday',
            occurredAt: '2026-09-01T12:00:00.000Z',
            timePrecision: 'exact',
        })]});
        const data = resolved.candidates[0]?.data ?? {};
        assert.equal(data.timeDescription, 'yesterday');
        assert.equal('occurredAt' in data, false);
        assert.equal('timePrecision' in data, false);
    }
});

void test('a candidate never borrows another cited author timezone', () => {
    const alice = sourceFixture({
        ref: 'source:m1',
        authorRef: 'subject:a1',
        canonicalUserId: 'alice',
        content: 'Вчера задеплоили Atlas.',
        observedAt: '2026-09-03T01:00:00.000Z',
        timezone: 'Europe/Moscow',
    });
    const bob = sourceFixture({
        ref: 'source:m2',
        authorRef: 'subject:a2',
        canonicalUserId: 'bob',
        content: 'Вчера задеплоили Borealis.',
        observedAt: '2026-09-03T01:00:00.000Z',
        timezone: 'America/Los_Angeles',
    });
    const combined = combineSources(alice, bob);
    const ambiguous = episode({timeDescription: 'вчера'}, ['source:m1', 'source:m2']);
    const bobOnly = episode({timeDescription: 'вчера'}, ['source:m2']);

    const resolved = resolve(combined, {candidates: [ambiguous, bobOnly]});

    assert.equal(resolved.candidates[0]?.data.occurredAt, undefined);
    assert.equal(resolved.candidates[0]?.data.timeDescription, 'вчера');
    assert.equal(resolved.candidates[1]?.data.occurredAt, '2026-09-01T19:00:00.000Z');
});

void test('assistant evidence and unsupported calendar context never provide a fallback calendar', () => {
    const assistant = sourceFixture({
        content: 'Yesterday Atlas deployed.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
        role: 'assistant',
    });
    const recurring = sourceFixture({
        content: 'Atlas deploys every Monday.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
    });
    const timed = sourceFixture({
        content: 'Yesterday at 10:30 Atlas deployed.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
    });
    for (const source of [assistant, recurring, timed]) {
        const resolved = resolve(source, {candidates: [episode({
            timeDescription: source === recurring ? 'Monday' : 'yesterday',
            occurredAt: '2026-09-01T12:00:00.000Z',
            timePrecision: 'exact',
        })]});
        assert.equal(resolved.candidates[0]?.data.occurredAt, undefined);
    }
});

void test('a ready ISO cannot bypass a uniquely relative source without the unresolved field', () => {
    const source = sourceFixture({
        content: 'Yesterday Atlas deployed.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
    });

    assert.throws(
        () => resolve(source, {candidates: [episode({
            occurredAt: '2026-09-01T12:00:00.000Z',
            timePrecision: 'day',
        })]}),
        (error: unknown) => error instanceof z.ZodError
            && error.issues[0]?.path.join('.') === 'candidates.0.data.timeDescription',
    );
    assert.throws(
        () => resolve(source, {candidates: [fact({
            validAt: '2026-09-01T12:00:00.000Z',
        })]}),
        (error: unknown) => error instanceof z.ZodError
            && error.issues[0]?.path.join('.') === 'candidates.0.data.relativeAnchor',
    );
});

void test('an absolute source date and unrelated entities pass through unchanged', () => {
    const source = sourceFixture({
        content: 'Atlas deployed on 2026-09-02.',
        observedAt: '2026-09-02T21:30:00.000Z',
        timezone: 'Europe/Moscow',
    });
    const absolute = episode({occurredAt: '2026-09-02T09:00:00.000Z', timePrecision: 'day'});
    const project: MemoryCandidate = {
        ref: 'project-1',
        entity: 'Project',
        data: {key: 'atlas', name: 'Atlas'},
        relations: [],
        evidenceRefs: ['source:m1'],
    };
    const batch: MemoryCandidateBatch = {candidates: [absolute, project]};

    assert.strictEqual(resolve(source, batch), batch);
});

type SourceFixture = Readonly<{
    sourceMaterial: MemoryFormationSourceMaterial;
    evidenceRegistry: MemoryEvidenceRegistry;
}>;

function sourceFixture(options: Readonly<{
    content: string;
    ref?: `source:m${number}`;
    authorRef?: `subject:a${number}`;
    canonicalUserId?: string | null;
    observedAt?: string;
    timezone?: string;
    role?: 'user' | 'assistant';
    truncated?: boolean;
    digest?: string;
}>): SourceFixture {
    const ref = options.ref ?? 'source:m1';
    const authorRef = options.authorRef ?? 'subject:a1';
    const role = options.role ?? 'user';
    const bytes = Buffer.byteLength(options.content, 'utf8');
    const canonicalUserId = options.canonicalUserId === undefined
        ? 'user-1'
        : options.canonicalUserId;
    return {
        sourceMaterial: {
            version: 1,
            messages: [{
                role,
                content: options.content,
                evidenceRefs: [ref],
                truncated: options.truncated ?? false,
            }],
            originalBytes: bytes,
            storedBytes: bytes,
            truncated: options.truncated ?? false,
        },
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref,
                sourceType: 'slack',
                sessionId: 'session-1',
                messageId: `message-${ref}`,
                sessionNumber: 1,
                messageNumber: Number(ref.slice('source:m'.length)),
                role,
                ...(options.observedAt === undefined ? {} : {observedAt: options.observedAt}),
                contentDigest: options.digest ?? digest(options.content),
                author: {
                    ref: authorRef,
                    platform: 'slack',
                    externalId: `external-${authorRef}`,
                    ...(canonicalUserId === null ? {} : {canonicalUserId}),
                    ...(options.timezone === undefined ? {} : {timezone: options.timezone}),
                },
            }],
        },
    };
}

function combineSources(...sources: readonly SourceFixture[]): SourceFixture {
    const messages = sources.flatMap(({sourceMaterial}) => sourceMaterial.messages);
    const bytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    return {
        sourceMaterial: {
            version: 1,
            messages,
            originalBytes: bytes,
            storedBytes: bytes,
            truncated: false,
        },
        evidenceRegistry: {
            version: 1,
            entries: sources.flatMap(({evidenceRegistry}) => evidenceRegistry.entries),
        },
    };
}

function episode(
    temporal: Readonly<Record<string, unknown>>,
    evidenceRefs: readonly string[] = ['source:m1'],
): MemoryCandidate {
    return {
        ref: 'episode-1',
        entity: 'Episode',
        data: {
            title: 'Atlas deploy',
            summary: 'Вчера задеплоили Atlas.',
            ...temporal,
        },
        relations: [],
        evidenceRefs,
    };
}

function fact(
    temporal: Readonly<Record<string, unknown>>,
    evidenceRefs: readonly string[] = ['source:m1'],
): MemoryCandidate {
    return {
        ref: 'fact-1',
        entity: 'Fact',
        data: {statement: 'Atlas deploy time.', ...temporal},
        attribute: 'deploy-time',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs,
    };
}

function resolve(source: SourceFixture, batch: MemoryCandidateBatch): MemoryCandidateBatch {
    return resolveMemoryFormationCalendarDates({batch, ...source});
}

function digest(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
