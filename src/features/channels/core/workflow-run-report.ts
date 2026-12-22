import {z} from 'zod';
import {stableSha256} from '../../workflows/engine/common';
import {WorkflowRecoveryDescriptorSchema} from '../../workflows/engine/result-envelope';
import type {OutgoingMessage} from './contracts/chat.types';

export const WORKFLOW_RUN_REPORT_MAX_STEPS = 200;

const WorkflowRunReportStatusSchema = z.enum([
    'queued',
    'running',
    'waiting',
    'cancelling',
    'completed',
    'failed',
    'cancelled',
    'recovery_required',
]);

export const WorkflowRunReportStepStatusSchema = z.enum([
    'pending',
    'started',
    'waiting',
    'completed',
    'failed',
]);

/**
 * What the step's result says, on top of whether its attempt finished.
 *
 * `status` alone cannot answer this: a skipped step and a mutation whose outcome is unknown are
 * both recorded `completed`, because the engine handed the outcome to the workflow instead of
 * failing the run. Rendering only the status collapses them into the same success.
 */
export const WorkflowRunReportStepOutcomeSchema = z.enum([
    'applied',
    'not_applied',
    'recovery_required',
    'skipped',
]);

/**
 * One step row of the report.
 *
 * There is deliberately no field able to carry a step output: the report is rendered into a
 * channel, and the absence of the field is the fence rather than a convention about not filling
 * it in. `errorSummary` is expected to arrive already redacted and truncated.
 */
export const WorkflowRunReportStepSchema = z.object({
    stateScope: z.string().min(1).max(256),
    definitionName: z.string().min(1).max(256),
    stepId: z.string().min(1).max(128),
    ordinal: z.number().int().nonnegative(),
    kind: z.string().min(1).max(64),
    status: WorkflowRunReportStepStatusSchema,
    outcome: WorkflowRunReportStepOutcomeSchema.nullable().default(null),
    attempt: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative().nullable(),
    errorSummary: z.string().max(300).nullable(),
}).strict();

export const WorkflowRunReportPendingPromptSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('questions'),
        questionSetId: z.string().min(1).max(256),
        questionSetRevision: z.number().int().positive(),
        questionCount: z.number().int().nonnegative(),
        inThread: z.boolean().default(false),
    }).strict(),
    z.object({kind: z.literal('thread_reply')}).strict(),
    z.object({kind: z.literal('approval')}).strict(),
    z.object({kind: z.literal('external')}).strict(),
    z.object({kind: z.literal('children')}).strict(),
    z.object({kind: z.literal('unknown')}).strict(),
]);

export const WorkflowRunReportTotalsSchema = z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
}).strict();

export const WorkflowRunReportApprovalSchema = z.object({
    approvalId: z.string().min(1).max(256),
    actionName: z.string().min(1).max(256),
    level: z.enum(['normal', 'critical']),
    paramsSummary: z.string().max(1_500),
    status: z.enum(['active', 'approved', 'denied', 'commented', 'expired', 'cancelled']),
    resolvedAt: z.iso.datetime({offset: true}).nullable(),
    comment: z.string().max(1_500).nullable(),
}).strict();

export const WorkflowRunReportViewSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    workflowName: z.string().min(1).max(256),
    /**
     * Scope of the workflow that was launched. Nested children and forEach items run under their
     * own scopes inside the same run, so the root has to be named rather than inferred from step
     * order: `workflowName` may carry a display name that never matches a scope.
     */
    rootStateScope: z.string().min(1).max(256),
    workflowDescription: z.string().min(1).max(2_000).nullable().default(null),
    status: WorkflowRunReportStatusSchema,
    completionSequence: z.number().int().nonnegative(),
    /**
     * Monotonic render counter. Excluded from the digest so that advancing it can never be the
     * reason a new render is published.
     */
    revision: z.number().int().nonnegative(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    errorSummary: z.string().max(300).nullable(),
    recovery: WorkflowRecoveryDescriptorSchema.nullable().default(null),
    pendingPrompt: WorkflowRunReportPendingPromptSchema.nullable(),
    totals: WorkflowRunReportTotalsSchema,
    approvals: z.array(WorkflowRunReportApprovalSchema).max(100).default([]),
    steps: z.array(WorkflowRunReportStepSchema).max(WORKFLOW_RUN_REPORT_MAX_STEPS),
    /** True when the observed step set was capped, so the checklist is not exhaustive. */
    truncated: z.boolean(),
    /** True when the static graph was unavailable and only observed steps could be listed. */
    graphUnavailable: z.boolean(),
}).strict();

