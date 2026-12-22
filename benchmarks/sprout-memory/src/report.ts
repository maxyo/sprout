import {
    escapeHtml,
    paginateRecords,
    renderHtmlDocument,
    renderTable,
} from '../../shared/src/report-scaffold';
import {
    CaseCheckpointSchema,
    RunManifestSchema,
    type CaseCheckpoint,
    type EvaluationLayer,
    type ResultClassification,
    type RunManifest,
} from './contracts';
import {assertManifestIntegrity} from './manifest';

const CASES_PER_PAGE = 50;

const REPORT_STYLE = `
.eyebrow{text-transform:uppercase;letter-spacing:.08em;color:var(--muted);font-size:12px}
h1{margin:.15rem 0;font-size:28px}
h2{margin:28px 0 12px;font-size:20px}
.header{display:flex;justify-content:space-between;gap:20px;align-items:flex-start;flex-wrap:wrap}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:12px;margin:22px 0}
.card,.panel,details{background:var(--bg);border:1px solid var(--line);border-radius:10px}
.card{padding:14px}
.card b{display:block;font-size:24px}
.good{color:#0a7f47}
.bad{color:#b42318}
.warn{color:#a15c00}
@media (prefers-color-scheme: dark){.good{color:#5bd49b}.bad{color:#ff8177}.warn{color:#ffbd66}}
.panel{padding:14px;overflow:auto}
.pill{display:inline-block;border-radius:999px;padding:2px 8px;border:1px solid var(--line);font-size:12px;white-space:nowrap}
.fingerprint{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}
.case-list{display:grid;gap:10px}
details{padding:0 14px}
summary{cursor:pointer;padding:12px 0;font-weight:650}
.case-grid{display:grid;grid-template-columns:minmax(130px,220px) 1fr;gap:8px 16px;padding:0 0 14px}
.case-body{display:grid;gap:16px;padding:0 0 16px}
.case-body h3{margin:0 0 8px;font-size:15px}
.turn-list,.probe-list,.memory-list{display:grid;gap:12px}
.turn-card,.probe-card,.memory-card{overflow:hidden;border:1px solid var(--line);border-radius:10px;background:rgba(127,127,127,.035)}
.turn-header,.probe-header,.memory-header{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 18px;padding:11px 13px;border-bottom:1px solid var(--line)}
.turn-content,.probe-content,.memory-content{padding:12px}
.table-scroll{max-width:100%;overflow:auto}
table.message-table{min-width:900px;table-layout:fixed}
.message-table th:nth-child(1){width:165px}.message-table th:nth-child(2){width:190px}.message-table th:nth-child(3){width:30%}.message-table th:nth-child(4){width:180px}.message-table th:nth-child(5){width:180px}
.message-cell{white-space:pre-wrap;overflow-wrap:anywhere;vertical-align:top}
.audit-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:12px}
.audit-block{min-width:0;padding:10px;border:1px solid var(--line);border-radius:9px;background:var(--bg)}
.audit-block.wide{grid-column:1/-1}
.audit-block h4{margin:0 0 6px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.audit-disclosure{margin-top:7px;padding:0 9px;background:rgba(127,127,127,.06)}
.audit-disclosure>summary{padding:7px 0;font-size:12px}
.record-grid{display:grid;gap:8px}.record{padding:9px;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.failed-check{color:#b42318;margin-bottom:6px}
@media (prefers-color-scheme: dark){.failed-check{color:#ff8177}}
pre{max-height:420px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:rgba(127,127,127,.12);padding:9px;border-radius:7px;font-size:12px;margin:4px 0}
@media(max-width:700px){.case-grid,.audit-grid{grid-template-columns:1fr}.audit-block.wide{grid-column:auto}}
`.trim();

export type ReportInput = {
    manifest: RunManifest;
    checkpoints: readonly CaseCheckpoint[];
};

type ValidatedReport = {
    manifest: RunManifest;
    checkpoints: CaseCheckpoint[];
};

export type ReportSummary = {
    checkpoints: number;
    completed: number;
    gateFailures: number;
    classifications: Partial<Record<ResultClassification, number>>;
    calibration: {
        present: number;
        falseAbstentions: number;
        absent: number;
        fabrications: number;
    };
    layers: AggregateRow[];
    directions: AggregateRow[];
    profiles: AggregateRow[];
    metrics: MetricDistribution[];
    memory: {
        sourceMessages: number;
        formationTurns: number;
        finalEntries: number;
        finalFacts: number;
        createdEntries: number;
        createdFacts: number;
        formationTokens: {input: number; cachedInput: number; output: number};
        judgeTokens: {input: number; cachedInput: number; output: number};
    };
};

