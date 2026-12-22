import type {IntegrationConfigField} from '../../../integrations/core';
import {VIEW_CALLBACK_IDS} from './ids';

const PICKER_BLOCK_ID = 'integration_picker';
const PICKER_ACTION_ID = 'integration_picker_select';
const BLOCK_PREFIX = 'integration_field_';
const ACTION_PREFIX = 'integration_input_';

export type IntegrationSetupModalInput = {
    readonly provider: string;
    readonly label: string;
    readonly instructions: string | null;
    readonly fields: readonly IntegrationConfigField[];
    readonly stage: 'complete' | 'bootstrap' | 'prepared';
    readonly preparationId?: string;
};

// Slack block and action ids may not contain dots, and the field path may; the
// index keeps the mapping unambiguous even for nested paths.
function blockId(index: number): string {
    return `${BLOCK_PREFIX}${index}`;
}

function actionId(index: number): string {
    return `${ACTION_PREFIX}${index}`;
}

export type IntegrationPickerTarget = {readonly provider: string; readonly label: string};

/**
 * Lets the user say which integration they are connecting. Without it the provider
 * can only ever be chosen for them by whoever called the tool.
 */
export function buildIntegrationPickerModal(
    targets: readonly IntegrationPickerTarget[],
): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.integrationPickerSubmit,
        title: {type: 'plain_text', text: 'Интеграции'},
        submit: {type: 'plain_text', text: 'Далее'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [{
            type: 'input',
            block_id: PICKER_BLOCK_ID,
            label: {type: 'plain_text', text: 'Что подключаем'},
            optional: false,
            element: {
                type: 'static_select',
                action_id: PICKER_ACTION_ID,
                options: targets.map((target) => ({
                    text: {type: 'plain_text', text: target.label.slice(0, 75)},
                    value: target.provider,
                })),
            },
        }],
    };
}

export function readIntegrationPickerSubmission(viewState: unknown): string | null {
    return readValues(viewState).get(`${PICKER_BLOCK_ID}::${PICKER_ACTION_ID}`) ?? null;
}

export function buildIntegrationSetupModal(input: IntegrationSetupModalInput): unknown {
    const blocks: unknown[] = [];
    if (input.instructions) {
        blocks.push({
            type: 'section',
            text: {type: 'mrkdwn', text: input.instructions.slice(0, 3_000)},
        });
    }
    input.fields.forEach((field, index) => {
        blocks.push(buildFieldBlock(field, index));
    });
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.integrationSetupSubmit,
        private_metadata: JSON.stringify({
            provider: input.provider,
            stage: input.stage,
            fields: input.fields,
            preparationId: input.preparationId,
        }),
        title: {type: 'plain_text', text: `Подключить ${input.label}`.slice(0, 24)},
        submit: {type: 'plain_text', text: input.stage === 'bootstrap' ? 'Далее' : 'Подключить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks,
    };
}

function buildFieldBlock(field: IntegrationConfigField, index: number): unknown {
    const hint = field.description
        ? {hint: {type: 'plain_text', text: field.description.slice(0, 150)}}
        : {};
    return {
        type: 'input',
        block_id: blockId(index),
        label: {type: 'plain_text', text: field.label.slice(0, 75)},
        optional: !field.required,
        ...hint,
        element: buildFieldElement(field, index),
    };
}

function buildFieldElement(field: IntegrationConfigField, index: number): unknown {
    const action = actionId(index);
    if (field.type === 'enum') {
        return {
            type: 'static_select',
            action_id: action,
            options: field.options.map((option) => ({
                text: {type: 'plain_text', text: option.slice(0, 75)},
                value: option,
            })),
            ...(typeof field.defaultValue === 'string'
                ? {
                    initial_option: {
                        text: {type: 'plain_text', text: field.defaultValue.slice(0, 75)},
                        value: field.defaultValue,
                    },
                }
                : {}),
        };
    }
    if (field.type === 'boolean') {
        return {
            type: 'static_select',
            action_id: action,
            options: ['true', 'false'].map((option) => ({
                text: {type: 'plain_text', text: option},
                value: option,
            })),
        };
    }
    return {
        type: 'plain_text_input',
        action_id: action,
        ...(field.type === 'stringArray'
            ? {placeholder: {type: 'plain_text', text: 'Через запятую'}}
            : {}),
        // A secret must never be prefilled: the modal is re-rendered on error and
        // an initial value would echo the stored secret back into the client.
        ...(field.secret || !isPrefillable(field.defaultValue)
            ? {}
            : {initial_value: String(field.defaultValue)}),
    };
}

/** Reads a submitted view back into `field path -> value`, typed per field. */
export function readIntegrationSetupSubmission(
    fields: readonly IntegrationConfigField[],
    viewState: unknown,
): Map<string, unknown> {
    const values = readValues(viewState);
    const answers = new Map<string, unknown>();
    fields.forEach((field, index) => {
        const raw = values.get(`${blockId(index)}::${actionId(index)}`);
        if (raw === undefined || raw === '') return;
        answers.set(field.path, coerce(field, raw));
    });
    return answers;
}

function coerce(field: IntegrationConfigField, raw: string): unknown {
    if (field.type === 'number') {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : raw;
    }
    if (field.type === 'boolean') return raw === 'true';
    if (field.type === 'stringArray') {
        return raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    }
    return raw;
}

function readValues(viewState: unknown): Map<string, string> {
    const result = new Map<string, string>();
    if (!isRecord(viewState)) return result;
    const values = isRecord(viewState.state) ? viewState.state.values : viewState.values;
    if (!isRecord(values)) return result;
    for (const [block, actions] of Object.entries(values)) {
        if (!isRecord(actions)) continue;
        for (const [action, payload] of Object.entries(actions)) {
            if (!isRecord(payload)) continue;
            const selected = payload.selected_option;
            const value = typeof payload.value === 'string'
                ? payload.value
                : isRecord(selected) && typeof selected.value === 'string'
                    ? selected.value
                    : null;
            if (value !== null) result.set(`${block}::${action}`, value);
        }
    }
    return result;
}

function isPrefillable(value: unknown): value is string | number | boolean {
    return typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
