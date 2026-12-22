import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {
    compileParsedWorkflowDsl,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    parseWorkflowDslYaml,
    type WorkflowDsl,
} from '../../../src/features/workflows/engine/dsl';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const FIXTURE_DIRECTORY = path.join(__dirname, 'fixtures', 'dsl');

type CompiledFixture = {
    definition: WorkflowDsl;
    graph: CompiledWorkflowGraph;
};

function fixtureScriptEnvironment() {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'accumulator', type: '{stop: boolean}'},
            {name: 'context', type: '{}'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{apply: boolean; completedItemIds: string[]; expectedDigest: string; expectedVersion: number; first: string; items: Array<{id: string}>; missingItemIds: string[]; mode: string; needsClarification: boolean; overrideTask: unknown; parentId: string; questionSetId: string; reason: string; subjectId: string; task: unknown}'},
            {name: 'item', type: '{id: string}'},
            {name: 'iteration', type: 'number'},
            {name: 'session', type: '{id: string}'},
            {name: 'steps', type: '{inspectActions: {output: {actions: Array<{operation: string; evidence: {status?: string}}>}}; mutateActions: {output: {actions: Array<{operation: string; evidence: {status?: string}}>}}; notifyExternal: {output: unknown}; merge: {output: unknown}; remap: {output: unknown}; repair: {output: {accumulator: {stop: boolean}}}; seed: {output: {inherited: unknown}}; fanOut: {output: {completed: Array<{key: string; output: unknown}>; missingKeys: string[]}}; collect: {output: unknown}; summarize: {output: unknown}; mode: {output: string}; publish: {output: unknown}; partialResult: {output: unknown}; clarify: {output: unknown}; research: {sessionRef: string; output: {sessionRef: string}}; review: {output: unknown}}'},
        ],
    });
}

