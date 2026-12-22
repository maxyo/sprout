import {lookup as dnsLookup} from 'node:dns';
import type {LookupAddress, LookupOptions} from 'node:dns';
import {isIP} from 'node:net';
import {Injectable, Logger} from '@nestjs/common';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Agent, type Dispatcher} from 'undici';
import {AppConfig} from '../../../platform/config/app.config';
import {createProxyDispatcher} from '../../../shared/utils/http-proxy';
import {extractErrorMessage} from '../../../shared/utils/error-format';
import {IntegrationCredentialService} from '../../identity/auth/integration-credential.service';
import type {McpToolContext} from '../contracts/mcp-tool.types';
import {
    externalProviderId,
    isPrivateNetworkHost,
    type ExternalMcpConfigCredential,
    type ExternalMcpServerConfig,
} from './external-mcp.config';
import {TeamModulePolicyService} from '../../modules';
import {ExternalMcpTransportError} from './external-mcp.errors';
import {
    attachExternalMcpRawError,
    extractExternalMcpRawError,
} from './external-mcp-result-carrier';

export type ExternalMcpRemoteTool = {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    readOnlyHint: boolean;
};

export type ExternalMcpCallResult = {
    result: CallToolResult;
    secrets: string[];
};

type ResolvedAuth = {
    headers: Record<string, string>;
    secrets: string[];
};

@Injectable()
export class ExternalMcpClientService {
    private readonly logger = new Logger(ExternalMcpClientService.name);
    private readonly proxyDispatcher: Dispatcher | undefined;
    private readonly publicNetworkDispatcher: Dispatcher;

    constructor(
        private readonly config: AppConfig,
        private readonly credentials: IntegrationCredentialService,
        private readonly modules: TeamModulePolicyService,
    ) {
        this.proxyDispatcher = createProxyDispatcher(this.config.proxyUrl);
        this.publicNetworkDispatcher = new Agent({
            connect: {lookup: guardedPublicNetworkLookup},
            maxRedirections: 0,
        });
    }

    async discoverTools(server: ExternalMcpServerConfig): Promise<ExternalMcpRemoteTool[]> {
        let secrets: readonly string[] = [];
        try {
            const auth = this.resolveConfigAuth(server);
            secrets = auth.secrets;
            return await this.withClient(server, auth.headers, 'discovery', async (client) => {
                const result = await client.listTools({}, {timeout: this.timeoutMs(server)});
                return result.tools
                    .filter((tool) => isAllowedRemoteTool(server, tool.name))
                    .map((tool): ExternalMcpRemoteTool => ({
                        name: tool.name,
                        description: tool.description ?? `${server.label ?? server.id} external MCP tool ${tool.name}`,
                        inputSchema: tool.inputSchema,
                        readOnlyHint: tool.annotations?.readOnlyHint === true,
                    }));
            });
        } catch (error) {
            this.logger.warn(`External MCP discovery failed server=${server.id}: ${safeExternalError(error, secrets)}`);
            if (error instanceof ExternalMcpTransportError) throw error;
            throw new ExternalMcpTransportError(server.id, 'discovery');
        }
    }

    async callTool(
        server: ExternalMcpServerConfig,
        remoteToolName: string,
        args: unknown,
        context: McpToolContext,
    ): Promise<ExternalMcpCallResult> {
        this.assertModuleAccess(server, remoteToolName, context);
        const auth = await this.resolveInvocationAuth(server, context);
        try {
            const result = await this.withClient(server, auth.headers, 'invocation', async (client) => client.callTool(
                {name: remoteToolName, arguments: args as Record<string, unknown>},
                undefined,
                {timeout: this.timeoutMs(server), maxTotalTimeout: this.timeoutMs(server)},
            ) as Promise<CallToolResult>);
            try {
                enforceResponseLimit(server, result);
            } catch (error) {
                throw attachExternalMcpRawError(
                    error instanceof Error ? error : new Error(String(error)),
                    result,
                    auth.secrets,
                );
            }
            return {result, secrets: auth.secrets};
        } catch (error) {
            const carried = extractExternalMcpRawError(error);
            const rawError = carried === undefined ? error : carried.rawError;
            const rawSecrets = carried === undefined
                ? auth.secrets
                : [...new Set([...auth.secrets, ...carried.secrets])];
            this.logger.warn(
                `External MCP invocation failed server=${server.id} tool=${remoteToolName}: ${safeExternalError(error, auth.secrets)}`,
            );
            throw attachExternalMcpRawError(
                new ExternalMcpTransportError(server.id, 'invocation'),
                rawError,
                rawSecrets,
            );
        }
    }

