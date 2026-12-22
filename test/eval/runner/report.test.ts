import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {
    ReportCollector,
    acquireEvalFixtureWithReportFailure,
    buildCellResult,
    buildFixtureSetupFailureCellResult,
    formatCellFailure,
    formatSummary,
    resolveEvalArtifactsDir,
    writeTrialCompletedCheckpoint,
    writeTrialStartedCheckpoint,
    writeCellCheckpoint,
    writeReportArtifacts,
    type EvalCellResult,
    type EvalReport,
    type EvalTrialResult,
} from './report';

function trial(overrides: Partial<EvalTrialResult> = {}): EvalTrialResult {
    return {
        ok: true,
        latencyMs: 100,
        executionInput: {
            kind: 'agent',
            agentName: 'eval-cli',
            requestedRuntimeMode: 'agent',
            steps: [{
                prompt: 'Run case 1',
                approvals: null,
                actualRuntimeMode: 'agent',
            }],
        },
        runIds: [1],
        workflowRunId: null,
        continuationId: 'continuation-1',
        tokens: {input: 10, cachedInput: 2, output: 5},
        checks: [{step: 0, kind: 'envelope_success', ok: true, detail: null}],
        output: {success: true, result: 'ok'},
        workflowOutcome: null,
        agentRuns: [],
        agentRunsTruncated: false,
        workflow: null,
        error: null,
        ...overrides,
    };
}

const SUBJECT = {kind: 'agent', name: 'eval-cli'} as const;
const CASE_DEFINITION = parseEvalCase({
    id: 'case-1',
    description: 'Exercises the HTML report fixture',
    matrix: {agents: ['eval-cli'], providers: ['codex', 'claude']},
    suites: ['report-smoke'],
    steps: [{
        prompt: 'Run case 1',
        checks: [{kind: 'envelope_success'}],
    }],
});

void test('buildCellResult computes pass-rate, status and aggregates', () => {
    const cell = buildCellResult({
        caseId: 'case-1',
        subject: SUBJECT,
        provider: 'codex',
        passThreshold: 0.67,
        trials: [trial(), trial({ok: false, latencyMs: 300}), trial({latencyMs: 200})],
    });
    assert.equal(cell.status, 'passed');
    assert.equal(cell.passRate, 2 / 3);
    assert.deepEqual(cell.latencyMs, {mean: 200, p50: 200, max: 300});
    assert.deepEqual(cell.tokens, {input: 30, cachedInput: 6, output: 15});
});

void test('buildCellResult fails below threshold and handles null tokens', () => {
    const cell = buildCellResult({
        caseId: 'case-1',
        subject: SUBJECT,
        provider: 'codex',
        passThreshold: 1,
        trials: [trial({ok: false, tokens: {input: null, cachedInput: null, output: null}})],
    });
    assert.equal(cell.status, 'failed');
    assert.equal(cell.passRate, 0);
    assert.deepEqual(cell.tokens, {input: null, cachedInput: null, output: null});
});

void test('an incomplete cell keeps the planned denominator and cannot pass on its finished subset', () => {
    for (const trials of [[], [trial()], [trial(), trial()]]) {
        const cell = buildCellResult({
            caseId: 'case-1', subject: SUBJECT, provider: 'codex', passThreshold: 0.5,
            trials, plannedTrialCount: 3,
        });
        assert.equal(cell.status, 'failed');
        assert.equal(cell.passRate, trials.length / 3);
        assert.equal(cell.plannedTrialCount, 3);
        assert.equal(cell.unstartedTrialCount, 3 - trials.length);
        assert.equal(cell.trials.length, trials.length);
    }
    const lifecycleFailure = {kind: 'cell_cancelled' as const, message: 'Timed out before the next trial', trialIndex: 1};
    const complete = buildCellResult({
        caseId: 'case-1', subject: SUBJECT, provider: 'codex', passThreshold: 1,
        trials: [trial()], plannedTrialCount: 1, lifecycleFailure,
    });
    assert.equal(complete.status, 'failed');
    assert.deepEqual(complete.lifecycleFailure, lifecycleFailure);
    assert.equal(complete.trials[0]?.ok, true);
});

