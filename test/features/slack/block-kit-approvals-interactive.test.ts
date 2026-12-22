import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    buildApprovalCommentModal,
    buildApprovalDetailsModal,
    buildApprovalRequestBlocks,
    buildApprovalResolvedBlocks,
    buildAskUserChoiceBlocks,
    buildAskUserTextBlocks,
    buildAskUserTextModal,
    buildDynamicFormModal,
    ACTION_IDS,
    SLACK_SECTION_TEXT_MAX_CHARS,
    VIEW_CALLBACK_IDS,
    type FormField,
} from '../../../src/features/slack/ui/block-kit';
import {formatApprovalParamsSummary} from '../../../src/features/channels/core/approval-params-summary.util';
import {extractFormFieldValue} from '../../../src/features/slack/entrypoint/slack-bolt.service';

type Block = {
    type?: string;
    text?: {type?: string; text?: string};
    elements?: Element[];
    accessory?: Element;
    block_id?: string;
    label?: {text?: string};
    element?: Element;
    optional?: boolean;
};

type Element = {
    type?: string;
    text?: {type?: string; text?: string} | string;
    action_id?: string;
    value?: string;
    style?: string;
    options?: Array<{text?: {text?: string}; value?: string; description?: {text?: string}}>;
    placeholder?: {text?: string};
    multiline?: boolean;
    initial_value?: string;
    initial_date?: string;
    initial_option?: {value?: string};
};

type Modal = {
    type?: string;
    callback_id?: string;
    private_metadata?: string;
    title?: {text?: string};
    blocks?: Block[];
};

type FormStateValue = {
    value?: string;
    selected_date?: string;
    selected_option?: {value?: string};
    selected_options?: Array<{value?: string}>;
};

function asBlocks(value: unknown): Block[] {
    assert.ok(Array.isArray(value));
    return value as Block[];
}

function asModal(value: unknown): Modal {
    assert.equal(typeof value, 'object');
    assert.notEqual(value, null);
    return value as Modal;
}

function actionElements(blocks: Block[]): Element[] {
    return blocks.flatMap((block) => block.elements ?? []);
}

function interactiveElements(blocks: Block[]): Element[] {
    return actionElements(blocks).filter((element) => typeof element.action_id === 'string');
}

function elementText(element: Element | undefined): string | undefined {
    if (!element) return undefined;
    if (typeof element.text === 'string') return element.text;
    return element.text?.text;
}

function parseValue(value: string): {id?: string; value?: string} {
    return JSON.parse(value) as {id?: string; value?: string};
}

function readParamChunk(block: Block): string {
    const text = block.text?.text;
    if (typeof text !== 'string') throw new Error('Expected section text');
    const body = text.startsWith('*Параметры:*\n') ? text.slice('*Параметры:*\n'.length) : text;
    return readCodeBlockChunk(body);
}

function readCodeBlockChunk(text: string): string {
    assert.ok(text.startsWith('```\n'));
    assert.ok(text.endsWith('\n```'));
    return text.slice(4, -4);
}

void test('approval request blocks preserve action ids and approval id values', () => {
    const blocks = asBlocks(buildApprovalRequestBlocks({
        approvalId: 'approval-123',
        toolName: 'git_push',
        paramsSummary: '',
        level: 'critical',
    }));

    const buttons = interactiveElements(blocks);

    assert.deepEqual(buttons.map((button) => button.action_id), [
        ACTION_IDS.approvalApprove,
        ACTION_IDS.approvalDeny,
        ACTION_IDS.approvalComment,
        ACTION_IDS.approvalDetails,
    ]);
    assert.deepEqual(buttons.map((button) => button.value), [
        'approval-123',
        'approval-123',
        'approval-123',
        'approval-123',
    ]);
    assert.equal(buttons[0]?.style, 'primary');
    assert.equal(buttons[1]?.style, 'danger');
    assert.ok(blocks.some((block) => block.type === 'context' && elementText(block.elements?.[0])?.includes('может изменить код')));
});

void test('approval request blocks expose a Подробнее button wired to the details action', () => {
    const blocks = asBlocks(buildApprovalRequestBlocks({
        approvalId: 'approval-details',
        toolName: 'git_push',
        paramsSummary: '',
        level: 'normal',
    }));
    const buttons = interactiveElements(blocks);
    const detailsButton = buttons.find((button) => button.action_id === ACTION_IDS.approvalDetails);

    assert.ok(detailsButton, 'expected a details button in the request blocks');
    assert.equal(detailsButton?.value, 'approval-details');
    assert.equal(elementText(detailsButton), 'Подробнее');
    assert.deepEqual(buttons.map((button) => button.action_id), [
        ACTION_IDS.approvalApprove,
        ACTION_IDS.approvalDeny,
        ACTION_IDS.approvalComment,
        ACTION_IDS.approvalDetails,
    ]);
});

