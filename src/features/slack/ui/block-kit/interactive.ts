import {ACTION_IDS, VIEW_CALLBACK_IDS} from './ids';

export function buildAskUserChoiceBlocks(interactionId: string, question: string, choices: Array<{label: string; value: string}>): unknown[] {
    const blocks: unknown[] = [
        {
            type: 'section',
            text: {type: 'mrkdwn', text: `💬 ${question}`},
        },
    ];
    if (choices.length <= 5) {
        blocks.push({
            type: 'actions',
            elements: choices.map((c, idx) => ({
                type: 'button',
                text: {type: 'plain_text', text: c.label.slice(0, 75)},
                action_id: `${ACTION_IDS.askUserChoice}:${idx}`,
                value: JSON.stringify({id: interactionId, value: c.value}),
            })),
        });
    } else {
        blocks.push({
            type: 'actions',
            elements: [{
                type: 'static_select',
                placeholder: {type: 'plain_text', text: 'Выберите...'},
                action_id: ACTION_IDS.askUserChoice,
                options: choices.map((c) => ({
                    text: {type: 'plain_text', text: c.label.slice(0, 75)},
                    value: JSON.stringify({id: interactionId, value: c.value}),
                })),
            }],
        });
    }
    return blocks;
}

export function buildAskUserTextBlocks(interactionId: string, question: string): unknown[] {
    return [
        {
            type: 'section',
            text: {type: 'mrkdwn', text: `💬 ${question}`},
            accessory: {
                type: 'button',
                text: {type: 'plain_text', text: 'Ответить'},
                action_id: ACTION_IDS.askUserTextOpen,
                value: interactionId,
            },
        },
    ];
}

export function buildAskUserTextModal(interactionId: string, question: string, placeholder?: string): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.askUserTextSubmit,
        private_metadata: JSON.stringify({interactionId}),
        title: {type: 'plain_text', text: 'Ответ агенту'},
        submit: {type: 'plain_text', text: 'Отправить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [
            {
                type: 'section',
                text: {type: 'mrkdwn', text: question},
            },
            {
                type: 'input',
                block_id: 'ask_user_text_block',
                label: {type: 'plain_text', text: 'Ответ'},
                element: {
                    type: 'plain_text_input',
                    action_id: 'ask_user_text_input',
                    multiline: true,
                    placeholder: placeholder ? {type: 'plain_text', text: placeholder} : undefined,
                },
            },
        ],
    };
}

export function buildAskUserResolvedBlocks(question: string, answer: string): unknown[] {
    return [
        {type: 'section', text: {type: 'mrkdwn', text: `💬 ${question}`}},
        {type: 'context', elements: [{type: 'mrkdwn', text: `✅ _${answer}_`}]},
    ];
}

export type FormFieldOption = {label: string; value: string; description?: string};

export type FormField = {
    id: string;
    type: 'text' | 'textarea' | 'select' | 'multi_select' | 'radio' | 'checkboxes' | 'date' | 'number' | 'url' | 'email';
    label: string;
    placeholder?: string;
    required?: boolean;
    options?: FormFieldOption[];
    initial?: string | string[];
};

export function buildDynamicFormModal(interactionId: string, title: string, description: string | undefined, fields: FormField[]): unknown {
    const blocks: unknown[] = [];
    if (description) {
        blocks.push({type: 'section', text: {type: 'mrkdwn', text: description}});
    }
    for (const field of fields) {
        blocks.push(buildFormFieldBlock(field));
    }
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.askUserTextSubmit,
        private_metadata: JSON.stringify({interactionId, formFieldIds: fields.map((f) => f.id)}),
        title: {type: 'plain_text', text: title.slice(0, 24)},
        submit: {type: 'plain_text', text: 'Отправить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks,
    };
}

function buildFormFieldBlock(field: FormField): unknown {
    const blockId = `form_${field.id}`;
    const actionId = `form_input_${field.id}`;
    const placeholder = field.placeholder ? {type: 'plain_text', text: field.placeholder} : undefined;

    let element: unknown;
    switch (field.type) {
        case 'text':
            element = {type: 'plain_text_input', action_id: actionId, placeholder, ...(field.initial ? {initial_value: String(field.initial)} : {})};
            break;
        case 'textarea':
            element = {type: 'plain_text_input', action_id: actionId, multiline: true, placeholder, ...(field.initial ? {initial_value: String(field.initial)} : {})};
            break;
        case 'number':
            element = {type: 'number_input', action_id: actionId, is_decimal_allowed: true, placeholder, ...(field.initial ? {initial_value: String(field.initial)} : {})};
            break;
        case 'url':
            element = {type: 'url_text_input', action_id: actionId, placeholder, ...(field.initial ? {initial_value: String(field.initial)} : {})};
            break;
        case 'email':
            element = {type: 'email_text_input', action_id: actionId, placeholder, ...(field.initial ? {initial_value: String(field.initial)} : {})};
            break;
        case 'date':
            element = {type: 'datepicker', action_id: actionId, placeholder, ...(field.initial ? {initial_date: String(field.initial)} : {})};
            break;
        case 'select':
            element = {
                type: 'static_select', action_id: actionId, placeholder,
                options: (field.options ?? []).map(toSlackOption),
                ...(field.initial ? {initial_option: toSlackOption({label: String(field.initial), value: String(field.initial)})} : {}),
            };
            break;
        case 'multi_select':
            element = {
                type: 'multi_static_select', action_id: actionId, placeholder,
                options: (field.options ?? []).map(toSlackOption),
            };
            break;
        case 'radio':
            element = {
                type: 'radio_buttons', action_id: actionId,
                options: (field.options ?? []).map(toSlackOption),
            };
            break;
        case 'checkboxes':
            element = {
                type: 'checkboxes', action_id: actionId,
                options: (field.options ?? []).map(toSlackOption),
            };
            break;
        default:
            element = {type: 'plain_text_input', action_id: actionId, placeholder};
    }

    return {
        type: 'input',
        block_id: blockId,
        label: {type: 'plain_text', text: field.label},
        optional: !field.required,
        element,
    };
}

function toSlackOption(opt: FormFieldOption): unknown {
    return {
        text: {type: 'plain_text', text: opt.label.slice(0, 75)},
        value: opt.value,
        ...(opt.description ? {description: {type: 'plain_text', text: opt.description.slice(0, 75)}} : {}),
    };
}

export function buildCustomPromptModal(currentPrompt: string | null): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.customPromptSubmit,
        title: {type: 'plain_text', text: 'Инструкции'},
        submit: {type: 'plain_text', text: 'Сохранить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [
            {
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: 'Этот текст будет добавлен к инструкциям агента при каждом разговоре с тобой. Опиши свои предпочтения, контекст работы, правила.',
                },
            },
            {
                type: 'input',
                block_id: 'custom_prompt_block',
                label: {type: 'plain_text', text: 'Промт'},
                optional: true,
                element: {
                    type: 'plain_text_input',
                    action_id: 'custom_prompt_input',
                    multiline: true,
                    max_length: 3000,
                    initial_value: currentPrompt ?? '',
                    placeholder: {type: 'plain_text', text: 'Например: Отвечай на русском. Я бэкенд-разработчик, работаю с core и automations. При ревью обращай внимание на SQL-инъекции.'},
                },
            },
        ],
    };
}
