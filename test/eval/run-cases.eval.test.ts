import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {useEvalContainer, type EvalFixture, type LlmCredential} from './helpers/fixture';
import {getEvalRuntimeMode} from './helpers/env';
import {
    expandMatrix,
    loadProjectEvalCases,
    readFilters,
    type EvalCell,
} from './runner/case-loader';
import type {EvalProvider} from './runner/case-schema';
import {createJudgeClient} from './runner/judge-client';
import {runTrialWithTransportDiagnostics} from './runner/transport-diagnostics';
import {createSerialEvalCellRunner, stopEvalFixtureOnAbort} from './runner/cell-lifecycle';
import {
    ReportCollector,
    acquireEvalFixtureWithReportFailure,
    buildCellResult,
    buildFixtureSetupFailureCellResult,
    formatCellFailure,
    formatSummary,
    resolveEvalArtifactsDir,
    writeCellCheckpoint,
    writeTrialCompletedCheckpoint,
    writeTrialStartedCheckpoint,
    writeReportArtifacts,
    type EvalCellResult,
    type EvalTrialResult,
} from './runner/report';
import {
    runAgentTrial,
    runDynamicWorkflowTrial,
    runWorkflowTrial,
    type TrialRunnerDeps,
} from './runner/trial-runner';

const CASES_DIR = path.resolve(__dirname, 'cases');
const WORKFLOW_CATALOG_ROOT = path.resolve('packages');
const ARTIFACTS_DIR = resolveEvalArtifactsDir(
    path.resolve(__dirname, '.artifacts'),
    process.env,
);

const filters = readFilters(process.env);
const evalCases = loadProjectEvalCases({
    centralCasesDir: CASES_DIR,
    workflowCatalogRoot: WORKFLOW_CATALOG_ROOT,
    filters,
});
const cells = expandMatrix(evalCases);
const requiredProviders = [...new Set(cells.map((cell) => cell.provider))];
const runtimeModeResult = getEvalRuntimeMode();
if (runtimeModeResult.status === 'invalid') {
    throw new Error(runtimeModeResult.reason);
}
const runtimeMode = runtimeModeResult.value;

const collector = new ReportCollector(filters, runtimeMode, evalCases);
const cellLifecycle = createSerialEvalCellRunner();
after(async () => cellLifecycle.drain());
const {
    acquireFixture,
    releaseFixture,
    staticSkipReason,
} = useEvalContainer(
    {
        requireAllOf: requiredProviders,
        onSetupFailure: (error) => {
            for (const cell of cells) {
                collector.record(buildFixtureSetupFailureCellResult({
                    caseId: cell.evalCase.id,
                    subject: cell.subject,
                    provider: cell.provider,
                    passThreshold: cell.evalCase.passThreshold,
                    requestedRuntimeMode: runtimeMode,
                    error,
                    subjectProvenanceOverride: cell.subjectProvenanceOverride,
                }));
            }
        },
    },
);