void test('fixture setup failures become failed report cells without credential material', () => {
    const cell = buildFixtureSetupFailureCellResult({
        caseId: 'case-1',
        subject: SUBJECT,
        provider: 'claude',
        passThreshold: 0,
        requestedRuntimeMode: 'agent',
        error: new Error(
            'POST /eval/credentials 500 Authorization: Bearer sk-ant-super-secret-token '
            + 'access_token=access-token-secret '
            + '"refresh_token":"refresh-token-secret" "Authorization":"Bearer quoted-secret-token"',
        ),
    });

    assert.equal(cell.status, 'failed');
    assert.equal(cell.passRate, 0);
    assert.equal(cell.trials.length, 1);
    assert.equal(cell.trials[0]?.checks[0]?.kind, 'fixture_setup');
    assert.match(cell.trials[0]?.error ?? '', /refresh unavailable|fixture setup failed/);
    assert.doesNotMatch(JSON.stringify(cell), /sk-ant-super-secret-token/);
    assert.doesNotMatch(JSON.stringify(cell), /access-token-secret/);
    assert.doesNotMatch(JSON.stringify(cell), /refresh-token-secret/);
    assert.doesNotMatch(JSON.stringify(cell), /quoted-secret-token/);

    const collector = new ReportCollector(
        {cases: ['case-1'], agents: null, providers: ['claude'], suites: null, includePending: false},
        'agent',
    );
    collector.record(cell);
    assert.deepEqual(collector.build({}).totals, {cells: 1, passed: 0, failed: 1, skipped: 0});
});

void test('fixture acquisition records setup failure before rethrowing it for TAP', async () => {
    const recorded: EvalCellResult[] = [];
    const failure = new Error('credential seed failed');
    await assert.rejects(
        acquireEvalFixtureWithReportFailure({
            acquire: async () => {
                throw failure;
            },
            recordFailure: (error) => recorded.push(buildFixtureSetupFailureCellResult({
                caseId: 'case-1',
                subject: SUBJECT,
                provider: 'codex',
                passThreshold: 1,
                requestedRuntimeMode: 'agent',
                error,
            })),
        }),
        (error: unknown) => error === failure,
    );
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]?.status, 'failed');
    assert.equal(recorded[0]?.trials[0]?.error, 'fixture setup failed: credential seed failed');
});

