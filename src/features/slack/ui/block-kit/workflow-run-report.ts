import {z} from 'zod';
import {
    formatWorkflowRunReportDuration,
    isFallbackStepOutcome,
    isRateableWorkflowRunReportStatus,
    progressBar,
    statusEmoji,
    statusLabel,
    stepOutcomeLabel,
    type WorkflowRunReportStep,
    type WorkflowRunReportView,
    type WorkflowRunStepDetails,
} from '../../../channels/core/workflow-run-report';
import {SLACK_SECTION_TEXT_MAX_CHARS} from './approvals';
import {ACTION_IDS, VIEW_CALLBACK_IDS} from './ids';
import {stableSha256} from '../../../workflows/engine/common';

/** Slack caps a message at 50 blocks and a view at 100. */
const SLACK_MESSAGE_MAX_BLOCKS = 50;
const SLACK_VIEW_MAX_BLOCKS = 100;
const SLACK_PRIVATE_METADATA_MAX_CHARS = 3_000;
/** Rows per section, sized so a full section stays under the 3 000 character text limit. */
const DETAILS_ROWS_PER_SECTION = 12;
const MAX_PLAN_STEPS = 20;
const MAX_INLINE_APPROVALS = 20;
/**
 * Each question costs one input block plus the header/context blocks, so the modal must stop well
 * short of the 100-block view limit.
 */
export const SLACK_QUESTIONS_MODAL_MAX_QUESTIONS = 40;

export type WorkflowRunQuestionsTuple = {
    workflowRunId: string;
    questionSetId: string;
    questionSetRevision: number;
};

export type WorkflowRunQuestion = {
    id: string;
    prompt: string;
    required: boolean;
};

export type WorkflowRunStepDetailsTuple = {
    workflowRunId: string;
    stateScope: string;
    stepId: string;
    breadcrumbs?: string[];
};

const WorkflowRunStepDetailsTupleSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    stateScope: z.string().min(1).max(256),
    stepId: z.string().min(1).max(128),
    breadcrumbs: z.array(z.string().min(1).max(256)).max(16).optional(),
}).strict();

export type WorkflowRunSubworkflowTuple = {
    workflowRunId: string;
    stateScope: string | null;
    breadcrumbs: string[];
};

export type WorkflowRunTraceExportTuple = {
    workflowRunId: string;
};

const WorkflowRunSubworkflowTupleSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    stateScope: z.string().min(1).max(256).nullable(),
    breadcrumbs: z.array(z.string().min(1).max(256)).min(1).max(16),
}).strict();

const WorkflowRunTraceExportTupleSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
}).strict();

export type WorkflowRunFeedbackTuple = {
    workflowRunId: string;
    rating: 'positive' | 'negative';
};

const WorkflowRunFeedbackTupleSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    rating: z.enum(['positive', 'negative']),
}).strict();

