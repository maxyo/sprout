import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    ACTION_IDS,
    SLACK_QUESTIONS_MODAL_MAX_QUESTIONS,
    SLACK_SECTION_TEXT_MAX_CHARS,
    VIEW_CALLBACK_IDS,
    buildWorkflowPlanSummaryBlocks,
    buildWorkflowRunQuestionsModal,
    buildWorkflowRunReportDetailsModal,
    buildWorkflowRunReportMessage,
    buildWorkflowRunReportStreamChunks,
    buildWorkflowRunReportStreamTaskChunks,
    buildWorkflowRunReportSummaryBlocks,
    buildWorkflowRunStepDetailsModal,
    buildWorkflowRunStepInputModal,
    parseWorkflowRunFeedbackTuple,
    selectPlanSteps,
    wfQuestionActionId,
    wfQuestionBlockId,
} from '../../../src/features/slack/ui/block-kit';
import {
    WorkflowRunReportViewSchema,
    type WorkflowRunReportStep,
    type WorkflowRunReportView,
    type WorkflowRunStepDetails,
} from '../../../src/features/channels/core/workflow-run-report';

type Block = {
    type?: string;
    block_id?: string;
    text?: {text?: string};
    elements?: {
        type?: string;
        action_id?: string;
        text?: {text?: string};
        value?: string;
        positive_button?: {value?: string; accessibility_label?: string};
        negative_button?: {value?: string; accessibility_label?: string};
    }[];
    element?: {action_id?: string; type?: string; multiline?: boolean};
    optional?: boolean;
    label?: {text?: string};
    accessory?: {action_id?: string; value?: string};
    title?: string;
    tasks?: Array<{
        task_id?: string;
        title?: string;
        status?: string;
        details?: {elements?: Array<{elements?: Array<{text?: string}>}>};
    }>;
};

type Modal = {
    type?: string;
    callback_id?: string;
    private_metadata?: string;
    blocks?: Block[];
};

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
        revision: 1,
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

function actionIds(blocks: unknown[]): string[] {
    const actions = (blocks as Block[]).find((block) => block.type === 'actions');
    return (actions?.elements ?? []).flatMap((element) => element.action_id ?? []);
}

function modalActionButton(
    blocks: unknown[],
    actionId: string,
): {type?: string; action_id?: string; text?: {text?: string}; value?: string} | undefined {
    return (blocks as Block[])
        .flatMap((block) => block.type === 'actions' ? (block.elements ?? []) : [])
        .find((element) => element.action_id === actionId);
}

void test('report message contains the plan and persistent workflow controls', () => {
    const message = buildWorkflowRunReportMessage(view());
    assert.deepEqual(actionIds(message.blocks), [ACTION_IDS.wfReportDetails, ACTION_IDS.wfCancel]);
    assert.doesNotMatch(JSON.stringify(message.blocks), /выполнено|упало \d|активно|ожидает \d/u);
    assert.doesNotMatch(message.text, / — /u);
    const plan = (message.blocks as Block[]).find((block) => block.type === 'plan');
    assert.equal(plan?.title, 'develop');
    assert.deepEqual(plan?.tasks?.map((task) => task.status), ['complete', 'in_progress']);
    assert.deepEqual((message.blocks as Block[]).map(({type}) => type), ['plan', 'actions']);
    assert.doesNotMatch(JSON.stringify(message.blocks), /🟩|🟦|Сейчас:/u);
});

void test('terminal report keeps details and removes cancel', () => {
    const message = buildWorkflowRunReportMessage(view({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
    }));
    assert.deepEqual(
        (message.blocks as Block[]).map(({type}) => type),
        ['plan', 'actions', 'context_actions'],
    );
    assert.deepEqual(actionIds(message.blocks), [ACTION_IDS.wfReportDetails]);
});

