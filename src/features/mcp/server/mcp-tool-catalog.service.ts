import {Injectable} from '@nestjs/common';
import {McpServerService, type McpSocketHandlerOverride} from './mcp-server.service';
import type {McpToolContext, McpToolDefinition} from '@sprout/sdk';
import type {ToolDispatchResult} from './mcp-tool-dispatch';
import {buildMcpToolInputSchema} from './mcp-tool-input-schema';

export type AnthropicToolSpec = {
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
};

export type OpenAiResponsesToolSpec = {
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
};

@Injectable()
export class McpToolCatalogService {
    constructor(private readonly mcpServer: McpServerService) {}

    async listTools(
        agentName: string,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): Promise<McpToolDefinition[]> {
        const config = await this.mcpServer.resolveConfig(agentName, context, override);
        return config.tools;
    }

    async getToolSpecsForAnthropic(
        agentName: string,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): Promise<AnthropicToolSpec[]> {
        const config = await this.mcpServer.resolveConfig(agentName, context, override);
        return config.tools.map((tool) => {
            const inputSchema = buildMcpToolInputSchema(tool, config.toolPolicies);
            return {
                name: tool.name,
                description: tool.description,
                input_schema: inputSchema,
            };
        });
    }

    async getToolSpecsForOpenAI(
        agentName: string,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): Promise<OpenAiResponsesToolSpec[]> {
        const config = await this.mcpServer.resolveConfig(agentName, context, override);
        return config.tools.map((tool) => {
            const parameters = buildMcpToolInputSchema(tool, config.toolPolicies);
            return {
                type: 'function' as const,
                name: tool.name,
                description: tool.description,
                parameters,
            };
        });
    }

    invokeTool(
        agentName: string,
        toolName: string,
        args: unknown,
        context: McpToolContext,
        override?: McpSocketHandlerOverride,
    ): Promise<ToolDispatchResult> {
        return this.mcpServer.invokeToolDirect(agentName, toolName, args, context, override);
    }
}