export function parseWorkflowRunFeedbackTuple(
    value: string | undefined,
): WorkflowRunFeedbackTuple | null {
    if (value === undefined) return null;
    try {
        const parsed = WorkflowRunFeedbackTupleSchema.safeParse(JSON.parse(value) as unknown);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function parseWorkflowRunSubworkflowTuple(
    value: string | undefined,
): WorkflowRunSubworkflowTuple | null {
    if (value === undefined) return null;
    try {
        const parsed = WorkflowRunSubworkflowTupleSchema.safeParse(JSON.parse(value) as unknown);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function parseWorkflowRunTraceExportTuple(
    value: string | undefined,
): WorkflowRunTraceExportTuple | null {
    if (value === undefined) return null;
    try {
        const parsed = WorkflowRunTraceExportTupleSchema.safeParse(JSON.parse(value) as unknown);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function parseWorkflowRunStepDetailsTuple(
    value: string | undefined,
): WorkflowRunStepDetailsTuple | null {
    if (value === undefined) return null;
    try {
        const parsed = WorkflowRunStepDetailsTupleSchema.safeParse(JSON.parse(value) as unknown);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export type WorkflowRunQuestionsModalMetadata = WorkflowRunQuestionsTuple & {
    questionIds: string[];
};

export function wfQuestionBlockId(index: number): string {
    return `wf_question_${index}_block`;
}

export function wfQuestionActionId(index: number): string {
    return `wf_question_${index}_input`;
}

export function buildWorkflowRunReportMessage(
    view: WorkflowRunReportView,
): {text: string; blocks: unknown[]} {
    const inlineApprovals = view.approvals.slice(0, MAX_INLINE_APPROVALS);
    return {
        text: view.status === 'recovery_required'
            ? `:warning: Workflow ${view.workflowName}: требуется восстановление`
            : `${statusEmoji(view.status)} Workflow ${view.workflowName}`,
        blocks: [
            buildWorkflowRunPlanBlock(view),
            ...(view.status === 'recovery_required'
                ? [buildWorkflowRunRecoveryNotice()]
                : []),
            ...inlineApprovals.flatMap((approval) => buildWorkflowReportApprovalBlocks(approval)),
            buildWorkflowRunReportActions(view, inlineApprovals.length < view.approvals.length),
            ...(isRateableWorkflowRunReportStatus(view.status)
                ? [buildWorkflowRunFeedbackBlock(view)]
                : []),
        ].slice(0, SLACK_MESSAGE_MAX_BLOCKS),
    };
}

function buildWorkflowRunRecoveryNotice(): unknown {
    return section(
        ':warning: *Требуется восстановление*\n'
        + 'Откройте «Подробнее», чтобы узнать, что проверить.',
    );
}

export type WorkflowRunReportStreamTask = {
    type: 'task_update';
    id: string;
    title: string;
    status: 'pending' | 'in_progress' | 'complete' | 'error';
};

export type WorkflowRunReportStreamChunk =
    | {type: 'plan_update'; title: string}
    | WorkflowRunReportStreamTask;

export function buildWorkflowRunReportStreamChunks(
    view: WorkflowRunReportView,
): WorkflowRunReportStreamChunk[] {
    return [
        {type: 'plan_update', title: view.workflowName},
        ...buildWorkflowRunReportStreamTaskChunks(view),
    ];
}

export function buildWorkflowRunReportStreamTaskChunks(
    view: WorkflowRunReportView,
): WorkflowRunReportStreamTask[] {
    return selectPlanSteps(view).map((step) => ({
        type: 'task_update' as const,
        id: planTaskId(view.workflowRunId, step),
        title: step.stepId,
        status: planTaskStatus(step, view.status),
    }));
}

export function buildWorkflowRunApprovalsModal(view: WorkflowRunReportView): unknown {
    const approvals = view.approvals.slice(0, 40);
    const blocks = approvals.flatMap((approval) => buildWorkflowReportApprovalBlocks(approval));
    if (approvals.length < view.approvals.length) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: `_Показаны первые ${approvals.length} запросов._`}],
        });
    }
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfReportDetailsView,
        title: {type: 'plain_text', text: 'Approvals workflow'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: blocks.slice(0, SLACK_VIEW_MAX_BLOCKS),
    };
}

function buildWorkflowReportApprovalBlocks(
    approval: WorkflowRunReportView['approvals'][number],
): unknown[] {
    const critical = approval.level === 'critical';
    const summary = approval.paramsSummary === ''
        ? ''
        : `\n*Параметры:*\n\`\`\`${approval.paramsSummary.split('```').join('``\u200b`')}\`\`\``;
    if (approval.status !== 'active') {
        const label = approvalStatusLabel(approval.status);
        const comment = approval.comment === null
            ? ''
            : `\n> ${escapeText(approval.comment)}`;
        return [{
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: truncate(
                    `${label} \`${escapeText(approval.actionName)}\`${comment}`,
                    SLACK_SECTION_TEXT_MAX_CHARS,
                ),
            },
            accessory: {
                type: 'button',
                action_id: ACTION_IDS.approvalDetails,
                text: {type: 'plain_text', text: 'Подробнее'},
                value: approval.approvalId,
            },
        }];
    }
    return [{
        type: 'section',
        text: {
            type: 'mrkdwn',
            text: truncate(
                `${critical ? ':red_circle:' : ':large_blue_circle:'} *${critical ? 'Критическое действие' : 'Требуется approval'}*\n`
                + `\`${escapeText(approval.actionName)}\`${summary}`,
                SLACK_SECTION_TEXT_MAX_CHARS,
            ),
        },
    }, {
        type: 'actions',
        elements: [{
            type: 'button',
            style: 'primary',
            action_id: ACTION_IDS.approvalApprove,
            text: {type: 'plain_text', text: 'Подтвердить'},
            value: approval.approvalId,
        }, {
            type: 'button',
            style: 'danger',
            action_id: ACTION_IDS.approvalDeny,
            text: {type: 'plain_text', text: 'Запретить'},
            value: approval.approvalId,
        }, {
            type: 'button',
            action_id: ACTION_IDS.approvalComment,
            text: {type: 'plain_text', text: 'Комментарий'},
            value: approval.approvalId,
        }, {
            type: 'button',
            action_id: ACTION_IDS.approvalDetails,
            text: {type: 'plain_text', text: 'Подробнее'},
            value: approval.approvalId,
        }],
    }];
}

function buildWorkflowRunReportActions(
    view: WorkflowRunReportView,
    approvalsTruncated: boolean,
): unknown {
    const elements: unknown[] = [{
        type: 'button',
        action_id: ACTION_IDS.wfReportDetails,
        text: {type: 'plain_text', text: 'Подробнее'},
        value: view.workflowRunId,
    }];
    if (['queued', 'running', 'waiting'].includes(view.status)) {
        elements.push({
            type: 'button',
            style: 'danger',
            action_id: ACTION_IDS.wfCancel,
            text: {type: 'plain_text', text: 'Отменить'},
            value: view.workflowRunId,
        });
    }
    if (approvalsTruncated) {
        elements.push({
            type: 'button',
            action_id: ACTION_IDS.wfReportApprovals,
            text: {type: 'plain_text', text: 'История approvals'},
            value: view.workflowRunId,
        });
    }
    return {type: 'actions', elements};
}

function buildWorkflowRunFeedbackBlock(view: WorkflowRunReportView): unknown {
    return {
        type: 'context_actions',
        block_id: `wf_${stableId([view.workflowRunId, 'feedback'])}`,
        elements: [{
            type: 'feedback_buttons',
            action_id: ACTION_IDS.wfReportFeedback,
            positive_button: {
                text: {type: 'plain_text', text: '👍'},
                accessibility_label: 'Оценить результат положительно',
                value: workflowRunFeedbackValue(view.workflowRunId, 'positive'),
            },
            negative_button: {
                text: {type: 'plain_text', text: '👎'},
                accessibility_label: 'Оценить результат отрицательно',
                value: workflowRunFeedbackValue(view.workflowRunId, 'negative'),
            },
        }],
    };
}

function workflowRunFeedbackValue(
    workflowRunId: string,
    rating: WorkflowRunFeedbackTuple['rating'],
): string {
    return JSON.stringify({workflowRunId, rating} satisfies WorkflowRunFeedbackTuple);
}

function approvalStatusLabel(status: Exclude<WorkflowRunReportView['approvals'][number]['status'], 'active'>): string {
    if (status === 'approved') return ':white_check_mark: Подтверждено';
    if (status === 'commented') return ':speech_balloon: Отклонено с комментарием';
    if (status === 'expired') return ':hourglass_flowing_sand: Время ожидания истекло';
    if (status === 'cancelled') return ':no_entry_sign: Отменено';
    return ':x: Отклонено';
}

function buildWorkflowRunPlanBlock(view: WorkflowRunReportView): unknown {
    const selected = selectPlanSteps(view);
    return {
        type: 'plan',
        block_id: `wf_${stableId([view.workflowRunId, 'plan'])}`,
        title: view.workflowName,
        tasks: selected.map((step) => ({
            task_id: planTaskId(view.workflowRunId, step),
            title: step.stepId,
            status: planTaskStatus(step, view.status),
        })),
    };
}

/**
 * The plan is the checklist of the workflow the user launched. Nested children and forEach items
 * run under their own scopes inside the same run, and their step ids are meaningless without the
 * scope they belong to, so they are left to the per-scope details modal instead of being flattened
 * into the launched workflow's checklist.
 */
export function selectPlanSteps(
    view: Pick<WorkflowRunReportView, 'steps' | 'rootStateScope'>,
): WorkflowRunReportStep[] {
    return view.steps
        .filter((step) => step.stateScope === view.rootStateScope)
        .slice(0, MAX_PLAN_STEPS);
}

function planTaskStatus(
    step: WorkflowRunReportStep,
    runStatus: WorkflowRunReportView['status'],
): 'pending' | 'in_progress' | 'complete' | 'error' {
    // Outcome first: these steps are recorded `completed`, and their result is the whole point.
    if (isFallbackStepOutcome(step.outcome)) return 'error';
    if (step.outcome === 'skipped') return 'pending';
    if (step.status === 'completed') return 'complete';
    if (step.status === 'failed') return 'error';
    if (runStatus === 'completed') return 'complete';
    if (
        runStatus === 'failed'
        || runStatus === 'cancelled'
        || runStatus === 'recovery_required'
    ) return 'error';
    if (step.status === 'started' || step.status === 'waiting') return 'in_progress';
    return 'pending';
}

function planTaskId(workflowRunId: string, step: WorkflowRunReportStep): string {
    return `task_${stableId([workflowRunId, step.stateScope, step.stepId])}`;
}

function stableId(parts: readonly string[]): string {
    return stableSha256(parts).slice('sha256:'.length, 'sha256:'.length + 24);
}

/** Compact progress summary for embedding into an approval request. */
export function buildWorkflowRunReportSummaryBlocks(view: WorkflowRunReportView): unknown[] {
    return [
        {type: 'divider'},
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `${statusEmoji(view.status)} Workflow *${escapeText(view.workflowName)}* — `
                    + `${statusLabel(view.status)}\n`
                    + (view.workflowDescription === null
                        ? ''
                        : `${escapeText(view.workflowDescription)}\n`)
                    + progressBar(view.steps),
            },
        },
        buildWorkflowRunReportActions(view, false),
    ];
}

