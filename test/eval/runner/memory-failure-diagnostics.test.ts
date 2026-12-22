import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEvalCase, type EvalCheck} from './case-schema';
import type {CheckContext} from './checks';
import {captureMemoryFailureDiagnostics, MAX_MEMORY_FAILURE_DIAGNOSTICS_BYTES} from './memory-failure-diagnostics';
import {runAgentTrial} from './trial-runner';

const failure = [{kind: 'formation_candidate', ok: false, detail: 'wrong subject'}];
const checks: EvalCheck[] = [{kind: 'formation_candidate', entity: 'Fact',
    subject: 'source_author', observation: 'current', minTimes: 1}];

function context(): CheckContext {
    return {
        response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [],
        agentRunsTruncated: false, agentMcpCalls: [], agentMcpCallsTruncated: false,
        trialIndex: 0, continuation: null, toolCalls: [], vars: {}, secrets: ['known-secret-marker'],
        provider: 'codex', judge: null, judgePrincipal: null,
        memory: {stepPrincipal: 'alice', byPrincipal: {alice: {
            userId: 'eval:alice', teamId: 'eval:team', truncated: false, entries: [{
                entity: 'Fact', id: 'old-status', createdAt: '2026-09-14T00:00:00Z',
                updatedAt: '2026-09-15T00:00:00Z',
                data: {statement: 'BACKLOG known-secret-marker password=another-secret',
                    body: 'full-source-prompt-marker', credentials: {accessToken: 'unlisted-secret'}},
                system: {sourceKind: 'formation', claimAttribute: 'delivery.status',
                    observedAt: '2026-09-14T00:00:00Z', lifecycleState: 'active',
                    credentials: 'system-secret-marker'},
            }],
        }}},
        formation: {status: 'completed', sourceRunId: 42, reconcileModel: 'model',
            candidates: [{ref: 'candidate-1', entity: 'Fact', evidenceRefs: ['source:m1'],
                subjectRefs: [], observation: 'current', subjectKind: 'team', diagnostic: {
                    attribute: 'delivery.status', subject: {kind: 'team'},
                    data: {statement: 'DONE only after acceptance known-secret-marker',
                        body: 'candidate-full-source-prompt-marker', token: 'candidate-secret'},
                    observedAt: '2026-09-15T00:00:00Z', target: {entity: 'Fact', id: 'old-status'},
                }}],
            evidenceRegistry: {entries: [{ref: 'source:m1', role: 'user', author: {ref: 'subject:a1'},
                observedAt: '2026-09-15T00:00:00Z'}]},
            decisions: [{ref: 'candidate-1', action: 'ADD'}],
            records: [{ref: 'candidate-1', action: 'ADD', outcome: 'applied'}],
            publishedEntryCount: 1, errorCode: null},
    };
}

void test('failed memory diagnostics retain observation, subject and target while redacting bounded statements', () => {
    const diagnostic = captureMemoryFailureDiagnostics(undefined, 1, checks, failure, context());
    assert.ok(diagnostic);
    assert.equal(diagnostic.truncated, false);
    assert.deepEqual(diagnostic.memoryEntries[0]?.system, {
        sourceKind: 'formation', claimAttribute: 'delivery.status',
        observedAt: '2026-09-14T00:00:00Z', lifecycleState: 'active',
    });
    assert.equal(diagnostic.candidates[0]?.subjectKind, 'team');
    const candidate = diagnostic.candidates[0]?.diagnostic as Record<string, unknown>;
    assert.deepEqual(candidate.target, {entity: 'Fact', id: 'old-status'});
    assert.equal(candidate.observedAt, '2026-09-15T00:00:00Z');
    assert.equal(diagnostic.steps[0]?.eligibilityCaptured, false);
    const serialized = JSON.stringify(diagnostic);
    for (const hidden of ['known-secret-marker', 'another-secret', 'full-source-prompt-marker',
        'unlisted-secret', 'system-secret-marker', 'candidate-secret']) assert.equal(serialized.includes(hidden), false);
    assert.match(serialized, /\[REDACTED\]/u);
    assert.match(serialized, /DONE only after acceptance/u);
});