    private async withClient<T>(
        server: ExternalMcpServerConfig,
        headers: Record<string, string>,
        operation: 'discovery' | 'invocation',
        run: (client: Client) => Promise<T>,
    ): Promise<T> {
        this.assertTransportPolicy(server, operation);
        const client = new Client({name: 'sprout-external-mcp', version: '1.0.0'});
        const transport = new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: this.requestInit(server, headers),
            fetch: this.fetchForServer(server),
        });
        try {
            await client.connect(transport, {timeout: this.timeoutMs(server)});
            return await run(client);
        } finally {
            await transport.close().catch(() => undefined);
        }
    }

    private requestInit(server: ExternalMcpServerConfig, headers: Record<string, string>): RequestInit {
        return this.enforceRequestPolicy(server, {headers});
    }

    private fetchForServer(server: ExternalMcpServerConfig): typeof fetch {
        return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            await assertExternalMcpTargetAllowed(server, input);
            return fetch(input, this.enforceRequestPolicy(server, init));
        };
    }

    private enforceRequestPolicy(server: ExternalMcpServerConfig, init: RequestInit | undefined): RequestInit {
        const guardedInit: RequestInit & {dispatcher?: Dispatcher} = {
            ...init,
            redirect: 'error',
        };
        if (this.proxyDispatcher) {
            guardedInit.dispatcher = this.proxyDispatcher;
        } else if (!server.allowPrivateNetwork) {
            guardedInit.dispatcher = this.publicNetworkDispatcher;
        }
        return guardedInit;
    }

    private assertTransportPolicy(server: ExternalMcpServerConfig, operation: 'discovery' | 'invocation'): void {
        if (!server.allowPrivateNetwork && this.proxyDispatcher) {
            throw new ExternalMcpTransportError(server.id, operation);
        }
    }

    private resolveConfigAuth(server: ExternalMcpServerConfig): ResolvedAuth {
        const credentials = this.config.mcpExternalServerCredentials.reveal();
        if (!Object.prototype.hasOwnProperty.call(credentials, server.id) && server.credentials.source !== 'config') {
            return {headers: {}, secrets: []};
        }
        if (!Object.prototype.hasOwnProperty.call(credentials, server.id)) {
            throw new Error(`config credential for external MCP server "${server.id}" is not configured`);
        }
        return authHeadersForCredential(credentials[server.id]);
    }

    private async resolveInvocationAuth(
        server: ExternalMcpServerConfig,
        context: McpToolContext,
    ): Promise<ResolvedAuth> {
        if (server.credentials.source === 'none') return {headers: {}, secrets: []};
        if (server.credentials.source === 'config') return this.resolveConfigAuth(server);
        const userId = context.userId ?? null;
        const provider = externalProviderId(server.id);
        const selection = server.credentials.source === 'team'
            ? {
                [provider]: {
                    source: 'team' as const,
                    ...(server.credentials.alias ? {alias: server.credentials.alias} : {}),
                    ...(server.credentials.scope ? {scope: server.credentials.scope} : {}),
                    fallback: server.credentials.fallback,
                },
            }
            : {[provider]: {source: 'user' as const, fallback: server.credentials.fallback}};
        const credential = await this.credentials.resolveCredential(
            userId,
            provider,
            selection,
            context.workflowRun?.workflowName ?? context.workflowName ?? null,
        );
        if (!credential) {
            throw new Error(`Credential for external MCP server "${server.id}" is not connected.`);
        }
        if (credential.authType === 'username_password') {
            throw new Error(
                `Credential for external MCP server "${server.id}" is not a bearer token.`,
            );
        }
        assertExternalMcpCredentialScopes(server, credential.scopes);
        return {
            headers: {Authorization: `Bearer ${credential.accessToken}`},
            secrets: [credential.accessToken],
        };
    }

    private timeoutMs(server: ExternalMcpServerConfig): number {
        return server.timeoutMs;
    }

    private assertModuleAccess(
        server: ExternalMcpServerConfig,
        remoteToolName: string,
        context: McpToolContext,
    ): void {
        const target = new URL(server.url);
        this.modules.assertAccess({
            moduleId: server.id,
            kind: 'external_mcp',
            teamId: context.teamId ?? null,
            capability: remoteToolName,
            credential: {
                source: server.credentials.source,
                ...(server.credentials.alias ? {alias: server.credentials.alias} : {}),
                ...(server.credentials.scope ? {scope: server.credentials.scope} : {}),
            },
            resource: {
                resource: target.hostname,
                privateNetwork: server.allowPrivateNetwork || isPrivateNetworkHost(target.hostname),
            },
        });
    }
}