export function buildWorkflowRunReportDetailsModal(
    view: WorkflowRunReportView,
    options: {stateScope?: string | null; breadcrumbs?: string[]; canExportTrace?: boolean} = {},
): unknown {
    const breadcrumbs = options.breadcrumbs ?? [view.workflowName];
    const visibleStateScope = options.stateScope ?? view.rootStateScope;
    const visibleSteps = view.steps.filter((step) =>
        step.stateScope === visibleStateScope
    );
    const blocks: unknown[] = [{
        type: 'section',
        text: {type: 'mrkdwn', text: progressBar(visibleSteps)},
    }];
    if (view.workflowDescription !== null) {
        blocks.push({
            type: 'section',
            text: {type: 'mrkdwn', text: escapeText(view.workflowDescription)},
        });
    }
    appendRecoveryDetails(blocks, view);
    if (options.canExportTrace) {
        blocks.push({
            type: 'actions',
            elements: [{
                type: 'button',
                action_id: ACTION_IDS.wfReportExportTrace,
                text: {type: 'plain_text', text: 'Экспорт trace'},
                value: JSON.stringify({
                    workflowRunId: view.workflowRunId,
                } satisfies WorkflowRunTraceExportTuple),
            }],
        });
    }

    // One section group per observed state scope: an inline child workflow runs under its own
    // scope, and a forEach produces one scope per item, so the same definition legitimately
    // appears more than once.
    for (const [stateScope, steps] of groupByScope(visibleSteps)) {
        if (blocks.length >= SLACK_VIEW_MAX_BLOCKS - 2) {
            blocks.push({
                type: 'context',
                elements: [{type: 'mrkdwn', text: '_Показана только часть шагов._'}],
            });
            break;
        }
        const nestedScopeLabel = scopeLabel(stateScope, steps, view.workflowName);
        if (nestedScopeLabel !== null) {
            blocks.push({type: 'divider'});
            blocks.push({
                type: 'section',
                text: {type: 'mrkdwn', text: `*${escapeText(nestedScopeLabel)}*`},
            });
        }
        for (const step of steps) {
            if (blocks.length >= SLACK_VIEW_MAX_BLOCKS - 1) break;
            blocks.push({
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: truncate(detailRow(step), SLACK_SECTION_TEXT_MAX_CHARS),
                },
                accessory: {
                    type: 'button',
                    action_id: ACTION_IDS.wfReportStepDetails,
                    text: {type: 'plain_text', text: 'Открыть'},
                    value: JSON.stringify({
                        workflowRunId: view.workflowRunId,
                        stateScope: step.stateScope,
                        stepId: step.stepId,
                        breadcrumbs,
                    } satisfies WorkflowRunStepDetailsTuple),
                },
            });
        }
    }

    if (view.truncated || view.graphUnavailable) {
        blocks.push({
            type: 'context',
            elements: [{
                type: 'mrkdwn',
                text: view.graphUnavailable
                    ? '_Полный список шагов недоступен: показаны только выполнявшиеся шаги._'
                    : '_Список шагов обрезан._',
            }],
        });
    }

    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfReportDetailsView,
        title: {type: 'plain_text', text: breadcrumbTitle(breadcrumbs)},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: blocks.slice(0, SLACK_VIEW_MAX_BLOCKS),
    };
}

