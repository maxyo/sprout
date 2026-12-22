import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EvalRunResponse, EvalTrace, EvalTraceContinuation, EvalTraceToolCall} from '../helpers/eval-client';
import {captureAgentStepEvidence, MAX_AGENT_STEP_EVIDENCE_BYTES, type AgentStepEvidence} from './agent-step-evidence';
import {parseEvalCase} from './case-schema';
import {runAgentTrial} from './trial-runner';

const response: EvalRunResponse = {
    success: true, result: 'Correction failed: known-secret', runId: 5,
    continuationId: 'evidence-continuation', tokenUsage: null,
    requestedRuntimeMode: 'configured', actualRuntimeMode: 'direct',
};
const call: EvalTraceToolCall = {
    id: 12, runId: 5, toolName: 'memory_correct', status: 'failure',
    errorType: 'memory_version_conflict', durationMs: 2, createdAt: '2026-09-16T00:00:00Z',
    params: {entity: 'Service', id: 'service-1', expectedVersion: 2,
        data: {repositories: ['billing-core'], accessToken: 'unlisted-sensitive-value'}},
    response: {message: 'Version conflict; diagnostic known-secret', actualVersion: 3,
        nested: {password: 'unlisted-password'}},
};

function continuation(): EvalTraceContinuation {
    const compact = {version: 1, currentTask: 'Return LOOKUP_SAVED before next user turn',
        completedWork: ['lookup completed'], pendingWork: ['Reply LOOKUP_SAVED', 'Next turn receipt'],
        decisions: [], facts: ['known-secret'], recentToolState: ['password=compact-password']};
    return {
        continuationId: 'evidence-continuation', parentContinuationId: null,
        usage: 'conversation', provider: 'codex', model: 'test', runtimeMode: 'direct',
        agentName: 'eval-memory', scopeId: null, scopeSource: null, principalUserId: null,
        credentialOwnerUserId: null, teamId: null, credentialSource: null, stateKind: 'direct',
        itemCount: 1, itemKinds: ['message'], filePaths: [], totalContentBytes: 100,
        stateJson: null, decodedText: `Compacted context from the previous model session:\n${JSON.stringify(compact)}\nContinue the pending task from this compacted context.`,
        createdAt: '2026-09-16T00:00:00Z', expiresAt: '2026-09-17T00:00:00Z',
    };
}

