import type {ChannelSettingsState} from '../../../channels/core/settings/channel-settings-menu.service';
import {toLlmProvider} from '../../../identity/auth/auth-provider.utils';
import {LLM_ACCESS_PROVIDERS, type LlmAccessProvider} from '../../../identity/auth/llm-access-provider';
import {LLM_API_KEY_VENDORS} from '../../../identity/auth/llm-api-key';
import {ACTION_IDS, BLOCK_IDS, VIEW_CALLBACK_IDS, integrationProviderLabel} from './ids';

export function buildHelpMessage(includeTrace: boolean): {blocks: unknown[]; text: string} {
    const commandDescriptions = [
        '`$help` — показать эту справку',
        ...(includeTrace ? ['`$trace` — получить приватный архив полного trace текущего chat/thread'] : []),
        '`$settings` — открыть настройки и API-ключи LLM',
        '`$workflows` — список workflow',
        '`$schedules` — список расписаний',
        '`$workflow <имя> [JSON]` — запустить workflow',
    ];
    const commandNames = [
        '$help',
        '$settings',
        '$workflows',
        '$schedules',
        '$workflow',
        ...(includeTrace ? ['$trace'] : []),
    ];
    return {
        text: `Доступные команды: ${commandNames.join(', ')}`,
        blocks: [
            {type: 'header', text: {type: 'plain_text', text: '📖 Команды'}},
            {type: 'section', text: {type: 'mrkdwn', text: commandDescriptions.join('\n')}},
            {type: 'actions', elements: [{
                type: 'button',
                text: {type: 'plain_text', text: '⚙️ Открыть настройки'},
                action_id: ACTION_IDS.openSettings,
            }]},
        ],
    };
}

export function buildSettingsPromptMessage(): {blocks: unknown[]; text: string} {
    return {
        text: 'Открыть настройки',
        blocks: [
            {type: 'section', text: {type: 'mrkdwn', text: '⚙️ *Настройки* — LLM, команда, интеграции и инструкции агента.'}},
            {type: 'actions', elements: [{
                type: 'button',
                text: {type: 'plain_text', text: 'Открыть настройки'},
                style: 'primary',
                action_id: ACTION_IDS.openSettings,
            }]},
        ],
    };
}

export const LLM_ACCESS_REQUIRED_TEXT =
    'Не могу ответить: для чат-агента нужен подключённый API-ключ LLM, совместимый с прямым '
    + 'режимом (сейчас это ключ OpenAI для Codex). Открой настройки командой `$settings` и подключи его, '
    + 'либо включи командную квоту, если ключ расшарил коллега.';

export function buildLlmAccessRequiredMessage(): {blocks: unknown[]; text: string} {
    return {
        text: LLM_ACCESS_REQUIRED_TEXT,
        blocks: [
            {type: 'section', text: {type: 'mrkdwn', text: LLM_ACCESS_REQUIRED_TEXT}},
            {type: 'actions', elements: [{
                type: 'button',
                text: {type: 'plain_text', text: 'Открыть настройки'},
                style: 'primary',
                action_id: ACTION_IDS.openSettings,
            }]},
        ],
    };
}

export function buildSettingsView(slackUserId: string, state: ChannelSettingsState): unknown {
    const blocks: unknown[] = [
        {type: 'header', text: {type: 'plain_text', text: '🔐 API-ключи LLM'}},
        ...buildLlmBlocks(state),
        {type: 'divider'},
        {type: 'header', text: {type: 'plain_text', text: '👥 Команда'}},
        buildDirectionBlock(state),
        buildCheckboxBlock(
            'Разрешить команде использовать мои API-ключи (запросы оплачиваю я)',
            ACTION_IDS.settingsShareLlmApiKey,
            state.user.shareLlmApiKey,
        ),
        buildCheckboxBlock(
            `Использовать командную квоту (${sharedCredentialCount(state)} доступно)`,
            ACTION_IDS.settingsUseTeamLlmQuota,
            state.user.useTeamLlmQuota,
        ),
        {type: 'divider'},
        {type: 'header', text: {type: 'plain_text', text: '🔌 Интеграции'}},
        ...buildIntegrationBlocks(state),
        {type: 'divider'},
        {type: 'header', text: {type: 'plain_text', text: '📝 Инструкции для агента'}},
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: state.user.customPrompt
                    ? `Установлены (${state.user.customPrompt.length} символов).`
                    : 'Не заданы.',
            },
            accessory: {
                type: 'button',
                text: {type: 'plain_text', text: state.user.customPrompt ? 'Изменить' : 'Добавить'},
                action_id: ACTION_IDS.editCustomPrompt,
            },
        },
    ];
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.settings,
        private_metadata: JSON.stringify({slackUserId}),
        title: {type: 'plain_text', text: '⚙️ Настройки'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks,
    };
}