void test('publication failure diagnostics preserve the safe category and candidate relations after teardown', () => {
    const ctx = context();
    assert.ok(ctx.formation && ctx.formation.status !== 'missing');
    ctx.formation.errorCode = 'formation_publication_request_invalid';
    ctx.formation.errorMessage = 'The staged memory publication failed request validation (claim_metadata).';
    const candidate = ctx.formation.candidates?.[0];
    assert.ok(candidate?.diagnostic);
    candidate.diagnostic.publicationCandidate = {
        ref: 'candidate-1', data: {validAt: '2026-09-15T00:00:00Z', detail: 'known-secret-marker', 'known-secret-marker': 'private key'},
        relations: [{relation: 'about', direction: 'out', target: {entity: 'Team', id: 'prior-team'}}],
    };
    candidate.diagnostic.publicationCandidateTruncated = false;
    const captured = captureMemoryFailureDiagnostics(undefined, 1, checks, failure, ctx);
    assert.equal(captured?.steps[0]?.formationErrorMessage, ctx.formation.errorMessage);
    const diagnostic = captured?.candidates[0]?.diagnostic as Record<string, unknown>;
    const publication = diagnostic.publicationCandidate as Record<string, unknown>;
    assert.deepEqual(publication.relations, [{relation: 'about', direction: 'out', target: {entity: 'Team', id: 'prior-team'}}]);
    assert.match(JSON.stringify(publication), /2026-09-15T00:00:00Z/);
    assert.doesNotMatch(JSON.stringify(captured), /known-secret-marker/);
    candidate.diagnostic.publicationCandidate = null;
    candidate.diagnostic.publicationCandidateTruncated = true;
    assert.equal(captureMemoryFailureDiagnostics(undefined, 1, checks, failure, ctx)?.truncated, true);
});

void test('diagnostics have a shared trial byte and item budget across failed steps', () => {
    const ctx = context();
    const state = ctx.memory?.byPrincipal.alice;
    assert.ok(state);
    const entry = state.entries[0];
    assert.ok(entry);
    state.entries = Array.from({length: 30}, (_, index) => ({...entry, id: `entry-${index}`,
        data: {statement: '界'.repeat(3000)}, system: {...entry.system, claimTitle: 'x'.repeat(3000)}}));
    assert.ok(ctx.formation && ctx.formation.status !== 'missing');
    const candidate = ctx.formation.candidates?.[0];
    assert.ok(candidate);
    ctx.formation.candidates = Array.from({length: 30}, (_, index) => ({...candidate, ref: `c-${index}`}));
    const first = captureMemoryFailureDiagnostics(undefined, 1, checks, failure, ctx);
    const combined = captureMemoryFailureDiagnostics(first, 2, checks, failure, ctx);
    assert.ok(combined);
    assert.equal(combined.truncated, true);
    assert.ok(combined.memoryEntries.length <= 20);
    assert.ok(combined.candidates.length <= 20);
    assert.ok(Buffer.byteLength(JSON.stringify(combined)) <= MAX_MEMORY_FAILURE_DIAGNOSTICS_BYTES);
    assert.equal(combined.memoryEntries[0]?.id, 'entry-0');
});

void test('passing memory checks and unrelated failures do not produce snapshots', () => {
    assert.equal(captureMemoryFailureDiagnostics(undefined, 0, checks,
        [{...failure[0]!, ok: true}], context()), undefined);
    assert.equal(captureMemoryFailureDiagnostics(undefined, 0, [{kind: 'envelope_success', expected: true}],
        [{kind: 'envelope_success', ok: false, detail: 'failed'}], context()), undefined);
});

void test('credential patterns are redacted before statement truncation splits them', () => {
    const ctx = context();
    const entry = ctx.memory?.byPrincipal.alice?.entries[0];
    assert.ok(entry);
    entry.data.statement = 'x'.repeat(975) + ' Authorization: Bearer boundary_credentialvalue1234';
    const diagnostic = captureMemoryFailureDiagnostics(undefined, 0, checks, failure, ctx);
    assert.equal(JSON.stringify(diagnostic).includes('boundary_'), false);
});

void test('agent trial JSON retains failure snapshot after the query context is gone', async () => {
    const evalCase = parseEvalCase({id: 'retain-memory-failure', description: 'retains a failing record',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        principals: [{id: 'alice'}],
        steps: [{principal: 'alice', prompt: 'Inspect the result.', checks: [{kind: 'memory_absent',
            match: {entity: 'Fact', contains: ['BACKLOG']}}]}]});
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected agent case');
    const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://unused.invalid', timeoutMs: 5000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'known-secret-marker'},
        runtimeMode: 'configured', judge: null,
        postEvalRun: async () => ({success: true, result: 'done', continuationId: 'retained-continuation',
            runId: null, tokenUsage: null, requestedRuntimeMode: 'configured', actualRuntimeMode: 'direct'}),
        postEvalMemoryQuery: async () => ({entries: [{entity: 'Fact', id: 'old-status',
            system: {observedAt: '2026-09-14T00:00:00Z'}, data: {statement: 'BACKLOG known-secret-marker'},
            createdAt: '2026-09-14T00:00:00Z', updatedAt: '2026-09-14T00:00:00Z'}],
            entryCount: 1, truncated: false}),
    });
    assert.equal(result.ok, false);
    assert.equal(result.memoryDiagnostics?.memoryEntries[0]?.id, 'old-status');
    assert.match(JSON.stringify(result.memoryDiagnostics), /2026-09-14T00:00:00Z/u);
    assert.equal(JSON.stringify(result.memoryDiagnostics).includes('known-secret-marker'), false);
});
