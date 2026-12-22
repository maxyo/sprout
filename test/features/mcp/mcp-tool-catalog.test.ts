import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import type {
    McpToolContext,
    McpToolDefinition,
    McpToolPolicy,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {McpToolCatalogService} from '../../../src/features/mcp/server/mcp-tool-catalog.service';
import type {McpServerService} from '../../../src/features/mcp/server/mcp-server.service';
import {DelegateRunInputSchema} from '../../../src/features/mcp/tools/groups/subagent-tools.group';

const TOOL_CONTEXT: McpToolContext = {agentName: 'assistant'};

void test('McpToolCatalogService adds empty properties to object schemas without fields', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([
        {
            name: 'list_my_integrations',
            description: 'List user integrations',
            parameters: z.object({}),
            handler: async () => [],
        },
    ]));

    const openAiTools = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const anthropicTools = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    assert.deepEqual(openAiTools[0]?.parameters.properties, {});
    assert.deepEqual(anthropicTools[0]?.input_schema.properties, {});
});

void test('McpToolCatalogService adds model-visible descriptions to owned Tool inputs', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'search_records',
        description: 'Search records',
        parameters: z.object({sourceBranch: z.string().optional()}),
        handler: async () => ({success: true}),
    }]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const properties = record(openAiTool?.parameters.properties);
    assert.equal(
        record(properties.sourceBranch).description,
        'Source branch. Omit when it is not needed.',
    );
});

void test('McpToolCatalogService exports delegate_run schema for MCP clients', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([
        {
            name: 'delegate_run',
            description: 'Run a specialized agent',
            parameters: DelegateRunInputSchema,
            handler: async () => ({success: true}),
        },
    ]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    assert.equal(openAiTool?.parameters.type, 'object');
    const properties = openAiTool?.parameters.properties;
    if (!isRecord(properties)) throw new Error('expected delegate_run schema properties');
    assert.equal('cwd' in properties, false);
    assert.equal('mounts' in properties, false);
    assert.ok('sessionId' in properties);
    assert.equal('repository' in properties, false);
    assert.equal(anthropicTool?.input_schema.type, 'object');
});

void test('McpToolCatalogService uses tool JSON Schema override for external MCP tools', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([
        {
            name: 'external_mcp_search_query_abcd1234',
            description: 'External query',
            parameters: z.object({}),
            jsonSchema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        format: 'email',
                        pattern: '^qa@example\\.com$',
                    },
                },
                required: ['query'],
            },
            handler: async () => ({success: true}),
        },
    ]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    assert.deepEqual(openAiTool?.parameters.required, ['query']);
    assert.deepEqual(anthropicTool?.input_schema.required, ['query']);
    assert.equal('$schema' in record(openAiTool?.parameters), false);
    assert.equal('$schema' in record(anthropicTool?.input_schema), false);
    const openAiQuery = record(record(openAiTool?.parameters).properties).query;
    const anthropicQuery = record(record(anthropicTool?.input_schema).properties).query;
    assert.equal(record(openAiQuery).pattern, '^qa@example\\.com$');
    assert.equal(record(anthropicQuery).pattern, '^qa@example\\.com$');
});

void test('McpToolCatalogService treats Zod defaults as optional provider inputs', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'search_with_defaults',
        description: 'Exercise input-side schema generation',
        parameters: z.object({
            query: z.string(),
            limit: z.int().positive().default(20),
        }),
        handler: async () => ({success: true}),
    }]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    for (const schema of [openAiTool?.parameters, anthropicTool?.input_schema]) {
        const root = record(schema);
        assert.deepEqual(root.required, ['query']);
        assert.equal('limit' in record(root.properties), true);
    }
});

void test('McpToolCatalogService exports discriminated object unions for direct providers', async () => {
    const pullRequest = z.object({
        projectId: z.string(),
        pullRequestNumber: z.number().int().positive(),
    });
    const parameters = z.discriminatedUnion('mode', [
        pullRequest.extend({mode: z.literal('direct')}).strict(),
        pullRequest.extend({
            mode: z.literal('reviewed'),
            expectedHeadSha: z.string(),
        }).strict(),
    ]);
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'approve_merge_request',
        description: 'Approve a merge request',
        parameters,
        handler: async () => ({status: 'applied'}),
    }]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    for (const schema of [openAiTool?.parameters, anthropicTool?.input_schema]) {
        const root = record(schema);
        assert.equal(root.type, 'object');
        assert.deepEqual(root.properties, {});
        assert.equal(Array.isArray(root.oneOf), true);
        const branches = root.oneOf as unknown[];
        assert.equal(branches.length, 2);
        assert.equal(record(branches[0]).type, 'object');
        assert.deepEqual(record(branches[1]).required, [
            'projectId',
            'pullRequestNumber',
            'mode',
            'expectedHeadSha',
        ]);
    }
    assert.equal(parameters.safeParse({
        projectId: 'group/project',
        pullRequestNumber: 42,
        mode: 'reviewed',
    }).success, false);
});