for (const cell of cells) {
    const cellName = `${cell.evalCase.id} [${cell.subject.kind}:${cell.subject.name}/${cell.provider}]`;
    const testOptions = {
        concurrency: false,
        ...(cell.evalCase.timeoutMs
            ? {timeout: cell.evalCase.timeoutMs * cell.evalCase.trials + 60_000}
            : {}),
    };
    void test(cellName, testOptions, async (t) => cellLifecycle.run(async () => {
        const preflightSkip = staticSkipReason();
        if (preflightSkip) {
            assert.notEqual(
                process.env.SPROUT_EVAL_RUN,
                '1',
                `strict eval run encountered an unexpected suite skip: ${preflightSkip}`,
            );
            collector.skipped(
                cell.evalCase.id,
                cell.subject,
                cell.provider,
                cell.evalCase.passThreshold,
                preflightSkip,
                cell.subjectProvenanceOverride,
            );
            t.skip(preflightSkip);
            return;
        }
        const fixture: EvalFixture = await acquireEvalFixtureWithReportFailure({
            acquire: () => {
                t.signal.throwIfAborted();
                return acquireFixture({
                    ...(cell.evalCase.contextCompaction === undefined
                        ? {}
                        : {contextCompaction: cell.evalCase.contextCompaction}),
                });
            },
            recordFailure: (error) => {
                const failure = t.signal.aborted ? cancelledCell(cell) : buildFixtureSetupFailureCellResult({
                    caseId: cell.evalCase.id,
                    subject: cell.subject,
                    provider: cell.provider,
                    passThreshold: cell.evalCase.passThreshold,
                    requestedRuntimeMode: runtimeMode,
                    error,
                    subjectProvenanceOverride: cell.subjectProvenanceOverride,
                });
                collector.record(failure);
                writeCellCheckpoint(collector.build(process.env), failure, ARTIFACTS_DIR);
            },
        });
        const cancellation = stopEvalFixtureOnAbort(t.signal, () => fixture.container.stop());
        let result: EvalCellResult | null = null;
        try {
            collector.recordImageId(fixture.imageId);
            collector.recordWorkerImageId(fixture.workerImageId);
            const credential = credentialFor(fixture, cell.provider);
            if (!credential) {
                collector.skipped(
                    cell.evalCase.id,
                    cell.subject,
                    cell.provider,
                    cell.evalCase.passThreshold,
                    `eval credential unavailable for provider: ${cell.provider}`,
                    cell.subjectProvenanceOverride,
                );
                t.skip(`eval credential unavailable for provider: ${cell.provider}`);
                return;
            }
            result = await runCell(cell, fixture, credential, t.signal, {
                onTrialStarted: (trialIndex) => {
                    const checkpointPath = writeTrialStartedCheckpoint(
                        collector.build(process.env), {
                            caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
                        }, trialIndex, ARTIFACTS_DIR,
                    );
                    process.stdout.write(`\neval trial started checkpoint JSON: ${checkpointPath}\n`);
                },
                onTrialCompleted: (trialIndex, trialResult) => {
                    const checkpointPath = writeTrialCompletedCheckpoint(
                        collector.build(process.env), {
                            caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
                        }, trialIndex, trialResult, ARTIFACTS_DIR,
                    );
                    process.stdout.write(`\neval trial completed checkpoint JSON: ${checkpointPath}\n`);
                },
            });
        } finally {
            try {
                try {
                    await cancellation.finish();
                } finally {
                    await releaseFixture();
                }
            } catch (error) {
                const failure = buildFixtureSetupFailureCellResult({
                    caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
                    passThreshold: cell.evalCase.passThreshold, requestedRuntimeMode: runtimeMode,
                    error, failureKind: 'cell_cleanup',
                    subjectProvenanceOverride: cell.subjectProvenanceOverride,
                });
                const lastTrial = result?.trials.at(-1);
                if (lastTrial !== undefined && result !== null
                    && (result.lifecycleFailure?.trialIndex === undefined
                        || result.lifecycleFailure.trialIndex === result.trials.length - 1)) {
                    lastTrial.ok = false;
                    const detail = failure.trials[0]!.error;
                    lastTrial.error = lastTrial.error === null ? detail : `${lastTrial.error}; ${detail}`;
                    lastTrial.checks.push(...failure.trials[0]!.checks);
                    result = {...buildCellResult({...result, subjectProvenanceOverride: cell.subjectProvenanceOverride}), status: 'failed'};
                } else {
                    result = {...(result ?? buildCellResult({
                        caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
                        passThreshold: cell.evalCase.passThreshold, trials: [], plannedTrialCount: cell.evalCase.trials,
                        subjectProvenanceOverride: cell.subjectProvenanceOverride,
                    })), status: 'failed', lifecycleFailure: {kind: 'cell_cleanup',
                        message: [result?.lifecycleFailure?.message, failure.trials[0]!.error].filter(Boolean).join('; '),
                        trialIndex: result?.lifecycleFailure?.trialIndex}};
                }
            }
        }
        if (result === null) return;
        if (t.signal.aborted) {
            const lastTrial = result.trials.at(-1);
            if (result.lifecycleFailure === undefined && lastTrial !== undefined
                && !lastTrial.checks.some(({kind}) => kind === 'cell_cancelled')) {
                markTrialCancelled(lastTrial);
            }
            result = {...buildCellResult({...result, subjectProvenanceOverride: cell.subjectProvenanceOverride}), status: 'failed',
                lifecycleFailure: result.lifecycleFailure
                    ?? {kind: 'cell_cancelled', message: CELL_CANCELLED_MESSAGE}};
        }
        const lastTrial = result.trials.at(-1);
        if (lastTrial?.checks.some(({kind}) => kind === 'cell_cleanup' || kind === 'cell_cancelled')) {
            writeTrialCompletedCheckpoint(collector.build(process.env), {
                caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
            }, result.trials.length - 1, lastTrial, ARTIFACTS_DIR);
        }
        collector.record(result);
        const checkpointPath = writeCellCheckpoint(collector.build(process.env), result, ARTIFACTS_DIR);
        process.stdout.write(`\neval cell checkpoint JSON: ${checkpointPath}\n`);
        assert.equal(result.status, 'passed', formatCellFailure(result));
    }));
}

after(async () => {
    await cellLifecycle.drain();
    if (process.env.SPROUT_EVAL_RUN !== '1') return;
    const report = collector.build(process.env);
    const reportPaths = writeReportArtifacts(report, ARTIFACTS_DIR);
    process.stdout.write(
        `\n${formatSummary(report)}\n`
        + `\neval report JSON: ${reportPaths.jsonPath}`
        + `\neval report HTML: ${reportPaths.htmlPath}\n`,
    );
});

