import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    TaskAnalysisDiagramPlanSchema,
    type TaskAnalysisDiagramProposal,
} from '../src/contracts';
import {planTaskAnalysisDiagrams} from '../src/domain';
import {
    RICH_PROPOSAL,
    analysisDraft,
    analysisOption,
    maximalDraft,
    richAnalysisDraft,
} from './task-analysis-fixtures';

type ProposalEntry = TaskAnalysisDiagramProposal['diagrams'][number];

function entry(kind: ProposalEntry['kind'], scope: ProposalEntry['scope'], optionIndex: number | null): ProposalEntry {
    return {kind, scope, optionIndex, purpose: `Purpose of ${kind}`, focus: `Focus of ${kind}`};
}

function proposal(...diagrams: ProposalEntry[]): TaskAnalysisDiagramProposal {
    return {diagrams, rationale: 'test'};
}

void test('planning adds mandatory diagrams and orders entries deterministically', () => {
    const plan = planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL);
    assert.deepEqual(plan.entries.map(({id}) => id), [
        'context-overview',
        'flow-overview',
        'rollout-overview',
        'component-option-0',
        'sequence-option-0',
        'state-option-0',
        'data-option-0',
        'component-option-1',
    ]);
    assert.deepEqual(plan.warnings, []);
    assert.deepEqual(plan.requests.map(({spec}) => spec), plan.entries);
    assert.deepEqual(planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL), plan);
    assert.equal(TaskAnalysisDiagramPlanSchema.safeParse(plan).success, true);

    const sequence = plan.entries.find(({id}) => id === 'sequence-option-0');
    assert.equal(sequence?.purpose, 'Как обрабатывается повторный вебхук.');
    const context = plan.entries.find(({id}) => id === 'context-overview');
    assert.equal(context?.title, 'Контекст системы');
    assert.equal(plan.entries.find(({id}) => id === 'component-option-1')?.title, 'Структура варианта: Dedup table');
});

void test('planning drops ineligible and invalid entries with warnings', () => {
    const plan = planTaskAnalysisDiagrams(analysisDraft({
        landscape: {system: {name: 'Billing', description: 'Invoicing platform.'}, actors: [], externalSystems: []},
        options: [
            analysisOption('A', {components: [analysisOption('x').components[0]]}),
            analysisOption('B'),
        ],
    }), proposal(
        entry('data', 'option', 1),
        entry('sequence', 'option', 0),
        entry('rollout', 'overview', null),
        entry('component', 'overview', null),
        entry('state', 'option', 3),
        entry('state', 'option', null),
        entry('flow', 'option', 1),
    ));
    assert.deepEqual(plan.entries.map(({id}) => id), [
        'context-overview',
        'component-option-0',
        'component-option-1',
        'flow-option-1',
    ]);
    assert.equal(plan.warnings.length, 6);
    assert.match(plan.warnings[0], /no data changes/);
    assert.match(plan.warnings[1], /a sequence needs a changed component and at least 2 participants/);
    assert.match(plan.warnings[2], /at least 3 work items/);
    assert.match(plan.warnings[3], /allowed only in option scope/);
    assert.match(plan.warnings[4], /does not resolve/);
});

void test('overview entries exclude option entries of the same kind', () => {
    const rich = richAnalysisDraft();
    const shared = {...rich, options: rich.options.map((option) => ({...option, dataChanges: rich.options[0].dataChanges}))};
    const plan = planTaskAnalysisDiagrams(shared, proposal(
        entry('state', 'option', 0),
        entry('data', 'overview', null),
        entry('state', 'overview', null),
    ));
    const ids = plan.entries.map(({id}) => id);
    assert.ok(ids.includes('state-overview'));
    assert.ok(ids.includes('data-overview'));
    assert.equal(ids.includes('state-option-0'), false);
    assert.equal(ids.includes('data-option-0'), false, 'mandatory option data yields to the overview data diagram');
    assert.match(plan.warnings.join('\n'), /overview state diagram covers it/);
});