void test('feedback controls are offered once the run is terminal', () => {
    const active = buildWorkflowRunReportMessage(view());
    // A live run cannot be rated: `handleWorkflowFeedback` answers `not_terminal`.
    assert.equal(
        (active.blocks as Block[]).some((block) => block.type === 'context_actions'),
        false,
    );

    const terminal = buildWorkflowRunReportMessage(view({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
    }));
    const feedback = (terminal.blocks as Block[])
        .find((block) => block.type === 'context_actions')
        ?.elements
        ?.at(0);
    assert.equal(feedback?.type, 'feedback_buttons');
    assert.equal(feedback?.action_id, ACTION_IDS.wfReportFeedback);
    // The button value is what the action handler parses back, so it must round-trip exactly.
    assert.deepEqual(
        parseWorkflowRunFeedbackTuple(feedback?.positive_button?.value),
        {workflowRunId: 'run-1', rating: 'positive'},
    );
    assert.deepEqual(
        parseWorkflowRunFeedbackTuple(feedback?.negative_button?.value),
        {workflowRunId: 'run-1', rating: 'negative'},
    );
    assert.equal(parseWorkflowRunFeedbackTuple('{"workflowRunId":"run-1","rating":"bad"}'), null);
});

void test('recovery report uses a warning and keeps reconciliation details behind Подробнее', () => {
    const recoveryView = view({
        status: 'recovery_required',
        finishedAt: '2026-08-11T10:05:00.000Z',
        errorSummary: 'Publication requires reconciliation.',
        recovery: {
            reason: 'Check whether the release was created.',
            actionId: 'publish-release',
            reconciliationRequired: true,
            authoritativeLookup: 'gitlab:get-release-by-tag',
        },
    });
    const message = buildWorkflowRunReportMessage(recoveryView);
    const renderedMessage = JSON.stringify(message.blocks);

    assert.match(message.text, /:warning:.*требуется восстановление/u);
    assert.match(renderedMessage, /Требуется восстановление/u);
    assert.doesNotMatch(renderedMessage, /Check whether the release was created/u);
    assert.deepEqual(actionIds(message.blocks), [ACTION_IDS.wfReportDetails]);
    assert.equal(
        (message.blocks as Block[]).some((block) => block.type === 'context_actions'),
        false,
    );

    const modal = buildWorkflowRunReportDetailsModal(recoveryView) as Modal;
    const renderedModal = JSON.stringify(modal.blocks);
    assert.match(renderedModal, /Check whether the release was created/u);
    assert.match(renderedModal, /publish-release/u);
    assert.match(renderedModal, /gitlab:get-release-by-tag/u);
});

void test('recovery details degrade to the redacted run error when metadata is unavailable', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({
        status: 'recovery_required',
        finishedAt: '2026-08-11T10:05:00.000Z',
        errorSummary: 'Reconciliation metadata is unavailable.',
        recovery: null,
    })) as Modal;
    assert.match(JSON.stringify(modal.blocks), /Reconciliation metadata is unavailable/u);
});

void test('plan keeps declared order while applying its size bound', () => {
    const steps = [
        ...Array.from({length: 12}, (_unused, index) => step({
            stepId: `completed-${index}`,
            ordinal: index,
            status: 'completed',
        })),
        ...Array.from({length: 12}, (_unused, index) => step({
            stepId: `pending-${index}`,
            ordinal: 20 + index,
            status: 'pending',
        })),
        step({stepId: 'failed', ordinal: 50, status: 'failed', errorSummary: 'redacted'}),
        step({stepId: 'waiting', ordinal: 51, status: 'waiting'}),
        step({stepId: 'started', ordinal: 52, status: 'started'}),
    ];

    const selected = selectPlanSteps({steps, rootStateScope: 'develop'});
    assert.equal(selected.length, 20);
    assert.deepEqual(
        selected.map(({stepId}) => stepId),
        Array.from({length: 12}, (_unused, index) => `completed-${index}`).concat(
            Array.from({length: 8}, (_unused, index) => `pending-${index}`),
        ),
    );
});

void test('report ids stay stable and tasks expose only their names and statuses', () => {
    const first = buildWorkflowRunReportMessage(view());
    const second = buildWorkflowRunReportMessage(view({revision: 2}));
    const firstIds = (first.blocks as Block[]).flatMap((block) => block.block_id ?? []);
    const secondIds = (second.blocks as Block[]).flatMap((block) => block.block_id ?? []);
    assert.equal(new Set(firstIds).size, firstIds.length);
    assert.deepEqual(firstIds, secondIds);

    const plan = (first.blocks as Block[]).find((block) => block.type === 'plan');
    const renderedTasks = JSON.stringify(plan?.tasks);
    assert.doesNotMatch(renderedTasks, /kind|attempt|duration|details|input|output|paramsSummary/u);

    const firstChunks = buildWorkflowRunReportStreamChunks(view());
    const secondChunks = buildWorkflowRunReportStreamChunks(view({revision: 2}));
    assert.deepEqual(firstChunks, secondChunks);
});