export function summarizeReport(input: ReportInput): ReportSummary {
    const {checkpoints} = validate(input);
    const classifications = countBy(
        checkpoints.flatMap((checkpoint) =>
            checkpoint.classification === null ? [] : [checkpoint.classification]),
    );
    const probeResults = checkpoints.flatMap((checkpoint) => checkpoint.probes);
    const presentProbes = probeResults.filter((probe) => probe.calibration === 'present');
    const absentProbes = probeResults.filter((probe) => probe.calibration === 'absent');
    return {
        checkpoints: checkpoints.length,
        completed: checkpoints.filter((checkpoint) => checkpoint.status === 'completed').length,
        gateFailures: (classifications.failed ?? 0) + (classifications.stale_expected_red ?? 0),
        classifications,
        calibration: {
            present: presentProbes.length,
            falseAbstentions: presentProbes.filter((probe) =>
                probe.calibrationResult === 'false_abstention').length,
            absent: absentProbes.length,
            fabrications: absentProbes.filter((probe) =>
                probe.calibrationResult === 'fabrication').length,
        },
        layers: aggregateLayers(checkpoints),
        directions: aggregateDimensions(checkpoints, 'direction'),
        profiles: aggregateDimensions(checkpoints, 'profile'),
        metrics: metricDistributions(checkpoints),
        memory: memorySummary(checkpoints),
    };
}

/** report.json: the manifest, every checkpoint and the derived summary, machine-readable. */
export function renderReportJson(input: ReportInput): {
    schemaVersion: number;
    manifest: RunManifest;
    summary: ReportSummary;
    checkpoints: CaseCheckpoint[];
} {
    const {manifest, checkpoints} = validate(input);
    return {
        schemaVersion: manifest.schemaVersion,
        manifest,
        summary: summarizeReport({manifest, checkpoints}),
        checkpoints,
    };
}

export function renderStandaloneHtmlReport(input: ReportInput): string {
    const {manifest, checkpoints} = validate(input);
    const summary = summarizeReport({manifest, checkpoints});
    const expectedRows = checkpoints.filter((checkpoint) =>
        checkpoint.classification === 'expected_red'
        || checkpoint.classification === 'unexpected_green'
        || checkpoint.classification === 'stale_expected_red');
    const pages = paginateRecords(checkpoints, CASES_PER_PAGE);
    const body = [
        '<main>',
        `<header class="header"><div><div class="eyebrow">Sprout Memory Benchmark</div>`
        + `<h1>${escapeHtml(manifest.runId)}</h1><div class="muted">`
        + `${escapeHtml(manifest.tier)} &middot; ${escapeHtml(manifest.retrievalProfile)} &middot; codex`
        + `</div></div><div class="fingerprint">${escapeHtml(manifest.runFingerprint)}</div></header>`,
        '<section class="cards">',
        summaryCard('Checkpoints', summary.checkpoints),
        summaryCard('Completed', summary.completed, summary.completed === summary.checkpoints ? 'good' : 'warn'),
        summaryCard('Gate failures', summary.gateFailures, summary.gateFailures === 0 ? 'good' : 'bad'),
        summaryCard('Expected red', summary.classifications.expected_red ?? 0, 'warn'),
        summaryCard('Unexpected green', summary.classifications.unexpected_green ?? 0, 'good'),
        summaryCard('Stale expected red', summary.classifications.stale_expected_red ?? 0, 'bad'),
        summaryCard('Source messages', summary.memory.sourceMessages),
        summaryCard('Formation turns', summary.memory.formationTurns),
        summaryCard('Final memory entries', summary.memory.finalEntries),
        summaryCard('Final Fact entries', summary.memory.finalFacts),
        summaryCard('Entries created', summary.memory.createdEntries),
        summaryCard('Facts saved', summary.memory.createdFacts),
        summaryCard('Formation input tokens', summary.memory.formationTokens.input),
        summaryCard('Formation cached input', summary.memory.formationTokens.cachedInput),
        summaryCard('Formation output tokens', summary.memory.formationTokens.output),
        summaryCard('Judge input tokens', summary.memory.judgeTokens.input),
        summaryCard('Judge cached input', summary.memory.judgeTokens.cachedInput),
        summaryCard('Judge output tokens', summary.memory.judgeTokens.output),
        summaryCard(
            'False abstention',
            summary.calibration.falseAbstentions,
            summary.calibration.falseAbstentions === 0 ? 'good' : 'bad',
        ),
        summaryCard(
            'Fabrication',
            summary.calibration.fabrications,
            summary.calibration.fabrications === 0 ? 'good' : 'bad',
        ),
        '</section>',
        '<h2>Run identity</h2>',
        `<section class="panel">${runIdentityTable(manifest)}</section>`,
        '<h2>Results by layer</h2>',
        `<section class="panel">${aggregateTable(summary.layers)}</section>`,
        '<h2>Results by direction</h2>',
        `<section class="panel">${aggregateTable(summary.directions)}</section>`,
        '<h2>Results by retrieval profile</h2>',
        `<section class="panel">${aggregateTable(summary.profiles)}</section>`,
        '<h2>Calibration</h2>',
        `<section class="panel">${calibrationTable(summary.calibration)}</section>`,
        '<h2>Efficiency metrics</h2>',
        `<section class="panel">${metricTable(summary.metrics)}</section>`,
        '<h2>Expected-red tracking</h2>',
        `<section class="panel">${expectedRedTable(expectedRows)}</section>`,
        '<h2>Case trials</h2>',
        pages.length === 0
            ? '<section class="panel muted">No checkpoints.</section>'
            : pages.map((page, index) => `<section class="case-list">`
                + (pages.length === 1 ? '' : `<div class="muted">Page ${String(index + 1)} of ${String(pages.length)}</div>`)
                + page.map(caseDetails).join('')
                + '</section>').join('\n'),
        '</main>',
    ].join('\n');
    return renderHtmlDocument({
        title: `Sprout Memory ${manifest.runId}`,
        style: REPORT_STYLE,
        body,
    });
}

