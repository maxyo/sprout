import 'reflect-metadata';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z, ZodError} from 'zod';
import {
    defineSproutPackage,
    defineTool,
    type McpToolContext,
} from '@sprout/sdk';
import {AgentConfigSchema} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    AgentConversationBindingUnavailableError,
    workflowMasterConversationScopeId,
} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import {
    AgentConversationBindingEntity,
} from '../../../src/features/agents/llm/sessions/agent-conversation-binding.entity';
import {
    DynamicWorkflowDefinitionRepository,
    DynamicWorkflowDefinitionRepositoryError,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-definition.repository';
import {DynamicWorkflowDefinitionEntity} from '../../../src/features/workflows/dynamic/dynamic-workflow-definition.entity';
import {
    DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS,
    DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING,
    DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES,
    DynamicWorkflowPersistedEnvelopeSchema,
    DynamicWorkflowSourceSchema,
    type DynamicWorkflowPersistedEnvelope,
} from '../../../src/features/workflows/dynamic/dynamic-workflow.contracts';
import {
    DynamicWorkflowCompilerService,
    DynamicWorkflowValidationError,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-compiler.service';
import {
    DynamicWorkflowCapabilityCatalogService,
    GetDynamicWorkflowCapabilityInputSchema,
    SearchDynamicWorkflowCapabilitiesInputSchema,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-capability-catalog.service';
import {
    DynamicWorkflowAdmissionError,
    DynamicWorkflowDefinitionUnavailableError,
    DynamicWorkflowDefinitionService,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-definition.service';
import {
    DynamicWorkflowToolGroup,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-tools.group';
import {
    compileParsedDynamicWorkflowDsl,
} from '../../../src/features/workflows/engine/compiler';
import {
    materializeDynamicWorkflowDsl,
} from '../../../src/features/workflows/engine/dsl';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {serializeSqliteTransactions} from '../../../src/platform/persistence/sqlite-transaction-serializer';
import {TOOL_METADATA_KEY} from '../../../src/features/mcp/tools/tool-group';
import {
    materializePackageZodSchema,
    syntheticPackageSchemaId,
} from '../../../src/features/workflows/catalog/package-schema-materialization';

const CREATED_AT = '2026-08-11T00:00:00.000Z';
const TOOL_BINDING_ID = '11111111-1111-4111-8111-111111111111';
const DESCRIPTION = 'Encrypted dynamic definition fixture.';
const VISIBILITY_TOOL_ID = 'restricted_dynamic_tool';
const VISIBILITY_PACKAGE_NAME = '@sprout/dynamic-visibility-test';
const VISIBILITY_DEPENDENCY_NAME = '@sprout/dynamic-visibility-middle';
const VISIBILITY_TRANSITIVE_DEPENDENCY_NAME = '@sprout/dynamic-visibility-leaf';
const VISIBILITY_UNRELATED_PACKAGE_NAME = '@sprout/dynamic-visibility-unrelated';
const VISIBILITY_PACKAGE_VERSION = '2.0.0';
const VISIBILITY_PACKAGE_ACTIVATION_DIGEST = stableSha256({
    packageName: VISIBILITY_PACKAGE_NAME,
    activation: 'visibility-test',
});
const NULLABLE_SEARCH_FIELDS = [
    'query',
    'searchIn',
    'kinds',
    'origins',
    'ids',
    'packageNames',
    'integrationIds',
    'integrationMatch',
    'inputFields',
    'outputFields',
    'effects',
    'surfaces',
    'idempotent',
    'requiresConnection',
    'approvalFloors',
    'cursorToken',
    'includeMatches',
    'includeFacets',
    'limit',
] as const;

void test('dynamic compiler rejects raw source bounds and secret-bearing author fields before catalog access', async () => {
    const compiler = rawPolicyCompiler();
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            credentials: {accessToken: 'must-not-enter-the-definition'},
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'forbidden_source'
            && error.path.join('.') === 'credentials',
    );
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            ignored: Array.from(
                {length: DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS + 1},
                () => null,
            ),
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'forbidden_source'
            && error.path.join('.') === 'ignored'
            && error.message.includes(String(DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS)),
    );
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            description: 'x'.repeat(DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES),
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'invalid_source'
            && error.message.includes(String(DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES)),
    );
});

void test('dynamic compiler rejects a direct catalog child that is not an entrypoint', async () => {
    const catalogSnapshotHash = stableSha256({catalog: 'active'});
    const compiler = new DynamicWorkflowCompilerService(
        {
            async getActiveSnapshot() {
                return {
                    id: 'catalog-snapshot-1',
                    catalogSnapshotHash,
                    status: 'active' as const,
                    engineVersion: '3.2.0',
                    sourceConfigDigest: stableSha256({config: 'active'}),
                    builtAt: new Date(CREATED_AT),
                    activatedAt: new Date(CREATED_AT),
                };
            },
            async getActiveWorkflow() {
                return {
                    name: 'internal-child',
                    packageName: '@sprout/test',
                    catalogSnapshotId: 'catalog-snapshot-1',
                    catalogSnapshotHash,
                    entrypoint: false,
                    compiledGraph: {entrypoint: false},
                };
            },
        } as never,
        {
            activeSnapshot() {
                return emptyPackageSnapshot();
            },
            activationEpoch() {
                return 1;
            },
        } as never,
        {listAll: () => []} as never,
        {} as never,
    );
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            steps: {child: {workflow: 'internal-child', execution: 'nested'}},
            returns: '${steps.child.output}',
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'forbidden_source'
            && error.message.includes('public workflow'),
    );
});

void test('dynamic compiler requires named source steps and persists only selected contracts', async () => {
    const snapshot = activeCatalogSnapshot();
    const unrelatedContracts = Array.from({length: 600}, (_, index) => {
        const contractId = `sprout://eval/unrelated/${index}`;
        const schema = {
            ...closedObjectSchema({[`field${index}`]: {type: 'string'}}),
            $id: contractId,
        };
        const schemaDigest = stableSha256(schema);
        return {
            id: `contract-${index}`,
            catalogSnapshotId: snapshot.id,
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            contractId,
            sourcePath: `contracts/${index}.ts`,
            schemaDigest,
            effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
            schema,
            builtAt: new Date(CREATED_AT),
        };
    });
    const packages = emptyPackageSnapshot();
    const compiler = new DynamicWorkflowCompilerService(
        {
            getActiveSnapshot: async () => snapshot,
            getContractsFromSnapshot: async () => unrelatedContracts,
        } as never,
        {
            activeSnapshot: () => packages,
            activationEpoch: () => 1,
            activationDigest: () => packages.activationDigest,
        } as never,
        {listAll: () => []} as never,
        {} as never,
    );

    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            steps: [{id: 'result', value: {status: 'ready'}}],
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'invalid_source'
            && error.path.join('.') === 'steps',
    );
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            steps: {result: {id: 'result', value: {status: 'ready'}}},
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'invalid_source'
            && error.path.join('.') === 'steps.result',
    );

    const validated = await compiler.validate(validationRequest(sourceFixture()));

    assert.equal(validated.contracts.length, 2);
    assert.deepEqual(
        validated.contracts.map(({contractId}) => contractId).sort(),
        [validated.definition.compiledGraph.inputSchema, validated.definition.compiledGraph.outputSchema].sort(),
    );
});

void test('dynamic compiler identifies misplaced root fields without repairing invalid source', async () => {
    const compiler = sourceFixtureCompiler();
    const valid = sourceFixture();
    const {steps, returns, ...root} = valid;
    const malformed = {
        ...root,
        outputSchema: {...closedObjectSchema({status: {type: 'string'}}), steps, returns},
    };
    const original = structuredClone(malformed);
    await assert.rejects(compiler.validate(validationRequest(malformed)), (error: unknown) => {
        assert.ok(error instanceof DynamicWorkflowValidationError);
        assert.equal(error.code, 'invalid_source');
        assert.deepEqual(error.path, ['steps']);
        assert.match(error.message, /Missing required workflow root fields: steps, returns/u);
        assert.match(error.message, /alongside inputSchema and outputSchema/u);
        assert.match(error.message, /"\/outputSchema\/steps"/u);
        assert.match(error.message, /"\/outputSchema\/returns"/u);
        assert.ok(!error.message.includes('ready'));
        return true;
    });
    assert.deepEqual(malformed, original);
    const validated = await compiler.validate(validationRequest(valid));
    assert.equal(validated.workflowName, valid.name);
    assert.deepEqual(validated.source, valid);
});

void test('dynamic root diagnostics escape nested pointers and distinguish missing from invalid fields', async () => {
    const compiler = sourceFixtureCompiler();
    const {returns, ...root} = sourceFixture();
    await assert.rejects(compiler.validate(validationRequest({
        ...root,
        outputSchema: {examples: [{'a/b~c': {returns}}]},
    })), (error: unknown) => {
        assert.ok(error instanceof DynamicWorkflowValidationError);
        assert.deepEqual(error.path, ['returns']);
        assert.match(error.message, /Missing required workflow root fields: returns\./u);
        assert.match(error.message, /"\/outputSchema\/examples\/0\/a~1b~0c\/returns"/u);
        return true;
    });
    await assert.rejects(compiler.validate(validationRequest({...sourceFixture(), steps: []})), (error: unknown) => {
        assert.ok(error instanceof DynamicWorkflowValidationError);
        assert.deepEqual(error.path, ['steps']);
        assert.ok(!error.message.includes('Missing required workflow root fields'));
        return true;
    });
});

