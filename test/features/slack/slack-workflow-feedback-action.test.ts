import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import type {SlackInteractionService} from '../../../src/features/slack/conversation/slack-interaction.service';
import type {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import {SlackBoltService} from '../../../src/features/slack/entrypoint/slack-bolt.service';
import {ACTION_IDS} from '../../../src/features/slack/ui/block-kit';

type ActionHandler = (args: {
    ack(): Promise<void>;
    action: {value?: string};
    body: {user: {id: string}};
    respond(message: unknown): Promise<void>;
}) => Promise<void>;

void test('workflow feedback action acks and saves without a confirmation message', async () => {
    const calls: unknown[] = [];
    const handler = feedbackHandler({
        async handleWorkflowFeedback(userId: string, input: unknown) {
            calls.push({userId, input});
            return 'saved';
        },
    } as unknown as SlackConversationService);
    let acknowledgements = 0;
    const responses: unknown[] = [];
    await handler({
        async ack() { acknowledgements += 1; },
        action: {value: JSON.stringify({workflowRunId: 'run-1', rating: 'positive'})},
        body: {user: {id: 'U1'}},
        async respond(message: unknown) { responses.push(message); },
    });

    assert.equal(acknowledgements, 1);
    assert.deepEqual(calls, [{
        userId: 'U1',
        input: {workflowRunId: 'run-1', rating: 'positive'},
    }]);
    assert.deepEqual(responses, []);
});

void test('workflow feedback action rejects malformed values without persistence', async () => {
    let saveCalls = 0;
    const handler = feedbackHandler({
        async handleWorkflowFeedback() {
            saveCalls += 1;
            return 'saved';
        },
    } as unknown as SlackConversationService);
    const responses: unknown[] = [];
    await handler({
        async ack() {},
        action: {value: '{"workflowRunId":"run-1","rating":"invalid"}'},
        body: {user: {id: 'U1'}},
        async respond(message: unknown) { responses.push(message); },
    });
    assert.equal(saveCalls, 0);
    assert.deepEqual(responses, [{
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Некорректная оценка workflow.',
    }]);
});

function feedbackHandler(conversation: SlackConversationService): ActionHandler {
    const handlers = new Map<string, ActionHandler>();
    const service = new SlackBoltService(
        {} as AppConfig,
        conversation,
        {} as SlackApprovalGateway,
        {} as SlackInteractionService,
    );
    const app = {
        action(actionId: string, handler: ActionHandler) {
            handlers.set(actionId, handler);
        },
        view() {},
    };
    (service as unknown as {app: unknown}).app = app;
    (service as unknown as {registerWorkflowActions(): void}).registerWorkflowActions();
    const handler = handlers.get(ACTION_IDS.wfReportFeedback);
    assert.ok(handler);
    return handler;
}