void test('questions keep the standard live report controls', () => {
    const waitingOnQuestions = buildWorkflowRunReportMessage(view({
        status: 'waiting',
        pendingPrompt: {
            kind: 'questions',
            questionSetId: 'qs-1',
            questionSetRevision: 1,
            questionCount: 2,
            inThread: false,
        },
    })).blocks;
    assert.deepEqual(actionIds(waitingOnQuestions), [ACTION_IDS.wfReportDetails, ACTION_IDS.wfCancel]);

    const waitingOnApproval = buildWorkflowRunReportMessage(view({
        status: 'waiting',
        pendingPrompt: {kind: 'approval'},
    })).blocks;
    assert.deepEqual(actionIds(waitingOnApproval), [ACTION_IDS.wfReportDetails, ACTION_IDS.wfCancel]);
});

void test('a failed run keeps its error out of the compact report', () => {
    const message = buildWorkflowRunReportMessage(view({
        status: 'failed',
        finishedAt: '2026-08-11T10:05:00.000Z',
        errorSummary: 'workflow.step_failed: boom',
    }));
    const rendered = JSON.stringify(message.blocks);
    assert.doesNotMatch(rendered, /workflow\.step_failed: boom/u);
    assert.match(message.text, /develop/u);
});

void test('terminal workflow status settles every Slack plan task', () => {
    const failed = buildWorkflowRunReportMessage(view({
        status: 'failed',
        finishedAt: '2026-08-11T10:05:00.000Z',
    }));
    const failedPlan = (failed.blocks as Block[]).find((block) => block.type === 'plan');
    assert.deepEqual(failedPlan?.tasks?.map(({status}) => status), ['complete', 'error']);

    const completed = buildWorkflowRunReportMessage(view({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
    }));
    const completedPlan = (completed.blocks as Block[]).find((block) => block.type === 'plan');
    assert.deepEqual(completedPlan?.tasks?.map(({status}) => status), ['complete', 'complete']);

    assert.deepEqual(
        buildWorkflowRunReportStreamTaskChunks(view({
            status: 'failed',
            finishedAt: '2026-08-11T10:05:00.000Z',
        })).map(({status}) => status),
        ['complete', 'error'],
    );
});

void test('compact plan renders outcomes only through task status icons', () => {
    const message = buildWorkflowRunReportMessage(view({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
        steps: [
            step({stepId: 'publication', status: 'completed', outcome: 'recovery_required'}),
            step({stepId: 'resolution', ordinal: 1, status: 'completed', outcome: 'not_applied'}),
            step({stepId: 'replies', ordinal: 2, status: 'completed', outcome: 'skipped'}),
            step({stepId: 'outcome', ordinal: 3, status: 'completed', outcome: 'applied'}),
        ],
    }));
    const plan = (message.blocks as Block[]).find((block) => block.type === 'plan');

    assert.deepEqual(plan?.tasks?.map(({status}) => status), [
        'error',
        'error',
        'pending',
        'complete',
    ]);
    assert.deepEqual(plan?.tasks?.map(({title}) => title), [
        'publication',
        'resolution',
        'replies',
        'outcome',
    ]);
    assert.deepEqual(
        buildWorkflowRunReportStreamTaskChunks(view({
            status: 'completed',
            finishedAt: '2026-08-11T10:05:00.000Z',
            steps: [step({stepId: 'publication', status: 'completed', outcome: 'recovery_required'})],
        })).map(({status, title}) => ({status, title})),
        [{status: 'error', title: 'publication'}],
    );
});

