import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChannelSettingsState} from '../../../src/features/channels/core/settings/channel-settings-menu.service';
import {createUserEntity} from '../../helpers/user.helper';
import {
    ACTION_IDS,
    VIEW_CALLBACK_IDS,
    buildHelpMessage,
    buildLlmAccessRequiredMessage,
    buildOnboardingView,
    buildOnboardingWelcomeMessage,
    buildSettingsPromptMessage,
    buildSettingsView,
} from '../../../src/features/slack/ui/block-kit';

void test('$help exposes trace only to admins', () => {
    const userHelp = buildHelpMessage(false);
    const adminHelp = buildHelpMessage(true);

    assert.doesNotMatch(JSON.stringify(userHelp), /\$trace/u);
    assert.match(JSON.stringify(adminHelp), /\$trace/u);
});

void test('$settings prompt exposes the action that opens the settings modal', () => {
    const prompt = buildSettingsPromptMessage();

    assert.equal(prompt.text, 'Открыть настройки');
    assert.match(JSON.stringify(prompt.blocks), new RegExp(ACTION_IDS.openSettings));
});

void test('missing LLM API key reply explains the cause and points to $settings', () => {
    const message = buildLlmAccessRequiredMessage();

    assert.match(message.text, /API-ключ LLM/u);
    assert.match(message.text, /\$settings/u);
    assert.match(JSON.stringify(message.blocks), new RegExp(ACTION_IDS.openSettings));
});

void test('settings view contains LLM, team, integration, and prompt controls', () => {
    const view = buildSettingsView('U1', state()) as {callback_id: string; blocks: unknown[]};
    const serialized = JSON.stringify(view);

    assert.equal(view.callback_id, VIEW_CALLBACK_IDS.settings);
    assert.match(serialized, new RegExp(`${ACTION_IDS.settingsConnectLlm}:codex`));
    assert.match(serialized, new RegExp(`${ACTION_IDS.settingsConnectLlm}:claude`));
    assert.match(serialized, new RegExp(`${ACTION_IDS.settingsDisconnectLlm}:codex`));
    assert.doesNotMatch(serialized, new RegExp(`${ACTION_IDS.settingsDisconnectLlm}:claude`));
    assert.match(serialized, /✅ \*Codex\* · ключ OpenAI/u);
    assert.match(serialized, /⚠️ \*Claude\* · нужен ключ Anthropic/u);
    assert.match(serialized, new RegExp(ACTION_IDS.settingsShareLlmApiKey));
    assert.match(serialized, /Разрешить команде использовать мои API-ключи/u);
    assert.match(serialized, /Текущая команда/u);
    assert.match(serialized, new RegExp(ACTION_IDS.integrationSetupChoose));
    assert.match(serialized, new RegExp(ACTION_IDS.editCustomPrompt));
});

void test('onboarding welcome and five-step modal preserve the initial setup entrypoint', () => {
    const welcome = buildOnboardingWelcomeMessage();
    const first = buildOnboardingView('U1', 1, state()) as {callback_id: string};
    const done = buildOnboardingView('U1', 5, state()) as {submit?: {text: string}};

    assert.match(JSON.stringify(welcome.blocks), new RegExp(ACTION_IDS.onboardingStart));
    assert.equal(first.callback_id, VIEW_CALLBACK_IDS.onboarding);
    assert.equal(done.submit?.text, 'Готово');
});

void test('onboarding asks for an API key and separate consent to share it', () => {
    const connect = JSON.stringify(buildOnboardingView('U1', 2, state()));
    const share = JSON.stringify(buildOnboardingView('U1', 3, state()));

    assert.match(connect, new RegExp(`${ACTION_IDS.onboardingConnectLlm}:codex`));
    assert.match(connect, new RegExp(`${ACTION_IDS.onboardingConnectLlm}:claude`));
    assert.match(connect, /Ключ Codex подключён/u);
    assert.match(connect, /Подключить Claude/u);
    assert.match(share, new RegExp(`${ACTION_IDS.onboardingShareLlmApiKey}:enabled`));
    assert.match(share, /запросы команды оплачиваются с вашего аккаунта/u);
});

function state(): ChannelSettingsState {
    return {
        user: createUserEntity({
            userId: 'U1',
            teamId: 'core',
            customPrompt: 'Answer briefly',
        }),
        llmCredentials: {
            codex: {hasCredential: true},
            claude: {hasCredential: false},
        },
        sharedTeamCredentialCounts: {codex: 1, claude: 0},
        integrations: [{
            provider: 'gitlab',
            connectionAlias: 'main gitlab',
            authType: 'pat_bearer',
            accountId: 'me',
            expiresAt: null,
        }],
        directions: [{id: 'core', name: 'Core'}],
    };
}
