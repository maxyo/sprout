import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WorkflowThreadReplyRouterService} from '../../../../src/features/channels/core/workflow-thread-reply-router.service';
import type {UserService} from '../../../../src/features/identity/users/user.service';
import type {
    SubmitWorkflowThreadReplyInput,
    WorkflowQuestionSetService,
    WorkflowThreadReplyResult,
} from '../../../../src/features/workflows/engine/state/workflow-question-set.service';
import {createUserEntity} from '../../../helpers/user.helper';

function router(options: {
    bound?: boolean;
    active?: boolean;
    result?: WorkflowThreadReplyResult;
    submitted?: SubmitWorkflowThreadReplyInput[];
}): WorkflowThreadReplyRouterService {
    const submitted = options.submitted ?? [];
    return new WorkflowThreadReplyRouterService(
        {
            async findByIdentity(channel: string, externalId: string) {
                assert.equal(channel, 'slack');
                return externalId === 'U-unknown'
                    ? null
                    : createUserEntity({userId: 'user-1', active: options.active ?? true});
            },
        } as unknown as UserService,
        {
            async hasActiveThreadBinding() {
                return options.bound ?? true;
            },
            async submitThreadReply(input: SubmitWorkflowThreadReplyInput) {
                submitted.push(input);
                return options.result ?? {status: 'answered', workflowRunId: 'run', questionSetId: 'qs'};
            },
        } as unknown as WorkflowQuestionSetService,
    );
}

const MESSAGE = {
    channel: 'slack' as const,
    channelId: 'C1',
    threadId: '1700000000.000100',
    externalUserId: 'U1',
    externalMessageId: '1700000001.000200',
    text: '  billing service  ',
};

void test('router hands a responder reply to the bound dialog with the canonical user', async () => {
    const submitted: SubmitWorkflowThreadReplyInput[] = [];
    const route = await router({submitted}).tryRoute(MESSAGE);
    assert.deepEqual(route, {routed: true, status: 'answered'});
    assert.deepEqual(submitted, [{
        thread: {channel: 'slack', channelId: 'C1', threadId: '1700000000.000100'},
        externalMessageId: '1700000001.000200',
        actorUserId: 'user-1',
        text: 'billing service',
    }]);
});

void test('router leaves commands, unbound threads, strangers and non-responders to the channel', async () => {
    const submitted: SubmitWorkflowThreadReplyInput[] = [];
    assert.deepEqual(await router({submitted}).tryRoute({...MESSAGE, text: '$workflow status run'}), {
        routed: false,
        reason: 'command',
    });
    assert.deepEqual(await router({submitted}).tryRoute({...MESSAGE, text: '/cancel'}), {
        routed: false,
        reason: 'command',
    });
    assert.deepEqual(await router({submitted}).tryRoute({...MESSAGE, text: '   '}), {
        routed: false,
        reason: 'empty',
    });
    assert.deepEqual(await router({bound: false, submitted}).tryRoute(MESSAGE), {
        routed: false,
        reason: 'not_bound',
    });
    assert.deepEqual(await router({submitted}).tryRoute({...MESSAGE, externalUserId: 'U-unknown'}), {
        routed: false,
        reason: 'unknown_user',
    });
    assert.deepEqual(await router({active: false, submitted}).tryRoute(MESSAGE), {
        routed: false,
        reason: 'unknown_user',
    });
    assert.equal(submitted.length, 0);
    assert.deepEqual(await router({result: {status: 'not_responder'}}).tryRoute(MESSAGE), {
        routed: false,
        reason: 'not_responder',
    });
});

void test('router treats a redelivered or queued reply as taken by the dialog', async () => {
    assert.deepEqual(await router({result: {status: 'duplicate'}}).tryRoute(MESSAGE), {
        routed: true,
        status: 'duplicate',
    });
    assert.deepEqual(
        await router({result: {status: 'queued', workflowRunId: 'root'}}).tryRoute({...MESSAGE, threadId: null}),
        {routed: true, status: 'queued'},
    );
});