function validate(input: ReportInput): ValidatedReport {
    const manifest = RunManifestSchema.parse(input.manifest);
    assertManifestIntegrity(manifest);
    const checkpoints = input.checkpoints.map((checkpoint) => CaseCheckpointSchema.parse(checkpoint));
    for (const checkpoint of checkpoints) {
        if (checkpoint.runFingerprint !== manifest.runFingerprint) {
            throw new Error(`Checkpoint ${String(checkpoint.caseId)} does not belong to this manifest`);
        }
    }
    return {manifest, checkpoints};
}

export type AggregateRow = {
    name: string;
    total: number;
    passed: number;
    failed: number;
    notApplicable: number;
};

export type MetricDistribution = {
    key: string;
    phase: string;
    name: string;
    unit: string;
    samples: number;
    min: number;
    p50: number;
    p95: number;
    max: number;
};

function aggregateLayers(checkpoints: readonly CaseCheckpoint[]): AggregateRow[] {
    const layers: EvaluationLayer[] = ['answer', 'memory', 'longitudinal', 'efficiency'];
    return layers.map((layer) => {
        const results = checkpoints.flatMap((checkpoint) =>
            checkpoint.layers.filter((item) => item.layer === layer));
        return {
            name: layer,
            total: results.length,
            passed: results.filter((result) => result.status === 'passed').length,
            failed: results.filter((result) => result.status === 'failed' || result.status === 'error').length,
            notApplicable: results.filter((result) => result.status === 'not_applicable').length,
        };
    });
}

function aggregateDimensions(
    checkpoints: readonly CaseCheckpoint[],
    dimension: 'direction' | 'profile',
): AggregateRow[] {
    const groups = new Map<string, CaseCheckpoint[]>();
    for (const checkpoint of checkpoints) {
        const key = dimension === 'direction'
            ? `Direction ${String(checkpoint.direction)}`
            : checkpoint.retrievalProfile;
        const values = groups.get(key) ?? [];
        values.push(checkpoint);
        groups.set(key, values);
    }
    return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([name, values]) => ({
        name,
        total: values.length,
        passed: values.filter((value) =>
            value.classification === 'passed' || value.classification === 'unexpected_green').length,
        failed: values.filter((value) =>
            value.classification === 'failed' || value.classification === 'stale_expected_red').length,
        notApplicable: values.filter((value) =>
            value.classification === 'expected_red' || value.classification === null).length,
    }));
}