function authHeadersForCredential(credential: ExternalMcpConfigCredential): ResolvedAuth {
    if (credential.type === 'bearer') {
        return {
            headers: {Authorization: `Bearer ${credential.token}`},
            secrets: [credential.token],
        };
    }
    return {
        headers: {[credential.headerName]: credential.value},
        secrets: [credential.value],
    };
}

export function assertExternalMcpCredentialScopes(server: ExternalMcpServerConfig, scopes: string | null): void {
    if (server.scopes.length === 0) return;
    const actual = new Set((scopes ?? '').split(/[,\s]+/).map((scope) => scope.trim()).filter(Boolean));
    const missing = server.scopes.filter((scope) => !actual.has(scope));
    if (missing.length > 0) {
        throw new Error(`Credential for external MCP server "${server.id}" is missing required scopes: ${missing.join(', ')}`);
    }
}

function isAllowedRemoteTool(server: ExternalMcpServerConfig, toolName: string): boolean {
    if (server.tools.deny.includes(toolName)) return false;
    if (server.tools.allow.length > 0) return server.tools.allow.includes(toolName);
    return true;
}

function enforceResponseLimit(server: ExternalMcpServerConfig, result: unknown): void {
    const serialized = JSON.stringify(result);
    if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > server.maxResponseBytes) {
        throw new Error(`External MCP response exceeded ${server.maxResponseBytes} bytes.`);
    }
}

export async function assertExternalMcpTargetAllowed(
    server: Pick<ExternalMcpServerConfig, 'id' | 'allowPrivateNetwork'>,
    input: Parameters<typeof fetch>[0],
): Promise<void> {
    if (server.allowPrivateNetwork) return;
    const url = fetchInputUrl(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`External MCP server "${server.id}" attempted to fetch unsupported URL protocol.`);
    }
    const addresses = await resolveHostAddresses(url.hostname);
    assertExternalMcpResolvedAddressesAllowed(server, addresses);
}

export function assertExternalMcpResolvedAddressesAllowed(
    server: Pick<ExternalMcpServerConfig, 'id' | 'allowPrivateNetwork'>,
    addresses: readonly LookupAddress[],
): void {
    if (server.allowPrivateNetwork) return;
    const blocked = addresses.find((entry) => isPrivateNetworkHost(entry.address));
    if (blocked) {
        throw new Error(`External MCP server "${server.id}" resolves to private or localhost address ${blocked.address}.`);
    }
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): URL {
    if (input instanceof Request) return new URL(input.url);
    return new URL(String(input));
}

async function resolveHostAddresses(hostname: string): Promise<LookupAddress[]> {
    const host = hostname.toLowerCase().replace(/^\[(.*)]$/, '$1');
    const literalFamily = isIP(host);
    if (literalFamily === 4 || literalFamily === 6) return [{address: host, family: literalFamily}];
    return new Promise((resolve, reject) => {
        dnsLookup(host, {all: true, verbatim: true}, (error, addresses) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(addresses);
        });
    });
}

type GuardedLookupCallback = (
    error: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
) => void;

function guardedPublicNetworkLookup(hostname: string, options: LookupOptions, callback: GuardedLookupCallback): void {
    dnsLookup(hostname, {...options, all: true, verbatim: true}, (error, addresses) => {
        if (error) {
            callback(error, []);
            return;
        }
        try {
            assertExternalMcpResolvedAddressesAllowed({id: hostname, allowPrivateNetwork: false}, addresses);
        } catch (guardError) {
            callback(guardError instanceof Error ? guardError : new Error(String(guardError)), []);
            return;
        }
        if (options.all) {
            callback(null, addresses);
            return;
        }
        const first = addresses[0];
        callback(null, first.address, first.family);
    });
}

function safeExternalError(error: unknown, secrets: readonly string[] = []): string {
    let message = extractErrorMessage(error);
    for (const secret of secrets) {
        if (secret) message = message.split(secret).join('[REDACTED]');
    }
    return message
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]')
        .replace(/(authorization|token|api[_-]?key|secret)=([^&\s]+)/gi, '$1=[REDACTED]');
}
