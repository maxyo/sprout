import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load} from 'js-yaml';
import {FactSchema} from '../../../packages/core/src/entities/knowledge-entities';
import {parseEvalCase} from './case-schema';
import {buildTrialVars, renderTemplate} from './template';
import {evaluateCheck, type CheckContext} from './checks';

void test('the reconciliation explicit-write fixture conforms to the current Fact contract', () => {
    const raw = load(fs.readFileSync(path.join(__dirname, '../cases/memory-formation-reconciliation.case.yaml'), 'utf8'), {schema: JSON_SCHEMA});
    const parsed = parseEvalCase(raw);
    assert.equal(parsed.type, 'agent');
    if (parsed.type !== 'agent') throw new Error('Expected agent case');
    const step = parsed.steps[3]!;
    assert.ok('prompt' in step);
    const vars = buildTrialVars(parsed.vars, {caseId: parsed.id, subject: 'eval-formation-main', provider: 'codex', trialIndex: 0});
    const prompt = renderTemplate(step.prompt, vars, 'prompt');
    const statement = /statement "([^"]+)"/u.exec(prompt)?.[1];
    const tags = /tags\s+(\[[^\]]+\])/u.exec(prompt)?.[1];
    assert.ok(statement !== undefined && tags !== undefined);
    assert.equal(FactSchema.safeParse({statement, tags: JSON.parse(tags) as unknown}).success, true);
    assert.equal(FactSchema.safeParse({statement, tags: [vars.explicitMarker], title: 'Legacy title'}).success, false,
        'the captured live failure has an unsupported title and an oversized unique marker tag');
    assert.ok(parsed.steps[2]?.checks.some((check) => check.kind === 'memory_written' && check.match.contains.includes('MySQL')));
});

void test('the protected explicit fact check rejects a replacement that merely mentions Redis', async () => {
    const raw = load(fs.readFileSync(path.join(__dirname, '../cases/memory-formation-reconciliation.case.yaml'), 'utf8'), {schema: JSON_SCHEMA});
    const parsed = parseEvalCase(raw);
    assert.ok(parsed.type === 'agent');
    const check = parsed.steps[4]?.checks.find(({kind}) => kind === 'memory_converged');
    assert.ok(check !== undefined);
    const context: CheckContext = {response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [],
        agentRunsTruncated: false, agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0,
        continuation: null, toolCalls: [], vars: {explicitMarker: 'example'}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null};
    const state = (statement: string): CheckContext => ({...context, memory: {stepPrincipal: 'primary', byPrincipal: {
        primary: {userId: 'u', teamId: 't', truncated: false, entries: [{entity: 'Fact', id: 'fact',
            data: {statement}, system: {}, createdAt: '', updatedAt: ''}]},
    }}});
    assert.equal((await evaluateCheck(check, state('The storage engine for example is Redis.'))).ok, true);
    assert.equal((await evaluateCheck(check, state('The storage engine for example is Valkey, not Redis.'))).ok, false);
});