function metricDistributions(checkpoints: readonly CaseCheckpoint[]): MetricDistribution[] {
    const grouped = new Map<string, {phase: string; name: string; unit: string; values: number[]}>();
    for (const checkpoint of checkpoints) {
        for (const probe of checkpoint.probes) {
            for (const metric of probe.metrics) {
                const key = `${metric.phase}/${metric.name}/${metric.unit}`;
                const bucket = grouped.get(key)
                    ?? {phase: metric.phase, name: metric.name, unit: metric.unit, values: []};
                bucket.values.push(metric.value);
                grouped.set(key, bucket);
            }
        }
    }
    return [...grouped]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, bucket]) => {
            const sorted = [...bucket.values].sort((left, right) => left - right);
            return {
                key,
                phase: bucket.phase,
                name: bucket.name,
                unit: bucket.unit,
                samples: sorted.length,
                min: sorted[0] ?? 0,
                p50: percentile(sorted, 0.5),
                p95: percentile(sorted, 0.95),
                max: sorted[sorted.length - 1] ?? 0,
            };
        });
}

function memorySummary(checkpoints: readonly CaseCheckpoint[]): ReportSummary['memory'] {
    const formationTokens = {input: 0, cachedInput: 0, output: 0};
    const judgeTokens = {input: 0, cachedInput: 0, output: 0};
    let sourceMessages = 0;
    let formationTurns = 0;
    let finalEntries = 0;
    let finalFacts = 0;
    let createdEntries = 0;
    let createdFacts = 0;
    for (const checkpoint of checkpoints) {
        sourceMessages += checkpoint.turns.reduce((sum, turn) => sum + turn.messages.length, 0);
        formationTurns += checkpoint.turns.length;
        for (const state of checkpoint.memoryStates) {
            finalEntries += state.snapshot.nodes.length;
            finalFacts += state.snapshot.nodes.filter((node) => node.entity === 'Fact').length;
        }
        const changes = [
            ...checkpoint.turns.flatMap((turn) => turn.memoryChanges),
            ...checkpoint.probes.flatMap((probe) => probe.memoryChanges),
        ];
        createdEntries += changes.filter((change) => change.change === 'created').length;
        createdFacts += changes.filter((change) =>
            change.kind === 'node' && change.change === 'created' && change.entity === 'Fact').length;
        for (const turn of checkpoint.turns) {
            for (const phase of turn.formation.phases) {
                formationTokens.input += phase.tokens.input ?? 0;
                formationTokens.cachedInput += phase.tokens.cachedInput ?? 0;
                formationTokens.output += phase.tokens.output ?? 0;
            }
        }
        for (const probe of checkpoint.probes) {
            formationTokens.input += probe.tokens.formation.input;
            formationTokens.cachedInput += probe.tokens.formation.cachedInput;
            formationTokens.output += probe.tokens.formation.output;
            judgeTokens.input += probe.tokens.judge.input;
            judgeTokens.cachedInput += probe.tokens.judge.cachedInput;
            judgeTokens.output += probe.tokens.judge.output;
        }
    }
    return {
        sourceMessages,
        formationTurns,
        finalEntries,
        finalFacts,
        createdEntries,
        createdFacts,
        formationTokens,
        judgeTokens,
    };
}

function metricTable(metrics: readonly MetricDistribution[]): string {
    if (metrics.length === 0) return '<div class="muted">No efficiency samples.</div>';
    return renderTable({
        columns: ['Phase', 'Metric', 'Unit', 'n', 'min', 'p50', 'p95', 'max'],
        rows: metrics.map((metric) => [
            metric.phase,
            metric.name,
            metric.unit,
            String(metric.samples),
            formatNumber(metric.min),
            formatNumber(metric.p50),
            formatNumber(metric.p95),
            formatNumber(metric.max),
        ]),
    });
}

function aggregateTable(rows: readonly AggregateRow[]): string {
    return renderTable({
        columns: ['Group', 'Total', 'Passed', 'Failed', 'Excluded / N/A', 'Pass rate'],
        rows: rows.map((row) => {
            const decided = row.passed + row.failed;
            return [
                row.name,
                String(row.total),
                String(row.passed),
                String(row.failed),
                String(row.notApplicable),
                decided === 0 ? '-' : `${((row.passed / decided) * 100).toFixed(1)}%`,
            ];
        }),
    });
}

function calibrationTable(counts: ReportSummary['calibration']): string {
    return renderTable({
        columns: ['Probe class', 'Trials', 'Error', 'Rate'],
        rows: [
            [
                'present',
                String(counts.present),
                `${String(counts.falseAbstentions)} false abstentions`,
                rate(counts.falseAbstentions, counts.present),
            ],
            [
                'absent',
                String(counts.absent),
                `${String(counts.fabrications)} fabrications`,
                rate(counts.fabrications, counts.absent),
            ],
        ],
    });
}