function appendRecoveryDetails(blocks: unknown[], view: WorkflowRunReportView): void {
    if (view.status !== 'recovery_required') return;
    blocks.push(section(':warning: *Требуется восстановление*'));
    if (view.recovery === null) {
        appendDetailsCodeBlock(
            blocks,
            'Что проверить',
            view.errorSummary ?? 'Описание recovery недоступно. Проверьте trace и логи сервиса.',
        );
        return;
    }
    appendDetailsCodeBlock(blocks, 'Что проверить', view.recovery.reason);
    const references = [
        view.recovery.actionId === null
            ? null
            : `*Action ID:* \`${escapeText(view.recovery.actionId)}\``,
        view.recovery.authoritativeLookup === null
            ? null
            : `*Authoritative lookup:* \`${escapeText(view.recovery.authoritativeLookup)}\``,
    ].filter((line): line is string => line !== null);
    if (references.length > 0) blocks.push(section(references.join('\n')));
}

export function buildWorkflowRunStepDetailsModal(
    details: WorkflowRunStepDetails,
    breadcrumbs: string[] = [details.workflowName],
): unknown {
    const outcome = details.outcome;
    const outcomeLabel = stepOutcomeLabel(outcome);
    const facts = [
        `*Статус:* ${stepOutcomeEmoji(details)} ${details.status}`,
        ...(outcome === null || outcomeLabel === null
            ? []
            : [`*Исход:* ${outcomeLabel} (\`${outcome}\`)`]),
        `*Попыток:* ${details.attempt}`,
        `*Длительность:* ${formatWorkflowRunReportDuration(details.durationMs)}`,
    ];
    const blocks: unknown[] = [{
        type: 'section',
        text: {type: 'mrkdwn', text: `*${breadcrumbs.map(escapeText).join(' › ')} › ${escapeText(details.stepId)}*`},
    }, {
        type: 'section',
        text: {type: 'mrkdwn', text: facts.join('\n')},
    }];
    if (isFallbackStepOutcome(details.outcome)) {
        blocks.push({
            type: 'context',
            elements: [{
                type: 'mrkdwn',
                text: details.outcome === 'recovery_required'
                    ? '_Исход изменяющего действия неизвестен. Шаг вернул `output: null`, '
                        + 'и запуск продолжился по `onFailure: return` — проверьте внешнюю систему руками._'
                    : '_Изменяющее действие точно не применилось. Шаг вернул `output: null`, '
                        + 'и запуск продолжился по `onFailure: return`._',
            }],
        });
    }
    appendPresentationBlocks(blocks, details, breadcrumbs);
    appendDetailsCodeBlock(blocks, 'Ошибка', details.errorSummary);
    if (details.inputJson !== null) {
        blocks.push({
            type: 'actions',
            elements: [{
                type: 'button',
                action_id: ACTION_IDS.wfReportStepInput,
                text: {type: 'plain_text', text: 'Показать input'},
                value: JSON.stringify({
                    workflowRunId: details.workflowRunId,
                    stateScope: details.stateScope,
                    stepId: details.stepId,
                    breadcrumbs,
                } satisfies WorkflowRunStepDetailsTuple),
            }],
        });
    }
    appendDetailsCodeBlock(blocks, 'Output', details.outputJson);
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfReportDetailsView,
        title: {type: 'plain_text', text: truncate(details.stepId, 24)},
        close: {type: 'plain_text', text: 'Назад'},
        blocks: blocks.slice(0, SLACK_VIEW_MAX_BLOCKS),
    };
}

