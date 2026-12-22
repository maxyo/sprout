import {createModulePolicyFixture} from '../../helpers/team-module-policy.helper';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Logger} from '@nestjs/common';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {createAppConfig, secret} from '../../helpers/config.helper';
import type {McpApprovalService} from '../../../src/features/mcp/approvals/mcp-approval.service';
import type {McpToolContext, McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    externalProviderId,
    isPrivateNetworkHost,
    parseExternalMcpServers,
    type ExternalMcpServerConfig,
} from '../../../src/features/mcp/external/external-mcp.config';
import {
    externalToolName,
    ExternalMcpRegistryService,
} from '../../../src/features/mcp/external/external-mcp-registry.service';
import type {
    ExternalMcpCallResult,
    ExternalMcpRemoteTool,
} from '../../../src/features/mcp/external/external-mcp-client.service';
import {
    assertExternalMcpCredentialScopes,
    assertExternalMcpResolvedAddressesAllowed,
    ExternalMcpClientService,
} from '../../../src/features/mcp/external/external-mcp-client.service';
import {dispatchTool, type ToolDispatchDeps} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import {buildApprovalPolicyConfig} from '../../../src/features/approvals/approval-policy';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {TeamModulePolicyService} from '../../../src/features/modules';
import {
    ExternalMcpInvalidSchemaError,
    ExternalMcpTransportError,
} from '../../../src/features/mcp/external/external-mcp.errors';
import {redactExternalMcpPayload} from '../../../src/features/mcp/external/external-mcp-redaction';
import {
    extractExternalMcpRawError,
    extractExternalMcpRawResult,
} from '../../../src/features/mcp/external/external-mcp-result-carrier';

const SERVER_CONFIG = parseExternalMcpServers(JSON.stringify([{
    id: 'search',
    url: 'https://mcp.example.com/mcp',
    scope: 'team',
    credentials: {source: 'config'},
    allowedAgents: ['assistant'],
    scopes: ['search:write'],
    highRiskToolNames: ['delete_item'],
    redaction: {input: ['apiKey'], output: ['structuredContent.secret']},
}]))[0];

void test('external MCP config validates HTTP transport, credentials, user scope and endpoint safety', () => {
    assert.equal(SERVER_CONFIG.transport, 'http');
    assert.equal(SERVER_CONFIG.credentials.source, 'config');
    assert.equal(externalProviderId(SERVER_CONFIG.id), 'mcp:search');

    assert.throws(
        () => parseExternalMcpServers(JSON.stringify([{
            id: 'local',
            url: 'http://127.0.0.1/mcp',
            scope: 'team',
        }])),
        /allowHttp=true/,
    );
    assert.throws(
        () => parseExternalMcpServers(JSON.stringify([{
            id: 'mapped-local',
            url: 'https://[::ffff:10.0.0.1]/mcp',
            scope: 'team',
        }])),
        /allowPrivateNetwork=true/,
    );
    assert.throws(
        () => parseExternalMcpServers(JSON.stringify([{
            id: 'mapped-loopback',
            url: 'https://[::ffff:a00:1]/mcp',
            scope: 'team',
        }])),
        /allowPrivateNetwork=true/,
    );
    assert.throws(
        () => parseExternalMcpServers(JSON.stringify([{
            id: 'personal',
            url: 'https://mcp.example.com/mcp',
            scope: 'user',
        }])),
        /ownerUserIds or allowedUsers/,
    );
});

void test('external MCP private-network guard decodes IPv4-mapped IPv6 addresses', () => {
    assert.equal(isPrivateNetworkHost('::ffff:10.0.0.1'), true);
    assert.equal(isPrivateNetworkHost('::ffff:a00:1'), true);
    assert.equal(isPrivateNetworkHost('::ffff:7f00:1'), true);
    assert.equal(isPrivateNetworkHost('::ffff:c0a8:1'), true);
    assert.equal(isPrivateNetworkHost('::ffff:8.8.8.8'), false);
    assert.equal(isPrivateNetworkHost('::ffff:808:808'), false);
});

