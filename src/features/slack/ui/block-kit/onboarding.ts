import type {ChannelSettingsState} from '../../../channels/core/settings/channel-settings-menu.service';
import {LLM_ACCESS_PROVIDERS} from '../../../identity/auth/llm-access-provider';
import {ACTION_IDS, VIEW_CALLBACK_IDS} from './ids';
import {llmProviderLabel} from './settings';

export type OnboardingStep = 1 | 2 | 3 | 4 | 5;

export function buildOnboardingWelcomeMessage(): {blocks: unknown[]; text: string} {
    return {
        text: 'Перед началом работы настройте ассистента.',
        blocks: [
            {type: 'section', text: {type: 'mrkdwn', text: '*Добро пожаловать!*\nПеред началом работы выполните быструю настройку ассистента.'}},
            {type: 'actions', elements: [{
                type: 'button',
                text: {type: 'plain_text', text: 'Начать настройку'},
                style: 'primary',
                action_id: ACTION_IDS.onboardingStart,
            }]},
        ],
    };
}

export function buildOnboardingView(slackUserId: string, step: OnboardingStep, state: ChannelSettingsState): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.onboarding,
        private_metadata: JSON.stringify({slackUserId, step}),
        title: {type: 'plain_text', text: 'Быстрый старт'},
        ...(step === 5 ? {submit: {type: 'plain_text', text: 'Готово'}} : {}),
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: [
            {type: 'context', elements: [{type: 'mrkdwn', text: `Шаг ${step} из 5`}]},
            {type: 'divider'},
            ...stepBlocks(step, state),
            ...(step < 5 ? [{
                type: 'actions',
                elements: [{
                    type: 'button',
                    text: {type: 'plain_text', text: step === 4 ? 'Дальше' : 'Продолжить'},
                    style: 'primary',
                    action_id: ACTION_IDS.onboardingNext,
                    value: String(step + 1),
                }],
            }] : []),
        ],
    };
}

function stepBlocks(step: OnboardingStep, state: ChannelSettingsState): unknown[] {
    if (step === 1) {
        const selected = state.directions.find((direction) => direction.id === state.user.teamId);
        return [
            {type: 'header', text: {type: 'plain_text', text: 'Выбор команды'}},
            state.directions.length === 0
                ? {type: 'section', text: {type: 'mrkdwn', text: 'Команды пока не настроены. Обратитесь к администратору Sprout.'}}
                : {
                    type: 'section',
                    text: {type: 'mrkdwn', text: 'Команда определяет контекст, известный ассистенту.'},
                    accessory: {
                        type: 'static_select',
                        action_id: ACTION_IDS.onboardingDirection,
                        placeholder: {type: 'plain_text', text: 'Выбери команду'},
                        options: state.directions.map((direction) => ({text: {type: 'plain_text', text: direction.name}, value: direction.id})),
                        ...(selected ? {initial_option: {text: {type: 'plain_text', text: selected.name}, value: selected.id}} : {}),
                    },
                },
        ];
    }
    if (step === 2) {
        return [
            {type: 'header', text: {type: 'plain_text', text: 'API-ключ LLM'}},
            {type: 'section', text: {type: 'mrkdwn', text: 'Подключите API-ключ OpenAI для Codex или Anthropic для Claude либо включите командную квоту.'}},
            {type: 'actions', elements: LLM_ACCESS_PROVIDERS.map((provider) => ({
                type: 'button',
                text: {type: 'plain_text', text: state.llmCredentials[provider].hasCredential ? `Ключ ${llmProviderLabel(provider)} подключён` : `Подключить ${llmProviderLabel(provider)}`},
                style: state.llmCredentials[provider].hasCredential ? 'primary' : undefined,
                action_id: `${ACTION_IDS.onboardingConnectLlm}:${provider}`,
                value: provider,
            }))},
            {type: 'actions', elements: [{
                type: 'button',
                text: {type: 'plain_text', text: state.user.useTeamLlmQuota ? 'Командная квота включена' : 'Использовать командную квоту'},
                style: state.user.useTeamLlmQuota ? 'primary' : undefined,
                action_id: ACTION_IDS.onboardingUseTeamQuota,
                value: 'enabled',
            }]},
        ];
    }
    if (step === 3) {
        return [
            {type: 'header', text: {type: 'plain_text', text: 'Шаринг API-ключей'}},
            {type: 'section', text: {type: 'mrkdwn', text: 'Можно разрешить участникам своей команды использовать подключённые API-ключи. Ключи не копируются, запросы команды оплачиваются с вашего аккаунта.'}},
            {type: 'actions', elements: [
                {type: 'button', text: {type: 'plain_text', text: 'Разрешить'}, style: state.user.shareLlmApiKey ? 'primary' : undefined, action_id: `${ACTION_IDS.onboardingShareLlmApiKey}:enabled`, value: 'enabled'},
                {type: 'button', text: {type: 'plain_text', text: 'Не разрешать'}, style: state.user.shareLlmApiKey ? undefined : 'primary', action_id: `${ACTION_IDS.onboardingShareLlmApiKey}:disabled`, value: 'disabled'},
            ]},
        ];
    }
    if (step === 4) {
        return [
            {type: 'header', text: {type: 'plain_text', text: 'Интеграции'}},
            {type: 'section', text: {type: 'mrkdwn', text: state.integrations.length > 0 ? `Подключено: ${state.integrations.map((row) => row.provider).join(', ')}` : 'Интеграции можно подключить сейчас или позже через `$settings`.'}},
            {type: 'actions', elements: [{type: 'button', text: {type: 'plain_text', text: 'Подключить интеграцию'}, action_id: ACTION_IDS.integrationSetupChoose}]},
        ];
    }
    return [
        {type: 'header', text: {type: 'plain_text', text: 'Готово'}},
        {type: 'section', text: {type: 'mrkdwn', text: 'Настройка завершена. Напишите ассистенту обычным сообщением или используйте `$help`.'}},
    ];
}