function runIdentityTable(manifest: RunManifest): string {
    const models = Object.entries(manifest.models).map(([role, binding]) =>
        `${role}: ${binding.profile} / ${binding.model}`
        + `${binding.reasoningEffort === undefined ? '' : ` / ${binding.reasoningEffort}`}`).join('\n');
    const active = Object.entries(manifest.contractFlags)
        .filter(([, enabled]) => enabled)
        .map(([id]) => id);
    return renderTable({
        columns: ['Field', 'Value', 'Identity'],
        rows: [
            [
                'Dataset',
                `${manifest.dataset.name} (${String(manifest.dataset.fixtureCount)} fixtures)`,
                manifest.dataset.sha256,
            ],
            ['Image', manifest.sprout.image, manifest.sprout.imageId],
            ['Agent overlay', 'benchmarks/sprout-memory/overlay/agents', manifest.sprout.agentOverlayDigest],
            ['Contract flags', active.join(', ') || 'none', ''],
            ['Models', models, ''],
            ['Started', manifest.startedAt, manifest.completedAt ?? 'running'],
        ],
    });
}

function expectedRedTable(checkpoints: readonly CaseCheckpoint[]): string {
    if (checkpoints.length === 0) return '<div class="muted">No expected-red results.</div>';
    return renderTable({
        columns: ['Case', 'Profile', 'Trial', 'Marker', 'Target checks', 'Classification'],
        rows: checkpoints.map((checkpoint) => [
            String(checkpoint.caseId),
            checkpoint.retrievalProfile,
            String(checkpoint.trial),
            checkpoint.expectedRed ?? '-',
            checkpoint.expectedRedTargets.map((target) =>
                `${target.probe}/${target.layer}/${String(target.checkIndex)}/${target.kind}`).join(', ') || '-',
            checkpoint.classification ?? 'pending',
        ]),
    });
}

function caseDetails(checkpoint: CaseCheckpoint): string {
    const open = checkpoint.classification === 'failed'
        || checkpoint.classification === 'stale_expected_red';
    return `<details${open ? ' open' : ''}><summary>Case ${escapeHtml(String(checkpoint.caseId))} `
        + `&middot; ${escapeHtml(checkpoint.retrievalProfile)} &middot; trial ${String(checkpoint.trial)} `
        + `${classificationPill(checkpoint.classification)}</summary><div class="case-body"><div class="case-grid">
<div class="muted">Execution</div><div>${escapeHtml(checkpoint.status)} &middot; replay `
        + `${String(checkpoint.cursor.replayMessageIds.length)} &middot; probes `
        + `${String(checkpoint.cursor.probeIds.length)} &middot; snapshots `
        + `${String(checkpoint.snapshots.length)} &middot; agent ${escapeHtml(checkpoint.agent)}</div>
<div class="muted">Layer status</div><div>${checkpoint.layers.map((layer) =>
            `${escapeHtml(layer.layer)}: ${escapeHtml(layer.status)}`).join(' &middot; ') || '-'}</div>
<div class="muted">Recorded checkpoints</div><div>${checkpoint.recordedCheckpoints.map((item) =>
            `<span class="pill fingerprint">${escapeHtml(item.alias)}: ${escapeHtml(item.value)}</span>`)
            .join(' ') || '-'}</div>
<div class="muted">Error</div><div>${checkpoint.error === null
            ? '-'
            : `<pre>${escapeHtml(checkpoint.error)}</pre>`}</div>
</div>
<section><h3>Automatic memory preparation and formation by source message</h3>${turnDetails(checkpoint)}</section>
<section><h3>Probe runs and complete tool audit</h3>${probeDetails(checkpoint)}</section>
<section><h3>Final memory state</h3>${memoryStateDetails(checkpoint)}</section>
</div></details>`;
}

