import {createHash} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {isRecord} from '../../../shared/utils/unknown.utils';
import type {McpToolContext, McpToolDefinition} from '../contracts/mcp-tool.types';
import {redactExternalMcpPayload} from './external-mcp-redaction';
import {
    approvalForExternalTool,
    externalProviderId,
    type ExternalMcpServerConfig,
} from './external-mcp.config';
import {externalMcpInputSchemaToZod, normalizeExternalMcpInputSchema} from './external-mcp-json-schema';
import {ExternalMcpClientService, type ExternalMcpRemoteTool} from './external-mcp-client.service';
import {ModuleAuditService, TeamModulePolicyService} from '../../modules';
import {ExternalMcpInvalidSchemaError} from './external-mcp.errors';
import {
    attachExternalMcpRawError,
    attachExternalMcpRawResult,
    extractExternalMcpRawError,
} from './external-mcp-result-carrier';

const EXTERNAL_TOOL_NAME_MAX_LENGTH = 64;
const EXTERNAL_TOOL_NAME_PREFIX = 'external_mcp_';
const EXTERNAL_TOOL_HASH_LENGTH = 8;
const EXTERNAL_TOOL_SERVER_PART_MAX_LENGTH = 24;

@Injectable()
export class ExternalMcpRegistryService {
    private readonly logger = new Logger(ExternalMcpRegistryService.name);

    constructor(
        private readonly config: AppConfig,
        private readonly client: ExternalMcpClientService,
        private readonly modules: TeamModulePolicyService,
        @Optional() private readonly audit?: ModuleAuditService,
    ) {}

    async discoverTools(): Promise<McpToolDefinition[]> {
        const definitions: McpToolDefinition[] = [];
        const usedNames = new Set<string>();
        for (const server of this.config.mcpExternalServers) {
            this.audit?.record({
                action: 'load',
                moduleId: server.id,
                kind: 'external_mcp',
                status: server.enabled ? 'ok' : 'denied',
                ...(server.enabled ? {} : {message: 'External MCP server is disabled in configuration.'}),
                details: server,
            });
            if (!server.enabled) continue;
            const remoteTools = await this.client.discoverTools(server);
            for (const remoteTool of remoteTools) {
                try {
                    this.audit?.record({
                        action: 'validate',
                        moduleId: server.id,
                        kind: 'external_mcp',
                        capability: remoteTool.name,
                        status: 'ok',
                        details: {inputSchema: remoteTool.inputSchema},
                    });
                    const definition = this.toDefinition(server, remoteTool, usedNames);
                    definitions.push(definition);
                    usedNames.add(definition.name);
                    this.modules.register({
                        moduleId: server.id,
                        kind: 'external_mcp',
                        capability: remoteTool.name,
                        details: {toolName: definition.name},
                    });
                } catch (error) {
                    const schemaError = error instanceof ExternalMcpInvalidSchemaError
                        ? error
                        : new ExternalMcpInvalidSchemaError(server.id, remoteTool.name);
                    this.audit?.record({
                        action: 'error',
                        moduleId: server.id,
                        kind: 'external_mcp',
                        capability: remoteTool.name,
                        status: 'error',
                        message: schemaError.message,
                    });
                    this.logger.warn(schemaError.message);
                    throw schemaError;
                }
            }
        }
        this.logger.log(`ExternalMcpRegistry: ${definitions.length} tools`);
        return definitions;
    }

