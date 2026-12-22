import {Injectable, Logger, Optional} from '@nestjs/common';
import type {ApprovalLevel, McpToolContext} from '@sprout/sdk';
import {ChannelRegistryService} from '../../channels/core/channel-registry.service';
import type {ChatContext} from '../../channels/core/contracts/chat.types';
import {ChannelUserAccessService} from '../../channels/core/channel-user-access.service';
import {ApprovalService} from '../../approvals/approval.service';
import {AppConfig} from '../../../platform/config/app.config';
import {buildApprovalPolicyConfig} from '../../approvals/approval-policy';
import type {ApprovalPolicyConfig} from '../../approvals/approval-policy';
import type {ApprovalOriginKind} from '../../approvals/approval-contracts';
import {redactApprovalSensitive} from '../../channels/core/approval-params-summary.util';
import {createHash} from 'node:crypto';

export type ApprovalDecision =
    | {action: 'approved'; grantId?: string}
    | {action: 'denied'; reason?: ApprovalDenialReason}
    | {action: 'commented'; comment: string};

export type ApprovalDenialReason = 'approval_rejected' | 'expired' | 'cancelled';

@Injectable()
export class McpApprovalService {
    private readonly logger = new Logger(McpApprovalService.name);

    constructor(
        private readonly channels: ChannelRegistryService,
        @Optional() private readonly userAccess?: ChannelUserAccessService,
        @Optional() private readonly durableApprovals?: ApprovalService,
        @Optional() private readonly appConfig?: AppConfig,
    ) {}

