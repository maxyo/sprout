import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {InstanceWrapper} from '@nestjs/core/injector/instance-wrapper';
import {MetadataScanner, type DiscoveryService} from '@nestjs/core';
import {z} from 'zod';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import {
    TOOL_METADATA_KEY,
    Tool,
    type ToolMetadata,
} from '../../../src/features/mcp/tools/tool-group';
import {WorkflowRunToolGroup} from '../../../src/features/mcp/tools/groups/workflow-run-tools.group';
import {TeamModulePolicyService} from '../../../src/features/modules';

/**
 * Build an anonymous class instance with a single `@Tool()`-decorated method
 * named `tool`. The registry's MetadataScanner picks up the decorator at
 * registration time, so each test gets a unique group exposing the requested
 * tool name.
 */
function makeGroup(name: string): object {
    class Group {
        @Tool({
            name,
            description: name,
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
        })
        async tool(input: unknown, ctx: McpToolContext): Promise<unknown> {
            void input;
            void ctx;
            return {ok: true};
        }
    }
    return new Group();
}

function makeGroupWithTools(names: readonly string[]): object {
    // Class with a fixed number of slots, each `@Tool()`-decorated. The
    // decorator metadata stores the name we want at decoration time — so we
    // emit a fresh class per call to keep the names isolated.
    const captured = [...names];
    class Group {}
    for (let i = 0; i < captured.length; i++) {
        const toolName = captured[i];
        const methodName = `tool${i}`;
        const descriptor: PropertyDescriptor = {
            value: async function (input: unknown, ctx: McpToolContext): Promise<unknown> {
                void input;
                void ctx;
                return {ok: true};
            },
            writable: true,
            configurable: true,
            enumerable: false,
        };
        Object.defineProperty(Group.prototype, methodName, descriptor);
        Tool({
            name: toolName,
            description: toolName,
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
        })(
            Group.prototype,
            methodName,
            descriptor,
        );
    }
    return new Group();
}

function createDiscoveryStub(groups: object[]): DiscoveryService {
    const wrappers = groups.map((g) => ({instance: g}) as unknown as InstanceWrapper);
    return {
        getProviders: () => wrappers,
    } as unknown as DiscoveryService;
}

const metadataScanner = new MetadataScanner();

void test('ToolRegistry collects tools from every @ToolGroup provider', async () => {
    const groupA = makeGroupWithTools(['a1', 'a2']);
    const groupB = makeGroup('b1');
    const registry = createRegistry([groupA, groupB]);
    await registry.onModuleInit();
    assert.deepEqual(registry.listAllNames().sort(), ['a1', 'a2', 'b1']);
});

void test('ToolRegistry byName resolves a registered tool', async () => {
    const registry = createRegistry([makeGroup('ask_user')]);
    await registry.onModuleInit();
    assert.equal(registry.byName('ask_user')?.name, 'ask_user');
});

