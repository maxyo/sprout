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
    body: {user: {id: string}; trigger_id: string};
    client: {
        views: {
            push(input: unknown): Promise<unknown>;
            update(input: unknown): Promise<unknown>;
        };
    };
}) => Promise<void>;

void test('step details action captures the trigger before loading and renders errors in the modal', async () => {
    const events: string[] = [];
    const handler = stepDetailsHandler({
        async handleWorkflowStepReport() {
            events.push('load');
            throw new Error('invalid persisted presentation');
        },
    } as unknown as SlackConversationService);
    let acknowledgements = 0;
    const updates: unknown[] = [];

    await handler({
        async ack() { acknowledgements += 1; events.push('ack'); },
        action: {
            value: JSON.stringify({
                workflowRunId: 'run-1',
                stateScope: 'review',
                stepId: 'audit',
            }),
        },
        body: {user: {id: 'U1'}, trigger_id: 'trigger-1'},
        client: {views: {
            async push() {
                events.push('push');
                return {view: {id: 'view-1'}};
            },
            async update(input: unknown) {
                events.push('update');
                updates.push(input);
                return {};
            },
        }},
    });

    assert.equal(acknowledgements, 1);
    assert.deepEqual(events, ['ack', 'push', 'load', 'update']);
    assert.match(JSON.stringify(updates), /Не удалось открыть детали шага/u);
});

function stepDetailsHandler(conversation: SlackConversationService): ActionHandler {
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
    const handler = handlers.get(ACTION_IDS.wfReportStepDetails);
    assert.ok(handler);
    return handler;
}
