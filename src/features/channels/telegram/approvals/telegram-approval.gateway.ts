import {Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {AppConfig} from '../../../../platform/config/app.config';
import type {
    ApprovalDecision,
    ApprovalGateway,
    ApprovalLevel,
    ChatContext,
} from '../../core/contracts/chat.types';
import {formatApprovalParamsSummary, formatRedactedApprovalDetails} from '../../core/approval-params-summary.util';
import {PendingStore} from '../../core/interaction/pending-store';
import {TelegramClientService} from '../client/telegram-client.service';
import {
    renderTelegramApprovalRequest,
    renderTelegramApprovalResolved,
    renderTelegramApprovalDetails,
    summarizeTelegramApprovalText,
    TELEGRAM_APPROVAL_COMMENT_MAX_CHARS,
} from './telegram-approval.renderer';
import {ApprovalService, type ApprovalRequestView} from '../../../approvals/approval.service';
import {ApprovalMaintenanceService} from '../../../approvals/approval-maintenance.service';
import {
    parseWorkflowActionApprovalDelivery,
    parseWorkflowQuestionDelivery,
    renderWorkflowQuestionPrompt,
    workflowActionApprovalChatContext,
    workflowQuestionChatContext,
} from '../../core/workflow-question-delivery';
import {renderTelegramDialogQuestion} from './telegram-approval.renderer';

type ApprovalMeta = {
    ctx: ChatContext;
    toolName: string;
    level: ApprovalLevel;
    messageId: string | null;
    details: string;
    durable: boolean;
};

@Injectable()
export class TelegramApprovalGateway implements ApprovalGateway, OnModuleInit {
    private readonly logger = new Logger(TelegramApprovalGateway.name);
    private readonly timeoutMs: number;
    private readonly pending = new PendingStore<ApprovalDecision, ApprovalMeta>('telegram-approval');
    private readonly completedDetails = new Map<string, {ctx: ChatContext; details: string}>();
    private readonly delivered = new Map<string, ApprovalMeta>();

    constructor(
        configService: AppConfig,
        private readonly client: TelegramClientService,
        @Optional() private readonly durableApprovals?: ApprovalService,
        @Optional() private readonly approvalMaintenance?: ApprovalMaintenanceService,
    ) {
        this.timeoutMs = configService.mcpApprovalTimeoutMs;
    }

    onModuleInit(): void {
        this.approvalMaintenance?.registerDeliveryHandler('telegram', async (delivery) =>
            this.deliverPersistedApproval(delivery.waitRequestId, delivery.destination, delivery.payload));
    }

    async requestApproval(params: {
        approvalId?: string;
        toolName: string;
        args: unknown;
        level: ApprovalLevel;
        context: ChatContext;
    }): Promise<ApprovalDecision> {
        const approvalId = params.approvalId ?? randomUUID();
        let meta: ApprovalMeta | null = null;
        if (params.approvalId && this.approvalMaintenance) {
            if (await this.approvalMaintenance.deliverOne(approvalId)) {
                meta = this.delivered.get(approvalId) ?? await this.loadPersistedMeta(approvalId);
            }
        } else {
            const posted = await this.client.postReply(params.context, renderTelegramApprovalRequest({approvalId, toolName: params.toolName, level: params.level, paramsSummary: formatApprovalParamsSummary(params.args)}));
            meta = {ctx: params.context, toolName: params.toolName, level: params.level, messageId: posted.messageId, details: formatRedactedApprovalDetails({toolName: params.toolName, level: params.level, args: params.args, context: params.context}), durable: false};
            this.delivered.set(approvalId, meta);
        }
        if (!meta) return {action: 'denied'};
        this.logger.log(`Telegram approval ${approvalId.slice(0, 8)} for "${params.toolName}" (level=${params.level})`);
        const decision = await this.pending.waitFor(
            approvalId,
            meta,
            this.timeoutMs,
            (meta) => {
                this.completedDetails.set(approvalId, {ctx: meta.ctx, details: meta.details});
                void this.updateApprovalMessage(approvalId, meta, {action: 'timeout'});
            },
        );
        return decision ?? {action: 'denied'};
    }

    private async loadPersistedMeta(approvalId: string): Promise<ApprovalMeta | null> {
        const view = await this.durableApprovals?.getRequest(approvalId);
        const approvalLevel = toChannelApprovalLevel(
            !view || view === 'forbidden' ? null : view.approvalLevel,
        );
        if (!view || view === 'forbidden' || !approvalLevel) return null;
        const display = readApprovalDisplay(view);
        const reference = readTelegramDeliveryReference(view.deliveryReference);
        if (!display || !reference.messageId || !reference.ctx.channelId) return null;
        const meta: ApprovalMeta = {ctx: reference.ctx, toolName: display.toolName, level: approvalLevel, messageId: reference.messageId, details: formatRedactedApprovalDetails({toolName: display.toolName, level: approvalLevel, args: display.args, context: reference.ctx}), durable: true};
        this.delivered.set(approvalId, meta);
        return meta;
    }

    async resolveApproval(
        approvalId: string,
        verdict: 'approved' | 'denied' | 'commented',
        actorExternalId: string,
        comment?: string,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        const meta = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!meta) return this.resolvePersistedApproval(approvalId, verdict, actorExternalId, comment);
        if (!matchesTelegramActor(meta.ctx, actorExternalId)) return 'wrong_user';
        const decision: ApprovalDecision = verdict === 'commented'
            ? {action: 'commented', comment: summarizeTelegramApprovalText(comment ?? '', TELEGRAM_APPROVAL_COMMENT_MAX_CHARS)}
            : {action: verdict};
        if (meta.durable && this.durableApprovals) {
            const resolution = await this.durableApprovals.resolve(
                approvalId,
                verdict === 'approved' ? 'approve' : verdict === 'commented' ? 'comment' : 'reject',
                telegramActor(actorExternalId, meta.ctx),
                `telegram:${approvalId}:${verdict}`,
                verdict === 'commented' ? {comment: decision.action === 'commented' ? decision.comment : ''} : undefined,
            );
            if (resolution === 'forbidden') return 'wrong_user';
            if (resolution !== 'resolved' && resolution !== 'duplicate') return 'not_found';
        }
        const hadWaiter = this.pending.resolve(approvalId, decision);
        if (!hadWaiter && !meta.durable) return 'not_found';
        this.completedDetails.set(approvalId, {ctx: meta.ctx, details: meta.details});
        void this.updateApprovalMessage(approvalId, meta, decision);
        return 'ok';
    }

    async checkApprovalActor(
        approvalId: string,
        actorExternalId: string,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        const meta = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (!meta) {
            const persisted = await this.getPersistedApprovalForActor(approvalId, actorExternalId);
            if (persisted === 'forbidden') return 'wrong_user';
            return persisted?.status === 'active' ? 'ok' : 'not_found';
        }
        return matchesTelegramActor(meta.ctx, actorExternalId) ? 'ok' : 'wrong_user';
    }

    async getApprovalToolName(approvalId: string): Promise<string | null> {
        const local = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (local) return local.toolName;
        const persisted = await this.durableApprovals?.getRequest(approvalId);
        if (!persisted || persisted === 'forbidden') return null;
        return readApprovalDisplay(persisted)?.toolName ?? null;
    }

    async resolveComment(
        approvalId: string,
        actorExternalId: string,
        comment: string,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        return this.resolveApproval(approvalId, 'commented', actorExternalId, comment);
    }

    async resolveVerdict(
        approvalId: string,
        verdict: 'approved' | 'denied',
        actorExternalId: string,
    ): Promise<'ok' | 'not_found' | 'wrong_user'> {
        return this.resolveApproval(approvalId, verdict, actorExternalId);
    }

    async getDetails(
        approvalId: string,
        actorExternalId: string,
    ): Promise<{status: 'ok'; message: ReturnType<typeof renderTelegramApprovalDetails>} | {status: 'not_found' | 'wrong_user'}> {
        const pending = this.pending.getMeta(approvalId) ?? this.delivered.get(approvalId);
        if (pending) {
            if (!matchesTelegramActor(pending.ctx, actorExternalId)) return {status: 'wrong_user'};
            return {status: 'ok', message: renderTelegramApprovalDetails(pending.details)};
        }
        const completed = this.completedDetails.get(approvalId);
        if (completed) {
            if (!matchesTelegramActor(completed.ctx, actorExternalId)) return {status: 'wrong_user'};
            return {status: 'ok', message: renderTelegramApprovalDetails(completed.details)};
        }
        const persisted = await this.getPersistedApprovalForActor(approvalId, actorExternalId);
        if (persisted === 'forbidden') return {status: 'wrong_user'};
        if (!persisted) return {status: 'not_found'};
        const display = readApprovalDisplay(persisted);
        if (!display) return {status: 'not_found'};
        return {status: 'ok', message: renderTelegramApprovalDetails(formatRedactedApprovalDetails({toolName: display.toolName, level: persisted.approvalLevel ?? 'normal', args: display.args}))};
    }

    private async deliverPersistedApproval(approvalId: string, destination: unknown, payload: unknown): Promise<unknown> {
        const question = parseWorkflowQuestionDelivery(destination, payload, 'telegram');
        if (question !== null) {
            const ctx = workflowQuestionChatContext(question);
            const posted = await this.client.postReply(ctx, question.payload.mode === 'reply'
                && question.payload.message !== null
                ? renderTelegramDialogQuestion(question.payload.message, question.payload.workflowRunId)
                : {text: renderWorkflowQuestionPrompt(question, '/workflow')});
            return {
                channel: 'telegram',
                context: ctx,
                messageId: posted.messageId,
            };
        }
        const actionApproval = parseWorkflowActionApprovalDelivery(
            destination,
            payload,
            'telegram',
        );
        const ctx = actionApproval === null
            ? readTelegramDestination(destination)
            : workflowActionApprovalChatContext(actionApproval);
        const display = actionApproval === null
            ? readDisplayPayload(payload)
            : {
                toolName: actionApproval.payload.actionName,
                args: actionApproval.payload.args,
                level: actionApproval.payload.level,
            };
        if (!ctx || !display) throw new Error('Invalid persisted Telegram approval delivery payload.');
        const posted = await this.client.postPrivate(ctx, renderTelegramApprovalRequest({approvalId, toolName: display.toolName, level: display.level, paramsSummary: formatApprovalParamsSummary(display.args)}));
        const meta: ApprovalMeta = {ctx, toolName: display.toolName, level: display.level, messageId: posted.messageId, details: formatRedactedApprovalDetails({toolName: display.toolName, level: display.level, args: display.args, context: ctx}), durable: true};
        this.delivered.set(approvalId, meta);
        return telegramDeliveryReference(meta);
    }

    private async resolvePersistedApproval(approvalId: string, verdict: 'approved' | 'denied' | 'commented', actorExternalId: string, comment?: string): Promise<'ok' | 'not_found' | 'wrong_user'> {
        if (!this.durableApprovals) return 'not_found';
        const view = await this.getPersistedApprovalForActor(approvalId, actorExternalId);
        if (view === 'forbidden') return 'wrong_user';
        if (!view || view.status !== 'active') return 'not_found';
        const context = readTelegramDestination(view.deliveryReference) ?? undefined;
        const result = await this.durableApprovals.resolve(approvalId, verdict === 'approved' ? 'approve' : verdict === 'commented' ? 'comment' : 'reject', telegramActor(actorExternalId, context), `telegram:${approvalId}:${verdict}`, verdict === 'commented' ? {comment: summarizeTelegramApprovalText(comment ?? '', TELEGRAM_APPROVAL_COMMENT_MAX_CHARS)} : undefined);
        if (result === 'forbidden') return 'wrong_user';
        if (result !== 'resolved' && result !== 'duplicate') return 'not_found';
        const display = readApprovalDisplay(view);
        const reference = readTelegramDeliveryReference(view.deliveryReference);
        if (display && reference.messageId) {
            const decision: ApprovalDecision = verdict === 'commented' ? {action: 'commented', comment: summarizeTelegramApprovalText(comment ?? '', TELEGRAM_APPROVAL_COMMENT_MAX_CHARS)} : {action: verdict};
            await this.client.updateMessage(reference.ctx.channelId, reference.messageId, renderTelegramApprovalResolved(approvalId, display.toolName, decision));
        }
        return 'ok';
    }

    private async getPersistedApprovalForActor(
        approvalId: string,
        actorExternalId: string,
    ): Promise<ApprovalRequestView | 'forbidden' | null> {
        if (!this.durableApprovals) return null;
        const unscoped = await this.durableApprovals.getRequest(approvalId);
        if (!unscoped || unscoped === 'forbidden') return unscoped;
        const context = readTelegramDestination(unscoped.deliveryReference) ?? undefined;
        return this.durableApprovals.getRequest(approvalId, telegramActor(actorExternalId, context));
    }

    private async updateApprovalMessage(
        approvalId: string,
        meta: ApprovalMeta,
        decision: ApprovalDecision | {action: 'timeout'},
    ): Promise<void> {
        if (!meta.messageId) return;
        await this.client.updateMessage(meta.ctx.channelId, meta.messageId, renderTelegramApprovalResolved(approvalId, meta.toolName, decision));
    }
}