void test('ToolRegistry lets the owned Tool schema define empty-value semantics', async () => {
    const inputs: unknown[] = [];
    class Group {
        @Tool({
            name: 'search_records',
            description: 'Search records.',
            input: z.object({value: z.unknown()}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
        })
        async searchRecords(input: unknown): Promise<unknown> {
            inputs.push(input);
            return {ok: true};
        }
    }
    const registry = createRegistry([new Group()]);
    await registry.onModuleInit();
    const tool = registry.byName('search_records');
    assert.ok(tool);
    assert.deepEqual(
        await tool.handler({value: ''}, {} as McpToolContext),
        {ok: true},
    );
    assert.deepEqual(inputs, [{value: ''}]);
});

void test('ToolRegistry byNames rejects unknown configured agent tools', async () => {
    const registry = createRegistry([makeGroup('keep')]);
    await registry.onModuleInit();
    assert.throws(
        () => registry.byNames(['keep', 'no-such-tool']),
        /Configured agent tool "no-such-tool" is not registered/u,
    );
});

void test('ToolRegistry byNames rejects duplicate configured agent tools', async () => {
    const registry = createRegistry([makeGroup('keep')]);
    await registry.onModuleInit();
    assert.throws(
        () => registry.byNames(['keep', 'keep']),
        /Configured agent tool "keep" is declared more than once/u,
    );
});

void test('ToolRegistry keeps workflow tools addressable but rejects them from agent configs', async () => {
    class WorkflowOnlyGroup {
        @Tool({
            name: 'workflow_only',
            description: 'workflow only',
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['workflow'],
        })
        async tool(): Promise<unknown> {
            return {ok: true};
        }
    }
    const registry = createRegistry([new WorkflowOnlyGroup()]);
    await registry.onModuleInit();

    assert.equal(registry.byName('workflow_only')?.name, 'workflow_only');
    assert.throws(
        () => registry.byNames(['workflow_only']),
        /not available on the agent surface/u,
    );
});

void test('ToolRegistry rejects duplicate tool names across groups', async () => {
    const a = makeGroup('shared');
    const b = makeGroupWithTools(['shared', 'unique']);
    const registry = createRegistry([a, b]);
    await assert.rejects(() => registry.onModuleInit(), /Duplicate MCP tool name "shared"/);
});

void test('ToolRegistry discovers @Tool() methods on a group class', async () => {
    class ExampleGroup {
        @Tool({
            name: 'echo',
            description: 'echoes input',
            input: z.object({msg: z.string()}),
            output: z.object({echoed: z.string()}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
            annotations: {readOnlyHint: true},
            visibility: {channels: ['slack'], requiresUserContext: true},
        })
        async echo(input: {msg: string}, ctx: McpToolContext): Promise<unknown> {
            void ctx;
            return {echoed: input.msg};
        }
    }
    const registry = createRegistry([new ExampleGroup()]);
    await registry.onModuleInit();
    const tool = registry.byName('echo');
    assert.ok(tool, 'echo tool must be registered');
    const result = await tool.handler({msg: 'hi'}, {agentName: 'test'});
    assert.deepEqual(result, {echoed: 'hi'});
    assert.deepEqual(tool.visibility, {channels: ['slack'], requiresUserContext: true});
    assert.deepEqual(tool.annotations, {readOnlyHint: true});
});

void test('ToolRegistry rejects incomplete host Tool metadata and invalid handler output', async () => {
    class MissingOutputGroup {
        @Tool({
            name: 'missing_output',
            description: 'missing output',
            input: z.object({}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
        })
        async tool(): Promise<unknown> {
            return {ok: true};
        }
    }
    await assert.rejects(
        createRegistry([new MissingOutputGroup()]).onModuleInit(),
        /requires an inline output schema/u,
    );

    class InvalidOutputGroup {
        @Tool({
            name: 'invalid_output',
            description: 'invalid output',
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
        })
        async tool(): Promise<unknown> {
            return {ok: false};
        }
    }
    const registry = createRegistry([new InvalidOutputGroup()]);
    await registry.onModuleInit();
    await assert.rejects(
        registry.byName('invalid_output')?.handler({}, {agentName: 'test'})
            ?? Promise.reject(new Error('missing tool')),
        /Invalid input/u,
    );

    const completeMetadata = {
        name: 'complete',
        description: 'complete',
        input: z.object({}),
        output: z.object({ok: z.literal(true)}),
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
    } satisfies ToolMetadata;
    for (const [label, metadata, expected] of [
        ['input', {...completeMetadata, name: 'missing_input', input: undefined}, /inline input schema/u],
        ['effect', {...completeMetadata, name: 'missing_effect', effect: undefined}, /explicit effect/u],
        ['idempotency', {...completeMetadata, name: 'missing_idempotency', idempotent: undefined}, /explicit idempotency/u],
        ['surfaces', {...completeMetadata, name: 'missing_surfaces', surfaces: undefined}, /explicit surface/u],
        ['mutation floor', {
            ...completeMetadata,
            name: 'missing_mutation_floor',
            effect: 'mutation' as const,
        }, /explicit approval floor/u],
        ['package resolver', {...completeMetadata, resolveApproval: () => 'none' as const}, /cannot use package resolveApproval/u],
        ['read floor', {
            ...completeMetadata,
            name: 'read_with_floor',
            approvalFloor: 'normal' as const,
        }, /cannot declare an approval floor/u],
    ] as const) {
        await assert.rejects(
            createRegistry([makeRawMetadataGroup(metadata)]).onModuleInit(),
            expected,
            label,
        );
    }
});

void test('ToolRegistry rejects an empty workflow visibility allowlist', async () => {
    const metadata = {
        name: 'empty_workflow_allowlist',
        description: 'empty workflow allowlist',
        input: z.object({}),
        output: z.object({ok: z.literal(true)}),
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: []},
    } satisfies ToolMetadata;

    await assert.rejects(
        createRegistry([makeRawMetadataGroup(metadata)]).onModuleInit(),
        /declares an empty allowedWorkflows policy/u,
    );
});

void test('ToolRegistry canonicalizes plural and legacy singular integration requirements', async () => {
    class IntegrationGroup {
        @Tool({
            name: 'cross_provider',
            description: 'cross provider',
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
            integrationIds: ['jira', 'gitlab'],
        })
        async crossProvider(): Promise<unknown> {
            return {ok: true};
        }

        @Tool({
            name: 'legacy_provider',
            description: 'legacy provider',
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
            requiredIntegration: 'jira',
        })
        async legacyProvider(): Promise<unknown> {
            return {ok: true};
        }
    }
    const registry = createRegistry([new IntegrationGroup()]);

    await registry.onModuleInit();

    assert.deepEqual(registry.byName('cross_provider')?.requiredIntegrations, [
        'gitlab',
        'jira',
    ]);
    assert.equal(registry.byName('cross_provider')?.requiredIntegration, undefined);
    assert.deepEqual(registry.byName('legacy_provider')?.requiredIntegrations, ['jira']);
    assert.equal(registry.byName('legacy_provider')?.requiredIntegration, 'jira');
});

void test('ToolRegistry rejects contradictory singular and plural integration requirements', async () => {
    class ConflictingIntegrationGroup {
        @Tool({
            name: 'conflicting_provider',
            description: 'conflicting provider',
            input: z.object({}),
            output: z.object({ok: z.literal(true)}),
            effect: 'read',
            idempotent: true,
            surfaces: ['agent'],
            requiredIntegration: 'jira',
            integrationIds: ['gitlab'],
        })
        async conflictingProvider(): Promise<unknown> {
            return {ok: true};
        }
    }
    const registry = createRegistry([new ConflictingIntegrationGroup()]);

    await assert.rejects(
        registry.onModuleInit(),
        /requiredIntegration must exactly match its plural integration IDs/u,
    );
});

void test('ToolRegistry classifies every workflow run inspection tool as read-only', async () => {
    const group = new WorkflowRunToolGroup(
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
    );
    const registry = createRegistry([group]);
    await registry.onModuleInit();

    for (const name of [
        'get_workflow_run',
        'list_workflow_run_steps',
        'get_workflow_run_step',
        'list_workflow_run_agent_runs',
        'list_workflow_run_actions',
        'list_workflow_run_tool_calls',
        'get_workflow_run_agent_exchange',
    ]) {
        assert.deepEqual(registry.byName(name)?.annotations, {readOnlyHint: true}, `${name} must remain read-only`);
        assert.deepEqual(
            registry.byName(name)?.visibility,
            {requiresUserContext: true, requiresAdmin: true},
            `${name} must remain hidden from non-admin catalogs`,
        );
    }
    assert.equal(registry.byName('cancel_workflow_run')?.approvalFloor, 'normal');
    assert.deepEqual(registry.byName('cancel_workflow_run')?.annotations, {readOnlyHint: false});
    assert.deepEqual(
        registry.byName('cancel_workflow_run')?.visibility,
        {requiresUserContext: true},
    );
    assert.equal(registry.byName('get_workflow_run_trace'), undefined);
    assert.equal(registry.byName('export_workflow_run_trace'), undefined);
});

void test('ToolRegistry ignores metadata from unsupported SDK namespaces', async () => {
    class UnsupportedGroup {
        async unsupported(input: unknown, ctx: McpToolContext): Promise<unknown> {
            void input;
            void ctx;
            return {ok: true};
        }
    }
    Reflect.defineMetadata(
        Symbol.for('@agent-system/sdk.tool'),
        {name: 'unsupported', description: 'unsupported', input: z.object({})},
        UnsupportedGroup.prototype,
        'unsupported',
    );

    const registry = createRegistry([new UnsupportedGroup()]);
    await registry.onModuleInit();

    assert.equal(registry.byName('unsupported'), undefined);
});

function createRegistry(groups: object[]): ToolRegistryService {
    return new ToolRegistryService(
        createDiscoveryStub(groups),
        metadataScanner,
        new TeamModulePolicyService(),
    );
}

function makeRawMetadataGroup(metadata: ToolMetadata): object {
    class Group {
        async tool(): Promise<unknown> {
            return {ok: true};
        }
    }
    Reflect.defineMetadata(TOOL_METADATA_KEY, metadata, Group.prototype, 'tool');
    return new Group();
}