void test('details rows mark a handled outcome with its own icon and label', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({
        steps: [
            step({stepId: 'publication', status: 'completed', outcome: 'recovery_required'}),
            step({stepId: 'outcome', ordinal: 1, status: 'completed', outcome: 'applied'}),
        ],
    })) as Modal;
    const rows = (modal.blocks ?? []).map((block) => block.text?.text ?? '');

    const publication = rows.find((row) => row.includes('publication')) ?? '';
    assert.match(publication, /:warning:/u);
    assert.match(publication, /требует восстановления/u);
    const applied = rows.find((row) => row.includes('`outcome`')) ?? '';
    assert.match(applied, /:white_check_mark:/u);
    assert.doesNotMatch(applied, /требует восстановления|не применено|пропущен/u);
});

void test('step details modal says the step returned a fallback instead of a result', () => {
    const details: WorkflowRunStepDetails = {
        workflowRunId: 'run-1',
        workflowName: 'review',
        workflowDescription: null,
        stateScope: 'review',
        definitionName: 'review',
        stepId: 'publication',
        ordinal: 0,
        kind: 'tool',
        status: 'completed',
        outcome: 'recovery_required',
        attempt: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: '2026-08-11T10:00:01.000Z',
        durationMs: 1_000,
        errorSummary: null,
        inputJson: null,
        outputJson: null,
        presentation: {kind: 'tool', toolName: 'publish_review_comment', integrations: []},
    };
    const modal = buildWorkflowRunStepDetailsModal(details) as Modal;
    const rendered = JSON.stringify(modal.blocks);

    assert.match(rendered, /:warning:/u);
    assert.match(rendered, /\*Исход:\* требует восстановления/u);
    assert.match(rendered, /output: null/u);
    assert.match(rendered, /onFailure: return/u);
});

void test('report message stays inside the Slack message block limit for a large run', () => {
    const steps = Array.from({length: 200}, (_unused, index) => step({
        stepId: `step-${index}`,
        ordinal: index,
        stateScope: `nested-${index % 20}@${'a'.repeat(24)}`,
        definitionName: `nested-${index % 20}`,
        status: index % 3 === 0 ? 'started' : 'completed',
    }));
    const message = buildWorkflowRunReportMessage(view({
        steps,
        totals: {total: 200, completed: 134, failed: 0, active: 66, pending: 0},
        truncated: true,
    }));
    assert.ok(message.blocks.length <= 50, `blocks=${message.blocks.length}`);
    for (const block of message.blocks as Block[]) {
        assert.ok((block.text?.text ?? '').length <= SLACK_SECTION_TEXT_MAX_CHARS);
    }
});

void test('details modal respects the view block limit and per-section text limit', () => {
    const steps = Array.from({length: 200}, (_unused, index) => step({
        stepId: `a-really-long-step-identifier-${index}`,
        ordinal: index,
        stateScope: `nested-${index % 25}@${'b'.repeat(24)}`,
        definitionName: `nested-${index % 25}`,
        errorSummary: index % 7 === 0 ? 'x'.repeat(300) : null,
        status: index % 7 === 0 ? 'failed' : 'completed',
    }));
    const modal = buildWorkflowRunReportDetailsModal(view({
        steps,
        totals: {total: 200, completed: 171, failed: 29, active: 0, pending: 0},
        truncated: true,
    })) as Modal;

    assert.equal(modal.type, 'modal');
    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.wfReportDetailsView);
    assert.doesNotMatch(JSON.stringify(modal.blocks), /выполнено \d|упало \d|активно \d|ожидает \d/u);
    assert.ok((modal.blocks?.length ?? 0) <= 100, `blocks=${modal.blocks?.length ?? 0}`);
    for (const block of modal.blocks ?? []) {
        assert.ok(
            (block.text?.text ?? '').length <= SLACK_SECTION_TEXT_MAX_CHARS,
            `section text ${(block.text?.text ?? '').length}`,
        );
    }
});

