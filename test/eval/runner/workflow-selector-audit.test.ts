import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {loadWorkflowDevCatalog} from '../../../src/features/workflows/workflow-dev-catalog';
import {createWorkflowScriptTypeEnvironmentDescriptor} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {loadProjectEvalCases} from './case-loader';
import {auditWorkflowEvalSelectors, createWorkflowSelectorTypeInspector} from './workflow-selector-audit';

void test('selector type inspection distinguishes nullable unions, closed fields and open records', () => {
    const environment = createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [{name: 'Steps', fields: {
            'commit-gate': '{output: Gate | null}',
            'remember-decisions': '{output: Loop}',
            nullable: '{output: {revision: {commitSha: string}} | {skipped: true} | null}',
            open: '{output: {data: Record<string, unknown>}}',
            opaque: '{output: unknown}',
            empty: '{output: {items: never[]}}',
        }}, {name: 'Gate', fields: {gate: '{commit: boolean}'}},
        {name: 'Loop', fields: {completed: 'Array<{output: {entries: string[]}}>', missingKeys: 'string[]'}}],
        variables: [{name: 'steps', type: 'Steps'}, {name: 'inputs', type: '{task: {key: string}}'}],
    });
    const inspect = createWorkflowSelectorTypeInspector(environment);
    const cases = [
        [['steps', 'commit-gate', 'output', 'gate', 'commit'], 'valid'],
        [['steps', 'commit-gate', 'output', 'commit'], 'invalid'],
        [['steps', 'remember-decisions', 'output', 'missingKeys'], 'valid'],
        [['steps', 'remember-decisions', 'output', 'missing'], 'invalid'],
        [['steps', 'remember-decisions', 'output', 'completed', '0', 'output', 'entries'], 'valid'],
        [['steps', 'nullable', 'output', 'revision', 'commitSha'], 'valid'],
        [['steps', 'nullable', 'output', 'nonexistent'], 'invalid'],
        [['steps', 'open', 'output', 'data', 'unknownProperty'], 'unverifiable'],
        [['steps', 'opaque', 'output', 'anything'], 'unverifiable'],
        [['steps', 'empty', 'output', 'items', '0'], 'invalid'],
        [['inputs', 'task', 'key'], 'valid'],
    ] as const;
    for (const [segments, status] of cases) assert.equal(inspect(segments).status, status, segments.join('.'));
    const opaqueEnvironment = createWorkflowSelectorTypeInspector(createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [], variables: [],
    }));
    assert.equal(opaqueEnvironment(['result', 'field']).status, 'unverifiable');
});

