import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    TaskAnalysisDiagramCheckResult,
    TaskAnalysisDiagramDraft,
    TaskAnalysisDiagramKind,
    TaskAnalysisDiagramRequest,
} from '../src/contracts';
import {
    TASK_ANALYSIS_DIAGRAM_KINDS,
    checkTaskAnalysisDiagram,
    planTaskAnalysisDiagrams,
} from '../src/domain';
import {GOOD_DIAGRAMS, RICH_PROPOSAL, maximalDraft, richAnalysisDraft} from './task-analysis-fixtures';

const PLAN = planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL);
const KIND_IDS: Readonly<Record<TaskAnalysisDiagramKind, string>> = {
    context: 'context-overview',
    component: 'component-option-0',
    sequence: 'sequence-option-0',
    state: 'state-option-0',
    data: 'data-option-0',
    flow: 'flow-overview',
    rollout: 'rollout-overview',
};

function request(kind: TaskAnalysisDiagramKind): TaskAnalysisDiagramRequest {
    const found = PLAN.requests.find(({spec}) => spec.id === KIND_IDS[kind]);
    assert.ok(found, kind);
    return found;
}

function draft(kind: TaskAnalysisDiagramKind, overrides: Partial<TaskAnalysisDiagramDraft> = {}): TaskAnalysisDiagramDraft {
    return {title: `Схема ${kind}`, ...GOOD_DIAGRAMS[kind], notes: null, ...overrides};
}

function check(
    kind: TaskAnalysisDiagramKind,
    overrides: Partial<TaskAnalysisDiagramDraft> = {},
    syntax: {ok: boolean | null; error: string | null} = {ok: true, error: null},
): TaskAnalysisDiagramCheckResult {
    return checkTaskAnalysisDiagram({request: request(kind), draft: draft(kind, overrides), syntax});
}

function errorCodes(result: TaskAnalysisDiagramCheckResult): string[] {
    return result.errors.map(({code}) => code);
}

function replaceLine(kind: TaskAnalysisDiagramKind, from: string, to: string | null): string {
    const source = GOOD_DIAGRAMS[kind].mermaid;
    assert.ok(source.includes(from), from);
    return source.split('\n').flatMap((line) => line.trim() === from ? (to === null ? [] : [`  ${to}`]) : [line]).join('\n');
}

void test('every good fixture passes its kind checks', () => {
    for (const kind of TASK_ANALYSIS_DIAGRAM_KINDS) {
        const result = check(kind);
        assert.deepEqual(result.errors, [], kind);
        assert.equal(result.ok, true, kind);
        assert.equal(result.diagram.status, 'rendered');
        assert.equal(result.diagram.id, KIND_IDS[kind]);
        assert.deepEqual(result.diagram.warnings, []);
    }
});

void test('syntax verdicts drive status and errors', () => {
    const rejected = check('context', {}, {ok: false, error: 'Parse error on line 3'});
    assert.equal(rejected.ok, false);
    assert.deepEqual(errorCodes(rejected), ['syntax']);
    assert.equal(rejected.diagram.status, 'code_only');
    assert.match(rejected.errors[0].message, /Parse error on line 3/);
    assert.deepEqual(rejected.diagram.warnings, [], 'the page already explains a syntax failure');

    const unchecked = check('context', {}, {ok: null, error: null});
    assert.equal(unchecked.ok, true);
    assert.equal(unchecked.diagram.status, 'code_only');
    assert.match(unchecked.warnings.join(), /not checked/);
});

void test('general checks catch dialect, mapping, refs and style', () => {
    assert.deepEqual(errorCodes(check('state', {mermaid: GOOD_DIAGRAMS.flow.mermaid, elements: GOOD_DIAGRAMS.flow.elements})), ['dialect']);
    const mapping = check('context', {
        elements: [
            ...GOOD_DIAGRAMS.context.elements.slice(1),
            {id: 'ghost', label: 'Призрак', ref: 'component:billing-service', change: null},
        ],
    });
    assert.deepEqual(new Set(errorCodes(mapping)), new Set(['element_not_drawn', 'element_missing', 'unknown_ref', 'missing_coverage']));
    const style = check('context', {mermaid: `%%{init: {}}%%\n${GOOD_DIAGRAMS.context.mermaid}\n  click billing "https://x"`});
    assert.deepEqual(errorCodes(style), ['style_init_directive', 'style_click']);
});

