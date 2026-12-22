import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WORKFLOW_RUN_REPORT_MAX_STEPS,
    WorkflowRunReportViewSchema,
    WorkflowRunStepDetailsSchema,
    formatWorkflowRunReportDuration,
    isFallbackStepOutcome,
    isRateableWorkflowRunReportStatus,
    isTerminalWorkflowRunReportStatus,
    progressBar,
    renderWorkflowRunReportText,
    statusLabel,
    stepOutcomeLabel,
    workflowRunReportDigest,
    type WorkflowRunReportStep,
    type WorkflowRunReportView,
} from '../../../src/features/channels/core/workflow-run-report';

function step(overrides: Partial<WorkflowRunReportStep> = {}): WorkflowRunReportStep {
    return {
        stateScope: 'develop',
        definitionName: 'develop',
        stepId: 'observe',
        ordinal: 0,
        kind: 'tool',
        status: 'completed',
        outcome: null,
        attempt: 1,
        durationMs: 1_200,
        errorSummary: null,
        ...overrides,
    };
}

function view(overrides: Partial<WorkflowRunReportView> = {}): WorkflowRunReportView {
    return WorkflowRunReportViewSchema.parse({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        rootStateScope: 'develop',
        status: 'running',
        completionSequence: 0,
        revision: 3,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: null,
        errorSummary: null,
        pendingPrompt: null,
        totals: {total: 2, completed: 1, failed: 0, active: 1, pending: 0},
        steps: [step(), step({stepId: 'implement', ordinal: 1, status: 'started', durationMs: null})],
        truncated: false,
        graphUnavailable: false,
        ...overrides,
    });
}

void test('report view schema rejects any attempt to carry a step output', () => {
    // Structural fence, not a convention: a projection that tried to add step results would fail
    // to parse rather than quietly leak them into a channel.
    assert.throws(() => WorkflowRunReportViewSchema.parse({
        ...view(),
        steps: [{...step(), output: {secret: 'value'}}],
    }));
});

void test('step presentation exposes one Tool shape and rejects removed callable kinds', () => {
    const details = {
        workflowRunId: 'run-1',
        workflowName: 'develop',
        workflowDescription: null,
        stateScope: 'develop',
        definitionName: 'develop',
        stepId: 'observe',
        ordinal: 0,
        kind: 'tool',
        status: 'completed',
        attempt: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: '2026-08-11T10:00:01.000Z',
        durationMs: 1_000,
        errorSummary: null,
        inputJson: '{}',
        outputJson: '{}',
    } as const;
    assert.deepEqual(WorkflowRunStepDetailsSchema.parse({
        ...details,
        presentation: {
            kind: 'tool',
            toolName: 'observe_change',
            integrations: [],
        },
    }).presentation, {
        kind: 'tool',
        toolName: 'observe_change',
        integrations: [],
    });
    assert.equal(WorkflowRunStepDetailsSchema.safeParse({
        ...details,
        presentation: {kind: 'function', functionName: 'legacy', integrations: []},
    }).success, false);
    assert.equal(WorkflowRunStepDetailsSchema.safeParse({
        ...details,
        presentation: {kind: 'actionSet', actions: []},
    }).success, false);
});

void test('digest ignores revision so advancing it cannot trigger a republish', () => {
    assert.equal(
        workflowRunReportDigest(view({revision: 1})),
        workflowRunReportDigest(view({revision: 99})),
    );
});

void test('digest ignores wall-clock drift for an in-flight run', () => {
    // Elapsed time is rendered but must not be digested: otherwise every tick would look like a
    // change and the "skip unchanged" gate protecting Slack's rate limit would be a no-op.
    const before = workflowRunReportDigest(view());
    const after = workflowRunReportDigest(view({
        steps: [
            step(),
            step({stepId: 'implement', ordinal: 1, status: 'started', durationMs: 45_000}),
        ],
    }));
    assert.equal(before, after);
});

void test('digest changes when a step settles', () => {
    const running = workflowRunReportDigest(view());
    const settled = workflowRunReportDigest(view({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
        totals: {total: 2, completed: 2, failed: 0, active: 0, pending: 0},
        steps: [
            step(),
            step({stepId: 'implement', ordinal: 1, status: 'completed', durationMs: 5_000}),
        ],
    }));
    assert.notEqual(running, settled);
});

void test('digest distinguishes a settled duration change', () => {
    const first = workflowRunReportDigest(view({
        steps: [step({durationMs: 1_000})],
        totals: {total: 1, completed: 1, failed: 0, active: 0, pending: 0},
    }));
    const second = workflowRunReportDigest(view({
        steps: [step({durationMs: 2_000})],
        totals: {total: 1, completed: 1, failed: 0, active: 0, pending: 0},
    }));
    assert.notEqual(first, second);
});

void test('digest changes when recovery instructions change', () => {
    const recovery = {
        reason: 'Check whether the release exists.',
        actionId: 'publish-release',
        reconciliationRequired: true as const,
        authoritativeLookup: 'gitlab:get-release-by-tag',
    };
    const first = workflowRunReportDigest(view({status: 'recovery_required', recovery}));
    const second = workflowRunReportDigest(view({
        status: 'recovery_required',
        recovery: {...recovery, reason: 'Check whether the tag exists.'},
    }));
    assert.notEqual(first, second);
});

