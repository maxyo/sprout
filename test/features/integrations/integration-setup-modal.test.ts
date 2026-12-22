import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    deriveIntegrationConfigFields,
} from '../../../src/features/integrations/core/integration-config-form';
import {
    buildIntegrationSetupModal,
    readIntegrationSetupSubmission,
} from '../../../src/features/slack/ui/block-kit/integration-setup-modal';

const CONFIG = z.object({
    baseUrl: z.string(),
    webhookToken: z.string().optional(),
    requestTimeoutMs: z.number().int().default(30_000),
    visibility: z.enum(['private', 'public']).optional(),
    oauth: z.object({scopes: z.array(z.string())}).optional(),
}).strict();

const FIELDS = deriveIntegrationConfigFields(CONFIG, ['webhookToken']);

type Block = {
    block_id: string;
    optional: boolean;
    label: {text: string};
    element: {type: string; action_id: string; initial_value?: string};
};

function modalBlocks(): Block[] {
    const modal = buildIntegrationSetupModal({
        provider: 'gitlab',
        label: 'GitLab',
        instructions: 'Create a token.',
        fields: FIELDS,
        stage: 'complete',
    }) as {blocks: (Block | {type: string})[]};
    return modal.blocks.filter((block): block is Block => 'block_id' in block);
}

function submittedView(values: Record<string, string>): unknown {
    const blocks = modalBlocks();
    const state: Record<string, Record<string, unknown>> = {};
    for (const [label, value] of Object.entries(values)) {
        const index = FIELDS.findIndex((field) => field.path === label);
        const block = blocks[index];
        assert.ok(block, label);
        state[block.block_id] = {
            [block.element.action_id]: block.element.type === 'static_select'
                ? {selected_option: {value}}
                : {value},
        };
    }
    return {state: {values: state}};
}

void test('the modal renders one input per field and marks optional ones', () => {
    const blocks = modalBlocks();

    assert.deepEqual(blocks.map((block) => block.label.text), FIELDS.map((f) => f.label));
    assert.equal(blocks[0]?.optional, false);
    assert.equal(blocks[1]?.optional, true);
});

void test('an enum renders as a select and a plain field as a text input', () => {
    const blocks = modalBlocks();
    const visibility = blocks[FIELDS.findIndex((f) => f.path === 'visibility')];
    const baseUrl = blocks[FIELDS.findIndex((f) => f.path === 'baseUrl')];

    assert.equal(visibility?.element.type, 'static_select');
    assert.equal(baseUrl?.element.type, 'plain_text_input');
});

void test('a secret field is never prefilled while a default is', () => {
    const blocks = modalBlocks();
    const secret = blocks[FIELDS.findIndex((f) => f.path === 'webhookToken')];
    const withDefault = blocks[FIELDS.findIndex((f) => f.path === 'requestTimeoutMs')];

    assert.equal(secret?.element.initial_value, undefined);
    assert.equal(withDefault?.element.initial_value, '30000');
});

void test('a submitted form reads back with each value typed per its field', () => {
    const answers = readIntegrationSetupSubmission(FIELDS, submittedView({
        baseUrl: 'https://gitlab.example.test',
        requestTimeoutMs: '45000',
        visibility: 'private',
        'oauth.scopes': 'api, read_user',
    }));

    assert.equal(answers.get('baseUrl'), 'https://gitlab.example.test');
    assert.equal(answers.get('requestTimeoutMs'), 45_000);
    assert.equal(answers.get('visibility'), 'private');
    assert.deepEqual(answers.get('oauth.scopes'), ['api', 'read_user']);
    // An untouched optional input must stay absent so the schema default applies.
    assert.equal(answers.has('webhookToken'), false);
});
