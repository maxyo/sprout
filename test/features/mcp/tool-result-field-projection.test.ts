import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    projectToolResultFields,
    ToolResultFieldsSchema,
} from '../../../src/features/mcp/tools/tool-result-field-projection';

void test('tool result field projection keeps selected nested fields across arrays', () => {
    const result = projectToolResultFields({
        workflows: [
            {name: 'review', description: 'Review code', canRun: true, digest: 'hidden'},
            {name: 'develop', canRun: false, digest: 'hidden'},
        ],
        internal: 'hidden',
    }, [
        'workflows.*.name',
        'workflows.*.description',
        'workflows.*.canRun',
    ]);

    assert.deepEqual(result, {
        workflows: [
            {name: 'review', description: 'Review code', canRun: true},
            {name: 'develop', canRun: false},
        ],
    });
});

void test('tool result field projection keeps a selected subtree intact', () => {
    const schema = {type: 'object', properties: {repository: {type: 'string'}}};
    assert.deepEqual(projectToolResultFields({
        success: true,
        workflow: {name: 'review', inputSchema: schema, outputSchema: {}},
    }, ['success', 'workflow.name', 'workflow.inputSchema']), {
        success: true,
        workflow: {name: 'review', inputSchema: schema},
    });
});

void test('tool result field schema bounds and validates reusable field masks', () => {
    assert.equal(ToolResultFieldsSchema.safeParse([
        'workflows.*.ref',
        'workflows.*.name',
    ]).success, true);
    assert.equal(ToolResultFieldsSchema.safeParse(['workflow..name']).success, false);
    assert.equal(ToolResultFieldsSchema.safeParse(['workflow.__proto__.name']).success, false);
    assert.equal(ToolResultFieldsSchema.safeParse(['workflow.name', 'workflow.name']).success, false);
    assert.equal(ToolResultFieldsSchema.safeParse([]).success, false);
    assert.equal(ToolResultFieldsSchema.safeParse(
        Array.from({length: 65}, (_, index) => `field${index}`),
    ).success, false);
});
