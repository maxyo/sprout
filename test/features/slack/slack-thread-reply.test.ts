import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EventEmitter2} from '@nestjs/event-emitter';
import type {AgentService} from '../../../src/features/agents/runtime/agent.service';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {ChannelSettingsMenuService} from '../../../src/features/channels/core/settings/channel-settings-menu.service';
import type {ConversationTurnQueueService} from '../../../src/features/channels/core/queue/conversation-turn-queue.service';
import type {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import type {
    WorkflowThreadReplyInput,
    WorkflowThreadReplyRoute,
    WorkflowThreadReplyRouterService,
} from '../../../src/features/channels/core/workflow-thread-reply-router.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import {ACTION_IDS, buildWorkflowDialogQuestionBlocks} from '../../../src/features/slack/ui/block-kit';
import {createUserEntity} from '../../helpers/user.helper';

type Harness = {
    service: SlackConversationService;
    routed: WorkflowThreadReplyInput[];
    reactions: Array<[string, string, string]>;
    enqueued: unknown[];
};

function harness(route: WorkflowThreadReplyRoute): Harness {
    const routed: WorkflowThreadReplyInput[] = [];
    const reactions: Array<[string, string, string]> = [];
    const enqueued: unknown[] = [];
    const user = createUserEntity({userId: 'user-1', teamId: 'core', onboardingCompletedAt: new Date(0)});
    const service = new SlackConversationService(
        {
            isEnabled: () => true,
            async addReaction(channelId: string, ts: string, emoji: string) {
                reactions.push([channelId, ts, emoji]);
            },
        } as unknown as SlackClientService,
        {} as AgentService,
        {} as PromptsBuilderService,
        {async findByIdentity() { return user; }} as unknown as UserService,
        {} as ChannelSettingsMenuService,
        {} as EventEmitter2,
        {} as WorkflowInteractionService,
        {
            async enqueueUserMessage(input: unknown) {
                enqueued.push(input);
                return {entry: {id: 'queue-1'}, created: true};
            },
        } as unknown as ConversationTurnQueueService,
        null,
        undefined,
        undefined,
        undefined,
        {
            async tryRoute(input: WorkflowThreadReplyInput) {
                routed.push(input);
                return route;
            },
        } as unknown as WorkflowThreadReplyRouterService,
    );
    return {service, routed, reactions, enqueued};
}

function channelMessage(event: Record<string, unknown>) {
    return {
        body: {event_id: 'evt-1', team_id: 'T1'},
        context: {botUserId: 'UBOT'},
        event: {
            type: 'message',
            channel: 'C1',
            channel_type: 'channel',
            user: 'U1',
            text: '<@UBOT> billing service',
            ts: '1700000001.000200',
            thread_ts: '1700000000.000100',
            ...event,
        },
    } as unknown as Parameters<SlackConversationService['handleChannelThreadMessage']>[0];
}

void test('a channel thread reply goes only to the dialog router and is marked with eyes', async () => {
    const {service, routed, reactions, enqueued} = harness({routed: true, status: 'answered'});
    await service.handleChannelThreadMessage(channelMessage({}));
    assert.deepEqual(routed, [{
        channel: 'slack',
        channelId: 'C1',
        threadId: '1700000000.000100',
        externalUserId: 'U1',
        externalMessageId: '1700000001.000200',
        text: 'billing service',
    }]);
    assert.deepEqual(reactions, [['C1', '1700000001.000200', 'eyes']]);
    assert.equal(enqueued.length, 0);
});

void test('channel messages outside a thread, from bots or with a subtype are ignored', async () => {
    const {service, routed} = harness({routed: true, status: 'answered'});
    await service.handleChannelThreadMessage(channelMessage({thread_ts: undefined}));
    await service.handleChannelThreadMessage(channelMessage({thread_ts: '1700000001.000200'}));
    await service.handleChannelThreadMessage(channelMessage({bot_id: 'B1'}));
    await service.handleChannelThreadMessage(channelMessage({subtype: 'message_changed'}));
    await service.handleChannelThreadMessage(channelMessage({channel_type: 'im'}));
    assert.equal(routed.length, 0);
});

void test('an unrouted thread message is not enqueued and gets no reaction', async () => {
    const {service, reactions, enqueued} = harness({routed: false, reason: 'not_bound'});
    await service.handleChannelThreadMessage(channelMessage({}));
    assert.equal(reactions.length, 0);
    assert.equal(enqueued.length, 0);
});

void test('a mention answering a bound dialog is not enqueued as an assistant turn', async () => {
    const answered = harness({routed: true, status: 'duplicate'});
    await answered.service.handleAppMention({
        body: {event_id: 'evt-2', team_id: 'T1'},
        context: {botUserId: 'UBOT'},
        event: {
            channel: 'C1',
            user: 'U1',
            text: '<@UBOT> billing service',
            ts: '1700000001.000200',
            thread_ts: '1700000000.000100',
        },
    } as unknown as Parameters<SlackConversationService['handleAppMention']>[0]);
    assert.equal(answered.routed.length, 1);
    assert.equal(answered.enqueued.length, 0);
    assert.equal(answered.reactions.length, 0);

    const unbound = harness({routed: false, reason: 'not_bound'});
    await unbound.service.handleAppMention({
        body: {event_id: 'evt-3', team_id: 'T1'},
        context: {botUserId: 'UBOT'},
        event: {
            channel: 'C1',
            user: 'U1',
            text: '<@UBOT> hello',
            ts: '1700000002.000300',
            thread_ts: '1700000000.000100',
        },
    } as unknown as Parameters<SlackConversationService['handleAppMention']>[0]);
    assert.equal(unbound.enqueued.length, 1);
});

void test('a dialog question renders as a thread message with form and finish buttons', () => {
    const blocks = buildWorkflowDialogQuestionBlocks('Which *service*?', 'run-1') as Array<Record<string, unknown>>;
    assert.deepEqual(blocks[0], {type: 'section', text: {type: 'mrkdwn', text: 'Which *service*?'}});
    const actions = blocks.find((block) => block.type === 'actions') as {elements: Array<Record<string, unknown>>};
    assert.deepEqual(actions.elements.map((element) => [element.action_id, element.value]), [
        [ACTION_IDS.wfAnswerQuestions, 'run-1'],
        [ACTION_IDS.wfDialogFinish, 'run-1'],
    ]);
    const long = buildWorkflowDialogQuestionBlocks('word '.repeat(2_000), 'run-1') as Array<Record<string, unknown>>;
    assert.ok(long.filter((block) => block.type === 'section').length > 1);
});
