import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {QaIntegrationProviderSchema} from '../../../packages/qa/src/contracts/session';
import {
    validateWorkflowPackageCatalog,
} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {
    resolveWorkflowGraphReachability,
} from '../../../src/features/workflows/engine/reachability';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';

const PACKAGES_ROOT = path.resolve(__dirname, '..', '..', '..', 'packages');

function manualTestGraph(): ReturnType<typeof loadGraph> {
    return loadGraph();
}

function loadGraph() {
    const catalog = validateWorkflowPackageCatalog(PACKAGES_ROOT).catalog;
    const workflow = catalog.workflows.find(({name}) => name === 'manual-test');
    assert.ok(workflow, 'manual-test must be in the catalog');
    assert.equal(workflow.packageName, '@sprout/qa');
    return workflow.graph;
}

function inputs(providers: readonly string[]): WorkflowValue {
    return {
        integrations: providers.map((provider) => ({
            provider,
            purpose: `access to ${provider}`,
            repository: '',
            baseRef: '',
        })),
    };
}

void test('manual-test accepts only the installed target and source integrations', () => {
    assert.equal(QaIntegrationProviderSchema.safeParse('http-target').success, true);
    assert.equal(QaIntegrationProviderSchema.safeParse('gitlab').success, true);
    assert.equal(QaIntegrationProviderSchema.safeParse('grafana').success, false);
});

void test('omitting gitlab prunes the checkout so the run never requires that connection', () => {
    const graph = manualTestGraph();

    const withoutCode = resolveWorkflowGraphReachability({
        graph,
        inputs: inputs(['http-target']),
    });
    assert.deepEqual(withoutCode.prunedStepIds, ['code']);
    // The workspace is still created: the tester mounts it either way, and an
    // empty workspace is a stated fact rather than a missing mount.
    assert.equal(withoutCode.reachableStepIds.includes('storage'), true);

    const withCode = resolveWorkflowGraphReachability({
        graph,
        inputs: inputs(['http-target', 'gitlab']),
    });
    assert.equal(withCode.reachableStepIds.includes('code'), true);
    assert.deepEqual(withCode.prunedStepIds, []);
});

void test('manual-test keeps no pass-through workspace or code-request nodes', () => {
    const graph = manualTestGraph();
    assert.deepEqual(graph.nodes.map(({id}) => id), [
        'charter',
        'storage',
        'code',
        'session',
        'journal-final',
        'postman',
        'report',
    ]);
});

void test('the tester session is always reachable and is never a persisted child', () => {
    const graph = manualTestGraph();
    const reachability = resolveWorkflowGraphReachability({
        graph,
        inputs: inputs(['http-target']),
    });
    assert.equal(reachability.reachableStepIds.includes('session'), true);

    // A persisted child journals its tool calls under its own run id, which the
    // trace capability — keyed on the root run — would not see. The report
    // would then silently omit everything the tester did.
    for (const node of graph.nodes) {
        const definition = node.definition as Record<string, unknown>;
        if ('workflow' in definition) {
            assert.equal(
                definition.execution,
                'nested',
                `child step "${node.id}" must be nested so its tool calls stay readable`,
            );
        }
    }
});

void test('the manual-test session workflow is not published as an entrypoint', () => {
    const catalog = validateWorkflowPackageCatalog(PACKAGES_ROOT).catalog;
    const session = catalog.workflows.find(({name}) => name === 'manual-test-session');
    assert.ok(session);
    assert.equal(session.graph.entrypoint, false);

    const entrypoint = catalog.workflows.find(({name}) => name === 'manual-test');
    assert.ok(entrypoint);
    assert.equal(entrypoint.graph.entrypoint, true);
});
