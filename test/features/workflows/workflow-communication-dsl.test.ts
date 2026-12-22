import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';

void test('agent communication preserves multiple exact room memberships', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'multi-room',
        inputSchema: 'sprout://contracts/input',
        outputSchema: 'sprout://contracts/output',
        steps: {
            agent: {
                agent: 'participant',
                rooms: ['planning', 'review'],
                with: {request: 'discuss'},
                outputSchema: 'sprout://contracts/output',
            },
        },
        returns: null,
    });
    const node = graph.nodes[0];
    assert.ok(node && 'agent' in node.definition);
    assert.deepEqual(node.definition.rooms, ['planning', 'review']);
});

void test('agent communication rejects empty and duplicate room memberships', () => {
    for (const rooms of [[], ['planning', 'planning']]) {
        assert.throws(() => compileWorkflowDsl({
            dslVersion: 3,
            name: 'invalid-rooms',
            inputSchema: 'sprout://contracts/input',
            outputSchema: 'sprout://contracts/output',
            steps: {
                agent: {
                    agent: 'participant',
                    rooms,
                    with: {request: 'discuss'},
                    outputSchema: 'sprout://contracts/output',
                },
            },
            returns: null,
        }));
    }
});