function turnDetails(checkpoint: CaseCheckpoint): string {
    if (checkpoint.turns.length === 0) return '<div class="muted">No replayed source turns.</div>';
    return `<div class="turn-list">${checkpoint.turns.map((turn) => {
        const lastUser = [...turn.messages].reverse().find((message) => message.role === 'user');
        const rows = turn.messages.map((message) => {
            const preparation = message.id === lastUser?.id
                ? preparationSummary(turn.memoryPreparation)
                : message.role === 'user'
                    ? 'batched into this completed turn'
                    : 'not run for assistant output';
            const saved = savedForMessage(turn, message);
            return `<tr><td><code>${escapeHtml(message.id)}</code><br><span class="muted">`
                + `session ${String(turn.sessionNumber)}, turn ${String(turn.turnNumber)}, `
                + `message ${String(message.messageNumber)}</span></td>`
                + `<td>${escapeHtml(message.role)}<br>${escapeHtml(message.principal ?? 'dataset assistant')}`
                + `<br><span class="muted">${escapeHtml(message.observedAt)}</span></td>`
                + `<td class="message-cell">${escapeHtml(message.content)}</td>`
                + `<td class="message-cell">${escapeHtml(preparation)}</td>`
                + `<td class="message-cell">${escapeHtml(saved)}</td></tr>`;
        }).join('');
        return `<article class="turn-card"><header class="turn-header"><div><b>${escapeHtml(turn.turnId)}</b>`
            + `<br><span class="muted">${escapeHtml(turn.session)} &middot; run ${String(turn.runId)}</span></div>`
            + `<div>${escapeHtml(formationSummary(turn.formation))}</div></header>`
            + `<div class="turn-content"><div class="table-scroll"><table class="message-table"><thead><tr>`
            + '<th>Message address</th><th>Actor / time</th><th>Content</th><th>Preparation</th>'
            + `<th>Saved after turn</th></tr></thead><tbody>${rows}</tbody></table></div>`
            + `<div class="audit-grid"><section class="audit-block"><h4>Memory preparation</h4>`
            + `${jsonDisclosure('Full preparation trace', turn.memoryPreparation)}</section>`
            + `<section class="audit-block"><h4>Formation</h4>${jsonDisclosure('Full formation result', turn.formation)}</section>`
            + `<section class="audit-block wide"><h4>Memory changes</h4>${renderMemoryChanges(turn.memoryChanges)}</section>`
            + `<section class="audit-block wide"><h4>Tools during replay run</h4>${renderToolHistory(turn.toolHistory)}</section>`
            + '</div></div></article>';
    }).join('')}</div>`;
}

function probeDetails(checkpoint: CaseCheckpoint): string {
    if (checkpoint.probes.length === 0) return '<div class="muted">No probes.</div>';
    return `<div class="probe-list">${checkpoint.probes.map((probe) => {
        const tools = probe.toolCalls
            .map((tool) => `${tool.tool}:${tool.status} x${String(tool.count)}`)
            .join(', ') || 'none';
        const layers = probe.layers
            .map((layer) => `${layer.layer}:${layer.status}`)
            .join(', ') || 'none';
        const failing = probe.layers.flatMap((layer) => layer.checks
            .filter((check) => check.status === 'failed' || check.status === 'error')
            .map((check) => ({layer: layer.layer, check})));
        return `<article class="probe-card"><header class="probe-header"><div><b>${escapeHtml(probe.probeId)}</b> &middot; `
            + `${escapeHtml(probe.calibration)} / ${escapeHtml(probe.calibrationResult)} &middot; `
            + `${escapeHtml(layers)}</div><div>tools ${escapeHtml(tools)}</div></header><div class="probe-content">`
            + '<h4>Answer</h4>'
            + `<pre>${escapeHtml(probe.answer ?? '(no answer)')}</pre>`
            + (failing.length === 0
                ? ''
                : failing.map(({layer, check}) => `<div class="failed-check">`
                    + `${escapeHtml(layer)} / ${escapeHtml(check.kind)} (${escapeHtml(check.status)})`
                    + `${check.message === null ? '' : ` &mdash; ${escapeHtml(check.message)}`}`
                    + `<pre>expected: ${escapeHtml(describeValue(check.expected))}\n`
                    + `actual: ${escapeHtml(describeValue(check.actual))}</pre></div>`).join(''))
            + `<div class="audit-grid"><section class="audit-block"><h4>Memory preparation</h4>`
            + (probe.memoryPreparation === null
                ? '<div class="muted">Not reported.</div>'
                : jsonDisclosure('Full preparation trace', probe.memoryPreparation))
            + `</section><section class="audit-block"><h4>Formation</h4>`
            + (probe.formation === null
                ? '<div class="muted">Not reported.</div>'
                : jsonDisclosure('Full formation result', probe.formation))
            + `</section><section class="audit-block wide"><h4>Judge runs</h4>`
            + `${renderJudgeRuns(probe.judgeRuns)}</section>`
            + `<section class="audit-block wide"><h4>Memory changes</h4>`
            + `${renderMemoryChanges(probe.memoryChanges)}</section>`
            + `<section class="audit-block wide"><h4>Tool calls: parameters and responses</h4>`
            + `${renderToolHistory(probe.toolHistory)}</section></div></div></article>`;
    }).join('')}</div>`;
}

