import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildEvalContinuationRequest} from './eval-continuation-policy';
import {buildEvalScopeId} from './eval-scope-id';

void test('buildEvalContinuationRequest disables eval-judge persistence and preserves normal eval semantics', () => {
    assert.deepEqual(buildEvalContinuationRequest('eval-judge', null), {kind: 'disabled'});
    assert.deepEqual(buildEvalContinuationRequest('assistant', null), {
        kind: 'fresh',
        policy: 'required',
    });
    assert.deepEqual(buildEvalContinuationRequest('assistant', 'continuation-source'), {
        kind: 'branch',
        sourceContinuationId: 'continuation-source',
        policy: 'required',
    });
});

void test('buildEvalScopeId keeps ordinary eval runs stable', () => {
    assert.equal(
        buildEvalScopeId({
            agentName: 'assistant',
            evalUserId: 'eval:user:1',
        }),
        'eval:assistant:eval:user:1',
    );
});

void test('buildEvalScopeId isolates workspace judge runs with workflow ownership and nonce', () => {
    assert.equal(
        buildEvalScopeId({
            agentName: 'eval-judge',
            evalUserId: 'eval:workflow:run-user',
            workspaceWorkflowRunId: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
            nonce: 'judge-a',
        }),
        'eval:eval-judge:eval:workflow:run-user:4a3cfcdc-36a1-4d8d-8955-46cc27e54c60:judge-a',
    );
    assert.notEqual(
        buildEvalScopeId({
            agentName: 'eval-judge',
            evalUserId: 'eval:workflow:run-user',
            workspaceWorkflowRunId: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
            nonce: 'judge-a',
        }),
        buildEvalScopeId({
            agentName: 'eval-judge',
            evalUserId: 'eval:workflow:run-user',
            workspaceWorkflowRunId: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
            nonce: 'judge-b',
        }),
    );
});