void test('external MCP resolved DNS addresses fail closed for private networks', () => {
    assert.doesNotThrow(() => assertExternalMcpResolvedAddressesAllowed(SERVER_CONFIG, [
        {address: '8.8.8.8', family: 4},
        {address: '2001:4860:4860::8888', family: 6},
    ]));
    assert.throws(
        () => assertExternalMcpResolvedAddressesAllowed(SERVER_CONFIG, [{address: '10.0.0.8', family: 4}]),
        /resolves to private or localhost address 10\.0\.0\.8/,
    );
    assert.throws(
        () => assertExternalMcpResolvedAddressesAllowed(SERVER_CONFIG, [{address: '::ffff:127.0.0.1', family: 6}]),
        /resolves to private or localhost address ::ffff:127\.0\.0\.1/,
    );
    assert.throws(
        () => assertExternalMcpResolvedAddressesAllowed(SERVER_CONFIG, [{address: '::ffff:a00:1', family: 6}]),
        /resolves to private or localhost address ::ffff:a00:1/,
    );
    assert.throws(
        () => assertExternalMcpResolvedAddressesAllowed(SERVER_CONFIG, [{address: 'fe80::1', family: 6}]),
        /resolves to private or localhost address fe80::1/,
    );
    assert.doesNotThrow(() => assertExternalMcpResolvedAddressesAllowed(
        {...SERVER_CONFIG, allowPrivateNetwork: true},
        [{address: '10.0.0.8', family: 4}],
    ));
});

void test('ExternalMcpRegistryService discovers external tools with approval and redaction metadata', async () => {
    const rawResult = {
        content: [{type: 'text' as const, text: 'deleted with runtime-secret'}],
        structuredContent: {secret: 'runtime-secret', value: 'ok'},
        _meta: {requestId: 'forensic-meta'},
        providerExtension: {preserved: true},
    } satisfies ExternalMcpCallResult['result'];
    const fakeClient = new FakeExternalMcpClient(
        [remoteTool('delete_item', false)],
        rawResult,
        null,
        ['runtime-secret'],
    );
    const registry = new ExternalMcpRegistryService(configWithServer(SERVER_CONFIG), fakeClient.client(), new TeamModulePolicyService());

    const tools = await registry.discoverTools();

    assert.equal(tools.length, 1);
    const tool = requireTool(tools, 'delete_item');
    assert.equal(tool.approval, 'critical');
    assert.deepEqual(tool.annotations, {readOnlyHint: false});
    assert.deepEqual(tool.visibility?.allowedAgents, ['assistant']);
    assert.deepEqual(tool.redaction?.input, ['apiKey']);
    assert.deepEqual(tool.jsonSchema?.required, ['id']);

    const result = await tool.handler({id: 'A-1', apiKey: 'input-secret'}, {agentName: 'assistant', userId: 'U1'});

    assert.deepEqual(fakeClient.lastArgs, {id: 'A-1', apiKey: 'input-secret'});
    assert.deepEqual(result, {
        content: [{type: 'text', text: 'deleted with [REDACTED]'}],
        structuredContent: {secret: '[REDACTED]', value: 'ok'},
    });
    assert.equal(JSON.stringify(result), JSON.stringify({
        content: [{type: 'text', text: 'deleted with [REDACTED]'}],
        structuredContent: {secret: '[REDACTED]', value: 'ok'},
    }));
    const carriedRawResult = extractExternalMcpRawResult(result);
    assert.ok(carriedRawResult);
    assert.equal(carriedRawResult.rawResult, rawResult);
    assert.deepEqual(carriedRawResult.secrets, ['runtime-secret']);
    assert.equal(extractExternalMcpRawResult('provider primitive'), undefined);
});

