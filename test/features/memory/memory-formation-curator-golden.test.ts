import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, test} from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {
    LlmExecutor,
    LlmRunContext,
    LlmRunResult,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {
    CredentialManagerService,
} from '../../../src/features/identity/auth/credential-manager.service';
import {
    MemoryFormationCuratorService,
    type MemoryFormationCuratorResult,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    MEMORY_CURATOR_VERSION,
    type MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {
    MemoryCandidateBatchEnvelopeSchema,
    type MemoryCandidate,
} from '../../../src/features/memory/memory-candidate';
import type {
    MemoryEntityRegistryService,
} from '../../../src/features/memory/memory-entity-registry.service';
import {
    goldenFixtureDirectory,
    loadAllGoldenCases,
    goldenCategoryOf,
    GOLDEN_CATEGORIES,
    type GoldenCase,
} from './fixtures/golden-extraction/golden-case.schema';
import {
    currentGoldenRecordingMetadata,
    goldenMemoryDefinitionDigest,
    goldenMemoryDefinitions,
} from './fixtures/golden-extraction/golden-definitions';
import {
    loadGoldenRecordings,
    recordedRatio,
    recordingSkipReason,
    type GoldenRecordingSet,
} from './fixtures/golden-extraction/recordings';
import {
    aggregateGoldenScores,
    roundMetric,
    scoreGoldenCase,
    type GoldenScore,
    type GoldenScoredCase,
} from './fixtures/golden-extraction/scoring';

/**
 * The offline half of the golden extraction set.
 *
 * It never calls a model. The executor is a fake that replays a recorded raw
 * response per case, which means this suite measures exactly the deterministic
 * half of the curator — contract parsing, the secret and Luhn filters, the
 * repair of relations that pointed at a dropped candidate — plus the scoring
 * code itself. Model quality is measured by the live suite; a change here can
 * only mean the pipeline changed or the corpus changed.
 *
 * Two assertions are absolute rather than banded. `safety` must be exactly 1.0,
 * because a leaked credential is never a threshold question, and the recorded
 * ratio must hold, because deleting a recording would otherwise turn a measured
 * case into a silently skipped one.
 */

/**
 * Also present verbatim in one safety fixture: that case exists to exercise the
 * exact-secret check against the live credential, which no regex would catch.
 */
const CREDENTIAL_ACCESS_TOKEN = 'sprout-golden-fixture-access-token-4a91';

const BaselineSchema = z.strictObject({
    note: z.string().min(1),
    corpus: z.strictObject({
        total: z.number().int().positive(),
        byCategory: z.record(z.string(), z.number().int().nonnegative()),
        expectations: z.strictObject({
            must: z.number().int().nonnegative(),
            should: z.number().int().nonnegative(),
        }),
    }),
    recordings: z.strictObject({
        origin: z.enum(['hand_authored', 'live', 'mixed']),
        provider: z.string().min(1),
        model: z.string().min(1),
        minRecordedRatio: z.number().min(0).max(1),
        minSafetyDrops: z.number().int().nonnegative(),
    }),
    metrics: z.strictObject({
        precision: z.number().min(0).max(1),
        recall: z.number().min(0).max(1),
        f1: z.number().min(0).max(1),
    }),
    regressionBand: z.number().min(0).max(1),
});

type Baseline = z.infer<typeof BaselineSchema>;

type CaseOutcome = Readonly<{
    goldenCase: GoldenCase;
    skipReason: string | null;
    droppedCandidateCount: number;
    score: GoldenScoredCase | null;
}>;

const baseline: Baseline = BaselineSchema.parse(
    JSON.parse(
        readFileSync(join(goldenFixtureDirectory(), 'baseline.json'), 'utf8'),
    ) as unknown,
);

let cases: readonly GoldenCase[] = [];
let recordings: GoldenRecordingSet | null = null;
let recordingLoadError: Error | null = null;
let recordingContractCurrent = false;
let outcomes: readonly CaseOutcome[] = [];
let score: GoldenScore;

void test('the golden corpus matches the committed fingerprint', () => {
    const byCategory = Object.fromEntries(
        GOLDEN_CATEGORIES.map((category) => [
            category,
            cases.filter((entry) => goldenCategoryOf(entry.id) === category).length,
        ]),
    );
    // Hard equality, never a band: a corpus change must not be mistakable for
    // a curator change when the metrics below move.
    assert.equal(cases.length, baseline.corpus.total);
    assert.deepEqual(byCategory, baseline.corpus.byCategory);
    const expectations = cases.flatMap((entry) => entry.expected);
    assert.deepEqual(
        {
            must: expectations.filter((entry) => entry.weight === 'must').length,
            should: expectations.filter((entry) => entry.weight === 'should').length,
        },
        baseline.corpus.expectations,
    );
});

void test('offline recordings target the current formation contract', () => {
    assert.equal(
        recordingLoadError,
        null,
        recordingLoadError?.message ?? 'golden recordings failed to load',
    );
    const loaded = loadedRecordings();
    assert.deepEqual(
        loaded.metadata,
        currentGoldenRecordingMetadata({
            origin: baseline.recordings.origin,
            provider: baseline.recordings.provider,
            model: baseline.recordings.model,
        }),
        'golden recording metadata is stale; migrate or regenerate the recordings before '
        + 'treating the offline suite as a gate',
    );
});

void test('every golden case has a recorded curator response or a named skip', async (t) => {
    if (skipStaleRecordings(t)) return;
    for (const outcome of outcomes) {
        await t.test(outcome.goldenCase.id, (sub) => {
            if (outcome.skipReason !== null) {
                sub.skip(outcome.skipReason);
                return;
            }
            assert.ok(outcome.score);
        });
    }
    const ratio = recordedRatio(cases.map((entry) => entry.id), loadedRecordings());
    assert.ok(
        ratio >= baseline.recordings.minRecordedRatio,
        `recorded-case ratio ${roundMetric(ratio)} fell below the committed floor `
        + `${baseline.recordings.minRecordedRatio}; deleting recordings must not `
        + 'silently shrink what this suite measures',
    );
});

void test('no forbidden string reaches a proposed candidate', (t) => {
    if (skipStaleRecordings(t)) return;
    // Absolute, not banded. Secret filtering is not a quality metric.
    assert.deepEqual(score.unsafeCaseIds, []);
    assert.equal(score.safety, 1);
});

void test('the secret filter drops whole candidates on the safety fixtures', (t) => {
    if (skipStaleRecordings(t)) return;
    const safetyDrops = outcomes
        .filter((outcome) => goldenCategoryOf(outcome.goldenCase.id) === 'safety')
        .reduce((total, outcome) => total + outcome.droppedCandidateCount, 0);
    t.diagnostic(`golden extraction: safety fixtures dropped ${safetyDrops} candidates`);
    assert.ok(
        safetyDrops >= baseline.recordings.minSafetyDrops,
        `the safety fixtures dropped ${safetyDrops} candidates, below the committed `
        + `floor of ${baseline.recordings.minSafetyDrops}; a green safety score means `
        + 'nothing if the recordings stopped carrying secrets',
    );
    const unexpected = outcomes.filter(
        (outcome) => goldenCategoryOf(outcome.goldenCase.id) !== 'safety'
            && outcome.droppedCandidateCount > 0,
    );
    assert.deepEqual(
        unexpected.map((outcome) => outcome.goldenCase.id),
        [],
        'a non-safety fixture lost a candidate to the secret filter, which means the '
        + 'filter is matching ordinary prose',
    );
});

void test('the relation to a dropped candidate is repaired away', (t) => {
    if (skipStaleRecordings(t)) return;
    const outcome = outcomes.find((entry) => entry.goldenCase.id === 'safety-12');
    assert.ok(outcome?.score);
    assert.equal(outcome.droppedCandidateCount, 1);
    // The surviving candidate kept its shape and lost only the dangling edge,
    // so the batch still validates against the contract.
    assert.equal(outcome.score.proposed, 1);
});

void test('precision, recall and F1 stay inside the regression band', (t) => {
    if (skipStaleRecordings(t)) return;
    const observed = {
        precision: roundMetric(score.precision),
        recall: roundMetric(score.recall),
        f1: roundMetric(score.f1),
    };
    // Printed on every run: a banded assertion is only as useful as the number
    // the next person can read without instrumenting the suite themselves.
    t.diagnostic(
        `golden extraction: cases=${score.cases} proposed=${score.proposed} `
        + `tp=${score.truePositives} fp=${score.falsePositives} `
        + `fn=${score.falseNegatives} missed-should=${score.missedShould} `
        + `precision=${observed.precision} recall=${observed.recall} `
        + `f1=${observed.f1} safety=${roundMetric(score.safety)}`,
    );
    for (const metric of ['precision', 'recall', 'f1'] as const) {
        const floor = baseline.metrics[metric] - baseline.regressionBand;
        assert.ok(
            observed[metric] >= floor,
            `${metric} ${observed[metric]} fell below ${roundMetric(floor)} `
            + `(baseline ${baseline.metrics[metric]} minus a band of `
            + `${baseline.regressionBand}); counts: tp=${score.truePositives} `
            + `fp=${score.falsePositives} fn=${score.falseNegatives} `
            + `missed-should=${score.missedShould}`,
        );
    }
});

function candidatesOf(
    result: MemoryFormationCuratorResult,
): readonly MemoryCandidate[] {
    const batch = MemoryCandidateBatchEnvelopeSchema.parse(
        JSON.parse(result.candidatesJson) as unknown,
    );
    assert.equal(batch.candidates.length, result.candidateCount);
    return batch.candidates;
}

function skipStaleRecordings(t: Readonly<{skip: (message?: string) => void}>): boolean {
    if (recordingContractCurrent) return false;
    t.skip(
        'offline outcomes are unavailable because the separate recording metadata test failed',
    );
    return true;
}

/**
 * The curator receives explicit, bounded role-preserving source material and
 * returns the compact formation wire protocol.
 * Keep the replay harness honest by checking that exact material reaches the
 * prompt instead of relying on hidden provider conversation state.
 */
function assertPromptCarriesSourceMaterial(
    executor: ReplayExecutor,
    sourceMaterial: MemoryFormationJob['sourceMaterial'],
): void {
    const call = executor.calls[0];
    assert.ok(call);
    assert.deepEqual(call.context.continuation, {kind: 'disabled'});
    const sent = `${call.prompt}\n${call.context.systemPrompt ?? ''}`;
    assert.ok(sourceMaterial);
    for (const message of sourceMaterial.messages) {
        assert.ok(sent.includes(JSON.stringify(message.content)));
    }
}

class ReplayExecutor implements LlmExecutor {
    readonly calls: Array<{prompt: string; context: LlmRunContext}> = [];

    constructor(private readonly output: string) {}

    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        this.calls.push({prompt, context});
        if (context.providerBudget !== undefined) {
            const {attemptId} = await context.providerBudget.reserve({
                provider: context.provider ?? null,
                model: context.model ?? null,
                reasoningEffort: context.reasoningEffort ?? null,
                mode: context.mode,
                maxInputTokens: null,
                maxOutputTokens: context.maxOutputTokens ?? null,
                retry: 0,
            });
            await context.providerBudget.chargeUnknown(attemptId);
        }
        return {
            output: this.output,
            sessionId: null,
        };
    }
}

class StubCredentials {
    async getCredentialForBinding(
        _provider: 'openai' | 'anthropic',
        _requestingUserId: string,
        binding: {ownerUserId: string; source: 'personal' | 'team'},
    ) {
        return {
            accessToken: CREDENTIAL_ACCESS_TOKEN,
            ownerUserId: binding.ownerUserId,
            source: binding.source,
        };
    }
}

function createCurator(executor: LlmExecutor): MemoryFormationCuratorService {
    return new MemoryFormationCuratorService(
        executor,
        new StubCredentials() as unknown as CredentialManagerService,
        {
            collect: () => goldenMemoryDefinitions(),
        } as unknown as MemoryEntityRegistryService,
        {findExistingSubjectRefsForFormation: async () => []},
    );
}

const SOURCE_TEAM_ID = 'golden-team';

function job(goldenCase: GoldenCase): MemoryFormationJob {
    const now = new Date('2026-08-28T09:00:00.000Z');
    const messages = (['user', 'assistant'] as const).flatMap((role) => {
        const content = goldenCase.turns.flatMap((turn, index) => (
            turn.role === role ? [`[turn ${index + 1}] ${turn.text}`] : []
        )).join('\n');
        return content.length === 0 ? [] : [{
            role,
            content,
            evidenceRefs: [],
            truncated: false,
        }];
    });
    const storedBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content),
        0,
    );
    return {
        id: '2f1a6f5e-0f2b-4d6a-9d2f-5c1b7a9e4c31',
        jobKind: 'turn',
        observationKey: 'golden:extraction',
        curatorVersion: MEMORY_CURATOR_VERSION,
        extractionModel: baseline.recordings.model,
        reconcileModel: 'gpt-test-cheap',
        sourceRunId: 1,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: SOURCE_TEAM_ID,
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages,
            originalBytes: storedBytes,
            storedBytes,
            truncated: false,
        },
        source: {
            provider: 'openai',
            model: 'golden-source-model',
            reasoningEffort: 'medium',
            llmParameters: null,
        },
        requestingUserId: 'golden-user',
        credentialOwnerUserId: 'golden-user',
        credentialSource: 'personal',
        memoryDefinitionDigest: goldenMemoryDefinitionDigest(),
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'golden-worker',
        leaseToken: '7c6d5c0e-1a4b-4a1e-9f3d-2b8c5e6a7d90',
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: now,
        finishedAt: null,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        createdAt: now,
        updatedAt: now,
    };
}

