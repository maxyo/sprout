import type {EvalWorkflowCheckpointResult} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import type {
    WorkflowRecoveryDescriptor,
    WorkflowRuntimeError,
} from '../../../src/features/workflows/engine/result-envelope';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';
import type {EvalAgentMcpCall, EvalDynamicWorkflowControlResult, EvalWorkflowAgentRunTelemetry} from '../helpers/eval-client';
import type {
    EvalApprovalScript,
    EvalCase,
    EvalProvider,
} from './case-schema';
import type {EvalFilters, EvalSubject, EvalSubjectProvenanceOverride} from './case-loader';
import {renderEvalReportHtml} from './html-report';
import type {EvalRuntimeMode} from '../overlay/src/eval/eval-request-contracts';
import type {MemoryFailureDiagnostics} from './memory-failure-diagnostics';
import type {AgentStepEvidence} from './agent-step-evidence';
import type {EvalTransportDiagnostics} from './transport-diagnostics';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import type {EvalWorkflowDiagnostics} from '../overlay/src/eval/eval-workflow-diagnostics.schemas';
import type {EvalWorkflowMemoryFixtureResponse} from '../overlay/src/eval/eval-workflow-memory-fixture.schemas';

export type EvalTrialTokens = {
    input: number | null;
    cachedInput: number | null;
    output: number | null;
};

export type EvalWorkflowOutcome =
    | {status: 'waiting_checkpoint'; error: null}
    | {
        status: 'completed';
        error: null;
    }
    | {
        status: 'failed' | 'cancelled';
        error: {
            code: string;
            category: WorkflowRuntimeError['category'];
            message: string;
        };
    }
    | {
        status: 'recovery_required';
        error: {
            code: string;
            category: WorkflowRuntimeError['category'];
            message: string;
        };
        recovery: WorkflowRecoveryDescriptor;
    }
    | {
        status: 'launch_failed';
        error: {
            code: string;
            category: null;
            message: string;
        };
    };

export type EvalExecutionInput =
    | {
        kind: 'agent';
        agentName: string;
        requestedRuntimeMode: EvalRuntimeMode;
        steps: Array<{
            prompt: string;
            observedAt?: string;
            approvals: EvalApprovalScript | null;
            actualRuntimeMode: 'direct' | 'agent' | null;
        }>;
    }
    | {
        kind: 'workflow';
        workflowName: string;
        requestedRuntimeMode: EvalRuntimeMode;
        inputs: Record<string, WorkflowValue>;
    }
    | {
        kind: 'dynamic_workflow';
        prompt: string;
        requestedRuntimeMode: EvalRuntimeMode;
        approvals: EvalApprovalScript | null;
        actualRuntimeMode: 'direct' | 'agent' | null;
    };

export type EvalTrialResult = {
    agentStepEvidence?: AgentStepEvidence;
    memoryDiagnostics?: MemoryFailureDiagnostics;
    transportDiagnostics?: EvalTransportDiagnostics;
    ok: boolean;
    latencyMs: number;
    executionInput: EvalExecutionInput;
    runIds: number[];
    workflowRunId: string | null;
    continuationId: string | null;
    tokens: EvalTrialTokens;
    checks: Array<{
        step: number;
        kind: string;
        ok: boolean;
        detail: string | null;
        label?: string;
        controlId?: string;
        judgeReason?: string;
        judgeRunId?: number | null;
        judgeTokens?: EvalTrialTokens;
        judgeProvider?: EvalProvider;
        judgeRequestedRuntimeMode?: EvalRuntimeMode;
        judgeActualRuntimeMode?: 'direct' | 'agent' | null;
    }>;
    output: unknown;
    workflowOutcome: EvalWorkflowOutcome | null;
    workflowCheckpoint?: EvalWorkflowCheckpointResult;
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    workflow: {
        name: string;
        configId: string;
        catalogSnapshotId: string;
        catalogSnapshotHash: string;
        workflowGraphHash: string;
    } | null;
    /**
     * The Jira stub's own state after the run: issues with their current
     * description, status, comments and entity properties, plus every recorded
     * mutation. It is what a case that has to *capture* a value the run wrote —
     * a stored plan property, say — reads instead of guessing it, and what makes
     * a failing Jira check diagnosable from the report alone.
     */
    jiraStubState?: unknown;
    gitlabStubState?: unknown;
    workflowEvidence?: EvalWorkflowEvidenceResponse;
    workflowDiagnostics?: EvalWorkflowDiagnostics;
    memorySeedReceipt?: EvalWorkflowMemoryFixtureResponse;
    /** Bounded current graph and explicitly requested historical/ended write views, kept separately. */
    memoryGraphEvidence?: Array<{step: number; memory: unknown; truncated: boolean}>;
    workflowPrelude?: unknown;
    gitlabDiscussionsReceipt?: unknown;
    dynamicControls?: Array<EvalDynamicWorkflowControlResult & {checks: EvalTrialResult['checks']}>;
    dynamicOrchestration?: {
        runTree: Array<{
            runId: number;
            parentRunId: number | null;
            agent: string;
            toolCalls: Array<{
                toolName: string;
                status: string;
                params: unknown;
                response: unknown;
                errorType: string | null;
            }>;
        }>;
        approvalSubjects: Array<{kind: string; level: string | null; status: string}>;
        businessState: unknown | null;
        agentMcpCalls: EvalAgentMcpCall[];
        agentMcpCallsTruncated: boolean;
    } | null;
    error: string | null;
};