void test('dynamic root diagnostics bound names and paths without echoing source values', async () => {
    const compiler = sourceFixtureCompiler();
    const {steps, returns, ...root} = sourceFixture();
    const privateValue = 'private-workflow-value-must-not-be-echoed';
    await assert.rejects(compiler.validate(validationRequest({
        ...Object.fromEntries(Array.from({length: 40}, (_, index) => [
            `${index}-${'я'.repeat(300)}`, privateValue,
        ])),
        ...root,
        outputSchema: {
            examples: Array.from({length: 300}, () => structuredClone({steps, returns, value: privateValue})),
        },
    })), (error: unknown) => {
        assert.ok(error instanceof DynamicWorkflowValidationError);
        assert.equal(error.code, 'invalid_source');
        assert.ok(Buffer.byteLength(error.message, 'utf8') <= 3_000);
        assert.match(error.message, /omitted/u);
        assert.ok(!error.message.includes(privateValue));
        assert.match(error.message, /"\/outputSchema\/examples\/0\/steps"/u);
        return true;
    });
});

void test('dynamic compiler does not persist workflow-local agents as catalog capabilities', async () => {
    const snapshot = activeCatalogSnapshot();
    const packages = emptyPackageSnapshot();
    const compiler = new DynamicWorkflowCompilerService(
        {
            getActiveSnapshot: async () => snapshot,
            getContractsFromSnapshot: async () => [],
        } as never,
        {
            activeSnapshot: () => packages,
            activationEpoch: () => 1,
            activationDigest: () => packages.activationDigest,
        } as never,
        {listAll: () => []} as never,
        {} as never,
    );
    const outputSchema = closedObjectSchema({status: {type: 'string'}});
    const localAgent = {
        name: 'local-reader',
        identity: {
            description: 'Reads a bounded fixture.',
            task: 'Return the requested structured result.',
        },
        llm: {provider: 'openai', model: 'gpt-5.6-mini'},
        runtime: {mode: 'direct'},
        tools: [],
        requiredIntegrations: [],
        delegation: {delegable: false},
    };

    const validated = await compiler.validate(validationRequest({
        ...sourceFixture(),
        agents: {definitions: [localAgent]},
        steps: {
            result: {
                agent: 'local-reader',
                with: {request: '${inputs.request}'},
                outputSchema,
            },
        },
        returns: '${steps.result.output}',
    }));

    assert.equal(
        validated.capabilityBindings.some(({kind}) => kind === 'agent'),
        false,
    );
    await assert.rejects(
        compiler.validate(validationRequest({
            ...sourceFixture(),
            agents: {definitions: [localAgent]},
            steps: {
                result: {
                    agent: 'local-reader',
                    with: {request: '${inputs.request}'},
                    outputSchema: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {status: {type: 'string'}},
                        required: [],
                    },
                },
            },
            returns: '${steps.result.output}',
        })),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'forbidden_source'
            && error.path.join('.') === 'steps.result.outputSchema',
    );
});

void test('dynamic compiler enforces Tool visibility and collects the transitive package dependency closure', async () => {
    const snapshot = activeCatalogSnapshot();
    const source = DynamicWorkflowSourceSchema.parse({
        ...sourceFixture(),
        steps: {
            result: {
                tool: VISIBILITY_TOOL_ID,
                with: {request: '${inputs.request}'},
            },
        },
        returns: '${steps.result.output}',
    });
    const internalName = `dynamic-${stableSha256({
        source,
        catalogSnapshotHash: snapshot.catalogSnapshotHash,
        packageActivationDigest: VISIBILITY_PACKAGE_ACTIVATION_DIGEST,
        agents: [],
    }).slice('sha256:'.length)}`;

    const allowed = packageVisibilityCompiler(snapshot, [internalName]);
    const validated = await allowed.validate(validationRequest(source));
    assert.equal(validated.definition.compiledGraph.name, internalName);
    assert.deepEqual(
        validated.requiredPackageModules.map(({packageName}) => packageName),
        [
            VISIBILITY_TRANSITIVE_DEPENDENCY_NAME,
            VISIBILITY_DEPENDENCY_NAME,
            VISIBILITY_PACKAGE_NAME,
        ],
    );

    const denied = packageVisibilityCompiler(snapshot, ['another_workflow']);
    await assert.rejects(
        denied.validate(validationRequest(source)),
        (error: unknown) =>
            error instanceof DynamicWorkflowValidationError
            && error.code === 'forbidden_source'
            && error.message.includes(VISIBILITY_TOOL_ID)
            && error.message.includes(internalName),
    );
});

void test('persisted dynamic definitions retain host-forbidden local-agent tool policies', () => {
    const persisted = definitionEnvelopeWithForbiddenAgentPolicy();

    assert.deepEqual(persisted.definition.agents[0]?.tools, [{
        list_commits: {
            args: {
                since: {forbidden: true},
                until: {forbidden: true},
                author: {forbidden: true},
                filePath: {forbidden: true},
            },
        },
    }]);
    assert.equal(
        persisted.definition.agentsDigest,
        stableSha256(persisted.definition.agents),
    );
});

void test('capability search schema guides exact-ID lookups without guessed filters', () => {
    const properties = testSchemaProperties(SearchDynamicWorkflowCapabilitiesInputSchema);
    assert.ok(properties);

    assert.match(properties.ids?.description ?? '', /start with ids alone/u);
    assert.match(properties.searchIn?.description ?? '', /"uses".*LSP/u);
    assert.match(properties.packageNames?.description ?? '', /Never infer.*integration ID/u);
    assert.match(properties.inputFields?.description ?? '', /Top-level.*RFC 6901 get paths/u);
    assert.match(properties.idempotent?.description ?? '', /null or omit when irrelevant/u);
    assert.match(properties.cursorToken?.description ?? '', /opaque.*never invent/u);
    for (const [field, property] of Object.entries(properties)) {
        assert.ok(property.description, `${field} must have a useful description`);
    }
});

void test('capability search schema exposes null-first unions for optional filters', () => {
    const properties = testSchemaProperties(SearchDynamicWorkflowCapabilitiesInputSchema);
    assert.ok(properties);

    for (const field of NULLABLE_SEARCH_FIELDS) {
        const property = properties[field];
        assert.ok(property, `${field} must be present in the JSON schema`);
        const variants = Array.isArray(property.anyOf) ? property.anyOf : [];
        assert.equal(variants[0]?.type, 'null', `${field} must expose null as the first variant`);
    }
});

void test('capability get schema exposes null-first selective projection inputs', () => {
    const properties = testSchemaProperties(GetDynamicWorkflowCapabilityInputSchema);
    assert.ok(properties);
    for (const field of ['sections', 'paths', 'descriptorMode', 'includePathRefHints'] as const) {
        const variants = Array.isArray(properties[field]?.anyOf)
            ? properties[field].anyOf
            : [];
        assert.equal(variants[0]?.type, 'null', `${field} must expose null first`);
    }
});

