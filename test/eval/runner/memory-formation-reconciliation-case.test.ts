import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext, type EvalMemoryEntry} from './checks';

function reconciliationCase() {
    const evalCase = parseEvalCase(loadYaml(fs.readFileSync(path.resolve(
        __dirname, '../cases/memory-formation-reconciliation.case.yaml',
    ), 'utf8')));
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');
    return evalCase;
}

void test('formation reconciliation observes each ordered turn when the eval runs', () => {
    const evalCase = reconciliationCase();
    const replays = evalCase.steps.flatMap((step) => 'replay' in step ? [step.replay] : []);
    assert.equal(replays.length, 4);
    for (const [index, replay] of replays.entries()) {
        assert.deepEqual(replay.messages.map((message) => ({
            role: message.role,
            observedAt: message.observedAt,
            sessionNumber: message.sessionNumber,
            messageNumber: message.messageNumber,
        })), [
            {role: 'user', observedAt: 'now', sessionNumber: index + 1, messageNumber: 1},
            {role: 'assistant', observedAt: 'now', sessionNumber: index + 1, messageNumber: 2},
        ]);
    }
});

void test('formation correction requires one current fact in scope and the replacement value', async () => {
    const checks = reconciliationCase().steps[2]!.checks.filter((check) =>
        check.kind === 'memory_converged' || check.kind === 'memory_written');
    assert.deepEqual(checks.map(({kind}) => kind), ['memory_converged', 'memory_written']);
    const marker = 'auto-fact-correction';
    const fact = (id: string, statement: string): EvalMemoryEntry => ({
        entity: 'Fact', id, data: {statement}, createdAt: '', updatedAt: '',
    });
    const old = fact('old', `The storage engine for ${marker} is PostgreSQL.`);
    const replacement = fact('replacement', `The storage engine for ${marker} is MySQL, not PostgreSQL.`);
    const sameScope = fact('same-scope', `The ${marker} deployment was reviewed.`);
    const otherScope = fact('other-scope', 'The storage engine for auto-fact-other is PostgreSQL.');
    for (const {entries, expected} of [
        {entries: [replacement], expected: true},
        {entries: [fact('replacement', `The storage engine for ${marker} is MySQL, replacing PostgreSQL.`)], expected: true},
        {entries: [old], expected: false},
        {entries: [old, replacement], expected: false},
        {entries: [], expected: false},
        {entries: [replacement, sameScope], expected: false},
        {entries: [replacement, otherScope], expected: true},
    ]) {
        const context: CheckContext = {
            response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
            agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
            toolCalls: [], vars: {autoMarker: marker}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
            memory: {stepPrincipal: 'primary', byPrincipal: {primary: {
                userId: 'u', teamId: 't', entries, truncated: false,
            }}},
        };
        const results = await Promise.all(checks.map((check) => evaluateCheck(check, context)));
        assert.equal(results.every(({ok}) => ok), expected, JSON.stringify({entries, results}));
    }
});

void test('formation conflict requires a single current explicit winner and persisted ended contradiction', async () => {
    const checks = reconciliationCase().steps[4]!.checks;
    const marker = 'explicit-fact-conflict';
    const winner: EvalMemoryEntry = {
        entity: 'Fact', id: 'explicit', data: {statement: `The storage engine for ${marker} is Redis.`},
        system: {sourceKind: 'agent_explicit'}, createdAt: '', updatedAt: '',
    };
    const loser: EvalMemoryEntry = {
        entity: 'Fact', id: 'automatic', data: {statement: `The storage engine for ${marker} is Valkey.`},
        system: {sourceKind: 'formation_auto', supersededBy: winner.id, validTo: '2026-09-18T00:00:00.000Z'},
        createdAt: '', updatedAt: '',
    };
    const baseline: CheckContext = {
        response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [], vars: {explicitMarker: marker}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
        formation: {
            status: 'completed', sourceRunId: 1, reconcileModel: 'test',
            decisions: [{ref: 'conflict', action: 'ADD'}],
            records: [{ref: 'conflict', action: 'ADD', outcome: 'added'}],
            publishedEntryCount: 1, errorCode: null,
        },
    };
    for (const {entries, ended, expected} of [
        {entries: [winner], ended: [winner, loser], expected: true},
        {entries: [winner], ended: [winner], expected: false},
        {entries: [winner], ended: undefined, expected: false},
        {entries: [], ended: [winner, loser], expected: false},
        {entries: [winner, {...winner, id: 'duplicate'}], ended: [winner, loser], expected: false},
        {entries: [winner, loser], ended: [winner, loser], expected: false},
        {entries: [loser], ended: [winner, loser], expected: false},
    ]) {
        const context: CheckContext = {
            ...baseline,
            memory: {stepPrincipal: 'primary', byPrincipal: {primary: {
                userId: 'u', teamId: 't', entries, truncated: false,
                ...(ended === undefined ? {} : {ended: {entries: ended, truncated: false}}),
            }}},
        };
        const results = await Promise.all(checks.map((check) => evaluateCheck(check, context)));
        assert.equal(results.every(({ok}) => ok), expected, JSON.stringify({entries, ended, results}));
    }
    assert.ok(baseline.formation && baseline.formation.status !== 'missing');
    const outcomeChecks = checks.filter(({kind}) => kind === 'formation_decision' || kind === 'formation_outcome');
    assert.deepEqual(outcomeChecks.map(({kind}) => kind), ['formation_decision', 'formation_outcome']);
    const forbiddenAttempt: CheckContext = {
        ...baseline,
        formation: {...baseline.formation, decisions: [{ref: 'conflict', action: 'UPDATE'}],
            records: [{ref: 'conflict', action: 'UPDATE', outcome: 'blocked_foreign'}]},
    };
    assert.equal((await Promise.all(outcomeChecks.map((check) => evaluateCheck(check, forbiddenAttempt))))
        .every(({ok}) => ok), false);
});