void test('context requires every actor and external and the system exactly once', () => {
    const result = check('context', {
        mermaid: replaceLine('context', 'gateway -->|"Вебхуки оплаты"| billing', null)
            .replace('  gateway["Платёжный шлюз"]:::external\n', ''),
        elements: GOOD_DIAGRAMS.context.elements.filter(({id}) => id !== 'gateway'),
    });
    assert.deepEqual(errorCodes(result), ['missing_coverage']);
    assert.match(result.errors[0].message, /external:Payment gateway/);
    assert.match(result.errors[0].hint, /class external/);
});

void test('component requires change classes to match changes', () => {
    const result = check('component', {mermaid: replaceLine('component', 'class dedup_worker added', 'class dedup_worker changed')});
    assert.deepEqual(errorCodes(result), ['class_mismatch']);
    assert.match(result.errors[0].hint, /apply exactly class added/);

    const unmarked = check('component', {
        elements: GOOD_DIAGRAMS.component.elements.map((element) =>
            element.id === 'dedup_worker' ? {...element, change: null} : element),
    });
    assert.ok(errorCodes(unmarked).includes('change_mismatch'));

    const missing = check('component', {
        mermaid: GOOD_DIAGRAMS.component.mermaid
            .replace('    dedup_worker["dedup-worker"]\n', '')
            .replace('  billing_service -- "событие" --> dedup_worker\n', '')
            .replace('  dedup_worker -->|"upsert"| invoices_db\n', '  billing_service -->|"insert"| invoices_db\n')
            .replace('  class dedup_worker added\n', ''),
        elements: GOOD_DIAGRAMS.component.elements.filter(({id}) => id !== 'dedup_worker'),
    });
    assert.deepEqual(errorCodes(missing), ['missing_coverage']);
    assert.match(missing.errors[0].hint, /component:dedup-worker with class added/);
});

void test('sequence requires refs on participants, labelled messages and closed blocks', () => {
    const result = check('sequence', {
        mermaid: replaceLine('sequence', 'end', null),
        elements: GOOD_DIAGRAMS.sequence.elements.map((element) =>
            element.id === 'gateway' ? {...element, ref: null} : element),
    });
    assert.deepEqual(new Set(errorCodes(result)), new Set(['structure', 'participant_without_ref']));
});

void test('state requires a start, reachability, exits, events and a subject', () => {
    const result = check('state', {
        mermaid: replaceLine('state', 'rejected --> [*]', null)
            .replace('received --> processed : вебхук обработан', 'received --> processed'),
        elements: GOOD_DIAGRAMS.state.elements.filter(({id}) => id !== 'subject'),
    });
    assert.deepEqual(new Set(errorCodes(result)), new Set(['missing_subject', 'dead_end_state', 'unlabelled_transition']));
    const noStart = check('state', {mermaid: replaceLine('state', '[*] --> received', null)});
    assert.deepEqual(errorCodes(noStart), ['missing_start']);
});

void test('data requires every changed entity with a matching alias suffix', () => {
    const result = check('data', {
        mermaid: GOOD_DIAGRAMS.data.mermaid.replace('WebhookEvent (новая)', 'WebhookEvent (изменена)'),
    });
    assert.deepEqual(errorCodes(result), ['entity_suffix']);
    assert.match(result.errors[0].hint, /\(новая\)/);
});

void test('flow requires one start, an end, labelled decisions and connected nodes', () => {
    const result = check('flow', {
        mermaid: replaceLine('flow', 'check -->|"Нет"| create', 'check --> create')
            .replace(/\n {2}create --> done$/, ''),
    });
    assert.deepEqual(new Set(errorCodes(result)), new Set(['decision_branches', 'orphan_node', 'flow_start']));
    const twoStarts = check('flow', {
        mermaid: `${GOOD_DIAGRAMS.flow.mermaid}\n  manual(["Ручной запуск"])\n  manual --> create`,
        elements: [...GOOD_DIAGRAMS.flow.elements, {id: 'manual', label: 'Ручной запуск', ref: null, change: null}],
    });
    assert.deepEqual(errorCodes(twoStarts), ['flow_start']);
    const detached = check('flow', {mermaid: replaceLine('flow', 'start --> check', null)});
    assert.deepEqual(new Set(errorCodes(detached)), new Set(['orphan_node', 'unreachable_node']));
});