function renderJudgeRuns(runs: CaseCheckpoint['probes'][number]['judgeRuns']): string {
    if (runs.length === 0) return '<div class="muted">No judge calls.</div>';
    return `<div class="record-grid">${runs.map((run) => `<div class="record"><b>`
        + `${escapeHtml(run.layer)} check ${String(run.checkIndex + 1)}: `
        + `${run.pass ? '<span class="good">pass</span>' : '<span class="bad">fail</span>'}</b>`
        + `<div>${escapeHtml(run.reason)}</div><div class="muted">runs `
        + `${escapeHtml(run.runIds.join(', '))} &middot; ${escapeHtml(run.model ?? 'unknown model')}`
        + `${run.reasoningEffort === null ? '' : ` &middot; ${escapeHtml(run.reasoningEffort)}`}`
        + ` &middot; tokens ${String(run.tokens.input)}/${String(run.tokens.cachedInput)}/`
        + `${String(run.tokens.output)}</div></div>`).join('')}</div>`;
}

function preparationSummary(preparation: CaseCheckpoint['turns'][number]['memoryPreparation']): string {
    return `${preparation.status}; query ${String(preparation.includedCount)}/${String(preparation.hitCount)} `
        + `(${String(preparation.topicalInjectedBytes ?? 'unreported')} B); standing `
        + `${String(preparation.standingIncludedCount)}/${String(preparation.standingHitCount)} `
        + `(${String(preparation.standingInjectedBytes)} B); projection `
        + `${String(preparation.projectionIncludedCount ?? 'unreported')}/`
        + `${String(preparation.projectionHitCount ?? 'unreported')} `
        + `(${String(preparation.projectionInjectedBytes ?? 'unreported')} B); total `
        + `${String(preparation.injectedBytes)} B`;
}

function formationSummary(formation: CaseCheckpoint['turns'][number]['formation']): string {
    const decisions = formation.status === 'missing' ? 0 : formation.decisions.length;
    const published = formation.status === 'missing' ? null : formation.publishedEntryCount;
    return `formation ${formation.status}; decisions ${String(decisions)}; published ${String(published ?? 0)}`;
}

function savedForMessage(
    turn: CaseCheckpoint['turns'][number],
    message: CaseCheckpoint['turns'][number]['messages'][number],
): string {
    const sourceIds = turn.memoryChanges.flatMap((change) => {
        if (change.kind !== 'node' || change.entity !== 'MessageSource') return [];
        const record = recordValue(change.after ?? change.before);
        const data = recordValue(record?.data);
        return data?.sessionId === turn.session
            && data.sessionNumber === turn.sessionNumber
            && data.messageNumber === message.messageNumber
            ? [change.id]
            : [];
    });
    if (sourceIds.length === 0) return 'no memory record attributed to this message';
    const sourceSet = new Set(sourceIds);
    const entryRefs = turn.memoryChanges.flatMap((change) => {
        if (change.kind !== 'relation' || change.entity !== 'evidencedBy') return [];
        const relation = recordValue(change.after);
        const toId = stringValue(relation?.toId);
        const fromEntity = stringValue(relation?.fromEntity);
        const fromId = stringValue(relation?.fromId);
        if (toId === null || !sourceSet.has(toId) || fromEntity === null || fromId === null) {
            return [];
        }
        return [`${fromEntity}#${fromId}`];
    });
    const unique = [...new Set(entryRefs)];
    return unique.length === 0
        ? `source recorded as ${sourceIds.map((id) => `MessageSource#${id}`).join(', ')}; no knowledge entry linked`
        : `${unique.join(', ')} evidenced by ${sourceIds.map((id) => `MessageSource#${id}`).join(', ')}`;
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Readonly<Record<string, unknown>>
        : null;
}