export type EvalSubjectProvenance = {
    sourcePath: string | null;
    configHash: string | null;
    catalogSnapshotId: string | null;
    catalogSnapshotHash: string | null;
    workflowGraphHash: string | null;
};

export type EvalCellResult = {
    caseId: string;
    subject: EvalSubject;
    provider: EvalProvider;
    status: 'passed' | 'failed' | 'skipped';
    skipReason: string | null;
    passThreshold: number;
    passRate: number | null;
    trials: EvalTrialResult[];
    plannedTrialCount?: number;
    unstartedTrialCount?: number;
    lifecycleFailure?: {kind: 'cell_cancelled' | 'cell_cleanup'; message: string; trialIndex?: number};
    latencyMs: {mean: number; p50: number; max: number} | null;
    tokens: EvalTrialTokens | null;
    provenance: EvalSubjectProvenance;
};

export type EvalReport = {
    schemaVersion: 10;
    runtimeMode: EvalRuntimeMode;
    startedAt: string;
    finishedAt: string;
    gitCommit: string | null;
    image: string;
    imageId: string | null;
    workerImage: string;
    workerImageId: string | null;
    nodeVersion: string;
    filters: EvalFilters;
    caseDefinitions: EvalCase[];
    cells: EvalCellResult[];
    totals: {cells: number; passed: number; failed: number; skipped: number};
};

export class ReportCollector {
    private readonly startedAt = new Date().toISOString();
    private readonly cells: EvalCellResult[] = [];
    private imageId: string | null = null;
    private workerImageId: string | null = null;

    constructor(
        private readonly filters: EvalFilters,
        private readonly runtimeMode: EvalRuntimeMode,
        private readonly caseDefinitions: readonly EvalCase[] = [],
    ) {}

    record(cell: EvalCellResult): void {
        this.cells.push(cell);
    }

    recordImageId(imageId: string | null): void {
        if (imageId) this.imageId = imageId;
    }

    recordWorkerImageId(imageId: string | null): void {
        if (imageId) this.workerImageId = imageId;
    }

    skipped(
        caseId: string,
        subject: EvalCellResult['subject'],
        provider: EvalProvider,
        passThreshold: number,
        reason: string,
        subjectProvenanceOverride?: EvalSubjectProvenanceOverride,
    ): void {
        this.cells.push({
            caseId,
            subject,
            provider,
            status: 'skipped',
            skipReason: reason,
            passThreshold,
            passRate: null,
            trials: [],
            latencyMs: null,
            tokens: null,
            provenance: resolveSubjectProvenance(subject, [], subjectProvenanceOverride),
        });
    }

    build(env: NodeJS.ProcessEnv): EvalReport {
        return {
            schemaVersion: 10,
            runtimeMode: this.runtimeMode,
            startedAt: this.startedAt,
            finishedAt: new Date().toISOString(),
            gitCommit: env.GITHUB_SHA ?? env.CI_COMMIT_SHA ?? localGitCommit(),
            image: env.EVAL_DOCKER_IMAGE ?? 'sprout:eval',
            imageId: this.imageId,
            workerImage: env.EVAL_WORKER_DOCKER_IMAGE ?? 'sprout-worker:eval',
            workerImageId: this.workerImageId,
            nodeVersion: process.version,
            filters: this.filters,
            caseDefinitions: [...this.caseDefinitions],
            cells: this.cells,
            totals: {
                cells: this.cells.length,
                passed: this.cells.filter((cell) => cell.status === 'passed').length,
                failed: this.cells.filter((cell) => cell.status === 'failed').length,
                skipped: this.cells.filter((cell) => cell.status === 'skipped').length,
            },
        };
    }
}

