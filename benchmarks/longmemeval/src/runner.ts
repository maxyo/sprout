import {createHash, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {
    latestCompletedFormationPhasePair,
    type BenchmarkConfig,
    type DatasetName,
    type EvalFormationByJobResponse,
    type EvalMemoryEntry,
    type EvalTrace,
    type LongMemEvalQuestion,
    type MemoryPreparationTrace,
    type QuestionType,
    type TokenTotals,
} from './contracts';
import {
    ArtifactStore,
    BENCHMARK_SCHEMA_VERSION,
    formationTokenTotalsFromAudit,
    MAX_ATTEMPTED_HYPOTHESIS_LENGTH,
    type AgentMemoryPreparation,
    type AgentToolCall,
    type AnswerMemoryContract,
    type BenchmarkManifest,
    type ConsolidationJobTelemetry,
    type ConsolidationTelemetry,
    type FormationTurnTelemetry,
    type MemoryEntryChange,
    type QuestionResult,
} from './artifacts';
import type {SproutClient} from './client';
import {
    formationJobFailure,
    type FormationJobTelemetry,
    type FormationJobWaiter,
} from './formation';
import {buildQuestionPrompt, normalizeBenchmarkDate} from './prompts';
import {buildReplayTurns} from './replay';
import {addTokenUsage, emptyTokenTotals, mergeTokenTotals} from './tokens';
import {ARTIFACTS_ROOT, resolveContainedPath, UPSTREAM_ROOT} from './paths';
import {questionStratum} from './dataset';
import {
    LONGMEM_CONSOLIDATION_INACTIVITY_MS,
} from './docker';
import {
    assertConsolidationModelBinding,
    assertFormationModelBindings,
    assertRunModelBinding,
} from './model-verification';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    assertConfigUsesModelProvider,
    modelContractFingerprint,
    type ModelBindings,
} from './models';
import {
    acquireOutputLease,
    assertOutputLease,
    type OutputLease,
} from './output-lease';
import {throwIfAborted} from './termination';
import {
    sealBenchmarkRunContract,
    type BenchmarkRunContract,
} from './run-integrity';
import {canonicalJson} from './canonical-json';
import {boundedText, safeDiagnosticText} from './diagnostics';

export type BenchmarkRunOptions = {
    datasetName: DatasetName;
    datasetSha256: string;
    questions: LongMemEvalQuestion[];
    config: BenchmarkConfig;
    output: string;
    resume: boolean;
    client: SproutClient | null;
    formationJobs: FormationJobWaiter | null;
    models: ModelBindings;
    runtimeImageId: string;
    judgeBundleSha256: string;
    subjectAdapterSha256: string;
    campaignInputSha256?: string | null;
    selectionStrategy: 'deterministic_stratified' | 'per_stratum';
    signal?: AbortSignal;
    writerLease?: OutputLease;
    prepared?: PreparedBenchmarkRun;
};

export type PreparedBenchmarkRun = Readonly<{
    runContract: BenchmarkRunContract;
    complete: boolean;
    existingResults: ReadonlyMap<string, QuestionResult>;
    finalizedManifest: BenchmarkManifest | null;
    store: ArtifactStore;
    output: string;
    resume: boolean;
}>;

const PREPARED_RUNS = new WeakSet<object>();

const FORMATION_SOURCE_AGENT = 'assistant';
const CONSOLIDATION_CLOCK_SAFETY_MS = 60_000;
const ANSWER_PREPARATION_FIELDS = new Set(['title', 'name', 'term', 'displayName']);
const ANSWER_DISCOVERY_FIELDS = new Set([
    ...ANSWER_PREPARATION_FIELDS,
    'fullName',
]);

export async function runBenchmark(options: BenchmarkRunOptions): Promise<BenchmarkManifest> {
    const outputDirectory = resolveContainedPath(ARTIFACTS_ROOT, options.output);
    const lease = options.writerLease ?? acquireOutputLease('writer', outputDirectory);
    const ownsLease = options.writerLease === undefined;
    assertOutputLease(lease, 'writer', outputDirectory);
    try {
        return await runBenchmarkWithLease(options, lease);
    } finally {
        if (ownsLease) lease.release();
    }
}

export function prepareBenchmarkRun(
    options: Omit<BenchmarkRunOptions, 'client' | 'formationJobs' | 'prepared'> & {writerLease: OutputLease},
): PreparedBenchmarkRun {
    const outputDirectory = resolveContainedPath(ARTIFACTS_ROOT, options.output);
    assertOutputLease(options.writerLease, 'writer', outputDirectory);
    const runContract = createRunContract({
        datasetName: options.datasetName,
        datasetSha256: options.datasetSha256,
        config: options.config,
        runtimeImageId: options.runtimeImageId,
        judgeBundleSha256: options.judgeBundleSha256,
        subjectAdapterSha256: options.subjectAdapterSha256,
        campaignInputSha256: options.campaignInputSha256 ?? null,
        upstreamCommit: readUpstreamCommit(),
        selectedQuestionIds: options.questions.map((question) => question.question_id),
        selectionStrategy: options.selectionStrategy,
        models: options.models,
    });
    const store = new ArtifactStore(options.output, options.resume);
    const existingManifest = options.resume ? store.loadManifest(runContract) : null;
    const existingResults = new Map<string, QuestionResult>();
    if (options.resume) {
        for (const question of options.questions) {
            const existing = store.load(question.question_id, runContract.fingerprint);
            if (existing !== null) existingResults.set(question.question_id, existing);
        }
    }
    const complete = options.questions.every((question) => (
        existingResults.get(question.question_id)?.error === null
    ));
    let finalizedManifest: BenchmarkManifest | null = null;
    if (existingManifest !== null && existingManifest.totals.failed === 0) {
        const checkpointResults = options.questions.map((question) => (
            existingResults.get(question.question_id)
        ));
        if (
            !complete
            || checkpointResults.some((result) => result === undefined)
            || canonicalJson(existingManifest.results) !== canonicalJson(checkpointResults)
        ) {
            throw new Error('Completed artifact manifest and question checkpoints differ');
        }
        finalizedManifest = existingManifest;
    }
    const prepared = Object.freeze({
        runContract,
        complete,
        existingResults,
        finalizedManifest,
        store,
        output: options.output,
        resume: options.resume,
    });
    PREPARED_RUNS.add(prepared);
    return prepared;
}