void test('approval request blocks render the full params summary across Slack-sized chunks', () => {
    const args = {body: 'x'.repeat(3200), nested: {enabled: true, count: 2}};
    const summary = formatApprovalParamsSummary(args);

    const blocks = asBlocks(buildApprovalRequestBlocks({
        approvalId: 'approval-long',
        toolName: 'webhook_post',
        paramsSummary: summary,
        level: 'normal',
    }));
    const paramBlocks = blocks.filter((block) => block.type === 'section' && block.text?.text?.includes('```'));
    const restoredSummary = paramBlocks.map(readParamChunk).join('');

    assert.ok(paramBlocks.length > 1);
    assert.equal(restoredSummary, summary);
    assert.equal(restoredSummary.includes('…'), false);
    assert.equal((restoredSummary.match(/x/g) ?? []).length, 3200);
});

void test('approval comment modal round-trips approval metadata and input ids', () => {
    const modal = asModal(buildApprovalCommentModal('approval-abc', 'jira_transition'));

    assert.equal(modal.type, 'modal');
    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.approvalCommentSubmit);
    assert.deepEqual(JSON.parse(modal.private_metadata ?? '{}'), {approvalId: 'approval-abc'});
    const inputBlock = modal.blocks?.find((block) => block.block_id === 'approval_comment_block');
    assert.equal(inputBlock?.element?.action_id, 'approval_comment_input');
    assert.equal(inputBlock?.element?.multiline, true);
});

void test('approval resolved blocks keep approved, denied and commented states structural', () => {
    const approved = asBlocks(buildApprovalResolvedBlocks('approval-a', 'tool_a', {action: 'approved'}));
    const denied = asBlocks(buildApprovalResolvedBlocks('approval-b', 'tool_b', {action: 'denied'}));
    const commented = asBlocks(buildApprovalResolvedBlocks('approval-c', 'tool_c', {action: 'commented', comment: 'Need safer input'}));

    assert.equal(approved[0]?.text?.text, '*tool_a* — подтверждён');
    assert.equal(denied[0]?.text?.text, '*tool_b* — отклонён');
    assert.equal(commented[0]?.text?.text, '*tool_c* — отклонён с комментарием');
    assert.equal(elementText(commented[1]?.elements?.[0]), '> Need safer input');
    assert.equal(interactiveElements(approved).at(-1)?.action_id, ACTION_IDS.approvalDetails);
    assert.equal(interactiveElements(approved).at(-1)?.value, 'approval-a');
});

void test('approval details modal renders redacted details as code block', () => {
    const modal = asModal(buildApprovalDetailsModal('{"token":"[redacted]"}'));

    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.approvalDetailsView);
    assert.match(modal.blocks?.[0]?.text?.text ?? '', /\[redacted\]/);
});

void test('approval details modal splits long details under Slack section text limit', () => {
    const details = '<>&'.repeat(1_200);
    const modal = asModal(buildApprovalDetailsModal(details));
    const sectionTexts = modal.blocks?.map((block) => block.text?.text ?? '') ?? [];

    assert.ok(sectionTexts.length > 1);
    assert.equal(sectionTexts.every((text) => text.length <= SLACK_SECTION_TEXT_MAX_CHARS), true);
    assert.equal(sectionTexts.map(readCodeBlockChunk).join(''), details);
});

void test('ask-user choice buttons use parser-compatible action ids and JSON values', () => {
    const blocks = asBlocks(buildAskUserChoiceBlocks('interaction-1', 'Pick one', [
        {label: 'First choice', value: 'first'},
        {label: 'Second choice', value: 'second'},
    ]));
    const buttons = interactiveElements(blocks);

    assert.deepEqual(buttons.map((button) => button.action_id), [
        `${ACTION_IDS.askUserChoice}:0`,
        `${ACTION_IDS.askUserChoice}:1`,
    ]);
    assert.deepEqual(buttons.map((button) => parseValue(button.value ?? '')), [
        {id: 'interaction-1', value: 'first'},
        {id: 'interaction-1', value: 'second'},
    ]);
});