export function buildWorkflowRunStepInputModal(details: WorkflowRunStepDetails): unknown {
    const blocks: unknown[] = [];
    if (details.inputJson !== null) {
        appendChunkedDetailsCodeBlocks(blocks, 'Input', details.inputJson, SLACK_VIEW_MAX_BLOCKS);
    }
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfReportDetailsView,
        title: {type: 'plain_text', text: 'Input шага'},
        close: {type: 'plain_text', text: 'Назад'},
        blocks,
    };
}

export function buildWorkflowRunAgentPromptModal(details: WorkflowRunStepDetails): unknown {
    if (details.presentation.kind !== 'agent') {
        throw new Error('Workflow step is not an agent step.');
    }
    const blocks: unknown[] = [];
    appendChunkedDetailsCodeBlocks(
        blocks,
        'System prompt',
        details.presentation.systemPrompt,
        SLACK_VIEW_MAX_BLOCKS,
    );
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfReportDetailsView,
        title: {type: 'plain_text', text: 'Промпт агента'},
        close: {type: 'plain_text', text: 'Назад'},
        blocks,
    };
}

function appendPresentationBlocks(
    blocks: unknown[],
    details: WorkflowRunStepDetails,
    breadcrumbs: string[],
): void {
    const presentation = details.presentation;
    if (presentation.kind === 'tool') {
        blocks.push(section(
            `*Tool:* \`${escapeText(presentation.toolName)}\``
            + integrationLines(presentation.integrations),
        ));
        return;
    }
    if (presentation.kind === 'agent') {
        const tokenText = formatAgentTokens(presentation.tokens);
        blocks.push(section([
            `*Агент:* \`${escapeText(presentation.agentName)}\``,
            `*Модель:* \`${escapeText(presentation.provider)}/${escapeText(presentation.model)}\``,
            `*Reasoning:* ${presentation.reasoningEffort === null ? '—' : `\`${escapeText(presentation.reasoningEffort)}\``}`,
            `*Токены:* ${tokenText}`,
            `*Tools:* ${presentation.tools.length === 0 ? 'нет' : presentation.tools.map((tool) => `\`${escapeText(tool)}\``).join(', ')}`,
            `*Storages:* ${presentation.storages.length === 0 ? 'нет' : presentation.storages.map((storage) => `\`${escapeText(storage.name)}\` → \`${escapeText(storage.target)}\` (${storage.access})`).join('\n')}`,
        ].join('\n') + integrationLines(presentation.integrations)));
        blocks.push({
            type: 'actions',
            elements: [{
                type: 'button',
                action_id: ACTION_IDS.wfReportAgentPrompt,
                text: {type: 'plain_text', text: 'Показать промпт'},
                value: JSON.stringify({
                    workflowRunId: details.workflowRunId,
                    stateScope: details.stateScope,
                    stepId: details.stepId,
                    breadcrumbs,
                } satisfies WorkflowRunStepDetailsTuple),
            }],
        });
        return;
    }
    if (presentation.kind === 'subworkflow') {
        const targets = presentation.targets.map((target) =>
            `\`${escapeText(target.workflowName)}\` (${target.execution})`
        ).join(', ');
        blocks.push(section(`*Subworkflow:* ${targets}`));
        for (const instance of presentation.instances) {
            blocks.push({
                type: 'section',
                text: {type: 'mrkdwn', text: `${stepStatusEmojiForRun(instance.status)} \`${escapeText(instance.workflowName)}\`${instance.itemKey === null ? '' : ` · item \`${escapeText(instance.itemKey)}\``}`},
                accessory: {
                    type: 'button',
                    action_id: ACTION_IDS.wfReportSubworkflow,
                    text: {type: 'plain_text', text: 'Открыть'},
                    value: JSON.stringify({
                        workflowRunId: instance.workflowRunId,
                        stateScope: instance.stateScope,
                        breadcrumbs: [...breadcrumbs, instance.workflowName],
                    } satisfies WorkflowRunSubworkflowTuple),
                },
            });
        }
    }
}

function formatAgentTokens(tokens: {
    input: number | null;
    cachedInput: number | null;
    output: number | null;
    total: number | null;
}): string {
    const total = tokens.total ?? completeTokenTotal(tokens.input, tokens.output);
    const parts: string[] = [];
    if (total !== null) parts.push(`${total} total`);
    if (tokens.input !== null && tokens.cachedInput !== null && tokens.cachedInput <= tokens.input) {
        parts.push(`${tokens.input - tokens.cachedInput} uncached input`);
        parts.push(`${tokens.cachedInput} cached input`);
    } else {
        if (tokens.input !== null) parts.push(`${tokens.input} input`);
        if (tokens.cachedInput !== null) parts.push(`${tokens.cachedInput} cached input`);
    }
    if (tokens.output !== null) parts.push(`${tokens.output} output`);
    return parts.length === 0 ? 'ещё не получены' : parts.join(' · ');
}

function completeTokenTotal(input: number | null, output: number | null): number | null {
    if (input === null || output === null) return null;
    return input + output;
}

function integrationLines(
    integrations: readonly {
        workflowAlias: string;
        provider: string;
        ownerKind: 'personal' | 'team';
        alias: string | null;
        accountId: string | null;
        credentialOwnerUserId: string;
    }[],
): string {
    if (integrations.length === 0) return '';
    return '\n' + integrations.map((integration) => {
        const identity = integration.accountId === null
            ? `*Пользователь:* \`${escapeText(integration.credentialOwnerUserId)}\``
            : `*Аккаунт:* \`${escapeText(integration.accountId)}\` · *Владелец credential:* \`${escapeText(integration.credentialOwnerUserId)}\``;
        return `*Интеграция:* \`${escapeText(integration.workflowAlias)}\` → `
            + `\`${escapeText(integration.provider)}\` · ${integration.ownerKind}`
            + (integration.alias === null ? '' : ` · \`${escapeText(integration.alias)}\``)
            + `\n${identity}`;
    }).join('\n');
}

function section(text: string): unknown {
    return {type: 'section', text: {type: 'mrkdwn', text: truncate(text, SLACK_SECTION_TEXT_MAX_CHARS)}};
}

function stepStatusEmojiForRun(status: string): string {
    if (status === 'completed') return ':white_check_mark:';
    if (status === 'recovery_required') return ':warning:';
    if (status === 'failed') return ':x:';
    if (status === 'waiting') return ':hourglass:';
    return ':arrows_counterclockwise:';
}

function breadcrumbTitle(breadcrumbs: readonly string[]): string {
    return truncate(breadcrumbs.slice(-2).join(' › '), 24);
}

function appendDetailsCodeBlock(blocks: unknown[], title: string, value: string | null): void {
    if (value === null) return;
    const fencedValue = value.split('```').join('``\u200b`');
    blocks.push({
        type: 'section',
        text: {
            type: 'mrkdwn',
            text: `*${title}:*\n\`\`\`${truncate(fencedValue, SLACK_SECTION_TEXT_MAX_CHARS - 32)}\`\`\``,
        },
    });
}

function appendChunkedDetailsCodeBlocks(
    blocks: unknown[],
    title: string,
    value: string,
    maxBlocks: number,
): void {
    const safeValue = value.split('```').join('``\u200b`');
    const chunkSize = SLACK_SECTION_TEXT_MAX_CHARS - 64;
    for (let start = 0; start < safeValue.length && blocks.length < maxBlocks; start += chunkSize) {
        const chunk = safeValue.slice(start, start + chunkSize);
        blocks.push({
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `${start === 0 ? `*${title}:*\n` : ''}\`\`\`${chunk}\`\`\``,
            },
        });
    }
}

export function buildWorkflowRunQuestionsModal(
    tuple: WorkflowRunQuestionsTuple,
    questions: readonly WorkflowRunQuestion[],
): unknown {
    const shown = questions.slice(0, SLACK_QUESTIONS_MODAL_MAX_QUESTIONS);
    const metadata: WorkflowRunQuestionsModalMetadata = {
        ...tuple,
        questionIds: shown.map((question) => question.id),
    };
    const privateMetadata = JSON.stringify(metadata);
    if (privateMetadata.length > SLACK_PRIVATE_METADATA_MAX_CHARS) {
        throw new Error('Workflow question modal metadata exceeds the Slack limit.');
    }
    const blocks: unknown[] = [];
    shown.forEach((question, index) => {
        blocks.push({type: 'section', text: {type: 'plain_text', text: truncate(question.prompt, SLACK_SECTION_TEXT_MAX_CHARS)}});
        blocks.push({
            type: 'input',
            block_id: wfQuestionBlockId(index),
            optional: !question.required,
            label: {
                type: 'plain_text',
                text: `Ваш ответ ${index + 1}`,
            },
            element: {
                type: 'plain_text_input',
                action_id: wfQuestionActionId(index),
                multiline: true,
                max_length: 3_000,
            },
        });
    });
    if (shown.length < questions.length) {
        blocks.push({
            type: 'context',
            elements: [{
                type: 'mrkdwn',
                text: `_Показаны первые ${shown.length} из ${questions.length} вопросов. `
                    + 'Остальные — командой `$workflow answer`._',
            }],
        });
    }
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.wfQuestionsSubmit,
        private_metadata: privateMetadata,
        title: {type: 'plain_text', text: 'Уточнения по задаче'},
        submit: {type: 'plain_text', text: 'Отправить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: blocks.slice(0, SLACK_VIEW_MAX_BLOCKS),
    };
}

export type StaticWorkflowStep = {
    stepId: string;
    ordinal: number;
    kind: string;
};

/**
 * Step plan for a workflow that has not started yet.
 *
 * Used by the dynamic-launch approval, where no run — and therefore no live progress — exists, but
 * the approver still needs to see what they are authorizing.
 */
export function buildWorkflowPlanSummaryBlocks(input: {
    workflowName: string;
    steps: readonly StaticWorkflowStep[];
    stepCount: number;
    truncated: boolean;
}): unknown[] {
    if (input.steps.length === 0) return [];
    const rows = [...input.steps]
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((step) => `:white_circle: \`${escapeText(step.stepId)}\` · _${escapeText(step.kind)}_`);
    const blocks: unknown[] = [
        {type: 'divider'},
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `:clipboard: План workflow *${escapeText(input.workflowName)}* — `
                    + `${input.stepCount} шагов`,
            },
        },
    ];
    for (const chunk of chunkRows(rows, DETAILS_ROWS_PER_SECTION)) {
        if (blocks.length >= SLACK_MESSAGE_MAX_BLOCKS - 2) break;
        blocks.push({
            type: 'section',
            text: {type: 'mrkdwn', text: truncate(chunk.join('\n'), SLACK_SECTION_TEXT_MAX_CHARS)},
        });
    }
    if (input.truncated) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: '_Показаны не все шаги._'}],
        });
    }
    return blocks;
}