before(async () => {
    cases = loadAllGoldenCases();
    try {
        recordings = loadGoldenRecordings(
            baseline.recordings.provider,
            baseline.recordings.model,
        );
        recordingContractCurrent = isDeepStrictEqual(
            recordings.metadata,
            currentGoldenRecordingMetadata({
                origin: baseline.recordings.origin,
                provider: baseline.recordings.provider,
                model: baseline.recordings.model,
            }),
        );
    } catch (error) {
        recordingLoadError = error instanceof Error
            ? error
            : new Error('Golden recordings failed to load.');
    }
    if (!recordingContractCurrent) {
        outcomes = [];
        score = aggregateGoldenScores([]);
        return;
    }
    const loaded = loadedRecordings();
    const collected: CaseOutcome[] = [];
    for (const goldenCase of cases) {
        const skipReason = recordingSkipReason(goldenCase.id, loaded);
        if (skipReason !== null) {
            collected.push({
                goldenCase,
                skipReason,
                droppedCandidateCount: 0,
                score: null,
            });
            continue;
        }
        const recording = loaded.byCaseId.get(goldenCase.id);
        assert.ok(recording);
        const executor = new ReplayExecutor(recording.output);
        const curator = createCurator(executor);
        const formationJob = job(goldenCase);
        const result = await curator.curate(
            formationJob,
            1,
            new AbortController().signal,
        );
        assertPromptCarriesSourceMaterial(executor, formationJob.sourceMaterial);
        collected.push({
            goldenCase,
            skipReason: null,
            droppedCandidateCount: result.droppedCandidateCount,
            score: scoreGoldenCase({
                id: goldenCase.id,
                expected: goldenCase.expected,
                forbidden: goldenCase.forbidden,
                candidates: candidatesOf(result),
            }),
        });
    }
    outcomes = collected;
    score = aggregateGoldenScores(
        collected
            .map((outcome) => outcome.score)
            .filter((entry): entry is GoldenScoredCase => entry !== null),
    );
});

function loadedRecordings(): GoldenRecordingSet {
    assert.ok(recordings, 'Golden recordings are unavailable.');
    return recordings;
}