export function buildCellResult(params: {
    caseId: string;
    subject: EvalCellResult['subject'];
    provider: EvalProvider;
    passThreshold: number;
    trials: EvalTrialResult[];
    plannedTrialCount?: number;
    lifecycleFailure?: EvalCellResult['lifecycleFailure'];
    subjectProvenanceOverride?: EvalSubjectProvenanceOverride;
}): EvalCellResult {
    const trialCount = Math.max(params.plannedTrialCount ?? 0, params.trials.length);
    const unstartedTrialCount = trialCount - params.trials.length;
    const passRate = trialCount > 0
        ? params.trials.filter((trial) => trial.ok).length / trialCount
        : 0;
    const latencies = params.trials.map((trial) => trial.latencyMs).sort((a, b) => a - b);
    return {
        caseId: params.caseId,
        subject: params.subject,
        provider: params.provider,
        status: unstartedTrialCount === 0 && params.lifecycleFailure === undefined
            && Math.round(passRate * 100) >= Math.round(params.passThreshold * 100) ? 'passed' : 'failed',
        skipReason: null,
        passThreshold: params.passThreshold,
        passRate,
        trials: params.trials,
        ...(params.plannedTrialCount === undefined ? {} : {plannedTrialCount: trialCount, unstartedTrialCount}),
        ...(params.lifecycleFailure === undefined ? {} : {lifecycleFailure: params.lifecycleFailure}),
        latencyMs: latencies.length > 0
            ? {
                mean: Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length),
                p50: latencies[Math.floor((latencies.length - 1) / 2)],
                max: latencies[latencies.length - 1],
            }
            : null,
        tokens: sumTokens(params.trials.map((trial) => trial.tokens)),
        provenance: resolveSubjectProvenance(
            params.subject,
            params.trials,
            params.subjectProvenanceOverride,
        ),
    };
}

export function buildFixtureSetupFailureCellResult(params: {
    caseId: string;
    subject: EvalCellResult['subject'];
    provider: EvalProvider;
    passThreshold: number;
    requestedRuntimeMode: EvalRuntimeMode;
    error: unknown;
    failureKind?: 'fixture_setup' | 'cell_cancelled' | 'cell_cleanup';
    subjectProvenanceOverride?: EvalSubjectProvenanceOverride;
}): EvalCellResult {
    const failureKind = params.failureKind ?? 'fixture_setup';
    const errorMessage = formatFixtureSetupError(params.error, failureKind);
    const cell = buildCellResult({
        caseId: params.caseId,
        subject: params.subject,
        provider: params.provider,
        passThreshold: params.passThreshold,
        subjectProvenanceOverride: params.subjectProvenanceOverride,
        trials: [{
            ok: false,
            latencyMs: 0,
            executionInput: fixtureSetupExecutionInput(params.subject, params.requestedRuntimeMode),
            runIds: [],
            workflowRunId: null,
            continuationId: null,
            tokens: {input: null, cachedInput: null, output: null},
            checks: [{
                step: 0,
                kind: failureKind,
                ok: false,
                detail: errorMessage,
            }],
            output: null,
            workflowOutcome: null,
            agentRuns: [],
            agentRunsTruncated: false,
            workflow: null,
            error: errorMessage,
        }],
    });
    return cell.status === 'failed' ? cell : {...cell, status: 'failed'};
}

export async function acquireEvalFixtureWithReportFailure<T>(params: {
    acquire: () => Promise<T>;
    recordFailure: (error: unknown) => void;
}): Promise<T> {
    try {
        return await params.acquire();
    } catch (error) {
        params.recordFailure(error);
        throw error;
    }
}

function fixtureSetupExecutionInput(
    subject: EvalCellResult['subject'],
    requestedRuntimeMode: EvalRuntimeMode,
): EvalExecutionInput {
    if (subject.kind === 'agent') {
        return {
            kind: 'agent',
            agentName: subject.name,
            requestedRuntimeMode,
            steps: [],
        };
    }
    if (subject.kind === 'workflow') {
        return {
            kind: 'workflow',
            workflowName: subject.name,
            requestedRuntimeMode,
            inputs: {},
        };
    }
    return {
        kind: 'dynamic_workflow',
        prompt: '[fixture setup failed before execution]',
        requestedRuntimeMode,
        approvals: null,
        actualRuntimeMode: null,
    };
}

