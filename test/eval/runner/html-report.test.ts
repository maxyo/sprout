import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {parseEvalCase} from './case-schema';
import {renderEvalReportHtml} from './html-report';
import type {EvalCellResult, EvalReport, EvalTrialResult} from './report';

const HOSTILE_OUTPUT = '</script><script>globalThis.compromised = true</script>';

function trial(overrides: Partial<EvalTrialResult> = {}): EvalTrialResult {
    return {
        ok: true,
        latencyMs: 120,
        executionInput: {
            kind: 'agent',
            agentName: 'eval-api',
            requestedRuntimeMode: 'agent',
            steps: [{
                prompt: 'Inspect <widget>',
                approvals: null,
                actualRuntimeMode: 'agent',
            }],
        },
        runIds: [17],
        workflowRunId: null,
        continuationId: 'continuation-1',
        tokens: {input: 120, cachedInput: 40, output: 30},
        checks: [{
            step: 0,
            kind: 'envelope_success',
            ok: true,
            detail: null,
        }],
        output: {success: true, result: HOSTILE_OUTPUT},
        workflowOutcome: null,
        agentRuns: [],
        agentRunsTruncated: false,
        workflow: null,
        error: null,
        ...overrides,
    };
}

function cell(
    status: EvalCellResult['status'],
    overrides: Partial<EvalCellResult> = {},
): EvalCellResult {
    return {
        caseId: 'report-case',
        subject: {kind: 'agent', name: 'eval-api'},
        provider: 'codex',
        status,
        skipReason: status === 'skipped' ? 'credentials unavailable' : null,
        passThreshold: 1,
        passRate: status === 'skipped' ? null : status === 'passed' ? 1 : 0,
        trials: status === 'skipped' ? [] : [trial({ok: status === 'passed'})],
        latencyMs: status === 'skipped' ? null : {mean: 120, p50: 120, max: 120},
        tokens: status === 'skipped' ? null : {input: 120, cachedInput: 40, output: 30},
        provenance: {
            sourcePath: 'test/eval/overlay/agents/eval-api.yaml',
            configHash: `sha256:${'a'.repeat(64)}`,
            catalogSnapshotId: null,
            catalogSnapshotHash: null,
            workflowGraphHash: null,
        },
        ...overrides,
    };
}

function report(cells: EvalCellResult[]): EvalReport {
    return {
        schemaVersion: 10,
        runtimeMode: 'agent',
        startedAt: '2026-07-29T10:00:00.000Z',
        finishedAt: '2026-07-29T10:00:01.000Z',
        gitCommit: 'abc123',
        image: 'sprout:eval',
        imageId: 'sha256:app',
        workerImage: 'sprout-worker:eval',
        workerImageId: 'sha256:worker',
        nodeVersion: 'v22.0.0',
        filters: {cases: null, agents: null, providers: null, suites: null, includePending: false},
        caseDefinitions: [parseEvalCase({
            id: 'report-case',
            description: 'Exercises the standalone HTML renderer',
            matrix: {agents: ['eval-api'], providers: ['codex']},
            suites: ['html-report'],
            steps: [{
                prompt: 'Inspect <widget>',
                checks: [{kind: 'envelope_success'}],
            }],
        })],
        cells,
        totals: {
            cells: cells.length,
            passed: cells.filter((candidate) => candidate.status === 'passed').length,
            failed: cells.filter((candidate) => candidate.status === 'failed').length,
            skipped: cells.filter((candidate) => candidate.status === 'skipped').length,
        },
    };
}

