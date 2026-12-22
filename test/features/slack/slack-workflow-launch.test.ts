import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EventEmitter2} from '@nestjs/event-emitter';
import type {AgentRunParams, AgentService} from '../../../src/features/agents/runtime/agent.service';
import type {ConversationAgentInput} from '../../../src/features/agents/contracts/agent.types';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {ChatContext} from '../../../src/features/channels/core/contracts/chat.types';
import type {ChannelSettingsMenuService} from '../../../src/features/channels/core/settings/channel-settings-menu.service';
import type {
    UserProfile,
    UserService,
} from '../../../src/features/identity/users/user.service';
import type {UserEntity, UserRole} from '../../../src/features/identity/users/user.entity';
import type {ConversationTurnQueueService} from '../../../src/features/channels/core/queue/conversation-turn-queue.service';
import type {ConversationTurnUserMessage} from '../../../src/features/channels/core/queue/conversation-turn-queue.contracts';
import type {TeamModulePolicyService} from '../../../src/features/modules/team-module-policy.service';
import type {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import type {SlackConversationEvent} from '../../../src/features/slack/contracts/slack.types';
import {BLOCK_IDS} from '../../../src/features/slack/ui/block-kit';
import type {
    ActiveWorkflowDefinition,
    WorkflowCatalogRegistryService,
} from '../../../src/features/workflows/catalog';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import type {
    WorkflowEngineLaunchRequest,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowQuestionSetService} from '../../../src/features/workflows/engine/state';
import type {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';
import {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import type {ConversationTraceExportService} from '../../../src/features/channels/core/trace/conversation-trace-export.service';
import {createUserEntity} from '../../helpers/user.helper';
import {parseMemoryReviewConfirmationDirective} from '../../../src/features/agents/runtime/agent-run-evidence';
import {completionObservationMatchesChat} from '../../../src/features/agents/runtime/agent-run-completed-admission';

const WORKFLOW = {
    id: 'workflow-1',
    catalogSnapshotId: 'catalog-1',
    catalogSnapshotHash: `sha256:${'1'.repeat(64)}`,
    packageName: '@sprout/workflows-core',
    packageVersion: '1.0.0',
    name: 'greet',
    sourcePath: 'workflows/greet/workflow.yaml',
    yamlDigest: `sha256:${'2'.repeat(64)}`,
    graphDigest: `sha256:${'3'.repeat(64)}`,
    inputSchema: {
        type: 'object',
        properties: {
            userMessage: {type: 'string'},
            attempts: {type: 'integer'},
        },
        required: ['userMessage'],
        additionalProperties: false,
    },
    outputSchema: {type: 'object', additionalProperties: false},
    builtAt: new Date('2026-01-01T00:00:00.000Z'),
    compiledGraph: {},
} as unknown as ActiveWorkflowDefinition;

const HIDDEN_WORKFLOW = {
    ...WORKFLOW,
    id: 'workflow-2',
    name: 'hidden',
    graphDigest: `sha256:${'4'.repeat(64)}`,
} as ActiveWorkflowDefinition;

type Reply = {text: string; blocks?: unknown[]};

type DollarCommandHarness = {
    tryHandleDollarCommand(
        event: SlackConversationEvent,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
        user: UserEntity,
    ): Promise<boolean>;
};

void test('Slack app mention removes only the trusted leading bot transport envelope', async () => {
    const enqueued: Array<{chat: ChatContext; message: ConversationTurnUserMessage}> = [];
    const storedUser = createUserEntity({
        userId: 'user-linked-1',
        teamId: 'core',
        onboardingCompletedAt: new Date(0),
    });
    const service = new SlackConversationService(
        {isEnabled: () => true} as unknown as SlackClientService,
        {} as AgentService,
        {} as PromptsBuilderService,
        {
            async findByIdentity() {
                return storedUser;
            },
        } as unknown as UserService,
        {} as ChannelSettingsMenuService,
        {} as EventEmitter2,
        {} as WorkflowInteractionService,
        {
            async enqueueUserMessage(input: {
                chat: ChatContext;
                message: ConversationTurnUserMessage;
            }) {
                enqueued.push(input);
                return {entry: {id: `queue-${String(enqueued.length)}`}, created: true};
            },
        } as unknown as ConversationTurnQueueService,
    );
    const directive = '/memory confirm OperatingRule rule-1 2';

    await service.handleAppMention({
        body: {event_id: 'evt-mention-1', team_id: 'T1'},
        context: {botUserId: 'UBOT'},
        event: {
            channel: 'C1',
            user: 'U1',
            text: `<@UBOT> ${directive}`,
            ts: '1710000000.001',
        },
    } as unknown as Parameters<SlackConversationService['handleAppMention']>[0]);
    await service.handleAppMention({
        body: {event_id: 'evt-mention-2', team_id: 'T1'},
        context: {botUserId: 'UBOT'},
        event: {
            channel: 'C1',
            user: 'U1',
            text: `Please review <@UBOT> ${directive}`,
            ts: '1710000000.002',
        },
    } as unknown as Parameters<SlackConversationService['handleAppMention']>[0]);

    assert.equal(enqueued[0]?.message.text, directive);
    assert.deepEqual(parseMemoryReviewConfirmationDirective(enqueued[0]?.message.text ?? ''), {
        entity: 'OperatingRule',
        id: 'rule-1',
        expectedVersion: 2,
    });
    assert.equal(enqueued[1]?.message.text, `Please review <@UBOT> ${directive}`);
    assert.equal(
        parseMemoryReviewConfirmationDirective(enqueued[1]?.message.text ?? ''),
        null,
    );
});

void test('agent DM enqueues the message and the queued turn replies despite Slack metadata failures', async () => {
    const replies: string[] = [];
    const runCalls: AgentRunParams[] = [];
    const promptInputs: ConversationAgentInput[] = [];
    const enqueued: Array<{chat: ChatContext; message: ConversationTurnUserMessage}> = [];
    let statusAttempts = 0;
    let titleAttempts = 0;
    const storedUser = createUserEntity({
        userId: 'user-linked-1',
        teamId: 'core',
        onboardingCompletedAt: new Date(0),
    });
    const userService = {
        async getOrCreate(_externalId: string, profile?: UserProfile) {
            if (profile?.timezone !== undefined) storedUser.timezone = profile.timezone;
            return storedUser;
        },
        async findByIdentity() {
            return storedUser;
        },
    } as unknown as UserService;
    const service = new SlackConversationService(
        {
            isEnabled: () => true,
            async fetchThreadMessages() {
                return [];
            },
            async getUserInfo() {
                return {
                    id: 'U1',
                    name: 'alice',
                    realName: 'Alice',
                    email: null,
                    timezone: 'Europe/Nicosia',
                    isBot: false,
                };
            },
            async postReply(_channelId: string, text: string) {
                replies.push(text);
            },
            async postReplyAndGetTs(_channelId: string, text: string) {
                replies.push(text);
                return '1710000000.900';
            },
            async setAssistantStatus() {
                statusAttempts += 1;
                throw new Error('status unavailable');
            },
            async setAssistantTitle() {
                titleAttempts += 1;
                throw new Error('title unavailable');
            },
            async setAssistantSuggestedPrompts() {},
        } as unknown as SlackClientService,
        {
            async run(params: AgentRunParams) {
                runCalls.push(params);
                const buildPrompt = 'buildPrompt' in params ? params.buildPrompt : undefined;
                if (typeof buildPrompt === 'function') {
                    await buildPrompt({
                        continuation: true,
                        scopeId: params.scopeId,
                        scopeSource: params.scopeSource,
                    });
                }
                return {
                    status: 'completed',
                    result: 'Completed response.',
                    threadTitle: 'A useful topic',
                    sessionId: 'session-1',
                    runId: 1,
                };
            },
        } as unknown as AgentService,
        {
            getDirectionPrompt: () => null,
            getDirectionLanguage: () => null,
            buildConversationSystemPrompt() {
                return 'assistant system context';
            },
            async buildConversationPrompt(input: ConversationAgentInput) {
                promptInputs.push(input);
                return input.currentMessage?.content ?? '';
            },
        } as unknown as PromptsBuilderService,
        userService,
        {} as ChannelSettingsMenuService,
        {on() {}, off() {}} as unknown as EventEmitter2,
        {} as WorkflowInteractionService,
        {
            async enqueueUserMessage(input: {chat: ChatContext; message: ConversationTurnUserMessage}) {
                enqueued.push(input);
                return {entry: {id: 'queue-1'}, created: true};
            },
        } as unknown as ConversationTurnQueueService,
    );

    await service.handleDirectMessage({
        body: {event_id: 'evt-1', team_id: 'T1'},
        event: {
            channel: 'C1',
            channel_type: 'im',
            user: 'U1',
            text: 'Please help',
            ts: '1710000000.001',
            thread_ts: '1710000000.000',
        },
        client: {assistant: {threads: {}}},
    } as unknown as Parameters<SlackConversationService['handleDirectMessage']>[0]);

    // Ingress only persists the message; nothing is answered inside the Slack event handler.
    assert.equal(runCalls.length, 0);
    assert.equal(replies.length, 0);
    assert.equal(enqueued.length, 1);
    assert.deepEqual(enqueued[0]?.chat, {
        channel: 'slack',
        channelId: 'C1',
        threadId: '1710000000.000',
        externalUserId: 'U1',
        userId: 'user-linked-1',
        tenantId: 'T1',
        isDirectMessage: true,
    });
    assert.equal(enqueued[0]?.message.messageId, '1710000000.001');
    assert.equal(enqueued[0]?.message.eventId, 'evt-1');

    const execution = await service.executeTurn({
        kind: 'user_messages',
        batchId: 'batch-1',
        conversationKey: 'slack:T1:C1:1710000000.000',
        chat: enqueued[0].chat,
        messages: [{
            queueId: 'queue-1',
            messageId: enqueued[0].message.messageId,
            eventId: enqueued[0].message.eventId,
            text: enqueued[0].message.text,
            createdAt: enqueued[0].message.createdAt,
            attachments: [],
        }],
    }, new AbortController().signal);
    await service.deliverTurn({
        kind: 'user_messages',
        batchId: 'batch-1',
        conversationKey: 'slack:T1:C1:1710000000.000',
        chat: enqueued[0].chat,
        messages: [{
            queueId: 'queue-1',
            messageId: enqueued[0].message.messageId,
            eventId: enqueued[0].message.eventId,
            text: enqueued[0].message.text,
            createdAt: enqueued[0].message.createdAt,
            attachments: [],
        }],
    }, execution);

    assert.equal(statusAttempts, 1);
    assert.equal(titleAttempts, 1);
    assert.deepEqual(replies, ['Completed response.']);
    assert.equal(runCalls[0]?.userId, 'user-linked-1');
    assert.equal(runCalls[0]?.assistantSystemPrompt, 'assistant system context');
    assert.equal(runCalls[0]?.chat?.userId, 'user-linked-1');
    assert.equal(runCalls[0]?.chat?.isDirectMessage, true);
    const completionObservation = runCalls[0]?.completionObservation;
    assert.ok(completionObservation);
    assert.equal(completionObservationMatchesChat(completionObservation, runCalls[0]?.chat), true);
    assert.deepEqual(runCalls[0]?.currentUserMessages, ['Please help']);
    assert.deepEqual(promptInputs[0]?.currentMessage, {
        createdAt: '1710000000.001',
        content: 'Please help',
        author: 'U1',
        role: 'user',
        authorIdentity: {
            platform: 'slack',
            externalId: 'U1',
            canonicalUserId: 'user-linked-1',
            timezone: 'Europe/Nicosia',
        },
        source: {
            sourceType: 'slack',
            sessionId: 'slack:T1:C1:1710000000.000',
            messageId: '1710000000.001',
            sessionNumber: 1,
            messageNumber: 1,
            observedAt: '2024-03-09T16:00:00.001Z',
            channelId: 'C1',
            threadId: '1710000000.000',
        },
    });
    assert.deepEqual(
        promptInputs[0]?.messages.map((message) => [message.role, message.author, message.content]),
        [
            ['system', 'slack-context', 'Slack thread context: channel_id=C1, team_id=T1'],
            ['user', 'U1', 'Please help'],
        ],
    );
    assert.deepEqual(runCalls[0]?.completionObservation, {
        observationKey: 'slack:event:evt-1',
        channel: 'slack',
        scopeId: 'slack:T1:C1:1710000000.000',
        messageId: '1710000000.001',
        eventId: 'evt-1',
        channelId: 'C1',
        threadId: '1710000000.000',
        externalUserId: 'U1',
        userId: 'user-linked-1',
        tenantId: 'T1',
        isDirectMessage: true,
    });
});

void test('queued Slack turn resolves each unique history author profile once', async () => {
    const profileCalls: string[] = [];
    const promptInputs: ConversationAgentInput[] = [];
    const stored = new Map<string, UserEntity>([
        ['U1', createUserEntity({
            userId: 'user-1',
            teamId: 'core',
            timezone: 'Europe/London',
            onboardingCompletedAt: new Date(0),
        })],
    ]);
    let evidence: AgentRunParams['memoryEvidenceRegistry'];
    let continuationPrompt = '';
    let callerUserId: string | null | undefined;
    const userService = {
        async getOrCreate(externalId: string, profile?: UserProfile, teamId?: string) {
            const existing = stored.get(externalId) ?? createUserEntity({
                userId: `canonical-${externalId}`,
                teamId: teamId ?? 'core',
                onboardingCompletedAt: new Date(0),
            });
            if (profile?.name !== undefined) existing.name = profile.name;
            if (profile?.email !== undefined) existing.email = profile.email;
            if (profile?.timezone !== undefined) existing.timezone = profile.timezone;
            stored.set(externalId, existing);
            return existing;
        },
        async findByIdentity(_channel: 'slack', externalId: string) {
            return stored.get(externalId) ?? null;
        },
    } as unknown as UserService;
    const service = new SlackConversationService(
        {
            async getUserInfo(externalId: string) {
                profileCalls.push(externalId);
                return {
                    id: externalId,
                    name: externalId.toLocaleLowerCase('en-US'),
                    realName: `Name ${externalId}`,
                    email: `${externalId.toLocaleLowerCase('en-US')}@example.com`,
                    timezone: externalId === 'U2' ? 'America/New_York' : 'Europe/Nicosia',
                    isBot: false,
                };
            },
            async fetchThreadMessages() {
                return [
                    {ts: '1710000000.001', text: 'current', userId: 'U1', botId: null},
                    {ts: '1710000000.002', text: 'history one', userId: 'U2', botId: null},
                    {ts: '1710000000.003', text: 'history two', userId: 'U2', botId: null},
                    {ts: '1710000000.0035', text: 'another author', userId: 'U3', botId: null},
                    {ts: '1710000000.0036', text: 'Published bot reply', userId: 'UBOT', botId: 'B1'},
                    {ts: '1710000000.004', text: 'newest', userId: 'U1', botId: null},
                    {ts: '1710000000.005', text: 'Future bot reply', userId: null, botId: 'B1'},
                ];
            },
        } as unknown as SlackClientService,
        {
            async run(params: AgentRunParams) {
                evidence = params.memoryEvidenceRegistry;
                callerUserId = params.userId;
                const buildPrompt = 'buildPrompt' in params ? params.buildPrompt : undefined;
                if (typeof buildPrompt === 'function') {
                    continuationPrompt = await buildPrompt({
                        continuation: true,
                        scopeId: params.scopeId,
                        scopeSource: params.scopeSource,
                    });
                }
                return {status: 'completed', result: '', sessionId: 'session-1', runId: 1};
            },
        } as unknown as AgentService,
        {
            getDirectionPrompt: () => null,
            getDirectionLanguage: () => null,
            buildConversationSystemPrompt: () => 'system',
            buildConversationPrompt: async (input: ConversationAgentInput) => {
                promptInputs.push(input);
                return 'prompt';
            },
        } as unknown as PromptsBuilderService,
        userService,
        {} as ChannelSettingsMenuService,
        {on() {}, off() {}} as unknown as EventEmitter2,
        {} as WorkflowInteractionService,
        {recentPublicHistory: async () => []} as unknown as ConversationTurnQueueService,
    );

    await service.executeTurn({
        kind: 'user_messages',
        batchId: 'batch-1',
        conversationKey: 'slack:T1:C1:1710000000.000',
        chat: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '1710000000.000',
            externalUserId: 'U1',
            userId: 'user-1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
        messages: [{
            queueId: 'queue-1',
            messageId: '1710000000.004',
            eventId: 'event-1',
            text: 'newest',
            createdAt: '1710000000.004',
            attachments: [],
        }],
    }, new AbortController().signal);

    assert.deepEqual(profileCalls.sort(), ['U1', 'U2', 'U3']);
    assert.equal(callerUserId, 'user-1');
    assert.match(continuationPrompt, /history one/);
    assert.match(continuationPrompt, /history two/);
    assert.match(continuationPrompt, /"author":"U2"/);
    assert.match(continuationPrompt, /another author/);
    assert.match(continuationPrompt, /"role":"assistant","author":"UBOT"/);
    assert.doesNotMatch(continuationPrompt, /Future bot reply/);
    const history = promptInputs[0]?.messages.filter((message) => message.role === 'user') ?? [];
    assert.deepEqual(history.map((message) => ({
        messageId: message.source?.messageId,
        canonicalUserId: message.authorIdentity?.canonicalUserId,
        timezone: message.authorIdentity?.timezone,
    })), [
        {messageId: '1710000000.001', canonicalUserId: 'user-1', timezone: 'Europe/Nicosia'},
        {messageId: '1710000000.002', canonicalUserId: 'canonical-U2', timezone: 'America/New_York'},
        {messageId: '1710000000.003', canonicalUserId: 'canonical-U2', timezone: 'America/New_York'},
        {messageId: '1710000000.0035', canonicalUserId: 'canonical-U3', timezone: 'Europe/Nicosia'},
        {messageId: '1710000000.004', canonicalUserId: 'user-1', timezone: 'Europe/Nicosia'},
    ]);
    const messageEvidence = evidence?.entries.filter((entry) => entry.kind === 'message') ?? [];
    assert.deepEqual(messageEvidence.map((entry) => ({
        messageId: entry.messageId,
        canonicalUserId: entry.author?.canonicalUserId,
        timezone: entry.author?.timezone,
    })), [
        {messageId: '1710000000.004', canonicalUserId: 'user-1', timezone: 'Europe/Nicosia'},
    ]);
});

void test('$trace exports the exact Slack thread and confirms private delivery', async () => {
    const contexts: ChatContext[] = [];
    const fixture = makeFixture({
        traceExporter: {
            async exportToPrivate(ctx: ChatContext) {
                contexts.push(ctx);
                return {filename: 'trace.zip', workflowCount: 2, sessionRunCount: 3};
            },
        } as ConversationTraceExportService,
    });

    const replies = await runDollarCommand(fixture.service, '$trace');

    assert.deepEqual(contexts, [{
        channel: 'slack',
        channelId: 'C1',
        threadId: '1710000000.000',
        externalUserId: 'U1',
        userId: 'U1',
        tenantId: 'T1',
        isDirectMessage: false,
    }]);
    assert.match(replies[0]?.text ?? '', /3 agent runs, 2 workflow runs/u);
});

void test('workflow trace export is delivered to the actor DM with canonical admin identity', async () => {
    const calls: Array<{ctx: ChatContext; workflowRunId: string}> = [];
    const fixture = makeFixture({
        traceExporter: {
            async exportWorkflowToPrivate(ctx: ChatContext, workflowRunId: string) {
                calls.push({ctx, workflowRunId});
                return {filename: 'trace.zip', workflowCount: 1, sessionRunCount: 2};
            },
        } as ConversationTraceExportService,
    });

    const result = await fixture.service.handleWorkflowTraceExport('U1', 'run-42', 'T1');

    assert.deepEqual(calls, [{
        ctx: {
            channel: 'slack',
            channelId: 'U1',
            threadId: null,
            externalUserId: 'U1',
            userId: 'user-linked-1',
            tenantId: 'T1',
            isDirectMessage: true,
        },
        workflowRunId: 'run-42',
    }]);
    assert.deepEqual(result, {filename: 'trace.zip', workflowCount: 1, sessionRunCount: 2});
});

void test('$help hides trace from non-admins and exposes it to admins', async () => {
    const fixture = makeFixture();

    const [userHelp] = await runDollarCommand(fixture.service, '$help');
    const [adminHelp] = await runDollarCommand(fixture.service, '$help', {}, 'admin');

    assert.doesNotMatch(JSON.stringify(userHelp), /\$trace/u);
    assert.match(JSON.stringify(adminHelp), /\$trace/u);
});

void test('$settings returns the interactive settings entrypoint', async () => {
    const fixture = makeFixture();

    const [reply] = await runDollarCommand(fixture.service, '$settings');

    assert.equal(reply.text, 'Открыть настройки');
    assert.match(JSON.stringify(reply.blocks), /open_settings/u);
});

void test('$workflows lists only active catalog entries allowed by team module policy', async () => {
    const fixture = makeFixture({
        catalogWorkflows: [WORKFLOW, HIDDEN_WORKFLOW],
        deniedWorkflowNames: new Set(['hidden']),
    });

    const [reply] = await runDollarCommand(fixture.service, '$workflows');

    assert.match(reply.text, /greet/u);
    assert.match(reply.text, /@sprout\/workflows-core@1\.0\.0/u);
    assert.doesNotMatch(reply.text, /hidden/u);
    assert.doesNotMatch(reply.text, /Личные|Командные/u);
    assert.deepEqual(
        fixture.policyCalls.map((request) => ({
            moduleId: request.moduleId,
            kind: request.kind,
            capability: request.capability,
            teamId: request.teamId,
        })),
        [
            {
                moduleId: '@sprout/workflows-core',
                kind: 'workflow',
                capability: 'greet',
                teamId: 'core',
            },
            {
                moduleId: '@sprout/workflows-core',
                kind: 'workflow',
                capability: 'hidden',
                teamId: 'core',
            },
        ],
    );
});

void test('$workflows accepts an empty active catalog', async () => {
    const fixture = makeFixture({catalogWorkflows: []});

    const [reply] = await runDollarCommand(fixture.service, '$workflows');

    assert.match(reply.text, /пока не зарегистрированы/u);
});

void test('$workflow keeps Slack identity and chat metadata outside YAML-visible context', async () => {
    const fixture = makeFixture();
    const event = {
        channelId: 'C1',
        userId: 'U1',
        text: '$workflow greet hello attempts=2',
        eventTs: '1710000000.001',
        threadTs: '1710000000.000',
        teamId: 'T1',
        isDirectMessage: false,
    } satisfies SlackConversationEvent;

    const [reply] = await runDollarCommand(fixture.service, event.text, event);

    assert.equal(fixture.launchCalls.length, 1);
    assert.deepEqual(fixture.launchCalls[0], {
        workflowName: 'greet',
        userId: 'U1',
        teamId: 'core',
        inputs: {userMessage: 'hello', attempts: 2},
        context: {},
        destination: {
            channel: 'slack',
            context: {
                channel: 'slack',
                channelId: 'C1',
                threadId: '1710000000.000',
                externalUserId: 'U1',
                userId: 'U1',
                tenantId: 'T1',
                isDirectMessage: false,
            },
        },
        resultDelivery: 'channel',
        // A human launching from the channel gets the live status report by default.
        realtimeReport: true,
        idempotencyScope: 'slack:user:U1',
        idempotencyKey: 'C1:1710000000.001:greet',
    });
    assert.match(reply.text, /Workflow принят/u);
    assert.match(reply.text, /engine-run-1/u);
    assert.match(reply.text, /Status: `queued`/u);
    assert.doesNotMatch(reply.text, /Status: `running`/u);
});

void test('$workflow accepts a JSON input object', async () => {
    const fixture = makeFixture();

    await runDollarCommand(
        fixture.service,
        '$workflow greet {"userMessage":"hello","attempts":3}',
    );

    assert.deepEqual(fixture.launchCalls[0]?.inputs, {
        userMessage: 'hello',
        attempts: 3,
    });
});

void test('$workflow rejects missing catalog names and reports admission failure without inventing a run id', async () => {
    const missing = makeFixture({catalogWorkflows: []});
    const [missingReply] = await runDollarCommand(missing.service, '$workflow missing');
    assert.match(missingReply.text, /не найден/u);
    assert.equal(missing.launchCalls.length, 0);

    const rejected = makeFixture({launchError: new Error('input schema rejected')});
    const [rejectedReply] = await runDollarCommand(rejected.service, '$workflow greet hello');
    assert.match(rejectedReply.text, /не принят/u);
    assert.match(rejectedReply.text, /input schema rejected/u);
    assert.doesNotMatch(rejectedReply.text, /engine-run-1/u);
});

void test('workflow status and cancel use persisted engine run state', async () => {
    const fixture = makeFixture();
    const replies: string[] = [];

    await fixture.service.handleWorkflowStatus('U1', 'engine-run-1', async (text) => {
        replies.push(text);
    });
    await fixture.service.handleWorkflowCancel('U1', 'engine-run-1', async (text) => {
        replies.push(text);
    });

    assert.match(replies[0] ?? '', /Status: `queued`/u);
    assert.match(replies[1] ?? '', /Status: `cancelling`/u);
});

void test('$workflow answer submits the exact durable question tuple without reading run prompts', async () => {
    const fixture = makeFixture({waitingQuestion: true});

    const [reply] = await runDollarCommand(
        fixture.service,
        '$workflow answer engine-run-1 questions-1 2 wait-1 {"scope":"repository"}',
    );

    assert.match(reply.text, /Ответ принят/u);
    assert.equal(fixture.questionAnswerCalls.length, 1);
    assert.deepEqual(fixture.questionAnswerCalls[0], {
        answerId: fixture.questionAnswerCalls[0]?.answerId,
        questionSetId: 'questions-1',
        questionSetRevision: 2,
        waitRequestId: 'wait-1',
        ownerUserId: 'U1',
        teamId: 'core',
        actorUserId: 'U1',
        response: {scope: 'repository'},
    });
    assert.equal(
        fixture.questionAnswerCalls[0]?.answerId,
        stableSha256({
            actorUserId: 'U1',
            questionSetId: 'questions-1',
            questionSetRevision: 2,
            waitRequestId: 'wait-1',
            response: {scope: 'repository'},
        }),
    );
});

void test('schedule create parses JSON inputs and passes no legacy extra field', async () => {
    const fixture = makeFixture();
    const chat: ChatContext = {
        channel: 'slack',
        channelId: 'C1',
        threadId: 'thread-1',
        externalUserId: 'U1',
        userId: 'U1',
        tenantId: 'T1',
        isDirectMessage: false,
    };

    const result = await fixture.service.handleScheduleCreateSubmit('U1', {
        name: 'daily-greeting',
        workflowName: 'greet',
        scope: 'team',
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        inputsJson: '{"userMessage":"hello","attempts":2}',
        outputMode: 'channel',
        realtimeReport: true,
        chat,
    });

    assert.equal(result.ok, true);
    assert.equal(fixture.scheduleCreateCalls.length, 1);
    assert.deepEqual(fixture.scheduleCreateCalls[0], {
        name: 'daily-greeting',
        scope: 'team',
        workflowName: 'greet',
        inputs: {userMessage: 'hello', attempts: 2},
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        output: {mode: 'channel', chat, realtimeReport: true},
    });
    assert.equal('extra' in (fixture.scheduleCreateCalls[0] ?? {}), false);
});

void test('schedule create rejects invalid or non-object JSON inputs', async () => {
    const fixture = makeFixture();
    const base = {
        name: 'daily-greeting',
        workflowName: 'greet',
        scope: 'personal' as const,
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        outputMode: 'none' as const,
        realtimeReport: false,
        chat: null,
    };

    const malformed = await fixture.service.handleScheduleCreateSubmit('U1', {
        ...base,
        inputsJson: '{not-json}',
    });
    const array = await fixture.service.handleScheduleCreateSubmit('U1', {
        ...base,
        inputsJson: '["not-an-object"]',
    });

    assert.equal(malformed.ok, false);
    assert.equal(array.ok, false);
    if (!malformed.ok) assert.ok(BLOCK_IDS.schedInputs in malformed.errors);
    if (!array.ok) assert.ok(BLOCK_IDS.schedInputs in array.errors);
    assert.equal(fixture.scheduleCreateCalls.length, 0);
});

function makeFixture(options: {
    catalogWorkflows?: ActiveWorkflowDefinition[];
    deniedWorkflowNames?: ReadonlySet<string>;
    launchError?: Error;
    waitingQuestion?: boolean;
    traceExporter?: ConversationTraceExportService;
} = {}): {
    service: SlackConversationService;
    launchCalls: WorkflowEngineLaunchRequest[];
    policyCalls: Array<{
        moduleId: string;
        kind: string;
        capability?: string;
        teamId?: string | null;
    }>;
    scheduleCreateCalls: Array<Record<string, unknown>>;
    questionAnswerCalls: Array<Record<string, unknown>>;
} {
    const catalogWorkflows = options.catalogWorkflows ?? [WORKFLOW];
    const launchCalls: WorkflowEngineLaunchRequest[] = [];
    const policyCalls: Array<{
        moduleId: string;
        kind: string;
        capability?: string;
        teamId?: string | null;
    }> = [];
    const scheduleCreateCalls: Array<Record<string, unknown>> = [];
    const questionAnswerCalls: Array<Record<string, unknown>> = [];
    const catalog = {
        async listActiveWorkflows() {
            return catalogWorkflows;
        },
        async getActiveWorkflow(name: string) {
            return catalogWorkflows.find((workflow) => workflow.name === name) ?? null;
        },
    } as unknown as WorkflowCatalogRegistryService;
    const engine = {
        async launch(request: WorkflowEngineLaunchRequest) {
            launchCalls.push(request);
            if (options.launchError) throw options.launchError;
            return {
                workflowName: request.workflowName,
                workflowConfigId: WORKFLOW.id,
                catalogSnapshotId: WORKFLOW.catalogSnapshotId,
                acceptedInputs: request.inputs,
                runtimePolicy: {},
                modelDecisions: [],
                envelope: {
                    runId: 'engine-run-1',
                    status: 'queued',
                    output: null,
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: WORKFLOW.catalogSnapshotHash,
                        workflowGraphHash: WORKFLOW.graphDigest,
                        executionEpoch: 0,
                        createdAt: '2026-01-01T00:00:00.000Z',
                        startedAt: null,
                        finishedAt: null,
                        durationMs: null,
                    },
                },
            };
        },
    } as unknown as WorkflowEngineLaunchService;
    const policies = {
        checkAccess(request: {
            moduleId: string;
            kind: string;
            capability?: string;
            teamId?: string | null;
        }) {
            policyCalls.push(request);
            if (request.capability && options.deniedWorkflowNames?.has(request.capability)) {
                return {ok: false, code: 'capability_disabled', message: 'denied'};
            }
            return {ok: true};
        },
    } as unknown as TeamModulePolicyService;
    const schedules = {
        async create(_userId: string, input: Record<string, unknown>) {
            scheduleCreateCalls.push(input);
            return {name: input.name, nextRunAt: new Date('2026-01-02T09:00:00.000Z')};
        },
    } as unknown as ScheduledWorkflowService;
    const runs = {
        async getAccessibleRun() {
            return {
                id: 'engine-run-1',
                workflowName: 'greet',
                scope: 'team',
                ownerUserId: 'U1',
                teamId: 'core',
                createdByUserId: 'U1',
                output: null,
                status: 'queued',
                error: null,
                startedAt: null,
                finishedAt: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            };
        },
        async cancelAccessibleRun() {
            return {
                ok: true,
                run: {
                    id: 'engine-run-1',
                    workflowName: 'greet',
                    status: 'cancelling',
                },
            };
        },
    } as unknown as WorkflowRunService;
    const questionSets = {
        async get() {
            return {
                id: 'questions-1',
                workflowRunId: 'engine-run-1',
                revision: 2,
                status: options.waitingQuestion ? 'open' : 'answered',
                waitRequestIds: ['wait-1'],
                answers: [],
            };
        },
        async submitAnswer(input: Record<string, unknown>) {
            questionAnswerCalls.push(input);
            return {
                id: 'questions-1',
                workflowRunId: 'engine-run-1',
                revision: 2,
                status: 'answered',
                waitRequestIds: ['wait-1'],
                answers: [{
                    waitRequestId: 'wait-1',
                    disposition: 'accepted',
                }],
            };
        },
    } as unknown as WorkflowQuestionSetService;
    const userService = {
        async getOrCreateForChannel(_channel: 'slack', externalId: string) {
            return createUserEntity({
                userId: externalId === 'U1' ? 'user-linked-1' : externalId,
                teamId: 'core',
                role: externalId === 'admin' ? 'admin' : 'user',
            });
        },
        async getOrCreateCanonical(userId: string) {
            return createUserEntity({
                userId,
                teamId: 'core',
            });
        },
        async findByUserId(userId: string) {
            return createUserEntity({
                userId,
                teamId: 'core',
            });
        },
        async findByIdentity(_channel: 'slack', externalId: string) {
            return createUserEntity({
                userId: externalId === 'U1' ? 'user-linked-1' : externalId,
                teamId: 'core',
            });
        },
        async getOrCreate(userId: string) {
            return createUserEntity({
                userId,
                teamId: 'core',
            });
        },
        isAdmin(user: UserEntity | null) {
            return user?.role === 'admin';
        },
    } as unknown as UserService;
    const workflows = new WorkflowInteractionService(
        userService,
        runs,
        catalog,
        engine,
        policies,
        questionSets,
    );
    const service = new SlackConversationService(
        {isEnabled: () => true} as unknown as SlackClientService,
        {} as unknown as AgentService,
        {} as unknown as PromptsBuilderService,
        userService,
        {} as ChannelSettingsMenuService,
        {emit: () => false} as unknown as EventEmitter2,
        workflows,
        {} as unknown as ConversationTurnQueueService,
        schedules,
        undefined,
        options.traceExporter,
    );
    return {
        service,
        launchCalls,
        policyCalls,
        scheduleCreateCalls,
        questionAnswerCalls,
    };
}

async function runDollarCommand(
    service: SlackConversationService,
    text: string,
    eventOverrides: Partial<SlackConversationEvent> = {},
    userRole: UserRole = 'user',
): Promise<Reply[]> {
    const event: SlackConversationEvent = {
        channelId: 'C1',
        userId: 'U1',
        text,
        eventTs: '1710000000.001',
        threadTs: '1710000000.000',
        teamId: 'T1',
        isDirectMessage: false,
        ...eventOverrides,
    };
    const replies: Reply[] = [];
    const handled = await (service as unknown as DollarCommandHarness).tryHandleDollarCommand(
        event,
        async (replyText, blocks) => {
            replies.push({text: replyText, blocks});
        },
        createUserEntity({userId: 'U1', teamId: 'core', role: userRole}),
    );
    assert.equal(handled, true);
    assert.equal(replies.length, 1);
    return replies;
}