function formatFixtureSetupError(error: unknown, failureKind: string): string {
    const rawMessage = error instanceof Error
        ? error.message
        : typeof error === 'string'
            ? error
            : 'unknown fixture setup error';
    const redacted = rawMessage
        .replace(
            /(["']?)(?:authorization|proxy-authorization)\1\s*[:=]\s*(["']?)(?:bearer|basic)\s+[^"'\s,;}&]+\2/giu,
            '[REDACTED]',
        )
        .replace(
            /(["']?)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|password|token|secret)\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/giu,
            '[REDACTED]',
        )
        .replace(/\b(?:sk-ant-|sk-|gh[pousr]_)[a-z0-9_-]{8,}\b/giu, '[REDACTED]');
    return `${failureKind === 'fixture_setup' ? 'fixture setup failed' : failureKind}: ${redacted.slice(0, 2_000)}`;
}

export type EvalReportArtifactPaths = {
    jsonPath: string;
    htmlPath: string;
};

const EvalRunMarkerSchema = z.string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const EvalAllowParallelSchema = z.preprocess(
    (value) => {
        if (value === undefined) return 'false';
        if (typeof value !== 'string') return value;
        return value.trim().toLowerCase() || 'false';
    },
    z.enum(['true', 'false']),
);

export function resolveEvalArtifactsDir(
    artifactsDir: string,
    env: NodeJS.ProcessEnv,
): string {
    const allowParallel = EvalAllowParallelSchema.safeParse(env.EVAL_ALLOW_PARALLEL);
    if (!allowParallel.success) {
        throw new Error('EVAL_ALLOW_PARALLEL must be "true" or "false"');
    }
    if (allowParallel.data === 'false') return artifactsDir;
    const runMarker = EvalRunMarkerSchema.safeParse(env.EVAL_RUN_MARKER);
    if (!runMarker.success) {
        throw new Error(
            'EVAL_ALLOW_PARALLEL=true requires EVAL_RUN_MARKER to be a valid eval run marker',
        );
    }
    return path.join(artifactsDir, runMarker.data);
}

export function writeReportArtifacts(
    report: EvalReport,
    artifactsDir: string,
): EvalReportArtifactPaths {
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const jsonPath = path.join(artifactsDir, `eval-report-${stamp}.json`);
    const htmlPath = path.join(artifactsDir, `eval-report-${stamp}.html`);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const html = renderEvalReportHtml(report);
    fs.mkdirSync(artifactsDir, {recursive: true});
    fs.writeFileSync(jsonPath, json, 'utf8');
    fs.writeFileSync(htmlPath, html, 'utf8');
    fs.writeFileSync(path.join(artifactsDir, 'eval-report.json'), json, 'utf8');
    fs.writeFileSync(path.join(artifactsDir, 'eval-report.html'), html, 'utf8');
    return {jsonPath, htmlPath};
}

export function writeCellCheckpoint(report: EvalReport, cell: EvalCellResult, artifactsDir: string): string {
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const identity = [cell.caseId, cell.subject.kind, cell.subject.name, cell.provider]
        .map(encodeURIComponent).join('-');
    const filePath = path.join(artifactsDir, `eval-cell-${stamp}-${identity}.json`);
    fs.mkdirSync(artifactsDir, {recursive: true});
    fs.writeFileSync(filePath, `${JSON.stringify({
        kind: 'cell_checkpoint',
        suiteComplete: false,
        recordedAt: report.finishedAt,
        runtimeMode: report.runtimeMode,
        imageId: report.imageId,
        workerImageId: report.workerImageId,
        caseDefinition: report.caseDefinitions.find(({id}) => id === cell.caseId) ?? null,
        cell,
    }, null, 2)}\n`, 'utf8');
    return filePath;
}

type TrialCheckpointBase = {
    kind: 'trial_checkpoint';
    status: 'started' | 'completed';
    recordedAt: string;
    runtimeMode: EvalRuntimeMode;
    imageId: string | null;
    workerImageId: string | null;
    caseId: string;
    subject: EvalSubject;
    provider: EvalProvider;
    trialIndex: number;
    caseDefinition: EvalCase | null;
};

export function writeTrialStartedCheckpoint(
    report: EvalReport,
    cell: Pick<EvalCellResult, 'caseId' | 'subject' | 'provider'>,
    trialIndex: number,
    artifactsDir: string,
): string {
    return writeTrialCheckpoint(report, cell, trialIndex, artifactsDir, {
        status: 'started',
    });
}

export function writeTrialCompletedCheckpoint(
    report: EvalReport,
    cell: Pick<EvalCellResult, 'caseId' | 'subject' | 'provider'>,
    trialIndex: number,
    result: EvalTrialResult,
    artifactsDir: string,
): string {
    return writeTrialCheckpoint(report, cell, trialIndex, artifactsDir, {
        status: 'completed',
        result,
    });
}

function writeTrialCheckpoint(
    report: EvalReport,
    cell: Pick<EvalCellResult, 'caseId' | 'subject' | 'provider'>,
    trialIndex: number,
    artifactsDir: string,
    payload: {status: 'started'} | {status: 'completed'; result: EvalTrialResult},
): string {
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const identity = [cell.caseId, cell.subject.kind, cell.subject.name, cell.provider, String(trialIndex)]
        .map(encodeURIComponent).join('-');
    const filePath = path.join(artifactsDir, `eval-trial-${stamp}-${identity}-${payload.status}.json`);
    const base: TrialCheckpointBase = {
        kind: 'trial_checkpoint',
        status: payload.status,
        recordedAt: new Date().toISOString(),
        runtimeMode: report.runtimeMode,
        imageId: report.imageId,
        workerImageId: report.workerImageId,
        caseId: cell.caseId,
        subject: cell.subject,
        provider: cell.provider,
        trialIndex,
        caseDefinition: report.caseDefinitions.find(({id}) => id === cell.caseId) ?? null,
    };
    const document = 'result' in payload ? {...base, result: payload.result} : base;
    fs.mkdirSync(artifactsDir, {recursive: true});
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
        fs.linkSync(temporaryPath, filePath);
    } finally {
        fs.rmSync(temporaryPath, {force: true});
    }
    return filePath;
}

export function formatCellFailure(cell: EvalCellResult): string {
    const lines: string[] = [
        `cell ${cell.caseId} [${cell.subject.kind}:${cell.subject.name}/${cell.provider}] pass-rate ${cell.passRate} below threshold ${cell.passThreshold}`,
    ];
    if (cell.lifecycleFailure) lines.push(`  ${cell.lifecycleFailure.kind}: ${cell.lifecycleFailure.message}`);
    if (cell.unstartedTrialCount) lines.push(`  ${cell.unstartedTrialCount} planned trial(s) were not started`);
    for (const [index, trial] of cell.trials.entries()) {
        if (trial.ok) continue;
        const workflowError = trial.workflowOutcome?.error;
        if (workflowError) {
            lines.push(`  trial ${index}: workflow ${workflowError.code}: ${workflowError.message}`);
        }
        for (const run of trial.agentRuns) {
            if (!run.failure) continue;
            lines.push(
                `  trial ${index} agent ${run.agent} (#${run.runId}) `
                + `failed ${run.failure.code}: ${run.failure.message}`,
            );
        }
        if (trial.error) {
            lines.push(`  trial ${index}: error: ${trial.error}`);
        }
        for (const check of trial.checks) {
            if (check.ok) continue;
            lines.push(`  trial ${index} step ${check.step} ${check.label ?? check.kind}: ${check.detail ?? 'failed'}`);
        }
    }
    return lines.join('\n');
}

export function formatSummary(report: EvalReport): string {
    const lines: string[] = [];
    const header = ['case', 'subject', 'provider', 'status', 'pass-rate', 'latency p50', 'tokens in/cached/out'];
    const rows = report.cells.map((cell) => [
        cell.caseId,
        `${cell.subject.kind}:${cell.subject.name}`,
        cell.provider,
        cell.status,
        cell.passRate === null
            ? '-'
            : `${Math.round(cell.passRate * 100)}% (need ${Math.round(cell.passThreshold * 100)}%)`,
        cell.latencyMs ? `${cell.latencyMs.p50}ms` : '-',
        cell.tokens
            ? `${cell.tokens.input ?? '-'}/${cell.tokens.cachedInput ?? '-'}/${cell.tokens.output ?? '-'}`
            : '-',
    ]);
    const widths = header.map((title, column) =>
        Math.max(title.length, ...rows.map((row) => row[column].length))
    );
    const renderRow = (row: string[]): string =>
        row.map((value, column) => value.padEnd(widths[column])).join('  ');
    lines.push(renderRow(header));
    lines.push(widths.map((width) => '-'.repeat(width)).join('  '));
    for (const row of rows) lines.push(renderRow(row));
    lines.push('');
    lines.push(`cells: ${report.totals.cells}, passed: ${report.totals.passed}, failed: ${report.totals.failed}, skipped: ${report.totals.skipped}`);
    return lines.join('\n');
}

function sumTokens(tokens: EvalTrialTokens[]): EvalTrialTokens | null {
    if (tokens.length === 0) return null;
    const sumOrNull = (values: Array<number | null>): number | null => {
        const known = values.filter((value): value is number => value !== null);
        return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
    };
    return {
        input: sumOrNull(tokens.map((token) => token.input)),
        cachedInput: sumOrNull(tokens.map((token) => token.cachedInput)),
        output: sumOrNull(tokens.map((token) => token.output)),
    };
}

const sourceProvenanceCache = new Map<string, Pick<
    EvalSubjectProvenance,
    'sourcePath' | 'configHash'
>>();

function resolveSubjectProvenance(
    subject: EvalCellResult['subject'],
    trials: readonly EvalTrialResult[],
    subjectProvenanceOverride?: EvalSubjectProvenanceOverride,
): EvalSubjectProvenance {
    const source = subjectProvenanceOverride ?? resolveCachedSubjectSource(subject);
    const workflow = subject.kind === 'workflow'
        ? trials.find((trial) => trial.workflow !== null)?.workflow ?? null
        : null;
    return {
        sourcePath: source.sourcePath,
        configHash: source.configHash ?? workflow?.workflowGraphHash ?? null,
        catalogSnapshotId: workflow?.catalogSnapshotId ?? null,
        catalogSnapshotHash: workflow?.catalogSnapshotHash ?? null,
        workflowGraphHash: workflow?.workflowGraphHash ?? null,
    };
}

function resolveCachedSubjectSource(
    subject: EvalCellResult['subject'],
): Pick<EvalSubjectProvenance, 'sourcePath' | 'configHash'> {
    const cacheKey = `${subject.kind}:${subject.name}`;
    let source = sourceProvenanceCache.get(cacheKey);
    if (!source) {
        source = resolveSubjectSource(subject);
        sourceProvenanceCache.set(cacheKey, source);
    }
    return source;
}

function resolveSubjectSource(
    subject: EvalCellResult['subject'],
): Pick<EvalSubjectProvenance, 'sourcePath' | 'configHash'> {
    const candidates = subject.kind !== 'workflow'
        ? [
            path.resolve(`test/eval/overlay/agents/${subject.name}.yaml`),
            path.resolve(`agents/${subject.name}.yaml`),
        ]
        : findWorkflowSources(path.resolve('packages'), subject.name);
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        return {
            sourcePath: path.relative(process.cwd(), candidate),
            configHash: hashSubjectSource(candidate),
        };
    }
    return {sourcePath: null, configHash: null};
}

