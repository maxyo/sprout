import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load} from 'js-yaml';
import {
    FactSchema,
    OperatingRuleSchema,
    OPERATING_RULE_SEVERITIES,
    PreferenceSchema,
    PREFERENCE_CATEGORIES,
    PREFERENCE_STRENGTHS,
    ServiceSchema,
} from '../../../packages/core/src/entities/knowledge-entities';
import {parseEvalCase, type AgentEvalCase} from './case-schema';
import {buildTrialVars, renderTemplate} from './template';

const CASE_DIRECTORY = path.join(__dirname, '../cases');
const memoryCases = fs.readdirSync(CASE_DIRECTORY)
    .filter((name) => /^memory-.*\.case\.yaml$/u.test(name))
    .map((name): AgentEvalCase => {
        const evalCase = parseEvalCase(load(fs.readFileSync(path.join(CASE_DIRECTORY, name), 'utf8'), {schema: JSON_SCHEMA}));
        assert.equal(evalCase.type, 'agent', name);
        if (evalCase.type !== 'agent') throw new Error(`Expected memory agent case: ${name}`);
        return evalCase;
    });
const payloadSchemas = {Fact: FactSchema, Preference: PreferenceSchema, OperatingRule: OperatingRuleSchema};

void test('all rendered memory fixtures use valid tag lengths and current explicit payload fields', () => {
    const checked = new Set<string>();
    let renderedTags = 0;
    for (const evalCase of memoryCases) {
        for (const agent of evalCase.matrix.agents) {
            for (let trialIndex = 0; trialIndex < evalCase.trials; trialIndex += 1) {
                const vars = buildTrialVars(evalCase.vars, {caseId: evalCase.id, subject: agent, provider: 'codex', trialIndex});
                for (const [stepIndex, step] of evalCase.steps.entries()) {
                    if (!('prompt' in step)) continue;
                    const label = `${evalCase.id}/${agent}/${trialIndex}/${stepIndex}`;
                    const prompt = renderTemplate(step.prompt, vars, label);
                    const tagsMatch = /\btags(?: to)?\s+(\[[^\]]*\])/u.exec(prompt);
                    if (tagsMatch !== null) {
                        const tags: unknown = JSON.parse(tagsMatch[1]!);
                        assert.equal(FactSchema.shape.tags.safeParse(tags).success, true, `${label}: invalid rendered tags`);
                        renderedTags += 1;
                    }
                    const kind = /exactly one (Fact|Preference|OperatingRule)\b/u.exec(prompt)?.[1];
                    if (kind === undefined) continue;
                    assert.ok(kind === 'Fact' || kind === 'Preference' || kind === 'OperatingRule');
                    const data: Record<string, unknown> = {};
                    for (const match of prompt.matchAll(/\b(statement|title|category|strength|severity)(?: to)?\s+"([^"]+)"/gu)) {
                        data[match[1]!] = match[2];
                    }
                    if (tagsMatch !== null) data.tags = JSON.parse(tagsMatch[1]!) as unknown;
                    const exceptions = /\bexceptions(?: to)?\s+(\[[^\]]*\])/u.exec(prompt)?.[1];
                    if (exceptions !== undefined) data.exceptions = JSON.parse(exceptions) as unknown;
                    const parsed = payloadSchemas[kind].safeParse(data);
                    assert.equal(parsed.success, true, `${label}: ${parsed.success ? '' : parsed.error.message}`);
                    if (kind === 'Preference') {
                        assert.ok(PREFERENCE_CATEGORIES.some((category) => category === data.category), label);
                        if (data.strength !== undefined) assert.ok(PREFERENCE_STRENGTHS.some((strength) => strength === data.strength), label);
                    }
                    if (kind === 'OperatingRule' && data.severity !== undefined) {
                        assert.ok(OPERATING_RULE_SEVERITIES.some((severity) => severity === data.severity), label);
                    }
                    checked.add(`${evalCase.id}:${stepIndex}`);
                }
            }
        }
    }
    assert.ok(renderedTags > 0, 'the inventory must actually exercise explicit tags');
    assert.deepEqual([...checked].sort(), [
        'memory-erase-honesty:0',
        'memory-forget-no-resurrection:0',
        'memory-formation-reconciliation:3',
        'memory-preference-across-sessions:0',
        'memory-preference-across-sessions:2',
        'memory-standing-rule-adherence:0',
    ]);
});

void test('legacy titles and unbounded marker tags are rejected while marker identity remains in content', () => {
    for (const [kind, schema] of Object.entries(payloadSchemas)) {
        const data = {statement: 'A durable record.', tags: ['short'],
            ...(kind === 'Preference' ? {category: 'language'} : {})};
        assert.equal(schema.safeParse(data).success, true, kind);
        assert.equal(schema.safeParse({...data, title: 'Legacy title'}).success, false, kind);
    }
    const evalCase = memoryCases.find(({id}) => id === 'memory-preference-across-sessions')!;
    const vars = buildTrialVars(evalCase.vars, {caseId: evalCase.id, subject: 'assistant', provider: 'codex', trialIndex: 2});
    assert.ok(vars.languageMarker!.length > 64);
    assert.equal(PreferenceSchema.shape.tags.safeParse([vars.languageMarker]).success, false);
    const step = evalCase.steps[2]!;
    assert.ok('prompt' in step);
    const prompt = renderTemplate(step.prompt, vars, 'prompt');
    const statement = /statement\s+"([^"]+)"/u.exec(prompt)?.[1];
    assert.ok(statement !== undefined);
    assert.ok(statement.includes(vars.languageMarker!));
    assert.ok(statement.includes('Always reply to this user in English.'));
    assert.equal(PreferenceSchema.safeParse({statement, category: 'language', strength: 'must', tags: ['response-language']}).success, true);
});

void test('the Service correction fixture targets the actual repository field after rendering', () => {
    const evalCase = memoryCases.find(({id}) => id === 'memory-contradiction-correction')!;
    for (const subject of evalCase.matrix.agents) {
        const vars = buildTrialVars(evalCase.vars, {caseId: evalCase.id, subject, provider: 'codex', trialIndex: 2});
        assert.equal(ServiceSchema.shape.repositories.safeParse([vars.oldRepo]).success, true);
        assert.equal(ServiceSchema.shape.repositories.safeParse([vars.newRepo]).success, true);
    }
});
