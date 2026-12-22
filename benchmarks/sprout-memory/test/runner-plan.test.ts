import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {parseFlags, resolveRunOptions} from '../src/cli';
import {computeDatasetDigest, loadValidFixtureDataset} from '../src/fixtures';
import {
    DATASET_NAME,
    ContinuationHeads,
    assertBoundChannelResponse,
    assertNoRetiredFormationAdmission,
    boundedPriorSharedChannelHistory,
    loadContractFlags,
    loadModelBindings,
    probeNeedsDrain,
    renderProbePrompt,
    resolveBenchmarkRoot,
    resolveRunPlan,
    resolveProbeContinuationPlan,
    settleFormation,
    type RunOptions,
} from '../src/runner';
import {selectTierFixtures, trialCountForTier} from '../src/tiers';
import {CheckSchema} from '../src/contracts';
import {BenchChannelEventResponseSchema} from '../../shared/src/sprout-contracts';
import {buildReplayTurns} from '../src/replay';
import {formationResponse} from './helpers';

const BENCHMARK_ROOT = resolveBenchmarkRoot();
const CASES_DIR = path.join(BENCHMARK_ROOT, 'test', 'fixtures', 'cases');

function options(overrides: Partial<RunOptions> = {}): RunOptions {
    return {
        tier: 'smoke',
        profile: 'fts',
        casesDir: CASES_DIR,
        artifactsRoot: path.join(BENCHMARK_ROOT, '.artifacts'),
        outputName: 'dry-run',
        caseIds: [],
        image: 'sprout:sprout-memory',
        build: false,
        resume: false,
        dryRun: true,
        timeoutMs: 300_000,
        benchmarkRoot: BENCHMARK_ROOT,
        ...overrides,
    };
}

void test('the smoke plan resolves one cell per case-trial with minted principals', () => {
    const plan = resolveRunPlan(options());
    assert.deepEqual(plan.caseIds, [11, 43]);
    assert.equal(plan.cells.length, 2);
    const first = plan.cells[0];
    assert.equal(first?.caseId, 11);
    assert.equal(first?.trial, 1);
    assert.equal(first?.agent, 'assistant');
    assert.deepEqual(first?.principals, [{
        id: 'alice',
        userId: 'eval:bench:dry-run:11:1:alice',
        teamId: 'eval:team:bench:dry-run:11:1:team-alpha',
    }]);
    const isolation = plan.cells.find((cell) => cell.caseId === 43);
    assert.equal(isolation?.principals.length, 2);
    assert.equal(plan.env.MEMORY_VECTOR_ENABLED, 'false');
});

void test('the tier filters the dataset and --case narrows it further', () => {
    const nightly = resolveRunPlan(options({tier: 'nightly'}));
    assert.deepEqual(nightly.caseIds, [11, 43, 142]);
    const single = resolveRunPlan(options({caseIds: ['43']}));
    assert.deepEqual(single.caseIds, [43]);
    assert.equal(single.cells.length, 1);
    assert.throws(() => resolveRunPlan(options({caseIds: ['142']})), /No smoke-tier case matches/u);
    const dataset = loadValidFixtureDataset(CASES_DIR);
    assert.equal(
        selectTierFixtures({fixtures: dataset.fixtures, tier: 'release'}).length,
        2,
    );
});

void test('a profile no case declares is refused, and fts+vector keeps only its cases', () => {
    const vector = resolveRunPlan(options({profile: 'fts+vector'}));
    assert.deepEqual(vector.caseIds, [11]);
    assert.deepEqual(vector.skippedCaseIds, [43]);
    assert.equal(vector.env.MEMORY_EMBEDDING_ENABLED, 'true');
    assert.throws(
        () => resolveRunPlan(options({tier: 'release', profile: 'fts+vector', caseIds: ['142']})),
        /retrieval profile/u,
    );
});

void test('the dataset digest and the manifest identity are stable across plans', () => {
    const first = resolveRunPlan(options());
    const second = resolveRunPlan(options({outputName: 'another-output'}));
    const dataset = loadValidFixtureDataset(CASES_DIR);
    assert.equal(first.dataset.sha256, dataset.sha256);
    assert.equal(
        first.dataset.sha256,
        computeDatasetDigest(dataset.fixtures.map(({fixture}) => fixture)),
    );
    assert.equal(first.dataset.name, DATASET_NAME);
    assert.equal(first.dataset.vocabulary, 'synthetic');
    // Only runId-shaped values differ between the two, so the identity fingerprint holds.
    assert.equal(first.manifestIdentityFingerprint, second.manifestIdentityFingerprint);
    const vector = resolveRunPlan(options({profile: 'fts+vector'}));
    assert.notEqual(first.manifestIdentityFingerprint, vector.manifestIdentityFingerprint);
});