    async requestApproval(params: {
        toolName: string;
        args: unknown;
        displayArgs?: unknown;
        level: ApprovalLevel;
        context: McpToolContext;
        policy?: ApprovalPolicyConfig;
        capabilityEnvelope?: unknown;
        originKind?: ApprovalOriginKind;
    }): Promise<ApprovalDecision> {
        const workflow = params.context.workflowRun;
        const rootWorkflowRunId = workflow?.rootWorkflowRunId ?? workflow?.id ?? null;
        if (rootWorkflowRunId !== null) {
            this.logger.error(
                `Approval denied for "${params.toolName}": catalog workflow mutations must use `
                + 'an admitted actionSet.',
            );
            return {action: 'denied'};
        }
        const stepPath = workflow?.stepPath ? [...workflow.stepPath] : [workflow?.executingWorkflowName ?? workflow?.workflowName, workflow?.nodeId].filter((value): value is string => Boolean(value));
        const policy = params.policy ?? defaultPolicy(this.appConfig);
        const policyDigest = digest(policy);
        const capabilityDigest = digest(params.capabilityEnvelope ?? {toolName: params.toolName, level: params.level});
        const originKind = params.originKind ?? (params.toolName === 'delegate_run' ? 'delegate' : 'mcp');
        const idempotencyKey = params.context.idempotencyKey?.trim() || null;
        const actionInstanceId = params.context.actionInstanceId?.trim() || null;
        const displayArgs = redactApprovalSensitive(params.displayArgs ?? params.args);
        const subject = {
            kind: originKind === 'delegate' ? 'delegate_action' : 'mcp_tool',
            key: idempotencyKey
                ?? `${params.context.userId ?? 'anonymous'}:${params.toolName}:${digest({
                    args: params.args,
                    actionInstanceId,
                })}`,
            actionName: params.toolName,
            args: params.args,
            capabilityDigest,
            policyDigest,
            rootWorkflowRunId,
            workflowRunId: workflow?.id ?? null,
            workflowName: workflow?.rootWorkflowName ?? workflow?.workflowName ?? params.context.workflowName ?? null,
            agentRunId: params.context.parentRunId === null || params.context.parentRunId === undefined
                ? null
                : String(params.context.parentRunId),
            definitionRevision: null,
            stepId: stepPath.length > 0 ? stepPath.join('.') : workflow?.nodeId ?? null,
            stepPath,
            executionEpoch: workflow?.executionEpoch ?? null,
            executionPhase: workflow?.executionPhase,
            leaseToken: workflow?.leaseToken ?? null,
            executableDigest: workflow?.executableDigest ?? null,
            inputDigest: workflow?.inputDigest ?? null,
        };
        const explicitGrantId = params.context.approvalId?.trim() || null;
        if (this.durableApprovals && explicitGrantId) {
            const consumed = await this.durableApprovals.consumeGrant({grantId: explicitGrantId, idempotencyKey: idempotencyKey ?? `dispatch:${subject.key}`, subject, level: params.level});
            if (consumed === 'consumed') return {action: 'approved', grantId: explicitGrantId};
        }
        if (!this.durableApprovals) {
            this.logger.error(`Approval denied for "${params.toolName}": durable ApprovalService is unavailable.`);
            return {action: 'denied'};
        }
        const chatContext = resolveChatContext(params.context);
        if (!chatContext) {
            this.logger.warn(`Approval denied for "${params.toolName}": no chat context resolvable from McpToolContext.`);
            return {action: 'denied'};
        }
        if (!(this.userAccess?.isAllowed(chatContext.channel, chatContext.externalUserId) ?? true)) {
            this.logger.warn(`Approval denied for "${params.toolName}": user is not allowed for "${chatContext.channel}".`);
            return {action: 'denied'};
        }
        const adapter = this.channels.tryGet(chatContext.channel);
        if (!adapter) {
            this.logger.warn(`Approval denied for "${params.toolName}": no channel adapter registered for "${chatContext.channel}".`);
            return {action: 'denied'};
        }
        const authorization = await this.durableApprovals.authorize({
            originKind, level: params.level,
            subject, policy,
            workflowSource: workflow?.rootWorkflowSource ?? null,
            requester: {userId: params.context.userId, externalUserId: chatContext.externalUserId, channel: chatContext.channel, teamId: params.context.teamId, roles: []},
            approverConstraints: {userIds: [], externalUserIds: [chatContext.externalUserId], channels: [chatContext.channel], teamIds: [], roles: [], requireRequesterMatch: true},
            display: {toolName: params.toolName, args: displayArgs, level: params.level},
            deliveryReference: {channel: chatContext.channel, context: chatContext},
        });
        if (authorization.authorized) {
            const consumed = await this.durableApprovals.consumeGrant({grantId: authorization.grantId, idempotencyKey: idempotencyKey ?? `dispatch:${subject.key}`, subject, level: params.level});
            return consumed === 'consumed' ? {action: 'approved', grantId: authorization.grantId} : {action: 'denied'};
        }
        if (authorization.terminal) return {action: 'denied', reason: terminalDenialReason(authorization.reason)};
        const approvalLevel = params.level;
        const decision = await adapter.approval.requestApproval({
            approvalId: authorization.waitRequestId,
            toolName: params.toolName,
            args: displayArgs,
            level: approvalLevel,
            context: {...chatContext, durableApproval: true} as ChatContext,
        });
        await this.durableApprovals.resolve(
            authorization.waitRequestId,
            decision.action === 'approved' ? 'approve' : decision.action === 'commented' ? 'comment' : 'reject',
            {userId: params.context.userId, externalUserId: chatContext.externalUserId, channel: chatContext.channel, teamId: params.context.teamId, roles: []},
            `channel:${authorization.waitRequestId}:${decision.action}`,
            decision.action === 'commented' ? {comment: decision.comment} : undefined,
        );
        if (decision.action === 'approved') {
            const consumed = await this.durableApprovals.consumeGrant({grantId: authorization.waitRequestId, idempotencyKey: idempotencyKey ?? `dispatch:${subject.key}`, subject, level: params.level});
            if (consumed !== 'consumed' && consumed !== 'duplicate') return {action: 'denied'};
        }
        return decision.action === 'denied'
            ? {action: 'denied', reason: 'approval_rejected'}
            : decision.action === 'approved' ? {action: 'approved', grantId: authorization.waitRequestId} : decision;
    }
}

function digest(value: unknown): string { return createHash('sha256').update(stableJson(value)).digest('hex'); }

function terminalDenialReason(reason: string): ApprovalDenialReason {
    if (reason === 'approval_expired') return 'expired';
    if (reason === 'approval_cancelled') return 'cancelled';
    return 'approval_rejected';
}

function stableJson(value: unknown): string {
    if (value === undefined) return 'null';
    if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? 'null' : stableJson(entry)).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left.localeCompare(right));
        return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function defaultPolicy(config?: AppConfig): ApprovalPolicyConfig {
    return config ? buildApprovalPolicyConfig({mode: config.approvalPolicyMode, allowedModes: config.approvalPolicyAllowedModes, minimumNoApprovalLevel: config.approvalPolicyMinimumNoApprovalLevel}) : {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']};
}

function resolveChatContext(ctx: McpToolContext): ChatContext | null {
    const chat = ctx.chat;
    if (chat) {
        return {
            channel: chat.channel,
            channelId: chat.channelId,
            threadId: chat.threadId ?? null,
            externalUserId: chat.externalUserId ?? ctx.userId ?? '',
            userId: ctx.userId ?? chat.externalUserId ?? '',
            tenantId: chat.tenantId ?? null,
            isDirectMessage: chat.isDirectMessage ?? false,
        };
    }
    return null;
}
