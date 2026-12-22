import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MAX_TASK_ANALYSIS_DIAGRAMS,
    MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION,
    TASK_ANALYSIS_DIAGRAM_CATALOG,
    TASK_ANALYSIS_DIAGRAM_KINDS,
    TASK_ANALYSIS_DIAGRAM_PLACEMENTS,
    orderTaskAnalysisDiagrams,
    taskAnalysisDiagramPlacement,
} from '../src/domain';

void test('every catalog kind declares dialects, placements, order and defaults', () => {
    const orders = new Set<number>();
    for (const kind of TASK_ANALYSIS_DIAGRAM_KINDS) {
        const rule = TASK_ANALYSIS_DIAGRAM_CATALOG[kind];
        assert.equal(rule.kind, kind);
        assert.ok(rule.dialects.length > 0, kind);
        assert.ok(rule.scopes.length > 0, kind);
        assert.ok(rule.maxPerScope >= 1, kind);
        assert.ok(rule.limits.maxNodes > 0, kind);
        assert.ok(rule.defaultTitle.length > 0 && rule.defaultPurpose.length <= 300 && rule.defaultFocus.length <= 500, kind);
        orders.add(rule.order);
        for (const scope of ['overview', 'option'] as const) {
            const placement = rule.placement[scope];
            assert.equal(placement !== null, rule.scopes.includes(scope), `${kind} ${scope}`);
            if (placement !== null) {
                assert.ok(TASK_ANALYSIS_DIAGRAM_PLACEMENTS.includes(placement));
                assert.equal(taskAnalysisDiagramPlacement(kind, scope), placement);
            } else {
                assert.throws(() => taskAnalysisDiagramPlacement(kind, scope), RangeError);
            }
        }
    }
    assert.equal(orders.size, TASK_ANALYSIS_DIAGRAM_KINDS.length);
});

void test('mandatory kinds have scopes consistent with their rule', () => {
    for (const rule of Object.values(TASK_ANALYSIS_DIAGRAM_CATALOG)) {
        if (rule.mandatory === 'overview_once') assert.deepEqual(rule.scopes, ['overview'], rule.kind);
        if (rule.mandatory === 'per_option') assert.deepEqual(rule.scopes, ['option'], rule.kind);
    }
    assert.equal(TASK_ANALYSIS_DIAGRAM_CATALOG.context.mandatory, 'overview_once');
    assert.equal(TASK_ANALYSIS_DIAGRAM_CATALOG.component.mandatory, 'per_option');
    assert.equal(TASK_ANALYSIS_DIAGRAM_CATALOG.sequence.maxPerScope, 2);
    assert.ok(MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION * 2 + 3 <= MAX_TASK_ANALYSIS_DIAGRAMS);
});

void test('diagrams order overview first, then options, then catalog order', () => {
    const ordered = orderTaskAnalysisDiagrams([
        {id: 'sequence-option-1', kind: 'sequence', scope: 'option', optionIndex: 1},
        {id: 'component-option-1', kind: 'component', scope: 'option', optionIndex: 1},
        {id: 'sequence-option-0-2', kind: 'sequence', scope: 'option', optionIndex: 0},
        {id: 'sequence-option-0', kind: 'sequence', scope: 'option', optionIndex: 0},
        {id: 'rollout-overview', kind: 'rollout', scope: 'overview', optionIndex: null},
        {id: 'context-overview', kind: 'context', scope: 'overview', optionIndex: null},
    ] as const);
    assert.deepEqual(ordered.map(({id}) => id), [
        'context-overview',
        'rollout-overview',
        'sequence-option-0',
        'sequence-option-0-2',
        'component-option-1',
        'sequence-option-1',
    ]);
});
