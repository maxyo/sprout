import assert from 'node:assert/strict';
import {clampValidTo} from '../../../src/features/memory/memory-dimensions';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {test} from 'node:test';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryStoreNode} from '../../../src/features/memory/memory-store.types';
import {
    compareContradictionRank,
    compareDuplicateSurvivor,
    effectiveImportance,
    NEUTRAL_MEMORY_IMPORTANCE,
} from '../../../src/features/memory/retention/memory-retention-ranking';
import {
    jaccardSimilarity,
    memoryTextTokens,
    normalizeMemoryText,
} from '../../../src/features/memory/retention/memory-retention-similarity';
import {
    invalidateForRetention,
    isRetentionEligible,
    MEMORY_RETENTION_WRITABLE_PROPERTIES,
    MemoryRetentionProtectedEntryError,
} from '../../../src/features/memory/retention/memory-retention-writer';

const ELIGIBLE_NOTE = Object.freeze({
    name: 'Note',
    retention: Object.freeze({quarantine: 'eligible' as const}),
    review: null,
});
const PROTECTED_NOTE = Object.freeze({
    name: 'Note',
    retention: Object.freeze({quarantine: 'protected' as const}),
    review: null,
});
const REVIEWED_NOTE = Object.freeze({
    name: 'Note',
    retention: Object.freeze({quarantine: 'protected' as const}),
    review: Object.freeze({automaticFormation: 'confirmation_required' as const}),
});

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = Date.parse('2026-01-31T00:00:00.000Z');

function node(props: Readonly<Record<string, unknown>> = {}): MemoryStoreNode {
    const {id, updatedAt, createdAt, validFrom, ...rest} = props as Record<string, unknown>;
    return {
        id: typeof id === 'string' ? id : 'n1',
        kind: 'Note',
        meta: {
            version: 1,
            createdAt: typeof createdAt === 'string' ? createdAt : '2026-01-01T00:00:00.000Z',
            updatedAt: typeof updatedAt === 'string' ? updatedAt : '2026-01-01T00:00:00.000Z',
            ...(typeof validFrom === 'string' ? {validFrom} : {}),
        },
        ...rest,
    };
}