async function runBenchmarkWithLease(
    options: BenchmarkRunOptions,
    writerLease: OutputLease,
): Promise<BenchmarkManifest> {
    throwIfAborted(options.signal);
    if (options.config.run.concurrency !== 1) {
        throw new Error('Formation token attribution requires --concurrency 1');
    }
    assertConfigUsesModelProvider(options.config.sprout.provider, options.models);
    const createdAt = new Date().toISOString();
    const runId = createRunId();
    const prepared = options.prepared ?? prepareBenchmarkRun({...options, writerLease});
    if (!PREPARED_RUNS.has(prepared)) {
        throw new Error('Benchmark run input was not produced by the integrity preflight');
    }
    if (prepared.output !== options.output || prepared.resume !== options.resume) {
        throw new Error('Prepared benchmark run does not match this invocation');
    }
    const invocationContract = createRunContract({
        datasetName: options.datasetName,
        datasetSha256: options.datasetSha256,
        config: options.config,
        runtimeImageId: options.runtimeImageId,
        judgeBundleSha256: options.judgeBundleSha256,
        subjectAdapterSha256: options.subjectAdapterSha256,
        campaignInputSha256: options.campaignInputSha256 ?? null,
        upstreamCommit: prepared.runContract.material.upstreamCommit,
        selectedQuestionIds: options.questions.map((question) => question.question_id),
        selectionStrategy: options.selectionStrategy,
        models: options.models,
    });
    if (canonicalJson(invocationContract) !== canonicalJson(prepared.runContract)) {
        throw new Error('Prepared benchmark run contract does not match this invocation');
    }
    const {runContract} = prepared;
    const upstreamCommit = runContract.material.upstreamCommit;
    const runFingerprint = runContract.fingerprint;
    const store = prepared.store;
    const results = new Map<string, QuestionResult>(prepared.existingResults);
    const pending: LongMemEvalQuestion[] = [];
    for (const question of options.questions) {
        const existing = results.get(question.question_id) ?? null;
        if (existing === null || existing.error !== null) pending.push(question);
        else results.set(question.question_id, existing);
    }
    if (prepared.finalizedManifest !== null) return prepared.finalizedManifest;
    if (pending.length > 0 && (options.client === null || options.formationJobs === null)) {
        throw new Error('Pending benchmark questions require a running authenticated Sprout context');
    }

    let cursor = 0;
    const workers = Array.from({
        length: Math.min(options.config.run.concurrency, Math.max(pending.length, 1)),
    }, async () => {
        while (cursor < pending.length) {
            throwIfAborted(options.signal);
            const index = cursor;
            cursor += 1;
            const question = pending[index];
            if (question === undefined) continue;
            const result = await runQuestion(
                question,
                runId,
                options.config,
                requireClient(options.client),
                requireFormationJobs(options.formationJobs),
                runFingerprint,
                options.models,
                options.signal,
            );
            throwIfAborted(options.signal);
            store.save(result);
            results.set(question.question_id, result);
            const status = result.error === null ? 'ok' : 'failed';
            process.stdout.write(
                `[${results.size}/${options.questions.length}] ${question.question_id} ${status} `
                + `${result.sessionsCompleted}/${result.sessionsAttempted} sessions\n`,
            );
        }
    });
    await Promise.all(workers);

    const orderedResults = options.questions.map((question) => {
        const result = results.get(question.question_id);
        if (result === undefined) throw new Error(`Missing result for ${question.question_id}`);
        return result;
    });
    const totals = emptyTokenTotals();
    const formationTokens = emptyTokenTotals();
    for (const result of orderedResults) {
        mergeTokenTotals(totals, result.tokens);
        mergeTokenTotals(formationTokens, result.formationTokens);
    }
    const manifest: BenchmarkManifest = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId,
        createdAt,
        completedAt: new Date().toISOString(),
        upstreamCommit,
        runFingerprint,
        runContract,
        dataset: {
            name: options.datasetName,
            sha256: options.datasetSha256,
            questionCount: options.questions.length,
            selectedQuestionIds: options.questions.map((question) => question.question_id),
            selectionStrategy: options.selectionStrategy,
        },
        sprout: {
            agentName: options.config.sprout.agentName,
            provider: options.config.sprout.provider,
            runtimeMode: options.config.sprout.runtimeMode,
            credentialKind: options.config.sprout.credentialKind,
            serverMode: options.config.server.mode,
            formationMode: 'auto',
            formationSourceAgentName: FORMATION_SOURCE_AGENT,
            models: options.models,
            modelContractFingerprint: modelContractFingerprint(options.models),
            retrieval: LONGMEM_RETRIEVAL_CONTRACT,
            consolidationInactivityMs: LONGMEM_CONSOLIDATION_INACTIVITY_MS,
            image: options.config.server.image,
            imageId: options.runtimeImageId,
            judgeBundleSha256: options.judgeBundleSha256,
            subjectAdapterSha256: options.subjectAdapterSha256,
        },
        totals: {
            completed: orderedResults.filter((result) => result.error === null).length,
            failed: orderedResults.filter((result) => result.error !== null).length,
            tokens: totals,
            formationTokens,
            formation: {
                sourceSessionsProcessed: orderedResults.reduce(
                    (total, result) => total + result.sessionsCompleted,
                    0,
                ),
                sourceMessagesProcessed: orderedResults.reduce(
                    (total, result) => total + result.formationTurns.reduce(
                        (turnTotal, turn) => turnTotal + turn.messages.length,
                        0,
                    ),
                    0,
                ),
                turnsProcessed: orderedResults.reduce(
                    (total, result) => total + result.formationTurns.length,
                    0,
                ),
                jobsCompleted: orderedResults.reduce(
                    (total, result) => total + result.formationJobs.filter(
                        (job) => job.status === 'completed',
                    ).length,
                    0,
                ),
                jobsFailed: orderedResults.reduce(
                    (total, result) => total + result.formationJobs.filter(
                        (job) => job.status === 'failed',
                    ).length,
                    0,
                ),
                jobsSkipped: orderedResults.reduce(
                    (total, result) => total + result.formationJobs.filter(
                        (job) => job.status === 'skipped',
                    ).length,
                    0,
                ),
                modelCalls: orderedResults.reduce(
                    (total, result) => total + allFormationPhases(result).reduce(
                        (phaseTotal, phase) => phaseTotal + phase.modelCallCount,
                        0,
                    ),
                    0,
                ),
                modelCallCountIncompleteReports: orderedResults.reduce(
                    (total, result) => total + allFormationPhases(result).filter(
                        (phase) => !phase.modelCallCountComplete,
                    ).length,
                    0,
                ),
                localRepairs: orderedResults.reduce(
                    (total, result) => total + allFormationPhases(result).reduce(
                        (phaseTotal, phase) => phaseTotal + phase.repairCount,
                        0,
                    ),
                    0,
                ),
                candidatesExtracted: orderedResults.reduce(
                    (total, result) => total + result.formationJobs.reduce(
                        (jobTotal, job) => jobTotal + job.extractedCandidates,
                        0,
                    ) + (result.consolidation?.jobs.reduce(
                        (jobTotal, job) => jobTotal + job.candidates.length,
                        0,
                    ) ?? 0),
                    0,
                ),
                graphEntriesPublished: orderedResults.reduce(
                    (total, result) => total + result.formationJobs.reduce(
                        (jobTotal, job) => jobTotal + job.publishedGraphEntries,
                        0,
                    ) + (result.consolidation?.jobs.reduce(
                        (jobTotal, job) => jobTotal + (job.publishedEntryCount ?? 0),
                        0,
                    ) ?? 0),
                    0,
                ),
                preAnswerMemoryEntries: orderedResults.reduce(
                    (total, result) => total + result.memoryEntries.length,
                    0,
                ),
                preAnswerFactEntries: orderedResults.reduce(
                    (total, result) => total + countClaimEntries(result.memoryEntries),
                    0,
                ),
                finalMemoryEntries: orderedResults.reduce(
                    (total, result) => total + result.postAnswerMemoryEntries.length,
                    0,
                ),
                finalFactEntries: orderedResults.reduce(
                    (total, result) => total + countClaimEntries(result.postAnswerMemoryEntries),
                    0,
                ),
            },
            consolidation: {
                conversationsExpected: orderedResults.reduce(
                    (total, result) => total + (result.consolidation?.expectedConversations ?? 0),
                    0,
                ),
                jobsCompleted: orderedResults.reduce(
                    (total, result) => total + (result.consolidation?.jobs.filter(
                        (job) => job.status === 'completed',
                    ).length ?? 0),
                    0,
                ),
                jobsFailed: orderedResults.reduce(
                    (total, result) => total + (result.consolidation?.jobs.filter(
                        (job) => job.status === 'failed',
                    ).length ?? 0),
                    0,
                ),
                graphEntriesPublished: orderedResults.reduce(
                    (total, result) => total + (result.consolidation?.jobs.reduce(
                        (jobTotal, job) => jobTotal + (job.publishedEntryCount ?? 0),
                        0,
                    ) ?? 0),
                    0,
                ),
            },
            memoryContract: summarizeMemoryContract(orderedResults),
            memoryPreparation: summarizeMemoryPreparation(orderedResults),
        },
        results: orderedResults,
    };
    store.finalize(manifest);
    return manifest;
}

