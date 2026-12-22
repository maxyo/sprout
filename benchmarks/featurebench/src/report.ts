import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {AttemptCheckpointSchema, type AttemptCheckpoint, type TokenUsage} from './contracts';
import type {RunArtifacts} from './artifacts';

const InstanceResultSchema = z.object({
    n_attempt: z.number().int().positive(),
    patch_exists: z.boolean(),
    patch_successfully_applied: z.boolean(),
    resolved: z.boolean(),
    pass_rate: z.number().min(0).max(1),
    error: z.string().optional(),
}).passthrough();

const InstanceReportSchema = z.record(z.string(), InstanceResultSchema);

export type ComparisonReport = {
    schemaVersion: 2;
    generatedAt: string;
    official: {
        p0: unknown;
        p1: unknown;
    };
    flow: {
        attempts: number;
        completed: number;
        failed: number;
        failureStages: Record<string, number>;
        stageTelemetry: Record<string, {
            runs: number;
            durationMs: number;
            tokens: TokenUsage;
        }>;
    };
    transitionTotals: {
        attempts: number;
        evaluatedBoth: number;
        comparable: number;
        excludedMissingEvaluation: number;
        excludedFlowFailed: number;
        excludedIncompleteReview: number;
        improved: number;
        regressed: number;
        unchangedResolved: number;
        unchangedUnresolved: number;
        passRateImproved: number;
        passRateRegressed: number;
        passRateUnchanged: number;
    };
    transitions: Array<{
        instanceId: string;
        attempt: number;
        flowStatus: string;
        repairDisposition: string | null;
        comparable: boolean;
        comparisonExclusionReason: 'missing_evaluation' | 'flow_failed' | 'incomplete_review' | null;
        p0: EvaluationPoint | null;
        p1: EvaluationPoint | null;
    }>;
};

type EvaluationPoint = {
    resolved: boolean;
    passRate: number;
    patchExists: boolean;
    patchApplied: boolean;
    error: string | null;
};

