import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {z} from 'zod';

import {loadBuiltInAgents} from '../../../src/features/agent-configs/built-in';
import {resolveLlmCandidates} from '../../../src/features/agent-configs/llm-profiles';
import {loadCases} from '../runner/case-loader';
import {EVAL_DATA_FIXTURE} from '../overlay/src/eval/eval-data-fixture';

const EvalConfigSchema = z.record(z.string(), z.unknown());
const EVAL_CONFIG_PATH = path.resolve(__dirname, '..', 'config.eval.json');
const EVAL_APP_MODULE_PATH = path.resolve(__dirname, '..', 'overlay', 'src', 'app', 'app.module.ts');
const EVAL_FIXTURE_STORAGE_PATH = path.resolve(
    __dirname,
    '..',
    'overlay',
    'src',
    'eval',
    'eval-fixture-storage.service.ts',
);
const EVAL_AGENTS_PATH = path.resolve(__dirname, '..', 'overlay', 'agents');
const EVAL_CASES_PATH = path.resolve(__dirname, '..', 'cases');

void test('eval app overlay follows the host logger bootstrap contract', () => {
    const source = readFileSync(EVAL_APP_MODULE_PATH, 'utf8');
    assert.match(source, /EvalModule/u);
    assert.doesNotMatch(source, /buildLoggerModuleImports/u);
});

void test('repository fixtures pin both Git commit clocks for reproducible snapshots', () => {
    const source = readFileSync(EVAL_FIXTURE_STORAGE_PATH, 'utf8');

    assert.match(source, /GIT_AUTHOR_DATE=\$\{FIXTURE_GIT_DATE\}/u);
    assert.match(source, /GIT_COMMITTER_DATE=\$\{FIXTURE_GIT_DATE\}/u);
    assert.match(source, /FIXTURE_GIT_DATE = '2026-01-01T00:00:00Z'/u);
});

void test('eval CLI executions have a nonzero bounded timeout', () => {
    const config = EvalConfigSchema.parse(JSON.parse(readFileSync(EVAL_CONFIG_PATH, 'utf8')) as unknown);
    const timeoutMs = z.coerce.number().int().positive().parse(config['sprout/llm.timeoutMs']);
    assert.equal(timeoutMs, 20 * 60 * 1000);
});

void test('normal eval config gives fast candidates a non-forced context window', () => {
    const agent = loadBuiltInAgents(EVAL_AGENTS_PATH)
        .find((candidate) => candidate.name === 'eval-direct-compact');
    assert.ok(agent);
    assert.deepEqual(agent.llm, {profile: 'fast'});

    const candidates = resolveLlmCandidates(agent.llm) ?? [];
    assert.deepEqual(candidates, [
        {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium'},
        {provider: 'claude', model: 'claude-haiku-5-5'},
    ]);

    const config = EvalConfigSchema.parse(
        JSON.parse(readFileSync(EVAL_CONFIG_PATH, 'utf8')) as unknown,
    );
    const modelContextWindows = z.record(
        z.string(),
        z.record(z.string(), z.number().int().positive()),
    ).parse(JSON.parse(
        z.string().parse(config['sprout/llm.contextCompaction.modelContextWindows']),
    ) as unknown);
    for (const candidate of candidates) {
        assert.equal(
            modelContextWindows[candidate.provider]?.[candidate.model],
            200_000,
        );
    }
});

void test('only dedicated direct compaction cases request the forced small window', () => {
    const cases = loadCases(EVAL_CASES_PATH, {
        cases: null,
        agents: null,
        providers: null,
        suites: null,
            includePending: false,
    });
    const forcedCases = cases.filter((evalCase) => evalCase.contextCompaction !== undefined);

    assert.deepEqual(
        forcedCases.map((evalCase) => evalCase.id),
        ['direct-compaction-decisions', 'direct-compaction-goal', 'direct-compaction-tool-state'],
    );
    for (const evalCase of forcedCases) {
        assert.ok(evalCase.suites.includes('direct-compaction'));
        assert.deepEqual(evalCase.contextCompaction, {
            remainingTokens: 1_800,
            maxOutputTokens: 768,
            modelContextWindows: {
                codex: {'gpt-6-luna': 2_048},
                claude: {'claude-haiku-5-5': 2_048},
            },
        });
    }
});

void test('eval provider connection fixtures live in the database bootstrap rather than runtime config', () => {
    const config = EvalConfigSchema.parse(JSON.parse(readFileSync(EVAL_CONFIG_PATH, 'utf8')) as unknown);
    assert.equal(config['sprout/integrations.connections'], undefined);
    assert.equal(config['sprout/team.eval.language'], undefined);
    const declared = EVAL_DATA_FIXTURE.connections;
    assert.deepEqual(declared.map((connection) => connection.provider).sort(),
        ['confluence', 'gitlab', 'jira']);
    assert.equal(EVAL_DATA_FIXTURE.team.language, 'en');
    for (const connection of declared) {
        const serialized = JSON.stringify(connection.config);
        assert.match(serialized, /eval(?:\.invalid|-)/u);
        assert.doesNotMatch(serialized, /(?:localhost|127\.0\.1)/u);
    }
});
