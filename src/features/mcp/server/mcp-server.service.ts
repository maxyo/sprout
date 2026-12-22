import {IntegrationInvocationService} from '../../integrations/audit/integration-invocation.service';
import {MemoryHistoryService} from '../../memory/history/memory-history.service';
import {Injectable, Logger, Optional, type OnApplicationBootstrap} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {publishMcpRuntimeDiagnostic} from '../../../platform/diagnostics/agent-runtime-diagnostics';
import type {Socket} from 'node:net';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema, ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {ToolRegistryService} from '../tools/tool-registry.service';
import {McpApprovalService} from '../approvals/mcp-approval.service';
import {McpToolVisibilityService} from '../visibility/mcp-tool-visibility.service';
import type {
    McpAgentConfig,
    McpToolContext,
    McpToolDefinition,
    McpToolGrant,
    McpRuntimeToolBudgetHooks,
    McpWorkflowRunContext,
    McpSocketHandler,
    McpSocketHandlerHooks,
} from '../contracts/mcp-tool.types';
import type {WorkflowCredentialSelection} from '../../identity/auth/team-credential.types';
import type {BoundIntegrationCredentials} from '../../identity/auth/user-context';
import {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import {UserService} from '../../identity/users/user.service';
import {AppConfig} from '../../../platform/config/app.config';
import {ToolCallLogService} from '../../../platform/persistence/tool-call-log.service';
import {resolveRuntimeMode} from '../../agents/runtime/agent-mode';
import {
    agentToolNames,
    agentToolPolicies,
    type AgentConfig,
} from '../../agent-configs/schemas/agent-config.schema';
import {
    dispatchTool,
    extractErrorMessage,
    type ToolApprovalOverride,
    type ToolCallLogConfig,
    type ToolDispatchDeps,
    type ToolDispatchResult,
} from './mcp-tool-dispatch';
import {buildApprovalPolicyConfig} from '../../approvals/approval-policy';
import {TeamModulePolicyService} from '../../modules';
import {ToolActionOccurrenceTracker} from './tool-action-occurrence';
import {
    PackageMcpMutationDispatcherRegistry,
} from './package-mcp-mutation-dispatcher.service';
import {LlmRawTraceEventService} from '../../agents/llm/raw-trace';
import {buildMcpToolInputSchema} from './mcp-tool-input-schema';
import {
    WORKFLOW_COMMUNICATION_TOOL_NAMES,
} from '../contracts/workflow-communication-tools';
import {toolSupportsSurface} from '../tools/tool-surfaces';
import {
    isToolAllowedInToolMode,
    type AgentToolMode,
} from '../tools/tool-mode';
import {isPeerDisconnectError} from '../../../shared/utils/error-format';
import {WorkflowDurableActionOutcomeError} from '../../workflows/runtime/workflow-recovery-required.error';

const TOOL_CALL_LOG_MAX_BYTES = 65_536;

export type McpSocketHandlerOverride = {
    teamId?: string | null;
    agentConfig?: AgentConfig;
    toolDefinitions?: readonly McpToolDefinition[];
    toolGrants?: readonly McpToolGrant[];
    workflowRun?: McpWorkflowRunContext;
    workflowName?: string;
    integrationCredentials?: WorkflowCredentialSelection;
    boundIntegrationCredentials?: BoundIntegrationCredentials;
    runtimeToolBudget?: McpRuntimeToolBudgetHooks;
    toolMode?: AgentToolMode;
    delegates?: readonly string[];
};

@Injectable()
export class McpServerService implements OnApplicationBootstrap {
    private readonly logger = new Logger(McpServerService.name);
    private initialized = false;

    constructor(
        private readonly agentConfigService: AgentConfigService,
        private readonly toolRegistry: ToolRegistryService,
        private readonly approvalService: McpApprovalService,
        private readonly toolVisibility: McpToolVisibilityService,
        private readonly metrics: AgentMetricsService,
        private readonly userService: UserService,
        private readonly appConfig: AppConfig,
        private readonly toolCallLogs: ToolCallLogService,
        private readonly modules: TeamModulePolicyService,
        private readonly packageMutationDispatcher: PackageMcpMutationDispatcherRegistry,
        private readonly rawTraceEvents: LlmRawTraceEventService,
        @Optional() private readonly integrationInvocations?: IntegrationInvocationService,
        @Optional() private readonly memoryHistory?: MemoryHistoryService,
    ) {}

    initialize(): void {
        if (this.initialized) return;
        this.initialized = true;
    }

    onApplicationBootstrap(): void {
        this.initialize();
    }

    createSocketHandler(
        agentName: string,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): McpSocketHandler {
        return (socket, hooks) => this.handleSocket(agentName, socket, context, override, hooks);
    }

    async handleSocket(
        agentName: string,
        socket: Socket,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
        hooks?: McpSocketHandlerHooks,
    ): Promise<void> {
        const socketContext = hooks?.signal === undefined ? context : {
            ...context,
            signal: context.signal === undefined ? hooks.signal : AbortSignal.any([context.signal, hooks.signal]),
        };
        const sessionId = randomUUID();
        const scopeTag = describeScope(socketContext);
        const config = await this.resolveConfig(agentName, socketContext, override);
        const server = createAgentMcpServer(
            agentName,
            config,
            socketContext,
            this.buildDispatchDeps(
                override?.runtimeToolBudget,
                override?.boundIntegrationCredentials,
            ),
            hooks,
        );
        const transport = new StdioServerTransport(socket, socket);
        server.onclose = () => {
            this.logger.log(`MCP ${agentName} closed=${sessionId.slice(0, 8)}`);
            if (!socket.destroyed) socket.destroy();
        };
        socket.on('close', () => {
            void server.close().catch(() => {});
        });
        socket.on('error', (error) => {
            const message = `MCP ${agentName} socket error session=${sessionId.slice(0, 8)}: `
                + extractErrorMessage(error);
            if (isPeerDisconnectError(error)) this.logger.debug(message);
            else this.logger.warn(message);
        });
        try {
            await server.connect(transport);
            publishMcpRuntimeDiagnostic(context.parentRunId ?? null, 'mcp_socket_attached');
            this.logger.log(`MCP ${agentName} new=${sessionId.slice(0, 8)}${scopeTag}`);
        } catch (error) {
            this.logger.warn(
                `MCP ${agentName} failed to attach transport session=${sessionId.slice(0, 8)}: ${extractErrorMessage(error)}`,
            );
            if (!socket.destroyed) socket.destroy();
        }
    }

    async resolveConfig(
        agentName: string,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): Promise<McpAgentConfig> {
        assertAgentOrigin(agentName, context);
        const toolMode = context.toolMode ?? override?.toolMode ?? 'full';
        const baseSpec = this.agentConfigService.byName(agentName)
            ?? this.agentConfigService.byName('default');
        const baseConfig = baseSpec === undefined
            ? {tools: [], mode: 'direct' as const}
            : this.buildAgentMcpConfig(baseSpec, undefined, undefined, false, toolMode);
        const config = override?.agentConfig
            ? this.buildAgentMcpConfig(
                override.agentConfig,
                override.toolGrants,
                override.toolDefinitions,
                override.workflowRun?.communication !== undefined,
                toolMode,
            )
            : override?.toolGrants
                ? {...baseConfig, toolGrants: override.toolGrants}
                : baseConfig;
        return this.toolVisibility.resolveConfig({
            agentName,
            config,
            userId: context.userId,
            chat: context.chat,
            teamId: context.teamId,
            workflowName: context.workflowRun?.workflowName ?? context.workflowName,
            ...(override?.boundIntegrationCredentials === undefined
                ? {}
                : {
                    connectedProviders: new Set(
                        override.boundIntegrationCredentials.keys(),
                    ),
                }),
        });
    }

    async invokeToolDirect(
        agentName: string,
        toolName: string,
        args: unknown,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
        dispatch?: {approvalOverride?: ToolApprovalOverride},
    ): Promise<ToolDispatchResult> {
        assertAgentOrigin(agentName, context);
        const config = await this.resolveConfig(agentName, context, override);
        return dispatchTool({
            agentName,
            config,
            toolName,
            args,
            context,
            deps: this.buildDispatchDeps(
                override?.runtimeToolBudget,
                override?.boundIntegrationCredentials,
            ),
            approvalOverride: dispatch?.approvalOverride,
        });
    }

    async invokeWorkflowTool(
        toolName: string,
        args: unknown,
        context: McpToolContext,
        dispatch?: {approvalOverride?: ToolApprovalOverride},
    ): Promise<ToolDispatchResult> {
        const agentName = requireAgentName(context);
        const tool = this.toolRegistry.byName(toolName);
        const baseConfig: McpAgentConfig = {tools: tool ? [tool] : [], mode: 'direct'};
        const config = await this.toolVisibility.resolveConfig({
            agentName,
            config: baseConfig,
            userId: context.userId,
            chat: context.chat,
            teamId: context.teamId,
            workflowName: context.workflowRun?.workflowName ?? context.workflowName,
        });
        return dispatchTool({
            agentName,
            config,
            toolName,
            args,
            context,
            deps: this.buildDispatchDeps(),
            approvalOverride: dispatch?.approvalOverride,
        });
    }

    private buildDispatchDeps(
        runtimeToolBudget?: McpRuntimeToolBudgetHooks,
        boundIntegrationCredentials?: BoundIntegrationCredentials,
    ): ToolDispatchDeps {
        const callLog: ToolCallLogConfig = {
            logToolCalls: this.appConfig.mcpToolCallLoggingEnabled,
            maxBytes: TOOL_CALL_LOG_MAX_BYTES,
            service: this.toolCallLogs,
        };
        return {
            logger: this.logger,
            approvalService: this.approvalService,
            toolResultMaxBytes: this.appConfig.mcpToolResultMaxBytes,
            approvalPolicy: buildApprovalPolicyConfig({
                mode: this.appConfig.approvalPolicyMode,
                allowedModes: this.appConfig.approvalPolicyAllowedModes,
                minimumNoApprovalLevel: this.appConfig.approvalPolicyMinimumNoApprovalLevel,
            }),
            metrics: this.metrics,
            resolveTeamId: (ctx) => this.resolveMetricsTeamId(ctx),
            callLog,
            modules: this.modules,
            rawTraceEvents: this.rawTraceEvents,
            integrationInvocations: this.integrationInvocations,
            memoryHistory: this.memoryHistory,
            ...(runtimeToolBudget ? {runtimeToolBudget} : {}),
            ...(boundIntegrationCredentials === undefined
                ? {}
                : {boundIntegrationCredentials}),
            packageMutationDispatcher: this.packageMutationDispatcher,
        };
    }

    private buildAgentMcpConfig(
        spec: AgentConfig,
        toolGrants?: readonly McpToolGrant[],
        exactToolDefinitions?: readonly McpToolDefinition[],
        workflowCommunicationEnabled = false,
        toolMode: AgentToolMode = 'full',
    ): McpAgentConfig {
        const configuredNames = agentToolNames(spec.tools);
        const discoveredTools = exactToolDefinitions === undefined
            ? this.toolRegistry.byNames(configuredNames)
            : exactWorkflowToolDefinitions(
                spec.name,
                configuredNames,
                exactToolDefinitions,
                workflowCommunicationEnabled,
            );
        const modeTools = discoveredTools.filter(
            (tool) => isToolAllowedInToolMode(tool, toolMode),
        );
        const grantedNames = toolGrants === undefined
            ? null
            : new Set(toolGrants.map(({name}) => name));
        const tools = grantedNames === null
            ? modeTools
            : modeTools.filter(({name}) => grantedNames.has(name));
        const mode = resolveRuntimeMode({
            agentName: spec.name,
            configuredMode: spec.runtime.mode,
        });
        const toolPolicies = agentToolPolicies(spec.tools);
        const unknownApprovalOverride = Object.keys(spec.approvalOverrides)
            .find((name) => !configuredNames.includes(name));
        if (unknownApprovalOverride !== undefined) {
            throw new Error(
                `Agent "${spec.name}" approval override references unconfigured tool `
                + `"${unknownApprovalOverride}".`,
            );
        }
        const approvalOverrides = {...spec.approvalOverrides};
        return {
            tools,
            mode,
            requiredIntegrations: spec.requiredIntegrations,
            ...(spec.workflowCatalog ? {workflowCatalog: spec.workflowCatalog} : {}),
            ...(toolPolicies.length > 0 ? {toolPolicies} : {}),
            ...(Object.keys(approvalOverrides).length === 0
                ? {}
                : {approvalOverrides}),
            ...(toolGrants ? {toolGrants} : {}),
        };
    }

    private async resolveMetricsTeamId(context: McpToolContext): Promise<string | null> {
        if (!context.userId) return null;
        try {
            const user = await this.userService.findByUserId(context.userId);
            return user?.teamId ?? null;
        } catch (error) {
            this.logger.warn(`Failed to resolve metrics team for ${context.userId}: ${extractErrorMessage(error)}`);
            return null;
        }
    }
}

function exactWorkflowToolDefinitions(
    agentName: string,
    configuredNames: readonly string[],
    definitions: readonly McpToolDefinition[],
    workflowCommunicationEnabled: boolean,
): McpToolDefinition[] {
    const expectedNames = workflowCommunicationEnabled
        ? [...configuredNames, ...WORKFLOW_COMMUNICATION_TOOL_NAMES]
        : configuredNames;
    const byName = new Map(definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    if (
        byName.size !== definitions.length
        || byName.size !== expectedNames.length
        || expectedNames.some((name) => !byName.has(name))
    ) {
        throw new Error(
            `Agent "${agentName}" exact workflow tool definitions do not match its `
            + 'immutable tool names.',
        );
    }
    return expectedNames.map((name) => {
        const definition = byName.get(name);
        if (definition === undefined) {
            throw new Error(`Agent "${agentName}" exact tool "${name}" is unavailable.`);
        }
        if (!toolSupportsSurface(definition, 'agent')) {
            throw new Error(
                `Agent "${agentName}" exact tool "${name}" is not available on the agent surface.`,
            );
        }
        return definition;
    });
}

function describeScope(context: McpToolContext): string {
    const parts: string[] = [];
    if (context.userId) parts.push(`user=${context.userId}`);
    if (context.channelId) parts.push(`ch=${context.channelId}`);
    if (context.threadTs) parts.push(`ts=${context.threadTs}`);
    if (context.parentRunId !== null && context.parentRunId !== undefined) {
        parts.push(`parent=${context.parentRunId}`);
    }
    return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
}

function assertAgentOrigin(agentName: string, context: McpToolContext): void {
    if (context.origin !== undefined) {
        if (context.origin.kind !== 'agent' || context.origin.agentName !== agentName) {
            throw new Error(
                `MCP agent "${agentName}" received a mismatched Tool invocation origin.`,
            );
        }
    }
    if (context.agentName !== undefined && context.agentName !== agentName) {
        throw new Error(
            `MCP agent "${agentName}" received a mismatched legacy agentName.`,
        );
    }
}

function requireAgentName(context: McpToolContext): string {
    const agentName = context.origin?.kind === 'agent'
        ? context.origin.agentName
        : context.agentName;
    if (agentName === undefined) {
        throw new Error('MCP agent Tool invocation requires an agent origin.');
    }
    return agentName;
}

/* eslint-disable @typescript-eslint/no-deprecated */
function createAgentMcpServer(
    agentName: string,
    config: McpAgentConfig,
    context: McpToolContext,
    deps: ToolDispatchDeps,
    hooks?: McpSocketHandlerHooks,
): Server {
    const server = new Server(
        {name: `sprout-${agentName}`, version: '1.0.0'},
        {capabilities: {tools: {}}},
    );
    const toolOccurrences = new ToolActionOccurrenceTracker();

    server.oninitialized = () => {
        publishMcpRuntimeDiagnostic(context.parentRunId ?? null, 'mcp_initialized');
    };
    server.setRequestHandler(ListToolsRequestSchema, () => {
        const tools = config.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: buildMcpToolInputSchema(tool, config.toolPolicies),
            ...(tool.annotations ? {annotations: tool.annotations} : {}),
        }));
        publishMcpRuntimeDiagnostic(context.parentRunId ?? null, 'mcp_tools_list_served',
            tools.map(({name}) => name));
        return {tools};
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        context.signal?.throwIfAborted();
        let result: ToolDispatchResult;
        try {
            result = await dispatchTool({
                agentName,
                config,
                toolName: request.params.name,
                args: request.params.arguments,
                context: {
                    ...context,
                    actionInstanceId: toolOccurrences.next(request.params.name, request.params.arguments),
                },
                deps,
            });
        } catch (error) {
            if (error instanceof WorkflowDurableActionOutcomeError) {
                try {
                    hooks?.onDurableActionOutcome?.(error);
                } catch {
                    deps.logger.warn('MCP durable action outcome hook failed.');
                }
            }
            throw error;
        }
        context.signal?.throwIfAborted();
        if (result.isError) {
            return {
                content: [{type: 'text' as const, text: result.content}],
                isError: true,
            };
        }
        return {content: [{type: 'text' as const, text: result.content}]};
    });

    return server;
}
/* eslint-enable @typescript-eslint/no-deprecated */
