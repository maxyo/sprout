import {Injectable, Logger, Optional} from '@nestjs/common';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {IntegrationRegistryService} from '../../integrations/core';
import {IntegrationConnectionService} from '../../identity/users/integration-connection.service';
import {UserService} from '../../identity/users/user.service';
import type {McpAgentConfig, McpChatContext, McpToolDefinition} from '../contracts/mcp-tool.types';
import {TeamModulePolicyService} from '../../modules';

@Injectable()
export class McpToolVisibilityService {
    private readonly logger = new Logger(McpToolVisibilityService.name);

    constructor(
        private readonly connections: IntegrationConnectionService,
        private readonly modules: TeamModulePolicyService,
        private readonly users: UserService,
        @Optional() private readonly integrations?: IntegrationRegistryService,
    ) {}

    async resolveConfig(params: {
        agentName: string;
        config: McpAgentConfig;
        userId?: string;
        chat?: McpChatContext;
        teamId?: string;
        workflowName?: string;
        connectedProviders?: ReadonlySet<IntegrationProvider>;
    }): Promise<McpAgentConfig> {
        const connectedProviders = params.connectedProviders
            ?? await this.resolveConnectedProviders(params.config, params.userId, params.teamId, params.workflowName);
        const isAdmin = await this.resolveIsAdmin(params.config, params.userId);
        if (!hasRequiredIntegrations(params.config.requiredIntegrations, connectedProviders)) {
            return {...params.config, tools: []};
        }
        return {
            ...params.config,
            tools: params.config.tools.filter((tool) => isVisible(tool, {
                agentName: params.agentName,
                userId: params.userId,
                chat: params.chat,
                workflowName: params.workflowName,
                isAdmin,
            }, connectedProviders) && this.isModuleVisible(tool, params.teamId)),
        };
    }

    private isModuleVisible(tool: McpToolDefinition, teamId: string | undefined): boolean {
        if (!tool.module) return true;
        return this.modules.checkAccess({...tool.module, ...(teamId ? {teamId} : {})}).ok;
    }

    private async resolveConnectedProviders(
        config: McpAgentConfig,
        userId: string | undefined,
        teamId?: string,
        workflowName?: string,
    ): Promise<Set<IntegrationProvider>> {
        const providers = new Set<IntegrationProvider>();
        if (!userId || !needsIntegrationLookup(config)) return providers;
        try {
            const rows = await this.connections.listConnectedProvidersForUser(userId, {
                callerUserId: userId,
                callerTeamId: teamId ?? null,
                workflowName: workflowName ?? null,
                allowedCapabilities: [],
                isGlobalAdmin: false,
            });
            for (const provider of rows) {
                if (this.integrations?.isKnownProvider(provider) === false) continue;
                providers.add(provider);
            }
        } catch (error) {
            this.logger.warn(
                `Failed to list integrations for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return providers;
    }

    private async resolveIsAdmin(
        config: McpAgentConfig,
        userId: string | undefined,
    ): Promise<boolean> {
        if (!userId || !needsAdminLookup(config)) return false;
        try {
            const user = await this.users.findByUserId(userId);
            return this.users.isAdmin(user);
        } catch (error) {
            this.logger.warn(
                `Failed to resolve admin role for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
        }
    }
}

function isVisible(
    tool: McpToolDefinition,
    context: VisibilityContext,
    connectedProviders: ReadonlySet<IntegrationProvider>,
): boolean {
    if (!isVisibleForContext(tool, context)) return false;
    const requiredIntegrations = toolRequiredIntegrations(tool);
    if (requiredIntegrations.length === 0) return true;
    return Boolean(context.userId)
        && requiredIntegrations.every((provider) => connectedProviders.has(provider));
}

function isVisibleForContext(
    tool: McpToolDefinition,
    context: VisibilityContext,
): boolean {
    const visibility = tool.visibility;
    if (!visibility) return true;
    if (visibility.requiresAdmin && !context.isAdmin) return false;
    if (visibility.requiresUserContext && !context.userId) return false;
    if (visibility.requiresChatContext && !context.chat) return false;
    if (!matchesAllowList(context.agentName, visibility.allowedAgents)) return false;
    if (!matchesAllowList(context.userId, visibility.allowedUsers)) return false;
    if (!matchesAllowList(context.workflowName, visibility.allowedWorkflows)) return false;
    const channels = visibility.channels;
    if (!channels || channels.length === 0) return true;
    if (!context.chat) return false;
    return channels.includes(context.chat.channel);
}

function matchesAllowList(value: string | undefined, allowList: readonly string[] | undefined): boolean {
    if (!allowList || allowList.length === 0) return true;
    if (!value) return false;
    const normalized = value.toLowerCase();
    return allowList.some((entry) => entry.toLowerCase() === normalized);
}

function hasRequiredIntegrations(
    requiredIntegrations: readonly IntegrationProvider[] | undefined,
    connectedProviders: ReadonlySet<IntegrationProvider>,
): boolean {
    if (!requiredIntegrations || requiredIntegrations.length === 0) return true;
    return requiredIntegrations.every((provider) => connectedProviders.has(provider));
}

function needsIntegrationLookup(config: McpAgentConfig): boolean {
    if (config.requiredIntegrations && config.requiredIntegrations.length > 0) return true;
    return config.tools.some((tool) => toolRequiredIntegrations(tool).length > 0);
}

function toolRequiredIntegrations(
    tool: McpToolDefinition,
): readonly IntegrationProvider[] {
    if (tool.requiredIntegrations && tool.requiredIntegrations.length > 0) {
        return tool.requiredIntegrations;
    }
    return tool.requiredIntegration === undefined ? [] : [tool.requiredIntegration];
}

function needsAdminLookup(config: McpAgentConfig): boolean {
    return config.tools.some((tool) => tool.visibility?.requiresAdmin === true);
}

type VisibilityContext = {
    agentName: string;
    userId?: string;
    chat?: McpChatContext;
    workflowName?: string;
    isAdmin: boolean;
};