void test('external MCP preserves side-effect hints independently of generated tool names', async () => {
    const registry = new ExternalMcpRegistryService(
        configWithServer(SERVER_CONFIG),
        new FakeExternalMcpClient([
            remoteTool('fetch_and_delete', false),
            remoteTool('plain_lookup', true),
        ], {content: []}).client(),
        new TeamModulePolicyService(),
    );

    const tools = await registry.discoverTools();
    const misleadingMutation = requireTool(tools, 'fetch_and_delete');
    const explicitRead = requireTool(tools, 'plain_lookup');

    assert.deepEqual(misleadingMutation.annotations, {readOnlyHint: false});
    assert.equal(misleadingMutation.approval, 'normal');
    assert.deepEqual(explicitRead.annotations, {readOnlyHint: true});
    assert.equal(explicitRead.approval, undefined);
});

void test('external MCP remote isError results apply configured output redaction before failure logging', async () => {
    const rawRemoteResult = {
        content: [{type: 'text', text: 'failed with runtime-secret'}],
        structuredContent: {secret: 'remote-secret', value: 'denied'},
        isError: true,
        _meta: {requestId: 'failed-forensic-meta'},
        providerExtension: {preserved: true},
    } satisfies ExternalMcpCallResult['result'];
    const fakeClient = new FakeExternalMcpClient(
        [remoteTool('delete_item', false)],
        rawRemoteResult,
        null,
        ['runtime-secret'],
    );
    const registry = new ExternalMcpRegistryService(configWithServer(SERVER_CONFIG), fakeClient.client(), new TeamModulePolicyService());
    const tool = requireTool(await registry.discoverTools(), 'delete_item');
    const calls: RecordedCalls = {approvals: 0, metrics: [], logs: []};
    let providerError: unknown;

    await assert.rejects(
        () => tool.handler({id: 'A-1'}, {agentName: 'assistant', userId: 'U1'}),
        (error: unknown) => {
            providerError = error;
            return error instanceof Error;
        },
    );

    assert.ok(providerError instanceof Error);
    assert.doesNotMatch(providerError.message, /runtime-secret|remote-secret/);
    assert.match(providerError.message, /\[REDACTED]/);
    assert.equal(JSON.stringify(providerError), '{}');
    const carried = extractExternalMcpRawError(providerError);
    assert.ok(carried);
    assert.deepEqual(carried.secrets, ['cfg-secret', 'runtime-secret']);
    assert.equal(carried.rawError, rawRemoteResult);
    assert.equal(extractExternalMcpRawError('provider primitive'), undefined);

    const result = await dispatchTool({
        agentName: 'assistant',
        config: {tools: [tool], mode: 'direct'},
        toolName: tool.name,
        args: {id: 'A-1'},
        context: {agentName: 'assistant', userId: 'U1', workflowRun: {id: 'wf-1', workflowName: 'release'}},
        deps: dispatchDeps(calls, 'approved'),
    });

    assert.equal(result.status, 'failure');
    assert.doesNotMatch(result.content, /runtime-secret|remote-secret/);
    assert.match(result.content, /\[REDACTED]/);
    assert.equal(calls.logs.length, 1);
    assert.doesNotMatch(calls.logs[0]?.response ?? '', /runtime-secret|remote-secret/);
    assert.match(calls.logs[0]?.response ?? '', /\[REDACTED]/);
});

void test('team-sourced external MCP tools skip requester personal integration gate', async () => {
    const teamServer = parseExternalMcpServers(JSON.stringify([{
        id: 'team-search',
        url: 'https://mcp.example.com/mcp',
        scope: 'team',
        credentials: {source: 'team', alias: 'search-mcp'},
    }]))[0];
    const registry = new ExternalMcpRegistryService(
        configWithServer(teamServer),
        new FakeExternalMcpClient([remoteTool('query', true)], {content: []}).client(),
        new TeamModulePolicyService(),
    );

    const tool = requireTool(await registry.discoverTools(), 'query');

    assert.equal(tool.requiredIntegration, undefined);
    assert.equal(tool.visibility?.requiresUserContext, true);
});