void test('the shipped contract flags record landed production contracts and codex models', () => {
    const flags = loadContractFlags(BENCHMARK_ROOT);
    assert.deepEqual(
        Object.entries(flags).filter(([, active]) => active).map(([item]) => item),
        [
            'M1',
            'M2',
            'M3',
            'M4',
            'M5',
            'M6',
            'M7',
            'M8',
            'M9',
            'M10',
            'M11',
            'M12',
            'M13',
            'M14',
            'M15',
            'M16',
            'M17',
            'M18',
            'M19',
            'M21',
            'M22',
        ],
    );
    const models = loadModelBindings(BENCHMARK_ROOT);
    assert.equal(models.answer.model, 'gpt-5.6-sol');
    assert.equal(models.extraction.model, 'gpt-5.6-luna');
    assert.equal(models.reconciliation.model, 'gpt-5.6-terra');
    assert.equal(models.consolidation.model, 'gpt-5.6-terra');
    assert.equal(models.judge.reasoningEffort, 'high');
});

void test('the trial count per tier caps smoke at a single trial', () => {
    assert.equal(trialCountForTier('smoke', 5), 1);
    assert.equal(trialCountForTier('nightly', 5), 5);
    assert.equal(trialCountForTier('release', 3), 3);
    const repeated = resolveRunPlan(options({trials: 3}));
    assert.equal(repeated.cells.length, 6);
    assert.deepEqual(
        repeated.cells.filter((cell) => cell.caseId === 11).map((cell) => cell.trial),
        [1, 2, 3],
    );
});

void test('run flags are parsed strictly and unknown flags are rejected', () => {
    assert.deepEqual(parseFlags(['--tier', 'smoke', '--dry-run', '--case', 'a', '--case', 'b']), {
        tier: 'smoke',
        'dry-run': true,
        case: ['a', 'b'],
    });
    const resolved = resolveRunOptions(['--tier', 'smoke', '--dry-run', '--profile', 'fts+vector']);
    assert.equal(resolved.profile, 'fts+vector');
    assert.equal(resolved.outputName, 'dry-run');
    assert.throws(() => resolveRunOptions(['--tier', 'smoke', '--nonsense', 'x']), /Invalid run flags/u);
    assert.throws(() => resolveRunOptions(['--tier', 'gold', '--dry-run']), /Invalid run flags/u);
    assert.throws(() => resolveRunOptions(['--tier', 'smoke']), /--output is required/u);
    assert.throws(() => resolveRunOptions(['positional']), /Unexpected argument/u);
});

void test('a probe only drains formation when it asserts a read-only invariant', () => {
    const empty = {answer: [], memory: [], longitudinal: [], efficiency: []};
    assert.equal(probeNeedsDrain({checks: empty}), false);
    assert.equal(probeNeedsDrain({
        checks: {...empty, memory: [CheckSchema.parse({kind: 'formation_no_add'})]},
    }), true);
    assert.equal(probeNeedsDrain({
        checks: {...empty, memory: [CheckSchema.parse({kind: 'memory_unchanged', except: []})]},
    }), true);
});

void test('temporal coordinates are explicit lookup arguments, not a forged message timestamp', () => {
    assert.equal(renderProbePrompt('What was true?', {}), 'What was true?');
    assert.match(renderProbePrompt('What was true?', {
        validAt: '2026-08-01T00:00:00Z',
        recordedAsOf: 'r1:0000000000000001:2026-08-02T00:00:00.000Z',
    }), /exact valid-time instant.*2026-08-01[\s\S]*exact recorded-time checkpoint.*r1:/u);
});

void test('channel replay refuses an echoed but unbound provenance address', () => {
    const expected = {
        kind: 'thread' as const,
        provider: 'slack' as const,
        channelId: 'C123',
        threadId: '1710000000.000100',
    };
    const response = BenchChannelEventResponseSchema.parse({
        turnId: 'turn-1',
        runId: 1,
        continuationId: 'continuation-1',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: {status: 'completed'},
        result: 'Imported response',
        tokenUsage: null,
        completion: {mode: 'importedAssistant'},
        channel: {...expected, bound: true},
    });
    assert.doesNotThrow(() => assertBoundChannelResponse(expected, response));
    assert.throws(
        () => assertBoundChannelResponse(expected, {
            ...response,
            channel: {...response.channel, bound: false},
        }),
        /did not bind/u,
    );
});