void test('all current workflow eval selectors match compiled producer types, including child evidence and preludes', () => {
    const loaded = loadWorkflowDevCatalog();
    const cases = loadProjectEvalCases({
        centralCasesDir: path.resolve(__dirname, '../cases'),
        workflowCatalogRoot: path.resolve(__dirname, '../../../packages'),
        filters: {cases: null, agents: null, providers: null, suites: null, includePending: true},
    });
    const audit = auditWorkflowEvalSelectors(loaded, cases);
    const failures = audit.selectors.filter(selector => selector.status === 'invalid');
    assert.deepEqual(failures, [], JSON.stringify(failures, null, 2));
    assert.ok(audit.selectors.some(selector => selector.phase === 'prelude'));
    assert.ok(audit.selectors.some(selector => selector.kind === 'workspace'));
    assert.ok(audit.selectors.some(selector => selector.kind === 'input'));
    assert.ok(audit.selectors.some(selector => selector.status === 'unverifiable'
        && selector.reason === 'open dictionary property'));
    assert.ok(audit.dynamic.some(evalCase => evalCase.caseId === 'dynamic-js-code-step'));

    const patch = cases.find(evalCase => evalCase.id === 'patch-adds-missing-test');
    assert.ok(patch?.type === 'workflow');
    const mutation = auditWorkflowEvalSelectors(loaded, [{...patch, checks: [
        {kind: 'workflow_step_output_equals', stepId: 'commit-gate', field: 'commit', value: true},
        {kind: 'workflow_step_output_equals', stepId: 'commit-gate', field: 'gate.commit', value: true},
        {kind: 'workflow_step_output_equals', stepId: 'deleted-step', value: true},
    ]}]);
    assert.deepEqual(mutation.selectors.map(selector => selector.status), ['invalid', 'valid', 'invalid']);
    const unrelated = loaded.catalog.workflows.find(workflow => workflow.name === 'debate');
    assert.ok(unrelated?.graph.nodes[0]);
    const undeclaredChild = auditWorkflowEvalSelectors(loaded, [{...patch, checks: [{kind: 'envelope_success', expected: true}],
        evidence: {steps: [{workflowName: unrelated.name, stepId: unrelated.graph.nodes[0].id,
            required: true, inputFields: [], outputFields: []}], memoryEntities: []},
    }]);
    assert.equal(undeclaredChild.selectors[0]?.status, 'unverifiable');

    const memory = cases.find(evalCase => evalCase.id === 'memory-plan-answered-question-remembered');
    assert.ok(memory?.type === 'workflow');
    const loopMutation = auditWorkflowEvalSelectors(loaded, [{...memory, checks: [
        {kind: 'workflow_step_output_equals', stepId: 'remember-decisions', field: 'missing', value: []},
        {kind: 'workflow_step_output_equals', stepId: 'remember-decisions', field: 'missingKeys', value: []},
    ], prelude: undefined, evidence: undefined}]);
    assert.deepEqual(loopMutation.selectors.map(selector => selector.status), ['invalid', 'valid']);

    const checkpoint = {
        kind: 'question_set' as const, workflowName: 'plan-attempt', stepId: 'clarification',
        captures: [
            {name: 'draft', workflowName: 'plan-attempt', stepId: 'draft', occurrence: 'latest' as const},
            {name: 'memory', workflowName: memory.workflow.name, stepId: 'remember-decisions', occurrence: 'first' as const},
        ],
    };
    const checkpointPaths = [
        ['captures.draft.output.questions.0.text', 'valid'],
        ['captures.draft.output.questions.0.deletedField', 'invalid'],
        ['captures.draft.output.testCases', 'valid'],
        ['captures.draft.output.testing.cases', 'invalid'],
        ['captures.missing.output.questions', 'invalid'],
        ['captures.draft.startedAt', 'valid'],
        ['captures.draft.deletedField', 'invalid'],
        ['pending.questions.0.prompt', 'valid'],
        ['pending.questions.0.text', 'invalid'],
        ['captures.memory.output.completed.0.output.entries.0.data.statement', 'unverifiable'],
    ] as const;
    const checkpointCase = {...memory, checkpoint, prelude: undefined, evidence: undefined,
        checks: checkpointPaths.map(([field]) => ({kind: 'workflow_checkpoint' as const,
            assertion: {kind: 'output_field_equals' as const, field, value: null}})),
    };
    const checkpointAudit = auditWorkflowEvalSelectors(loaded, [checkpointCase]);
    for (const [field, status] of checkpointPaths) {
        assert.equal(checkpointAudit.selectors.find(selector => selector.kind === 'checkpoint'
            && selector.field === field)?.status, status, field);
    }
    assert.equal(checkpointAudit.selectors.find(selector => selector.kind === 'checkpoint_wait')?.status, 'valid');
    for (const stepId of ['draft', 'missing-question-step']) {
        const wrongCheckpoint = auditWorkflowEvalSelectors(loaded, [{...checkpointCase, checkpoint: {...checkpoint, stepId}}]);
        assert.equal(wrongCheckpoint.selectors.find(selector => selector.kind === 'checkpoint_wait')?.status, 'invalid');
    }
    const collectionAudit = auditWorkflowEvalSelectors(loaded, [{...checkpointCase, checks: [{
        kind: 'workflow_checkpoint', assertion: {kind: 'output_collection_contains',
            field: 'captures.draft.output.questions', where: {deletedField: true}, whereMatches: {}, minTimes: 1,
        },
    }]}]);
    assert.equal(collectionAudit.selectors.find(selector => selector.label.endsWith('.predicate'))?.status, 'invalid');
    process.stdout.write(`Selector audit: ${audit.workflowCases} workflow cases, ${audit.selectors.length} selectors, `
        + `${audit.selectors.filter(selector => selector.status === 'unverifiable').length} opaque paths, `
        + `${audit.dynamic.length} generated workflows require runtime evidence.\n`);
});