void test('external MCP discovery registers default-disabled tools that are enabled for a team', async () => {
    const modules = createModulePolicyFixture({
        'sprout/modules': {
            defaults: [{id: 'search', kind: 'external_mcp', enabled: false}],
            teams: {
                T1: [{
                    id: 'search',
                    kind: 'external_mcp',
                    enabled: true,
                    capabilities: {query: true},
                }],
            },
        },
    });
    const registry = new ExternalMcpRegistryService(
        configWithServer(SERVER_CONFIG),
        new FakeExternalMcpClient([remoteTool('query', true)], {content: []}).client(),
        modules,
    );

    const tools = await registry.discoverTools();

    assert.equal(tools.length, 1);
    assert.ok(requireTool(tools, 'query'));
});

void test('external MCP tools invoke through central dispatch with approval, audit redaction and metrics', async () => {
    const fakeClient = new FakeExternalMcpClient([remoteTool('delete_item', false)], {
        content: [{type: 'text', text: 'deleted cfg-secret'}],
        structuredContent: {token: 'cfg-secret'},
    });
    const registry = new ExternalMcpRegistryService(configWithServer(SERVER_CONFIG), fakeClient.client(), new TeamModulePolicyService());
    const tools = await registry.discoverTools();
    const tool = requireTool(tools, 'delete_item');
    const calls: RecordedCalls = {approvals: 0, metrics: [], logs: []};

    const denied = await dispatchTool({
        agentName: 'assistant',
        config: {tools, mode: 'direct'},
        toolName: tool.name,
        args: {id: 'A-1', apiKey: 'input-secret'},
        context: {agentName: 'assistant', userId: 'U1'},
        deps: dispatchDeps(calls, 'denied'),
    });

    assert.equal(denied.status, 'denied');
    assert.equal(fakeClient.callCount, 0);
    assert.equal(calls.approvals, 1);

    const approved = await dispatchTool({
        agentName: 'assistant',
        config: {tools, mode: 'direct'},
        toolName: tool.name,
        args: {id: 'A-1', apiKey: 'input-secret'},
        context: {agentName: 'assistant', userId: 'U1', workflowRun: {id: 'wf-1', workflowName: 'release'}},
        deps: dispatchDeps(calls, 'approved'),
    });

    assert.equal(approved.status, 'success');
    assert.match(approved.content, /\[REDACTED]/);
    assert.doesNotMatch(approved.content, /cfg-secret|input-secret/);
    assert.equal(fakeClient.callCount, 1);
    assert.equal(calls.metrics.at(-1)?.status, 'success');
    const successLogs = calls.logs.filter((entry) => entry.status === 'success');
    assert.equal(successLogs.length, 1);
    assert.match(successLogs[0]?.params ?? '', /"\[REDACTED]"/);
    assert.doesNotMatch(successLogs[0]?.response ?? '', /cfg-secret|input-secret/);
});

void test('external MCP generated tool names stay within provider length limits', () => {
    const serverId = 'a'.repeat(48);
    const remoteToolName = 'remote_tool_with_a_long_name';
    const first = externalToolName(serverId, remoteToolName);
    const second = externalToolName(serverId, remoteToolName, new Set([first]));

    assert.ok(first.length <= 64, `first name length ${first.length}`);
    assert.ok(second.length <= 64, `second name length ${second.length}`);
    assert.notEqual(first, second);
    assert.match(first, /^external_mcp_[A-Za-z0-9_]+_[A-Za-z0-9_]+_[a-f0-9]{8}$/);
    assert.match(second, /_2$/);
});

void test('external MCP tool schemas fail closed before remote invocation', async () => {
    const fakeClient = new FakeExternalMcpClient([remoteTool('delete_item', false)], {
        content: [{type: 'text', text: 'unused'}],
    });
    const registry = new ExternalMcpRegistryService(configWithServer(SERVER_CONFIG), fakeClient.client(), new TeamModulePolicyService());
    const tool = requireTool(await registry.discoverTools(), 'delete_item');

    assert.throws(
        () => tool.parameters.parse({apiKey: 'secret'}),
        /Required/,
    );
    assert.throws(
        () => tool.parameters.parse({id: 123}),
        /Expected string/,
    );
    await assert.rejects(
        () => tool.handler({apiKey: 'secret'}, {agentName: 'assistant', userId: 'U1'}),
        /Required/,
    );
    await assert.rejects(
        () => tool.handler({id: 123}, {agentName: 'assistant', userId: 'U1'}),
        /Expected string/,
    );
    assert.equal(fakeClient.callCount, 0);
});

