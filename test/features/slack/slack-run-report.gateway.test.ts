import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WebAPIPlatformError, WebAPIRequestError} from '@slack/web-api';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import {SlackRunReportGateway} from '../../../src/features/channels/slack/slack-run-report.gateway';
import {ChannelDeliveryError} from '../../../src/features/channels/core/channel-delivery.error';
import {WorkflowRunReportViewSchema} from '../../../src/features/channels/core/workflow-run-report';

void test('Slack report gateway exposes typed permanent and retryable delivery failures', async () => {
    const errors: unknown[] = [
        new WebAPIPlatformError({ok: false, error: 'channel_not_found'}),
        new WebAPIRequestError(new Error('socket closed')),
    ];
    const gateway = new SlackRunReportGateway({
        async postReportMessage() {
            throw errors.shift();
        },
    } as unknown as SlackClientService);
    const context = {
        channel: 'slack' as const,
        channelId: 'C1',
        threadId: null,
        externalUserId: 'U1',
        userId: 'user-1',
        tenantId: 'T1',
        isDirectMessage: false,
    };

    await assert.rejects(
        gateway.postReport(context, {text: 'report'}),
        (error: unknown) => error instanceof ChannelDeliveryError
            && error.permanent
            && error.message === 'Slack platform error: channel_not_found',
    );
    await assert.rejects(
        gateway.postReport(context, {text: 'report'}),
        (error: unknown) => error instanceof ChannelDeliveryError
            && !error.permanent
            && error.message === 'Slack request error: socket closed',
    );
});

void test('Slack report gateway starts and appends a plan stream with stable task updates', async () => {
    const calls: Array<{kind: string; value: unknown}> = [];
    const gateway = new SlackRunReportGateway({
        async startReportStream(value: unknown) {
            calls.push({kind: 'start', value});
            return 'stream-ts';
        },
        async appendReportStream(_channelId: string, _ts: string, chunks: unknown[]) {
            calls.push({kind: 'append', value: chunks});
        },
    } as unknown as SlackClientService);
    const context = {
        channel: 'slack' as const,
        channelId: 'C1',
        threadId: '171.1',
        externalUserId: 'U1',
        userId: 'user-1',
        tenantId: 'T1',
        isDirectMessage: false,
    };
    const view = reportView();

    assert.deepEqual(await gateway.startReportStream(context, view), {messageId: 'stream-ts'});
    await gateway.appendReportStream('C1', 'stream-ts', view);

    const start = calls[0]?.value as {
        threadTs?: string;
        recipientUserId?: string;
        recipientTeamId?: string;
        chunks?: Array<{type?: string; id?: string; details?: string}>;
    };
    assert.equal(start.threadTs, '171.1');
    assert.equal(start.recipientUserId, 'U1');
    assert.equal(start.recipientTeamId, 'T1');
    assert.deepEqual(start.chunks?.map(({type}) => type), ['plan_update', 'task_update']);
    assert.equal(start.chunks?.[1]?.details, undefined);
    assert.deepEqual(calls[1]?.value, start.chunks?.slice(1));
});

void test('Slack stop treats an already stopped stream as success', async () => {
    const gateway = new SlackRunReportGateway({
        async stopReportStream() {
            throw new WebAPIPlatformError({
                ok: false,
                error: 'message_not_in_streaming_state',
            });
        },
    } as unknown as SlackClientService);

    await gateway.stopReportStream('C1', 'stream-ts', reportView());
});

function reportView() {
    return WorkflowRunReportViewSchema.parse({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        rootStateScope: 'develop',
        workflowDescription: null,
        status: 'running',
        completionSequence: 0,
        revision: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: null,
        errorSummary: null,
        pendingPrompt: null,
        totals: {total: 1, completed: 0, failed: 0, active: 1, pending: 0},
        approvals: [],
        steps: [{
            stateScope: 'develop',
            definitionName: 'develop',
            stepId: 'implement',
            ordinal: 0,
            kind: 'agent',
            status: 'started',
            attempt: 1,
            durationMs: null,
            errorSummary: null,
        }],
        truncated: false,
        graphUnavailable: false,
    });
}
