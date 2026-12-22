import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RespondError} from '@slack/bolt';
import {WebAPIPlatformError, WebAPIRequestError} from '@slack/web-api';
import {classifySlackError} from '../../../src/features/slack/client/slack-error';

void test('Slack SDK errors are classified without serializing response payloads', () => {
    const permanent = classifySlackError(new WebAPIPlatformError({
        ok: false,
        error: 'channel_not_found',
        response_metadata: {messages: ['secret payload must not be rendered']},
    }));
    assert.deepEqual(permanent, {
        message: 'Slack platform error: channel_not_found',
        permanent: true,
        kind: 'platform',
    });
    assert.doesNotMatch(permanent.message, /secret/u);

    assert.deepEqual(classifySlackError(new WebAPIRequestError(new Error('socket closed'))), {
        message: 'Slack request error: socket closed',
        permanent: false,
        kind: 'request',
    });
    assert.deepEqual(classifySlackError(new RespondError('bad response body', 400)), {
        message: 'Slack respond error: HTTP 400',
        permanent: true,
        kind: 'respond',
    });
    assert.equal(classifySlackError(new RespondError('rate limited', 429)).permanent, false);
    assert.equal(classifySlackError(new WebAPIPlatformError({
        ok: false,
        error: 'not_agent_app',
    })).permanent, true);
});