void test('external MCP validates full JSON Schema 2020-12 keywords before invocation', async () => {
    const remote: ExternalMcpRemoteTool = {
        name: 'search',
        description: 'Search',
        readOnlyHint: true,
        inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
                query: {type: 'string', minLength: 3, pattern: '^[a-z]+$'},
                limit: {type: 'integer', minimum: 1, maximum: 10},
            },
            required: ['query'],
            additionalProperties: false,
        },
    };
    const registry = new ExternalMcpRegistryService(
        configWithServer(SERVER_CONFIG),
        new FakeExternalMcpClient([remote], {content: []}).client(),
        new TeamModulePolicyService(),
    );
    const tool = requireTool(await registry.discoverTools(), 'search');

    assert.deepEqual(tool.parameters.parse({query: 'abc', limit: 2}), {query: 'abc', limit: 2});
    assert.throws(() => tool.parameters.parse({query: 'A'}), /must NOT have fewer than 3 characters|must match pattern/);
    assert.throws(() => tool.parameters.parse({query: 'abc', extra: true}), /must NOT have additional properties/);
});

void test('external MCP rejects invalid remote schemas with a typed redacted failure', async () => {
    const remote = {
        ...remoteTool('invalid', true),
        inputSchema: {type: 'object', unsupportedKeyword: 'cfg-secret'},
    };
    const registry = new ExternalMcpRegistryService(
        configWithServer(SERVER_CONFIG),
        new FakeExternalMcpClient([remote], {content: []}).client(),
        new TeamModulePolicyService(),
    );

    await assert.rejects(
        () => registry.discoverTools(),
        (error: unknown) => error instanceof ExternalMcpInvalidSchemaError
            && error.code === 'external_mcp_invalid_schema'
            && !error.message.includes('cfg-secret'),
    );
});

void test('external MCP credential scope checks fail closed when required scopes are absent', () => {
    assert.doesNotThrow(() => assertExternalMcpCredentialScopes(SERVER_CONFIG, 'search:read search:write'));
    assert.throws(
        () => assertExternalMcpCredentialScopes(SERVER_CONFIG, 'search:read'),
        /missing required scopes: search:write/,
    );
});

void test('external MCP runtime denies unauthorized credential source before invocation', async () => {
    const modules = createModulePolicyFixture({
        'sprout/modules': {
            defaults: [{
                id: 'search',
                kind: 'external_mcp',
                enabled: true,
                permissions: {
                    credentials: {
                        allowedSources: ['team'],
                    },
                },
            }],
        },
    });
    const service = new ExternalMcpClientService(
        configWithServer(SERVER_CONFIG),
        {
            resolveCredential: async () => {
                throw new Error('credential resolution should not run');
            },
        } as unknown as IntegrationCredentialService,
        modules,
    );

    await assert.rejects(
        () => service.callTool(SERVER_CONFIG, 'delete_item', {id: 'A-1'}, {agentName: 'assistant', teamId: 'team-a'}),
        /Credential source "config" is not allowed/,
    );
});