void test('the plan and root modal hide nested scopes until the subworkflow is opened', () => {
    const nested = view({
        steps: [
            step({stepId: 'observe', stateScope: 'develop', definitionName: 'develop'}),
            step({
                stepId: 'author',
                stateScope: 'implement-change@cccccccccccccccccccccccc',
                definitionName: 'implement-change',
                ordinal: 0,
            }),
            step({
                stepId: 'diff',
                stateScope: 'implement-change@cccccccccccccccccccccccc',
                definitionName: 'implement-change',
                ordinal: 1,
            }),
            step({stepId: 'implement', stateScope: 'develop', definitionName: 'develop', ordinal: 1}),
        ],
        totals: {total: 4, completed: 4, failed: 0, active: 0, pending: 0},
    });

    const plan = (buildWorkflowRunReportMessage(nested).blocks as Block[])
        .find((block) => block.type === 'plan');
    assert.deepEqual(
        plan?.tasks?.map(({title}) => title),
        ['observe', 'implement'],
    );
    assert.deepEqual(
        buildWorkflowRunReportStreamTaskChunks(nested).map(({title}) => title),
        ['observe', 'implement'],
    );

    const rootModal = buildWorkflowRunReportDetailsModal(nested) as Modal;
    assert.doesNotMatch(JSON.stringify(rootModal.blocks), /author/u);

    const nestedModal = buildWorkflowRunReportDetailsModal(nested, {
        stateScope: 'implement-change@cccccccccccccccccccccccc',
        breadcrumbs: ['develop', 'implement-change'],
    }) as Modal;
    assert.match(JSON.stringify(nestedModal.blocks), /author/u);
});

void test('details modal isolates an explicitly selected nested scope', () => {
    const report = view({
        steps: [
            step({stepId: 'observe', stateScope: 'develop', definitionName: 'develop'}),
            step({
                stepId: 'author',
                stateScope: 'implement-change@cccccccccccccccccccccccc',
                definitionName: 'implement-change',
            }),
        ],
        totals: {total: 2, completed: 2, failed: 0, active: 0, pending: 0},
    });
    const modal = buildWorkflowRunReportDetailsModal(report, {
        stateScope: 'implement-change@cccccccccccccccccccccccc',
    }) as Modal;
    const rendered = JSON.stringify(modal.blocks);
    assert.doesNotMatch(rendered, /observe|\*develop\*|develop —/u);
    assert.match(rendered, /author/u);
});

void test('details modal omits duplicated root workflow name and status', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({
        status: 'failed',
        finishedAt: '2026-08-11T10:05:00.000Z',
    })) as Modal;
    const rendered = JSON.stringify(modal.blocks);
    assert.doesNotMatch(rendered, /review — упал|develop — упал|\*develop\*/u);
    assert.equal(modal.type, 'modal');
});

void test('failed step error is rendered as a fenced code block in the workflow details list', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({
        steps: [step({status: 'failed', errorSummary: 'workflow.step_failed: boom'})],
        totals: {total: 1, completed: 0, failed: 1, active: 0, pending: 0},
    })) as Modal;
    const rendered = JSON.stringify(modal.blocks);
    assert.match(rendered, /```workflow\.step_failed: boom```/u);
});

void test('details modal gives every displayed step its own details button', () => {
    const modal = buildWorkflowRunReportDetailsModal(view()) as Modal;
    const stepButtons = (modal.blocks ?? []).flatMap((block) =>
        block.accessory?.action_id === ACTION_IDS.wfReportStepDetails
            ? [block.accessory]
            : []
    );
    assert.equal(stepButtons.length, 2);
    assert.deepEqual(
        stepButtons.map((button) => JSON.parse(button.value ?? '{}')),
        [
            {workflowRunId: 'run-1', stateScope: 'develop', stepId: 'observe', breadcrumbs: ['develop']},
            {workflowRunId: 'run-1', stateScope: 'develop', stepId: 'implement', breadcrumbs: ['develop']},
        ],
    );
});

void test('workflow details use an emoji instead of textual step kind', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({
        steps: [step({stepId: 'observe', kind: 'tool'})],
        totals: {total: 1, completed: 1, failed: 0, active: 0, pending: 0},
    })) as Modal;
    const visibleText = (modal.blocks ?? []).map((block) => block.text?.text ?? '').join('\n');
    assert.match(visibleText, /🧩 `observe`/u);
    assert.doesNotMatch(visibleText, /_tool_|· tool/u);
});