async function runQuestion(
    question: LongMemEvalQuestion,
    runId: string,
    config: BenchmarkConfig,
    client: SproutClient,
    formationMonitor: FormationJobWaiter,
    runFingerprint: string,
    models: ModelBindings,
    signal?: AbortSignal,
): Promise<QuestionResult> {
    const startedAt = Date.now();
    const principal = principalFor(runId, question.question_id);
    const tokens = emptyTokenTotals();
    const formationMetricTokens = emptyTokenTotals();
    const runIds: number[] = [];
    const warnings: string[] = [];
    const memoryToolCalls: Record<string, number> = {};
    const agentToolCalls: AgentToolCall[] = [];
    const memoryPreparations: AgentMemoryPreparation[] = [];
    const formationJobs: FormationJobTelemetry[] = [];
    const formationTurns: FormationTurnTelemetry[] = [];
    const observedFormationPhases = new Set<string>();
    let consolidation: ConsolidationTelemetry | null = null;
    let memoryEntries: EvalMemoryEntry[] = [];
    let postAnswerMemoryEntries: EvalMemoryEntry[] = [];
    let answerMemoryChanges: MemoryEntryChange[] = [];
    let answerMemoryContract: AnswerMemoryContract = {
        preparation: 'not_run',
        anchoredRecall: 'not_run',
        issues: [],
    };
    let attemptedHypothesis: string | null = null;
    let sessionsCompleted = 0;
    try {
        throwIfAborted(signal);
        if (config.sprout.runtimeMode !== 'configured') {
            throw new Error('Role-preserving conversation replay requires configured runtime');
        }
        await client.provisionConversationAuthors({
            authors: [{
                userId: principal.userId,
                teamId: principal.teamId,
                displayName: 'LongMemEval participant',
                timezone: null,
                admin: false,
                identities: [{
                    provider: 'slack',
                    externalId: syntheticSlackUserId(principal.userId),
                }],
            }],
        });
        throwIfAborted(signal);
        const replayTurns = buildReplayTurns(question);
        const continuationBySession = new Map<number, string>();
        for (const [index, turn] of replayTurns.entries()) {
            throwIfAborted(signal);
            await captureFormationTokenWindow({
                client,
                totals: formationMetricTokens,
                warnings,
                label: `source turn ${turn.turnId}`,
                signal,
                operation: async () => {
                    const response = await client.replayTurn({
                        agentName: FORMATION_SOURCE_AGENT,
                        sourceType: 'longmemeval',
                        provider: config.sprout.provider,
                        runtimeMode: 'configured',
                        credentialKind: config.sprout.credentialKind,
                        principal,
                        sessionKey: turn.sessionKey,
                        sourceSessionId: turn.sourceSessionId,
                        turnId: turn.turnId,
                        completion: {mode: turn.completionMode},
                        channel: turn.channel,
                        sourceContinuationId: continuationBySession.get(turn.processedSessionIndex) ?? null,
                        messages: turn.messages.map((message) => ({
                            messageId: message.messageId,
                            role: message.role,
                            content: message.content,
                            observedAt: message.observedAt,
                            sessionNumber: message.processedSessionIndex + 1,
                            messageNumber: message.messageIndex + 1,
                        })),
                    });
                    throwIfAborted(signal);
                    if (response.completion.mode !== turn.completionMode) {
                        throw new Error(
                            `Replay completion mode mismatch for ${turn.turnId}: `
                            + `${response.completion.mode} != ${turn.completionMode}`,
                        );
                    }
                    const importedAssistant = turn.messages.at(-1);
                    if (
                        turn.completionMode === 'importedAssistant'
                        && (
                            importedAssistant?.role !== 'assistant'
                            || response.result !== importedAssistant.content
                        )
                    ) {
                        throw new Error(
                            `Replay response did not preserve imported assistant text for ${turn.turnId}`,
                        );
                    }
                    if (turn.completionMode === 'generateAssistant') {
                        addTokenUsage(tokens, response.tokenUsage);
                    }
                    continuationBySession.set(turn.processedSessionIndex, response.continuationId);
                    runIds.push(response.runId);
                    const sourcePreparation: AgentMemoryPreparation = {
                        ...response.memoryPreparation,
                        runId: response.runId,
                        phase: 'source_turn',
                        sessionIndex: turn.processedSessionIndex,
                        turnId: turn.turnId,
                    };
                    memoryPreparations.push(sourcePreparation);
                    const trace = await completedTrace(client, response.runId);
                    throwIfAborted(signal);
                    assertRunModelBinding({role: 'answer', trace, expected: models.answer});
                    collectToolCalls({
                        trace,
                        phase: 'source_turn',
                        sessionIndex: turn.processedSessionIndex,
                        memoryToolCalls,
                        agentToolCalls,
                    });
                    const formationJob = await formationMonitor.waitForCompletion(
                        response.runId,
                        config.server.requestTimeoutMs,
                    );
                    throwIfAborted(signal);
                    recordMissingFormationPhaseUsage({
                        formation: formationJob,
                        observed: observedFormationPhases,
                        warnings,
                    });
                    formationJobs.push(formationJob);
                    const captureTurn = (nextMemoryEntries: EvalMemoryEntry[]): void => {
                        const memoryChanges = diffMemoryEntries(memoryEntries, nextMemoryEntries);
                        memoryEntries = nextMemoryEntries;
                        formationTurns.push({
                            turnId: turn.turnId,
                            sourceSessionId: turn.sourceSessionId,
                            datasetSessionIndex: turn.datasetSessionIndex,
                            processedSessionIndex: turn.processedSessionIndex,
                            turnIndex: turn.turnIndex,
                            runId: response.runId,
                            continuationId: response.continuationId,
                            observedAt: turn.observedAt,
                            messages: turn.messages,
                            generatedAssistant: turn.completionMode === 'generateAssistant'
                                ? {content: response.result, tokenUsage: response.tokenUsage}
                                : null,
                            memoryPreparation: response.memoryPreparation,
                            formationJob,
                            memoryChanges,
                            memoryEntryCountAfter: memoryEntries.length,
                        });
                    };
                    if (formationJob.status === 'failed') {
                        captureTurn(await memoryEntriesAfterFormationFailure({
                            client,
                            principal,
                            agentName: config.sprout.agentName,
                            current: memoryEntries,
                            warnings,
                            label: `source run ${String(response.runId)}`,
                            signal,
                        }));
                        throw formationJobFailure(formationJob);
                    }
                    try {
                        assertFormationModelBindings({formation: formationJob, expected: models});
                        const nextMemoryEntries = await client.memoryEntries({
                            principal,
                            agentName: config.sprout.agentName,
                        });
                        throwIfAborted(signal);
                        captureTurn(nextMemoryEntries);
                    } catch (error) {
                        throwIfAborted(signal);
                        captureTurn(await memoryEntriesAfterFormationFailure({
                            client,
                            principal,
                            agentName: config.sprout.agentName,
                            current: memoryEntries,
                            warnings,
                            label: `source run ${String(response.runId)}`,
                            signal,
                        }));
                        throw error;
                    }
                    const next = replayTurns[index + 1];
                    if (
                        next === undefined
                        || next.processedSessionIndex !== turn.processedSessionIndex
                    ) {
                        sessionsCompleted += 1;
                    }
                },
            });
        }
        const expectedConversations = expectedConsolidationConversations(formationTurns);
        throwIfAborted(signal);
        await captureFormationTokenWindow({
            client,
            totals: formationMetricTokens,
            warnings,
            label: 'consolidation drain',
            signal,
            operation: async () => {
                const consolidationResponse = await client.drainFormation({
                    teamId: principal.teamId,
                    passes: ['consolidation', 'formation'],
                    now: new Date(
                        Date.now()
                        + LONGMEM_CONSOLIDATION_INACTIVITY_MS
                        + CONSOLIDATION_CLOCK_SAFETY_MS,
                    ).toISOString(),
                    timeoutMs: config.server.requestTimeoutMs,
                });
                throwIfAborted(signal);
                consolidation = {
                    ...consolidationResponse,
                    drainJobs: consolidationResponse.jobs,
                    jobs: [],
                    expectedConversations: expectedConversations.length,
                    memoryChanges: [],
                    memoryEntryCountAfter: memoryEntries.length,
                };
                const consolidationJobs: ConsolidationJobTelemetry[] = [];
                let exactAuditFailure: Error | null = null;
                for (const summary of consolidationResponse.jobs) {
                    try {
                        const response = await client.formationJob(summary.jobId);
                        throwIfAborted(signal);
                        const job = requireConsolidationJob(response, summary.jobId);
                        consolidationJobs.push(job);
                        consolidation = {
                            ...consolidation,
                            jobs: [...consolidationJobs],
                        };
                        recordIncompleteConsolidationPhaseUsage({
                            job,
                            observed: observedFormationPhases,
                            warnings,
                        });
                    } catch (error) {
                        throwIfAborted(signal);
                        exactAuditFailure ??= new Error(
                            `Exact consolidation audit unavailable for ${summary.jobId}: `
                            + errorMessage(error),
                        );
                    }
                }
                const hasFailedFormation = consolidationJobs.some((job) => job.status === 'failed');
                const drainReportedFailure = consolidationResponse.formation?.failed !== 0
                    || consolidationResponse.jobs.some((job) => job.status === 'failed');
                const consolidatedMemoryEntries = exactAuditFailure !== null
                    || hasFailedFormation
                    || drainReportedFailure
                    ? await memoryEntriesAfterFormationFailure({
                        client,
                        principal,
                        agentName: config.sprout.agentName,
                        current: memoryEntries,
                        warnings,
                        label: 'consolidation',
                        signal,
                    })
                    : await client.memoryEntries({
                        principal,
                        agentName: config.sprout.agentName,
                    });
                throwIfAborted(signal);
                consolidation = {
                    ...consolidationResponse,
                    drainJobs: consolidationResponse.jobs,
                    jobs: consolidationJobs,
                    expectedConversations: expectedConversations.length,
                    memoryChanges: diffMemoryEntries(memoryEntries, consolidatedMemoryEntries),
                    memoryEntryCountAfter: consolidatedMemoryEntries.length,
                };
                memoryEntries = consolidatedMemoryEntries;
                if (exactAuditFailure !== null) throw exactAuditFailure;
                assertConsolidationDrain(consolidation, expectedConversations, models);
                for (const job of consolidationJobs) {
                    if (job.status === 'failed') throw consolidationJobFailure(job);
                }
            },
        });
        throwIfAborted(signal);
        await captureFormationTokenWindow({
            client,
            totals: formationMetricTokens,
            warnings,
            label: 'answer formation',
            signal,
            operation: async () => {
                const answerResponse = await client.run({
                    ...config.sprout,
                    prompt: buildQuestionPrompt(question),
                    observedAt: requireQuestionDate(question),
                    principal,
                    sessionKey: `s${question.haystack_sessions.length}`,
                });
                throwIfAborted(signal);
                addTokenUsage(tokens, answerResponse.tokenUsage);
                if (answerResponse.runId === null) {
                    throw new Error('question returned no persisted run id');
                }
                runIds.push(answerResponse.runId);
                const answerPreparation = answerResponse.memoryPreparation;
                if (answerPreparation === undefined) {
                    answerMemoryContract = addMemoryContractIssue(
                        answerMemoryContract,
                        'preparation',
                        `run ${answerResponse.runId} returned no memory preparation telemetry`,
                    );
                    throw new Error(
                        `Answer run ${answerResponse.runId} returned no memory preparation audit`,
                    );
                } else {
                    memoryPreparations.push({
                        ...answerPreparation,
                        runId: answerResponse.runId,
                        phase: 'answer',
                        sessionIndex: null,
                        turnId: null,
                    });
                    try {
                        assertAnswerPreparation(answerResponse);
                        answerMemoryContract = {...answerMemoryContract, preparation: 'passed'};
                    } catch (error) {
                        answerMemoryContract = addMemoryContractIssue(
                            answerMemoryContract,
                            'preparation',
                            errorMessage(error),
                        );
                    }
                }
                const answerTrace = await completedTrace(client, answerResponse.runId);
                throwIfAborted(signal);
                assertRunModelBinding({role: 'answer', trace: answerTrace, expected: models.answer});
                collectToolCalls({
                    trace: answerTrace,
                    phase: 'answer',
                    sessionIndex: null,
                    memoryToolCalls,
                    agentToolCalls,
                });
                if (answerPreparation === undefined) {
                    answerMemoryContract = addMemoryContractIssue(
                        answerMemoryContract,
                        'anchoredRecall',
                        'Anchored recall could not be checked without preparation telemetry',
                    );
                } else {
                    try {
                        assertAnswerRecallUsesAnchoredProjection(answerTrace, answerPreparation, {
                            requireAnchoredRecall: questionStratum(question) !== 'abstention',
                        });
                        answerMemoryContract = {...answerMemoryContract, anchoredRecall: 'passed'};
                    } catch (error) {
                        answerMemoryContract = addMemoryContractIssue(
                            answerMemoryContract,
                            'anchoredRecall',
                            errorMessage(error),
                        );
                    }
                }
                warnings.push(...answerMemoryContract.issues.map(
                    (issue) => `memory_contract: ${issue}`,
                ));
                const answerText = answerResponse.result.trim();
                if (answerText.length === 0) throw new Error('Sprout returned an empty hypothesis');
                attemptedHypothesis = boundedText(
                    answerText,
                    MAX_ATTEMPTED_HYPOTHESIS_LENGTH,
                );
                if (answerText.length > MAX_ATTEMPTED_HYPOTHESIS_LENGTH) {
                    throw new Error(
                        `Sprout hypothesis exceeds ${String(MAX_ATTEMPTED_HYPOTHESIS_LENGTH)} characters`,
                    );
                }
                const answerFormationJob = await formationMonitor.waitForCompletion(
                    answerResponse.runId,
                    config.server.requestTimeoutMs,
                );
                throwIfAborted(signal);
                recordMissingFormationPhaseUsage({
                    formation: answerFormationJob,
                    observed: observedFormationPhases,
                    warnings,
                });
                formationJobs.push(answerFormationJob);
                if (answerFormationJob.status === 'failed') {
                    postAnswerMemoryEntries = await memoryEntriesAfterFormationFailure({
                        client,
                        principal,
                        agentName: config.sprout.agentName,
                        current: memoryEntries,
                        warnings,
                        label: `answer run ${String(answerResponse.runId)}`,
                        signal,
                    });
                    answerMemoryChanges = diffMemoryEntries(
                        memoryEntries,
                        postAnswerMemoryEntries,
                    );
                    throw formationJobFailure(answerFormationJob);
                }
                try {
                    assertFormationModelBindings({formation: answerFormationJob, expected: models});
                    postAnswerMemoryEntries = await client.memoryEntries({
                        principal,
                        agentName: config.sprout.agentName,
                    });
                    throwIfAborted(signal);
                    answerMemoryChanges = diffMemoryEntries(memoryEntries, postAnswerMemoryEntries);
                } catch (error) {
                    throwIfAborted(signal);
                    postAnswerMemoryEntries = await memoryEntriesAfterFormationFailure({
                        client,
                        principal,
                        agentName: config.sprout.agentName,
                        current: memoryEntries,
                        warnings,
                        label: `answer run ${String(answerResponse.runId)}`,
                        signal,
                    });
                    answerMemoryChanges = diffMemoryEntries(
                        memoryEntries,
                        postAnswerMemoryEntries,
                    );
                    throw error;
                }
            },
        });
        const durableFormationTokens = formationTokenTotalsFromAudit({
            formationJobs,
            consolidation,
        });
        recordFormationTokenMetricCrossCheck({
            durable: durableFormationTokens,
            metric: formationMetricTokens,
            isolated: config.run.concurrency === 1,
            warnings,
        });
        return resultFor(question, {
            runFingerprint,
            hypothesis: attemptedHypothesis,
            attemptedHypothesis: null,
            sessionsCompleted,
            runIds,
            memoryToolCalls,
            agentToolCalls,
            memoryPreparations,
            formationJobs,
            formationTurns,
            consolidation,
            answerMemoryContract,
            memoryEntries,
            postAnswerMemoryEntries,
            answerMemoryChanges,
            tokens,
            formationTokens: durableFormationTokens,
            warnings,
            error: null,
            durationMs: Date.now() - startedAt,
        });
    } catch (error) {
        throwIfAborted(signal);
        const durableFormationTokens = formationTokenTotalsFromAudit({
            formationJobs,
            consolidation,
        });
        return resultFor(question, {
            runFingerprint,
            hypothesis: null,
            attemptedHypothesis,
            sessionsCompleted,
            runIds,
            memoryToolCalls,
            agentToolCalls,
            memoryPreparations,
            formationJobs,
            formationTurns,
            consolidation,
            answerMemoryContract,
            memoryEntries,
            postAnswerMemoryEntries,
            answerMemoryChanges,
            tokens,
            formationTokens: failedFormationTokenTotals({
                durable: durableFormationTokens,
                metric: formationMetricTokens,
                isolated: config.run.concurrency === 1,
                warnings,
            }),
            warnings,
            error: errorMessage(error),
            durationMs: Date.now() - startedAt,
        });
    }
}