void test('terminal status classification matches the run lifecycle', () => {
    for (const status of ['completed', 'failed', 'cancelled', 'recovery_required'] as const) {
        assert.equal(isTerminalWorkflowRunReportStatus(status), true, status);
    }
    for (const status of ['queued', 'running', 'waiting', 'cancelling'] as const) {
        assert.equal(isTerminalWorkflowRunReportStatus(status), false, status);
    }
    assert.equal(isRateableWorkflowRunReportStatus('completed'), true);
    assert.equal(isRateableWorkflowRunReportStatus('failed'), true);
    assert.equal(isRateableWorkflowRunReportStatus('cancelled'), true);
    assert.equal(isRateableWorkflowRunReportStatus('recovery_required'), false);
    assert.equal(statusLabel('recovery_required'), 'требует восстановления');
});

void test('progress bar renders one status-colored segment per step', () => {
    assert.equal(progressBar([]), '⬜');
    assert.equal(
        progressBar([
            step({status: 'completed'}),
            step({status: 'failed'}),
            step({status: 'started'}),
            step({status: 'waiting'}),
            step({status: 'pending'}),
        ]),
        '🟩🟥🟦🟨⬜',
    );
    assert.equal(
        progressBar([step({status: 'completed'}), step({status: 'completed'})]),
        '🟩🟩',
    );
});

void test('progress bar separates a handled outcome from a plain completed step', () => {
    assert.equal(
        progressBar([
            step({status: 'completed', outcome: 'applied'}),
            step({status: 'completed', outcome: 'not_applied'}),
            step({status: 'completed', outcome: 'recovery_required'}),
            step({status: 'completed', outcome: 'skipped'}),
        ]),
        '🟩🟧🟧⬛',
    );
});

void test('short workflow durations do not collapse to zero seconds', () => {
    assert.equal(formatWorkflowRunReportDuration(null), '—');
    assert.equal(formatWorkflowRunReportDuration(0), '0ms');
    assert.equal(formatWorkflowRunReportDuration(280), '280ms');
    assert.equal(formatWorkflowRunReportDuration(1_200), '1s');
});

void test('step outcome labels name only the results a status cannot express', () => {
    assert.equal(stepOutcomeLabel(null), null);
    assert.equal(stepOutcomeLabel('applied'), null);
    assert.equal(stepOutcomeLabel('not_applied'), 'не применено');
    assert.equal(stepOutcomeLabel('recovery_required'), 'требует восстановления');
    assert.equal(stepOutcomeLabel('skipped'), 'пропущен');

    assert.equal(isFallbackStepOutcome('not_applied'), true);
    assert.equal(isFallbackStepOutcome('recovery_required'), true);
    assert.equal(isFallbackStepOutcome('skipped'), false);
    assert.equal(isFallbackStepOutcome('applied'), false);
    assert.equal(isFallbackStepOutcome(null), false);
});

void test('digest changes when a completed step turns out not to have applied', () => {
    const applied = workflowRunReportDigest(view({
        steps: [step({status: 'completed', outcome: 'applied'})],
    }));
    const notApplied = workflowRunReportDigest(view({
        steps: [step({status: 'completed', outcome: 'not_applied'})],
    }));
    assert.notEqual(applied, notApplied);
});

void test('text fallback reports status, progress and the pending reason', () => {
    const message = renderWorkflowRunReportText(view({
        status: 'waiting',
        pendingPrompt: {
            kind: 'questions',
            questionSetId: 'qs-1',
            questionSetRevision: 2,
            questionCount: 3,
            inThread: false,
        },
    }));
    assert.match(message.text, /develop/u);
    assert.doesNotMatch(message.text.split('\n')[0] ?? '', / — /u);
    assert.match(message.text, /🟩🟦/u);
    assert.match(message.text, /Ожидает ответа на вопросы \(3\)/u);
    assert.equal(message.blocks, undefined);
});

void test('text fallback distinguishes recovery from an ordinary failure', () => {
    const message = renderWorkflowRunReportText(view({
        status: 'recovery_required',
        recovery: {
            reason: 'Check the external system.',
            actionId: null,
            reconciliationRequired: true,
            authoritativeLookup: null,
        },
    }));
    assert.match(message.text, /:warning:/u);
    assert.match(message.text, /Требуется восстановление/u);
    assert.doesNotMatch(message.text, /Check the external system/u);
});

void test('text fallback surfaces the error and the truncation notice', () => {
    const message = renderWorkflowRunReportText(view({
        status: 'failed',
        errorSummary: 'workflow.step_failed: boom',
        truncated: true,
    }));
    assert.match(message.text, /Ошибка: workflow\.step_failed: boom/u);
    assert.match(message.text, /список шагов обрезан/u);
});

void test('view schema refuses more steps than the declared cap', () => {
    const steps = Array.from({length: WORKFLOW_RUN_REPORT_MAX_STEPS + 1}, (_unused, index) =>
        step({stepId: `s${index}`, ordinal: index}));
    assert.throws(() => WorkflowRunReportViewSchema.parse({...view(), steps}));
});