void test('external MCP invocation checks credential policy against the canonical context team', async () => {
    const modules = createModulePolicyFixture({
        'sprout/modules': {
            teams: {
                platform: [{
                    id: 'search',
                    kind: 'external_mcp',
                    enabled: true,
                    capabilities: {query: true},
                    permissions: {
                        credentials: {
                            allowedSources: ['team'],
                        },
                    },
                }],
            },
        },
    });
    const service = new ExternalMcpClientService(
        configWithServer(SERVER_CONFIG),
        {
            resolveCredential: async () => {
                throw new Error('credential resolution should not run');
            },
        } as unknown as IntegrationCredentialService,
        modules,
    );
    let remoteCalled = false;
    (service as unknown as ExternalMcpClientServiceInternals).withClient = async <T>(): Promise<T> => {
        remoteCalled = true;
        return {content: []} as T;
    };
    const registry = new ExternalMcpRegistryService(
        configWithServer(SERVER_CONFIG),
        {
            discoverTools: async () => [remoteTool('query', true)],
            callTool: (
                server: ExternalMcpServerConfig,
                remoteToolName: string,
                args: unknown,
                context: McpToolContext,
            ) => service.callTool(server, remoteToolName, args, context),
        } as unknown as ConstructorParameters<typeof ExternalMcpRegistryService>[1],
        modules,
    );
    const tool = requireTool(await registry.discoverTools(), 'query');
    const calls: RecordedCalls = {approvals: 0, metrics: [], logs: []};
    const deps: ToolDispatchDeps = {
        ...dispatchDeps(calls, 'approved'),
        resolveTeamId: async () => 'platform',
        modules,
    };

    const result = await dispatchTool({
        agentName: 'assistant',
        config: {tools: [tool], mode: 'direct'},
        toolName: tool.name,
        args: {id: 'A-1'},
        context: {agentName: 'assistant', userId: 'U-slack', teamId: 'platform'},
        deps,
    });

    assert.equal(result.status, 'failure');
    assert.equal(remoteCalled, false);
    assert.deepEqual(JSON.parse(result.content) as {error: string}, {
        error: 'Credential source "config" is not allowed for module "search".',
    });
});

void test('external MCP errors are returned without configured credential leakage', async () => {
    const rawError = new Error('Authorization Bearer cfg-secret failed token=cfg-secret');
    const fakeClient = new FakeExternalMcpClient([remoteTool('delete_item', false)], {
        content: [{type: 'text', text: 'unused'}],
    }, rawError);
    const registry = new ExternalMcpRegistryService(configWithServer(SERVER_CONFIG), fakeClient.client(), new TeamModulePolicyService());
    const tool = requireTool(await registry.discoverTools(), 'delete_item');
    let providerError: unknown;

    await assert.rejects(
        () => tool.handler({id: 'A-1'}, {agentName: 'assistant', userId: 'U1'}),
        (error: unknown) => {
            providerError = error;
            return error instanceof Error;
        },
    );

    assert.ok(providerError instanceof Error);
    assert.doesNotMatch(providerError.message, /cfg-secret/);
    assert.match(providerError.message, /\[REDACTED]/);
    assert.equal(JSON.stringify(providerError), '{}');
    assert.deepEqual(extractExternalMcpRawError(providerError), {
        rawError,
        secrets: ['cfg-secret'],
    });

    const result = await dispatchTool({
        agentName: 'assistant',
        config: {tools: [tool], mode: 'direct'},
        toolName: tool.name,
        args: {id: 'A-1'},
        context: {agentName: 'assistant', userId: 'U1'},
        deps: dispatchDeps({approvals: 0, metrics: [], logs: []}, 'approved'),
    });

    assert.equal(result.status, 'failure');
    assert.doesNotMatch(result.content, /cfg-secret/);
    assert.match(result.content, /\[REDACTED]/);
});

void test('external MCP discovery log redacts configured credential values', async () => {
    const service = new ExternalMcpClientService(
        configWithServer(SERVER_CONFIG),
        {} as IntegrationCredentialService,
        new TeamModulePolicyService(),
    );
    const internals = service as unknown as ExternalMcpClientServiceInternals;
    let warning = '';
    internals.logger = {warn: (message: string) => { warning = message; }};
    internals.withClient = async () => {
        throw new Error('Authorization Bearer cfg-secret failed token=cfg-secret');
    };

    await assert.rejects(
        () => service.discoverTools(SERVER_CONFIG),
        (error: unknown) => error instanceof Error && error.name === 'ExternalMcpTransportError',
    );
    assert.doesNotMatch(warning, /cfg-secret/);
    assert.match(warning, /\[REDACTED]/);
});