void test('effective importance is the stated claim faded by time since the entry was last used', () => {
    const halfLifeDays = 30;
    const fresh = node({
        [MEMORY_IMPORTANCE_PROPERTY]: 0.8,
        [MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(NOW).toISOString(),
    });
    const stale = node({
        [MEMORY_IMPORTANCE_PROPERTY]: 0.8,
        [MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(NOW - 30 * DAY_MS).toISOString(),
    });

    assert.equal(effectiveImportance(fresh, NOW, halfLifeDays), 0.8);
    // Exactly one half-life old, so exactly half the claim survives.
    assert.ok(Math.abs(effectiveImportance(stale, NOW, halfLifeDays) - 0.4) < 1e-9);
});

void test('an entry whose writer claimed no importance decays from neutral, not from zero', () => {
    const unclaimed = node({[MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(NOW).toISOString()});
    assert.equal(effectiveImportance(unclaimed, NOW, 30), NEUTRAL_MEMORY_IMPORTANCE);
});

void test('a recall resets the decay clock, so a used entry outranks an equally old unused one', () => {
    const written = '2025-06-01T00:00:00.000Z';
    const used = node({
        id: 'used',
        updatedAt: written,
        [MEMORY_IMPORTANCE_PROPERTY]: 0.5,
        [MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(NOW - DAY_MS).toISOString(),
    });
    const forgotten = node({id: 'forgotten', updatedAt: written, [MEMORY_IMPORTANCE_PROPERTY]: 0.5});

    assert.ok(effectiveImportance(used, NOW, 30) > effectiveImportance(forgotten, NOW, 30));
});

void test('maintenance writes do not refresh the semantic evidence clock', () => {
    const maintained = node({
        updatedAt: new Date(NOW).toISOString(),
        [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: new Date(NOW - 30 * DAY_MS).toISOString(),
        [MEMORY_IMPORTANCE_PROPERTY]: 0.8,
    });

    assert.ok(Math.abs(effectiveImportance(maintained, NOW, 30) - 0.4) < 1e-9);
});

void test('contradiction ranking prefers trust tier, then confidence, then source kind, then recency', () => {
    const base = {[MEMORY_TRUST_TIER_PROPERTY]: 'asserted', [MEMORY_CONFIDENCE_PROPERTY]: 0.5};
    assert.ok(compareContradictionRank(
        node({...base, [MEMORY_TRUST_TIER_PROPERTY]: 'verified'}),
        node(base),
    ) > 0);
    assert.ok(compareContradictionRank(
        node({...base, [MEMORY_CONFIDENCE_PROPERTY]: 0.9}),
        node(base),
    ) > 0);
    assert.ok(compareContradictionRank(
        node({...base, [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow'}),
        node({...base, [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'}),
    ) > 0);
    assert.ok(compareContradictionRank(
        node({...base, [MEMORY_OBSERVED_AT_PROPERTY]: '2026-01-20T00:00:00.000Z'}),
        node({...base, [MEMORY_OBSERVED_AT_PROPERTY]: '2026-01-10T00:00:00.000Z'}),
    ) > 0);
});

void test('an unstated confidence ranks below a stated zero, because a claim beats no claim', () => {
    const stated = node({[MEMORY_CONFIDENCE_PROPERTY]: 0});
    const unstated = node({});
    assert.ok(compareContradictionRank(stated, unstated) > 0);
});

void test('contradiction ranking returns a tie rather than falling through to an id', () => {
    const left = node({id: 'aaa', [MEMORY_TRUST_TIER_PROPERTY]: 'asserted'});
    const right = node({id: 'zzz', [MEMORY_TRUST_TIER_PROPERTY]: 'asserted'});
    assert.equal(compareContradictionRank(left, right), 0);
    assert.equal(compareContradictionRank(right, left), 0);
});

void test('maintenance updatedAt cannot make an older contradiction win', () => {
    const oldButMaintained = node({
        id: 'old',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2026-12-31T00:00:00.000Z',
    });
    const newerClaim = node({
        id: 'new',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    });

    assert.ok(compareContradictionRank(newerClaim, oldButMaintained) > 0);
});

void test('duplicate survivor selection always decides, and prefers the used copy of a tie', () => {
    const left = node({id: 'aaa', [MEMORY_ACCESS_COUNT_PROPERTY]: 4});
    const right = node({id: 'zzz'});
    assert.ok(compareDuplicateSurvivor(left, right, NOW, 90) > 0);
    assert.ok(compareDuplicateSurvivor(right, left, NOW, 90) < 0);
    // Total order: two rows that differ only by id still have a winner.
    const twinA = node({id: 'aaa'});
    const twinB = node({id: 'zzz'});
    assert.notEqual(compareDuplicateSurvivor(twinA, twinB, NOW, 90), 0);
});

void test('normalization folds case, punctuation and the Russian yo the FTS tokenizer never folds', () => {
    assert.equal(normalizeMemoryText('Учёт, Расходов!'), 'учет расходов');
    assert.equal(normalizeMemoryText('Учет расходов'), 'учет расходов');
    assert.deepEqual([...memoryTextTokens('  Build   the CACHE. ')], ['build', 'the', 'cache']);
    assert.deepEqual([...memoryTextTokens('   ')], []);
});

void test('jaccard similarity treats an empty side as unknown rather than as identical', () => {
    assert.equal(jaccardSimilarity(new Set(), new Set()), 0);
    assert.equal(jaccardSimilarity(new Set(['a']), new Set()), 0);
    assert.equal(jaccardSimilarity(new Set(['a', 'b']), new Set(['a', 'b'])), 1);
    assert.equal(jaccardSimilarity(new Set(['a', 'b']), new Set(['b', 'c'])), 1 / 3);
});

void test('retention refuses to write anything an entry could be widened or edited with', async () => {
    const touched: string[] = [];
    const candidate = node({id: 'n1', [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow'});
    const collections = {
        nodes: {
            Note: {
                getById: () => Promise.resolve(candidate),
                update: (id: string, props: Readonly<Record<string, unknown>>) => {
                    touched.push(...Object.keys(props));
                    return Promise.resolve(node({id}));
                },
            },
        },
        edges: {},
    };
    const store = {
        ...collections,
        transaction: (run: (transaction: typeof collections) => Promise<unknown>) => run(collections),
    } as never;

    await invalidateForRetention({
        store,
        entity: ELIGIBLE_NOTE,
        node: candidate,
        pass: 'dedup',
        reason: 'retention:test',
        supersededBy: 'n2',
        now: new Date(NOW),
    });

    assert.deepEqual(
        touched.filter((key) => !MEMORY_RETENTION_WRITABLE_PROPERTIES.includes(key)),
        [],
    );
    assert.deepEqual([...MEMORY_RETENTION_WRITABLE_PROPERTIES].sort(), [
        'sproutInvalidatedReason',
        'sproutSupersededBy',
    ]);
});

void test('retention does not apply a decision to a newer row revision', async () => {
    const scanned = node({id: 'n1', [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'});
    const replaced = node({
        id: 'n1',
        updatedAt: '2026-01-02T00:00:00.000Z',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
    });
    let writes = 0;
    const collections = {
        nodes: {
            Note: {
                getById: () => Promise.resolve(replaced),
                update: () => {
                    writes += 1;
                    return Promise.resolve(replaced);
                },
            },
        },
        edges: {},
    };
    const store = {
        ...collections,
        transaction: (run: (transaction: typeof collections) => Promise<unknown>) => run(collections),
    } as never;

    const retired = await invalidateForRetention({
        store,
        entity: ELIGIBLE_NOTE,
        node: scanned,
        pass: 'quarantine',
        reason: 'retention:test',
        now: new Date(NOW),
    });

    assert.equal(retired, false);
    assert.equal(writes, 0);
});

void test('an entry a person asked to remember is refused at the write itself', async () => {
    const explicit = node({id: 'n1', [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit'});
    const explicitLive = node({
        id: 'n2',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
        [MEMORY_VOLATILITY_PROPERTY]: 'live',
    });
    assert.equal(isRetentionEligible(ELIGIBLE_NOTE, explicit, 'live_observation_ttl'), false);
    assert.equal(isRetentionEligible(ELIGIBLE_NOTE, explicitLive, 'live_observation_ttl'), true);
    assert.equal(isRetentionEligible(ELIGIBLE_NOTE, explicitLive, 'dedup'), false);
    assert.equal(isRetentionEligible(ELIGIBLE_NOTE, explicitLive, 'contradiction'), false);
    assert.equal(
        isRetentionEligible(
            ELIGIBLE_NOTE,
            node({[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'}),
            'dedup',
        ),
        true,
    );
    // No sourceKind at all is a legacy row, not a protected one.
    assert.equal(isRetentionEligible(ELIGIBLE_NOTE, node({}), 'dedup'), true);

    await assert.rejects(
        invalidateForRetention({
            store: {nodes: {Note: {update: () => assert.fail('must not write')}}} as never,
            entity: ELIGIBLE_NOTE,
            node: explicit,
            pass: 'dedup',
            reason: 'retention:test',
            now: new Date(NOW),
        }),
        MemoryRetentionProtectedEntryError,
    );
});

void test('a descriptor-protected entity is refused by quarantine at the write itself', async () => {
    const automatic = node({id: 'n1', [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'});
    assert.equal(isRetentionEligible(PROTECTED_NOTE, automatic, 'quarantine'), false);
    assert.equal(isRetentionEligible(PROTECTED_NOTE, automatic, 'dedup'), true);

    await assert.rejects(
        invalidateForRetention({
            store: {nodes: {Note: {update: () => assert.fail('must not write')}}} as never,
            entity: PROTECTED_NOTE,
            node: automatic,
            pass: 'quarantine',
            reason: 'retention:test',
            now: new Date(NOW),
        }),
        MemoryRetentionProtectedEntryError,
    );
});

void test('review-gated entries are never retired by heuristic contradiction or dedup passes', () => {
    const proposed = node({
        id: 'proposed',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
        [MEMORY_REVIEW_STATE_PROPERTY]: 'proposed',
    });
    const active = node({
        id: 'active',
        [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
        [MEMORY_REVIEW_STATE_PROPERTY]: 'active',
    });
    for (const candidate of [proposed, active]) {
        assert.equal(isRetentionEligible(REVIEWED_NOTE, candidate, 'contradiction'), false);
        assert.equal(isRetentionEligible(REVIEWED_NOTE, candidate, 'dedup'), false);
    }
});

void test('the validity end is clamped so a clock-skewed row cannot invert its window', () => {
    assert.equal(clampValidTo('2026-01-01T00:00:00.000Z', undefined), '2026-01-01T00:00:00.000Z');
    assert.equal(
        clampValidTo('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
        '2026-02-01T00:00:00.000Z',
    );
    assert.equal(
        clampValidTo('2026-03-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
        '2026-03-01T00:00:00.000Z',
    );
});

/**
 * A background pass that could call a model would make every unattended tick a
 * variable-cost, variable-outcome operation on data nobody is watching, and
 * would put a network call on the SQLite writer's critical path. The rule is
 * enforced structurally — retention imports nothing that can reach a provider —
 * so this scan is the guard rather than a unit assertion nobody would notice
 * going stale.
 */
void test('nothing under the retention directory can reach an LLM', () => {
    const root = resolve(__dirname, '../../../src/features/memory/retention');
    const files = readdirSync(root).filter((name) => name.endsWith('.ts'));
    assert.ok(files.length >= 5, 'the retention directory scan found almost nothing');
    const forbidden = /from '[^']*(llm|anthropic|openai|embedding|curator|formation)[^']*'/iu;
    for (const file of files) {
        const text = readFileSync(join(root, file), 'utf8');
        const offending = text
            .split('\n')
            .filter((line) => line.startsWith('import') || line.includes('} from \''))
            .filter((line) => forbidden.test(line));
        assert.deepEqual(
            offending,
            [],
            `${relative(resolve(__dirname, '../../..'), join(root, file))} imports something that can reach a model.`,
        );
    }
});
