import assert from 'node:assert/strict';
import {test} from 'node:test';
import {outlineMermaid, type MermaidOutline} from '../src/domain';
import {GOOD_DIAGRAMS} from './task-analysis-fixtures';

function codes(outline: MermaidOutline): string[] {
    return outline.styleViolations.map(({code}) => code);
}

void test('flowchart outline captures nodes, shapes, classes, groups and labelled edges', () => {
    const outline = outlineMermaid(GOOD_DIAGRAMS.component.mermaid);
    assert.equal(outline.dialect, 'flowchart');
    assert.deepEqual(outline.styleViolations, []);
    assert.deepEqual(outline.structureErrors, []);
    assert.deepEqual(outline.nodes.map(({id, shape, classes, group}) => ({id, shape, classes, group})), [
        {id: 'billing_service', shape: 'rect', classes: ['changed'], group: 'billing_repo'},
        {id: 'dedup_worker', shape: 'rect', classes: ['added'], group: 'billing_repo'},
        {id: 'invoices_db', shape: 'cylinder', classes: [], group: null},
        {id: 'gateway', shape: 'rect', classes: ['external'], group: null},
    ]);
    assert.deepEqual(outline.edges, [
        {from: 'gateway', to: 'billing_service', label: 'вебхук'},
        {from: 'billing_service', to: 'dedup_worker', label: 'событие'},
        {from: 'dedup_worker', to: 'invoices_db', label: 'upsert'},
    ]);
    assert.deepEqual(outline.groups, [{id: 'billing_repo', label: 'group/billing', parent: null}]);
    assert.deepEqual(outline.classDefs, ['added', 'changed', 'removed', 'external']);
});

void test('flowchart outline expands chains and ampersands and recognises stadium and decision nodes', () => {
    const outline = outlineMermaid([
        'flowchart TD',
        '  a(["Старт"])',
        '  b{"Решение?"}',
        '  c["Шаг"]',
        '  d["Шаг 2"]',
        '  a --> b -->|"Да"| c & d',
        '  c -.-> d',
        '  d == "дальше" ==> a',
    ].join('\n'));
    assert.deepEqual(outline.styleViolations, []);
    assert.deepEqual(outline.nodes.map(({shape}) => shape), ['stadium', 'decision', 'rect', 'rect']);
    assert.deepEqual(outline.edges, [
        {from: 'a', to: 'b', label: null},
        {from: 'b', to: 'c', label: 'Да'},
        {from: 'b', to: 'd', label: 'Да'},
        {from: 'c', to: 'd', label: null},
        {from: 'd', to: 'a', label: 'дальше'},
    ]);
});

void test('flowchart outline reports style violations', () => {
    const outline = outlineMermaid([
        '%%{init: {"theme": "dark"}}%%',
        'flowchart LR',
        '  a[Без кавычек]',
        '  b["<b>HTML</b>"]',
        '  Bad["Id"]',
        '  c["Очень длинная подпись, которая явно превышает лимит"]',
        '  a --> x["Inline"]',
        '  a --> ghost',
        '  click a "https://example.com"',
        '  a ~~> b',
        '  subgraph s["Open"]',
    ].join('\n'));
    assert.deepEqual(new Set(codes(outline)), new Set([
        'init_directive',
        'unquoted_label',
        'html_label',
        'invalid_id',
        'label_too_long',
        'inline_declaration',
        'undeclared_id',
        'click',
        'unparsed_line',
    ]));
    assert.match(outline.structureErrors.join(), /not closed/);
});

void test('sequence outline captures participants, messages and block balance', () => {
    const outline = outlineMermaid(GOOD_DIAGRAMS.sequence.mermaid);
    assert.equal(outline.dialect, 'sequenceDiagram');
    assert.deepEqual(outline.styleViolations, []);
    assert.deepEqual(outline.structureErrors, []);
    assert.deepEqual(outline.nodes.map(({id, label}) => [id, label]), [
        ['gateway', 'Платёжный шлюз'],
        ['billing', 'billing-service'],
        ['worker', 'dedup-worker'],
    ]);
    assert.equal(outline.edges.length, 4);
    assert.deepEqual(outline.edges[1], {from: 'billing', to: 'worker', label: 'enqueue(eventId)'});

    const broken = outlineMermaid([
        'sequenceDiagram',
        '  participant a as A',
        '  a->>b: call',
        '  else orphan',
        '  loop retry',
        '    a->>a: again',
    ].join('\n'));
    assert.deepEqual(codes(broken), ['undeclared_id']);
    assert.equal(broken.structureErrors.length, 2);
});

void test('state outline captures states, start and final transitions and flags composites', () => {
    const outline = outlineMermaid(GOOD_DIAGRAMS.state.mermaid);
    assert.equal(outline.dialect, 'stateDiagram-v2');
    assert.deepEqual(outline.styleViolations, []);
    assert.deepEqual(outline.nodes.map(({id}) => id), ['received', 'processed', 'rejected']);
    assert.deepEqual(outline.edges[0], {from: '[*]', to: 'received', label: null});
    assert.deepEqual(outline.edges[1], {from: 'received', to: 'processed', label: 'вебхук обработан'});

    const composite = outlineMermaid(['stateDiagram-v2', '  state outer {', '  }', '  a --> b'].join('\n'));
    assert.deepEqual(new Set(codes(composite)), new Set(['unsupported_construct', 'undeclared_id']));
});

void test('er and class outlines capture entities with aliases and relations', () => {
    const er = outlineMermaid(GOOD_DIAGRAMS.data.mermaid);
    assert.equal(er.dialect, 'erDiagram');
    assert.deepEqual(er.styleViolations, []);
    assert.deepEqual(er.nodes.map(({id, label}) => [id, label]), [
        ['invoice', 'Invoice (изменена)'],
        ['webhook_event', 'WebhookEvent (новая)'],
    ]);
    assert.deepEqual(er.edges, [{from: 'webhook_event', to: 'invoice', label: 'создаёт'}]);

    const classes = outlineMermaid([
        'classDiagram',
        '  class order["Order (изменена)"] {',
        '    +string status',
        '  }',
        '  class line["OrderLine"]',
        '  order "1" --> "*" line : contains',
        '  line : +int quantity',
    ].join('\n'));
    assert.equal(classes.dialect, 'classDiagram');
    assert.deepEqual(classes.styleViolations, []);
    assert.deepEqual(classes.edges, [{from: 'order', to: 'line', label: 'contains'}]);
});

void test('unsupported headers produce no dialect', () => {
    const outline = outlineMermaid('gantt\n  title Plan');
    assert.equal(outline.dialect, null);
    assert.equal(outline.structureErrors.length, 1);
    assert.equal(outlineMermaid('C4Context').dialect, null);
});
