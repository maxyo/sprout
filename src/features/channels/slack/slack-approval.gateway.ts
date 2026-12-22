import {Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {SlackClientService} from '../../slack/client/slack-client.service';
import {AppConfig} from '../../../platform/config/app.config';
import {
    buildApprovalRequestBlocks,
    buildApprovalResolvedBlocks,
} from '../../slack/ui/block-kit';
import type {
    ApprovalDecision,
    ApprovalGateway,
    ApprovalLevel,
    ChatContext,
} from '../core/contracts/chat.types';
import {
    formatApprovalParamsSummary,
    formatRedactedApprovalDetails,
    MAX_APPROVAL_PARAMS_SUMMARY_CHARS,
} from '../core/approval-params-summary.util';
import {PendingStore} from '../core/interaction/pending-store';
import {toErrorMessage} from '../../../shared/utils/error-format';
import {ApprovalService, type ApprovalRequestView} from '../../approvals/approval.service';
import {ApprovalMaintenanceService} from '../../approvals/approval-maintenance.service';
import {
    parseWorkflowActionApprovalDelivery,
    parseWorkflowQuestionDelivery,
    workflowActionApprovalChatContext,
    workflowQuestionChatContext,
} from '../core/workflow-question-delivery';
import {ACTION_IDS} from '../../slack/ui/block-kit/ids';
import {buildWorkflowDialogQuestionBlocks} from '../../slack/ui/block-kit/workflow-dialog-question';
import {WorkflowRunReportListener} from '../core/workflow-run-report.listener';
import {WorkflowRunReportService} from '../../workflows/engine/state/workflow-run-report.service';
import {
    buildWorkflowPlanSummaryBlocks,
    type StaticWorkflowStep,
} from '../../slack/ui/block-kit/workflow-run-report';

type PendingApproval = {
    toolName: string;
    level: ApprovalLevel;
    requesterId: string;
    details: string;
    prompt: PostedApprovalPrompt;
    context: ChatContext;
    durable: boolean;
    workflowReportRunId: string | null;
};

type PostedApprovalPrompt = {
    channelId: string;
    threadTs: string | null;
    messageTs: string | null;
    responseUrl: string | null;
    canUpdate: boolean;
};

@Injectable()
export class SlackApprovalGateway implements ApprovalGateway, OnModuleInit {
    private readonly logger = new Logger(SlackApprovalGateway.name);
    private readonly pending = new PendingStore<ApprovalDecision, PendingApproval>('slack-approval');
    private readonly completedDetails = new Map<string, {requesterId: string; details: string}>();
    private readonly delivered = new Map<string, PendingApproval>();
    private readonly timeoutMs: number;

    constructor(
        private readonly slack: SlackClientService,
        configService: AppConfig,
        @Optional() private readonly durableApprovals?: ApprovalService,
        @Optional() private readonly approvalMaintenance?: ApprovalMaintenanceService,
        @Optional() private readonly reportListener?: WorkflowRunReportListener,
        @Optional() private readonly runReports?: WorkflowRunReportService,
    ) {
        this.timeoutMs = configService.mcpApprovalTimeoutMs;
    }

    onModuleInit(): void {
        this.approvalMaintenance?.registerDeliveryHandler('slack', async (delivery) =>
            this.deliverPersistedApproval(delivery.waitRequestId, delivery.destination, delivery.payload));
    }

    async requestApproval(params: {
        approvalId?: string;
        toolName: string;
        args: unknown;
        level: ApprovalLevel;
        context: ChatContext;
    }): Promise<ApprovalDecision> {
        const {toolName, args, level, context} = params;
        const channelId = context.channelId;
        const threadTs = context.threadId;
        const requesterId = context.externalUserId;

        if (!requesterId) {
            this.logger.error(`Approval denied for "${toolName}": no requester id in context.`);
            return {action: 'denied'};
        }
        if (!channelId || (!threadTs && !context.isDirectMessage)) {
            const threadTsLabel = threadTs ?? '(none)';
            this.logger.warn(
                `Approval denied for "${toolName}": no Slack thread context (channelId=${channelId}, threadTs=${threadTsLabel}).`,
            );
            return {action: 'denied'};
        }

        const approvalId = params.approvalId ?? randomUUID();
        const paramsSummary = formatApprovalParamsSummary(args);
        if (paramsSummary.length > MAX_APPROVAL_PARAMS_SUMMARY_CHARS) {
            this.logger.warn(
                `Approval denied for "${toolName}": parameters are too large to display safely (${paramsSummary.length} chars).`,
            );
            return {action: 'denied'};
        }
        let meta: PendingApproval | null = null;
        if (params.approvalId && this.approvalMaintenance) {
            if (await this.approvalMaintenance.deliverOne(approvalId)) {
                meta = this.delivered.get(approvalId) ?? await this.loadPersistedMeta(approvalId);
            }
        } else {
            const blocks = buildApprovalRequestBlocks({approvalId, toolName, paramsSummary, level});
            const text = level === 'critical' ? `🔴 Критическое действие: ${toolName}` : `🔵 Подтверждение: ${toolName}`;
            try {
                const delivery = await this.postPrivateApprovalRequest({channelId, threadTs, requesterId, text, blocks, persistent: readBoolean(context, 'durableApproval')});
                meta = {toolName, level, requesterId, details: formatRedactedApprovalDetails({toolName, level, args, context}), prompt: delivery, context, durable: false, workflowReportRunId: null};
                this.delivered.set(approvalId, meta);
            } catch (error) {
                this.logger.error(`Failed to post private approval request for ${toolName}: ${toErrorMessage(error)}. Denying by default.`);
            }
        }
        if (!meta) return {action: 'denied'};
        this.logger.log(`Approval requested for "${toolName}" (${approvalId.slice(0, 8)}, level=${level})`);
        const decision = await this.pending.waitFor(
            approvalId,
            meta,
            this.timeoutMs,
            (meta) => {
                this.logger.log(`Approval timed out for "${meta.toolName}" (${approvalId.slice(0, 8)})`);
                if (meta.workflowReportRunId !== null) {
                    void this.refreshApprovalReport(meta.workflowReportRunId);
                } else {
                    this.updatePrompt(
                        meta.prompt,
                        `⏰ \`${meta.toolName}\` — время ожидания истекло, действие отклонено.`,
                        [{type: 'section', text: {type: 'mrkdwn', text: `⏰ \`${meta.toolName}\` — время ожидания истекло, действие отклонено.`}}],
                    );
                }
            },
        );
        return decision ?? {action: 'denied'};
    }

    private async loadPersistedMeta(approvalId: string): Promise<PendingApproval | null> {
        const view = await this.durableApprovals?.getRequest(approvalId);
        const approvalLevel = toChannelApprovalLevel(
            !view || view === 'forbidden' ? null : view.approvalLevel,
        );
        if (!view || view === 'forbidden' || !approvalLevel) return null;
        const display = readApprovalDisplay(view);
        const reference = readSlackDeliveryReference(view.deliveryReference);
        const requesterId = view.requester?.externalUserId ?? view.requester?.userId;
        if (!display || !reference || !requesterId) return null;
        const meta: PendingApproval = {toolName: display.toolName, level: approvalLevel, requesterId, details: formatRedactedApprovalDetails({toolName: display.toolName, level: approvalLevel, args: display.args, context: reference.context}), prompt: reference.prompt, context: reference.context, durable: true, workflowReportRunId: readWorkflowReportRunId(view.deliveryReference)};
        this.delivered.set(approvalId, meta);
        return meta;
    }

    async resolveApproval(
        approvalId: string,
        decision: ApprovalDecision,
        actorId?: string,
        responseUrl?: string | null,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        const pending = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!pending) return this.resolvePersistedApproval(approvalId, decision, actorId, responseUrl);

        if (!pending.requesterId || !actorId) {
            this.logger.warn(
                `Approval ${approvalId.slice(0, 8)}: rejected — missing identity (requester=${pending.requesterId || 'none'}, actor=${actorId || 'none'})`,
            );
            return 'wrong_user';
        }
        if (actorId !== pending.requesterId) {
            this.logger.warn(`Approval ${approvalId.slice(0, 8)}: user ${actorId} tried to act, but requester is ${pending.requesterId}`);
            return 'wrong_user';
        }

        const interactionResponseUrl = normalizeResponseUrl(responseUrl) ?? pending.prompt.responseUrl;
        if (pending.durable && this.durableApprovals) {
            const resolution = await this.durableApprovals.resolve(
                approvalId,
                decision.action === 'approved' ? 'approve' : decision.action === 'commented' ? 'comment' : 'reject',
                {userId: actorId, externalUserId: actorId, channel: 'slack', teamId: pending.context.tenantId ?? undefined, roles: []},
                `slack:${approvalId}:${decision.action}`,
                decision.action === 'commented' ? {comment: decision.comment} : undefined,
            );
            if (resolution === 'forbidden') return 'wrong_user';
            if (resolution !== 'resolved' && resolution !== 'duplicate') return 'not_found';
        }
        const hadWaiter = this.pending.resolve(approvalId, decision);
        if (!hadWaiter && !pending.durable) return 'not_found';
        this.completedDetails.set(approvalId, {requesterId: pending.requesterId, details: pending.details});
        const statusEmoji = decision.action === 'approved' ? '✅' : decision.action === 'denied' ? '❌' : '💬';
        this.logger.log(`Approval ${decision.action} for "${pending.toolName}" (${approvalId.slice(0, 8)})`);
        if (pending.workflowReportRunId !== null) {
            await this.refreshApprovalReport(pending.workflowReportRunId);
        } else {
            this.updatePrompt(
                {
                    ...pending.prompt,
                    responseUrl: interactionResponseUrl,
                },
                `${statusEmoji} ${pending.toolName}`,
                buildApprovalResolvedBlocks(approvalId, pending.toolName, decision),
            );
        }

        return 'ok';
    }

    rememberInteractionResponseUrl(approvalId: string, responseUrl?: string | null): void {
        const normalized = normalizeResponseUrl(responseUrl);
        if (!normalized) return;
        const pending = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!pending) return;
        pending.prompt.responseUrl = normalized;
    }

    async getPending(approvalId: string): Promise<{toolName: string; level: ApprovalLevel; requesterId: string} | undefined> {
        const entry = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!entry) {
            const persisted = await this.durableApprovals?.getRequest(approvalId);
            if (!persisted || persisted === 'forbidden' || persisted.status !== 'active') return undefined;
            const display = readApprovalDisplay(persisted);
            const requesterId = persisted.requester?.externalUserId ?? persisted.requester?.userId;
            const approvalLevel = toChannelApprovalLevel(persisted.approvalLevel);
            if (!display || !requesterId || !approvalLevel) return undefined;
            return {toolName: display.toolName, level: approvalLevel, requesterId};
        }
        return {toolName: entry.toolName, level: entry.level, requesterId: entry.requesterId};
    }

    async getDetails(
        approvalId: string,
        actorId?: string,
    ): Promise<{status: 'ok'; details: string} | {status: 'not_found' | 'wrong_user'}> {
        const entry = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!entry) {
            const completed = this.completedDetails.get(approvalId);
            if (completed) {
                if (!actorId || actorId !== completed.requesterId) return {status: 'wrong_user'};
                return {status: 'ok', details: completed.details};
            }
            const persisted = actorId
                ? await this.getPersistedApprovalForActor(approvalId, actorId)
                : await this.durableApprovals?.getRequest(approvalId, null);
            if (persisted === 'forbidden') return {status: 'wrong_user'};
            if (!persisted) return {status: 'not_found'};
            const display = readApprovalDisplay(persisted);
            if (!display) return {status: 'not_found'};
            return {status: 'ok', details: formatRedactedApprovalDetails({toolName: display.toolName, level: persisted.approvalLevel ?? 'normal', args: display.args})};
        }
        if (!actorId || actorId !== entry.requesterId) return {status: 'wrong_user'};
        return {status: 'ok', details: entry.details};
    }

    private async deliverPersistedApproval(approvalId: string, destination: unknown, payload: unknown): Promise<unknown> {
        const question = parseWorkflowQuestionDelivery(destination, payload, 'slack');
        if (question !== null && question.payload.mode === 'reply' && question.payload.message !== null) {
            const context = workflowQuestionChatContext(question);
            const messageTs = await this.slack.postReplyAndGetTs(
                context.channelId,
                question.payload.message,
                context.threadId ?? undefined,
                buildWorkflowDialogQuestionBlocks(
                    question.payload.message,
                    question.payload.workflowRunId,
                ),
            );
            return slackDeliveryReference(context, {
                channelId: context.channelId,
                threadTs: context.threadId,
                messageTs,
                responseUrl: null,
                canUpdate: true,
            });
        }
        if (question !== null) {
            const context = workflowQuestionChatContext(question);
            const text = 'Нужны уточнения. Ответьте на вопросы в форме — после отправки работа продолжится.';
            const messageTs = await this.slack.postReplyAndGetTs(
                context.channelId,
                text,
                context.threadId ?? undefined,
                [
                    {type: 'header', text: {type: 'plain_text', text: 'Нужны уточнения'}},
                    {type: 'section', text: {type: 'plain_text', text: 'Ответьте на вопросы в форме — после отправки работа продолжится.'}},
                    {type: 'actions', elements: [{type: 'button', action_id: ACTION_IDS.wfAnswerQuestions,
                        text: {type: 'plain_text', text: 'Ответить'}, style: 'primary', value: question.payload.workflowRunId}]},
                ],
            );
            return slackDeliveryReference(context, {
                channelId: context.channelId,
                threadTs: context.threadId,
                messageTs,
                responseUrl: null,
                canUpdate: true,
            });
        }
        const actionApproval = parseWorkflowActionApprovalDelivery(
            destination,
            payload,
            'slack',
        );
        const parsed = actionApproval === null
            ? readSlackDestination(destination)
            : {context: workflowActionApprovalChatContext(actionApproval)};
        const display = actionApproval === null
            ? readDisplayPayload(payload)
            : {
                toolName: actionApproval.payload.actionName,
                args: actionApproval.payload.args,
                level: actionApproval.payload.level,
        };
        if (!parsed || !display) throw new Error('Invalid persisted Slack approval delivery payload.');
        const paramsSummary = formatApprovalParamsSummary(display.args);
        if (paramsSummary.length > MAX_APPROVAL_PARAMS_SUMMARY_CHARS) throw new Error('Persisted Slack approval display exceeds the safe size.');
        const persisted = await this.durableApprovals?.getRequest(approvalId);
        const workflowReportRunId = actionApproval?.payload.workflowRunId
            ?? (persisted && persisted !== 'forbidden'
                ? persisted.rootWorkflowRunId ?? persisted.workflowRunId
                : null);
        const report = workflowReportRunId === null
            ? null
            : await this.runReports?.find(workflowReportRunId);
        if (workflowReportRunId !== null && report !== null && report !== undefined) {
            const prompt: PostedApprovalPrompt = {
                channelId: parsed.context.channelId,
                threadTs: parsed.context.threadId,
                messageTs: report.messageId,
                responseUrl: null,
                canUpdate: true,
            };
            this.delivered.set(approvalId, {
                toolName: display.toolName,
                level: display.level,
                requesterId: parsed.context.externalUserId,
                details: formatRedactedApprovalDetails({
                    toolName: display.toolName,
                    level: display.level,
                    args: display.args,
                    context: parsed.context,
                }),
                prompt,
                context: parsed.context,
                durable: true,
                workflowReportRunId,
            });
            await this.refreshApprovalReport(workflowReportRunId);
            return slackDeliveryReference(parsed.context, prompt, workflowReportRunId);
        }
        const blocks = [
            ...buildApprovalRequestBlocks({approvalId, toolName: display.toolName, paramsSummary, level: display.level}),
            ...buildWorkflowPlanBlocks(display),
        ];
        const text = display.level === 'critical' ? `🔴 Критическое действие: ${display.toolName}` : `🔵 Подтверждение: ${display.toolName}`;
        const prompt = await this.postPrivateApprovalRequest({channelId: parsed.context.channelId, threadTs: parsed.context.threadId, requesterId: parsed.context.externalUserId, text, blocks, persistent: true});
        this.delivered.set(approvalId, {
            toolName: display.toolName,
            level: display.level,
            requesterId: parsed.context.externalUserId,
            details: formatRedactedApprovalDetails({toolName: display.toolName, level: display.level, args: display.args, context: parsed.context}),
            prompt,
            context: parsed.context,
            durable: true,
            workflowReportRunId: null,
        });
        return slackDeliveryReference(parsed.context, prompt);
    }

    private async resolvePersistedApproval(
        approvalId: string,
        decision: ApprovalDecision,
        actorId?: string,
        responseUrl?: string | null,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        if (!this.durableApprovals || !actorId) return actorId ? 'not_found' : 'wrong_user';
        const view = await this.getPersistedApprovalForActor(approvalId, actorId);
        if (view === 'forbidden') return 'wrong_user';
        if (!view || view.status !== 'active') return 'not_found';
        const context = readSlackDestination(view.deliveryReference)?.context;
        const result = await this.durableApprovals.resolve(
            approvalId,
            decision.action === 'approved' ? 'approve' : decision.action === 'commented' ? 'comment' : 'reject',
            slackActor(actorId, context),
            `slack:${approvalId}:${decision.action}`,
            decision.action === 'commented' ? {comment: decision.comment} : undefined,
        );
        if (result === 'forbidden') return 'wrong_user';
        if (result !== 'resolved' && result !== 'duplicate') return 'not_found';
        const display = readApprovalDisplay(view);
        const reference = readSlackDeliveryReference(view.deliveryReference);
        const workflowReportRunId = readWorkflowReportRunId(view.deliveryReference);
        if (workflowReportRunId !== null) {
            await this.refreshApprovalReport(workflowReportRunId);
        } else if (display && reference) {
            const response = normalizeResponseUrl(responseUrl);
            this.updatePrompt({...reference.prompt, ...(response ? {responseUrl: response} : {})}, `${decision.action === 'approved' ? '✅' : decision.action === 'denied' ? '❌' : '💬'} ${display.toolName}`, buildApprovalResolvedBlocks(approvalId, display.toolName, decision));
        }
        return 'ok';
    }

    private async refreshApprovalReport(workflowRunId: string): Promise<void> {
        try {
            await this.reportListener?.refreshApprovalReport(workflowRunId);
        } catch (error) {
            this.logger.warn(
                `Failed to refresh workflow approval report ${workflowRunId}: ${toErrorMessage(error)}`,
            );
        }
    }

    private async getPersistedApprovalForActor(
        approvalId: string,
        actorId: string,
    ): Promise<ApprovalRequestView | 'forbidden' | null> {
        if (!this.durableApprovals) return null;
        const unscoped = await this.durableApprovals.getRequest(approvalId);
        if (!unscoped || unscoped === 'forbidden') return unscoped;
        const context = readSlackDestination(unscoped.deliveryReference)?.context;
        return this.durableApprovals.getRequest(approvalId, slackActor(actorId, context));
    }

    private async postPrivateApprovalRequest(params: {
        channelId: string;
        threadTs: string | null;
        requesterId: string;
        text: string;
        blocks: unknown[];
        persistent: boolean;
    }): Promise<PostedApprovalPrompt> {
        if (!params.persistent && params.threadTs) {
            await this.slack.postEphemeral(
                params.channelId,
                params.requesterId,
                params.text,
                params.threadTs,
                params.blocks,
            );
            return {
                channelId: params.channelId,
                threadTs: params.threadTs,
                messageTs: null,
                responseUrl: null,
                canUpdate: false,
            };
        }
        const messageTs = await this.slack.postReplyAndGetTs(
            params.channelId,
            params.text,
            params.threadTs ?? undefined,
            params.blocks,
        );
        return {
            channelId: params.channelId,
            threadTs: params.threadTs,
            messageTs,
            responseUrl: null,
            canUpdate: true,
        };
    }

    private updatePrompt(prompt: PostedApprovalPrompt, text: string, blocks: unknown[]): void {
        if (prompt.responseUrl) {
            void this.slack
                .replaceInteractionMessage(prompt.responseUrl, text, blocks, {threadTs: prompt.threadTs})
                .catch((error: unknown) => {
                    this.logger.warn(`Failed to replace Slack approval prompt via response_url: ${toErrorMessage(error)}`);
                });
            return;
        }
        if (!prompt.canUpdate || !prompt.messageTs) return;
        void this.slack.updateMessage(prompt.channelId, prompt.messageTs, text, blocks).catch(() => {});
    }
}

