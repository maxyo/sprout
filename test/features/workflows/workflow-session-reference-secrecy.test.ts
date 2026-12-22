import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WORKFLOW_REDACTED_VALUE,
    redactWorkflowSensitive,
    redactWorkflowSensitiveString,
} from '../../../src/features/workflows/runtime/workflow-redaction';

void test('workflow redaction hides session references from structured and string boundaries', () => {
    assert.deepEqual(redactWorkflowSensitive({
        sessionRef: 'checkpoint-1',
        sessionId: 'session-1',
        session_id: 'session-2',
        continuationId: 'continuation-1',
        sourceContinuationId: 'continuation-source',
        parentSessionId: 'session-parent',
        childCheckpointId: 'checkpoint-child',
        providerNativeSessionId: 'provider-session',
        providerResponseId: 'provider-response',
        nativeThreadId: 'provider-thread',
        encryptedContinuation: 'ciphertext-1',
        ciphertext: 'ciphertext-2',
        nested: {
            sessionReference: 'provider-session',
            sessionCheckpointId: 'checkpoint-2',
        },
        source: 'business-source',
        parent: 'business-parent',
        child: 'business-child',
        threadId: 'channel-thread',
        visible: 'ok',
    }), {
        sessionRef: WORKFLOW_REDACTED_VALUE,
        sessionId: WORKFLOW_REDACTED_VALUE,
        session_id: WORKFLOW_REDACTED_VALUE,
        continuationId: WORKFLOW_REDACTED_VALUE,
        sourceContinuationId: WORKFLOW_REDACTED_VALUE,
        parentSessionId: WORKFLOW_REDACTED_VALUE,
        childCheckpointId: WORKFLOW_REDACTED_VALUE,
        providerNativeSessionId: WORKFLOW_REDACTED_VALUE,
        providerResponseId: WORKFLOW_REDACTED_VALUE,
        nativeThreadId: WORKFLOW_REDACTED_VALUE,
        encryptedContinuation: WORKFLOW_REDACTED_VALUE,
        ciphertext: WORKFLOW_REDACTED_VALUE,
        nested: {
            sessionReference: WORKFLOW_REDACTED_VALUE,
            sessionCheckpointId: WORKFLOW_REDACTED_VALUE,
        },
        source: 'business-source',
        parent: 'business-parent',
        child: 'business-child',
        threadId: 'channel-thread',
        visible: 'ok',
    });
    assert.equal(
        redactWorkflowSensitiveString(
            'sessionRef=checkpoint-1 sessionId=session-1 session_id=session-2 '
            + 'sourceContinuationId=continuation-source '
            + '{"sessionReference":"provider-session",'
            + '"parent_continuation_id":"continuation-parent",'
            + '"providerResponseId":"provider-response",'
            + '"encryptedContinuation":"ciphertext"} '
            + 'Session checkpoint "checkpoint-quoted"',
        ),
        `sessionRef=${WORKFLOW_REDACTED_VALUE} `
        + `sessionId=${WORKFLOW_REDACTED_VALUE} `
        + `session_id=${WORKFLOW_REDACTED_VALUE} `
        + `sourceContinuationId=${WORKFLOW_REDACTED_VALUE} `
        + `{"sessionReference":"${WORKFLOW_REDACTED_VALUE}",`
        + `"parent_continuation_id":"${WORKFLOW_REDACTED_VALUE}",`
        + `"providerResponseId":"${WORKFLOW_REDACTED_VALUE}",`
        + `"encryptedContinuation":"${WORKFLOW_REDACTED_VALUE}"} `
        + `Session checkpoint "${WORKFLOW_REDACTED_VALUE}"`,
    );
});

void test('workflow redaction preserves prose and removes credential-shaped strings', () => {
    assert.equal(
        redactWorkflowSensitiveString(
            'Add basic filter support and document bearer authentication.',
        ),
        'Add basic filter support and document bearer authentication.',
    );
    assert.equal(
        redactWorkflowSensitiveString(
            'Authorization: Bearer short token=secret-value '
            + 'https://alice:password@example.test/path '
            + 'Bearer abcdefghijk1 sk-projectSecret123',
        ),
        `Authorization: Bearer ${WORKFLOW_REDACTED_VALUE} `
        + `token=${WORKFLOW_REDACTED_VALUE} `
        + `https://${WORKFLOW_REDACTED_VALUE}:${WORKFLOW_REDACTED_VALUE}@example.test/path `
        + `Bearer ${WORKFLOW_REDACTED_VALUE} ${WORKFLOW_REDACTED_VALUE}`,
    );
});

void test('credentials in a non-http connection string are redacted', () => {
    // Restricting the userinfo pattern to http(s) let database DSNs through every
    // surface that relies on this helper, including the memory-formation candidate
    // filter, which drops a candidate only when redaction changes it.
    for (const dsn of [
        'postgres://svc:s3cr3t@db.internal:5432/billing',
        'mysql://root:hunter2@10.0.0.4/app',
        'mongodb://admin:letmein@cluster0.example.net',
        'redis://default:topsecret@cache:6379',
        'amqp://guest:guest@rabbit:5672',
    ]) {
        const redacted = redactWorkflowSensitiveString(dsn);
        assert.doesNotMatch(redacted, /s3cr3t|hunter2|letmein|topsecret|guest:guest/u);
        assert.match(redacted, /:\/\//u, 'the scheme must survive so the value stays legible');
    }
});

void test('an http url without credentials is left alone', () => {
    const url = 'https://example.com/path?query=1';
    assert.equal(redactWorkflowSensitiveString(url), url);
});