function stringValue(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function renderMemoryChanges(changes: CaseCheckpoint['turns'][number]['memoryChanges']): string {
    if (changes.length === 0) return '<div class="muted">No semantic memory changes.</div>';
    return `<div class="record-grid">${changes.map((change) => `<div class="record"><b>`
        + `${escapeHtml(change.change)} ${escapeHtml(change.kind)} ${escapeHtml(change.entity)}#`
        + `${escapeHtml(change.id)}</b><div class="muted">changed fields: `
        + `${escapeHtml(change.changedFields.join(', ') || 'new/removed record')}</div>`
        + `${jsonDisclosure('Before / after', {before: change.before, after: change.after})}</div>`).join('')}</div>`;
}

function renderToolHistory(calls: CaseCheckpoint['probes'][number]['toolHistory']): string {
    if (calls.length === 0) return '<div class="muted">No tool calls.</div>';
    return `<div class="record-grid">${calls.map((call) => `<div class="record"><b>`
        + `${escapeHtml(call.toolName)}</b> &middot; ${escapeHtml(call.status)} &middot; `
        + `${call.durationMs === null ? '-' : `${String(call.durationMs)} ms`}<div class="muted">`
        + `run ${String(call.runId ?? '-')} &middot; ${escapeHtml(call.agentName)} &middot; `
        + `${escapeHtml(call.createdAt)}</div>${jsonDisclosure('Parameters', call.params)}`
        + `${jsonDisclosure('Response', call.response)}`
        + `${call.errorType === null ? '' : `<div class="bad">${escapeHtml(call.errorType)}</div>`}`
        + '</div>').join('')}</div>`;
}

function memoryStateDetails(checkpoint: CaseCheckpoint): string {
    if (checkpoint.memoryStates.length === 0) return '<div class="muted">No memory snapshots.</div>';
    return `<div class="memory-list">${checkpoint.memoryStates.map((state) => {
        const snapshot = state.snapshot;
        const records = [
            ...snapshot.nodes.map((record) => ({kind: `node ${record.entity}`, id: record.id, record})),
            ...snapshot.relations.map((record) => ({kind: `relation ${record.kind}`, id: record.id, record})),
            ...snapshot.tombstones.map((record) => ({kind: `tombstone ${record.entity}`, id: record.id, record})),
        ];
        return `<article class="memory-card"><header class="memory-header"><div><b>${escapeHtml(state.principalId)}</b>`
            + `<br><span class="muted">team ${escapeHtml(state.teamId)}</span></div>`
            + `<div>${String(snapshot.counts.nodes)} nodes &middot; ${String(snapshot.counts.relations)} relations `
            + `&middot; ${String(snapshot.counts.tombstones)} tombstones</div></header>`
            + `<div class="memory-content"><div class="record-grid">${records.map(({kind, id, record}) =>
                `<div class="record"><b>${escapeHtml(kind)}#${escapeHtml(id)}</b>`
                + `${jsonDisclosure('Complete stored record', record)}</div>`).join('') || '<div class="muted">Empty graph.</div>'}`
            + '</div></div></article>';
    }).join('')}</div>`;
}

function jsonDisclosure(label: string, value: unknown): string {
    return `<details class="audit-disclosure"><summary>${escapeHtml(label)}</summary>`
        + `<pre>${escapeHtml(fullJson(value))}</pre></details>`;
}

function fullJson(value: unknown): string {
    return JSON.stringify(value, null, 2) ?? String(value);
}

function describeValue(value: unknown): string {
    if (value === undefined) return '(not reported)';
    const encoded = JSON.stringify(value, null, 1) ?? String(value);
    return encoded.length > 2_000 ? `${encoded.slice(0, 2_000)}...` : encoded;
}

function classificationPill(value: ResultClassification | null): string {
    if (value === null) return '<span class="pill">pending</span>';
    const className = value === 'passed' || value === 'unexpected_green'
        ? 'good'
        : value === 'expected_red'
            ? 'warn'
            : 'bad';
    return `<span class="pill ${className}">${escapeHtml(value.replaceAll('_', ' '))}</span>`;
}

function summaryCard(label: string, value: number, className = ''): string {
    return `<div class="card"><span class="muted">${escapeHtml(label)}</span>`
        + `<b class="${className}">${String(value)}</b></div>`;
}

function rate(part: number, total: number): string {
    return total === 0 ? '-' : `${((part / total) * 100).toFixed(1)}%`;
}

function percentile(sorted: readonly number[], quantile: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1);
    return sorted[Math.max(0, index)] ?? 0;
}

function countBy<T extends string>(values: readonly T[]): Partial<Record<T, number>> {
    const counts: Partial<Record<T, number>> = {};
    for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
    return counts;
}

function formatNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
}