export function generateReport(artifacts: RunArtifacts): {
    report: ComparisonReport;
    jsonFile: string;
    htmlFile: string;
} {
    const checkpoints = readCheckpoints(artifacts);
    const p0Summary = readJsonIfPresent(path.join(artifacts.baseline, 'report.json'));
    const p1Summary = readJsonIfPresent(path.join(artifacts.reviewed, 'report.json'));
    const p0 = readInstanceResults(artifacts.baseline);
    const p1 = readInstanceResults(artifacts.reviewed);
    const transitions = checkpoints.map((checkpoint) => {
        const p0Point = p0.get(resultKey(checkpoint.instanceId, checkpoint.attempt)) ?? null;
        const p1Point = p1.get(resultKey(checkpoint.instanceId, checkpoint.attempt)) ?? null;
        const comparisonExclusionReason = exclusionReason(checkpoint, p0Point, p1Point);
        return {
            instanceId: checkpoint.instanceId,
            attempt: checkpoint.attempt,
            flowStatus: checkpoint.status,
            repairDisposition: checkpoint.repairDisposition,
            comparable: comparisonExclusionReason === null,
            comparisonExclusionReason,
            p0: p0Point,
            p1: p1Point,
        };
    });
    const report: ComparisonReport = {
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        official: {p0: p0Summary, p1: p1Summary},
        flow: flowSummary(checkpoints),
        transitionTotals: summarizeTransitions(transitions),
        transitions,
    };
    const jsonFile = path.join(artifacts.root, 'comparison-report.json');
    const htmlFile = path.join(artifacts.root, 'comparison-report.html');
    fs.writeFileSync(jsonFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(htmlFile, renderHtml(report), 'utf8');
    return {report, jsonFile, htmlFile};
}

function summarizeTransitions(
    transitions: ComparisonReport['transitions'],
): ComparisonReport['transitionTotals'] {
    const totals = {
        attempts: transitions.length,
        evaluatedBoth: 0,
        comparable: 0,
        excludedMissingEvaluation: 0,
        excludedFlowFailed: 0,
        excludedIncompleteReview: 0,
        improved: 0,
        regressed: 0,
        unchangedResolved: 0,
        unchangedUnresolved: 0,
        passRateImproved: 0,
        passRateRegressed: 0,
        passRateUnchanged: 0,
    };
    for (const transition of transitions) {
        if (transition.p0 === null || transition.p1 === null) {
            totals.excludedMissingEvaluation += 1;
            continue;
        }
        totals.evaluatedBoth += 1;
        if (!transition.comparable) {
            if (transition.comparisonExclusionReason === 'flow_failed') totals.excludedFlowFailed += 1;
            else totals.excludedIncompleteReview += 1;
            continue;
        }
        totals.comparable += 1;
        if (!transition.p0.resolved && transition.p1.resolved) totals.improved += 1;
        else if (transition.p0.resolved && !transition.p1.resolved) totals.regressed += 1;
        else if (transition.p0.resolved) totals.unchangedResolved += 1;
        else totals.unchangedUnresolved += 1;
        if (transition.p1.passRate > transition.p0.passRate) totals.passRateImproved += 1;
        else if (transition.p1.passRate < transition.p0.passRate) totals.passRateRegressed += 1;
        else totals.passRateUnchanged += 1;
    }
    return totals;
}

function exclusionReason(
    checkpoint: AttemptCheckpoint,
    p0: EvaluationPoint | null,
    p1: EvaluationPoint | null,
): ComparisonReport['transitions'][number]['comparisonExclusionReason'] {
    if (p0 === null || p1 === null) return 'missing_evaluation';
    if (checkpoint.status === 'flow_failed') return 'flow_failed';
    const reviewCompleted = checkpoint.stages.review?.status === 'completed';
    const repairCompleted = checkpoint.repairDisposition === 'applied'
        || checkpoint.repairDisposition === 'no_actionable_findings';
    return checkpoint.mode === 'plan-develop-review-fix' && reviewCompleted && repairCompleted
        ? null
        : 'incomplete_review';
}

function readCheckpoints(artifacts: RunArtifacts): AttemptCheckpoint[] {
    return fs.readdirSync(artifacts.checkpoints, {withFileTypes: true})
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => AttemptCheckpointSchema.parse(
            JSON.parse(fs.readFileSync(path.join(artifacts.checkpoints, entry.name), 'utf8')) as unknown,
        ))
        .sort((left, right) => left.instanceId.localeCompare(right.instanceId)
            || left.attempt - right.attempt);
}

function readInstanceResults(directory: string): Map<string, EvaluationPoint> {
    const root = path.join(directory, 'eval_outputs');
    const results = new Map<string, EvaluationPoint>();
    if (!fs.existsSync(root)) return results;
    for (const instance of fs.readdirSync(root, {withFileTypes: true})) {
        if (!instance.isDirectory()) continue;
        const instanceDirectory = path.join(root, instance.name);
        for (const attempt of fs.readdirSync(instanceDirectory, {withFileTypes: true})) {
            if (!attempt.isDirectory()) continue;
            const file = path.join(instanceDirectory, attempt.name, 'report.json');
            if (!fs.existsSync(file)) continue;
            const parsed = InstanceReportSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
            for (const [instanceId, result] of Object.entries(parsed)) {
                results.set(resultKey(instanceId, result.n_attempt), {
                    resolved: result.resolved,
                    passRate: result.pass_rate,
                    patchExists: result.patch_exists,
                    patchApplied: result.patch_successfully_applied,
                    error: result.error ?? null,
                });
            }
        }
    }
    return results;
}