void test('planning enforces per-scope, per-option and total caps', () => {
    const plan = planTaskAnalysisDiagrams(richAnalysisDraft(), proposal(
        entry('sequence', 'option', 0),
        entry('sequence', 'option', 0),
        entry('sequence', 'option', 0),
        entry('flow', 'option', 0),
        entry('state', 'option', 0),
    ));
    const option0 = plan.entries.filter(({optionIndex}) => optionIndex === 0).map(({id}) => id);
    assert.deepEqual(option0, ['component-option-0', 'sequence-option-0', 'sequence-option-0-2', 'data-option-0']);
    assert.match(plan.warnings.join('\n'), /at most 2 per scope/);
    assert.match(plan.warnings.join('\n'), /at most 4 diagrams per option/);

    const rich = richAnalysisDraft();
    const {components, dataChanges} = rich.options[0];
    const four = analysisDraft({
        options: ['A', 'B', 'C', 'D'].map((title) => analysisOption(title, {components, dataChanges})),
        workItems: rich.workItems,
    });
    const crowded = planTaskAnalysisDiagrams(four, proposal(
        ...[0, 1, 2, 3].flatMap((index) => [entry('sequence', 'option', index), entry('state', 'option', index)]),
    ));
    assert.equal(crowded.entries.length, 12);
    assert.match(crowded.warnings.join('\n'), /at most 12 diagrams in total/);
    assert.equal(crowded.entries.filter(({kind}) => kind === 'component').length, 4);
    assert.equal(crowded.entries.filter(({kind}) => kind === 'data').length, 4);
});

void test('requests carry vocabulary slices for each kind', () => {
    const plan = planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL);
    const refs = (id: string): string[] =>
        plan.requests.find(({spec}) => spec.id === id)?.context.vocabulary.map(({ref}) => ref) ?? [];
    assert.deepEqual(refs('context-overview'), ['system:Billing', 'actor:Accountant', 'external:Payment gateway']);
    assert.deepEqual(refs('component-option-0'), [
        'system:Billing',
        'actor:Accountant',
        'external:Payment gateway',
        'component:billing-service',
        'component:invoices-db',
        'component:dedup-worker',
    ]);
    assert.deepEqual(refs('data-option-0'), ['entity:Invoice', 'entity:WebhookEvent']);
    assert.deepEqual(refs('rollout-overview'), ['work-item:0', 'work-item:1', 'work-item:2', 'work-item:3']);
    assert.deepEqual(refs('state-option-0'), [
        'component:billing-service',
        'component:invoices-db',
        'component:dedup-worker',
        'entity:Invoice',
        'entity:WebhookEvent',
    ]);

    const rollout = plan.requests.find(({spec}) => spec.id === 'rollout-overview');
    assert.deepEqual(rollout?.context.workItems?.map(({dependsOnIndices}) => dependsOnIndices), [[], [0], [1], [0]]);
    assert.equal(plan.requests.find(({spec}) => spec.id === 'context-overview')?.context.workItems, null);
    const component = plan.requests.find(({spec}) => spec.id === 'component-option-0');
    assert.equal(component?.context.optionTitle, 'Unique index');
    assert.equal(component?.context.vocabulary.find(({ref}) => ref === 'component:dedup-worker')?.change, 'added');
    assert.deepEqual(component?.context.decisions, ['Scope? — Only new invoices.']);
    assert.deepEqual(component?.spec.limits, {maxNodes: 20, maxEdges: 30, maxParticipants: null, maxMessages: null, maxGroups: null});
});

void test('the plan contract rejects broken invariants', () => {
    const plan = planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL);
    assert.equal(TaskAnalysisDiagramPlanSchema.safeParse({...plan, requests: plan.requests.slice(1)}).success, false);
    assert.equal(TaskAnalysisDiagramPlanSchema.safeParse({
        ...plan,
        entries: plan.entries.filter(({kind}) => kind !== 'context'),
        requests: plan.requests.filter(({spec}) => spec.kind !== 'context'),
    }).success, false);
    const flowSpec = plan.entries.find(({kind}) => kind === 'flow');
    assert.ok(flowSpec);
    const extra = {...flowSpec, id: 'flow-option-0', scope: 'option' as const, optionIndex: 0};
    assert.equal(TaskAnalysisDiagramPlanSchema.safeParse({
        ...plan,
        entries: [...plan.entries, extra],
        requests: [...plan.requests, {...plan.requests[0], spec: extra}],
    }).success, false);
});