function findWorkflowSources(catalogRoot: string, workflowName: string): string[] {
    if (!fs.existsSync(catalogRoot)) return [];
    const matches: string[] = [];
    for (const file of findAllFiles(catalogRoot)) {
        if (path.basename(file) !== 'workflow.yaml') continue;
        const source = fs.readFileSync(file, 'utf8');
        const document = loadYaml(source, {schema: JSON_SCHEMA});
        if (isRecord(document) && document.name === workflowName) matches.push(file);
    }
    return matches.sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hashSubjectSource(entrypoint: string): string {
    const hash = createHash('sha256');
    const directory = path.dirname(entrypoint);
    for (const file of findAllFiles(directory)) {
        hash.update(path.relative(directory, file));
        hash.update('\0');
        hash.update(fs.readFileSync(file));
        hash.update('\0');
    }
    return `sha256:${hash.digest('hex')}`;
}

function findAllFiles(root: string): string[] {
    const files: string[] = [];
    const pending = [root];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!current) continue;
        for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
            const candidate = path.join(current, entry.name);
            if (entry.isDirectory()) pending.push(candidate);
            else if (entry.isFile()) files.push(candidate);
        }
    }
    return files.sort();
}

function localGitCommit(): string | null {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim() || null;
    } catch {
        return null;
    }
}
