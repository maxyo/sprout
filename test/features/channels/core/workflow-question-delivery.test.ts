import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    parseWorkflowActionApprovalDelivery,
    parseWorkflowQuestionDelivery,
    renderWorkflowQuestionPrompt,
} from '../../../../src/features/channels/core/workflow-question-delivery';

const destination = {
    channel: 'slack',
    context: {
        channel: 'slack',
        channelId: 'C1',
        threadId: '171.1',
        externalUserId: 'U1',
        userId: 'canonical-user',
        tenantId: 'T1',
        isDirectMessage: false,
    },
} as const;

const payload = {
    kind: 'workflow_question',
    workflowRunId: 'run-1',
    workflowName: 'catalog-review',
    questionSetId: 'questions-1',
    questionSetRevision: 2,
    waitRequestId: 'wait-1',
    questions: [{id: 'scope', text: 'Which scope?'}],
    expiresAt: '2026-07-28T08:00:00.000Z',
} as const;

void test('workflow question delivery contract keeps the exact resumable tuple', () => {
    const delivery = parseWorkflowQuestionDelivery(destination, payload, 'slack');
    assert.ok(delivery);
    assert.equal(delivery.payload.questionSetId, 'questions-1');
    assert.equal(delivery.payload.questionSetRevision, 2);
    assert.equal(delivery.payload.waitRequestId, 'wait-1');
    assert.equal(
        parseWorkflowQuestionDelivery(destination, payload, 'telegram'),
        null,
    );
    assert.equal(parseWorkflowQuestionDelivery({
        ...destination.context,
        channel: 'slack',
    }, payload, 'slack'), null);
});

void test('workflow question renderer exposes a channel answer command and tuple', () => {
    const delivery = parseWorkflowQuestionDelivery(destination, payload, 'slack');
    assert.ok(delivery);
    const prompt = renderWorkflowQuestionPrompt(delivery, '$workflow');
    assert.match(
        prompt,
        /\$workflow answer run-1 questions-1 2 wait-1 <JSON answer>/u,
    );
    assert.match(prompt, /Question set: `questions-1` revision `2`/u);
    assert.match(prompt, /Wait request: `wait-1`/u);
    assert.match(prompt, /Which scope\?/u);
});

void test('workflow question renderer keeps question text inside its code fence', () => {
    const delivery = parseWorkflowQuestionDelivery(destination, {
        ...payload,
        questions: [{id: 'scope', text: '```@channel'}],
    }, 'slack');
    assert.ok(delivery);
    const prompt = renderWorkflowQuestionPrompt(delivery, '$workflow');
    assert.doesNotMatch(prompt, /```@channel/u);
    assert.match(prompt, /``\u200b`@channel/u);
});

void test('workflow action approval delivery uses the same exact channel destination', () => {
    const delivery = parseWorkflowActionApprovalDelivery(destination, {
        kind: 'action_approval',
        workflowRunId: 'run-1',
        workflowName: 'catalog-review',
        actionSetId: 'action-set-1',
        actionName: 'workflow.action_set',
        level: 'critical',
        args: {
            actionDigest: 'sha256:abc',
            actions: [{id: 'publish', operation: 'example.publish'}],
        },
    }, 'slack');

    assert.ok(delivery);
    assert.equal(delivery.destination.context.userId, 'canonical-user');
    assert.equal(delivery.payload.actionSetId, 'action-set-1');
    assert.equal(delivery.payload.level, 'critical');
    assert.equal(parseWorkflowActionApprovalDelivery(destination, {
        kind: 'workflow_action_approval',
        workflowRunId: 'run-1',
        workflowName: 'catalog-review',
        actionSetId: 'action-set-1',
        actionName: 'workflow.action_set',
        level: 'critical',
        args: {},
    }, 'slack'), null);
});