void test('details modal exposes trace export only when the caller can export traces', () => {
    const userModal = buildWorkflowRunReportDetailsModal(view()) as Modal;
    assert.equal(
        modalActionButton(userModal.blocks ?? [], ACTION_IDS.wfReportExportTrace),
        undefined,
    );

    const adminModal = buildWorkflowRunReportDetailsModal(view(), {canExportTrace: true}) as Modal;
    const exportButton = modalActionButton(adminModal.blocks ?? [], ACTION_IDS.wfReportExportTrace);
    assert.ok(exportButton);
    assert.deepEqual(JSON.parse(exportButton?.value ?? '{}'), {workflowRunId: 'run-1'});
});

void test('Tool step details hide input behind an action and keep output visible', () => {
    const details: WorkflowRunStepDetails = {
        workflowRunId: 'run-1',
        workflowName: 'Проверка репозитория',
        workflowDescription: 'Проверяет доступ к GitLab.',
        stateScope: 'dynamic-root',
        definitionName: 'dynamic-root',
        stepId: 'observe',
        ordinal: 0,
        kind: 'tool',
        status: 'completed',
        outcome: null,
        attempt: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: '2026-08-11T10:00:01.000Z',
        durationMs: 1_000,
        errorSummary: null,
        inputJson: '{\n  "repository": "sprout"\n}',
        outputJson: '{\n  "ok": true\n}',
        presentation: {
            kind: 'tool',
            toolName: 'observe_repository',
            integrations: [{
                workflowAlias: 'source',
                provider: 'gitlab',
                ownerKind: 'team',
                alias: 'platform',
                accountId: 'gitlab-user-42',
                credentialOwnerUserId: 'canonical-user-7',
            }],
        },
    };
    const modal = buildWorkflowRunStepDetailsModal(details) as Modal;
    const rendered = JSON.stringify(modal.blocks);
    assert.doesNotMatch(rendered, /sprout/u);
    assert.match(rendered, /Output/u);
    assert.ok(modalActionButton(modal.blocks ?? [], ACTION_IDS.wfReportStepInput));
    const visibleText = (modal.blocks ?? []).map((block) => block.text?.text ?? '').join('\n');
    assert.doesNotMatch(visibleText, /Метаданные|Зависимости|Эффекты|Scope|Тип:/u);
    assert.match(visibleText, /\*Попыток:\* 1/u);
    assert.match(visibleText, /\*Длительность:\* 1s/u);
    assert.match(visibleText, /\*Tool:\* `observe_repository`/u);
    assert.match(visibleText, /`source` → `gitlab`/u);
    assert.doesNotMatch(visibleText, /Функция/u);
    assert.match(rendered, /gitlab/u);
    assert.match(rendered, /platform/u);
    assert.match(rendered, /gitlab-user-42/u);
    assert.match(rendered, /canonical-user-7/u);

    const inputModal = buildWorkflowRunStepInputModal(details) as Modal;
    assert.match(JSON.stringify(inputModal.blocks), /repository/u);
});

void test('agent step details treat cached input as part of input and recover a missing total', () => {
    const details: WorkflowRunStepDetails = {
        workflowRunId: 'run-1',
        workflowName: 'review',
        workflowDescription: null,
        stateScope: 'review',
        definitionName: 'review',
        stepId: 'security',
        ordinal: 0,
        kind: 'agent',
        status: 'completed',
        outcome: null,
        attempt: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: '2026-08-11T10:01:00.000Z',
        durationMs: 60_000,
        errorSummary: null,
        inputJson: '{}',
        outputJson: '{}',
        presentation: {
            kind: 'agent',
            agentName: 'security-reviewer',
            provider: 'codex',
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
            systemPrompt: 'Review the change.',
            tools: [],
            integrations: [],
            storages: [],
            tokens: {
                input: 120,
                cachedInput: 20,
                output: 30,
                total: null,
            },
        },
    };

    const modal = buildWorkflowRunStepDetailsModal(details) as Modal;
    const visibleText = (modal.blocks ?? []).map((block) => block.text?.text ?? '').join('\n');
    assert.match(
        visibleText,
        /\*Токены:\* 150 total · 100 uncached input · 20 cached input · 30 output/u,
    );
    assert.doesNotMatch(visibleText, /нет полных данных/u);
});

