import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    formatApprovalParamsSummary,
    formatRedactedApprovalDetails,
    MAX_APPROVAL_PARAMS_SUMMARY_CHARS,
} from '../../../../src/features/channels/core/approval-params-summary.util';

void test('formatApprovalParamsSummary returns full formatted JSON without silent truncation', () => {
    const body = 'x'.repeat(3200);
    const args = {body, nested: {enabled: true, count: 2}};

    const summary = formatApprovalParamsSummary(args);

    assert.equal(summary, JSON.stringify(args, null, 2));
    assert.equal((summary.match(/x/g) ?? []).length, body.length);
    assert.equal(summary.includes('…'), false);
});

void test('formatApprovalParamsSummary skips empty and scalar params', () => {
    assert.equal(formatApprovalParamsSummary(null), '');
    assert.equal(formatApprovalParamsSummary(undefined), '');
    assert.equal(formatApprovalParamsSummary('text'), '');
    assert.equal(formatApprovalParamsSummary({}), '');
    assert.equal(MAX_APPROVAL_PARAMS_SUMMARY_CHARS, 10_400);
});

void test('formatRedactedApprovalDetails redacts sensitive keys and truncates long details', () => {
    const details = formatRedactedApprovalDetails({
        toolName: 'secret_tool',
        level: 'critical',
        args: {
            token: 'plain-token',
            nested: {password: 'plain-password'},
            note: 'api_key=plain-key',
        },
        maxChars: 240,
    });

    assert.match(details, /"toolName": "secret_tool"/);
    assert.match(details, /"approvalLevel": "critical"/);
    assert.match(details, /\[redacted\]/);
    assert.equal(details.includes('plain-token'), false);
    assert.equal(details.includes('plain-password'), false);
    assert.equal(details.includes('plain-key'), false);
    assert.ok(details.length <= 240);
});