async function runCell(
    cell: EvalCell,
    fixture: EvalFixture,
    credential: LlmCredential,
    signal: AbortSignal,
    checkpointHooks: {
        onTrialStarted: (trialIndex: number) => void;
        onTrialCompleted: (trialIndex: number, result: EvalTrialResult) => void;
    },
): Promise<EvalCellResult> {
    const provider: EvalProvider = cell.provider;
    const judge = selectJudge(fixture, provider, credential, filters.providers);
    const deps: TrialRunnerDeps = {
        baseUrl: fixture.container.baseUrl,
        timeoutMs: fixture.runTimeoutMs,
        credentials: credential,
        runtimeMode: fixture.runtimeMode,
        claimRuntimeFailure: () => fixture.container.claimRuntimeFailure(),
        judge: createJudgeClient({
            baseUrl: fixture.container.baseUrl,
            timeoutMs: fixture.runTimeoutMs,
            provider: judge.provider,
            credentialKind: judge.credentials.credentialKind,
            runtimeMode: fixture.runtimeMode,
        }),
    };
    const trials: EvalTrialResult[] = [];
    let activeTrialIndex: number | undefined;
    for (let trialIndex = 0; trialIndex < cell.evalCase.trials; trialIndex++) {
        if (signal.aborted) break;
        activeTrialIndex = trialIndex;
        checkpointHooks.onTrialStarted(trialIndex);
        let trial: EvalTrialResult;
        try {
            trial = await runTrialWithTransportDiagnostics(async () => {
                signal.throwIfAborted();
                return cell.evalCase.type === 'workflow'
                    ? await runWorkflowTrial(cell.evalCase, provider, trialIndex, deps)
                    : cell.evalCase.type === 'dynamic_workflow'
                        ? await runDynamicWorkflowTrial(cell.evalCase, provider, trialIndex, deps)
                        : await runAgentTrial(cell.evalCase, cell.subject.name, provider, trialIndex, deps);
            }, {baseUrl: deps.baseUrl});
        } catch (error) {
            if (signal.aborted) break;
            throw error;
        }
        if (signal.aborted) markTrialCancelled(trial);
        checkpointHooks.onTrialCompleted(trialIndex, trial);
        trials.push(trial);
        if (signal.aborted) break;
    }
    const result = buildCellResult({
        caseId: cell.evalCase.id,
        subject: cell.subject,
        provider: cell.provider,
        passThreshold: cell.evalCase.passThreshold,
        trials,
        plannedTrialCount: cell.evalCase.trials,
        subjectProvenanceOverride: cell.subjectProvenanceOverride,
    });
    return signal.aborted ? {...result, status: 'failed',
        lifecycleFailure: {kind: 'cell_cancelled', message: CELL_CANCELLED_MESSAGE, trialIndex: activeTrialIndex}} : result;
}

const CELL_CANCELLED_MESSAGE = 'Eval cell was cancelled or exceeded the node:test timeout.';

function cancelledCell(cell: EvalCell): EvalCellResult {
    return {...buildCellResult({
        caseId: cell.evalCase.id, subject: cell.subject, provider: cell.provider,
        passThreshold: cell.evalCase.passThreshold, trials: [], plannedTrialCount: cell.evalCase.trials,
        subjectProvenanceOverride: cell.subjectProvenanceOverride,
    }), status: 'failed', lifecycleFailure: {kind: 'cell_cancelled', message: CELL_CANCELLED_MESSAGE}};
}

function markTrialCancelled(trial: EvalTrialResult): void {
    const reason = CELL_CANCELLED_MESSAGE;
    trial.ok = false;
    trial.error = trial.error === null ? reason : `${trial.error}; ${reason}`;
    trial.checks.push({step: 0, kind: 'cell_cancelled', ok: false, detail: reason});
}

function selectJudge(
    fixture: EvalFixture,
    subjectProvider: EvalProvider,
    subjectCredential: LlmCredential,
    providerFilter: readonly EvalProvider[] | null,
): {provider: EvalProvider; credentials: LlmCredential} {
    const alternateProvider: EvalProvider = subjectProvider === 'codex' ? 'claude' : 'codex';
    const alternateCredential = providerFilter === null || providerFilter.includes(alternateProvider)
        ? credentialFor(fixture, alternateProvider)
        : null;
    return alternateCredential
        ? {provider: alternateProvider, credentials: alternateCredential}
        : {provider: subjectProvider, credentials: subjectCredential};
}

function credentialFor(fixture: EvalFixture, provider: EvalProvider): LlmCredential | null {
    return provider === 'codex' ? fixture.codex : fixture.claude;
}
