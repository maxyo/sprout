import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    assertWorkflowReachabilityMatchesGraphs,
    assertWorkflowReachabilityMatchesGraphsAsync,
    buildWorkflowReachabilityAttestation,
    resolveWorkflowGraphReachability,
    resolveWorkflowGraphReachabilityAsync,
    WorkflowReachabilityError,
} from '../../../src/features/workflows/engine/reachability';
import {closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {createWorkflowScriptTypeEnvironmentDescriptor} from '../../../src/features/workflows/engine/workflow-script-type-environment';

after(() => { closeWorkflowScriptPool(); });

function compileGraph(steps: Readonly<Record<string, unknown>>) {
    return compileWorkflowDsl({
        dslVersion: 3,
        name: 'reachability-async',
        inputSchema: 'sprout://contracts/reachability-input',
        outputSchema: 'sprout://contracts/reachability-output',
        steps,
        returns: null,
    }, {
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'inputs', type: '{route: string; enabled: boolean}'},
                {name: 'steps', type: '{seed: {output: boolean}}'},
            ],
        }),
    });
}

void test('async and sync reachability attestations agree with dynamic and immutable guards', async () => {
    const graph = compileGraph({
        seed: {value: true},
        guarded: {when: '${inputs.enabled}', value: 'guarded'},
        dynamic: {when: '${steps.seed.output}', value: 'dynamic'},
        route: {branch: {
            value: '${inputs.route}',
            allowedValues: ['one', 'two'],
            cases: [{value: 'one', target: {step: 'first'}}],
            default: {step: 'second'},
        }},
        first: {value: 1},
        second: {value: 2},
    });
    for (const inputs of [{route: 'one', enabled: true}, {route: 'two', enabled: false}]) {
        const sync = resolveWorkflowGraphReachability({graph, inputs});
        const asyncResult = await resolveWorkflowGraphReachabilityAsync({graph, inputs});
        assert.deepEqual(asyncResult, sync);
        assert.deepEqual(sync.dynamicStepIds, ['dynamic']);
        const attestation = buildWorkflowReachabilityAttestation(stableSha256(inputs), [sync]);
        assert.deepEqual(
            buildWorkflowReachabilityAttestation(stableSha256(inputs), [asyncResult]),
            attestation,
        );
        const input = {attestation, rootWorkflowName: graph.name, rootInputs: inputs,
            definitions: [{name: graph.name, graph}]};
        assertWorkflowReachabilityMatchesGraphs(input);
        await assertWorkflowReachabilityMatchesGraphsAsync(input);
        await assert.rejects(assertWorkflowReachabilityMatchesGraphsAsync({
            ...input, rootInputs: {...inputs, enabled: !inputs.enabled},
        }), /input digest/u);
    }
    assert.deepEqual(
        await resolveWorkflowGraphReachabilityAsync({graph, inputs: undefined}),
        resolveWorkflowGraphReachability({graph, inputs: undefined}),
    );
});

void test('branch-pruned guards and nested branch values are never evaluated in either mode', async () => {
    const graph = compileGraph({
        route: {branch: {
            value: '${inputs.route}',
            cases: [{value: 'one', target: {step: 'first'}}],
            default: {step: 'unselected'},
        }},
        first: {value: true},
        unselected: {
            when: '${(() => { throw "pruned guard evaluated"; })()}',
            branch: {
                value: '${(() => { throw "pruned branch evaluated"; })()}',
                cases: [{value: true, target: {step: 'nested'}}],
                default: {step: 'nested'},
            },
        },
        nested: {when: '${(() => { throw "nested guard evaluated"; })()}', value: true},
    });
    const input = {graph, inputs: {route: 'one', enabled: true}};
    const sync = resolveWorkflowGraphReachability(input);
    assert.deepEqual(sync.prunedStepIds, ['nested', 'unselected']);
    assert.deepEqual(await resolveWorkflowGraphReachabilityAsync(input), sync);
});

void test('async reachability leaves the event loop responsive and bounds a looping guard', async () => {
    const graph = compileGraph({
        guarded: {when: '${(() => { while (true) {} })()}', value: true},
    });
    let settled = false;
    const pending = resolveWorkflowGraphReachabilityAsync({graph, inputs: undefined}, {timeoutMs: 50});
    const checked = assert.rejects(pending, (error: unknown) => {
        settled = true;
        return error instanceof WorkflowReachabilityError
            && /timed out|interrupted|deadline/u.test(String(error.cause));
    });
    await nextTurn();
    assert.equal(settled, false);
    await checked;
});

void test('async reachability cancels an in-flight guard and the next analysis still succeeds', async () => {
    const graph = compileGraph({
        guarded: {when: '${(() => { while (true) {} })()}', value: true},
    });
    const controller = new AbortController();
    const pending = resolveWorkflowGraphReachabilityAsync({graph, inputs: undefined}, {
        timeoutMs: 10_000,
        signal: controller.signal,
    });
    const checked = assert.rejects(pending, (error: unknown) =>
        error instanceof WorkflowReachabilityError && /abort/u.test(String(error.cause))
    );
    await nextTurn();
    controller.abort();
    await checked;
    const nextGraph = compileGraph({guarded: {when: '${inputs.enabled}', value: true}});
    const result = await resolveWorkflowGraphReachabilityAsync({
        graph: nextGraph, inputs: {enabled: true, route: 'one'},
    });
    assert.deepEqual(result.reachableStepIds, ['guarded']);
});