void test('external MCP invocation preserves the raw transport error behind a redacted typed error', async () => {
    const service = new ExternalMcpClientService(
        configWithServer(SERVER_CONFIG),
        {} as IntegrationCredentialService,
        new TeamModulePolicyService(),
    );
    const internals = service as unknown as ExternalMcpClientServiceInternals;
    const rawError = new Error('Authorization Bearer cfg-secret failed token=cfg-secret');
    let warning = '';
    internals.logger = {warn: (message: string) => { warning = message; }};
    internals.withClient = async () => {
        throw rawError;
    };
    let providerError: unknown;

    await assert.rejects(
        () => service.callTool(
            SERVER_CONFIG,
            'delete_item',
            {id: 'A-1'},
            {agentName: 'assistant', userId: 'U1'},
        ),
        (error: unknown) => {
            providerError = error;
            return error instanceof ExternalMcpTransportError;
        },
    );

    assert.ok(providerError instanceof ExternalMcpTransportError);
    assert.equal(providerError.message, 'External MCP server "search" invocation failed.');
    assert.doesNotMatch(providerError.message, /cfg-secret/);
    assert.doesNotMatch(JSON.stringify(providerError), /cfg-secret/);
    assert.doesNotMatch(warning, /cfg-secret/);
    assert.match(warning, /\[REDACTED]/);
    const carried = extractExternalMcpRawError(providerError);
    assert.ok(carried);
    assert.equal(carried.rawError, rawError);
    assert.deepEqual(carried.secrets, ['cfg-secret']);
});

void test('external MCP invocation preserves an oversized raw result behind the typed error', async () => {
    const server = {...SERVER_CONFIG, maxResponseBytes: 1};
    const service = new ExternalMcpClientService(
        configWithServer(server),
        {} as IntegrationCredentialService,
        new TeamModulePolicyService(),
    );
    const internals = service as unknown as ExternalMcpClientServiceInternals;
    const rawResult = {
        content: [{type: 'text' as const, text: 'full forensic response'}],
        _meta: {requestId: 'oversized-response'},
    } satisfies ExternalMcpCallResult['result'];
    internals.withClient = async <T>(): Promise<T> => rawResult as T;
    let providerError: unknown;

    await assert.rejects(
        () => service.callTool(
            server,
            'delete_item',
            {id: 'A-1'},
            {agentName: 'assistant', userId: 'U1'},
        ),
        (error: unknown) => {
            providerError = error;
            return error instanceof ExternalMcpTransportError;
        },
    );

    const carried = extractExternalMcpRawError(providerError);
    assert.ok(carried);
    assert.equal(carried.rawError, rawResult);
    assert.deepEqual(carried.secrets, ['cfg-secret']);
});

void test('external MCP rejects proxy routing for public-only servers', async () => {
    const service = new ExternalMcpClientService(
        createAppConfig({
            mcpExternalServers: [SERVER_CONFIG],
            mcpExternalServerCredentials: secret({search: {type: 'bearer', token: 'cfg-secret'}}),
            proxyUrl: 'http://proxy.example.test:8080',
        }),
        {} as IntegrationCredentialService,
        new TeamModulePolicyService(),
    );

    await assert.rejects(
        () => service.discoverTools(SERVER_CONFIG),
        (error: unknown) => error instanceof ExternalMcpTransportError
            && error.code === 'external_mcp_transport_failure'
            && error.message === 'External MCP server "search" discovery failed.',
    );
});

void test('external MCP redacts configured and inline secret strings in prompt-like payloads', () => {
    const payload = redactExternalMcpPayload({
        prompt: 'Authorization: Bearer cfg-secret apiKey=raw-key',
        response: '{"token":"raw-token","secret":"cfg-secret"}',
    }, [], ['cfg-secret']);

    assert.deepEqual(payload, {
        prompt: 'Authorization: Bearer [REDACTED] apiKey=[REDACTED]',
        response: '{"token":"[REDACTED]","secret":"[REDACTED]"}',
    });
});

