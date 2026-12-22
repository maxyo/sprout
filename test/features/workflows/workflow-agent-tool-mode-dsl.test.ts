import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';

void test('an agent step carries its read-only tool mode and delegate allowlist', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'jira-report',
        inputSchema: 'sprout://contracts/input',
        outputSchema: 'sprout://contracts/output',
        steps: {
            report: {
                agent: 'jira-reader',
                toolMode: 'read_only',
                delegates: ['@sprout/scm/scm-master'],
                with: {request: 'summarize the sprint'},
                outputSchema: 'sprout://contracts/output',
            },
        },
        returns: null,
    });

    const node = graph.nodes[0];
    assert.ok(node && 'agent' in node.definition);
    assert.equal(node.definition.toolMode, 'read_only');
    assert.deepEqual(node.definition.delegates, ['@sprout/scm/scm-master']);
});

void test('an agent step defaults to the full tool catalog', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'jira-report',
        inputSchema: 'sprout://contracts/input',
        outputSchema: 'sprout://contracts/output',
        steps: {
            report: {
                agent: 'jira-reader',
                with: {request: 'summarize the sprint'},
                outputSchema: 'sprout://contracts/output',
            },
        },
        returns: null,
    });

    const node = graph.nodes[0];
    assert.ok(node && 'agent' in node.definition);
    assert.equal(node.definition.toolMode, undefined);
    assert.equal(node.definition.delegates, undefined);
});

void test('an agent step rejects an unknown tool mode and a duplicate delegate', () => {
    for (const body of [
        {toolMode: 'reads'},
        {delegates: []},
        {delegates: ['@sprout/scm/scm-master', '@sprout/scm/scm-master']},
    ]) {
        assert.throws(() => compileWorkflowDsl({
            dslVersion: 3,
            name: 'jira-report',
            inputSchema: 'sprout://contracts/input',
            outputSchema: 'sprout://contracts/output',
            steps: {
                report: {
                    agent: 'jira-reader',
                    ...body,
                    with: {request: 'summarize the sprint'},
                    outputSchema: 'sprout://contracts/output',
                },
            },
            returns: null,
        }));
    }
});

void test('tool mode and delegates belong to agent steps only', () => {
    for (const body of [{toolMode: 'read_only'}, {delegates: ['@sprout/scm/scm-master']}]) {
        assert.throws(() => compileWorkflowDsl({
            dslVersion: 3,
            name: 'jira-report',
            inputSchema: 'sprout://contracts/input',
            outputSchema: 'sprout://contracts/output',
            steps: {
                child: {
                    workflow: 'nested-report',
                    ...body,
                    with: {request: 'summarize the sprint'},
                },
            },
            returns: null,
        }));
        assert.throws(() => compileWorkflowDsl({
            dslVersion: 3,
            name: 'jira-report',
            inputSchema: 'sprout://contracts/input',
            outputSchema: 'sprout://contracts/output',
            steps: {
                literal: {
                    value: {request: 'summarize the sprint'},
                    ...body,
                },
            },
            returns: null,
        }));
    }
});