void test('ask-user select choices use shared action id and JSON option values', () => {
    const choices = Array.from({length: 6}, (_, idx) => ({label: `Choice ${idx + 1}`, value: `value-${idx + 1}`}));
    const blocks = asBlocks(buildAskUserChoiceBlocks('interaction-2', 'Pick many?', choices));
    const select = interactiveElements(blocks)[0];

    assert.equal(select?.type, 'static_select');
    assert.equal(select.action_id, ACTION_IDS.askUserChoice);
    assert.deepEqual(select.options?.map((option) => parseValue(option.value ?? '')), choices.map((choice) => ({
        id: 'interaction-2',
        value: choice.value,
    })));
});

void test('ask-user text prompt and modal round-trip interaction metadata', () => {
    const blocks = asBlocks(buildAskUserTextBlocks('interaction-text', 'Explain the risk'));

    assert.equal(blocks[0]?.accessory?.action_id, ACTION_IDS.askUserTextOpen);
    assert.equal(blocks[0]?.accessory?.value, 'interaction-text');

    const modal = asModal(buildAskUserTextModal('interaction-text', 'Explain the risk', 'Short answer'));
    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.askUserTextSubmit);
    assert.deepEqual(JSON.parse(modal.private_metadata ?? '{}'), {interactionId: 'interaction-text'});
    const inputBlock = modal.blocks?.find((block) => block.block_id === 'ask_user_text_block');
    assert.equal(inputBlock?.element?.action_id, 'ask_user_text_input');
    assert.equal(inputBlock?.element?.placeholder?.text, 'Short answer');
});

void test('dynamic form modal metadata, block ids and action ids round-trip field values', () => {
    const fields: FormField[] = [
        {id: 'summary', type: 'text', label: 'Summary', required: true, initial: 'Draft'},
        {id: 'due', type: 'date', label: 'Due date'},
        {id: 'priority', type: 'select', label: 'Priority', options: [{label: 'High', value: 'high'}], initial: 'high'},
        {id: 'tags', type: 'multi_select', label: 'Tags', options: [{label: 'Backend', value: 'backend'}, {label: 'Ops', value: 'ops'}]},
        {id: 'decision', type: 'radio', label: 'Decision', options: [{label: 'Approve', value: 'approve'}]},
        {id: 'checks', type: 'checkboxes', label: 'Checks', options: [{label: 'Tests', value: 'tests'}]},
    ];

    const modal = asModal(buildDynamicFormModal('interaction-form', 'Release approval form title that is longer than Slack allows', 'Fill all fields', fields));
    const metadata = JSON.parse(modal.private_metadata ?? '{}') as {interactionId?: string; formFieldIds?: string[]};
    const inputBlocks = modal.blocks?.filter((block) => block.type === 'input') ?? [];

    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.askUserTextSubmit);
    assert.equal(modal.title?.text, 'Release approval form ti');
    assert.deepEqual(metadata, {
        interactionId: 'interaction-form',
        formFieldIds: ['summary', 'due', 'priority', 'tags', 'decision', 'checks'],
    });
    assert.deepEqual(inputBlocks.map((block) => [block.block_id, block.element?.action_id, block.element?.type, block.optional]), [
        ['form_summary', 'form_input_summary', 'plain_text_input', false],
        ['form_due', 'form_input_due', 'datepicker', true],
        ['form_priority', 'form_input_priority', 'static_select', true],
        ['form_tags', 'form_input_tags', 'multi_static_select', true],
        ['form_decision', 'form_input_decision', 'radio_buttons', true],
        ['form_checks', 'form_input_checks', 'checkboxes', true],
    ]);

    const state: Record<string, Record<string, FormStateValue>> = {
        form_summary: {form_input_summary: {value: 'Ship it'}},
        form_due: {form_input_due: {selected_date: '2026-06-10'}},
        form_priority: {form_input_priority: {selected_option: {value: 'high'}}},
        form_tags: {form_input_tags: {selected_options: [{value: 'backend'}, {value: 'ops'}]}},
        form_decision: {form_input_decision: {selected_option: {value: 'approve'}}},
        form_checks: {form_input_checks: {selected_options: [{value: 'tests'}]}},
    };
    const values: Record<string, string | string[] | null> = {};
    for (const fieldId of metadata.formFieldIds ?? []) {
        values[fieldId] = extractFormFieldValue(state, `form_${fieldId}`, `form_input_${fieldId}`);
    }

    assert.deepEqual(values, {
        summary: 'Ship it',
        due: '2026-06-10',
        priority: 'high',
        tags: ['backend', 'ops'],
        decision: 'approve',
        checks: ['tests'],
    });
});