void test('rollout requires each work item once and edges consistent with dependencies', () => {
    const result = check('rollout', {
        mermaid: replaceLine('rollout', 'w1 --> w2', 'w2 --> w1')
            .replace('  subgraph phase3["Фаза 3"]\n    w2["Enable"]\n  end\n', '')
            .replace('  subgraph phase1["Фаза 1"]', '  subgraph phase1["Фаза 1"]\n    w2["Enable"]'),
    });
    assert.deepEqual(new Set(errorCodes(result)), new Set(['reversed_dependency', 'missing_dependency']));
    const duplicate = check('rollout', {
        elements: GOOD_DIAGRAMS.rollout.elements.map((element) =>
            element.id === 'w3' ? {...element, ref: 'work-item:1'} : element),
    });
    assert.deepEqual(errorCodes(duplicate), ['work_item_coverage', 'work_item_coverage']);
});

void test('context requires every party to be connected to the system with labelled edges', () => {
    const detached = check('context', {mermaid: replaceLine('context', 'gateway -->|"Вебхуки оплаты"| billing', 'gateway -->|"Вебхуки оплаты"| accountant')});
    assert.deepEqual(errorCodes(detached), ['unconnected_party']);
    assert.deepEqual(detached.diagram.warnings, ['«Платёжный шлюз» не связан с системой.']);
    const unlabelled = check('context', {mermaid: replaceLine('context', 'accountant -->|"Проверяет счета"| billing', 'accountant --> billing')});
    assert.deepEqual(errorCodes(unlabelled), ['unlabelled_edge']);
});

void test('component rejects isolated boxes', () => {
    const result = check('component', {mermaid: replaceLine('component', 'dedup_worker -->|"upsert"| invoices_db', null)});
    assert.deepEqual(errorCodes(result), ['orphan_node']);
    assert.match(result.errors[0].message, /invoices_db/);
});

void test('sequence requires a message to or from a changed participant', () => {
    const result = check('sequence', {
        mermaid: [
            'sequenceDiagram',
            '  participant gateway as Платёжный шлюз',
            '  participant billing as billing-service',
            '  participant worker as dedup-worker',
            '  gateway->>gateway: retry()',
        ].join('\n'),
    });
    assert.deepEqual(errorCodes(result), ['no_changed_message']);
});

void test('data requires relations between the drawn entities', () => {
    const result = check('data', {mermaid: GOOD_DIAGRAMS.data.mermaid.replace('\n  webhook_event ||--o| invoice : "создаёт"', '')});
    assert.deepEqual(errorCodes(result), ['no_relations']);
});

void test('diagram warnings are reader-facing Russian notes without agent bookkeeping', () => {
    const result = check('component', {
        mermaid: `%%{init: {}}%%\n${replaceLine('component', 'class dedup_worker added', 'class dedup_worker changed')}`,
        elements: [...GOOD_DIAGRAMS.component.elements, {id: 'ghost', label: 'Призрак', ref: null, change: null}],
    });
    assert.deepEqual(new Set(errorCodes(result)), new Set(['style_init_directive', 'class_mismatch', 'element_not_drawn']));
    assert.deepEqual(result.diagram.warnings, ['Цветовая пометка у «dedup-worker» может быть неточной.']);
});