void test('a sequence is eligible for one changed component that talks to an external system', () => {
    const single = analysisOption('A', {components: [analysisOption('x').components[0]]});
    const withExternal = analysisDraft({
        landscape: {
            system: {name: 'Billing', description: 'Invoicing platform.'},
            actors: [],
            externalSystems: [{name: 'Payment gateway', description: 'Sends payment webhooks.'}],
        },
        options: [single, analysisOption('B')],
    });
    const plan = planTaskAnalysisDiagrams(withExternal, proposal(entry('sequence', 'option', 0)));
    assert.ok(plan.entries.some(({id}) => id === 'sequence-option-0'));
    assert.deepEqual(plan.warnings, []);
    assert.deepEqual(
        plan.requests.find(({spec}) => spec.id === 'sequence-option-0')?.context.vocabulary.map(({ref}) => ref),
        ['external:Payment gateway', 'component:billing-service'],
    );

    const unchanged = analysisOption('A', {components: [{...single.components[0], change: 'unchanged'}]});
    const idle = planTaskAnalysisDiagrams({...withExternal, options: [unchanged, analysisOption('B')]}, proposal(entry('sequence', 'option', 0)));
    assert.equal(idle.entries.some(({kind}) => kind === 'sequence'), false);
    assert.match(idle.warnings.join('\n'), /needs a changed component/);
});

void test('an overview data diagram is kept only when every option changes the same data', () => {
    const plan = planTaskAnalysisDiagrams(richAnalysisDraft(), proposal(entry('data', 'overview', null)));
    const ids = plan.entries.map(({id}) => id);
    assert.equal(ids.includes('data-overview'), false);
    assert.ok(ids.includes('data-option-0'), 'the mandatory per-option data diagram is restored');
    assert.match(plan.warnings.join('\n'), /change the data model differently/);
});

void test('overview state and flow diagrams draw the recommended option only', () => {
    const rich = richAnalysisDraft();
    const plan = planTaskAnalysisDiagrams({...rich, recommendedOptionIndex: 1}, proposal(
        entry('flow', 'overview', null),
        entry('state', 'overview', null),
    ));
    for (const id of ['flow-overview', 'state-overview']) {
        const refs = plan.requests.find(({spec}) => spec.id === id)?.context.vocabulary.map(({ref}) => ref) ?? [];
        assert.ok(refs.includes('component:billing-service'), id);
        assert.equal(refs.includes('component:dedup-worker'), false, id);
        assert.equal(refs.some((ref) => ref.startsWith('entity:')), false, id);
    }
});

void test('limits grow so that the coverage every kind requires always fits', () => {
    const plan = planTaskAnalysisDiagrams(maximalDraft(), proposal(entry('data', 'overview', null)));
    const byId = new Map(plan.requests.map((request) => [request.spec.id, request]));
    const limit = (id: string): number => {
        const found = byId.get(id);
        assert.ok(found, id);
        return found.spec.limits.maxNodes;
    };
    assert.equal(limit('context-overview'), 1 + 8 + 12 + 2);
    assert.equal(limit('component-option-0'), 24 + 4);
    assert.equal(byId.get('component-option-0')?.spec.limits.maxEdges, 42);
    assert.equal(limit('data-overview'), 16 + 2);
    assert.equal(limit('rollout-overview'), 32 + 4);
    assert.equal(planTaskAnalysisDiagrams(richAnalysisDraft(), RICH_PROPOSAL).requests
        .find(({spec}) => spec.id === 'context-overview')?.spec.limits.maxNodes, 12);
});
