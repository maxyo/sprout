import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import type {SlackInteractionService} from '../../../src/features/slack/conversation/slack-interaction.service';
import type {SlackConversationService} from '../../../src/features/slack/conversation/slack-conversation.service';
import {SlackBoltService} from '../../../src/features/slack/entrypoint/slack-bolt.service';
import {ACTION_IDS, VIEW_CALLBACK_IDS} from '../../../src/features/slack/ui/block-kit';

type ActionArgs = {
    ack(): Promise<void>;
    action: {value: string};
    body: {user: {id: string}; trigger_id: string};
    respond(value: unknown): Promise<void>;
    client: {views: {open(value: unknown): Promise<unknown>; update(value: unknown): Promise<unknown>}};
};
type Handler = (args: ActionArgs) => Promise<void>;
type SubmissionArgs = {
    ack(value?: unknown): Promise<void>;
    body: {user: {id: string}};
    view: {private_metadata: string; state: {values: Record<string, Record<string, {type: string; value: string}>>}};
    client: {chat: {postMessage(value: unknown): Promise<void>}};
};
type SubmissionHandler = (args: SubmissionArgs) => Promise<void>;

function handlers(gateway: Partial<SlackApprovalGateway>, conversation: Partial<SlackConversationService> = {}, workflow = false) {
    const registered = new Map<string, Handler>();
    const submissions = new Map<string, SubmissionHandler>();
    const service = new SlackBoltService({} as AppConfig, conversation as SlackConversationService,
        gateway as SlackApprovalGateway, {} as SlackInteractionService);
    (service as unknown as {app: unknown}).app = {
        action(id: string, handler: Handler) { registered.set(id, handler); },
        view(id: string, handler: SubmissionHandler) {submissions.set(id, handler);},
    };
    if (workflow) (service as unknown as {registerWorkflowActions(): void}).registerWorkflowActions();
    else (service as unknown as {registerIntegrationActions(): void}).registerIntegrationActions();
    return Object.assign((id: string) => { const handler = registered.get(id); assert.ok(handler); return handler; }, {
        submission(id: string) {const handler = submissions.get(id); assert.ok(handler); return handler;},
    });
}

function args(actor = 'U-member') {
    const replies: unknown[] = [];
    const modals: unknown[] = [];
    const input: ActionArgs = {
        async ack() {}, action: {value: 'approval-1'}, body: {user: {id: actor}, trigger_id: 'trigger'},
        async respond(value) { replies.push(value); },
        client: {views: {
            async open(value) { modals.push(value); return {view: {id: 'modal'}}; },
            async update(value) { modals.push(value); return {}; },
        }},
    };
    return {input, replies, modals};
}

void test('question button opens current child questions for the clicking responder', async () => {
    const get = handlers({}, {
        async handleWorkflowPendingQuestions(userId, runId) {
            assert.equal(userId, 'U-member');
            assert.equal(runId, 'child-run');
            return {status: 'ok', tuple: {workflowRunId: runId, questionSetId: 'questions', questionSetRevision: 2},
                questions: [{id: 'repo', prompt: 'Репозиторий?', required: true}, {id: 'quality', prompt: 'Качество?', required: true}],
                inThread: false};
        },
    }, true);
    const {input, modals} = args();
    input.action.value = 'child-run';
    await get(ACTION_IDS.wfAnswerQuestions)(input);
    assert.equal(modals.length, 1);
    const body = JSON.stringify(modals[0]);
    assert.match(body, /wf_questions_submit/u);
    assert.match(body, /Репозиторий/u);
    assert.match(body, /Качество/u);
    assert.match(body, /child-run/u);
});

void test('question button refuses stale requests and other responders without opening a form', async () => {
    for (const status of ['not_waiting', 'not_responder'] as const) {
        const get = handlers({}, {async handleWorkflowPendingQuestions() {return {status};}}, true);
        const {input, modals, replies} = args();
        await get(ACTION_IDS.wfAnswerQuestions)(input);
        assert.equal(modals.length, 0);
        assert.equal(replies.length, 1);
    }
});

void test('question form submits separate plain-text answers through the durable interaction path', async () => {
    const submitted: unknown[] = [];
    const acknowledged: unknown[] = [];
    const get = handlers({}, {
        async handleWorkflowQuestionsSubmit(userId, input) {
            submitted.push({userId, ...input});
            return {ok: true, message: 'Ответы приняты'};
        },
    }, true);
    await get.submission(VIEW_CALLBACK_IDS.wfQuestionsSubmit)({
        async ack(value) {acknowledged.push(value);},
        body: {user: {id: 'U-member'}},
        view: {
            private_metadata: JSON.stringify({workflowRunId: 'child-run', questionSetId: 'questions', questionSetRevision: 2, questionIds: ['repo', 'quality']}),
            state: {values: {
                wf_question_0_block: {wf_question_0_input: {type: 'plain_text_input', value: 'group/android'}},
                wf_question_1_block: {wf_question_1_input: {type: 'plain_text_input', value: 'Не более 2 МБ'}},
            }},
        },
        client: {chat: {async postMessage() {}}},
    });
    assert.deepEqual(submitted, [{userId: 'U-member', workflowRunId: 'child-run', questionSetId: 'questions', questionSetRevision: 2,
        answers: {repo: 'group/android', quality: 'Не более 2 МБ'}}]);
    assert.deepEqual(acknowledged, [undefined]);
});