void test('ReportCollector builds totals and writes matching JSON and HTML artifacts', () => {
    const collector = new ReportCollector(
        {cases: ['case-1'], agents: null, providers: null, suites: null, includePending: false},
        'agent',
        [CASE_DEFINITION],
    );
    collector.recordImageId('sha256:app');
    collector.recordWorkerImageId('sha256:worker');
    collector.record(buildCellResult({
        caseId: 'case-1',
        subject: SUBJECT,
        provider: 'codex',
        passThreshold: 1,
        trials: [trial()],
    }));
    collector.skipped('case-1', SUBJECT, 'claude', 1, 'claude credentials not available');

    const report = collector.build({GITHUB_SHA: 'abc123'});
    assert.equal(report.schemaVersion, 10);
    assert.equal(report.runtimeMode, 'agent');
    assert.deepEqual(report.caseDefinitions, [CASE_DEFINITION]);
    assert.equal(report.gitCommit, 'abc123');
    assert.equal(report.imageId, 'sha256:app');
    assert.equal(report.workerImageId, 'sha256:worker');
    assert.deepEqual(report.totals, {cells: 2, passed: 1, failed: 0, skipped: 1});

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-report-'));
    try {
        const checkpointPaths = report.cells.map((cell) => writeCellCheckpoint(report, cell, dir));
        assert.equal(new Set(checkpointPaths).size, 2);
        const checkpoint = JSON.parse(fs.readFileSync(checkpointPaths[0]!, 'utf8')) as {
            kind: string; suiteComplete: boolean; imageId: string; workerImageId: string;
            cell: EvalCellResult; caseDefinition: unknown;
        };
        assert.equal(checkpoint.kind, 'cell_checkpoint');
        assert.equal(checkpoint.suiteComplete, false);
        assert.equal(checkpoint.imageId, 'sha256:app');
        assert.equal(checkpoint.workerImageId, 'sha256:worker');
        assert.deepEqual(checkpoint.cell, report.cells[0]);
        assert.deepEqual(checkpoint.caseDefinition, CASE_DEFINITION);
        assert.equal(fs.existsSync(path.join(dir, 'eval-report.json')), false);
        const artifactPaths = writeReportArtifacts(report, dir);
        assert.match(path.basename(artifactPaths.jsonPath), /^eval-report-.*\.json$/);
        assert.match(path.basename(artifactPaths.htmlPath), /^eval-report-.*\.html$/);
        assert.equal(
            path.basename(artifactPaths.jsonPath, '.json'),
            path.basename(artifactPaths.htmlPath, '.html'),
        );
        const written = JSON.parse(
            fs.readFileSync(artifactPaths.jsonPath, 'utf8'),
        ) as {runtimeMode: string; totals: {cells: number}; cells: EvalReport['cells']};
        assert.equal(written.runtimeMode, 'agent');
        assert.equal(written.totals.cells, 2);
        assert.equal(written.cells[0]?.trials[0]?.continuationId, 'continuation-1');
        assert.equal(
            written.cells[0]?.trials[0]?.executionInput.requestedRuntimeMode,
            'agent',
        );
        assert.equal(fs.existsSync(path.join(dir, 'eval-report.json')), true);
        assert.equal(fs.existsSync(path.join(dir, 'eval-report.html')), true);
        assert.equal(
            fs.readFileSync(artifactPaths.htmlPath, 'utf8'),
            fs.readFileSync(path.join(dir, 'eval-report.html'), 'utf8'),
        );
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

void test('trial checkpoints durably record starts and redacted completed results per trial', () => {
    const collector = new ReportCollector(
        {cases: ['case-1'], agents: null, providers: ['codex'], suites: null, includePending: false},
        'agent',
        [CASE_DEFINITION],
    );
    collector.recordImageId('sha256:app');
    collector.recordWorkerImageId('sha256:worker');
    const report = collector.build({});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-trial-checkpoints-'));
    try {
        const startedPath = writeTrialStartedCheckpoint(report, {
            caseId: 'case-1', subject: SUBJECT, provider: 'codex',
        }, 0, dir);
        const completedPath = writeTrialCompletedCheckpoint(report, {
            caseId: 'case-1', subject: SUBJECT, provider: 'codex',
        }, 0, {...trial({ok: false}), error: 'redacted failure'}, dir);
        const secondPath = writeTrialStartedCheckpoint(report, {
            caseId: 'case-1', subject: SUBJECT, provider: 'codex',
        }, 1, dir);
        assert.notEqual(startedPath, completedPath);
        assert.notEqual(startedPath, secondPath);
        const started = JSON.parse(fs.readFileSync(startedPath, 'utf8')) as Record<string, unknown>;
        const completed = JSON.parse(fs.readFileSync(completedPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(started, {
            kind: 'trial_checkpoint', status: 'started', recordedAt: started.recordedAt,
            runtimeMode: 'agent', imageId: 'sha256:app', workerImageId: 'sha256:worker',
            caseId: 'case-1', subject: SUBJECT, provider: 'codex', trialIndex: 0,
            caseDefinition: CASE_DEFINITION,
        });
        assert.equal(completed.status, 'completed');
        assert.equal(completed.trialIndex, 0);
        assert.deepEqual(completed.result, {...trial({ok: false}), error: 'redacted failure'});
        assert.equal(JSON.parse(fs.readFileSync(secondPath, 'utf8')).trialIndex, 1);
        assert.throws(() => writeTrialStartedCheckpoint(report, {
            caseId: 'case-1', subject: SUBJECT, provider: 'codex',
        }, 0, dir), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
        assert.deepEqual(JSON.parse(fs.readFileSync(startedPath, 'utf8')).subject, SUBJECT);
        assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

void test('parallel report artifacts and latest aliases remain lane-local', () => {
    const collector = new ReportCollector(
        {cases: ['case-1'], agents: null, providers: ['codex'], suites: null, includePending: false},
        'agent',
        [CASE_DEFINITION],
    );
    collector.record(buildCellResult({
        caseId: 'case-1',
        subject: SUBJECT,
        provider: 'codex',
        passThreshold: 1,
        trials: [trial()],
    }));
    const report = collector.build({GITHUB_SHA: 'lane-a'});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-report-lanes-'));
    try {
        const serialDir = resolveEvalArtifactsDir(dir, {
            EVAL_ALLOW_PARALLEL: 'false',
            EVAL_RUN_MARKER: 'ignored-lane',
        });
        assert.equal(serialDir, dir);

        const laneADir = resolveEvalArtifactsDir(dir, {
            EVAL_ALLOW_PARALLEL: ' TRUE ',
            EVAL_RUN_MARKER: 'Lane-A',
        });
        const laneBDir = resolveEvalArtifactsDir(dir, {
            EVAL_ALLOW_PARALLEL: 'true',
            EVAL_RUN_MARKER: 'lane-b',
        });
        writeReportArtifacts(report, laneADir);
        writeReportArtifacts({...report, gitCommit: 'lane-b'}, laneBDir);

        assert.equal(laneADir, path.join(dir, 'lane-a'));
        assert.equal(laneBDir, path.join(dir, 'lane-b'));
        const laneALatest = JSON.parse(
            fs.readFileSync(path.join(laneADir, 'eval-report.json'), 'utf8'),
        ) as EvalReport;
        const laneBLatest = JSON.parse(
            fs.readFileSync(path.join(laneBDir, 'eval-report.json'), 'utf8'),
        ) as EvalReport;
        assert.equal(laneALatest.gitCommit, 'lane-a');
        assert.equal(laneBLatest.gitCommit, 'lane-b');
        assert.equal(fs.existsSync(path.join(dir, 'eval-report.json')), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

void test('parallel report artifacts reject a missing or unsafe run marker', () => {
    assert.throws(
        () => resolveEvalArtifactsDir('/tmp/eval-artifacts', {
            EVAL_ALLOW_PARALLEL: 'sometimes',
            EVAL_RUN_MARKER: 'lane-a',
        }),
        /EVAL_ALLOW_PARALLEL must be "true" or "false"/u,
    );
    assert.throws(
        () => resolveEvalArtifactsDir('/tmp/eval-artifacts', {
            EVAL_ALLOW_PARALLEL: 'true',
        }),
        /requires EVAL_RUN_MARKER/u,
    );
    assert.throws(
        () => resolveEvalArtifactsDir('/tmp/eval-artifacts', {
            EVAL_ALLOW_PARALLEL: 'true',
            EVAL_RUN_MARKER: '../lane',
        }),
        /requires EVAL_RUN_MARKER/u,
    );
});

void test('cell failure includes the workflow cause before downstream check failures', () => {
    const result = buildCellResult({
        caseId: 'failed-workflow',
        subject: {kind: 'workflow', name: 'jira-develop'},
        provider: 'claude',
        passThreshold: 1,
        trials: [trial({
            ok: false,
            workflowOutcome: {
                status: 'failed',
                error: {code: 'workflow.assertion_failed', category: 'execution', message: 'Plan rejected'},
            },
            checks: [{step: 0, kind: 'output_field_equals', ok: false, detail: 'output missing'}],
        })],
    });
    const message = formatCellFailure(result);
    assert.match(message, /workflow\.assertion_failed: Plan rejected/u);
    assert.ok(message.indexOf('Plan rejected') < message.indexOf('output missing'));
});

void test('cell failure preserves launch errors ahead of unused-script diagnostics', () => {
    const result = buildCellResult({
        caseId: 'launch-refused',
        subject: {kind: 'workflow', name: 'plan-task'},
        provider: 'codex',
        passThreshold: 1,
        trials: [trial({
            ok: false,
            workflowOutcome: {
                status: 'launch_failed',
                error: {code: 'question_delivery_unavailable', category: null, message: 'Missing destination.'},
            },
            error: 'Scripted agent output was never used.',
            checks: [],
        })],
    });
    const message = formatCellFailure(result);
    assert.match(message, /question_delivery_unavailable: Missing destination/u);
    assert.match(message, /Scripted agent output was never used/u);
    assert.ok(message.indexOf('Missing destination') < message.indexOf('Scripted agent output'));
});

void test('cell failure includes bounded failed agent diagnostics', () => {
    const result = buildCellResult({
        caseId: 'failed-agent',
        subject: {kind: 'workflow', name: 'jira-develop'},
        provider: 'claude',
        passThreshold: 1,
        trials: [trial({
            ok: false,
            workflowOutcome: {status: 'completed', error: null},
            checks: [{step: 0, kind: 'output_field_equals', ok: false, detail: 'audit missing'}],
            agentRuns: [{
                runId: 5,
                agent: 'review-scout',
                workflowNodeId: 'warmup',
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
                inputTokens: null,
                cachedInputTokens: null,
                outputTokens: null,
                cachedInputStatus: null,
                cachedInputSource: null,
                promptMetadata: null,
                failure: {
                    code: 'provider_failed',
                    message: 'Authorization: Bearer [REDACTED]',
                },
            }],
        })],
    });
    const message = formatCellFailure(result);
    assert.match(message, /agent review-scout \(#5\) failed provider_failed/u);
    assert.match(message, /Bearer \[REDACTED\]/u);
    assert.doesNotMatch(message, /Authorization: Bearer sk-/u);
    assert.ok(message.indexOf('failed provider_failed') < message.indexOf('audit missing'));
});

void test('formatSummary renders direct-agent cells', () => {
    const collector = new ReportCollector(
        {cases: null, agents: null, providers: null, suites: null, includePending: false},
        'configured',
    );
    collector.record(buildCellResult({
        caseId: 'fetch-widget-secret',
        subject: SUBJECT,
        provider: 'codex',
        passThreshold: 0.67,
        trials: [trial(), trial({ok: false})],
    }));
    const summary = formatSummary(collector.build({}));
    assert.match(summary, /fetch-widget-secret/);
    assert.match(summary, /agent:eval-cli/);
    assert.match(summary, /50% \(need 67%\)/);
    assert.match(summary, /tokens in\/cached\/out/);
    assert.match(summary, /20\/4\/10/);
    assert.match(summary, /cells: 1, passed: 0, failed: 1, skipped: 0/);
});

void test('workflow cell keeps recovery outcome and runtime provenance', () => {
    const subject = {kind: 'workflow', name: 'sample-workflow'} as const;
    const cell = buildCellResult({
        caseId: 'sample-workflow-failure',
        subject,
        provider: 'codex',
        passThreshold: 1,
        trials: [trial({
            workflowRunId: 'workflow-run-1',
            agentRuns: [{
                runId: 11,
                agent: 'sample-agent',
                workflowNodeId: 'main',
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
                inputTokens: 700,
                cachedInputTokens: 500,
                outputTokens: 140,
                cachedInputStatus: 'actual',
                cachedInputSource: 'cached_input_tokens',
                promptMetadata: {
                    schemaVersion: 1,
                    appRevision: null,
                    systemPrompt: {
                        sha256: 'c'.repeat(64),
                        charCount: 1_024,
                    },
                    responseContract: {
                        sha256: 'd'.repeat(64),
                        charCount: 128,
                        source: 'explicit',
                    },
                    compiledInstructions: {
                        sha256: 'e'.repeat(64),
                        charCount: 1_152,
                    },
                },
            }],
            agentRunsTruncated: false,
            workflowOutcome: {
                status: 'recovery_required',
                error: {
                    code: 'workflow.external_outcome_ambiguous',
                    category: 'recovery',
                    message: 'The checkout outcome is ambiguous.',
                },
                recovery: {
                    reason: 'The checkout receipt could not be reconciled.',
                    actionId: 'checkout-development-repository',
                    reconciliationRequired: true,
                    authoritativeLookup: 'Inspect the canonical checkout receipt.',
                },
            },
            workflow: {
                name: 'sample-workflow',
                configId: 'workflow-config-1',
                catalogSnapshotId: 'catalog-snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
            },
        })],
    });

    assert.equal(cell.subject.kind, 'workflow');
    assert.equal(cell.provenance.catalogSnapshotId, 'catalog-snapshot-1');
    assert.equal(cell.provenance.catalogSnapshotHash, `sha256:${'a'.repeat(64)}`);
    assert.equal(cell.provenance.workflowGraphHash, `sha256:${'b'.repeat(64)}`);
    assert.equal(cell.provenance.configHash, `sha256:${'b'.repeat(64)}`);
    assert.equal(cell.provenance.sourcePath, null);
    assert.deepEqual(cell.trials[0]?.workflowOutcome, {
        status: 'recovery_required',
        error: {
            code: 'workflow.external_outcome_ambiguous',
            category: 'recovery',
            message: 'The checkout outcome is ambiguous.',
        },
        recovery: {
            reason: 'The checkout receipt could not be reconciled.',
            actionId: 'checkout-development-repository',
            reconciliationRequired: true,
            authoritativeLookup: 'Inspect the canonical checkout receipt.',
        },
    });
    assert.equal(cell.trials[0]?.agentRuns[0]?.cachedInputStatus, 'actual');
    assert.equal(cell.trials[0]?.agentRuns[0]?.requestedRuntimeMode, 'agent');
    assert.equal(cell.trials[0]?.agentRuns[0]?.actualRuntimeMode, 'agent');
    assert.equal(cell.trials[0]?.agentRuns[0]?.outputTokens, 140);
    assert.equal(
        cell.trials[0]?.agentRuns[0]?.promptMetadata?.systemPrompt?.sha256,
        'c'.repeat(64),
    );
    const collector = new ReportCollector({
        cases: null,
        agents: null,
        providers: null,
        suites: null,
        includePending: false,
    }, 'agent');
    collector.record(cell);
    const serializedReport = JSON.parse(JSON.stringify(
        collector.build({GITHUB_SHA: 'abc123'}),
    )) as ReturnType<ReportCollector['build']>;
    assert.deepEqual(
        serializedReport.cells[0]?.trials[0]?.workflowOutcome,
        cell.trials[0]?.workflowOutcome,
    );
    assert.equal(
        serializedReport.cells[0]?.trials[0]?.agentRuns[0]?.actualRuntimeMode,
        'agent',
    );
});

void test('workflow provenance keeps source and graph hashes distinct', () => {
    const workflowGraphHash = `sha256:${'b'.repeat(64)}`;
    const cell = buildCellResult({
        caseId: 'classify-task-source',
        subject: {kind: 'workflow', name: 'classify-task'},
        provider: 'codex',
        passThreshold: 1,
        trials: [trial({
            executionInput: {
                kind: 'workflow',
                workflowName: 'classify-task',
                requestedRuntimeMode: 'configured',
                inputs: {},
            },
            workflow: {
                name: 'classify-task',
                configId: 'workflow-config-1',
                catalogSnapshotId: 'catalog-snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash,
            },
        })],
    });

    assert.equal(
        cell.provenance.sourcePath,
        'packages/core/workflows/shared/classify-task/workflow.yaml',
    );
    assert.match(cell.provenance.configHash ?? '', /^sha256:[a-f0-9]{64}$/u);
    assert.notEqual(cell.provenance.configHash, workflowGraphHash);
    assert.equal(cell.provenance.workflowGraphHash, workflowGraphHash);
});

void test('dynamic workflow provenance prefers the originating case file over assistant identity', () => {
    const sourcePath = 'test/eval/cases/dynamic-value-smoke.case.yaml';
    const configHash = `sha256:${'f'.repeat(64)}`;
    const cell = buildCellResult({
        caseId: 'dynamic-value-smoke',
        subject: {kind: 'dynamic_workflow', name: 'assistant'},
        provider: 'codex',
        passThreshold: 1,
        subjectProvenanceOverride: {sourcePath, configHash},
        trials: [trial({
            executionInput: {
                kind: 'dynamic_workflow',
                prompt: 'Create and run a dynamic workflow.',
                requestedRuntimeMode: 'agent',
                approvals: null,
                actualRuntimeMode: 'agent',
            },
            workflowRunId: 'workflow-run-1',
            workflowOutcome: {status: 'completed', error: null},
            output: {echoed: 'dynamic-eval-ok'},
        })],
    });

    assert.equal(cell.provenance.sourcePath, sourcePath);
    assert.equal(cell.provenance.configHash, configHash);
    assert.equal(cell.provenance.catalogSnapshotId, null);
    assert.equal(cell.provenance.workflowGraphHash, null);
});