function telegramActor(actorExternalId: string, ctx?: ChatContext): {userId?: string; externalUserId: string; channel: 'telegram'; teamId?: string; roles: []} {
    return {externalUserId: actorExternalId, ...(ctx?.userId ? {userId: ctx.userId} : {}), channel: 'telegram', ...(ctx?.tenantId ? {teamId: ctx.tenantId} : {}), roles: []};
}

function telegramDeliveryReference(meta: ApprovalMeta): unknown { return {channel: 'telegram', context: meta.ctx, messageId: meta.messageId}; }

function readTelegramDestination(value: unknown): ChatContext | null {
    if (!value || typeof value !== 'object') return null;
    const context = (value as Record<string, unknown>).context;
    if (!context || typeof context !== 'object') return null;
    const record = context as Record<string, unknown>;
    return record.channel === 'telegram' && typeof record.channelId === 'string' && typeof record.externalUserId === 'string' && typeof record.userId === 'string' ? context as ChatContext : null;
}

function readTelegramDeliveryReference(value: unknown): {ctx: ChatContext; messageId: string | null} {
    if (!value || typeof value !== 'object') return {ctx: {channel: 'telegram', channelId: '', threadId: null, externalUserId: '', userId: '', tenantId: null, isDirectMessage: true}, messageId: null};
    const record = value as Record<string, unknown>;
    const ctx = readTelegramDestination(value);
    return {ctx: ctx ?? {channel: 'telegram', channelId: '', threadId: null, externalUserId: '', userId: '', tenantId: null, isDirectMessage: true}, messageId: typeof record.messageId === 'string' ? record.messageId : null};
}

