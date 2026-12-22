import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    TaskAnalysisDiagramAttemptStateSchema,
    TaskAnalysisDiagramSetSchema,
    TaskAnalysisInputSchema,
    TaskAnalysisPlanDraftSchema,
    TaskAnalysisPlanSchema,
    TaskSchema,
    TASK_ANALYSIS_DIAGRAM_SET_CONTRACT_ID,
    TASK_ANALYSIS_INPUT_CONTRACT_ID,
    TASK_ANALYSIS_PLAN_CONTRACT_ID,
    TASK_ANALYSIS_PLAN_DRAFT_CONTRACT_ID,
    affectedComponents,
    workItemToTask,
    type TaskAnalysisPlan,
    type TaskAnalysisPlanDraft,
} from '../src/contracts';
import {CORE_PACKAGE_CONTRACT_SCHEMAS} from '../src/domain/core-package-contracts';
import {analysisDraft, analysisOption, analysisWorkItem} from './task-analysis-fixtures';

const PLAN_ID = '4f0c8a52-8f3e-4b8a-9d55-2c4c8f1f6a01';
const RUN_ID = '9a1d3c77-1b2e-4c3d-8e4f-5a6b7c8d9e0f';

const option = analysisOption;
const workItem = analysisWorkItem;
const draft = (): TaskAnalysisPlanDraft => analysisDraft();

function plan(overrides: Partial<TaskAnalysisPlan> = {}): TaskAnalysisPlan {
    return TaskAnalysisPlanSchema.parse({
        id: PLAN_ID,
        revision: 2,
        ...draft(),
        diagrams: [],
        diagramGaps: [],
        confluencePage: {id: '123456', version: 3, url: 'https://wiki.example.com/pages/123456'},
        approval: {status: 'approved', decidedBy: 'U123', decidedAt: '2026-10-14T10:00:00Z'},
        ...overrides,
    });
}

void test('task analysis contracts are registered under their catalog ids', () => {
    assert.equal(CORE_PACKAGE_CONTRACT_SCHEMAS[TASK_ANALYSIS_INPUT_CONTRACT_ID], TaskAnalysisInputSchema);
    assert.equal(CORE_PACKAGE_CONTRACT_SCHEMAS[TASK_ANALYSIS_PLAN_DRAFT_CONTRACT_ID], TaskAnalysisPlanDraftSchema);
    assert.equal(CORE_PACKAGE_CONTRACT_SCHEMAS[TASK_ANALYSIS_PLAN_CONTRACT_ID], TaskAnalysisPlanSchema);
    assert.equal(CORE_PACKAGE_CONTRACT_SCHEMAS[TASK_ANALYSIS_DIAGRAM_SET_CONTRACT_ID], TaskAnalysisDiagramSetSchema);
});

void test('task analysis input normalizes defaults and validates sources', () => {
    const parsed = TaskAnalysisInputSchema.parse({
        description: 'Analyse duplicate invoices.',
        sources: [
            {kind: 'confluence', url: 'https://wiki.example.com/pages/1'},
            {kind: 'jira', issueKey: 'BILL-12'},
            {kind: 'gitlab', repository: 'group/billing'},
        ],
        space: 'ENG',
    });
    assert.deepEqual(parsed.sources[2], {kind: 'gitlab', repository: 'group/billing', baseRef: null, purpose: null});
    assert.equal(parsed.handoff, 'none');
    assert.equal(parsed.parentPageId, null);
    assert.equal(parsed.jiraProjectKey, null);

    const base = {description: 'x', space: 'ENG'};
    assert.equal(TaskAnalysisInputSchema.safeParse({...base, sources: []}).success, false);
    assert.equal(TaskAnalysisInputSchema.safeParse({...base, sources: [{kind: 'jira', issueKey: 'bill-1'}]}).success, false);
    assert.equal(TaskAnalysisInputSchema.safeParse({
        ...base,
        sources: [{kind: 'jira', issueKey: 'BILL-1'}, {kind: 'jira', issueKey: 'BILL-1'}],
    }).success, false);
    assert.equal(TaskAnalysisInputSchema.safeParse({
        ...base,
        sources: [{kind: 'jira', issueKey: 'BILL-1'}],
        handoff: 'jira_issues',
    }).success, false);
    assert.equal(TaskAnalysisInputSchema.safeParse({
        ...base,
        sources: [{kind: 'jira', issueKey: 'BILL-1'}],
        handoff: 'jira_issues_and_plan',
        jiraProjectKey: 'BILL',
    }).success, true);
});

void test('task analysis draft accepts a consistent plan', () => {
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse(draft()).success, true);
});