export function buildLlmApiKeyModalView(params: {
    provider: LlmAccessProvider;
    onboarding: boolean;
}): unknown {
    const label = llmProviderLabel(params.provider);
    const {name, keyPrefix, keysUrl} = LLM_API_KEY_VENDORS[toLlmProvider(params.provider)];
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.llmApiKeySubmit,
        private_metadata: JSON.stringify({provider: params.provider, onboarding: params.onboarding}),
        title: {type: 'plain_text', text: `API-ключ ${name}`},
        submit: {type: 'plain_text', text: 'Подключить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [
            {
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `Создай API-ключ на <${keysUrl}|странице ключей ${name}> и вставь его сюда. `
                        + `Запросы к ${label} оплачиваются с аккаунта, которому принадлежит ключ.`,
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.llmApiKey,
                label: {type: 'plain_text', text: `API-ключ ${name}`},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.llmApiKeyInput,
                    multiline: false,
                    placeholder: {type: 'plain_text', text: `${keyPrefix}…`},
                },
            },
            {
                type: 'context',
                elements: [{
                    type: 'mrkdwn',
                    text: 'Ключ хранится в зашифрованном виде. Удалить его можно в любой момент: `$settings` → «Отключить».',
                }],
            },
        ],
    };
}

function buildLlmBlocks(state: ChannelSettingsState): unknown[] {
    return LLM_ACCESS_PROVIDERS.flatMap((provider) => {
        const credential = state.llmCredentials[provider];
        const label = llmProviderLabel(provider);
        const {name} = LLM_API_KEY_VENDORS[toLlmProvider(provider)];
        const elements: unknown[] = [{
            type: 'button',
            text: {type: 'plain_text', text: credential.hasCredential ? 'Заменить ключ' : 'Подключить'},
            style: credential.hasCredential ? undefined : 'primary',
            action_id: `${ACTION_IDS.settingsConnectLlm}:${provider}`,
            value: provider,
        }];
        if (credential.hasCredential) {
            elements.push({
                type: 'button',
                text: {type: 'plain_text', text: 'Отключить'},
                style: 'danger',
                action_id: `${ACTION_IDS.settingsDisconnectLlm}:${provider}`,
                value: provider,
                confirm: {
                    title: {type: 'plain_text', text: `Отключить ${label}?`},
                    text: {type: 'mrkdwn', text: `Удалить сохранённый API-ключ *${label}*?`},
                    confirm: {type: 'plain_text', text: 'Отключить'},
                    deny: {type: 'plain_text', text: 'Отмена'},
                },
            });
        }
        return [
            {type: 'section', text: {type: 'mrkdwn', text: credential.hasCredential
                ? `✅ *${label}* · ключ ${name}`
                : `⚠️ *${label}* · нужен ключ ${name}`}},
            {type: 'actions', elements},
        ];
    });
}

function buildDirectionBlock(state: ChannelSettingsState): unknown {
    if (state.directions.length === 0) {
        return {type: 'section', text: {type: 'mrkdwn', text: 'Команды пока не настроены.'}};
    }
    const selected = state.directions.find((direction) => direction.id === state.user.teamId);
    if (state.user.teamId !== null) {
        return {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `Текущая команда: *${selected?.name ?? state.user.teamId}*. Переназначение выполняет администратор.`,
            },
        };
    }
    return {
        type: 'section',
        text: {type: 'mrkdwn', text: 'Контекст продукта, архитектуры и команды.'},
        accessory: {
            type: 'static_select',
            action_id: ACTION_IDS.settingsDirection,
            placeholder: {type: 'plain_text', text: 'Выбери команду'},
            options: state.directions.map((direction) => ({
                text: {type: 'plain_text', text: direction.name},
                value: direction.id,
            })),
            ...(selected ? {initial_option: {text: {type: 'plain_text', text: selected.name}, value: selected.id}} : {}),
        },
    };
}

function buildCheckboxBlock(text: string, actionId: string, enabled: boolean): unknown {
    const option = {text: {type: 'plain_text', text}, value: 'enabled'};
    return {
        type: 'section',
        text: {type: 'mrkdwn', text},
        accessory: {type: 'checkboxes', action_id: actionId, options: [option], initial_options: enabled ? [option] : []},
    };
}

function buildIntegrationBlocks(state: ChannelSettingsState): unknown[] {
    const rows: unknown[] = state.integrations.map((integration) => ({
        type: 'section',
        text: {
            type: 'mrkdwn',
            text: `✅ *${integration.connectionAlias}* · ${integrationProviderLabel(integration.provider)} (${integration.authType})`,
        },
        accessory: {
            type: 'button',
            text: {type: 'plain_text', text: 'Отключить'},
            style: 'danger',
            action_id: `${ACTION_IDS.settingsDisconnectIntegration}:${integration.provider}`,
            value: integration.provider,
        },
    }));
    if (rows.length === 0) rows.push({type: 'context', elements: [{type: 'mrkdwn', text: '_Пока ничего не подключено._'}]});
    rows.push({
        type: 'actions',
        elements: [{
            type: 'button',
            text: {type: 'plain_text', text: 'Подключить интеграцию'},
            action_id: ACTION_IDS.integrationSetupChoose,
        }],
    });
    return rows;
}

export function llmProviderLabel(provider: LlmAccessProvider): string {
    return provider === 'codex' ? 'Codex' : 'Claude';
}

function sharedCredentialCount(state: ChannelSettingsState): number {
    return LLM_ACCESS_PROVIDERS.reduce((sum, provider) => sum + state.sharedTeamCredentialCounts[provider], 0);
}