void test('workflow approvals are rendered inside the live report', () => {
    const message = buildWorkflowRunReportMessage(view({
        status: 'waiting',
        approvals: [{
            approvalId: 'approval-1',
            actionName: 'scm.upsertPullRequest',
            level: 'critical',
            paramsSummary: '{\n  "title": "Update"\n}',
            status: 'active',
            resolvedAt: null,
            comment: null,
        }],
    }));
    const rendered = JSON.stringify(message.blocks);
    assert.match(rendered, /scm\.upsertPullRequest|Update/u);
    assert.doesNotMatch(rendered, new RegExp(ACTION_IDS.wfReportApprovals, 'u'));
    assert.match(rendered, new RegExp(ACTION_IDS.approvalApprove, 'u'));
});

void test('resolved workflow approval stays in the report without decision buttons', () => {
    const message = buildWorkflowRunReportMessage(view({
        approvals: [{
            approvalId: 'approval-1',
            actionName: 'scm.upsertPullRequest',
            level: 'critical',
            paramsSummary: '{}',
            status: 'approved',
            resolvedAt: '2026-08-11T10:02:00.000Z',
            comment: null,
        }],
    }));
    const rendered = JSON.stringify(message.blocks);
    assert.match(rendered, /Подтверждено/u);
    assert.doesNotMatch(rendered, new RegExp(ACTION_IDS.approvalApprove, 'u'));
    assert.match(rendered, new RegExp(ACTION_IDS.approvalDetails, 'u'));
});

void test('subworkflow step details expose a breadcrumb-preserving drill-down action', () => {
    const modal = buildWorkflowRunStepDetailsModal({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        workflowDescription: null,
        stateScope: 'develop',
        definitionName: 'develop',
        stepId: 'implement',
        ordinal: 1,
        kind: 'workflow',
        status: 'completed',
        outcome: null,
        attempt: 1,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: '2026-08-11T10:01:00.000Z',
        durationMs: 60_000,
        errorSummary: null,
        inputJson: '{}',
        outputJson: '{}',
        presentation: {
            kind: 'subworkflow',
            targets: [{workflowName: 'implement-change', execution: 'nested'}],
            collection: false,
            instances: [{
                workflowRunId: 'run-1',
                stateScope: 'implement-change@abc',
                workflowName: 'implement-change',
                itemKey: null,
                status: 'completed',
            }],
        },
    }, ['develop']) as Modal;
    const button = (modal.blocks ?? []).find((block) =>
        block.accessory?.action_id === ACTION_IDS.wfReportSubworkflow
    )?.accessory;
    assert.ok(button);
    assert.deepEqual(JSON.parse(button.value ?? '{}'), {
        workflowRunId: 'run-1',
        stateScope: 'implement-change@abc',
        breadcrumbs: ['develop', 'implement-change'],
    });
});

void test('details modal says so when the full step list is unavailable', () => {
    const modal = buildWorkflowRunReportDetailsModal(view({graphUnavailable: true})) as Modal;
    assert.match(JSON.stringify(modal.blocks), /Полный список шагов недоступен/u);
});

void test('approval summary blocks link back to the step breakdown', () => {
    const blocks = buildWorkflowRunReportSummaryBlocks(view());
    assert.deepEqual(actionIds(blocks), [ACTION_IDS.wfReportDetails, ACTION_IDS.wfCancel]);
});

void test('questions modal round-trips index to question id through private metadata', () => {
    const modal = buildWorkflowRunQuestionsModal(
        {workflowRunId: 'run-1', questionSetId: 'qs-1', questionSetRevision: 2},
        [
            {id: 'confirm.schema', prompt: 'Подтвердить схему миграции?', required: true},
            {id: 'note', prompt: 'Комментарий', required: false},
        ],
    ) as Modal;

    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.wfQuestionsSubmit);
    const metadata = JSON.parse(modal.private_metadata ?? '{}') as {
        workflowRunId: string;
        questionSetId: string;
        questionSetRevision: number;
        questionIds: string[];
    };
    assert.deepEqual(metadata, {
        workflowRunId: 'run-1',
        questionSetId: 'qs-1',
        questionSetRevision: 2,
        questionIds: ['confirm.schema', 'note'],
    });

    const inputs = (modal.blocks ?? []).filter((block) => block.type === 'input');
    assert.equal(inputs.length, 2);
    // Block/action ids are positional because Slack ids cannot carry arbitrary characters such as
    // the dot in `confirm.schema`; the mapping lives in private_metadata.
    assert.equal(inputs[0]?.block_id, wfQuestionBlockId(0));
    assert.equal(inputs[0]?.element?.action_id, wfQuestionActionId(0));
    assert.equal(inputs[0]?.optional, false);
    assert.equal(inputs[1]?.optional, true);
    assert.equal(inputs[0]?.element?.multiline, true);
});

