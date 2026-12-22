import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Logger} from '@nestjs/common';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import {ChannelSettingsMenuService} from '../../../src/features/channels/core/settings/channel-settings-menu.service';
import type {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {LlmCredentialRepository} from '../../../src/features/identity/auth/llm-credential.repository';
import type {UserService} from '../../../src/features/identity/users/user.service';
import {createSlackLogger} from '../../../src/features/slack/client/slack-logger';
import {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import type {SlackInteractionService} from '../../../src/features/slack/conversation/slack-interaction.service';
import {SlackBoltService} from '../../../src/features/slack/entrypoint/slack-bolt.service';
import {
    ACTION_IDS,
    BLOCK_IDS,
    VIEW_CALLBACK_IDS,
    buildLlmApiKeyModalView,
} from '../../../src/features/slack/ui/block-kit';
import {createUserEntity} from '../../helpers/user.helper';

type Handler = (args: Record<string, unknown>) => Promise<void>;
type ModalView = {callback_id: string; private_metadata: string; blocks: Array<Record<string, unknown>>};

const ANTHROPIC_KEY = 'sk-ant-api03-Abc_123-def';

for (const [provider, vendor, keysUrl] of [
    ['claude', 'Anthropic', 'https://platform.claude.com/settings/keys'],
    ['codex', 'OpenAI', 'https://platform.openai.com/api-keys'],
] as const) {
    void test(`${provider}: the connect modal asks for one single-line API key and links to the vendor page`, () => {
        const view = buildLlmApiKeyModalView({provider, onboarding: false}) as ModalView;
        const inputs = view.blocks.filter((block) => block.type === 'input');

        assert.equal(view.callback_id, VIEW_CALLBACK_IDS.llmApiKeySubmit);
        assert.deepEqual(JSON.parse(view.private_metadata), {provider, onboarding: false});
        assert.equal(inputs.length, 1);
        assert.deepEqual(inputs[0].element, {
            type: 'plain_text_input',
            action_id: ACTION_IDS.llmApiKeyInput,
            multiline: false,
            placeholder: {type: 'plain_text', text: provider === 'claude' ? 'sk-ant-api…' : 'sk-…'},
        });
        const text = JSON.stringify(view.blocks);
        assert.ok(text.includes(`<${keysUrl}|`));
        assert.ok(text.includes(`API-ключ ${vendor}`));
        assert.match(text, /в зашифрованном виде/u);
        assert.match(text, /Удалить его можно в любой момент/u);
    });
}

void test('settings and onboarding connect buttons open the key modal of the clicked provider', async () => {
    const {handlers} = slackHandlers();
    for (const [actionId, provider, onboarding] of [
        [ACTION_IDS.settingsConnectLlm, 'claude', false],
        [ACTION_IDS.onboardingConnectLlm, 'codex', true],
    ] as const) {
        const pushed: Array<{trigger_id: string; view: ModalView}> = [];
        await handlers.action(`${actionId}:${provider}`)({
            ack: async () => undefined,
            action: {value: provider},
            body: {user: {id: 'U1'}, trigger_id: 'trigger-1'},
            client: {views: {push: async (input: {trigger_id: string; view: ModalView}) => { pushed.push(input); }}},
        });
        assert.equal(pushed.length, 1);
        assert.equal(pushed[0].trigger_id, 'trigger-1');
        assert.deepEqual(JSON.parse(pushed[0].view.private_metadata), {provider, onboarding});
    }
});

void test('a wrong value stays in the modal with an explanation and is not stored', async () => {
    const {handlers, stored} = slackHandlers();
    const submission = keySubmission('claude', 'sk-ant-oat01-Abc_123-def');

    await handlers.view(VIEW_CALLBACK_IDS.llmApiKeySubmit)(submission.args);

    assert.equal(submission.acks.length, 1);
    const response = submission.acks[0] as {response_action: string; errors: Record<string, string>};
    assert.equal(response.response_action, 'errors');
    assert.deepEqual(Object.keys(response.errors), [BLOCK_IDS.llmApiKey]);
    assert.match(response.errors[BLOCK_IDS.llmApiKey], /API-ключ Anthropic/u);
    assert.match(response.errors[BLOCK_IDS.llmApiKey], /platform\.claude\.com\/settings\/keys/u);
    assert.equal(JSON.stringify(submission.acks).includes('sk-ant-oat01'), false);
    assert.deepEqual(submission.sent, []);
    assert.equal(stored.size, 0);
});

void test('a submitted key is stored, refreshes the settings and never appears in a Slack message', async () => {
    const {handlers, stored} = slackHandlers();
    const submission = keySubmission('claude', ` ${ANTHROPIC_KEY} `);

    await handlers.view(VIEW_CALLBACK_IDS.llmApiKeySubmit)(submission.args);

    assert.deepEqual([...stored], [['anthropic:U1', ANTHROPIC_KEY]]);
    assert.deepEqual(submission.acks, [undefined]);
    assert.deepEqual(submission.sent.map(({method}) => method), ['views.update', 'chat.postMessage']);
    const sent = JSON.stringify(submission.sent);
    assert.match(sent, /✅ \*Claude\* · ключ Anthropic/u);
    assert.match(sent, /API-ключ LLM подключён/u);
    assert.equal(sent.includes(ANTHROPIC_KEY), false);
});

void test('the Slack logger redacts the submitted key from raw debug frames', () => {
    const lines: string[] = [];
    const record = (line: unknown) => { lines.push(String(line)); };
    const logger = createSlackLogger({debug: record, log: record, warn: record, error: record} as unknown as Logger);

    logger.debug(`Received a message on the WebSocket: ${JSON.stringify(submissionFrame(ANTHROPIC_KEY))}`);
    logger.debug(`Received a message on the WebSocket: ${JSON.stringify(submissionFrame('a "quoted" \\ value'))}`);
    logger.warn('Unexpected frame', submissionFrame(ANTHROPIC_KEY));

    assert.equal(lines.length, 3);
    for (const line of lines) {
        assert.equal(line.includes(ANTHROPIC_KEY), false);
        assert.equal(line.includes('quoted'), false);
        assert.match(line, /"value":"\[redacted\]"/u);
        assert.match(line, /"value":"kept"/u);
    }
});

function submissionFrame(apiKey: string): Record<string, unknown> {
    return {
        type: 'interactive',
        payload: {type: 'view_submission', view: {state: {values: {
            [BLOCK_IDS.llmApiKey]: {[ACTION_IDS.llmApiKeyInput]: {type: 'plain_text_input', value: apiKey}},
            [BLOCK_IDS.schedName]: {[ACTION_IDS.schedNameInput]: {type: 'plain_text_input', value: 'kept'}},
        }}}},
    };
}

function keySubmission(provider: string, value: string): {
    args: Record<string, unknown>;
    acks: unknown[];
    sent: Array<{method: string; input: unknown}>;
} {
    const acks: unknown[] = [];
    const sent: Array<{method: string; input: unknown}> = [];
    return {
        acks,
        sent,
        args: {
            ack: async (response?: unknown) => { acks.push(response); },
            body: {user: {id: 'U1'}},
            view: {
                root_view_id: 'root-view',
                private_metadata: JSON.stringify({provider, onboarding: false}),
                state: {values: {[BLOCK_IDS.llmApiKey]: {[ACTION_IDS.llmApiKeyInput]: {value}}}},
            },
            client: {
                views: {update: async (input: unknown) => { sent.push({method: 'views.update', input}); }},
                chat: {postMessage: async (input: unknown) => { sent.push({method: 'chat.postMessage', input}); }},
            },
        },
    };
}

function slackHandlers(): {
    handlers: {action(id: string): Handler; view(id: string): Handler};
    stored: Map<string, string>;
} {
    const stored = new Map<string, string>();
    const repository = {
        async findCredential(provider: string, userId: string) {
            const accessToken = stored.get(`${provider}:${userId}`);
            return accessToken === undefined ? null : {provider, ownerUserId: userId, accessToken};
        },
        async saveCredential(provider: string, accessToken: string, userId: string) {
            stored.set(`${provider}:${userId}`, accessToken);
        },
    } as unknown as LlmCredentialRepository;
    const user = createUserEntity({userId: 'U1', teamId: 'core'});
    const users = {
        findByIdentity: async () => user,
        getOrCreate: async () => user,
        listLlmApiKeySharers: async () => [],
    } as unknown as UserService;
    const settings = new ChannelSettingsMenuService(
        users,
        new CredentialManagerService(repository, users),
        {listConnections: async () => []} as unknown as IntegrationCredentialService,
        {getDirections: () => [{id: 'core', name: 'Core'}]} as unknown as PromptsBuilderService,
    );
    const conversation = new SlackConversationService(
        {} as never,
        {} as never,
        {} as never,
        users,
        settings,
        {} as never,
        {} as never,
        {} as never,
    );
    const service = new SlackBoltService(
        {} as AppConfig,
        conversation,
        {} as SlackApprovalGateway,
        {} as SlackInteractionService,
    );
    const actions: Array<[string | RegExp, Handler]> = [];
    const views = new Map<unknown, Handler>();
    Object.assign(service, {app: {
        action(id: string | RegExp, handler: Handler) { actions.push([id, handler]); },
        view(id: unknown, handler: Handler) { views.set(id, handler); },
    }});
    (service as unknown as {registerIntegrationActions(): void}).registerIntegrationActions();
    return {
        stored,
        handlers: {
            action(id) {
                const match = actions.find(([pattern]) =>
                    typeof pattern === 'string' ? pattern === id : pattern.test(id));
                assert.ok(match, `no action handler for ${id}`);
                return match[1];
            },
            view(id) {
                const handler = views.get(id);
                assert.ok(handler, `no view handler for ${id}`);
                return handler;
            },
        },
    };
}