void test('task analysis draft enforces option count, components and indices', () => {
    const value = draft();
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse({...value, options: [option('Only')]}).success, false);
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse({
        ...value,
        options: [option('A'), option('B'), option('C'), option('D'), option('E')],
    }).success, false);
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse({...value, recommendedOptionIndex: 2}).success, false);
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse({
        ...value,
        context: [{statement: 'x', citationIndices: [3]}],
    }).success, false);

    const messages = (options: TaskAnalysisPlanDraft['options'], landscape = value.landscape): string[] => {
        const result = TaskAnalysisPlanDraftSchema.safeParse({...value, options, landscape});
        assert.equal(result.success, false);
        return result.error?.issues.map((issue) => issue.message) ?? [];
    };
    const [changed, unchanged] = option('x').components;
    assert.ok(messages([option('A'), option('B', {components: [unchanged]})])
        .includes('every option must add, change or remove at least one component'));
    assert.ok(messages([option('A'), option('B', {components: [changed, {...changed, name: 'Billing-Service'}]})])
        .some((message) => message.startsWith('duplicate value')));
    assert.ok(messages([option('A'), option('B', {components: [changed, {...unchanged, name: 'Payment gateway'}]})])
        .includes('component "Payment gateway" collides with a landscape name'));
    assert.ok(messages([option('A'), option('B', {dataChanges: [
        {entity: 'Invoice', change: 'changed', description: 'x'},
        {entity: 'invoice', change: 'added', description: 'y'},
    ]})]).some((message) => message.startsWith('duplicate value')));
    assert.ok(messages([option('A'), option('B')], {
        ...value.landscape,
        actors: [{name: 'Billing', description: 'Clash with the system.'}],
    }).some((message) => message.startsWith('duplicate value')));
});

void test('affectedComponents lists only components the option changes', () => {
    assert.deepEqual(affectedComponents(option('A')), ['billing-service']);
});

void test('task analysis plan bounds diagrams and gaps by the catalog', () => {
    const diagram = {
        id: 'component-option-0',
        kind: 'component' as const,
        scope: 'option' as const,
        optionIndex: 0,
        title: 'Структура',
        purpose: 'Что меняется',
        mermaid: 'flowchart LR',
        status: 'rendered' as const,
        warnings: [],
    };
    assert.equal(plan({diagrams: [diagram]}).diagrams.length, 1);
    assert.equal(plan({diagramGaps: [{
        id: 'context-overview', kind: 'context', scope: 'overview', optionIndex: null, reason: 'generation failed',
    }]}).diagramGaps.length, 1);
    assert.throws(() => plan({diagrams: [diagram, diagram]}), /duplicate value/);
    assert.throws(() => plan({diagrams: [{...diagram, id: 'component-option-3', optionIndex: 3}]}), /does not resolve/);
    assert.throws(() => plan({diagrams: [{...diagram, scope: 'overview', optionIndex: null, id: 'component-overview'}]}));
    assert.throws(() => plan({diagrams: [{...diagram, id: 'sequence-option-0'}]}), /must start with its kind/);
});

void test('the diagram set contract checks built diagrams and gaps together', () => {
    const diagram = {
        id: 'component-option-0',
        kind: 'component' as const,
        scope: 'option' as const,
        optionIndex: 0,
        title: 'Структура',
        purpose: 'Что меняется',
        mermaid: 'flowchart LR',
        status: 'rendered' as const,
        warnings: [],
    };
    const gap = {id: 'context-overview', kind: 'context' as const, scope: 'overview' as const, optionIndex: null, reason: 'failed'};
    assert.equal(TaskAnalysisDiagramSetSchema.safeParse({diagrams: [diagram], diagramGaps: [gap], warnings: []}).success, true);
    assert.equal(TaskAnalysisDiagramSetSchema.safeParse({
        diagrams: [diagram],
        diagramGaps: [{...gap, id: 'component-option-0', kind: 'component', scope: 'option', optionIndex: 0}],
        warnings: [],
    }).success, false);
    assert.equal(TaskAnalysisDiagramSetSchema.safeParse({
        diagrams: [],
        diagramGaps: [{...gap, id: 'bad id'}],
        warnings: [],
    }).success, false);
});

void test('the diagram attempt state keeps last and best together', () => {
    assert.equal(TaskAnalysisDiagramAttemptStateSchema.safeParse({attempt: 0, done: false, last: null, best: null}).success, true);
    const attempt = {
        draft: {title: 'Схема', mermaid: 'flowchart LR', elements: [], notes: null},
        check: {
            ok: true,
            errors: [],
            warnings: [],
            diagram: {
                id: 'context-overview',
                kind: 'context',
                scope: 'overview',
                optionIndex: null,
                title: 'Схема',
                purpose: 'Зачем',
                mermaid: 'flowchart LR',
                status: 'rendered',
                warnings: [],
            },
        },
    };
    assert.equal(TaskAnalysisDiagramAttemptStateSchema.safeParse({attempt: 1, done: true, last: attempt, best: attempt}).success, true);
    assert.equal(TaskAnalysisDiagramAttemptStateSchema.safeParse({attempt: 1, done: true, last: attempt, best: null}).success, false);
});