function trace(): EvalTrace {
    return {
        run: {id: 5, agent: 'eval-memory', provider: 'codex', model: 'test',
            reasoningEffort: null, credentialSource: 'personal', mode: 'direct',
            status: 'completed', continuationId: 'evidence-continuation', scopeSource: 'manual',
            inputTokens: 2, cachedInputTokens: 0, outputTokens: 3,
            createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z'},
        toolCalls: [call], continuation: continuation(),
    };
}

void test('step evidence preserves failed tool arguments, response and compact while redacting secrets', () => {
    const evidence = captureAgentStepEvidence(undefined, {
        step: 1, response, traceCaptured: true, toolCalls: [call], continuation: continuation(),
        runtimeDiagnostics: {captureEnabled: true, totalEvents: 1, truncated: false,
            events: [{kind: 'mcp_tools_list_served', runId: 5, toolCount: 1,
                toolNames: ['memory_correct'], truncated: false}]},
    }, ['known-secret']);
    const step = evidence.steps[0];
    assert.ok(step);
    assert.equal(evidence.truncated, false);
    assert.equal(step.toolCallsTotal, 1);
    assert.equal(step.toolCalls[0]?.errorType, 'memory_version_conflict');
    assert.deepEqual(step.toolCalls[0]?.params, {entity: 'Service', id: 'service-1', expectedVersion: 2,
        data: {repositories: ['billing-core'], accessToken: '[REDACTED]'}});
    assert.equal(step.continuationCompact.captured, true);
    assert.equal(step.continuationCompact.continueTask, true);
    assert.match(JSON.stringify(step.continuationCompact.value), /Reply LOOKUP_SAVED/u);
    assert.equal(step.runtimeDiagnostics.captured, true);
    assert.match(JSON.stringify(step.runtimeDiagnostics.value), /mcp_tools_list_served/u);
    assert.doesNotMatch(JSON.stringify(evidence), /known-secret|unlisted-sensitive-value|unlisted-password|compact-password/u);
    assert.match(JSON.stringify(call), /unlisted-sensitive-value/u);
});

void test('step evidence bounds nested payloads, tool count, step count and total UTF-8 bytes', () => {
    let evidence: AgentStepEvidence | undefined;
    const oversized = {...call, params: {body: '界'.repeat(5000),
        entries: Array.from({length: 100}, () => ({body: 'x'.repeat(5000)}))}};
    for (let step = 0; step < 50; step += 1) {
        evidence = captureAgentStepEvidence(evidence, {step, response,
            traceCaptured: true, toolCalls: Array.from({length: 80}, () => oversized),
            continuation: continuation()}, ['known-secret']);
    }
    assert.ok(evidence);
    assert.equal(evidence.truncated, true);
    assert.ok(evidence.steps.length <= 32);
    assert.ok(evidence.steps.every((step) => step.toolCalls.length <= 32));
    assert.ok(Buffer.byteLength(JSON.stringify(evidence), 'utf8') <= MAX_AGENT_STEP_EVIDENCE_BYTES);
    assert.equal(evidence.steps[0]?.toolCalls[0]?.errorType, 'memory_version_conflict');
    assert.equal(evidence.steps[0]?.toolCalls[0]?.truncated, true);
});

void test('trial checkpoints keep failed-step evidence when a later model request throws', async () => {
    const evalCase = parseEvalCase({id: 'retain-agent-evidence', description: 'retention',
        matrix: {agents: ['eval-memory'], providers: ['codex']}, steps: [
            {prompt: 'correct memory', checks: [{kind: 'tool_called', tool: 'memory_correct', status: 'success'}]},
            {prompt: 'later request', checks: [{kind: 'envelope_success'}]},
        ]});
    if (evalCase.type !== 'agent') throw new Error('Expected agent case');
    let requests = 0;
    const result = await runAgentTrial(evalCase, 'eval-memory', 'codex', 0, {
        baseUrl: 'http://unused.invalid', timeoutMs: 5000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'known-secret'},
        runtimeMode: 'configured', judge: null,
        postEvalRun: async () => {
            if (requests++ > 0) throw new Error('later transport failure');
            return response;
        }, getEvalTrace: async () => trace(),
    });
    const persisted = JSON.parse(JSON.stringify(result)) as typeof result;
    assert.equal(persisted.ok, false);
    assert.match(persisted.error ?? '', /later transport failure/u);
    assert.equal(persisted.checks[0]?.ok, false);
    assert.equal(persisted.agentStepEvidence?.steps[0]?.toolCalls[0]?.status, 'failure');
    assert.equal(persisted.agentStepEvidence?.steps[0]?.toolCalls[0]?.errorType, 'memory_version_conflict');
    assert.equal(persisted.agentStepEvidence?.steps[0]?.continuationCompact.captured, true);
    assert.doesNotMatch(JSON.stringify(persisted.agentStepEvidence), /known-secret/u);
});

void test('trace fetch failure is recorded as unavailable rather than proof of zero calls', async () => {
    const evalCase = parseEvalCase({id: 'trace-unavailable', description: 'trace failure',
        matrix: {agents: ['eval-memory'], providers: ['codex']},
        steps: [{prompt: 'correct memory', checks: [{kind: 'envelope_success'}]}]});
    if (evalCase.type !== 'agent') throw new Error('Expected agent case');
    const result = await runAgentTrial(evalCase, 'eval-memory', 'codex', 0, {
        baseUrl: 'http://unused.invalid', timeoutMs: 5000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'known-secret'},
        runtimeMode: 'configured', judge: null, postEvalRun: async () => response,
        getEvalTrace: async () => { throw new Error('trace unavailable'); },
    });
    assert.equal(result.ok, false);
    const step = result.agentStepEvidence?.steps[0];
    assert.ok(step);
    assert.equal(step.traceCaptured, false);
    assert.equal(step.toolCallsTotal, null);
    assert.equal(step.reply.result, 'Correction failed: [REDACTED]');
    assert.deepEqual(step.continuationCompact, {captured: false, continueTask: null, value: null, truncated: false});
});