export type WorkflowRunReportStep = z.infer<typeof WorkflowRunReportStepSchema>;
export type WorkflowRunReportStepStatus = z.infer<typeof WorkflowRunReportStepStatusSchema>;
export type WorkflowRunReportStepOutcome = z.infer<typeof WorkflowRunReportStepOutcomeSchema>;
export type WorkflowRunReportPendingPrompt = z.infer<typeof WorkflowRunReportPendingPromptSchema>;
export type WorkflowRunReportTotals = z.infer<typeof WorkflowRunReportTotalsSchema>;
export type WorkflowRunReportApproval = z.infer<typeof WorkflowRunReportApprovalSchema>;
export type WorkflowRunReportView = z.infer<typeof WorkflowRunReportViewSchema>;

const WorkflowRunStepIntegrationSchema = z.object({
    workflowAlias: z.string().min(1).max(128),
    provider: z.string().min(1).max(128),
    ownerKind: z.enum(['personal', 'team']),
    alias: z.string().min(1).max(256).nullable(),
    accountId: z.string().nullable(),
    credentialOwnerUserId: z.string().min(1).max(256),
}).strict();

const WorkflowRunStepTokensSchema = z.object({
    input: z.number().int().nonnegative().nullable(),
    cachedInput: z.number().int().nonnegative().nullable(),
    output: z.number().int().nonnegative().nullable(),
    total: z.number().int().nonnegative().nullable(),
}).strict();

const WorkflowRunSubworkflowInstanceSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    stateScope: z.string().min(1).max(256).nullable(),
    workflowName: z.string().min(1).max(256),
    itemKey: z.string().min(1).max(256).nullable(),
    status: z.string().min(1).max(64),
}).strict();

const WorkflowRunStepPresentationSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('tool'),
        toolName: z.string().min(1).max(256),
        integrations: z.array(WorkflowRunStepIntegrationSchema),
    }).strict(),
    z.object({
        kind: z.literal('agent'),
        agentName: z.string().min(1).max(256),
        provider: z.string().min(1).max(128),
        model: z.string().min(1).max(256),
        reasoningEffort: z.string().min(1).max(64).nullable(),
        systemPrompt: z.string().min(1),
        tools: z.array(z.string().min(1).max(256)),
        integrations: z.array(WorkflowRunStepIntegrationSchema),
        storages: z.array(z.object({
            name: z.string().min(1).max(128),
            target: z.string().min(1).max(1_024),
            access: z.enum(['readOnly', 'readWrite']),
        }).strict()),
        tokens: WorkflowRunStepTokensSchema,
    }).strict(),
    z.object({
        kind: z.literal('subworkflow'),
        targets: z.array(z.object({
            workflowName: z.string().min(1).max(256),
            execution: z.enum(['nested', 'persistedChild']),
        }).strict()).min(1),
        collection: z.boolean(),
        instances: z.array(WorkflowRunSubworkflowInstanceSchema).max(1_000),
    }).strict(),
    z.object({kind: z.literal('other')}).strict(),
]);

export const WorkflowRunStepDetailsSchema = z.object({
    workflowRunId: z.string().min(1).max(256),
    workflowName: z.string().min(1).max(256),
    workflowDescription: z.string().min(1).max(2_000).nullable(),
    stateScope: z.string().min(1).max(256),
    definitionName: z.string().min(1).max(256),
    stepId: z.string().min(1).max(128),
    ordinal: z.number().int().nonnegative(),
    kind: z.string().min(1).max(64),
    status: WorkflowRunReportStepStatusSchema,
    outcome: WorkflowRunReportStepOutcomeSchema.nullable().default(null),
    attempt: z.number().int().nonnegative(),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    errorSummary: z.string().max(300).nullable(),
    inputJson: z.string().max(10_000).nullable(),
    outputJson: z.string().max(10_000).nullable(),
    presentation: WorkflowRunStepPresentationSchema,
}).strict();

export type WorkflowRunStepDetails = z.infer<typeof WorkflowRunStepDetailsSchema>;

const TERMINAL_STATUSES: ReadonlySet<WorkflowRunReportView['status']> = new Set([
    'completed',
    'failed',
    'cancelled',
    'recovery_required',
]);

export function isTerminalWorkflowRunReportStatus(
    status: WorkflowRunReportView['status'],
): boolean {
    return TERMINAL_STATUSES.has(status);
}

export function isRateableWorkflowRunReportStatus(
    status: WorkflowRunReportView['status'],
): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * Change key for the rendered report.
 *
 * Must stay free of anything derived from the current clock. A live elapsed counter here would
 * make the digest differ on every single tick and turn the "skip unchanged" gate — the only thing
 * keeping the report inside Slack's rate limits — into a no-op. `revision` is excluded for the
 * same reason: it advances *because* the digest changed.
 */
