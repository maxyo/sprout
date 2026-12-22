import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildWorkflowResultMessage} from '../../../src/features/slack/ui/block-kit/workflows-modals';

void test('buildWorkflowResultMessage renders values without a raw JSON dump', () => {
    const message = buildWorkflowResultMessage(
        {responseText: 'hello world'},
        {workflowRunId: 'engine-run-1'},
    );

    assert.equal(message.text, 'Workflow завершён. Run ID: engine-run-1');
    const blocks = message.blocks as Array<{
        text?: {text?: string};
        elements?: Array<{text?: string}>;
    }>;
    assert.ok(blocks.some((block) => block.text?.text?.includes('hello world')));
    assert.ok(blocks.some((block) =>
        block.elements?.some((element) => element.text?.includes('engine-run-1'))
    ));
});

void test('buildWorkflowResultMessage includes the persisted engine run id', () => {
    const message = buildWorkflowResultMessage(
        {responseText: 'hello world'},
        {workflowRunId: 'engine-run-1'},
    );

    assert.equal(message.text, 'Workflow завершён. Run ID: engine-run-1');
    const blocks = message.blocks as Array<{
        text?: {text?: string};
        elements?: Array<{text?: string}>;
    }>;
    assert.ok(blocks.some((block) =>
        block.elements?.some((element) =>
            element.text?.includes('Workflow run ID: `engine-run-1`')
        )
    ));
});