void test('McpToolCatalogService removes dialect metadata without weakening constraints', async () => {
    const parameters = z.object({
        runAt: z.iso.datetime(),
        id: z.uuid(),
        email: z.email(),
        code: z.string().regex(/^QA-[0-9]+$/u),
    });
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'compact_schema',
        description: 'Exercise provider schema compaction',
        parameters,
        handler: async () => ({success: true}),
    }]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    for (const schema of [openAiTool?.parameters, anthropicTool?.input_schema]) {
        assert.equal('$schema' in record(schema), false);
        const properties = record(record(schema).properties);
        for (const field of ['runAt', 'id', 'email']) {
            assert.equal(typeof record(properties[field]).format, 'string');
            assert.equal(typeof record(properties[field]).pattern, 'string');
        }
        assert.equal(record(properties.code).pattern, '^QA-[0-9]+$');
    }
    assert.equal(parameters.safeParse({
        runAt: 'not-a-date',
        id: 'not-a-uuid',
        email: 'not-an-email',
        code: 'wrong',
    }).success, false);
});

void test('McpToolCatalogService projects configured argument policies into provider schemas', async () => {
    const tool = {
        name: 'search_dashboards',
        description: 'Search dashboards',
        parameters: z.object({
            query: z.string().optional(),
            dashboardUIDs: z.array(z.string()).optional(),
            filter: z.object({
                projectId: z.string().optional(),
                userId: z.string().optional(),
            }).optional(),
        }),
        handler: async () => [],
    } satisfies McpToolDefinition;
    const policies: McpToolPolicy[] = [{
        name: tool.name,
        args: {
            query: {const: 'Checkout Overview'},
            dashboardUIDs: {forbidden: true},
            'filter.projectId': {regex: '^PRJ-[0-9]+$'},
            'filter.userId': {forbidden: true},
        },
    }];
    const service = new McpToolCatalogService(createMcpServerStub([tool], policies));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    for (const schema of [openAiTool?.parameters, anthropicTool?.input_schema]) {
        const root = record(schema);
        const properties = record(root.properties);
        assert.deepEqual(root.required, ['query', 'filter']);
        assert.equal('dashboardUIDs' in properties, false);
        assert.equal(record(properties.query).const, 'Checkout Overview');
        const filter = record(properties.filter);
        const filterProperties = record(filter.properties);
        assert.deepEqual(filter.required, ['projectId']);
        assert.equal('projectId' in filterProperties, true);
        assert.equal('userId' in filterProperties, false);
    }
    assert.equal(tool.parameters.safeParse({query: 'Checkout Overview'}).success, true);
});

void test('McpToolCatalogService leaves context-relative policy constants runtime-authoritative', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'search_user_records',
        description: 'Search user records',
        parameters: z.object({
            filter: z.object({userId: z.string().optional()}).optional(),
        }),
        handler: async () => [],
    }], [{
        name: 'search_user_records',
        args: {'filter.userId': {const: '${userId}'}},
    }]));

    const [openAiTool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const [anthropicTool] = await service.getToolSpecsForAnthropic('assistant', TOOL_CONTEXT);

    for (const schema of [openAiTool?.parameters, anthropicTool?.input_schema]) {
        const root = record(schema);
        assert.deepEqual(root.required, ['filter']);
        const filter = record(record(root.properties).filter);
        assert.deepEqual(filter.required, ['userId']);
        assert.equal('const' in record(record(filter.properties).userId), false);
    }
});

void test('McpToolCatalogService ignores unknown and unsatisfiable policy paths', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'guarded_search',
        description: 'Exercise conservative policy projection',
        parameters: z.object({}),
        jsonSchema: {
            type: 'object',
            properties: {
                query: {type: 'string'},
                impossible: false,
            },
            additionalProperties: false,
        },
        handler: async () => ({success: true}),
    }], [{
        name: 'guarded_search',
        args: {
            query: {required: true},
            missing: {required: true},
            impossible: {required: true},
        },
    }]));

    const [tool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const schema = record(tool?.parameters);

    assert.deepEqual(schema.required, ['query']);
    assert.equal('missing' in record(schema.properties), false);
    assert.equal(record(schema.properties).impossible, false);
});

void test('McpToolCatalogService leaves nested union and reference policies runtime-authoritative', async () => {
    const service = new McpToolCatalogService(createMcpServerStub([{
        name: 'complex_search',
        description: 'Exercise unsupported nested schema paths',
        parameters: z.object({}),
        jsonSchema: {
            type: 'object',
            properties: {
                choice: {
                    type: 'object',
                    properties: {projectId: {type: 'string'}},
                    anyOf: [
                        {required: ['projectId']},
                        {properties: {projectId: {type: 'null'}}},
                    ],
                },
                referenced: {
                    $ref: '#/$defs/filter',
                    type: 'object',
                    properties: {projectId: {type: 'string'}},
                },
            },
            $defs: {
                filter: {
                    type: 'object',
                    properties: {projectId: {type: 'string'}},
                },
            },
        },
        handler: async () => ({success: true}),
    }], [{
        name: 'complex_search',
        args: {
            'choice.projectId': {required: true},
            'referenced.projectId': {required: true},
        },
    }]));

    const [tool] = await service.getToolSpecsForOpenAI('assistant', TOOL_CONTEXT);
    const schema = record(tool?.parameters);
    const properties = record(schema.properties);

    assert.equal('required' in schema, false);
    assert.equal('required' in record(properties.choice), false);
    assert.equal('required' in record(properties.referenced), false);
});

function createMcpServerStub(
    tools: McpToolDefinition[],
    toolPolicies?: readonly McpToolPolicy[],
): McpServerService {
    return {
        resolveConfig: async () => ({tools, ...(toolPolicies ? {toolPolicies} : {})}),
        invokeToolDirect: async () => ({content: '', isError: false, status: 'success'}),
    } as unknown as McpServerService;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) throw new Error('expected a record');
    return value;
}