function slackDeliveryReference(
    context: ChatContext,
    prompt: PostedApprovalPrompt,
    workflowReportRunId?: string,
): unknown {
    return {
        channel: 'slack',
        context,
        prompt: {...prompt, responseUrl: null},
        ...(workflowReportRunId === undefined
            ? {}
            : {presentation: 'workflow_report', workflowReportRunId}),
    };
}

function slackActor(actorId: string, context?: ChatContext): {userId: string; externalUserId: string; channel: 'slack'; teamId?: string; roles: []} {
    return {
        userId: actorId,
        externalUserId: actorId,
        channel: 'slack',
        ...(context?.tenantId ? {teamId: context.tenantId} : {}),
        roles: [],
    };
}

function readSlackDestination(value: unknown): {context: ChatContext} | null {
    if (!value || typeof value !== 'object') return null;
    const context = (value as Record<string, unknown>).context;
    if (!context || typeof context !== 'object') return null;
    const record = context as Record<string, unknown>;
    if (record.channel !== 'slack' || typeof record.channelId !== 'string' || typeof record.externalUserId !== 'string' || typeof record.userId !== 'string') return null;
    return {context: context as ChatContext};
}

function readSlackDeliveryReference(value: unknown): {context: ChatContext; prompt: PostedApprovalPrompt} | null {
    const destination = readSlackDestination(value);
    if (!destination || !value || typeof value !== 'object') return null;
    const prompt = (value as Record<string, unknown>).prompt;
    if (!prompt || typeof prompt !== 'object') return null;
    const record = prompt as Record<string, unknown>;
    if (typeof record.channelId !== 'string') return null;
    return {context: destination.context, prompt: prompt as PostedApprovalPrompt};
}

