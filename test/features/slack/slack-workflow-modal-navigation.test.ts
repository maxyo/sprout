import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BlockAction} from '@slack/bolt';
import {WebAPIPlatformError, type WebClient} from '@slack/web-api';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import type {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import type {SlackInteractionService} from '../../../src/features/slack/conversation/slack-interaction.service';
import {SlackBoltService} from '../../../src/features/slack/entrypoint/slack-bolt.service';

void test('workflow modal navigation replaces the current view when the Slack push stack is full', async () => {
    const updates: unknown[] = [];
    const client = {
        views: {
            async push() {
                throw new WebAPIPlatformError({ok: false, error: 'push_limit_reached'});
            },
            async update(input: unknown) {
                updates.push(input);
            },
        },
    } as unknown as WebClient;
    const service = new SlackBoltService(
        {} as AppConfig,
        {} as SlackConversationService,
        {} as SlackApprovalGateway,
        {} as SlackInteractionService,
    );
    const view = {
        type: 'modal',
        title: {type: 'plain_text', text: 'Шаг workflow'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: [],
    };

    await (service as unknown as {
        pushWorkflowView(
            client: WebClient,
            body: BlockAction,
            triggerId: string,
            view: unknown,
        ): Promise<void>;
    }).pushWorkflowView(
        client,
        {view: {id: 'V-current', hash: 'hash-current'}} as BlockAction,
        'trigger-1',
        view,
    );

    assert.deepEqual(updates, [{
        view_id: 'V-current',
        hash: 'hash-current',
        view,
    }]);
});