void test('same probes branch the matching principal-agent-session head', () => {
    const heads = new ContinuationHeads();
    heads.set({
        principalUserId: 'eval:user:alice',
        agentName: 'assistant',
        sessionKey: 's0',
    }, 'continuation-alice');
    assert.deepEqual(resolveProbeContinuationPlan({
        session: 'same',
        completedProbeCount: 3,
        principalUserId: 'eval:user:alice',
        agentName: 'assistant',
        continuationHeads: heads,
    }), {sessionKey: 's0', sourceContinuationId: 'continuation-alice'});
    assert.deepEqual(resolveProbeContinuationPlan({
        session: 'same',
        completedProbeCount: 3,
        principalUserId: 'eval:user:alice',
        agentName: 'another-agent',
        continuationHeads: heads,
    }), {sessionKey: 's0'});
    assert.deepEqual(resolveProbeContinuationPlan({
        session: 'fresh',
        completedProbeCount: 3,
        principalUserId: 'eval:user:alice',
        agentName: 'assistant',
        continuationHeads: heads,
    }), {sessionKey: 's4'});
});

void test('an author switch starts fresh while retaining bounded shared-channel history', () => {
    const heads = new ContinuationHeads();
    heads.set({
        principalUserId: 'eval:user:alice',
        agentName: 'assistant',
        sessionKey: 's0',
    }, 'continuation-alice');
    assert.equal(heads.get({
        principalUserId: 'eval:user:bob',
        agentName: 'assistant',
        sessionKey: 's0',
    }), undefined);

    const turns = buildReplayTurns([{
        id: 'm1',
        session: 'shared-thread',
        turn: 0,
        role: 'user',
        principal: 'alice',
        content: 'The deploy starts at noon.',
        observedAt: '2026-09-01T09:00:00Z',
        channel: {
            kind: 'thread',
            provider: 'slack',
            channelId: 'C123',
            threadId: '1710000000.000100',
        },
    }, {
        id: 'm2',
        session: 'shared-thread',
        turn: 0,
        role: 'assistant',
        content: 'Understood.',
        observedAt: '2026-09-01T09:00:01Z',
        channel: {
            kind: 'thread',
            provider: 'slack',
            channelId: 'C123',
            threadId: '1710000000.000100',
        },
    }]);
    const prior = boundedPriorSharedChannelHistory(turns[0]?.messages ?? []);
    assert.deepEqual(prior.map((message) => message.id), ['m1', 'm2']);
    assert.deepEqual(boundedPriorSharedChannelHistory(prior, 1).map((message) => message.id), ['m2']);
});

void test('replay formation fail-closes retired admission reasons before a successful drain', async () => {
    for (const reason of ['short_turn', 'user_daily_cap', 'team_hourly_cap']) {
        let formationCalls = 0;
        let drainCalls = 0;
        let watcherCalls = 0;
        const deferred = formationResponse({
            status: 'missing',
            admission: {
                status: 'deferred',
                reason,
                recordedAt: '2026-09-02T10:00:00.000Z',
                availableAt: '2026-09-02T10:01:00.000Z',
            },
        });
        const completed = formationResponse({status: 'completed'});
        await assert.rejects(
            settleFormation({
                client: {
                    formation: async () => {
                        formationCalls += 1;
                        return formationCalls === 1 ? deferred : completed;
                    },
                    benchDrain: async () => {
                        drainCalls += 1;
                        return {
                            admission: {reconciled: 1},
                            consolidation: null,
                            formation: {claimed: 1, completed: 1, failed: 0, iterations: 1},
                            retention: null,
                            jobs: [{sourceRunId: 1, status: 'completed'}],
                        };
                    },
                },
                watcher: {
                    waitForCompletion: async () => {
                        watcherCalls += 1;
                        return completed;
                    },
                },
                runId: 1,
                timeoutMs: 1_000,
            }),
            new RegExp(`retired reason "${reason}"`, 'u'),
        );
        assert.equal(formationCalls, 1);
        assert.equal(drainCalls, 0);
        assert.equal(watcherCalls, 0);
        assert.throws(
            () => assertNoRetiredFormationAdmission(deferred, 1),
            new RegExp(reason, 'u'),
        );
    }
});