async function completedTrace(
    client: SproutClient,
    runId: number,
): Promise<EvalTrace> {
    const trace = await client.trace(runId);
    if (trace.run.status !== 'completed') {
        throw new Error(`persisted run ${runId} ended with status=${trace.run.status}`);
    }
    return trace;
}

function collectToolCalls(input: {
    trace: EvalTrace;
    phase: AgentToolCall['phase'];
    sessionIndex: number | null;
    memoryToolCalls: Record<string, number>;
    agentToolCalls: AgentToolCall[];
}): void {
    for (const [sequence, call] of input.trace.toolCalls.entries()) {
        input.agentToolCalls.push({
            runId: input.trace.run.id,
            phase: input.phase,
            sessionIndex: input.sessionIndex,
            sequence,
            agentName: call.agentName,
            toolName: call.toolName,
            status: call.status,
            errorType: call.errorType,
            durationMs: call.durationMs,
            params: call.params,
            response: call.response,
            createdAt: call.createdAt,
        });
        if (!call.toolName.startsWith('memory_')) continue;
        const key = `${call.toolName}:${call.status}`;
        input.memoryToolCalls[key] = (input.memoryToolCalls[key] ?? 0) + 1;
    }
}

export function assertAnswerPreparation(
    response: Readonly<{memoryPreparation?: MemoryPreparationTrace}>,
): MemoryPreparationTrace {
    const preparation = response.memoryPreparation;
    if (preparation === undefined || preparation.status !== 'completed') {
        throw new Error(
            `Answer memory preparation did not complete: ${preparation?.reason ?? 'not reported'}`,
        );
    }
    if (preparation.source !== 'currentMessage') {
        throw new Error(`Answer memory preparation used source=${preparation.source ?? 'none'}`);
    }
    const fields = new Set(preparation.fields);
    if (
        fields.size !== ANSWER_PREPARATION_FIELDS.size
        || [...ANSWER_PREPARATION_FIELDS].some((field) => !fields.has(field))
    ) {
        throw new Error(
            'Answer memory preparation must use exactly the preview fields '
            + 'title, name, term, and displayName',
        );
    }
    return preparation;
}