void test('renderEvalReportHtml embeds a round-trippable report without raw model output', () => {
    const value = report([
        cell('passed'),
        cell('failed', {
            provider: 'claude',
            trials: [trial({
                ok: false,
                error: 'runner <failed>',
                checks: [{
                    step: 0,
                    kind: 'result_contains',
                    ok: false,
                    detail: 'missing <expected>',
                }],
            })],
        }),
        cell('skipped', {provider: 'claude'}),
    ]);
    const html = renderEvalReportHtml(value);

    assert.match(html, /^<!doctype html>/u);
    assert.match(html, /Content-Security-Policy/u);
    assert.match(html, /id="eval-report-data"/u);
    assert.match(html, /data:image\/svg\+xml;base64,/u);
    assert.match(html, /prefers-reduced-motion/u);
    assert.match(html, /Diagnostic raw report/u);
    assert.match(html, /Failed checks only/u);
    assert.match(html, /Exact execution input/u);
    assert.match(html, /Requested runtime/u);
    assert.match(html, /Actual runtime/u);
    assert.match(html, /metricBlock\("Continuation"/u);
    assert.doesNotMatch(html, /metricBlock\("Session"/u);
    assert.doesNotMatch(html, new RegExp(HOSTILE_OUTPUT.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
    assert.doesNotMatch(html, /\.innerHTML/u);
    assert.doesNotMatch(html, /<(?:link|iframe)\b/iu);
    assert.doesNotMatch(html, /(?:src|href)=["']https?:/iu);

    const payload = html.match(
        /<script id="eval-report-data" type="application\/octet-stream">([A-Za-z0-9+/=]+)<\/script>/u,
    )?.[1];
    assert.ok(payload);
    assert.deepEqual(
        JSON.parse(Buffer.from(payload, 'base64').toString('utf8')),
        value,
    );
});

void test('renderEvalReportHtml represents an empty report as an embedded inconclusive run', () => {
    const value = report([]);
    const html = renderEvalReportHtml(value);

    assert.match(html, /Inconclusive/u);
    assert.match(html, /No eval cells were recorded/u);
    assert.equal(renderEvalReportHtml(value), html);
});

class ReportElement {
    textContent = '';
    className = '';
    value = '';
    open = false;
    readonly dataset: Record<string, string> = {};
    readonly style: Record<string, unknown> = {setProperty: () => undefined};
    readonly classList = {toggle: () => undefined};
    readonly children: ReportElement[] = [];
    private readonly listeners = new Map<string, () => void>();

    constructor(readonly tag: string) {}

    get childNodes(): ReportElement[] { return this.children; }

    appendChild(child: ReportElement): ReportElement {
        if (this.tag === 'select' && this.children.length === 0) this.value = child.value;
        this.children.push(child);
        return child;
    }

    replaceChildren(): void { this.children.length = 0; }
    setAttribute(): void {}
    addEventListener(type: string, listener: () => void): void { this.listeners.set(type, listener); }
    dispatch(type: string): void { this.listeners.get(type)?.(); }
    descendants(): ReportElement[] { return [this, ...this.children.flatMap((child) => child.descendants())]; }
}

void test('HTML trial exposes descendant model evidence with collapsed data and an accurate agent count', () => {
    const root = '4dab2d21-b12d-4be1-948b-a0f003018a42';
    const child = '23ff8715-f9c0-4596-b09f-17c783da39d7';
    const now = '2026-09-15T18:00:00.000Z';
    const value = report([cell('passed', {trials: [trial({
        workflowRunId: root,
        agentRuns: [],
        memorySeedReceipt: {kind: 'workflow_memory_fixture', runId: root,
            userId: 'eval:user:fixture', teamId: 'eval:team:fixture', memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
            entries: [{entity: 'ProjectRule', id: 'seeded-rule-id', action: 'created'}]},
        workflowEvidence: {
            rootRunId: root, complete: true, truncated: false, missing: [],
            runs: [
                {runId: root, parentRunId: null, workflowName: 'jira-develop', status: 'completed', startedAt: now, finishedAt: now},
                {runId: child, parentRunId: root, workflowName: 'implement-change', status: 'completed', startedAt: now, finishedAt: now},
            ],
            agents: [{
                runId: 42, workflowRunId: child, workflowName: 'implement-change', stateScope: 'implement-change',
                stepId: 'author', stepAttemptId: 1, agent: 'change-author', provider: 'codex', model: 'actual-model',
                reasoningEffort: 'high', runtimeMode: 'agent', status: 'completed', inputTokens: 120,
                cachedInputTokens: 40, outputTokens: 30,
            }],
            modelDecisions: [{
                workflowRunId: child, workflowName: 'implement-change', stepId: 'author', agent: 'change-author',
                provider: 'codex', model: 'resolved-model', reasoningEffort: 'high', runtimeMode: 'agent',
                profile: 'smart', independenceGroupId: null, agentConfigDigest: 'sha256:agent',
            }],
            steps: [{
                workflowRunId: child, workflowName: 'implement-change', stateScope: 'implement-change',
                stepId: 'author', stepAttemptId: 1, attempt: 1, status: 'completed', kind: 'agent', toolName: null,
                startedAt: now, finishedAt: now, input: {memoryContext: 'remembered repository'}, output: null,
            }],
            memory: {entries: [{
                entity: 'ScmRepository', id: 'repository:1', data: {name: 'repository-evidence'},
                system: {}, createdAt: now, updatedAt: now,
            }], truncated: false},
            workspaces: [{
                workflowRunId: child, workflowName: 'implement-change', stateScope: 'implement-change',
                stepId: 'checkout-ready', stepAttemptId: 2, startedAt: now, finishedAt: now,
                storage: {name: 'final-workspace', owner: {kind: 'workflow', id: child}}, path: '.', observation: null,
            }],
        },
    })]})]);
    const html = renderEvalReportHtml(value);
    const script = html.match(/<script>([\s\S]+)<\/script>/u)?.[1];
    const payload = html.match(/<script id="eval-report-data" type="application\/octet-stream">([A-Za-z0-9+/=]+)<\/script>/u)?.[1];
    assert.ok(script);
    assert.ok(payload);
    const app = new ReportElement('main');
    const data = new ReportElement('script');
    data.textContent = payload;
    runInNewContext(script, {
        TextDecoder, atob,
        document: {
            getElementById: (id: string) => id === 'app' ? app : data,
            createElement: (tag: string) => new ReportElement(tag),
        },
    }, {timeout: 1_000});
    const card = app.descendants().find((item) => item.className === 'cell-card');
    assert.ok(card);
    card.open = true;
    card.dispatch('toggle');
    const nodes = app.descendants();
    const metric = nodes.find((item) => item.className === 'kv' && item.children[0]?.textContent === 'Agent runs');
    assert.equal(metric?.children[1]?.textContent, '1');
    const evidence = nodes.find((item) => item.tag === 'details' && item.children[0]?.textContent === 'Workflow evidence');
    assert.ok(evidence);
    assert.equal(evidence.open, false);
    const receipt = nodes.find((item) => item.tag === 'details'
        && item.children[0]?.textContent === 'Memory fixture receipt (seeded before workflow)');
    assert.ok(receipt);
    assert.equal(receipt.open, false);
    assert.equal(evidence.descendants().includes(receipt), false);
    assert.ok(receipt.descendants().some(({textContent}) => textContent === 'seeded-rule-id'));
    for (const section of evidence.descendants().filter((item) => item.tag === 'details')) {
        assert.equal(section.open, false);
    }
    const visibleData = evidence.descendants().map(({textContent}) => textContent);
    for (const expected of ['actual-model', 'resolved-model', 'high', 'repository-evidence', 'remembered repository', 'final-workspace']) {
        assert.ok(visibleData.includes(expected), `${expected} is available for inspection`);
    }
});

void test('HTML exposes workflow diagnostics in a collapsed section without selected evidence', () => {
    const root = '4dab2d21-b12d-4be1-948b-a0f003018a42';
    const html = renderEvalReportHtml(report([cell('failed', {trials: [trial({
        ok: false, workflowRunId: root, error: 'workflow deadline',
        workflowDiagnostics: {rootRunId: root, capturedAt: '2026-09-16T00:00:00.000Z', phase: 'before_cleanup',
            complete: true, truncated: false, missing: [], runs: [{runId: root, parentRunId: null,
                workflowName: 'sample-workflow', status: 'waiting', startedAt: null, finishedAt: null, error: null}], steps: []},
    })]})]));
    const script = html.match(/<script>([\s\S]+)<\/script>/u)?.[1];
    const payload = html.match(/<script id="eval-report-data" type="application\/octet-stream">([A-Za-z0-9+/=]+)<\/script>/u)?.[1];
    assert.ok(script);
    assert.ok(payload);
    const app = new ReportElement('main');
    const data = new ReportElement('script');
    data.textContent = payload;
    runInNewContext(script, {TextDecoder, atob, document: {
        getElementById: (id: string) => id === 'app' ? app : data,
        createElement: (tag: string) => new ReportElement(tag),
    }}, {timeout: 1000});
    const card = app.descendants().find((item) => item.className === 'cell-card');
    assert.ok(card);
    card.open = true;
    card.dispatch('toggle');
    const section = app.descendants().find((item) => item.tag === 'details'
        && item.children[0]?.textContent === 'Workflow failure diagnostics (before_cleanup)');
    assert.ok(section);
    assert.equal(section.open, false);
    assert.ok(section.descendants().some(({textContent}) => textContent === root));
    assert.ok(section.descendants().some(({textContent}) => textContent === 'waiting'));
});