function flowSummary(checkpoints: AttemptCheckpoint[]): ComparisonReport['flow'] {
    const failureStages: Record<string, number> = {};
    const stageTelemetry: ComparisonReport['flow']['stageTelemetry'] = {};
    for (const checkpoint of checkpoints) {
        if (checkpoint.failureStage !== null) {
            failureStages[checkpoint.failureStage] = (failureStages[checkpoint.failureStage] ?? 0) + 1;
        }
        const histories = Object.keys(checkpoint.stageHistory).length > 0
            ? checkpoint.stageHistory
            : Object.fromEntries(Object.entries(checkpoint.stages).map(([name, stage]) => [name, [stage]]));
        for (const [name, stages] of Object.entries(histories)) {
            for (const stage of stages) {
                const telemetry = stageTelemetry[name] ?? {
                    runs: 0,
                    durationMs: 0,
                    tokens: {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0},
                };
                telemetry.runs += 1;
                telemetry.durationMs += stage.durationMs ?? 0;
                telemetry.tokens.inputTokens += stage.tokens.inputTokens;
                telemetry.tokens.cachedInputTokens += stage.tokens.cachedInputTokens;
                telemetry.tokens.outputTokens += stage.tokens.outputTokens;
                stageTelemetry[name] = telemetry;
            }
        }
    }
    return {
        attempts: checkpoints.length,
        completed: checkpoints.filter(({status}) => status === 'completed').length,
        failed: checkpoints.filter(({status}) => status === 'flow_failed').length,
        failureStages,
        stageTelemetry,
    };
}

function readJsonIfPresent(file: string): unknown {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as unknown : null;
}

function resultKey(instanceId: string, attempt: number): string {
    return `${instanceId}\u0000${attempt}`;
}

function renderHtml(report: ComparisonReport): string {
    const rows = report.transitions.map((transition) => `<tr>
<td>${escapeHtml(transition.instanceId)}</td><td>${transition.attempt}</td>
<td>${escapeHtml(transition.flowStatus)}</td><td>${escapeHtml(transition.repairDisposition ?? '—')}</td><td>${transition.comparable ? 'yes' : escapeHtml(transition.comparisonExclusionReason ?? 'no')}</td>
${pointCells(transition.p0)}${pointCells(transition.p1)}
</tr>`).join('\n');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sprout FeatureBench report</title>
<style>body{font:14px system-ui,sans-serif;max-width:1280px;margin:32px auto;padding:0 16px;color:#18202a}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccd3da;padding:8px;text-align:left}th{background:#eef2f5}code,pre{background:#f5f7f9;padding:2px 4px}pre{overflow:auto}.ok{color:#08783e}.bad{color:#b42318}</style>
</head><body><h1>Sprout FeatureBench</h1>
<p>Generated ${escapeHtml(report.generatedAt)}. Flow: ${report.flow.completed}/${report.flow.attempts} completed, ${report.flow.failed} failed.</p>
<p>P0→P1 (${report.transitionTotals.comparable} comparable; ${report.transitionTotals.evaluatedBoth} graded both): ${report.transitionTotals.improved} resolved improvements, ${report.transitionTotals.regressed} regressions; F2P pass rate ${report.transitionTotals.passRateImproved} improved, ${report.transitionTotals.passRateRegressed} regressed, ${report.transitionTotals.passRateUnchanged} unchanged.</p>
<table><thead><tr><th>Instance</th><th>Attempt</th><th>Flow</th><th>Repair</th><th>Comparable</th><th>P0 resolved</th><th>P0 F2P</th><th>P1 resolved</th><th>P1 F2P</th></tr></thead>
<tbody>${rows}</tbody></table>
<h2>Official P0 summary</h2><pre>${escapeHtml(JSON.stringify(report.official.p0, null, 2))}</pre>
<h2>Official P1 summary</h2><pre>${escapeHtml(JSON.stringify(report.official.p1, null, 2))}</pre>
<h2>Stage telemetry</h2><pre>${escapeHtml(JSON.stringify(report.flow.stageTelemetry, null, 2))}</pre>
</body></html>\n`;
}

function pointCells(point: EvaluationPoint | null): string {
    if (point === null) return '<td>—</td><td>—</td>';
    const label = point.resolved ? 'yes' : 'no';
    return `<td class="${point.resolved ? 'ok' : 'bad'}">${label}</td><td>${(point.passRate * 100).toFixed(1)}%</td>`;
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/gu, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character] ?? character);
}