void test('task analysis draft rejects dangling, self and cyclic work item dependencies', () => {
    const value = draft();
    const messages = (workItems: TaskAnalysisPlanDraft['workItems']): string[] => {
        const result = TaskAnalysisPlanDraftSchema.safeParse({...value, workItems});
        assert.equal(result.success, false);
        return result.error?.issues.map((issue) => issue.message) ?? [];
    };
    assert.ok(messages([workItem('A', [5])])
        .includes('work item index 5 does not resolve to a work item'));
    assert.ok(messages([workItem('A', [0])]).includes('a work item cannot depend on itself'));
    assert.ok(messages([workItem('A', [2]), workItem('B', [0]), workItem('C', [1])])
        .includes('work item dependencies must form a directed acyclic graph'));
    assert.equal(TaskAnalysisPlanDraftSchema.safeParse({
        ...value,
        workItems: [workItem('A', []), workItem('B', [0]), workItem('C', [0, 1])],
    }).success, true);
});

void test('task analysis plan binds approval fields to the decision', () => {
    assert.equal(plan().approval.status, 'approved');
    assert.equal(plan({approval: {status: 'draft', decidedBy: null, decidedAt: null}}).approval.status, 'draft');
    assert.throws(() => plan({approval: {status: 'draft', decidedBy: 'U1', decidedAt: null}}));
    assert.throws(() => plan({approval: {status: 'approved', decidedBy: null, decidedAt: null}}));
    assert.throws(() => plan({revision: 0}));
    assert.throws(() => plan({workItems: [workItem('A', [0])]}));
});

void test('workItemToTask maps a work item onto a valid deterministic task', () => {
    const analysis = plan();
    const request = {
        plan: analysis,
        workItemIndex: 1,
        taskKey: 'jira:BILL-21',
        dependencyTaskKeys: ['jira:BILL-20', 'jira:BILL-21'],
        target: null,
        decisionEvidence: {runId: RUN_ID, workflowName: 'task-analysis', observedAt: '2026-10-14T10:00:00Z'},
    };
    const task = workItemToTask(request);
    assert.equal(TaskSchema.safeParse(task).success, true);
    assert.deepEqual(workItemToTask(request), task);

    assert.equal(task.key, 'jira:BILL-21');
    assert.equal(task.title, 'Use upsert');
    assert.deepEqual(task.dependencies, [{taskKey: 'jira:BILL-20', relation: 'blocked_by'}]);
    assert.deepEqual(task.acceptanceCriteria.map(({description, verification}) => ({description, verification})), [
        {description: 'Invoices are idempotent.', verification: 'Replay the webhook twice.'},
        {description: 'Metrics are exported.', verification: undefined},
    ]);
    assert.deepEqual(task.requirements.map(({text}) => text), ['Keep the public API stable.']);
    assert.deepEqual(task.constraints.map(({text}) => text), [
        'Changes land only in repository group/billing.',
        'No new runtime dependencies.',
    ]);
    assert.equal(task.decisions.length, 1);
    assert.equal(task.decisions[0].decision, 'Only new invoices.');
    assert.deepEqual(task.decisions[0].evidences[0].source, {
        kind: 'workflow_run',
        runId: RUN_ID,
        workflowName: 'task-analysis',
        resultPath: '/decisions/0',
    });
    assert.deepEqual(task.references.map((reference) => reference.kind === 'url' ? reference.url : null), [
        'https://wiki.example.com/pages/123456',
        'https://jira.example.com/browse/BILL-12',
    ]);
    assert.match(task.description, /^Do Use upsert\./);
    assert.match(task.description, /Steps:\n1\. Add the table\n2\. Wire the handler/);
    assert.match(task.description, /Sources:\n1\. src\/invoices\/handler\.ts \(src\/invoices\/handler\.ts:42\)/);
    assert.match(task.description, /Billing design \(Webhooks\): http:\/\/wiki\.internal\/pages\/1/);
    assert.match(task.description, /Analysis: https:\/\/wiki\.example\.com\/pages\/123456 \(revision 2\)/);
    assert.doesNotMatch(task.description, /Decisions:/);
});

void test('workItemToTask keeps unresolved dependencies and unevidenced decisions as text', () => {
    const task = workItemToTask({
        plan: plan(),
        workItemIndex: 1,
        taskKey: 'jira:BILL-21',
        dependencyTaskKeys: [null, null],
        target: null,
        decisionEvidence: null,
    });
    assert.deepEqual(task.dependencies, []);
    assert.deepEqual(task.decisions, []);
    assert.match(task.description, /Decisions:\n1\. Scope\? — Only new invoices\. \(Backfill is a separate task\.\)/);
    assert.match(task.description, /Depends on:\n1\. Add unique index/);
    assert.throws(() => workItemToTask({
        plan: plan(),
        workItemIndex: 5,
        taskKey: 'jira:BILL-21',
        dependencyTaskKeys: [],
        target: null,
        decisionEvidence: null,
    }), /does not resolve/);
});