export function assertAnswerRecallUsesAnchoredProjection(
    trace: EvalTrace,
    preparation: MemoryPreparationTrace,
    options: Readonly<{requireAnchoredRecall?: boolean}> = {},
): void {
    const includedAnchors = new Set(
        preparation.hits
            .filter((hit) => hit.included)
            .map((hit) => memoryAnchorKey(hit.entity, hit.id)),
    );
    if (includedAnchors.size !== preparation.includedCount) {
        throw new Error('Answer memory preparation reported inconsistent included-hit telemetry');
    }
    const discoverableAnchors = new Set(includedAnchors);
    let successfulPreparedAnchors = 0;
    let successfulAnchoredCalls = 0;
    let successfulDiscoveryCalls = 0;
    for (const call of trace.toolCalls.filter((item) => item.toolName === 'memory_recall')) {
        if (!isRecord(call.params)) {
            throw new Error('Answer memory_recall params are unavailable in the eval raw trace');
        }
        if ('query' in call.params) {
            if (call.status !== 'success') continue;
            successfulDiscoveryCalls += 1;
            if (successfulDiscoveryCalls > 1) {
                throw new Error('Answer used more than one query-based memory discovery recall');
            }
            if (
                typeof call.params.query !== 'string'
                || call.params.query.trim().length === 0
                || !Array.isArray(call.params.entities)
                || call.params.entities.length === 0
                || call.params.entities.some((entity) => (
                    typeof entity !== 'string' || entity.trim().length === 0
                ))
            ) {
                throw new Error('Answer discovery memory_recall must use a narrow query and explicit entities');
            }
            if (
                !Array.isArray(call.params.fields)
                || call.params.fields.length === 0
                || call.params.fields.some((field) => (
                    typeof field !== 'string' || !ANSWER_DISCOVERY_FIELDS.has(field)
                ))
            ) {
                throw new Error('Answer discovery memory_recall may request only short preview fields');
            }
            if (!isRecord(call.response) || !Array.isArray(call.response.hits)) {
                throw new Error('Answer discovery memory_recall response is unavailable in the eval raw trace');
            }
            for (const hit of call.response.hits) {
                if (
                    isRecord(hit)
                    && typeof hit.entity === 'string'
                    && typeof hit.id === 'string'
                ) {
                    discoverableAnchors.add(memoryAnchorKey(hit.entity, hit.id));
                }
            }
            continue;
        }
        if (call.status !== 'success') continue;
        const anchor = call.params.anchor;
        if (
            !isRecord(anchor)
            || typeof anchor.entity !== 'string'
            || anchor.entity.length === 0
            || typeof anchor.id !== 'string'
            || anchor.id.length === 0
        ) {
            throw new Error('Answer memory_recall must use an exact anchor from automatic preparation');
        }
        const anchorKey = memoryAnchorKey(anchor.entity, anchor.id);
        if (!discoverableAnchors.has(anchorKey)) {
            throw new Error(
                `Answer memory_recall anchor ${anchor.entity}/${anchor.id} was not injected `
                + 'by automatic preparation or returned by the single discovery recall',
            );
        }
        if (
            !Array.isArray(call.params.fields)
            || call.params.fields.length === 0
            || call.params.fields.some((field) => typeof field !== 'string' || field.trim().length === 0)
        ) {
            throw new Error('Answer anchored memory_recall must select explicit detail fields');
        }
        successfulAnchoredCalls += 1;
        if (includedAnchors.has(anchorKey)) successfulPreparedAnchors += 1;
    }
    if (options.requireAnchoredRecall !== false && successfulAnchoredCalls === 0) {
        throw new Error('Answer used no successful anchored memory_recall');
    }
    if (
        options.requireAnchoredRecall !== false
        && includedAnchors.size > 0
        && successfulPreparedAnchors === 0
    ) {
        throw new Error(
            'Answer automatic preparation injected memory previews but no anchored memory_recall succeeded',
        );
    }
}

function memoryAnchorKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}

function countClaimEntries(entries: readonly EvalMemoryEntry[]): number {
    return entries.filter((entry) => entry.system.claimAttribute !== null).length;
}

async function captureFormationTokenWindow<T>(input: Readonly<{
    client: SproutClient;
    totals: TokenTotals;
    warnings: string[];
    label: string;
    signal?: AbortSignal;
    operation: () => Promise<T>;
}>): Promise<T> {
    let metricsBefore: Awaited<ReturnType<SproutClient['tokenMetrics']>> | null = null;
    let windowIncomplete = false;
    const markIncomplete = (reason: string): void => {
        if (windowIncomplete) return;
        windowIncomplete = true;
        input.totals.incompleteReports += 1;
        input.warnings.push(`formation_tokens: ${input.label}: ${reason}`);
    };
    try {
        metricsBefore = await input.client.tokenMetrics();
    } catch {
        markIncomplete('before snapshot unavailable');
    }
    throwIfAborted(input.signal);

    let operationCompleted = false;
    try {
        const result = await input.operation();
        operationCompleted = true;
        return result;
    } finally {
        let metricsAfter: Awaited<ReturnType<SproutClient['tokenMetrics']>> | null = null;
        if (input.signal?.aborted === true) {
            markIncomplete('after snapshot skipped because the run was interrupted');
        } else {
            try {
                metricsAfter = await input.client.tokenMetrics();
            } catch {
                markIncomplete('after snapshot unavailable');
            }
        }
        if (metricsBefore !== null && metricsAfter !== null) {
            const usage = formationUsageDelta(metricsBefore, metricsAfter);
            if (usage === null) {
                markIncomplete('counter reset made the delta unavailable');
            } else {
                addTokenUsage(input.totals, usage);
                input.totals.incompleteReports += usage.incompleteReports;
                if (
                    !operationCompleted
                    && usage.incompleteReports === 0
                    && !windowIncomplete
                    && usage.inputTokens === 0
                    && usage.cachedInputTokens === 0
                    && usage.outputTokens === 0
                ) {
                    markIncomplete('failed operation exposed no attributable token delta');
                }
            }
        }
    }
}

function recordMissingFormationPhaseUsage(input: Readonly<{
    formation: FormationJobTelemetry;
    observed: Set<string>;
    warnings: string[];
}>): void {
    if (input.formation.status === 'skipped') return;
    for (const [index, phase] of (input.formation.phases ?? []).entries()) {
        const key = `${String(input.formation.sourceRunId)}:${String(index)}`;
        if (input.observed.has(key)) continue;
        input.observed.add(key);
        if (phase.tokenUsageComplete) continue;
        input.warnings.push(
            `formation_tokens: source run ${String(input.formation.sourceRunId)} `
            + `${phase.phase} phase reported incomplete provider token usage`,
        );
    }
}

function recordIncompleteConsolidationPhaseUsage(input: Readonly<{
    job: ConsolidationJobTelemetry;
    observed: Set<string>;
    warnings: string[];
}>): void {
    for (const [index, phase] of input.job.phases.entries()) {
        const key = `${input.job.jobId}:${String(index)}`;
        if (input.observed.has(key)) continue;
        input.observed.add(key);
        if (phase.tokenUsageComplete) continue;
        input.warnings.push(
            `formation_tokens: consolidation job ${input.job.jobId} attempt `
            + `${String(phase.attempt)} ${phase.phase} phase reported incomplete provider token usage`,
        );
    }
}

function formationUsageDelta(
    before: TokenTotals,
    after: TokenTotals,
): TokenTotals | null {
    const usage = {
        inputTokens: Math.round(after.inputTokens - before.inputTokens),
        cachedInputTokens: Math.round(after.cachedInputTokens - before.cachedInputTokens),
        outputTokens: Math.round(after.outputTokens - before.outputTokens),
        incompleteReports: Math.round(after.incompleteReports - before.incompleteReports),
    };
    if (Object.values(usage).some((value) => value < 0)) return null;
    return usage;
}

function recordFormationTokenMetricCrossCheck(input: Readonly<{
    durable: TokenTotals;
    metric: TokenTotals;
    isolated: boolean;
    warnings: string[];
}>): void {
    if (!input.isolated) return;
    if (input.metric.incompleteReports > 0) {
        input.warnings.push(
            'formation_tokens: isolated Prometheus window reported '
            + `${String(input.metric.incompleteReports)} incomplete usage report(s); `
            + 'durable phase totals remain authoritative',
        );
    }
    if (
        input.durable.incompleteReports > 0
        || input.metric.incompleteReports > 0
        || sameTokenCounts(input.durable, input.metric)
    ) return;
    input.warnings.push(
        'formation_tokens: exact durable phase totals differ from the isolated Prometheus window; '
        + `durable=${formatTokenCounts(input.durable)} metric=${formatTokenCounts(input.metric)}`,
    );
}

function failedFormationTokenTotals(input: Readonly<{
    durable: TokenTotals;
    metric: TokenTotals;
    isolated: boolean;
    warnings: string[];
}>): TokenTotals {
    if (!input.isolated) {
        const metricObserved = input.metric.inputTokens > 0
            || input.metric.cachedInputTokens > 0
            || input.metric.outputTokens > 0
            || input.metric.incompleteReports > 0;
        if (!metricObserved) return {...input.durable};
        input.warnings.push(
            'formation_tokens: global Prometheus fallback is not attributable with concurrent questions',
        );
        return {
            ...input.durable,
            incompleteReports: Math.max(input.durable.incompleteReports, 1),
        };
    }
    const differs = !sameTokenCounts(input.durable, input.metric);
    if (differs) {
        input.warnings.push(
            'formation_tokens: failed question retained an isolated Prometheus lower bound where '
            + `durable audit was partial; durable=${formatTokenCounts(input.durable)} `
            + `metric=${formatTokenCounts(input.metric)}`,
        );
    }
    return {
        inputTokens: Math.max(input.durable.inputTokens, input.metric.inputTokens),
        cachedInputTokens: Math.max(
            input.durable.cachedInputTokens,
            input.metric.cachedInputTokens,
        ),
        outputTokens: Math.max(input.durable.outputTokens, input.metric.outputTokens),
        incompleteReports: Math.max(
            input.durable.incompleteReports,
            input.metric.incompleteReports,
            differs ? 1 : 0,
        ),
    };
}

function sameTokenCounts(left: TokenTotals, right: TokenTotals): boolean {
    return left.inputTokens === right.inputTokens
        && left.cachedInputTokens === right.cachedInputTokens
        && left.outputTokens === right.outputTokens;
}

function formatTokenCounts(value: TokenTotals): string {
    return `${String(value.inputTokens)}/${String(value.cachedInputTokens)}`
        + `/${String(value.outputTokens)}`;
}