function groupByScope(
    steps: readonly WorkflowRunReportStep[],
): Map<string, WorkflowRunReportStep[]> {
    const grouped = new Map<string, WorkflowRunReportStep[]>();
    for (const step of steps) {
        const bucket = grouped.get(step.stateScope) ?? [];
        grouped.set(step.stateScope, bucket);
        bucket.push(step);
    }
    return grouped;
}

function scopeLabel(
    stateScope: string,
    steps: readonly WorkflowRunReportStep[],
    rootWorkflowName: string,
): string | null {
    const definitionName = steps[0]?.definitionName ?? stateScope;
    return definitionName === rootWorkflowName ? null : `${definitionName} (вложенный)`;
}

function detailRow(step: WorkflowRunReportStep): string {
    const parts = [
        `${stepOutcomeEmoji(step)} ${stepKindEmoji(step.kind)} \`${escapeText(step.stepId)}\``,
    ];
    const outcomeLabel = stepOutcomeLabel(step.outcome);
    if (outcomeLabel !== null) parts.push(outcomeLabel);
    if (step.durationMs !== null) parts.push(formatWorkflowRunReportDuration(step.durationMs));
    if (step.attempt > 1) parts.push(`попыток: ${step.attempt}`);
    const row = parts.join(' · ');
    return step.errorSummary === null
        ? row
        : `${row}\n\`\`\`${escapeText(truncate(step.errorSummary, 200)).split('```').join('``\u200b`')}\`\`\``;
}

