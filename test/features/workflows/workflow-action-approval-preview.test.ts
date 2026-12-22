import assert from 'node:assert/strict';
import {test} from 'node:test';
import {workflowActionApprovalPreview} from '../../../src/features/workflows/engine/actions/workflow-action-approval-preview';

void test('approval preview shows exact SQL and bound parameters instead of opaque digests', () => {
    const request = {sql: 'SELECT name FROM information_schema.tables WHERE table_name = $1', parameters: ['orders'], limit: 3};
    const preview = workflowActionApprovalPreview([{operation: 'database_query', requestBytes: Buffer.from(JSON.stringify(request))}]);
    assert.deepEqual(preview, {actions: [{operation: 'database_query', request}]});
});

void test('approval preview redacts secret fields and credential URLs before display', () => {
    const request = {password: 'secret-value', nested: {accessToken: 'private-value'}, url: 'postgres://user:password@localhost/db'};
    const preview = JSON.stringify(workflowActionApprovalPreview([{operation: 'operation', requestBytes: Buffer.from(JSON.stringify(request))}]));
    assert.ok(!preview.includes('secret-value'));
    assert.ok(!preview.includes('private-value'));
    assert.ok(!preview.includes('user:password'));
    assert.ok(preview.includes('[REDACTED]'));
});

void test('large action previews explicitly disclose truncation and retain all operations', () => {
    const actions = ['one', 'two'].map(operation => ({operation, requestBytes: Buffer.from(JSON.stringify({sql: 'x'.repeat(20_000)}))}));
    const preview = workflowActionApprovalPreview(actions);
    assert.deepEqual(preview.actions.map(action => action.operation), ['one', 'two']);
    assert.ok(preview.actions.every(action => action.previewTruncated === true));
    assert.ok(JSON.stringify(preview).length < 8_000);
});

void test('approval preview respects tool-specific redaction paths', () => {
    const request = {sql: 'statement', payload: {custom: 'private-value'}};
    const preview = JSON.stringify(workflowActionApprovalPreview([{
        operation: 'operation', requestBytes: Buffer.from(JSON.stringify(request)), inputRedaction: ['payload.custom'],
    }]));
    assert.ok(!preview.includes('private-value'));
    assert.ok(preview.includes('statement'));
});