function resultFor(
    question: LongMemEvalQuestion,
    fields: {
        runFingerprint: string;
        hypothesis: string | null;
        attemptedHypothesis: string | null;
        sessionsCompleted: number;
        runIds: number[];
        memoryToolCalls: Record<string, number>;
        agentToolCalls: AgentToolCall[];
        memoryPreparations: AgentMemoryPreparation[];
        formationJobs: FormationJobTelemetry[];
        formationTurns: FormationTurnTelemetry[];
        consolidation: ConsolidationTelemetry | null;
        answerMemoryContract: AnswerMemoryContract;
        memoryEntries: EvalMemoryEntry[];
        postAnswerMemoryEntries: EvalMemoryEntry[];
        answerMemoryChanges: MemoryEntryChange[];
        tokens: TokenTotals;
        formationTokens: TokenTotals;
        warnings: string[];
        error: string | null;
        durationMs: number;
    },
): QuestionResult {
    return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runFingerprint: fields.runFingerprint,
        questionId: question.question_id,
        questionType: question.question_type as QuestionType,
        referenceAnswer: question.answer,
        hypothesis: fields.hypothesis,
        attemptedHypothesis: fields.attemptedHypothesis,
        sessionsAttempted: question.haystack_sessions.length,
        sessionsCompleted: fields.sessionsCompleted,
        runIds: fields.runIds,
        memoryToolCalls: fields.memoryToolCalls,
        agentToolCalls: fields.agentToolCalls,
        memoryPreparations: fields.memoryPreparations,
        formationJobs: fields.formationJobs,
        formationTurns: fields.formationTurns,
        consolidation: fields.consolidation,
        answerMemoryContract: fields.answerMemoryContract,
        memoryEntries: fields.memoryEntries,
        postAnswerMemoryEntries: fields.postAnswerMemoryEntries,
        answerMemoryChanges: fields.answerMemoryChanges,
        tokens: fields.tokens,
        formationTokens: fields.formationTokens,
        warnings: fields.warnings,
        error: fields.error,
        durationMs: fields.durationMs,
    };
}

function diffMemoryEntries(
    before: readonly EvalMemoryEntry[],
    after: readonly EvalMemoryEntry[],
): MemoryEntryChange[] {
    const beforeByKey = new Map(before.map((entry) => [memoryEntryKey(entry), entry]));
    const afterByKey = new Map(after.map((entry) => [memoryEntryKey(entry), entry]));
    const changes: MemoryEntryChange[] = [];
    for (const entry of after) {
        const previous = beforeByKey.get(memoryEntryKey(entry));
        if (previous === undefined) {
            changes.push({action: 'created', entry, previous: null});
            continue;
        }
        if (
            JSON.stringify(comparableMemoryEntry(previous))
            !== JSON.stringify(comparableMemoryEntry(entry))
        ) {
            changes.push({action: 'updated', entry, previous});
        }
    }
    for (const entry of before) {
        if (!afterByKey.has(memoryEntryKey(entry))) {
            changes.push({action: 'removed', entry, previous: entry});
        }
    }
    return changes;
}

async function memoryEntriesAfterFormationFailure(input: Readonly<{
    client: SproutClient;
    principal: {userId: string; teamId: string};
    agentName: string;
    current: EvalMemoryEntry[];
    warnings: string[];
    label: string;
    signal?: AbortSignal;
}>): Promise<EvalMemoryEntry[]> {
    try {
        const entries = await input.client.memoryEntries({
            principal: input.principal,
            agentName: input.agentName,
        });
        throwIfAborted(input.signal);
        return entries;
    } catch (error) {
        throwIfAborted(input.signal);
        input.warnings.push(
            `${input.label} terminal memory snapshot unavailable: ${errorMessage(error)}`,
        );
        return input.current;
    }
}

function memoryEntryKey(entry: EvalMemoryEntry): string {
    return `${entry.entity}\u0000${entry.id}`;
}

function comparableMemoryEntry(entry: EvalMemoryEntry): Record<string, unknown> {
    const system = {...entry.system};
    delete system.lastAccessedAt;
    delete system.accessCount;
    return {
        entity: entry.entity,
        id: entry.id,
        system,
        data: entry.data,
        createdAt: entry.createdAt,
    };
}

type ExpectedConsolidationConversation = Readonly<{
    sourceRunId: number;
    conversationKey: string;
    sourceTurnJobIds: readonly string[];
}>;

function expectedConsolidationConversations(
    turns: readonly FormationTurnTelemetry[],
): ExpectedConsolidationConversation[] {
    const completedBySession = new Map<number, FormationTurnTelemetry[]>();
    for (const turn of turns) {
        if (turn.formationJob.status !== 'completed') continue;
        const existing = completedBySession.get(turn.processedSessionIndex) ?? [];
        existing.push(turn);
        completedBySession.set(turn.processedSessionIndex, existing);
    }
    return [...completedBySession.values()]
        .filter((sessionTurns) => sessionTurns.length >= 2)
        .map((sessionTurns) => {
            const sourceRunId = sessionTurns.at(-1)?.runId;
            const conversationKeys = new Set(sessionTurns.map((turn) => (
                turn.formationJob.status === 'completed'
                    ? turn.formationJob.conversationKey
                    : null
            )));
            const conversationKey = conversationKeys.size === 1
                ? [...conversationKeys][0]
                : null;
            if (sourceRunId === undefined || conversationKey === null) {
                throw new Error('Eligible source turns have no single durable conversation identity');
            }
            return {
                sourceRunId,
                conversationKey,
                sourceTurnJobIds: sessionTurns.map((turn) => (
                    turn.formationJob.status === 'completed' ? turn.formationJob.jobId : ''
                )),
            };
        })
        .sort((left, right) => left.sourceRunId - right.sourceRunId);
}