export function workflowRunReportDigest(view: WorkflowRunReportView): string {
    return stableSha256(digestProjection(view));
}

function digestProjection(view: WorkflowRunReportView): unknown {
    return {
        workflowRunId: view.workflowRunId,
        workflowName: view.workflowName,
        status: view.status,
        recovery: view.recovery,
        approvals: view.approvals,
        steps: view.steps.map((step) => ({
            stateScope: step.stateScope,
            stepId: step.stepId,
            status: step.status,
            outcome: step.outcome,
            durationMs: step.status === 'completed' || step.status === 'failed'
                ? step.durationMs
                : null,
        })),
    };
}

export function renderWorkflowRunReportText(view: WorkflowRunReportView): OutgoingMessage {
    const lines = [
        `${statusEmoji(view.status)} Workflow \`${view.workflowName}\``,
        ...(view.workflowDescription === null ? [] : [view.workflowDescription]),
        progressBar(view.steps)
        + (view.truncated ? ' (список шагов обрезан)' : ''),
        `Run: \`${view.workflowRunId}\``,
    ];
    const active = view.steps.filter((step) => step.status === 'started' || step.status === 'waiting');
    if (active.length > 0) {
        lines.push(`Сейчас: ${active.slice(0, 3).map((step) => `\`${step.stepId}\``).join(', ')}`);
    }
    if (view.status === 'recovery_required') {
        lines.push('Требуется восстановление. Подробности доступны в отчёте workflow.');
    }
    if (view.pendingPrompt !== null) lines.push(pendingLabel(view.pendingPrompt));
    if (view.errorSummary !== null) lines.push(`Ошибка: ${view.errorSummary}`);
    return {text: lines.join('\n')};
}

export function pendingLabel(pending: WorkflowRunReportPendingPrompt): string {
    if (pending.kind === 'questions') {
        return pending.inThread
            ? 'Ждёт ответа в треде'
            : `Ожидает ответа на вопросы (${pending.questionCount})`;
    }
    if (pending.kind === 'thread_reply') return 'Ждёт ответа в треде';
    if (pending.kind === 'approval') return 'Ожидает подтверждения действия';
    if (pending.kind === 'external') return 'Ожидает внешнее действие';
    if (pending.kind === 'children') return 'Ожидает вложенные запуски';
    return 'Ожидает продолжения';
}

export function statusEmoji(status: WorkflowRunReportView['status']): string {
    if (status === 'completed') return ':white_check_mark:';
    if (status === 'recovery_required') return ':warning:';
    if (status === 'failed') return ':x:';
    if (status === 'cancelled') return ':black_square_for_stop:';
    if (status === 'waiting') return ':question:';
    if (status === 'cancelling') return ':warning:';
    return ':hourglass_flowing_sand:';
}

export function statusLabel(status: WorkflowRunReportView['status']): string {
    if (status === 'queued') return 'в очереди';
    if (status === 'running') return 'выполняется';
    if (status === 'waiting') return 'ожидает';
    if (status === 'cancelling') return 'отменяется';
    if (status === 'completed') return 'завершён';
    if (status === 'failed') return 'упал';
    if (status === 'cancelled') return 'отменён';
    return 'требует восстановления';
}

export function progressBar(steps: readonly WorkflowRunReportStep[]): string {
    if (steps.length === 0) return '⬜';
    return steps.map((step) => {
        if (step.outcome === 'skipped') return '⬛';
        if (step.outcome === 'not_applied' || step.outcome === 'recovery_required') return '🟧';
        if (step.status === 'completed') return '🟩';
        if (step.status === 'failed') return '🟥';
        if (step.status === 'started') return '🟦';
        if (step.status === 'waiting') return '🟨';
        return '⬜';
    }).join('');
}

/**
 * Short label for a step result the status cannot express. `applied` has none on purpose: it is
 * the plain success the status already reads as, and labelling it would add noise to every row.
 */
export function stepOutcomeLabel(outcome: WorkflowRunReportStepOutcome | null): string | null {
    if (outcome === 'skipped') return 'пропущен';
    if (outcome === 'not_applied') return 'не применено';
    if (outcome === 'recovery_required') return 'требует восстановления';
    return null;
}

/** True when the step finished without a result and the workflow continued on its fallback. */
export function isFallbackStepOutcome(outcome: WorkflowRunReportStepOutcome | null): boolean {
    return outcome === 'not_applied' || outcome === 'recovery_required';
}

export function formatWorkflowRunReportDuration(durationMs: number | null): string {
    if (durationMs === null) return '—';
    if (durationMs < 1_000) return `${durationMs}ms`;
    const totalSeconds = Math.floor(durationMs / 1_000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) return `${minutes}m ${seconds}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