function readDisplayPayload(value: unknown): {toolName: string; args: unknown; level: ApprovalLevel} | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const toolName = typeof record.toolName === 'string' ? record.toolName : typeof record.actionName === 'string' ? record.actionName : null;
    const level = record.level === 'critical' ? 'critical' : record.level === 'normal' ? 'normal' : null;
    return toolName && level ? {toolName, args: record.args, level} : null;
}

function readApprovalDisplay(view: ApprovalRequestView): {toolName: string; args: unknown} | null {
    if (!view.display || typeof view.display !== 'object') return null;
    const record = view.display as Record<string, unknown>;
    const toolName = typeof record.toolName === 'string' ? record.toolName : typeof record.actionName === 'string' ? record.actionName : null;
    return toolName ? {toolName, args: record.args} : null;
}

function matchesTelegramActor(ctx: ChatContext, actorExternalId: string): boolean {
    const actor = normalizeTelegramActorId(actorExternalId);
    if (!actor) return false;
    return normalizeTelegramActorId(ctx.externalUserId) === actor
        || normalizeTelegramActorId(ctx.userId) === actor;
}

function normalizeTelegramActorId(value: string | null | undefined): string | null {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('telegram:') ? trimmed.slice('telegram:'.length) : trimmed;
}

function toChannelApprovalLevel(level: ApprovalLevel | null): ApprovalLevel | null {
    return level === 'normal' || level === 'critical' ? level : null;
}