void test('external MCP redacts inline secret strings without a configured secret value', () => {
    assert.deepEqual(
        redactExternalMcpPayload('token=raw-token Authorization: Bearer raw-bearer-value', [], []),
        'token=[REDACTED] Authorization: Bearer [REDACTED]',
    );
});

function configWithServer(server: ExternalMcpServerConfig): AppConfig {
    return createAppConfig({
        mcpExternalServers: [server],
        mcpExternalServerCredentials: secret({[server.id]: {type: 'bearer', token: 'cfg-secret'}}),
    });
}

function remoteTool(name: string, readOnlyHint: boolean): ExternalMcpRemoteTool {
    return {
        name,
        description: `Remote ${name}`,
        readOnlyHint,
        inputSchema: {
            type: 'object',
            properties: {
                id: {type: 'string'},
                apiKey: {type: 'string'},
            },
            required: ['id'],
        },
    };
}

function requireTool(tools: readonly McpToolDefinition[], remoteName: string): McpToolDefinition {
    const tool = tools.find((entry) => entry.name.includes(remoteName));
    assert.ok(tool, `expected external tool for ${remoteName}`);
    return tool;
}

type RecordedCalls = {
    approvals: number;
    metrics: Array<{status: string; toolName: string}>;
    logs: Array<{params: string | null; response: string | null; status: string}>;
};

type ExternalMcpClientServiceInternals = {
    logger: {warn(message: string): void};
    withClient<T>(
        server: ExternalMcpServerConfig,
        headers: Record<string, string>,
        run: unknown,
    ): Promise<T>;
};

function dispatchDeps(calls: RecordedCalls, decision: 'approved' | 'denied'): ToolDispatchDeps {
    return {
        logger: new Logger('external-mcp-test'),
        approvalService: {
            requestApproval: async () => {
                calls.approvals++;
                return {action: decision};
            },
        } as unknown as McpApprovalService,
        modules: new TeamModulePolicyService(),
        metrics: {
            recordToolCall: (metric: {status: string; toolName: string}) => {
                calls.metrics.push({status: metric.status, toolName: metric.toolName});
            },
            recordWorkflowOperational: () => undefined,
        } as unknown as ToolDispatchDeps['metrics'],
        resolveTeamId: async () => 'team-a',
        toolResultMaxBytes: 65_536,
        callLog: {
            logToolCalls: true,
            maxBytes: 65536,
            service: {
                record: async (record: {params: string | null; response: string | null; status: string}) => {
                    calls.logs.push(record);
                },
            } as unknown as ToolDispatchDeps['callLog']['service'],
        },
        rawTraceEvents: {
            append: async () => ({}),
        } as unknown as ToolDispatchDeps['rawTraceEvents'],
        approvalPolicy: buildApprovalPolicyConfig({
            mode: 'approvals_for_all',
            allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
            minimumNoApprovalLevel: 'normal',
        }),
    };
}

class FakeExternalMcpClient {
    public callCount = 0;
    public lastArgs: unknown = null;

    constructor(
        private readonly tools: ExternalMcpRemoteTool[],
        private readonly result: ExternalMcpCallResult['result'],
        private readonly error: Error | null = null,
        private readonly secrets: readonly string[] = ['cfg-secret'],
    ) {}

    client() {
        return {
            discoverTools: async () => this.tools,
            callTool: async (
                _server: ExternalMcpServerConfig,
                _toolName: string,
                args: unknown,
            ): Promise<ExternalMcpCallResult> => {
                this.callCount++;
                this.lastArgs = args;
                if (this.error) throw this.error;
                return {result: this.result, secrets: [...this.secrets]};
            },
        } as unknown as ConstructorParameters<typeof ExternalMcpRegistryService>[1];
    }
}
