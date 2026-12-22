import assert from 'node:assert/strict';
import test from 'node:test';
import type {EventEmitter2} from '@nestjs/event-emitter';
import {WebAPIPlatformError} from '@slack/web-api';
import type {AgentService} from '../../../src/features/agents/runtime/agent.service';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {ChannelSettingsMenuService} from '../../../src/features/channels/core/settings/channel-settings-menu.service';
import type {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import type {ConversationTurnQueueService} from '../../../src/features/channels/core/queue/conversation-turn-queue.service';
import {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import type {ChatContext} from '../../../src/features/channels/core/contracts/chat.types';
import type {
    ConversationTurnUserMessage,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.contracts';
import {createUserEntity} from '../../helpers/user.helper';

type SuggestedPromptsRequest = {
    channel_id?: string;
    thread_ts?: string;
    title?: string;
    prompts: Array<{title: string; message: string}>;
};

void test('agent Messages tab publishes default prompts without a thread timestamp', async () => {
    const requests: SuggestedPromptsRequest[] = [];
    const service = createService();

    await service.handleAgentMessagesOpened({
        eventId: 'event-home',
        channelId: 'D1',
        userId: 'U1',
        setSuggestedPrompts: async (request) => {
            requests.push({channel_id: 'D1', ...request});
        },
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.channel_id, 'D1');
    assert.equal(requests[0]?.thread_ts, undefined);
    assert.equal(requests[0]?.prompts.length, 3);
});

void test('a queued DM turn publishes model prompts at Messages-tab scope', async () => {
    const requests: SuggestedPromptsRequest[] = [];
    const replies: string[] = [];
    const enqueued: EnqueuedTurn[] = [];
    const service = createService({
        enqueued,
        agent: {
            async run() {
                return {
                    status: 'completed',
                    result: 'Done.',
                    suggestedPrompts: [{title: 'Continue', message: 'Continue the task'}],
                    sessionId: 'session-1',
                    runId: 1,
                };
            },
        } as unknown as AgentService,
        slackClient: {
            isEnabled: () => true,
            fetchThreadMessages: async () => [],
            postReply: async (_channel: string, text: string) => {
                replies.push(text);
            },
            postReplyAndGetTs: async (_channel: string, text: string) => {
                replies.push(text);
                return '1710000000.900';
            },
            setAssistantStatus: async () => {},
            setAssistantTitle: async () => {},
            setAssistantSuggestedPrompts: async (
                channelId: string,
                threadTs: string,
                prompts: Array<{title: string; message: string}>,
                title?: string,
            ) => {
                requests.push({channel_id: channelId, thread_ts: threadTs, title, prompts});
            },
        } as unknown as SlackClientService,
    });

    await service.handleDirectMessage(directMessageArgs());
    await runQueuedTurn(service, enqueued);

    assert.deepEqual(replies, ['Done.']);
    assert.deepEqual(requests, [{
        channel_id: 'D1',
        thread_ts: '1710000000.001',
        title: 'Дальше можно:',
        prompts: [{title: 'Continue', message: 'Continue the task'}],
    }]);
});

void test('a queued DM turn disables Slack Assistant features after not_agent_app without failing the reply', async () => {
    const assistantCalls: string[] = [];
    const replies: string[] = [];
    const enqueued: EnqueuedTurn[] = [];
    const service = createService({
        enqueued,
        agent: {
            async run() {
                return {
                    status: 'completed',
                    result: 'Done.',
                    threadTitle: 'Completed task',
                    suggestedPrompts: [{title: 'Continue', message: 'Continue the task'}],
                    sessionId: 'session-1',
                    runId: 1,
                };
            },
        } as unknown as AgentService,
        slackClient: {
            isEnabled: () => true,
            fetchThreadMessages: async () => [],
            postReply: async (_channel: string, text: string) => {
                replies.push(text);
            },
            postReplyAndGetTs: async (_channel: string, text: string) => {
                replies.push(text);
                return '1710000000.900';
            },
            setAssistantStatus: async () => {
                assistantCalls.push('status');
                throw new WebAPIPlatformError({ok: false, error: 'not_agent_app'});
            },
            setAssistantTitle: async () => {
                assistantCalls.push('title');
            },
            setAssistantSuggestedPrompts: async () => {
                assistantCalls.push('prompts');
            },
        } as unknown as SlackClientService,
    });

    await service.handleDirectMessage(directMessageArgs());
    await runQueuedTurn(service, enqueued);

    assert.deepEqual(replies, ['Done.']);
    // The first `not_agent_app` disables every later assistant affordance for this process.
    assert.deepEqual(assistantCalls, ['status']);
});

type EnqueuedTurn = {chat: ChatContext; message: ConversationTurnUserMessage};

function directMessageArgs(): Parameters<SlackConversationService['handleDirectMessage']>[0] {
    return {
        body: {event_id: 'event-message', team_id: 'T1'},
        event: {
            channel: 'D1',
            channel_type: 'im',
            user: 'U1',
            text: 'Do the task',
            ts: '1710000000.001',
        },
        client: {assistant: {threads: {}}},
    } as unknown as Parameters<SlackConversationService['handleDirectMessage']>[0];
}

/** Replays what the processor does with a persisted message: execute, then deliver. */
async function runQueuedTurn(
    service: SlackConversationService,
    enqueued: readonly EnqueuedTurn[],
): Promise<void> {
    assert.equal(enqueued.length, 1);
    const request = {
        kind: 'user_messages' as const,
        batchId: 'batch-1',
        conversationKey: 'slack:T1:D1:1710000000.001',
        chat: enqueued[0].chat,
        messages: [{
            queueId: 'queue-1',
            messageId: enqueued[0].message.messageId,
            eventId: enqueued[0].message.eventId,
            text: enqueued[0].message.text,
            createdAt: enqueued[0].message.createdAt,
            attachments: [],
        }],
    };
    const execution = await service.executeTurn(request, new AbortController().signal);
    await service.deliverTurn(request, execution);
}

function createService(overrides: {
    agent?: AgentService;
    slackClient?: SlackClientService;
    enqueued?: EnqueuedTurn[];
} = {}): SlackConversationService {
    const slackClient = overrides.slackClient ?? {
        isEnabled: () => true,
    } as unknown as SlackClientService;
    const agent = overrides.agent ?? {} as AgentService;
    const prompts = {
        getDirectionPrompt: () => null,
        getDirectionLanguage: () => null,
        buildConversationSystemPrompt: () => 'system',
        buildConversationPrompt: async () => 'prompt',
    } as unknown as PromptsBuilderService;
    const users = {
        getOrCreate: async () => createUserEntity({
            userId: 'user-1',
            onboardingCompletedAt: new Date(0),
        }),
        findByIdentity: async () => createUserEntity({
            userId: 'user-1',
            onboardingCompletedAt: new Date(0),
        }),
    } as unknown as UserService;
    return new SlackConversationService(
        slackClient,
        agent,
        prompts,
        users,
        {} as ChannelSettingsMenuService,
        {on() {}, off() {}} as unknown as EventEmitter2,
        {} as WorkflowInteractionService,
        {
            recentPublicHistory: async () => [],
            async enqueueUserMessage(input: EnqueuedTurn) {
                overrides.enqueued?.push(input);
                return {entry: {id: 'queue-1'}, created: true};
            },
        } as unknown as ConversationTurnQueueService,
    );
}