function stepKindEmoji(kind: string): string {
    if (kind === 'tool') return '🧩';
    if (kind === 'agent') return '🤖';
    if (kind === 'workflow') return '🧭';
    if (kind === 'branch') return '🔀';
    if (kind === 'forEach') return '🔁';
    if (kind === 'questionSet') return '❓';
    if (kind === 'value') return '🔢';
    return '🔹';
}

/** Outcome wins over status: a `completed` row may still be a skip or an unapplied mutation. */
function stepOutcomeEmoji(
    step: Pick<WorkflowRunReportStep, 'status' | 'outcome'>,
): string {
    if (step.outcome === 'skipped') return ':fast_forward:';
    if (step.outcome === 'not_applied') return ':no_entry_sign:';
    if (step.outcome === 'recovery_required') return ':warning:';
    return stepStatusEmoji(step.status);
}

function stepStatusEmoji(status: WorkflowRunReportStep['status']): string {
    if (status === 'completed') return ':white_check_mark:';
    if (status === 'failed') return ':x:';
    if (status === 'started') return ':arrows_counterclockwise:';
    if (status === 'waiting') return ':hourglass:';
    return ':white_circle:';
}

function chunkRows(rows: readonly string[], size: number): string[][] {
    const chunks: string[][] = [];
    for (let start = 0; start < rows.length; start += size) {
        chunks.push([...rows.slice(start, start + size)]);
    }
    return chunks;
}

function truncate(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Neutralizes Slack mrkdwn control characters so step ids cannot forge markup or mentions. */
function escapeText(value: string): string {
    return value.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
}