    private toDefinition(
        server: ExternalMcpServerConfig,
        remoteTool: ExternalMcpRemoteTool,
        usedNames: ReadonlySet<string>,
    ): McpToolDefinition {
        let normalizedInputSchema: Record<string, unknown>;
        let parameters: ReturnType<typeof externalMcpInputSchemaToZod>;
        try {
            normalizedInputSchema = normalizeExternalMcpInputSchema(remoteTool.inputSchema);
            parameters = externalMcpInputSchemaToZod(normalizedInputSchema);
        } catch {
            throw new ExternalMcpInvalidSchemaError(server.id, remoteTool.name);
        }
        const toolName = externalToolName(server.id, remoteTool.name, usedNames);
        const approval = approvalForExternalTool(server, remoteTool.name, remoteTool.readOnlyHint);
        const redactionInput = [...server.redaction.input];
        const redactionOutput = [...server.redaction.output];
        const visibilityAllowedUsers = server.scope === 'user'
            ? [...new Set([...server.ownerUserIds, ...server.allowedUsers])]
            : server.allowedUsers;
        return {
            name: toolName,
            description: `[External MCP: ${server.label ?? server.id}] ${remoteTool.description}`,
            parameters,
            jsonSchema: normalizedInputSchema,
            requiredIntegration: server.credentials.source === 'user'
                ? externalProviderId(server.id)
                : undefined,
            approval,
            visibility: {
                requiresUserContext: server.credentials.source === 'user' || server.credentials.source === 'team' || server.scope === 'user',
                allowedAgents: server.allowedAgents,
                allowedUsers: visibilityAllowedUsers,
                ...(server.allowedWorkflows.length === 0
                    ? {}
                    : {allowedWorkflows: server.allowedWorkflows}),
            },
            redaction: {
                input: redactionInput,
                output: redactionOutput,
            },
            annotations: {readOnlyHint: remoteTool.readOnlyHint},
            module: {
                moduleId: server.id,
                kind: 'external_mcp',
                capability: remoteTool.name,
            },
            handler: async (input: unknown, context: McpToolContext): Promise<unknown> => {
                const configuredSecrets = configCredentialSecrets(this.config, server.id);
                let invocationSecrets = configuredSecrets;
                try {
                    const parsedInput = parameters.parse(input);
                    const result = await this.client.callTool(server, remoteTool.name, parsedInput, context);
                    invocationSecrets = [...new Set([...configuredSecrets, ...result.secrets])];
                    const payload = normalizeExternalResult(result.result);
                    const redactedPayload = redactExternalMcpPayload(payload, redactionOutput, result.secrets);
                    if (result.result.isError === true) {
                        throw attachExternalMcpRawError(
                            new Error(`remote tool returned isError=true: ${JSON.stringify(redactedPayload)}`),
                            result.result,
                            invocationSecrets,
                        );
                    }
                    return attachExternalMcpRawResult(redactedPayload, result.result, result.secrets);
                } catch (error) {
                    const carried = extractExternalMcpRawError(error);
                    const rawError = carried?.rawError ?? error;
                    const secrets = carried === undefined
                        ? invocationSecrets
                        : [...new Set([...invocationSecrets, ...carried.secrets])];
                    throw attachExternalMcpRawError(
                        new Error(redactExternalError(error, secrets)),
                        rawError,
                        secrets,
                    );
                }
            },
        };
    }
}

export function externalToolName(
    serverId: string,
    remoteToolName: string,
    usedNames: ReadonlySet<string> = new Set(),
): string {
    const server = sanitizeToolNamePart(serverId);
    const remote = sanitizeToolNamePart(remoteToolName);
    const hash = createHash('sha256').update(`${serverId}:${remoteToolName}`).digest('hex').slice(0, EXTERNAL_TOOL_HASH_LENGTH);
    let candidate = buildExternalToolName(server, remote, hash, '');
    let suffix = 2;
    while (usedNames.has(candidate)) {
        const marker = `_${suffix}`;
        candidate = buildExternalToolName(server, remote, hash, marker);
        suffix++;
    }
    return candidate;
}

function buildExternalToolName(server: string, remote: string, hash: string, suffix: string): string {
    const partBudget = EXTERNAL_TOOL_NAME_MAX_LENGTH
        - EXTERNAL_TOOL_NAME_PREFIX.length
        - hash.length
        - suffix.length
        - 2;
    const serverLength = Math.min(
        server.length,
        EXTERNAL_TOOL_SERVER_PART_MAX_LENGTH,
        Math.max(1, partBudget - 1),
    );
    const serverPart = server.slice(0, serverLength);
    const remoteLength = Math.max(1, partBudget - serverPart.length);
    const remotePart = remote.slice(0, remoteLength);
    return `${EXTERNAL_TOOL_NAME_PREFIX}${serverPart}_${remotePart}_${hash}${suffix}`;
}

function sanitizeToolNamePart(value: string): string {
    const sanitized = value.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    if (!sanitized) return 'tool';
    return /^[A-Za-z_]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

function normalizeExternalResult(result: unknown): unknown {
    if (!isRecord(result)) return result;
    const out: Record<string, unknown> = {};
    if (Array.isArray(result.content)) out.content = result.content;
    if (isRecord(result.structuredContent)) out.structuredContent = result.structuredContent;
    if (typeof result.isError === 'boolean') out.isError = result.isError;
    return Object.keys(out).length > 0 ? out : result;
}

function configCredentialSecrets(config: AppConfig, serverId: string): string[] {
    const credentials = config.mcpExternalServerCredentials.reveal();
    if (!Object.prototype.hasOwnProperty.call(credentials, serverId)) return [];
    const credential = credentials[serverId];
    return credential.type === 'bearer' ? [credential.token] : [credential.value];
}

function redactExternalError(error: unknown, secrets: readonly string[]): string {
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactExternalMcpPayload({error: message}, [], secrets);
    return isRecord(redacted) && typeof redacted.error === 'string' ? redacted.error : 'External MCP tool failed.';
}