void test('capability catalog exposes only public workflows and pins detail to the exact snapshot', async () => {
    const snapshot = activeCatalogSnapshot();
    const publicWorkflow = {
        ...workflowCatalogItem('public-child', true, snapshot),
        inputSchema: closedObjectSchema(Object.fromEntries([
            ...Array.from({length: 40}, (_, index) => [
                `alpha${String(index).padStart(2, '0')}`,
                {type: 'string'},
            ]),
            ['zzzzLaterField', {
                type: 'string',
                description: 'late searchable schema marker',
            }],
        ])),
    };
    const inputSchemaRecord: Record<string, unknown> & {
        properties: Record<string, unknown>;
    } = publicWorkflow.inputSchema as Record<string, unknown> & {
        properties: Record<string, unknown>;
    };
    inputSchemaRecord.$defs = {
        LateSchema: {
            type: 'object',
            properties: {status: {type: 'string'}},
        },
    };
    inputSchemaRecord.properties.linked = {
        $ref: '#/$defs/LateSchema',
    };
    const workflowAgent = AgentConfigSchema.parse({
        schemaVersion: 2,
        name: 'repository-reader',
        identity: {description: 'Reads a checked-out repository.', task: 'Use MCPLS.'},
        llm: {profile: 'fast'},
        runtime: {
            mode: 'agent',
            cwd: '/workspace',
            mcplsEnabled: true,
            mounts: [{
                name: 'research-workspace',
                target: '/workspace',
                access: 'readOnly',
            }],
        },
        tools: [],
        requiredIntegrations: [],
        delegation: {delegable: false},
    });
    const internalWorkflow = workflowCatalogItem('internal-child', false, snapshot);
    const exactLookups: Array<Readonly<{snapshotId: string; name: string}>> = [];
    const catalog = {
        async getActiveSnapshot() {
            return snapshot;
        },
        async listActiveWorkflows() {
            return [publicWorkflow, internalWorkflow];
        },
        async getWorkflowFromSnapshot(snapshotId: string, name: string) {
            exactLookups.push({snapshotId, name});
            if (snapshotId !== snapshot.id || name !== publicWorkflow.name) return null;
            return {
                ...publicWorkflow,
                compiledGraph: {
                    entrypoint: true,
                    limits: {},
                    runtimePolicy: {},
                    inputValidator: null,
                    expressionPrograms: [],
                    nodes: [{
                        id: 'hidden_read',
                        kind: 'tool',
                        toolDescriptor: {toolId: 'policy_hidden_read'},
                        dependencies: [],
                        childWorkflowNames: [],
                        definition: {
                            id: 'hidden_read',
                            tool: 'policy_hidden_read',
                            with: {},
                        },
                    }, {
                        id: 'checkout',
                        kind: 'tool',
                        toolDescriptor: {toolId: 'storage_checkout'},
                        dependencies: ['hidden_read'],
                        childWorkflowNames: [],
                        definition: {
                            id: 'checkout',
                            tool: 'storage_checkout',
                            with: {},
                            approval: 'normal',
                            onFailure: 'fail',
                        },
                    }, {
                        id: 'inspect',
                        kind: 'agent',
                        dependencies: ['checkout'],
                        childWorkflowNames: [],
                        definition: {
                            id: 'inspect',
                            agent: 'repository-reader',
                            map: {},
                            outputSchema: 'sprout://contracts/reader-output',
                        },
                    }],
                },
                agents: [workflowAgent],
            };
        },
    };
    const packageSnapshot = emptyPackageSnapshot();
    const capabilities = new DynamicWorkflowCapabilityCatalogService(
        catalog as never,
        {
            activeSnapshot: () => packageSnapshot,
            activationDigest: () => packageSnapshot.activationDigest,
        } as never,
        {listAll: () => [], byName: () => undefined} as never,
        {checkAccess: () => ({ok: true})} as never,
    );

    const search = await capabilities.search(
        {origins: ['catalog']},
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(search.items.map(({id}) => id), ['public-child']);
    assert.equal(search.items[0]?.schemas.input?.fieldsTruncated, true);
    assert.equal(
        search.items[0]?.schemas.input?.fields.some(({name}) =>
            name === 'zzzzLaterField'
        ),
        false,
    );
    const lateFieldFilter = await capabilities.search(
        {origins: ['catalog'], inputFields: ['zzzzLaterField']},
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(lateFieldFilter.items.map(({id}) => id), ['public-child']);
    const lateFieldSearch = await capabilities.search(
        {
            origins: ['catalog'],
            query: 'late searchable schema marker',
            searchIn: ['inputSchema'],
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(lateFieldSearch.items.map(({id}) => id), ['public-child']);
    const detail = await capabilities.get(
        {ref: search.items[0]?.ref ?? ''},
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(detail.id, 'public-child');
    assert.equal(detail.descriptor.inputSchema, undefined);
    assert.ok(detail.availableSections.includes('inputSchema'));
    assert.ok(detail.availableSections.includes('uses'));
    const usesSearch = await capabilities.search(
        {query: 'storage_checkout lsp', searchIn: ['uses']},
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(usesSearch.items.map(({id}) => id), ['public-child']);
    const hiddenUseSearch = await capabilities.search(
        {query: 'policy_hidden', searchIn: ['uses']},
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(hiddenUseSearch.items, []);
    const compactSearch = await capabilities.search(
        {
            query: 'storage_checkout lsp',
            searchIn: ['uses'],
            includeMatches: false,
            includeFacets: false,
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(compactSearch.items.map(({id}) => id), ['public-child']);
    assert.deepEqual(compactSearch.items[0]?.matches, []);
    assert.deepEqual(compactSearch.facets.kinds.values, []);
    assert.equal(compactSearch.facets.kinds.totalValues, 0);
    assert.equal(compactSearch.facets.kinds.truncated, false);
    const capabilityTools = new DynamicWorkflowToolGroup(
        capabilities,
        {} as never,
        {
            async assertBoundInvocation() {
                return {id: TOOL_BINDING_ID, revision: 1};
            },
        } as never,
    );
    const toolUsesSearch = await capabilityTools.searchWorkflowCapabilities(
        {query: 'storage_checkout lsp', searchIn: ['uses']},
        {
            agentName: 'workflow-master',
            userId: 'owner-user',
            scopeId: workflowMasterConversationScopeId(TOOL_BINDING_ID),
        },
    );
    assert.ok(toolUsesSearch.items[0]?.matches.some(({area}) => area === 'uses'));
    const usesDetail = await capabilities.get(
        {ref: search.items[0]?.ref ?? '', sections: ['uses']},
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(usesDetail.descriptor.uses, {
        complete: false,
        tools: ['storage_checkout'],
        childWorkflows: [],
        agents: [{
            name: 'repository-reader',
            tools: [],
            requiredIntegrations: [],
            runtime: {
                mode: 'agent',
                mcplsEnabled: true,
                cwd: '/workspace',
                mounts: [{
                    name: 'research-workspace',
                    target: '/workspace',
                    access: 'readOnly',
                }],
            },
        }],
        features: ['managed-runtime', 'mcpls', 'storage-checkout', 'storage-mount'],
    });
    assert.equal(exactLookups.length, 9);

    const storage = await capabilities.search(
        {
            ids: ['storage_create'],
            origins: ['engine'],
            kinds: ['tool'],
            inputFields: ['name', 'owner'],
            effects: ['mutation'],
            surfaces: ['workflow'],
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(storage.total, 1);
    assert.equal(storage.items[0]?.origin, 'engine');
    assert.equal(storage.items[0]?.traits.approvalFloor, 'none');
    assert.equal(storage.items[0]?.schemas.input?.fieldCount, 5);
    const storageWithNullUnused = await capabilities.search(
        {
            ids: ['storage_create'],
            origins: ['engine'],
            kinds: ['tool'],
            query: null,
            searchIn: null,
            packageNames: null,
            integrationIds: null,
            integrationMatch: null,
            inputFields: null,
            outputFields: null,
            effects: null,
            surfaces: null,
            idempotent: null,
            requiresConnection: null,
            approvalFloors: null,
            cursorToken: null,
            limit: null,
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(storageWithNullUnused.total, 1);
    assert.equal(storageWithNullUnused.items[0]?.id, 'storage_create');
    assert.equal(storageWithNullUnused.page.limit, 20);
    const storageDetail = await capabilities.get(
        {
            ref: storage.items[0]?.ref ?? '',
            sections: ['inputSchema'],
            paths: ['/outputSchema/type'],
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(
        (storageDetail.descriptor.inputSchema as Readonly<Record<string, unknown>>).type,
        'object',
    );
    assert.equal(storageDetail.pathValues[0]?.value, 'object');
    assert.equal(storageDetail.projection.sections[0], 'inputSchema');
    const storagePathOnly = await capabilities.get(
        {
            ref: storage.items[0]?.ref ?? '',
            sections: null,
            paths: ['/inputSchema/type'],
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(storagePathOnly.descriptor.inputSchema, undefined);
    assert.equal(storagePathOnly.pathValues[0]?.value, 'object');
    assert.deepEqual(storagePathOnly.projection.sections, []);
    const compactDetail = await capabilities.get(
        {
            ref: search.items[0]?.ref ?? '',
            sections: null,
            paths: ['/inputSchema/properties/linked'],
            descriptorMode: 'none',
            includePathRefHints: false,
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.deepEqual(compactDetail.descriptor, {});
    assert.deepEqual(compactDetail.pathValues[0]?.localRefHints, []);
    assert.equal(compactDetail.pathValues[0]?.localRefHintsTruncated, false);
    assert.equal(
        (compactDetail.pathValues[0]?.value as Readonly<Record<string, unknown>>).$ref,
        '#/$defs/LateSchema',
    );

    const firstPage = await capabilities.search(
        {origins: ['engine'], kinds: ['tool'], limit: 1},
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(firstPage.items.length, 1);
    assert.ok(firstPage.page.nextCursorToken);
    const secondPage = await capabilities.search(
        {
            origins: ['engine'],
            kinds: ['tool'],
            limit: 1,
            cursorToken: firstPage.page.nextCursorToken ?? undefined,
        },
        {userId: 'owner-user', teamId: null},
    );
    assert.equal(secondPage.page.offset, 1);
    await assert.rejects(
        capabilities.search(
            {
                origins: ['engine'],
                kinds: ['tool'],
                effects: ['read'],
                limit: 1,
                cursorToken: firstPage.page.nextCursorToken ?? undefined,
            },
            {userId: 'owner-user', teamId: null},
        ),
        (error: unknown) =>
            error instanceof Error
            && 'code' in error
            && error.code === 'cursor_query_mismatch',
    );

    const toolGroup = new DynamicWorkflowToolGroup(
        capabilities,
        {} as never,
        {
            async assertBoundInvocation() {
                return {
                    id: TOOL_BINDING_ID,
                    revision: 1,
                    expiresAt: new Date('2026-08-12T00:00:00.000Z'),
                };
            },
        } as never,
    );
    const toolContext: McpToolContext = {
        agentName: 'workflow-master',
        userId: 'owner-user',
        scopeId: workflowMasterConversationScopeId(TOOL_BINDING_ID),
    };
    const toolSearch = await toolGroup.searchWorkflowCapabilities(
        {ids: ['storage_create'], origins: ['engine']},
        toolContext,
    );
    assert.equal(toolSearch.items[0]?.id, 'storage_create');
    const toolDetail = await toolGroup.getWorkflowCapability(
        {
            ref: toolSearch.items[0]?.ref ?? '',
            paths: ['/inputSchema/properties/name/type'],
        },
        toolContext,
    );
    assert.equal(toolDetail.pathValues[0]?.value, 'string');
});

void test('capability catalog rejects invalid cursors and unsafe descriptor projections', async () => {
    const snapshot = activeCatalogSnapshot();
    const workflow = {
        ...workflowCatalogItem('oversized-child', true, snapshot),
        inputSchema: closedObjectSchema({
            payload: {
                type: 'string',
                description: 'x'.repeat(140_000),
            },
        }),
    };
    const packageSnapshot = emptyPackageSnapshot();
    const capabilities = new DynamicWorkflowCapabilityCatalogService(
        {
            async getActiveSnapshot() {
                return snapshot;
            },
            async listActiveWorkflows() {
                return [workflow];
            },
            async getWorkflowFromSnapshot(snapshotId: string, name: string) {
                return snapshotId === snapshot.id && name === workflow.name
                    ? {
                        ...workflow,
                        agents: [],
                        compiledGraph: {
                            entrypoint: true,
                            limits: {},
                            runtimePolicy: {},
                            inputValidator: null,
                            expressionPrograms: [],
                            nodes: [],
                        },
                    }
                    : null;
            },
        } as never,
        {
            activeSnapshot: () => packageSnapshot,
            activationDigest: () => packageSnapshot.activationDigest,
        } as never,
        {listAll: () => [], byName: () => undefined} as never,
        {checkAccess: () => ({ok: true})} as never,
    );
    const principal = {userId: 'owner-user', teamId: null};
    const search = await capabilities.search({ids: [workflow.name]}, principal);
    const ref = search.items[0]?.ref ?? '';
    const hasCode = (code: string) => (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === code;

    await assert.rejects(
        capabilities.search({cursorToken: 'not-a-cursor'}, principal),
        hasCode('invalid_cursor'),
    );
    await assert.rejects(
        capabilities.search({
            cursorToken: Buffer.from(JSON.stringify({version: 1}), 'utf8')
                .toString('base64url'),
        }, principal),
        hasCode('stale_cursor'),
    );
    await assert.rejects(
        capabilities.get({ref, paths: ['inputSchema/properties/payload']}, principal),
        hasCode('invalid_projection'),
    );
    await assert.rejects(
        capabilities.get({ref, paths: ['/inputSchema/properties/missing']}, principal),
        hasCode('path_not_found'),
    );
    await assert.rejects(
        capabilities.get({ref, sections: ['inputSchema']}, principal),
        hasCode('projection_too_large'),
    );
});

void test('dynamic definition repository encrypts only authored source and deduplicates creation', async () => {
    await withDefinitionRepository(async ({dataSource, repository}) => {
        const firstEnvelope = definitionEnvelopeWithForbiddenAgentPolicy();
        const first = await repository.create({
            envelope: firstEnvelope,
            workflowName: 'dynamic-definition-test',
            description: DESCRIPTION,
        });
        const repeated = await repository.create({
            envelope: {...firstEnvelope, id: randomUUID()},
            workflowName: 'dynamic-definition-test',
            description: DESCRIPTION,
        });

        assert.equal(repeated.id, first.id);
        const rows = await dataSource.getRepository(DynamicWorkflowDefinitionEntity).find();
        assert.equal(rows.length, 1);
        const sourceJson = rows[0]?.sourceJson ?? '';
        assert.deepEqual(
            DynamicWorkflowSourceSchema.parse(
                JSON.parse(sourceJson) as unknown,
            ),
            firstEnvelope.source,
        );
    });
});

void test('dynamic definition repository scopes list, get, and revocation to the exact owner binding', async () => {
    await withDefinitionRepository(async ({repository}) => {
        const owner = ownerLookup('binding-owner', 'owner-user', 'owner-team');
        const otherUser = ownerLookup('binding-other-user', 'other-user', 'owner-team');
        const personal = ownerLookup('binding-personal', 'owner-user', null);
        const owned = await repository.create({
            envelope: definitionEnvelope({
                conversationBindingId: owner.conversationBindingId,
                ownerUserId: owner.ownerUserId,
                ownerTeamId: owner.ownerTeamId,
            }),
            workflowName: 'dynamic-definition-test',
            description: DESCRIPTION,
        });
        await repository.create({
            envelope: definitionEnvelope({
                conversationBindingId: otherUser.conversationBindingId,
                ownerUserId: otherUser.ownerUserId,
                ownerTeamId: otherUser.ownerTeamId,
            }),
            workflowName: 'dynamic-definition-test',
            description: DESCRIPTION,
        });
        await repository.create({
            envelope: definitionEnvelope({
                conversationBindingId: personal.conversationBindingId,
                ownerUserId: personal.ownerUserId,
                ownerTeamId: personal.ownerTeamId,
            }),
            workflowName: 'dynamic-definition-test',
            description: DESCRIPTION,
        });

        assert.deepEqual(
            (await repository.listActiveOwned(owner)).map(({id}) => id),
            [owned.id],
        );
        assert.equal((await repository.getActiveOwned({...owner, id: owned.id}))?.id, owned.id);
        assert.equal(
            await repository.getActiveOwned({...otherUser, id: owned.id}),
            null,
        );
        assert.equal(
            await repository.getActiveOwned({...personal, id: owned.id}),
            null,
        );

        assert.equal(await repository.deleteByConversationBinding(owner), 1);
        assert.equal(await repository.getActiveOwned({...owner, id: owned.id}), null);
        assert.equal((await repository.listActiveOwned(otherUser)).length, 1);
        assert.equal((await repository.listActiveOwned(personal)).length, 1);
    });
});

void test('dynamic definition repository create/list/delete wait behind a failing transaction', async () => {
    await withDefinitionRepository(async ({dataSource, repository}) => {
        const owner = ownerLookup('binding-owner', 'owner-user', 'owner-team');
        const baseline = await repository.create({
            envelope: definitionEnvelope({}, 'dynamic-definition-baseline'),
            workflowName: 'dynamic-definition-baseline',
            description: DESCRIPTION,
        });

        const txHold = deferredVoid();
        const txDeleteMarker = deferredVoid();
        const transaction = dataSource.transaction(async (manager) => {
            await manager.getRepository(DynamicWorkflowDefinitionEntity).delete({
                conversationBindingId: owner.conversationBindingId,
            });
            txDeleteMarker.resolve();
            await txHold.promise;
            throw new Error('rollback before repository writes');
        });
        const transactionFailure = assert.rejects(transaction, (error: unknown) =>
            error instanceof Error && error.message === 'rollback before repository writes');

        await txDeleteMarker.promise;

        let createResolved = false;
        let listResolved = false;
        const listDuring = repository.listActiveOwned(owner).then((rows) => {
            listResolved = true;
            return rows;
        });
        const createDuring = repository.create({
            envelope: definitionEnvelope({conversationBindingId: owner.conversationBindingId}, 'dynamic-definition-during'),
            workflowName: 'dynamic-definition-during',
            description: DESCRIPTION,
        }).then((created) => {
            createResolved = true;
            return created;
        });
        await new Promise((resolve) => {
            setTimeout(resolve, 40);
        });
        assert.equal(createResolved, false);
        assert.equal(listResolved, false);

        txHold.resolve();
        await transactionFailure;
        const listAfterRollback = await listDuring;
        assert.equal(listAfterRollback.length, 1);
        assert.equal(listAfterRollback[0]?.id, baseline.id);
        const created = await createDuring;
        assert.equal(created.workflowName, 'dynamic-definition-during');
        assert.equal(await dataSource.getRepository(DynamicWorkflowDefinitionEntity).countBy({
            conversationBindingId: owner.conversationBindingId,
        }), 2);

        const deleteTxHold = deferredVoid();
        const deleteTxMarker = deferredVoid();
        const deleteTransaction = dataSource.transaction(async (manager) => {
            await manager.getRepository(DynamicWorkflowDefinitionEntity).delete({
                id: created.id,
            });
            deleteTxMarker.resolve();
            await deleteTxHold.promise;
            throw new Error('rollback before repository delete');
        });
        const deleteTransactionFailure = assert.rejects(
            deleteTransaction,
            (error: unknown) =>
                error instanceof Error && error.message === 'rollback before repository delete',
        );
        await deleteTxMarker.promise;
        let deleteResolved = false;
        const deleteDuring = repository.deleteByConversationBinding(owner).then((deleted) => {
            deleteResolved = true;
            return deleted;
        });
        await new Promise((resolve) => {
            setTimeout(resolve, 40);
        });
        assert.equal(deleteResolved, false);
        deleteTxHold.resolve();
        await deleteTransactionFailure;
        assert.equal(await deleteDuring, 2);
        assert.deepEqual(await repository.listActiveOwned(owner), []);
    });
});

void test('dynamic definition quota is atomic across parallel distinct creates and preserves replay', async () => {
    await withDefinitionRepository(async ({repository}) => {
        const envelopes = Array.from(
            {length: DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING + 1},
            (_, index) => {
                const workflowName = `dynamic-definition-${index}`;
                return {
                    envelope: definitionEnvelope({}, workflowName),
                    workflowName,
                };
            },
        );
        const results = await Promise.allSettled(
            envelopes.map(({envelope, workflowName}) => repository.create({
                envelope,
                workflowName,
                description: DESCRIPTION,
            })),
        );
        const fulfilled = results.filter((result) => result.status === 'fulfilled');
        const rejected = results.filter((result) => result.status === 'rejected');
        assert.equal(fulfilled.length, DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING);
        assert.equal(rejected.length, 1);
        assert.ok(
            rejected[0]?.reason instanceof DynamicWorkflowDefinitionRepositoryError
            && rejected[0].reason.code === 'definition_quota_exceeded',
        );

        const replayIndex = results.findIndex((result) => result.status === 'fulfilled');
        const replaySource = envelopes[replayIndex];
        const original = results[replayIndex];
        assert.ok(replaySource);
        assert.ok(original?.status === 'fulfilled');
        const replayed = await repository.create({
            envelope: {...replaySource.envelope, id: randomUUID()},
            workflowName: replaySource.workflowName,
            description: DESCRIPTION,
        });
        assert.equal(replayed.id, original.value.id);
    });
});

void test('dynamic definition service fences idempotent creation to the exact Workflow Master binding revision', async () => {
    await withDefinitionRepository(async ({dataSource, repository}) => {
        const compilationInputs: unknown[] = [];
        const bindingRequests: Array<Record<string, unknown>> = [];
        const lifecycle: string[] = [];
        const compiler = {
            async validate(input: unknown) {
                compilationInputs.push(input);
                lifecycle.push('compile');
                return validatedDefinitionFixture();
            },
        };
        const conversations = {
            async assertActiveBinding(request: Record<string, unknown>) {
                bindingRequests.push(request);
                lifecycle.push(`binding:${String(request.revision ?? 'current')}`);
                if (request.principalUserId !== 'owner-user') {
                    throw new AgentConversationBindingUnavailableError();
                }
            },
        };
        const validated = validatedDefinitionFixture();
        const service = new DynamicWorkflowDefinitionService(
            compiler as never,
            repository,
            conversations as never,
            {
                async snapshot() {
                    return admissionSnapshot(validated, []);
                },
            } as never,
            {
                async getActiveSnapshot() {
                    return {
                        id: validated.catalogSnapshotId,
                        catalogSnapshotHash: validated.catalogSnapshotHash,
                    };
                },
                async listPackageModuleSnapshots() {
                    return [];
                },
            } as never,
            {} as never,
        );
        const request = validationRequest(sourceFixture());

        const first = await service.create(request);
        const repeated = await service.create(request);

        assert.equal(repeated.id, first.id);
        assert.equal(compilationInputs.length, 2);
        assert.equal(bindingRequests.length, 4);
        assert.deepEqual(lifecycle, [
            'binding:1',
            'compile',
            'binding:1',
            'binding:1',
            'compile',
            'binding:1',
        ]);
        for (const bindingRequest of bindingRequests) {
            assert.deepEqual(bindingRequest, {
                callerAgent: 'assistant',
                principalUserId: 'owner-user',
                teamId: 'owner-team',
                targetAgent: 'workflow-master',
                bindingId: 'binding-owner',
                ...(bindingRequest.revision === undefined ? {} : {revision: 1}),
            });
        }
        assert.deepEqual({
            source: first.provenance.source,
            authorAgentName: first.provenance.authorAgentName,
            ownerUserId: first.provenance.ownerUserId,
            ownerTeamId: first.provenance.ownerTeamId,
            conversationBindingId: first.provenance.conversationBindingId,
            conversationBindingRevision: first.provenance.conversationBindingRevision,
        }, {
            source: 'workflow-master',
            authorAgentName: 'workflow-master',
            ownerUserId: 'owner-user',
            ownerTeamId: 'owner-team',
            conversationBindingId: 'binding-owner',
            conversationBindingRevision: 1,
        });
        const rows = await dataSource.getRepository(DynamicWorkflowDefinitionEntity).find();
        assert.deepEqual(rows.map(({id}) => id), [first.id]);

        assert.equal((await service.validate(request)).definitionDigest, first.definitionDigest);
        assert.deepEqual(
            (await service.listActiveOwned(ownerLookup(
                'binding-owner',
                'owner-user',
                'owner-team',
            ))).map((item) => item.availability === 'available'
                ? item.definition.id
                : item.summary.id),
            [first.id],
        );
        assert.equal((await service.getActiveOwned({
            ...ownerLookup('binding-owner', 'owner-user', 'owner-team'),
            id: first.id,
        }))?.id, first.id);
        assert.deepEqual(bindingRequests.slice(4), [
            {...bindingRequestWithoutRevision('owner-user'), revision: 1},
            bindingRequestWithoutRevision('owner-user'),
            bindingRequestWithoutRevision('owner-user'),
        ]);
        await assert.rejects(
            service.getActiveOwned({
                ...ownerLookup('binding-owner', 'other-user', 'owner-team'),
                id: first.id,
            }),
            AgentConversationBindingUnavailableError,
        );
        assert.deepEqual(
            bindingRequests.at(-1),
            bindingRequestWithoutRevision('other-user'),
        );
    });
});

void test('dynamic definition service accepts 256-character team ids and rejects 257', async () => {
    await withDefinitionRepository(async ({repository}) => {
        const ownerTeamId = 't'.repeat(256);
        const compilationInputs: unknown[] = [];
        const bindingRequests: Array<Record<string, unknown>> = [];
        const validated = validatedDefinitionFixture();
        const service = new DynamicWorkflowDefinitionService(
            {
                async validate(input: unknown) {
                    compilationInputs.push(input);
                    return validatedDefinitionFixture();
                },
            } as never,
            repository,
            {
                async assertActiveBinding(request: Record<string, unknown>) {
                    bindingRequests.push(request);
                },
            } as never,
            {
                async snapshot() {
                    return admissionSnapshot(validated, []);
                },
            } as never,
            {
                async getActiveSnapshot() {
                    return {
                        id: validated.catalogSnapshotId,
                        catalogSnapshotHash: validated.catalogSnapshotHash,
                    };
                },
                async listPackageModuleSnapshots() {
                    return [];
                },
            } as never,
            {} as never,
        );
        const request = {
            ...validationRequest(sourceFixture()),
            ownerTeamId,
        };

        const created = await service.create(request);

        assert.equal(created.provenance.ownerTeamId, ownerTeamId);
        assert.equal(
            (compilationInputs[0] as {ownerTeamId: string}).ownerTeamId,
            ownerTeamId,
        );
        assert.deepEqual(
            bindingRequests.map(({teamId}) => teamId),
            [ownerTeamId, ownerTeamId],
        );

        await assert.rejects(
            service.create({...request, ownerTeamId: 't'.repeat(257)}),
            (error: unknown) => {
                assert.ok(error instanceof ZodError);
                assert.ok(error.issues.some((issue) =>
                    issue.code === 'too_big'
                    && issue.path.length === 1
                    && issue.path[0] === 'ownerTeamId'
                ));
                return true;
            },
        );
        assert.equal(compilationInputs.length, 1);
        assert.equal(bindingRequests.length, 2);
    });
});

void test('dynamic definition list isolates unavailable stored sources and get fails typed', async () => {
    await withDefinitionRepository(async ({repository}) => {
        const availableEnvelope = definitionEnvelope({}, 'available_definition');
        const legacyBase = definitionEnvelope({}, 'legacy_definition');
        const legacySource = {...legacyBase.source, dslVersion: 1};
        const brokenEnvelope = definitionEnvelope({}, 'broken_definition');
        const available = await repository.create({
            envelope: availableEnvelope,
            workflowName: 'available_definition',
            description: 'Available v3 definition.',
        });
        const legacy = await repository.create({
            envelope: {
                ...legacyBase,
                source: legacySource,
                sourceDigest: stableSha256(legacySource),
            },
            workflowName: 'legacy_definition',
            description: 'Legacy v1 definition.',
        });
        const broken = await repository.create({
            envelope: brokenEnvelope,
            workflowName: 'broken_definition',
            description: 'Broken v3 definition.',
        });
        const compiledNames: string[] = [];
        const service = new DynamicWorkflowDefinitionService(
            {
                async validate(input: Readonly<{source: Readonly<Record<string, unknown>>}>) {
                    const name = String(input.source.name);
                    compiledNames.push(name);
                    if (name === 'broken_definition') throw new Error('descriptor disappeared');
                    const envelope = definitionEnvelope({}, name);
                    const {id, provenance, ...validated} = envelope;
                    void id;
                    void provenance;
                    return {
                        ...validated,
                        workflowName: name,
                        description: `${name} description`,
                    };
                },
            } as never,
            repository,
            {assertActiveBinding: async () => undefined} as never,
            {} as never,
            {} as never,
            {} as never,
        );
        const owner = ownerLookup('binding-owner', 'owner-user', 'owner-team');

        const listed = await service.listActiveOwned(owner);
        const byName = new Map(listed.map((item) => [
            item.availability === 'available'
                ? item.definition.workflowName
                : item.summary.name,
            item,
        ]));

        const availableItem = byName.get('available_definition');
        assert.equal(availableItem?.availability, 'available');
        if (availableItem?.availability === 'available') {
            assert.equal(availableItem.definition.id, available.id);
        }
        const legacyItem = byName.get('legacy_definition');
        assert.equal(legacyItem?.availability, 'unavailable');
        if (legacyItem?.availability === 'unavailable') {
            assert.deepEqual(legacyItem.summary, {
                id: legacy.id,
                name: 'legacy_definition',
                description: 'Legacy v1 definition.',
                sourceDslVersion: 1,
            });
            assert.equal(legacyItem.reason.code, 'dsl_version_unsupported');
        }
        const brokenItem = byName.get('broken_definition');
        assert.equal(brokenItem?.availability, 'unavailable');
        if (brokenItem?.availability === 'unavailable') {
            assert.equal(brokenItem.reason.code, 'compilation_failed');
            assert.match(brokenItem.reason.message, /descriptor disappeared/u);
        }
        assert.deepEqual(compiledNames.sort(), ['available_definition', 'broken_definition']);

        await assert.rejects(
            service.getActiveOwned({...owner, id: legacy.id}),
            (error: unknown) =>
                error instanceof DynamicWorkflowDefinitionUnavailableError
                && error.reason.code === 'dsl_version_unsupported'
                && error.summary.sourceDslVersion === 1,
        );
        await assert.rejects(
            service.getActiveOwned({...owner, id: broken.id}),
            (error: unknown) =>
                error instanceof DynamicWorkflowDefinitionUnavailableError
                && error.reason.code === 'compilation_failed'
                && error.summary.sourceDslVersion === 3,
        );
    });
});

void test('dynamic definition admission rechecks the public root but permits pinned internal closure', async () => {
    const publicGraphDigest = stableSha256({descriptor: 'public-child'});
    const internalGraphDigest = stableSha256({descriptor: 'internal-child'});
    const capabilityBindings = [{
        kind: 'workflow' as const,
        id: 'public-child',
        packageBinding: null,
        descriptorDigest: publicGraphDigest,
    }, {
        kind: 'workflow' as const,
        id: 'internal-child',
        packageBinding: null,
        descriptorDigest: internalGraphDigest,
    }];
    const fixture = dynamicDefinitionFixture('binding-owner');
    const definition = {
        ...fixture,
        definition: {
            ...fixture.definition,
            compiledGraph: {
                ...fixture.definition.compiledGraph,
                literalChildWorkflowNames: ['public-child'],
            },
        },
        capabilityBindings,
        capabilityDigest: stableSha256(capabilityBindings),
        reachableDefinitions: [
            {name: 'public-child'},
            {name: 'internal-child'},
        ] as never,
    };
    const currentCatalog = {
        id: 'unrelated-new-catalog',
        catalogSnapshotHash: stableSha256({catalog: 'unrelated-new'}),
    };
    const currentWorkflow = (
        name: string,
        graphDigest: string,
        entrypoint: boolean,
    ) => ({
        name,
        packageName: '@sprout/test',
        catalogSnapshotId: currentCatalog.id,
        catalogSnapshotHash: currentCatalog.catalogSnapshotHash,
        graphDigest,
        entrypoint,
        compiledGraph: {graphDigest, entrypoint},
    });
    const packageResolutionAttempts: unknown[] = [];
    const workflowResolutionAttempts: unknown[] = [];
    const authorizationAttempts: unknown[] = [];
    const service = new DynamicWorkflowDefinitionService(
        {} as never,
        {} as never,
        {
            async assertActiveBinding() {
                return undefined;
            },
        } as never,
        {
            async snapshot() {
                return {
                    catalogSnapshotId: currentCatalog.id,
                    catalogSnapshotHash: currentCatalog.catalogSnapshotHash,
                    packageActivationDigest: stableSha256({packages: 'unrelated-new'}),
                    capabilityDigest: stableSha256({capabilities: 'unrelated-new'}),
                    items: [],
                };
            },
            isWorkflowAuthorized(principal: unknown, workflow: unknown) {
                authorizationAttempts.push({principal, workflow});
                return true;
            },
        } as never,
        {
            async getActiveWorkflow(name: string) {
                workflowResolutionAttempts.push({source: 'active', name});
                return currentWorkflow(name, publicGraphDigest, true);
            },
            async getWorkflowFromSnapshot(snapshotId: string, name: string) {
                workflowResolutionAttempts.push({source: 'snapshot', snapshotId, name});
                return currentWorkflow(name, internalGraphDigest, false);
            },
            async getActiveSnapshot() {
                return currentCatalog;
            },
            async listPackageModuleSnapshots() {
                return [];
            },
        } as never,
        {
            resolveExact(binding: unknown) {
                packageResolutionAttempts.push(binding);
                throw new Error('should not resolve package binding when exact binding is absent');
            },
        } as never,
    );

    await service.assertCurrentAdmission(definition);

    assert.deepEqual(packageResolutionAttempts, []);
    assert.deepEqual(workflowResolutionAttempts, [
        {source: 'active', name: 'public-child'},
        {
            source: 'snapshot',
            snapshotId: currentCatalog.id,
            name: 'internal-child',
        },
    ]);
    assert.deepEqual(authorizationAttempts.map((attempt) =>
        (attempt as {workflow: {name: string}}).workflow.name
    ), ['public-child', 'internal-child']);
});

void test('dynamic definition admission rejects a missing capability, live binding, or exact artifact', async () => {
    const packageBinding = {
        packageName: '@sprout/example',
        packageVersion: '1.0.0',
        artifactDigest: stableSha256({artifact: 'example'}),
        kind: 'tool' as const,
        id: 'example_read',
        descriptorDigest: stableSha256({descriptor: 'example_read'}),
        handlerDigest: stableSha256({handler: 'example_read'}),
    };
    const capabilityBindings = [{
        kind: 'tool' as const,
        id: packageBinding.id,
        packageBinding,
        descriptorDigest: packageBinding.descriptorDigest,
    }];
    const requiredPackageModules = [{
        packageName: packageBinding.packageName,
        packageVersion: packageBinding.packageVersion,
        artifactDigest: packageBinding.artifactDigest,
        descriptorDigest: stableSha256({moduleDescriptors: 'example'}),
        handlerDigest: stableSha256({moduleHandlers: 'example'}),
    }];
    const definition = {
        ...dynamicDefinitionFixture('binding-owner'),
        capabilityBindings,
        capabilityDigest: stableSha256(capabilityBindings),
        requiredPackageModules,
    };
    const authorizedItem = {
        ref: 'tool:example_read',
        kind: 'tool' as const,
        id: packageBinding.id,
        label: packageBinding.id,
        summary: null,
        descriptorDigest: packageBinding.descriptorDigest,
        packageName: packageBinding.packageName,
        packageVersion: packageBinding.packageVersion,
    };
    const activeBinding = {
        async assertActiveBinding() {
            return undefined;
        },
    };
    const catalog = {
        async getActiveSnapshot() {
            return {
                id: definition.catalogSnapshotId,
                catalogSnapshotHash: definition.catalogSnapshotHash,
            };
        },
        async listPackageModuleSnapshots() {
            return [{
                ...requiredPackageModules[0],
                artifactBase64: 'artifact',
                runtime: {
                    dependencies: [],
                    descriptors: [{binding: packageBinding}],
                },
            }];
        },
    };
    const missingCapability = new DynamicWorkflowDefinitionService(
        {} as never,
        {} as never,
        activeBinding as never,
        {
            async snapshot() {
                return admissionSnapshot(definition, []);
            },
        } as never,
        catalog as never,
        {resolveExact: () => ({})} as never,
    );
    await assert.rejects(
        missingCapability.assertCurrentAdmission(definition),
        (error: unknown) =>
            error instanceof DynamicWorkflowAdmissionError
            && /no longer authorized exactly/u.test(error.message),
    );

    const missingLiveBinding = new DynamicWorkflowDefinitionService(
        {} as never,
        {} as never,
        activeBinding as never,
        {
            async snapshot() {
                return admissionSnapshot(definition, [authorizedItem]);
            },
        } as never,
        catalog as never,
        {
            resolveExact() {
                throw new Error('exact live binding is absent');
            },
        } as never,
    );
    await assert.rejects(
        missingLiveBinding.assertCurrentAdmission(definition),
        (error: unknown) =>
            error instanceof DynamicWorkflowAdmissionError
            && /no exact live package binding/u.test(error.message),
    );

    const missingArtifact = new DynamicWorkflowDefinitionService(
        {} as never,
        {} as never,
        activeBinding as never,
        {
            async snapshot() {
                return admissionSnapshot(definition, [authorizedItem]);
            },
        } as never,
        {
            ...catalog,
            listPackageModuleSnapshots: async () => [],
        } as never,
        {resolveExact: () => ({})} as never,
    );
    await assert.rejects(
        missingArtifact.assertCurrentAdmission(definition),
        (error: unknown) =>
            error instanceof DynamicWorkflowAdmissionError
            && /Exact package artifact/u.test(error.message),
    );
});

void test('dynamic package artifact resolution restores transitive dependencies', async () => {
    const packageArtifact = (
        packageName: string,
        dependencies: readonly string[],
    ) => ({
        packageName,
        packageVersion: '1.0.0',
        artifactDigest: stableSha256({packageName, artifact: true}),
        artifactBase64: Buffer.from(packageName, 'utf8').toString('base64'),
        descriptorDigest: stableSha256({packageName, descriptors: []}),
        handlerDigest: stableSha256({packageName, handlers: []}),
        runtime: {
            dependencies: [...dependencies],
            descriptors: [],
        },
    });
    const owner = packageArtifact('@sprout/resolved-owner', [
        '@sprout/resolved-dependency',
    ]);
    const dependency = packageArtifact('@sprout/resolved-dependency', [
        '@sprout/resolved-leaf',
    ]);
    const leaf = packageArtifact('@sprout/resolved-leaf', []);
    const unrelated = packageArtifact('@sprout/resolved-unrelated', []);
    const fixture = dynamicDefinitionFixture('binding-owner');
    const definition = {
        ...fixture,
        requiredPackageModules: [{
            packageName: owner.packageName,
            packageVersion: owner.packageVersion,
            artifactDigest: owner.artifactDigest,
            descriptorDigest: owner.descriptorDigest,
            handlerDigest: owner.handlerDigest,
        }],
    };
    const service = new DynamicWorkflowDefinitionService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {
            async listPackageModuleSnapshots() {
                return [owner, dependency, leaf, unrelated];
            },
        } as never,
        {} as never,
    );

    const resolved = await service.resolvePackageArtifacts(definition);

    assert.deepEqual(
        resolved.map(({packageName}) => packageName),
        [
            '@sprout/resolved-owner',
            '@sprout/resolved-dependency',
            '@sprout/resolved-leaf',
        ],
    );
});

void test('create_dynamic_workflow persists through the definition service and never launches a workflow', async () => {
    const createInputs: unknown[] = [];
    const bindingKeys: unknown[] = [];
    const definition = dynamicDefinitionFixture(TOOL_BINDING_ID);
    const definitions = {
        async create(input: unknown) {
            createInputs.push(input);
            return definition;
        },
    };
    const conversations = {
        async assertBoundInvocation(key: unknown, scopeId: string | null | undefined) {
            bindingKeys.push({key, scopeId});
            if (scopeId !== workflowMasterConversationScopeId(TOOL_BINDING_ID)) {
                throw new AgentConversationBindingUnavailableError();
            }
            return {
                id: TOOL_BINDING_ID,
                revision: 7,
                expiresAt: new Date('2026-08-12T00:00:00.000Z'),
            };
        },
    };
    const group = new DynamicWorkflowToolGroup(
        {} as never,
        definitions as never,
        conversations as never,
    );
    const context: McpToolContext = {
        agentName: 'workflow-master',
        userId: 'owner-user',
        teamId: 'owner-team',
        scopeId: workflowMasterConversationScopeId(TOOL_BINDING_ID),
    };
    const source = sourceFixture();

    const result = await group.createDynamicWorkflow({workflow: source}, context);

    assert.equal(result.created, true);
    if (result.created) {
        assert.deepEqual(result.ref, {type: 'dynamic', id: definition.id});
    }
    assert.deepEqual(bindingKeys, [{
        key: {
            callerAgent: 'assistant',
            principalUserId: 'owner-user',
            teamId: 'owner-team',
            targetAgent: 'workflow-master',
        },
        scopeId: workflowMasterConversationScopeId(TOOL_BINDING_ID),
    }]);
    assert.deepEqual(createInputs, [{
        ownerUserId: 'owner-user',
        ownerTeamId: 'owner-team',
        conversationBindingId: TOOL_BINDING_ID,
        conversationBindingRevision: 7,
        authorAgentName: 'workflow-master',
        source,
    }]);
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            DynamicWorkflowToolGroup.prototype,
            'runWorkflow',
        ),
        false,
    );
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        DynamicWorkflowToolGroup.prototype,
        'createDynamicWorkflow',
    ) as {
        approval?: string;
        approvalFloor?: string;
        effect?: string;
        idempotent?: boolean;
        surfaces?: readonly string[];
        input?: z.ZodType;
        output?: z.ZodType;
        visibility?: Readonly<{
            requiresUserContext?: boolean;
            allowedAgents?: readonly string[];
        }>;
        annotations?: {readOnlyHint?: boolean};
    } | undefined;
    assert.equal(metadata?.approval, undefined);
    assert.equal(metadata?.approvalFloor, 'none');
    assert.equal(metadata?.effect, 'mutation');
    assert.equal(metadata?.idempotent, true);
    assert.deepEqual(metadata?.surfaces, ['agent']);
    assertNamedStepsToolInput(metadata?.input, 'createDynamicWorkflow');
    assert.ok(metadata?.output);
    assert.deepEqual(metadata?.visibility, {
        requiresUserContext: true,
        allowedAgents: ['workflow-master'],
    });
    assert.equal(metadata?.annotations?.readOnlyHint, false);

    await assert.rejects(
        group.createDynamicWorkflow(
            {workflow: source},
            {...context, scopeId: 'agent-conversation:stale-binding'},
        ),
        AgentConversationBindingUnavailableError,
    );
    assert.equal(createInputs.length, 1);
});

void test('dynamic read Tools publish exact agent-only contracts and policies', () => {
    for (const method of [
        'searchWorkflowCapabilities',
        'getWorkflowCapability',
        'validateDynamicWorkflow',
    ]) {
        const metadata = Reflect.getMetadata(
            TOOL_METADATA_KEY,
            DynamicWorkflowToolGroup.prototype,
            method,
        ) as Readonly<{
            input?: z.ZodType;
            output?: z.ZodType;
            effect?: string;
            idempotent?: boolean;
            approvalFloor?: string;
            surfaces?: readonly string[];
            visibility?: Readonly<{
                requiresUserContext?: boolean;
                allowedAgents?: readonly string[];
            }>;
            annotations?: {readOnlyHint?: boolean};
        }> | undefined;
        assert.ok(metadata?.output, `${method} must publish its exact output contract`);
        if (method === 'validateDynamicWorkflow') {
            assertNamedStepsToolInput(metadata.input, method);
        }
        assert.equal(metadata.effect, 'read');
        assert.equal(metadata.idempotent, true);
        assert.equal(metadata.approvalFloor, undefined);
        assert.deepEqual(metadata.surfaces, ['agent']);
        assert.deepEqual(metadata.visibility, {
            requiresUserContext: true,
            allowedAgents: ['workflow-master'],
        });
        assert.equal(metadata.annotations?.readOnlyHint, true);
    }
});

function deferredVoid(): Readonly<{promise: Promise<void>; resolve: () => void}> {
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
        resolve = complete;
    });
    return {promise, resolve};
}

async function withDefinitionRepository(
    run: (fixture: Readonly<{
        dataSource: DataSource;
        repository: DynamicWorkflowDefinitionRepository;
    }>) => Promise<void>,
): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [AgentConversationBindingEntity, DynamicWorkflowDefinitionEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    serializeSqliteTransactions(dataSource);
    await dataSource.getRepository(AgentConversationBindingEntity).insert([
        conversationBinding('binding-owner', 'owner-user', 'team:owner-team'),
        conversationBinding('binding-other-user', 'other-user', 'team:owner-team'),
        conversationBinding('binding-personal', 'owner-user', 'team:none'),
    ]);
    const repository = new DynamicWorkflowDefinitionRepository(
        dataSource.getRepository(DynamicWorkflowDefinitionEntity),
    );
    try {
        await run({dataSource, repository});
    } finally {
        await dataSource.destroy();
    }
}

function conversationBinding(
    id: string,
    principalUserId: string,
    teamKey: string,
): Partial<AgentConversationBindingEntity> {
    return {
        id,
        callerAgent: 'assistant',
        principalUserId,
        teamKey,
        targetAgent: 'workflow-master',
        headContinuationId: `head:${id}`,
        revision: 1,
        leaseToken: null,
        leaseExpiresAt: null,
        expiresAt: new Date('2026-08-12T00:00:00.000Z'),
    };
}

function ownerLookup(
    conversationBindingId: string,
    ownerUserId: string,
    ownerTeamId: string | null,
) {
    return {conversationBindingId, ownerUserId, ownerTeamId};
}

function bindingRequestWithoutRevision(principalUserId: string) {
    return {
        callerAgent: 'assistant',
        principalUserId,
        teamId: 'owner-team',
        targetAgent: 'workflow-master',
        bindingId: 'binding-owner',
    };
}

function rawPolicyCompiler(): DynamicWorkflowCompilerService {
    return new DynamicWorkflowCompilerService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
    );
}

function sourceFixtureCompiler(): DynamicWorkflowCompilerService {
    const packages = emptyPackageSnapshot();
    return new DynamicWorkflowCompilerService(
        {
            getActiveSnapshot: async () => activeCatalogSnapshot(),
            getContractsFromSnapshot: async () => [],
        } as never,
        {
            activeSnapshot: () => packages,
            activationEpoch: () => 1,
            activationDigest: () => packages.activationDigest,
        } as never,
        {listAll: () => []} as never,
        {} as never,
    );
}

function emptyPackageSnapshot() {
    return {
        modules: [],
        contracts: new Map(),
        entities: new Map(),
        relations: new Map(),
        functions: new Map(),
        validators: new Map(),
        integrations: new Map(),
        tools: new Map(),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: {},
        activationDigest: stableSha256({packages: 'active'}),
    };
}

function packageVisibilityCompiler(
    catalogSnapshot: ReturnType<typeof activeCatalogSnapshot>,
    allowedWorkflows: readonly string[],
): DynamicWorkflowCompilerService {
    const packages = packageVisibilitySnapshot(allowedWorkflows);
    return new DynamicWorkflowCompilerService(
        {
            getActiveSnapshot: async () => catalogSnapshot,
            getContractsFromSnapshot: async () => [],
        } as never,
        {
            activeSnapshot: () => packages,
            activationEpoch: () => 1,
            activationDigest: () => packages.activationDigest,
        } as never,
        {listAll: () => []} as never,
        {checkAccess: () => ({ok: true})} as never,
    );
}

function packageVisibilitySnapshot(allowedWorkflows: readonly string[]) {
    const input = z.object({request: z.string()}).strict();
    const output = z.object({status: z.string()}).strict();
    const descriptor = defineTool({
        id: VISIBILITY_TOOL_ID,
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: [...allowedWorkflows]},
        input,
        output,
        handler(value) {
            return {status: value.request};
        },
    });
    const artifactDigest = stableSha256({
        packageName: VISIBILITY_PACKAGE_NAME,
        packageVersion: VISIBILITY_PACKAGE_VERSION,
        artifact: true,
    });
    const descriptorDigest = stableSha256({
        packageName: VISIBILITY_PACKAGE_NAME,
        allowedWorkflows,
    });
    const handlerDigest = stableSha256({
        packageName: VISIBILITY_PACKAGE_NAME,
        handler: VISIBILITY_TOOL_ID,
    });
    const binding = Object.freeze({
        packageName: VISIBILITY_PACKAGE_NAME,
        packageVersion: VISIBILITY_PACKAGE_VERSION,
        artifactDigest,
        kind: 'tool' as const,
        id: descriptor.id,
        descriptorDigest,
        handlerDigest,
    });
    const loaded = Object.freeze({
        packageName: VISIBILITY_PACKAGE_NAME,
        packageVersion: VISIBILITY_PACKAGE_VERSION,
        artifactDigest,
        descriptorDigest,
        handlerDigest,
        binding,
        descriptor,
        schemas: Object.freeze({
            input: materializePackageZodSchema(
                input,
                syntheticPackageSchemaId(
                    VISIBILITY_PACKAGE_NAME,
                    'tool',
                    VISIBILITY_TOOL_ID,
                    'input',
                ),
                'input',
            ),
            output: materializePackageZodSchema(
                output,
                syntheticPackageSchemaId(
                    VISIBILITY_PACKAGE_NAME,
                    'tool',
                    VISIBILITY_TOOL_ID,
                    'output',
                ),
                'output',
            ),
        }),
    });
    const module = Object.freeze({
        packageName: VISIBILITY_PACKAGE_NAME,
        packageVersion: VISIBILITY_PACKAGE_VERSION,
        dependencies: Object.freeze([VISIBILITY_DEPENDENCY_NAME]),
        artifactDigest,
        artifactBase64: Buffer.from(VISIBILITY_PACKAGE_NAME, 'utf8').toString('base64'),
        descriptorDigest,
        handlerDigest,
        handlerRuntime: 'live_nest' as const,
        definition: defineSproutPackage({tools: [descriptor]}),
        descriptors: Object.freeze([loaded]),
    });
    const dependencyModule = emptyVisibilityPackageModule(
        VISIBILITY_DEPENDENCY_NAME,
        [VISIBILITY_TRANSITIVE_DEPENDENCY_NAME],
    );
    const transitiveDependencyModule = emptyVisibilityPackageModule(
        VISIBILITY_TRANSITIVE_DEPENDENCY_NAME,
        [],
    );
    const unrelatedModule = emptyVisibilityPackageModule(
        VISIBILITY_UNRELATED_PACKAGE_NAME,
        [],
    );
    return {
        ...emptyPackageSnapshot(),
        modules: [
            module,
            dependencyModule,
            transitiveDependencyModule,
            unrelatedModule,
        ],
        tools: new Map([[descriptor.id, loaded]]),
        activationDigest: VISIBILITY_PACKAGE_ACTIVATION_DIGEST,
    };
}

function emptyVisibilityPackageModule(
    packageName: string,
    dependencies: readonly string[],
) {
    const artifactDigest = stableSha256({packageName, artifact: true});
    return Object.freeze({
        packageName,
        packageVersion: VISIBILITY_PACKAGE_VERSION,
        dependencies: Object.freeze([...dependencies]),
        artifactDigest,
        artifactBase64: Buffer.from(packageName, 'utf8').toString('base64'),
        descriptorDigest: stableSha256({packageName, descriptors: []}),
        handlerDigest: stableSha256({packageName, handlers: []}),
        handlerRuntime: 'live_nest' as const,
        definition: defineSproutPackage({}),
        descriptors: Object.freeze([]),
    });
}

function activeCatalogSnapshot() {
    return {
        id: 'catalog-snapshot-1',
        catalogSnapshotHash: stableSha256({catalog: 'active'}),
        status: 'active' as const,
        engineVersion: '3.2.0',
        sourceConfigDigest: stableSha256({config: 'active'}),
        builtAt: new Date(CREATED_AT),
        activatedAt: new Date(CREATED_AT),
    };
}

function workflowCatalogItem(
    name: string,
    entrypoint: boolean,
    snapshot: ReturnType<typeof activeCatalogSnapshot>,
) {
    return {
        id: `config:${name}`,
        catalogSnapshotId: snapshot.id,
        catalogSnapshotHash: snapshot.catalogSnapshotHash,
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        name,
        entrypoint,
        description: `${name} description`,
        goal: null,
        assistantGuide: null,
        sourcePath: `workflows/${name}/workflow.yaml`,
        yamlDigest: stableSha256({yaml: name}),
        graphDigest: stableSha256({graph: name}),
        inputSchema: closedObjectSchema({request: {type: 'string'}}),
        outputSchema: closedObjectSchema({status: {type: 'string'}}),
        packageRuntimePolicy: {},
        packagePolicyDigest: stableSha256({policy: name}),
        builtAt: new Date(CREATED_AT),
    };
}

function validationRequest(source: Record<string, unknown>) {
    return {
        ownerUserId: 'owner-user',
        ownerTeamId: 'owner-team',
        conversationBindingId: 'binding-owner',
        conversationBindingRevision: 1,
        authorAgentName: 'workflow-master' as const,
        source,
    };
}

function sourceFixture(): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'dynamic-definition-test',
        description: DESCRIPTION,
        entrypoint: true,
        agents: {},
        inputSchema: closedObjectSchema({request: {type: 'string'}}),
        outputSchema: closedObjectSchema({status: {type: 'string'}}),
        steps: {result: {value: {status: 'ready'}}},
        returns: {status: 'ready'},
    };
}

function validatedDefinitionFixture() {
    const envelope = definitionEnvelope();
    const {id, provenance, ...validated} = envelope;
    void id;
    void provenance;
    return {
        ...validated,
        workflowName: 'dynamic-definition-test',
        description: DESCRIPTION,
    };
}

function dynamicDefinitionFixture(conversationBindingId: string) {
    const envelope = definitionEnvelope({conversationBindingId});
    return {
        ...envelope,
        origin: {
            type: 'dynamic-v1' as const,
            definitionId: envelope.id,
            digest: envelope.definitionDigest,
        },
        workflowName: 'dynamic-definition-test',
        description: DESCRIPTION,
        createdAt: new Date(envelope.provenance.createdAt),
    };
}

function admissionSnapshot(
    definition: Readonly<{
        catalogSnapshotId: string;
        catalogSnapshotHash: string;
        packageActivationDigest: string;
        capabilityDigest: string;
    }>,
    items: readonly Readonly<Record<string, unknown>>[],
) {
    return {
        catalogSnapshotId: definition.catalogSnapshotId,
        catalogSnapshotHash: definition.catalogSnapshotHash,
        packageActivationDigest: definition.packageActivationDigest,
        capabilityDigest: definition.capabilityDigest,
        items,
    };
}

function definitionEnvelope(
    provenance: Readonly<{
        conversationBindingId?: string;
        ownerUserId?: string;
        ownerTeamId?: string | null;
    }> = {},
    workflowName = 'dynamic-definition-test',
): DynamicWorkflowPersistedEnvelope {
    const source = {...sourceFixture(), name: workflowName};
    const materialized = materializeDynamicWorkflowDsl(source);
    const compiledGraph = compileParsedDynamicWorkflowDsl(materialized);
    const contracts = materialized.inlineContracts.map((contract) => {
        const schemaDigest = stableSha256(contract.schema);
        return {
            contractId: contract.contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contract.contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
            schema: contract.schema,
        };
    });
    const inputSchema = contracts.find(({contractId}) =>
        contractId === compiledGraph.inputSchema
    )?.schema;
    const outputSchema = contracts.find(({contractId}) =>
        contractId === compiledGraph.outputSchema
    )?.schema;
    assert.ok(inputSchema);
    assert.ok(outputSchema);
    const agents: never[] = [];
    const agentBindings: never[] = [];
    const capabilityBindings: never[] = [];
    return DynamicWorkflowPersistedEnvelopeSchema.parse({
        version: 1,
        id: randomUUID(),
        source,
        sourceDigest: stableSha256(source),
        definitionDigest: compiledGraph.definitionDigest,
        graphDigest: compiledGraph.graphDigest,
        catalogSnapshotId: 'catalog-snapshot-1',
        catalogSnapshotHash: stableSha256({catalog: 'snapshot-1'}),
        packageActivationDigest: stableSha256({packages: 'activation-1'}),
        capabilityDigest: stableSha256(capabilityBindings),
        capabilityBindings,
        inputSchema,
        outputSchema,
        definition: {
            compiledGraph,
            engineContracts: [],
            agents,
            agentsDigest: stableSha256(agents),
            agentBindings,
            agentBindingsDigest: stableSha256(agentBindings),
        },
        reachableDefinitions: [],
        contracts,
        requiredPackageModules: [],
        provenance: {
            source: 'workflow-master',
            authorAgentName: 'workflow-master',
            ownerUserId: provenance.ownerUserId ?? 'owner-user',
            ownerTeamId: provenance.ownerTeamId === undefined
                ? 'owner-team'
                : provenance.ownerTeamId,
            conversationBindingId:
                provenance.conversationBindingId ?? 'binding-owner',
            conversationBindingRevision: 1,
            createdAt: CREATED_AT,
        },
    });
}

function definitionEnvelopeWithForbiddenAgentPolicy(): DynamicWorkflowPersistedEnvelope {
    const envelope = definitionEnvelope();
    const agents = [AgentConfigSchema.parse({
        schemaVersion: 2,
        name: 'commit-reader',
        identity: {
            description: 'Reads a narrow commit slice.',
            task: 'List commits without time, author, or file filters.',
        },
        runtime: {mode: 'direct'},
        tools: [{
            list_commits: {
                args: {
                    since: {forbidden: true},
                    until: {forbidden: true},
                    author: {forbidden: true},
                    filePath: {forbidden: true},
                },
            },
        }],
        requiredIntegrations: ['gitlab'],
    })];
    return DynamicWorkflowPersistedEnvelopeSchema.parse({
        ...envelope,
        definition: {
            ...envelope.definition,
            agents,
            agentsDigest: stableSha256(agents),
        },
    });
}

function closedObjectSchema(
    properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
) {
    return {
        type: 'object',
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
    };
}

function testSchemaProperties(schema: z.ZodType): Readonly<Record<
    string,
    Readonly<{
        description?: string;
        anyOf?: readonly Readonly<{type?: string}>[];
    }>
>> {
    const jsonSchema = z.toJSONSchema(schema, {target: 'draft-2020-12'});
    return (jsonSchema.properties ?? {}) as unknown as Readonly<Record<
        string,
        Readonly<{
            description?: string;
            anyOf?: readonly Readonly<{type?: string}>[];
        }>
    >>;
}

function assertNamedStepsToolInput(schema: z.ZodType | undefined, method: string): void {
    assert.ok(schema, `${method} must publish its exact input contract`);
    assert.match(
        testSchemaProperties(schema).workflow?.description ?? '',
        /steps must be a non-empty object keyed by step id.*must not contain an id field/u,
    );
}
