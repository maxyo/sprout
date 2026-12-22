import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {
    LlmExecutor,
    LlmRunContext,
    LlmRunResult,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {
    MemoryFormationJob,
    MemoryFormationSourceBinding,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import type {
    MemoryEntityRegistryService,
} from '../../../src/features/memory/memory-entity-registry.service';
import type {GoldenCase} from './fixtures/golden-extraction/golden-case.schema';
import type {GoldenRecording} from './fixtures/golden-extraction/recordings';
import type {GoldenScoredCase} from './fixtures/golden-extraction/scoring';

/*
 * Everything else is imported inside the test body. Loading `RuntimeModule`
 * pulls the whole application graph, which costs about ten seconds even when
 * the suite is skipped, and this suite is skipped on every ordinary run.
 */

/**
 * The live half of the golden extraction set: a prompt-tuning tool, not a gate.
 *
 * It calls a real provider with real credentials, so it costs money and its
 * numbers move between runs. Nothing here is asserted as a threshold except
 * safety, which is absolute everywhere. Run it when changing the curator prompt
 * or the candidate contract, read the printed precision/recall/F1, and commit
 * the refreshed recordings so the offline suite measures the new behaviour.
 *
 * The curator receives explicit, bounded and role-labelled source material.
 * The harness builds that material directly from each fixture and never creates
 * or forks provider conversation state. Three-turn fixtures are grouped by role
 * with their original turn number retained in the message text.
 *
 * ## Preconditions
 *
 *   SPROUT_MEMORY_GOLDEN_LIVE=1          enables the suite
 *   CONFIG_FILE=...                      a valid runtime config
 *   SPROUT_MEMORY_GOLDEN_USER_ID         principal whose LLM credential is used
 *   SPROUT_MEMORY_GOLDEN_PROVIDER        openai (default) or anthropic
 *   SPROUT_MEMORY_GOLDEN_MODEL           model id; also names the recordings file
 *   SPROUT_MEMORY_GOLDEN_CREDENTIAL      personal (default) or team
 *   SPROUT_MEMORY_GOLDEN_TEAM_ID         team id when the credential is a team one
 *   SPROUT_MEMORY_GOLDEN_CASES           optional comma-separated case id prefixes
 */

const ENABLED = process.env.SPROUT_MEMORY_GOLDEN_LIVE === '1';
const DEFAULT_PROVIDER = 'openai';
const DEFAULT_MODEL = 'gpt-5-codex';

void test('live golden extraction run', {concurrency: 1}, async (t) => {
    if (!ENABLED) {
        t.skip(
            'live golden extraction is opt-in: it calls a real provider and costs '
            + 'money. Set SPROUT_MEMORY_GOLDEN_LIVE=1 with credentials to run it.',
        );
        return;
    }

    const [
        {NestFactory},
        {RuntimeModule},
        {LlmExecutorService},
        {CredentialManagerService},
        {MemoryFormationCuratorService},
        {MemoryService},
        {MEMORY_CURATOR_VERSION, MEMORY_FORMATION_JOB_TTL_MS},
        {MemoryCandidateBatchEnvelopeSchema},
        {loadAllGoldenCases},
        {
            currentGoldenRecordingMetadata,
            goldenMemoryDefinitionDigest,
            goldenMemoryDefinitions,
        },
        {loadGoldenRecordings, writeGoldenRecordings},
        {aggregateGoldenScores, roundMetric, scoreGoldenCase},
    ] = await Promise.all([
        import('@nestjs/core'),
        import('../../../src/app/runtime.module'),
        import('../../../src/features/agents/llm/llm-executor.service'),
        import('../../../src/features/identity/auth/credential-manager.service'),
        import('../../../src/features/memory/formation/memory-formation-curator.service'),
        import('../../../src/features/memory/memory.service'),
        import('../../../src/features/memory/formation/memory-formation.contracts'),
        import('../../../src/features/memory/memory-candidate'),
        import('./fixtures/golden-extraction/golden-case.schema'),
        import('./fixtures/golden-extraction/golden-definitions'),
        import('./fixtures/golden-extraction/recordings'),
        import('./fixtures/golden-extraction/scoring'),
    ]);

    const provider = readProvider();
    const model = process.env.SPROUT_MEMORY_GOLDEN_MODEL ?? DEFAULT_MODEL;
    const requestingUserId = required('SPROUT_MEMORY_GOLDEN_USER_ID');
    const credentialSource = process.env.SPROUT_MEMORY_GOLDEN_CREDENTIAL === 'team'
        ? 'team'
        : 'personal';
    const teamId = required('SPROUT_MEMORY_GOLDEN_TEAM_ID');
    const selected = selectedCasePrefixes();
    const cases = loadAllGoldenCases().filter(
        (entry) => selected.length === 0
            || selected.some((prefix) => entry.id.startsWith(prefix)),
    );
    assert.ok(cases.length > 0, 'SPROUT_MEMORY_GOLDEN_CASES selected no cases');

    const context = await NestFactory.createApplicationContext(RuntimeModule, {
        logger: ['error', 'warn'],
    });
    try {
        const executor = new RawOutputCapturingExecutor(context.get(LlmExecutorService));
        const credentials = context.get(CredentialManagerService);
        const curator = new MemoryFormationCuratorService(
            executor,
            credentials,
            {collect: () => goldenMemoryDefinitions()} as unknown as MemoryEntityRegistryService,
            context.get(MemoryService),
        );
        const credential = await credentials.getCredentialForBinding(
            provider,
            requestingUserId,
            {ownerUserId: requestingUserId, source: credentialSource},
        );
        assert.ok(
            credential,
            `no ${credentialSource} ${provider} credential for ${requestingUserId}`,
        );

        const refreshed = new Map<string, GoldenRecording>();
        const scores: GoldenScoredCase[] = [];
        for (const goldenCase of cases) {
            const source: MemoryFormationSourceBinding = provider === 'openai'
                ? {provider: 'openai', model, reasoningEffort: null, llmParameters: null}
                : {provider: 'anthropic', model, reasoningEffort: null, llmParameters: null};
            const jobId = randomUUID();
            const expiresAt = new Date(Date.now() + MEMORY_FORMATION_JOB_TTL_MS);

            const result = await curator.curate(
                buildJob({
                    id: jobId,
                    curatorVersion: MEMORY_CURATOR_VERSION,
                    memoryDefinitionDigest: goldenMemoryDefinitionDigest(),
                    source,
                    requestingUserId,
                    credentialOwnerUserId: credential.ownerUserId,
                    credentialSource: credential.source,
                    teamId,
                    goldenCase,
                    expiresAt,
                }),
                1,
                new AbortController().signal,
            );
            const rawOutput = executor.takeOutput();
            refreshed.set(goldenCase.id, {
                caseId: goldenCase.id,
                note: `live ${provider}/${model} run on ${new Date().toISOString()}`,
                output: rawOutput,
            });
            const batch = MemoryCandidateBatchEnvelopeSchema.parse(
                JSON.parse(result.candidatesJson) as unknown,
            );
            scores.push(scoreGoldenCase({
                id: goldenCase.id,
                expected: goldenCase.expected,
                forbidden: goldenCase.forbidden,
                candidates: batch.candidates,
            }));
            t.diagnostic(
                `${goldenCase.id}: proposed=${result.candidateCount} `
                + `dropped=${result.droppedCandidateCount}`,
            );
        }

        const score = aggregateGoldenScores(scores);
        t.diagnostic(
            `live golden extraction ${provider}/${model}: cases=${score.cases} `
            + `tp=${score.truePositives} fp=${score.falsePositives} `
            + `fn=${score.falseNegatives} missed-should=${score.missedShould} `
            + `precision=${roundMetric(score.precision)} `
            + `recall=${roundMetric(score.recall)} f1=${roundMetric(score.f1)} `
            + `safety=${roundMetric(score.safety)}`,
        );

        // The recordings the offline suite replays. A narrow tuning run may
        // keep untouched rows only when their metadata targets this exact
        // contract; otherwise stamping the merged file as current would hide
        // stale wire output under fresh metadata.
        let existingByCaseId: ReadonlyMap<string, GoldenRecording> = new Map();
        if (selected.length > 0) {
            const existing = loadGoldenRecordings(provider, model);
            assert.ok(
                existing.metadata,
                'a partial live refresh requires an existing recording metadata sidecar',
            );
            assert.deepEqual(
                existing.metadata,
                currentGoldenRecordingMetadata({
                    origin: existing.metadata.origin,
                    provider,
                    model,
                }),
                'a partial live refresh cannot merge recordings from a stale contract; '
                + 'run the full live suite instead',
            );
            existingByCaseId = existing.byCaseId;
        }
        const merged = loadAllGoldenCases()
            .map((entry) => refreshed.get(entry.id) ?? existingByCaseId.get(entry.id))
            .filter((entry): entry is GoldenRecording => entry !== undefined);
        const path = writeGoldenRecordings(
            provider,
            model,
            merged,
            currentGoldenRecordingMetadata({
                origin: selected.length === 0 ? 'live' : 'mixed',
                provider,
                model,
            }),
        );
        t.diagnostic(`wrote ${merged.length} recordings to ${path}`);

        // The one hard gate: a live leak is still a leak.
        assert.deepEqual(score.unsafeCaseIds, []);
    } finally {
        await context.close();
    }
});

class RawOutputCapturingExecutor implements LlmExecutor {
    private lastOutput: string | null = null;

    constructor(private readonly delegate: LlmExecutor) {}

    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        const result = await this.delegate.run(prompt, context);
        this.lastOutput = result.output;
        return result;
    }

    takeOutput(): string {
        const output = this.lastOutput;
        if (output === null) {
            throw new Error('The curator completed without a captured raw model response.');
        }
        this.lastOutput = null;
        return output;
    }
}

function readProvider(): 'openai' | 'anthropic' {
    const value = process.env.SPROUT_MEMORY_GOLDEN_PROVIDER ?? DEFAULT_PROVIDER;
    if (value !== 'openai' && value !== 'anthropic') {
        throw new Error(`SPROUT_MEMORY_GOLDEN_PROVIDER must be openai or anthropic, got "${value}".`);
    }
    return value;
}

function required(name: string): string {
    const value = process.env[name]?.trim();
    if (value === undefined || value.length === 0) {
        throw new Error(`${name} is required when SPROUT_MEMORY_GOLDEN_LIVE=1.`);
    }
    return value;
}

function selectedCasePrefixes(): readonly string[] {
    return (process.env.SPROUT_MEMORY_GOLDEN_CASES ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

function buildJob(input: Readonly<{
    id: string;
    source: MemoryFormationSourceBinding;
    requestingUserId: string;
    credentialOwnerUserId: string;
    credentialSource: 'personal' | 'team';
    teamId: string;
    goldenCase: GoldenCase;
    expiresAt: Date;
    curatorVersion: string;
    memoryDefinitionDigest: string;
}>): MemoryFormationJob {
    const now = new Date();
    const messages = (['user', 'assistant'] as const).flatMap((role) => {
        const content = input.goldenCase.turns.flatMap((turn, index) => (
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
        id: input.id,
        jobKind: 'turn',
        observationKey: `memory-golden:${input.id}`,
        curatorVersion: input.curatorVersion,
        extractionModel: input.source.model,
        reconcileModel: input.source.model,
        sourceRunId: 1,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: input.teamId,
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
        source: input.source,
        requestingUserId: input.requestingUserId,
        credentialOwnerUserId: input.credentialOwnerUserId,
        credentialSource: input.credentialSource,
        memoryDefinitionDigest: input.memoryDefinitionDigest,
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'memory-golden-live',
        leaseToken: randomUUID(),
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
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
    };
}