function readWorkflowReportRunId(value: unknown): string | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    return record.presentation === 'workflow_report'
        && typeof record.workflowReportRunId === 'string'
        ? record.workflowReportRunId
        : null;
}

function readDisplayPayload(value: unknown): {toolName: string; args: unknown; level: ApprovalLevel} | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const toolName = typeof record.toolName === 'string' ? record.toolName : typeof record.actionName === 'string' ? record.actionName : null;
    const level = record.level === 'critical' ? 'critical' : record.level === 'normal' ? 'normal' : null;
    if (!toolName || !level) return null;
    return {toolName, args: record.args, level};
}

/**
 * Renders the static step plan carried by a dynamic-workflow-launch approval.
 *
 * That approval authorizes a launch, so there is no run to report progress for; the plan comes
 * from the display payload the engine wrote when it raised the approval.
 */
function buildWorkflowPlanBlocks(
    display: {toolName: string; args: unknown},
): unknown[] {
    if (display.toolName !== 'workflow.run.dynamic') return [];
    if (!display.args || typeof display.args !== 'object') return [];
    const args = display.args as Record<string, unknown>;
    const workflowName = typeof args.workflowName === 'string' ? args.workflowName : null;
    if (workflowName === null || !Array.isArray(args.steps)) return [];
    const steps = args.steps.flatMap((entry): StaticWorkflowStep[] => {
        if (!entry || typeof entry !== 'object') return [];
        const step = entry as Record<string, unknown>;
        return typeof step.stepId === 'string'
            && typeof step.kind === 'string'
            && typeof step.ordinal === 'number'
            ? [{stepId: step.stepId, kind: step.kind, ordinal: step.ordinal}]
            : [];
    });
    return buildWorkflowPlanSummaryBlocks({
        workflowName,
        steps,
        stepCount: typeof args.stepCount === 'number' ? args.stepCount : steps.length,
        truncated: args.stepsTruncated === true,
    });
}

function readApprovalDisplay(view: ApprovalRequestView): {toolName: string; args: unknown} | null {
    if (!view.display || typeof view.display !== 'object') return null;
    const record = view.display as Record<string, unknown>;
    const toolName = typeof record.toolName === 'string' ? record.toolName : typeof record.actionName === 'string' ? record.actionName : null;
    return toolName ? {toolName, args: record.args} : null;
}

function readBoolean(value: object, key: string): boolean {
    return key in value && (value as Record<string, unknown>)[key] === true;
}

function normalizeResponseUrl(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function toChannelApprovalLevel(level: ApprovalLevel | null): ApprovalLevel | null {
    return level === 'normal' || level === 'critical' ? level : null;
}