void test('questions modal caps the question count and keeps metadata under the Slack limit', () => {
    const questions = Array.from({length: 120}, (_unused, index) => ({
        id: `question-with-a-fairly-long-identifier-${index}`,
        prompt: `Вопрос ${index}`,
        required: index % 2 === 0,
    }));
    const modal = buildWorkflowRunQuestionsModal(
        {workflowRunId: 'run-1', questionSetId: 'qs-1', questionSetRevision: 1},
        questions,
    ) as Modal;

    const inputs = (modal.blocks ?? []).filter((block) => block.type === 'input');
    assert.equal(inputs.length, SLACK_QUESTIONS_MODAL_MAX_QUESTIONS);
    assert.ok((modal.blocks?.length ?? 0) <= 100);
    assert.ok((modal.private_metadata ?? '').length <= 3_000);
    assert.match(JSON.stringify(modal.blocks), /Показаны первые 40 из 120/u);
});

void test('question labels stay inside the Slack label limit', () => {
    const modal = buildWorkflowRunQuestionsModal(
        {workflowRunId: 'run-1', questionSetId: 'qs-1', questionSetRevision: 1},
        [{id: 'long', prompt: 'п'.repeat(5_000), required: true}],
    ) as Modal;
    const input = (modal.blocks ?? []).find((block) => block.type === 'input');
    assert.ok((input?.label?.text ?? '').length <= 150);
});

void test('question modal preserves full requirements beyond the short input label', () => {
    const prompt = 'Описание '.repeat(40) + 'Максимальный размер файла: 2 МБ?';
    const modal = buildWorkflowRunQuestionsModal(
        {workflowRunId: 'child-run', questionSetId: 'qs-1', questionSetRevision: 1},
        [{id: 'requirements', prompt, required: true}],
    ) as Modal;
    assert.ok(JSON.stringify(modal.blocks).includes(prompt));
    assert.ok((modal.blocks?.length ?? 0) <= 100);
});

void test('static plan blocks render the launch-approval step list', () => {
    const blocks = buildWorkflowPlanSummaryBlocks({
        workflowName: 'dynamic-report',
        steps: [
            {stepId: 'fetch', ordinal: 1, kind: 'tool'},
            {stepId: 'observe', ordinal: 0, kind: 'tool'},
        ],
        stepCount: 2,
        truncated: false,
    });
    const rendered = JSON.stringify(blocks);
    assert.match(rendered, /dynamic-report/u);
    // Ordered by declared ordinal, not by input order.
    assert.ok(rendered.indexOf('observe') < rendered.indexOf('fetch'));
});

void test('static plan blocks are empty without steps and flag truncation', () => {
    assert.deepEqual(
        buildWorkflowPlanSummaryBlocks({
            workflowName: 'x',
            steps: [],
            stepCount: 0,
            truncated: false,
        }),
        [],
    );
    assert.match(
        JSON.stringify(buildWorkflowPlanSummaryBlocks({
            workflowName: 'x',
            steps: [{stepId: 's', ordinal: 0, kind: 'tool'}],
            stepCount: 90,
            truncated: true,
        })),
        /Показаны не все шаги/u,
    );
});

void test('step identifiers cannot forge Slack markup', () => {
    const message = buildWorkflowRunReportMessage(view({
        workflowName: '<!channel>',
        steps: [step({stepId: '<!here>', status: 'started'})],
        totals: {total: 1, completed: 0, failed: 0, active: 1, pending: 0},
    }));
    const plan = (message.blocks as Block[]).find((block) => block.type === 'plan');
    assert.equal(plan?.title, '<!channel>');
    assert.equal(plan?.tasks?.[0]?.title, '<!here>');
    assert.equal((message.blocks as Block[]).some((block) => block.type === 'section'), false);
});