function compileFixture(fileName: string): CompiledFixture {
    const source = readFileSync(path.join(FIXTURE_DIRECTORY, fileName), 'utf8');
    const definition = parseWorkflowDslYaml(source);
    return {
        definition,
        graph: compileParsedWorkflowDsl(definition, {
            resolveToolDescriptor: ({toolId}) => {
                const contract = (
                    usage: 'request' | 'inspection' | 'result'
                        | 'merged-value' | 'remapped-value',
                ) => {
                    const contractId = `sprout://contracts/${toolId}-${usage}`;
                    const schemaDigest = stableSha256({toolId, usage});
                    return {
                        contractId,
                        schemaDigest,
                        effectiveSchemaId:
                            `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
                    };
                };
                const read = toolId === 'fixture_merge' || toolId === 'fixture_remap';
                return {
                    effect: read ? 'read' as const : 'mutation' as const,
                    idempotent: true,
                    surfaces: ['workflow'] as const,
                    descriptorDigest: stableSha256({toolId}),
                    requiredApproval: read
                        ? null
                        : toolId === 'fixture_inspect' ? 'normal' : 'critical',
                    packageRuntimeBinding: null,
                    input: contract('request'),
                    inspection: read ? null : contract('inspection'),
                    output: toolId === 'fixture_merge'
                        ? contract('merged-value')
                        : toolId === 'fixture_remap'
                            ? contract('remapped-value')
                            : contract('result'),
                };
            },
            resolveZodEnvironment: fixtureScriptEnvironment,
        }),
    };
}

function requireNode(graph: CompiledWorkflowGraph, stepId: string): CompiledWorkflowNode {
    const node = graph.nodes.find((candidate) => candidate.id === stepId);
    assert.ok(node, `Expected compiled node "${stepId}" in workflow "${graph.name}".`);
    return node;
}

function assertEdge(
    graph: CompiledWorkflowGraph,
    from: string,
    to: string,
    kind: 'branch' | 'data' | 'sequence',
): void {
    assert.equal(
        graph.edges.some((edge) => edge.from === from && edge.to === to && edge.kind === kind),
        true,
        `Expected ${kind} edge ${from} -> ${to} in workflow "${graph.name}".`,
    );
}

void test('separate source DSL v2 YAML fixtures parse and compile deterministically', () => {
    for (const fileName of [
        'action-approvals.yaml',
        'data-transfer.yaml',
        'for-each-persisted-child.yaml',
        'literal-branch.yaml',
        'partial-outcome-recovery-policy.yaml',
        'question-wait.yaml',
        'repeat-persisted-child.yaml',
        'sessions.yaml',
    ]) {
        const first = compileFixture(fileName);
        const second = compileFixture(fileName);
        assert.equal(first.definition.dslVersion, 3, fileName);
        assert.equal(first.graph.definitionDigest, second.graph.definitionDigest, fileName);
        assert.equal(first.graph.graphDigest, second.graph.graphDigest, fileName);
        assert.match(first.graph.graphDigest, /^sha256:[a-f0-9]{64}$/u, fileName);
    }
});

void test('data-transfer fixture uses universal with and preserves returns contracts', () => {
    const {definition, graph} = compileFixture('data-transfer.yaml');
    const merge = requireNode(graph, 'merge');
    const remap = requireNode(graph, 'remap');
    assert.ok('tool' in merge.definition);
    assert.ok('tool' in remap.definition);
    assert.deepEqual(merge.definition.with, {
        task: '${inputs.overrideTask}',
        inherited: '${steps.seed.output.inherited}',
        explicitNull: null,
    });
    assert.deepEqual(remap.definition.with, {
        merged: '${steps.merge.output}',
        label: 'remapped',
        explicitNull: null,
    });
    assert.deepEqual(definition.returns, {
        outcome: 'completed',
        result: '${steps.remap.output}',
    });
    assertEdge(graph, 'seed', 'merge', 'data');
    assertEdge(graph, 'merge', 'remap', 'data');
});

void test('literal branch fixture compiles exhaustive values and literal targets', () => {
    const {graph} = compileFixture('literal-branch.yaml');
    const choose = requireNode(graph, 'choose');
    assert.equal(choose.kind, 'branch');
    assert.ok('branch' in choose.definition);
    assert.deepEqual(choose.definition.branch.allowedValues, ['publish', 'skip']);
    assert.deepEqual(
        choose.definition.branch.cases.map((branchCase) => branchCase.value),
        ['publish', 'skip'],
    );
    assert.deepEqual(graph.literalChildWorkflowNames, ['fixture.record-skip']);
    assertEdge(graph, 'mode', 'choose', 'data');
    assertEdge(graph, 'choose', 'publish', 'branch');
    assert.equal(graph.effects.some((effect) =>
        effect.stepId === 'choose'
        && effect.kind === 'child_workflow'
        && effect.childWorkflowName === 'fixture.record-skip'
    ), true);
});

void test('forEach fixture preserves bounded persisted-child execution', () => {
    const {graph} = compileFixture('for-each-persisted-child.yaml');
    const fanOut = requireNode(graph, 'fanOut');
    const summarize = requireNode(graph, 'summarize');
    assert.ok('forEach' in fanOut.definition);
    assert.equal(fanOut.definition.forEach.execution, 'persistedChild');
    assert.equal(fanOut.definition.forEach.maxItems, 10);
    assert.equal(fanOut.definition.forEach.maxConcurrency, 3);
    assert.equal(fanOut.definition.forEach.ordering, 'input');
    assert.equal(fanOut.definition.forEach.onFailure, 'retainCompleted');
    assert.ok('workflow' in summarize.definition);
    assert.equal(summarize.definition.execution, 'persistedChild');
    assert.deepEqual(graph.literalChildWorkflowNames, [
        'fixture.process-item',
        'fixture.summarize-items',
    ]);
    assert.equal(graph.limits.selectedItems, 0);
    assert.equal(graph.limits.parallelSteps, 0);
    assertEdge(graph, 'collect', 'fanOut', 'data');
    assertEdge(graph, 'fanOut', 'summarize', 'data');
});

void test('repeat fixture preserves bounded sequential persisted-child execution', () => {
    const {graph} = compileFixture('repeat-persisted-child.yaml');
    const repeat = requireNode(graph, 'repair');
    assert.equal(repeat.kind, 'repeat');
    assert.ok('repeat' in repeat.definition);
    assert.equal(repeat.definition.repeat.execution, 'persistedChild');
    assert.equal(repeat.definition.repeat.maxIterations, 10);
    assert.equal(repeat.definition.repeat.until, '${accumulator.stop}');
    assert.deepEqual(repeat.definition.repeat.with, {
        accumulator: '${accumulator}',
        iteration: '${iteration}',
    });
    assert.deepEqual(graph.literalChildWorkflowNames, ['fixture.repair-round']);
    assert.equal(graph.effects.some((effect) =>
        effect.stepId === 'repair'
        && effect.kind === 'child_workflow'
        && effect.childWorkflowName === 'fixture.repair-round'
    ), true);
});

void test('sessions fixture preserves fresh, forked, and disabled session policies', () => {
    const {graph} = compileFixture('sessions.yaml');
    const research = requireNode(graph, 'research');
    const review = requireNode(graph, 'review');
    const summarize = requireNode(graph, 'summarize');
    assert.ok('agent' in research.definition);
    assert.ok('agent' in review.definition);
    assert.ok('agent' in summarize.definition);
    assert.deepEqual(research.definition.session, {
        bindTo: '${inputs}',
        policy: 'prefer',
        strategy: 'fresh',
    });
    assert.deepEqual(review.definition.session, {
        bindTo: '${inputs}',
        policy: 'required',
        strategy: 'fork',
        from: '${steps.research.sessionRef}',
    });
    assert.deepEqual(summarize.definition.session, {policy: 'disabled'});
    assertEdge(graph, 'research', 'review', 'data');
    assertEdge(graph, 'review', 'summarize', 'data');
    assert.equal(graph.effects.filter((effect) => effect.kind === 'model_call').length, 3);
});

void test('question fixture compiles one durable wait with bounded quorum policy', () => {
    const {graph} = compileFixture('question-wait.yaml');
    const clarify = requireNode(graph, 'clarify');
    assert.equal(clarify.kind, 'questionSet');
    assert.ok('questionSet' in clarify.definition);
    assert.equal(clarify.definition.questionSet.policy, 'quorum');
    assert.deepEqual(clarify.definition.questionSet.responders, [
        'user-alpha',
        'user-beta',
        'user-gamma',
    ]);
    assert.equal(clarify.definition.questionSet.quorum, 2);
    const questions = clarify.definition.questionSet.questions;
    assert.ok(Array.isArray(questions));
    assert.equal(questions[0]?.required, true);
    assert.equal(questions[1]?.required, false);
    assert.deepEqual(clarify.effectKinds, ['question_wait']);
});

void test('action fixture lowers mutation Tools to durable normal and critical actions', () => {
    const {graph} = compileFixture('action-approvals.yaml');
    const inspect = requireNode(graph, 'inspectActions');
    const mutate = requireNode(graph, 'mutateActions');
    const notify = requireNode(graph, 'notifyExternal');
    assert.equal(inspect.kind, 'tool');
    assert.equal(mutate.kind, 'tool');
    assert.equal(notify.kind, 'tool');
    assert.ok('tool' in inspect.definition);
    assert.ok('tool' in mutate.definition);
    assert.ok('tool' in notify.definition);
    assert.equal(inspect.definition.mutation?.executionApproval, 'normal');
    assert.equal(mutate.definition.mutation?.executionApproval, 'critical');
    assert.equal(notify.definition.mutation?.executionApproval, 'critical');
    assert.equal(inspect.definition.mutation?.actionId, 'invoke');
    assert.deepEqual(
        graph.effects.map((effect) => ({
            actionId: effect.actionId,
            declaredEffect: effect.declaredEffect,
            kind: effect.kind,
        })),
        [
            {actionId: 'invoke', declaredEffect: 'external_mutation', kind: 'external_action'},
            {
                actionId: 'invoke',
                declaredEffect: 'external_mutation',
                kind: 'external_action',
            },
            {
                actionId: 'invoke',
                declaredEffect: 'external_mutation',
                kind: 'external_action',
            },
        ],
    );
    assertEdge(graph, 'inspectActions', 'mutateActions', 'data');
    assertEdge(graph, 'mutateActions', 'notifyExternal', 'sequence');
});

void test('partial outcome fixture compiles the declarative restart-safe policy subset', () => {
    const {graph} = compileFixture('partial-outcome-recovery-policy.yaml');
    assert.equal(graph.runtimePolicy.exhaustion, 'partial_if_supported');
    assert.equal(graph.runtimePolicy.retry.readOnlyRetries, 0);
    assert.equal(graph.runtimePolicy.retry.agentOutputRetries, 0);
    assert.equal(graph.runtimePolicy.retry.mutationRetries, 0);
    assert.equal(graph.runtimePolicy.dependencyWait.maxSuspendedMs, 300_000);
    assert.equal(graph.limits.agentCalls, 0);
    assert.equal(graph.limits.parallelSteps, 0);
    assert.equal(graph.limits.selectedItems, 0);
    assert.deepEqual(graph.partialOutcome, {
        discriminatorPath: '$.outcome',
        literal: 'partial',
        completedItemIdsPath: '$.completedItemIds',
        missingItemIdsPath: '$.missingItemIds',
    });
});
