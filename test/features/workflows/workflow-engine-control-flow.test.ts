import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {
    assertWorkflowAssertions,
    branchControlSources,
    isWorkflowBranchValueAllowed,
    shouldSkipBranchTarget,
    WorkflowEngineExecutionError,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';

void test('an inactive branch controller does not veto an active controller selecting the target', () => {
    const controllers = new Map<string, readonly string[]>([
        ['final', ['leftBranch', 'rightBranch']],
    ]);
    const completed = new Map([
        ['leftBranch', {selectedTargetStepId: 'final'}],
        ['rightBranch', {selectedTargetStepId: ''}],
    ]);

    assert.equal(
        shouldSkipBranchTarget('final', controllers, completed),
        false,
    );
});

void test('an evaluated controller selecting another target still vetoes the shared target', () => {
    const controllers = new Map<string, readonly string[]>([
        ['final', ['leftBranch', 'rightBranch']],
    ]);
    const completed = new Map([
        ['leftBranch', {selectedTargetStepId: 'final'}],
        ['rightBranch', {selectedTargetStepId: 'other'}],
    ]);

    assert.equal(
        shouldSkipBranchTarget('final', controllers, completed),
        true,
    );
});

void test('a branch skipped by its own when condition vetoes every controlled target', () => {
    const controllers = new Map<string, readonly string[]>([
        ['controlled', ['conditionalBranch']],
    ]);
    const completed = new Map([
        ['conditionalBranch', {selectedTargetStepId: null}],
    ]);

    assert.equal(
        shouldSkipBranchTarget('controlled', controllers, completed),
        true,
    );
});

void test('a target is skipped when all of its branch controllers are upstream-inactive', () => {
    const controllers = new Map<string, readonly string[]>([
        ['exclusive', ['nestedBranch']],
    ]);
    const completed = new Map([
        ['nestedBranch', {selectedTargetStepId: ''}],
    ]);

    assert.equal(
        shouldSkipBranchTarget('exclusive', controllers, completed),
        true,
    );
});

void test('an after dependency never controls its target the way a branch does', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'sequence-versus-branch',
        inputSchema: 'sprout://contracts/example-input',
        outputSchema: 'sprout://contracts/example-result',
        steps: {
            mode: {value: {selected: '${inputs.mode}'}},
            choose: {
                branch: {
                    value: '${steps.mode.output.selected}',
                    cases: [{value: 'publish', target: {step: 'publish'}}],
                    default: {step: 'skip'},
                },
            },
            publish: {value: {published: true}},
            skip: {value: {published: false}},
            audit: {after: ['publish'], value: {audited: true}},
        },
        returns: '${steps.audit.output}',
    }, {
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'context', type: 'unknown'},
                {name: 'index', type: 'number'},
                {name: 'inputs', type: '{mode: string}'},
                {name: 'item', type: 'unknown'},
                {name: 'session', type: 'unknown'},
                {name: 'steps', type: '{mode: {output: {selected: string}}; audit: {output: {audited: boolean}}}'},
            ],
        }),
    });

    const controllers = branchControlSources(graph);
    assert.deepEqual([...controllers.entries()].sort(), [
        ['publish', ['choose']],
        ['skip', ['choose']],
    ]);

    const completed = new Map([
        ['choose', {selectedTargetStepId: 'publish'}],
        ['publish', {selectedTargetStepId: null}],
    ]);
    assert.equal(shouldSkipBranchTarget('audit', controllers, completed), false);
    assert.equal(shouldSkipBranchTarget('publish', controllers, completed), false);
    assert.equal(shouldSkipBranchTarget('skip', controllers, completed), true);
});

void test('allowedValues rejects an unknown value even when the branch declares a default', () => {
    assert.equal(
        isWorkflowBranchValueAllowed(['known', 'fallback'], 'unknown'),
        false,
    );
    assert.equal(
        isWorkflowBranchValueAllowed(['known', 'fallback'], 'fallback'),
        true,
    );
    assert.equal(isWorkflowBranchValueAllowed(undefined, 'unknown'), true);
});

void test('a failed assertion evaluates its message expression against step outputs', async () => {
    const scope = {
        steps: {
            plan: {output: {missing: ['alpha', 'beta']}},
        },
    };
    const evaluated: string[] = [];
    const evaluate = async (source: string): Promise<unknown> => {
        evaluated.push(source);
        if (source === "${(size(steps.plan.output.missing) === 0)}") return false;
        return `Unresolved paths: ${scope.steps.plan.output.missing.join(', ')}`;
    };

    await assert.rejects(
        () => assertWorkflowAssertions(
            [{
                message: "${(\"Unresolved paths: \" + steps.plan.output.missing.join(\", \"))}",
                items: ["${(size(steps.plan.output.missing) === 0)}"],
            }],
            scope,
            evaluate,
            'plan-workflow',
            'plan',
        ),
        (error: unknown) => {
            assert.ok(error instanceof WorkflowEngineExecutionError);
            assert.equal(error.code, 'workflow.assertion_failed');
            assert.match(error.message, /Unresolved paths: alpha, beta/u);
            return true;
        },
    );
    assert.equal(evaluated.length, 2);
});

void test('a satisfied assertion never evaluates its message expression', async () => {
    const evaluated: string[] = [];
    const evaluate = async (source: string): Promise<unknown> => {
        evaluated.push(source);
        return true;
    };

    await assertWorkflowAssertions(
        [{message: '${"never evaluated"}', items: ['${true}']}],
        {},
        evaluate,
        'plan-workflow',
        null,
    );
    assert.deepEqual(evaluated, ['${true}']);
});

void test('a message expression that fails does not mask the assertion failure', async () => {
    const evaluate = async (source: string): Promise<unknown> => {
        if (source === '${false}') return false;
        throw new Error('no such property');
    };

    await assert.rejects(
        () => assertWorkflowAssertions(
            [{message: '${steps.absent.output.name}', items: ['${false}']}],
            {},
            evaluate,
            'plan-workflow',
            null,
        ),
        (error: unknown) => {
            assert.ok(error instanceof WorkflowEngineExecutionError);
            assert.equal(error.code, 'workflow.input_assertion_failed');
            assert.match(error.message, /Workflow assertion failed for "plan-workflow"/u);
            assert.match(error.message, /message expression failed: no such property/u);
            return true;
        },
    );
});

void test('an evaluated assertion message is truncated to the literal message bound', async () => {
    const evaluate = async (source: string): Promise<unknown> =>
        source === '${false}' ? false : 'x'.repeat(4_000);

    await assert.rejects(
        () => assertWorkflowAssertions(
            [{message: '${padded}', items: ['${false}']}],
            {},
            evaluate,
            'plan-workflow',
            null,
        ),
        (error: unknown) => {
            assert.ok(error instanceof WorkflowEngineExecutionError);
            const rendered = error.message.slice(error.message.indexOf(': ') + 2);
            assert.equal(rendered.length, 1_000);
            assert.ok(rendered.endsWith('…'));
            return true;
        },
    );
});
