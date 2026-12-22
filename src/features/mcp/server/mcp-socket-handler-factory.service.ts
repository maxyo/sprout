import {Injectable} from '@nestjs/common';
import type {McpChatContext, McpSocketHandler, McpToolContext} from '../contracts/mcp-tool.types';
import type {MemoryEvidenceRegistry, MemoryReviewConfirmationEvidence} from '../../../shared/contracts/memory-evidence';
import {
    McpServerService,
    type McpSocketHandlerOverride,
} from './mcp-server.service';

export type McpAgentSocketContext = Readonly<{
    signal?: AbortSignal;
    channel?: McpChatContext['channel'];
    userId?: string;
    channelId?: string;
    threadTs?: string;
    teamId?: string;
    externalUserId?: string;
    isDirectMessage?: boolean;
    parentRunId?: number | null;
    scopeId?: string;
    scopeSource?: McpToolContext['scopeSource'];
    memoryReviewConfirmations?: readonly MemoryReviewConfirmationEvidence[];
    memoryEvidenceRegistry?: MemoryEvidenceRegistry;
}>;

@Injectable()
export class McpSocketHandlerFactoryService {
    constructor(private readonly server: McpServerService) {}

    createSocketHandler(
        agentName: string,
        context: McpAgentSocketContext,
        override?: McpSocketHandlerOverride,
    ): McpSocketHandler {
        this.server.initialize();
        return this.server.createSocketHandler(agentName, {
            origin: {kind: 'agent', agentName},
            agentName,
            signal: context.signal,
            userId: context.userId,
            channelId: context.channelId,
            threadTs: context.threadTs,
            teamId: override?.teamId ?? undefined,
            parentRunId: context.parentRunId ?? null,
            scopeId: context.scopeId,
            scopeSource: context.scopeSource,
            memoryReviewConfirmations: context.memoryReviewConfirmations,
            memoryEvidenceRegistry: context.memoryEvidenceRegistry,
            ...(override?.toolMode === undefined ? {} : {toolMode: override.toolMode}),
            ...(override?.delegates === undefined ? {} : {delegates: override.delegates}),
            workflowRun: override?.workflowRun,
            workflowName: override?.workflowName,
            credentials: override?.integrationCredentials,
            chat: context.channel && context.channelId
                ? {
                    channel: context.channel,
                    channelId: context.channelId,
                    threadId: context.threadTs ?? null,
                    externalUserId: context.externalUserId ?? context.userId ?? null,
                    tenantId: context.teamId ?? null,
                    isDirectMessage: context.isDirectMessage ?? false,
                }
                : undefined,
        }, override);
    }
}
