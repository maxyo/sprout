import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    EMPTY_MEMORY_ENTRY_SYSTEM,
    type MemorySearchHit,
} from '../../../../src/features/memory/memory.contracts';
import {
    renderMemoryContext,
    renderMemoryContextWithReferences,
    resolveMemoryContextBudget,
} from '../../../../src/features/memory/retrieval/memory-context-render';

function hit(overrides: Partial<MemorySearchHit> = {}): MemorySearchHit {
    return {
        entity: 'Note',
        id: 'n1',
        version: 1,
        system: EMPTY_MEMORY_ENTRY_SYSTEM,
        data: {title: 'WAL mode', body: 'Memory opens its database with WAL journaling.'},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        score: 0.75,
        ...overrides,
    };
}

void test('an empty recall renders a sentence, not an empty JSON shell', () => {
    assert.equal(
        renderMemoryContext({hits: [], relations: [], maxBytes: 12_000}),
        'No memory entries matched.',
    );
});

void test('a hit renders its identity, score and payload as plain lines', () => {
    const rendered = renderMemoryContext({hits: [hit()], maxBytes: 12_000});
    assert.equal(rendered, [
        '- Note n1 score=0.750 updated=2026-01-02T00:00:00.000Z',
        '  title: WAL mode',
        '  body: Memory opens its database with WAL journaling.',
    ].join('\n'));
});

void test('a resolved scalar is visible beside an incremental source statement', () => {
    const rendered = renderMemoryContext({
        hits: [hit({
            entity: 'Fact',
            system: {
                ...EMPTY_MEMORY_ENTRY_SYSTEM,
                normalizedScalar: {value: 18, unit: 'count'},
            },
            data: {statement: 'Появилось ещё 3 flaky tests.'},
        })],
        maxBytes: 12_000,
    });
    assert.match(rendered, /normalizedScalar=18 count/u);
    assert.match(rendered, /Появилось ещё 3 flaky tests/u);
});

void test('the text form is materially smaller than the JSON it replaced', () => {
    const hits = [hit(), hit({id: 'n2'})];
    const rendered = renderMemoryContext({hits, maxBytes: 12_000});
    const asJson = JSON.stringify({hits, relations: []});
    assert.ok(
        Buffer.byteLength(rendered) * 2 < Buffer.byteLength(asJson),
        `text ${Buffer.byteLength(rendered)} vs json ${Buffer.byteLength(asJson)}`,
    );
});

void test('relations render as one directional line each', () => {
    const rendered = renderMemoryContext({
        hits: [],
        relations: [{
            source: {entity: 'Note', id: 'n1'},
            relation: 'relatesTo',
            direction: 'out',
            node: {
                entity: 'Note',
                id: 'n2',
                version: 1,
                system: EMPTY_MEMORY_ENTRY_SYSTEM,
                data: {title: 'Neighbour'},
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
            },
        }],
        maxBytes: 12_000,
    });
    assert.equal(rendered, [
        'relations:',
        '- Note n1 ->relatesTo-> Note n2: title=Neighbour',
    ].join('\n'));
});

void test('lifecycle warnings render without any related entry details', () => {
    const rendered = renderMemoryContext({
        hits: [],
        lifecycleMarkers: [{
            entry: {entity: 'Fact', id: 'fact-128'},
            state: 'superseded',
        }],
        maxBytes: 12_000,
    });
    assert.equal(rendered, [
        'lifecycle warnings (related entry details redacted):',
        '- Fact fact-128 state=superseded',
    ].join('\n'));
});

void test('the budget is respected and what is cut is reported', () => {
    const hits = Array.from({length: 40}, (_, index) => hit({id: `n${index}`}));
    const rendered = renderMemoryContext({hits, maxBytes: 400});
    assert.ok(Buffer.byteLength(rendered) <= 400, `rendered ${Buffer.byteLength(rendered)} bytes`);
    assert.match(rendered, /entries omitted\.$/u);
    // Filling is greedy by rank, so the head of the list is what survives.
    assert.ok(rendered.startsWith('- Note n0 '));
});

void test('the omitted footer is reserved up front, so truncation is never silent', () => {
    const hits = Array.from({length: 40}, (_, index) => hit({id: `n${index}`}));
    // Small enough that a naive implementation would spend the whole budget on
    // entries and then have no room left to say anything was dropped.
    const rendered = renderMemoryContext({hits, maxBytes: 160});
    assert.ok(Buffer.byteLength(rendered) <= 160);
    assert.match(rendered, /omitted\./u);
});

void test('a budget too small for even one entry still says how much was dropped', () => {
    const rendered = renderMemoryContext({hits: [hit(), hit({id: 'n2'})], maxBytes: 40});
    assert.ok(Buffer.byteLength(rendered) <= 40);
    assert.match(rendered, /2 more entries omitted/u);
});

void test('the digest may claim only a quarter of the tool result budget', () => {
    assert.equal(resolveMemoryContextBudget(12_000, 200_000), 12_000);
    // The clamp is what stops the digest alone from blowing the tool result cap.
    assert.equal(resolveMemoryContextBudget(12_000, 20_000), 5_000);
    assert.equal(resolveMemoryContextBudget(12_000, 0), 0);
});


void test('renderer lineage includes only retained blocks with exact relation endpoints and readable lifecycle markers', () => {
    const request = {hits:[hit()],relations:[{source:{entity:'Note',id:'n1'},relation:'relatesTo',direction:'out' as const,node:hit({id:'n2'})}],
        lifecycleMarkers:[{entry:{entity:'Note',id:'retired'},state:'superseded' as const}],maxBytes:12_000};
    const complete = renderMemoryContextWithReferences(request);
    assert.equal(complete.text,renderMemoryContext(request));
    assert.deepEqual(complete.references,[{entity:'Note',id:'retired'},{entity:'Note',id:'n1'},{entity:'Note',id:'n2'}]);
    const bounded = renderMemoryContextWithReferences({...request,maxBytes:115});
    assert.deepEqual(bounded.references,[{entity:'Note',id:'retired'}]);
    assert.doesNotMatch(bounded.text,/score=|relatesTo/u);
    for(let budget=0;budget<35;budget+=1) {
        const small = renderMemoryContextWithReferences({...request,maxBytes:budget});
        assert.ok(Buffer.byteLength(small.text)<=budget);
        assert.deepEqual(small.references,[]);
        assert.ok(Buffer.byteLength(renderMemoryContext({hits:[],maxBytes:budget}))<=budget);
    }
});