export function assertConsolidationDrain(
    response: ConsolidationTelemetry,
    expectedConversations: readonly ExpectedConsolidationConversation[],
    models: ModelBindings,
): void {
    if (response.consolidation === null || response.formation === null) {
        throw new Error('Consolidation drain did not execute both required passes');
    }
    if (response.jobsTruncated) {
        throw new Error('Consolidation job audit exceeded the eval response bound');
    }
    if (response.formation.failed > 0) {
        throw new Error(
            `Consolidation worker reported ${String(response.formation.failed)} failed attempts`,
        );
    }
    const actual = response.drainJobs.map((job) => ({
        sourceRunId: job.sourceRunId,
        conversationKey: job.conversationKey,
        sourceTurnJobIds: job.sourceTurnJobIds,
    })).sort((left, right) => left.sourceRunId - right.sourceRunId);
    const expected = [...expectedConversations]
        .sort((left, right) => left.sourceRunId - right.sourceRunId);
    if (canonicalJson(actual) !== canonicalJson(expected)) {
        throw new Error(
            `Consolidation jobs do not match eligible conversations: `
            + `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
        );
    }
    if (
        response.expectedConversations !== expected.length
        || response.consolidation.queued !== expected.length
        || response.formation.completed !== expected.length
        || response.drainJobs.length !== expected.length
        || response.jobs.length !== expected.length
    ) {
        throw new Error('Consolidation drain did not produce one complete audit per conversation');
    }
    const incomplete = response.drainJobs.filter((job) => job.status !== 'completed');
    if (incomplete.length > 0) {
        throw new Error(
            `Consolidation jobs did not complete: ${incomplete.map((job) => (
                `${job.jobId}:${job.status}`
            )).join(', ')}`,
        );
    }
    const summaryIds = response.drainJobs.map(({jobId}) => jobId).sort();
    const exactIds = response.jobs.map(({jobId}) => jobId).sort();
    if (canonicalJson(summaryIds) !== canonicalJson(exactIds)) {
        throw new Error('Consolidation drain summaries do not match exact job audits');
    }
    for (const summary of response.drainJobs) assertConsolidationModelBinding(summary, models);
    for (const job of response.jobs) {
        assertConsolidationModelBinding(job, models);
        if (
            job.status !== 'completed'
            || job.finishedAt === null
            || job.errorCode !== null
            || job.errorMessage !== null
            || !job.phaseAuditComplete
            || job.phasesTruncated
        ) {
            throw new Error(`Consolidation job ${job.jobId} has no exact completed audit`);
        }
        for (const phase of job.phases) {
            const expectedPhase = models[phase.phase];
            const expectedProvider = expectedPhase.provider === 'codex'
                ? 'openai'
                : expectedPhase.provider;
            if (phase.provider !== expectedProvider || phase.model !== expectedPhase.model) {
                throw new Error(
                    `Consolidation job ${job.jobId} ${phase.phase} phase model mismatch`,
                );
            }
        }
        const finalPair = latestCompletedFormationPhasePair(
            job.phases,
            job.attempts,
            'consolidation',
        );
        if (
            finalPair === null
            || finalPair.primary.model !== job.consolidationModel
            || finalPair.reconciliation.model !== job.reconcileModel
        ) {
            throw new Error(
                `Consolidation job ${job.jobId} has no ordered final consolidation/reconciliation audit`,
            );
        }
    }
}

function requireConsolidationJob(
    response: EvalFormationByJobResponse,
    expectedJobId: string,
): ConsolidationJobTelemetry {
    if (response.status === 'missing') {
        throw new Error(`Consolidation job ${expectedJobId} is missing from its exact audit endpoint`);
    }
    if (
        response.jobId !== expectedJobId
        || response.jobKind !== 'consolidation'
        || response.conversationKey === null
        || response.consolidationModel === null
        || response.admission !== null
    ) {
        throw new Error(`Formation endpoint returned a non-consolidation audit for ${expectedJobId}`);
    }
    return {
        ...response,
        jobKind: 'consolidation',
        conversationKey: response.conversationKey,
        consolidationModel: response.consolidationModel,
        admission: null,
    };
}

function consolidationJobFailure(job: ConsolidationJobTelemetry): Error {
    return new Error(
        `Consolidation job ${job.jobId} failed after ${String(job.attempts)} attempt(s): `
        + `${job.errorCode ?? 'unknown'} ${job.errorMessage ?? ''}`.trim(),
    );
}

function summarizeMemoryPreparation(results: readonly QuestionResult[]): BenchmarkManifest['totals']['memoryPreparation'] {
    const preparations = results.flatMap((result) => result.memoryPreparations);
    return {
        turns: preparations.length,
        completed: preparations.filter((item) => item.status === 'completed').length,
        failed: preparations.filter((item) => item.status === 'unavailable').length,
        hitsFound: preparations.reduce((total, item) => (
            total + item.hitCount + item.standingHitCount + item.projectionHitCount
        ), 0),
        hitsInjected: preparations.reduce((total, item) => (
            total + item.includedCount
            + item.standingIncludedCount
            + item.projectionIncludedCount
        ), 0),
        injectedBytes: preparations.reduce((total, item) => total + item.injectedBytes, 0),
    };
}

function allFormationPhases(result: QuestionResult): ReadonlyArray<{
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
}> {
    const phases: Array<{
        modelCallCount: number;
        modelCallCountComplete: boolean;
        repairCount: number;
    }> = [];
    for (const job of result.formationJobs) phases.push(...job.phases);
    for (const job of result.consolidation?.jobs ?? []) phases.push(...job.phases);
    return phases;
}

function summarizeMemoryContract(
    results: readonly QuestionResult[],
): BenchmarkManifest['totals']['memoryContract'] {
    const summary = {passed: 0, failed: 0, notRun: 0};
    for (const result of results) {
        if (
            result.answerMemoryContract.preparation === 'passed'
            && result.answerMemoryContract.anchoredRecall === 'passed'
        ) {
            summary.passed += 1;
        } else if (
            result.answerMemoryContract.preparation === 'not_run'
            && result.answerMemoryContract.anchoredRecall === 'not_run'
        ) {
            summary.notRun += 1;
        } else {
            summary.failed += 1;
        }
    }
    return summary;
}

function addMemoryContractIssue(
    contract: AnswerMemoryContract,
    field: 'preparation' | 'anchoredRecall',
    issue: string,
): AnswerMemoryContract {
    return {
        ...contract,
        [field]: 'failed',
        issues: [...contract.issues, issue],
    };
}

function errorMessage(error: unknown): string {
    return safeDiagnosticText(error);
}

function requireClient(client: SproutClient | null): SproutClient {
    if (client === null) throw new Error('Pending benchmark question has no Sprout client');
    return client;
}

function requireFormationJobs(
    jobs: FormationJobWaiter | null,
): FormationJobWaiter {
    if (jobs === null) throw new Error('Pending benchmark question has no formation monitor');
    return jobs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function principalFor(
    runId: string,
    questionId: string,
): {userId: string; teamId: string} {
    const digest = createHash('sha256').update(questionId).digest('hex').slice(0, 16);
    const namespace = `eval:longmemeval:${runId.slice(-12)}:${digest}`;
    return {userId: `${namespace}:user`, teamId: `${namespace}:team`};
}

function syntheticSlackUserId(principalUserId: string): string {
    const digest = createHash('sha256')
        .update(principalUserId, 'utf8')
        .digest('hex')
        .slice(0, 29);
    return `ULM${digest}`;
}

function requireQuestionDate(question: LongMemEvalQuestion): string {
    const normalized = normalizeBenchmarkDate(question.question_date);
    if (normalized === null) {
        throw new Error(`Invalid question date for ${question.question_id}: ${question.question_date}`);
    }
    return normalized;
}

function createRunId(): string {
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
    return `${stamp}-${randomUUID().slice(0, 8)}`;
}

export function createRunContract(input: {
    datasetName: DatasetName;
    datasetSha256: string;
    config: BenchmarkConfig;
    runtimeImageId: string;
    judgeBundleSha256: string;
    subjectAdapterSha256: string;
    campaignInputSha256?: string | null;
    upstreamCommit: string | null;
    selectedQuestionIds: string[];
    selectionStrategy: 'deterministic_stratified' | 'per_stratum';
    models: ModelBindings;
}): BenchmarkRunContract {
    return sealBenchmarkRunContract({
        version: 1,
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        kind: 'run',
        upstreamCommit: input.upstreamCommit,
        dataset: {
            name: input.datasetName,
            sha256: input.datasetSha256,
            selectedQuestionIds: input.selectedQuestionIds,
            selectionStrategy: input.selectionStrategy,
        },
        runtime: {
            serverMode: input.config.server.mode,
            image: input.config.server.image,
            imageId: input.runtimeImageId,
            judgeBundleSha256: input.judgeBundleSha256,
            requestTimeoutMs: input.config.server.requestTimeoutMs,
        },
        sprout: input.config.sprout,
        formation: {
            mode: 'auto',
            sourceAgentName: FORMATION_SOURCE_AGENT,
            consolidationInactivityMs: LONGMEM_CONSOLIDATION_INACTIVITY_MS,
        },
        models: input.models,
        modelContractFingerprint: modelContractFingerprint(input.models),
        retrieval: LONGMEM_RETRIEVAL_CONTRACT,
        subjectAdapter: {version: 1, sha256: input.subjectAdapterSha256},
        campaignInputSha256: input.campaignInputSha256 ?? null,
        campaignShards: null,
    });
}

export function createRunFingerprint(input: Parameters<typeof createRunContract>[0]): string {
    return createRunContract(input).fingerprint;
}

function readUpstreamCommit(): string | null {
    const result = spawnSync('git', ['-C', UPSTREAM_ROOT, 'rev-parse', 'HEAD'], {encoding: 'utf8'});
    return result.status === 0 ? result.stdout.trim() : null;
}