void test('fully covering diagrams pass at the maximal coverage the contracts allow', () => {
    const plan = planTaskAnalysisDiagrams(maximalDraft(), {
        diagrams: [{kind: 'data', scope: 'overview', optionIndex: null, purpose: 'Модель.', focus: 'Все сущности.'}],
        rationale: 'test',
    });
    const requestFor = (id: string): TaskAnalysisDiagramRequest => {
        const found = plan.requests.find(({spec}) => spec.id === id);
        assert.ok(found, id);
        return found;
    };
    const covering: Record<string, TaskAnalysisDiagramDraft> = {
        'context-overview': coveringContext(requestFor('context-overview')),
        'component-option-0': coveringComponent(requestFor('component-option-0')),
        'data-overview': coveringData(requestFor('data-overview')),
        'rollout-overview': coveringRollout(requestFor('rollout-overview')),
    };
    for (const [id, drawn] of Object.entries(covering)) {
        const result = checkTaskAnalysisDiagram({request: requestFor(id), draft: drawn, syntax: {ok: true, error: null}});
        assert.deepEqual(result.errors, [], id);
    }
});

const CLASS_DEF_LINES = GOOD_DIAGRAMS.context.mermaid.split('\n').filter((line) => line.trim().startsWith('classDef '));

function entries(request: TaskAnalysisDiagramRequest, prefix: string): TaskAnalysisDiagramRequest['context']['vocabulary'] {
    return request.context.vocabulary.filter(({ref}) => ref.startsWith(prefix));
}

function coveringContext(request: TaskAnalysisDiagramRequest): TaskAnalysisDiagramDraft {
    const parties = [...entries(request, 'actor:'), ...entries(request, 'external:')].map((entry, index) => ({
        id: `p${index}`,
        entry,
        external: entry.ref.startsWith('external:'),
    }));
    return {
        title: 'Контекст',
        notes: null,
        mermaid: [
            'flowchart LR',
            ...parties.map(({id, entry, external}) => `  ${id}["${entry.label}"]${external ? ':::external' : ''}`),
            '  subgraph boundary["Граница системы"]',
            '    system["Биллинг"]',
            '  end',
            ...parties.map(({id}) => `  ${id} -->|"Обмен"| system`),
            ...CLASS_DEF_LINES,
        ].join('\n'),
        elements: [
            ...parties.map(({id, entry}) => ({id, label: entry.label, ref: entry.ref, change: null})),
            {id: 'system', label: 'Биллинг', ref: entries(request, 'system:')[0].ref, change: null},
        ],
    };
}

function coveringComponent(request: TaskAnalysisDiagramRequest): TaskAnalysisDiagramDraft {
    const components = entries(request, 'component:').map((entry, index) => ({id: `c${index}`, entry}));
    return {
        title: 'Компоненты',
        notes: null,
        mermaid: [
            'flowchart LR',
            ...components.map(({id, entry}) => `  ${id}["${entry.label}"]`),
            ...components.slice(1).map(({id}, index) => `  c${index} -->|"REST"| ${id}`),
            ...components.map(({id, entry}) => `  class ${id} ${entry.change ?? 'changed'}`),
            ...CLASS_DEF_LINES,
        ].join('\n'),
        elements: components.map(({id, entry}) => ({id, label: entry.label, ref: entry.ref, change: entry.change})),
    };
}

function coveringData(request: TaskAnalysisDiagramRequest): TaskAnalysisDiagramDraft {
    const entities = entries(request, 'entity:').map((entry, index) => ({id: `e${index}`, entry, label: `${entry.label} (новая)`}));
    return {
        title: 'Модель',
        notes: null,
        mermaid: [
            'erDiagram',
            ...entities.map(({id, label}) => `  ${id}["${label}"]`),
            ...entities.slice(1).map(({id}, index) => `  e${index} ||--o{ ${id} : "содержит"`),
        ].join('\n'),
        elements: entities.map(({id, entry, label}) => ({id, label, ref: entry.ref, change: entry.change})),
    };
}

function coveringRollout(request: TaskAnalysisDiagramRequest): TaskAnalysisDiagramDraft {
    const items = request.context.workItems ?? [];
    return {
        title: 'Выкатка',
        notes: null,
        mermaid: [
            'flowchart LR',
            ...items.map(({index}) => `  w${index}["Работа ${index}"]`),
            ...items.flatMap(({index, dependsOnIndices}) => dependsOnIndices.map((dependency) => `  w${dependency} --> w${index}`)),
        ].join('\n'),
        elements: items.map(({index}) => ({id: `w${index}`, label: `Работа ${index}`, ref: `work-item:${index}`, change: null})),
    };
}
