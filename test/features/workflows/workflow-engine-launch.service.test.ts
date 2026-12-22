import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import type {SproutTool} from '@sprout/sdk';
import type {DataSource, EntityManager, Repository} from 'typeorm';
import {
    AgentConfigSchema,
    type AgentConfig,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {
    UserIdentityEntity,
} from '../../../src/features/identity/users/entities/user-identity.entity';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {TeamModulePolicyService} from '../../../src/features/modules';
import type {
    AgentConversationSessionService,
} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import {
    AgentConversationBindingEntity,
} from '../../../src/features/agents/llm/sessions/agent-conversation-binding.entity';
import type {WorkflowActionAdapterRegistry} from '../../../src/features/workflows/engine/actions';
import type {
    WorkflowActionAdapterAdmission,
} from '../../../src/features/workflows/engine/action-admission';
import type {
    ActiveWorkflowDefinition,
    PackageRuntimeRegistryService,
    WorkflowCatalogRegistryService,
} from '../../../src/features/workflows/catalog';
import {
    parsePackageModuleArtifactSnapshot,
    type LoadedPackageDescriptor,
    type LoadedPackageModule,
    type PackageModuleArtifactSnapshot,
    type PackageRuntimeBinding,
} from '../../../src/features/workflows/catalog/package-module-loader';
import type {
    PackageInvocationConfigSnapshot,
} from '../../../src/features/workflows/catalog/package-invocation-config';
import {
    COMPILED_WORKFLOW_GRAPH_VERSION,
    compileDynamicWorkflowDsl as compileDynamicWorkflowDslSource,
    compileWorkflowDsl as compileWorkflowDslSource,
    WorkflowCompilationError,
    type WorkflowResolvedToolDescriptor,
    type WorkflowCompilationOptions,
    type WorkflowExpressionProgramEnvironmentRequest,
} from '../../../src/features/workflows/engine/compiler';
import {
    stableJson,
    stableSha256,
    workflowRuntimeStepId,
} from '../../../src/features/workflows/engine/common';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {
    resolveWorkflowAgentLlmBinding,
    WorkflowAgentLlmResolutionError,
} from '../../../src/features/workflows/engine/agent-llm-resolution';
import {
    WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY,
    WorkflowEngineExecutableSnapshotSchema,
    WorkflowEngineLaunchError,
    WorkflowEngineLaunchRequestSchema,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {
    WorkflowLiveExecutableRegistryService,
} from '../../../src/features/workflows/engine/runtime/workflow-live-executable-registry.service';
import type {
    DynamicWorkflowDefinitionService,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-definition.service';
import {
    DynamicWorkflowDefinitionEntity,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-definition.entity';
import {
    DynamicWorkflowPersistedEnvelopeSchema,
    type DynamicWorkflowDefinition,
} from '../../../src/features/workflows/dynamic/dynamic-workflow.contracts';
import {
    createDynamicWorkflowLaunchApprovalAttestation,
    DynamicWorkflowLaunchApprovalAttestationSchema,
    dynamicWorkflowLaunchApprovalGrantSubject,
    resolveWorkflowActionSetExecutionApproval,
} from '../../../src/features/workflows/engine/dynamic-action-approval';
import type {
    WorkflowZodRuntimeRegistryService,
} from '../../../src/features/workflows/engine/runtime/workflow-zod-runtime-registry.service';
import {
    ZodContractRegistry,
} from '../../../src/features/workflows/engine/zod-contract-registry';
import type {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {
    WorkflowBudgetAccountEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {
    WorkflowStepStateEntity,
} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import type {
    PackageRuntimeBridgeService,
} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';
import {
    ENGINE_STORAGE_ACTION_DESCRIPTORS,
    STORAGE_ACTION_OPERATIONS,
} from '../../../src/features/workflows/tools/storage-workflow-action-descriptors';
import {
    STORAGE_INSPECT_WORKSPACE_TOOL,
    resolveWorkflowEngineToolCompilationDescriptor,
    workflowEngineContractArtifact,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {
    WorkflowInputValidatorFailureError,
} from '../../../src/features/workflows/validators/workflow-input-validator.decorator';
import type {
    WorkflowInputValidatorRegistryService,
} from '../../../src/features/workflows/validators/workflow-input-validator-registry.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {
    WorkflowRunRelation,
    WorkflowRunRelationService,
} from '../../../src/features/workflows/engine/state/workflow-run-relation.service';
import type {
    WorkflowRunReportService,
} from '../../../src/features/workflows/engine/state/workflow-run-report.service';

function compileWorkflowDsl(
    input: unknown,
    options: WorkflowCompilationOptions = {},
) {
    return compileWorkflowDslSource(input, {
        ...options,
        resolveZodEnvironment: options.resolveZodEnvironment ?? testScriptEnvironment,
    });
}

function compileDynamicWorkflowDsl(
    input: unknown,
    options: WorkflowCompilationOptions = {},
) {
    return compileDynamicWorkflowDslSource(input, {
        ...options,
        resolveZodEnvironment: options.resolveZodEnvironment ?? testScriptEnvironment,
    });
}

function testScriptEnvironment(_request: WorkflowExpressionProgramEnvironmentRequest) {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{task: string; askQuestion: boolean; includeChild: boolean; publish: boolean; responders: string[]; runAgent: boolean; runFunction: boolean}'},
            {name: 'item', type: 'unknown'},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: '{approval: {output: unknown}; checkout: {output: unknown}; child: {output: unknown}; childReview: {output: unknown}; clarify: {output: unknown}; mutate: {output: unknown}; result: {output: unknown}; review: {output: unknown}; storage: {output: unknown}}'},
        ],
    });
}

function testActionDescriptorDigest(operation: string): string {
    return stableSha256({kind: 'test_action', operation});
}

function testMutationToolDescriptor(
    operation: string,
    requiredApproval: 'none' | 'normal' | 'critical' = 'normal',
    integrationIds: readonly string[] = [],
): WorkflowResolvedToolDescriptor {
    const contract = (usage: 'request' | 'inspection' | 'result') => {
        const schema = testActionContractSchema(operation, usage);
        const contractId = schema.$id;
        const schemaDigest = stableSha256(schema);
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: 'mutation',
        idempotent: true,
        surfaces: ['workflow'],
        integrationIds,
        descriptorDigest: testActionDescriptorDigest(operation),
        requiredApproval,
        packageRuntimeBinding: testPackageMutationToolBinding(operation),
        input: contract('request'),
        inspection: contract('inspection'),
        output: contract('result'),
    };
}

function testReadPackageToolDescriptor(toolId: string): WorkflowResolvedToolDescriptor {
    const contract = (usage: 'request' | 'result') => {
        const schema = testActionContractSchema(toolId, usage);
        const contractId = schema.$id;
        const schemaDigest = stableSha256(schema);
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        integrationIds: [],
        descriptorDigest: testActionDescriptorDigest(toolId),
        requiredApproval: null,
        packageRuntimeBinding: testPackageMutationToolBinding(toolId),
        input: contract('request'),
        inspection: null,
        output: contract('result'),
    };
}

function testReadToolDescriptor(toolId: string): WorkflowResolvedToolDescriptor {
    const input = testActionContractSchema(toolId, 'request');
    const output = testActionContractSchema(toolId, 'result');
    const identity = (schema: Readonly<{$id: string}>) => {
        const schemaDigest = stableSha256(schema);
        return {
            contractId: schema.$id,
            schemaDigest,
            effectiveSchemaId:
                `${schema.$id}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        descriptorDigest: stableSha256({kind: 'test_read_tool', toolId}),
        requiredApproval: null,
        packageRuntimeBinding: null,
        input: identity(input),
        inspection: null,
        output: identity(output),
    };
}

function compiledToolInspectionContract(
    descriptor: {inspection?: {contractId: string} | null} | undefined,
): {contractId: string} | null {
    return descriptor?.inspection ?? null;
}

function testActionContractSchema(
    operation: string,
    usage: 'request' | 'inspection' | 'result',
) {
    return {
        $id: `sprout://contracts/${operation}-${usage}`,
        type: 'object',
        additionalProperties: true,
    } as const;
}

function testPackageMutationToolBinding(operation: string) {
    return {
        packageName: '@sprout/workflows-test-actions',
        packageVersion: '1.0.0',
        artifactDigest: stableSha256({kind: 'test_action_artifact'}),
        kind: 'tool' as const,
        id: operation,
        descriptorDigest: testActionDescriptorDigest(operation),
        handlerDigest: stableSha256({kind: 'test_action_handler', operation}),
    };
}

function testPackageMutationAgentTool(operation: string): McpToolDefinition {
    const toolBinding = testPackageMutationToolBinding(operation);
    return {
        name: operation,
        description: operation,
        parameters: z.object({}).strict(),
        output: z.object({}).strict(),
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        approval: 'normal',
        requiredIntegrations: [],
        annotations: {readOnlyHint: false},
        module: {moduleId: toolBinding.packageName, kind: 'tool', capability: operation},
        packageRuntime: {
            toolBinding,
            surfaces: ['agent', 'workflow'],
            mutation: {
                toolId: operation,
                toolBinding,
                capabilityDigest: toolBinding.descriptorDigest,
                requiredApproval: 'normal',
                requiredIntegrations: [],
            },
            parseInput: (value) => value,
            parseOutput: (value) => value,
        },
        async handler() {
            throw new Error('Package mutation handlers are not invoked directly.');
        },
    };
}

function testPackageModuleArtifactSnapshot(
    packageName: string,
    packageVersion: string,
): PackageModuleArtifactSnapshot {
    return parsePackageModuleArtifactSnapshot({
        packageName,
        packageVersion,
        artifactDigest: stableSha256({
            kind: 'test_package_module_artifact',
            packageName,
            packageVersion,
        }),
        artifactBase64: Buffer.from(
            `module.exports = ${JSON.stringify({packageName, packageVersion})};`,
        ).toString('base64'),
        descriptorDigest: stableSha256({
            kind: 'test_package_module_descriptor',
            packageName,
            packageVersion,
        }),
        handlerDigest: stableSha256({
            kind: 'test_package_module_handler',
            packageName,
            packageVersion,
        }),
        runtime: {
            dependencies: [],
            descriptors: [],
        },
    });
}

function testExecutablePackageArtifact(
    bindings: readonly PackageRuntimeBinding[],
    integrationIds: readonly string[] = [],
): PackageModuleArtifactSnapshot {
    const first = bindings[0];
    assert.ok(first);
    const integrationBindings = integrationIds.map((id) => ({
        ...first,
        kind: 'integration' as const,
        id,
        descriptorDigest: stableSha256({kind: 'integration', id}),
        handlerDigest: stableSha256({kind: 'integration-handler', id}),
    }));
    return parsePackageModuleArtifactSnapshot({
        packageName: first.packageName,
        packageVersion: first.packageVersion,
        artifactDigest: first.artifactDigest,
        artifactBase64: Buffer.from(
            `module.exports = ${JSON.stringify({packageName: first.packageName})};`,
        ).toString('base64'),
        descriptorDigest: stableSha256({
            kind: 'test_executable_package_descriptor',
            packageName: first.packageName,
            bindings,
            integrationIds,
        }),
        handlerDigest: stableSha256({
            kind: 'test_executable_package_handler',
            packageName: first.packageName,
            bindings,
            integrationIds,
        }),
        runtime: {
            dependencies: [],
            descriptors: [...bindings, ...integrationBindings]
                .sort((left, right) =>
                    left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id)
                )
                .map((binding) => ({binding, schemas: {}})),
        },
    });
}

function testPackageInvocationFixture(
    definition: Pick<ActiveWorkflowDefinition, 'packageName' | 'packageVersion'>,
): Readonly<{
    packageModuleArtifact: PackageModuleArtifactSnapshot;
    packageInvocationConfig: PackageInvocationConfigSnapshot;
}> {
    const schemaRevision = stableSha256({
        kind: 'test_package_invocation_config_schema',
    });
    const baseArtifact = testPackageModuleArtifactSnapshot(
        definition.packageName,
        definition.packageVersion,
    );
    const packageModuleArtifact = parsePackageModuleArtifactSnapshot({
        ...baseArtifact,
        runtime: {
            ...baseArtifact.runtime,
            invocation: {
                schemas: {
                    config: {
                        source: 'zod',
                        contractId: 'sprout://contracts/test-package-config',
                        schemaDigest: schemaRevision,
                        effectiveSchemaId:
                            `sprout://contracts/test-package-config#sha256=${schemaRevision.slice('sha256:'.length)}`,
                        jsonSchema: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                endpoint: {type: 'string'},
                                token: {type: 'string'},
                            },
                            required: ['endpoint', 'token'],
                        },
                    },
                },
                configRevision: schemaRevision,
            },
        },
    });
    const packageInvocationConfig: PackageInvocationConfigSnapshot = {
        packageName: definition.packageName,
        packageVersion: definition.packageVersion,
        artifactDigest: packageModuleArtifact.artifactDigest,
        schemaRevision,
        configRevision: stableSha256({
            schemaRevision,
            endpoint: 'https://integration.example.test',
        }),
        config: {
            endpoint: 'https://integration.example.test',
            token: 'package-secret-token',
        },
    };
    return {
        packageModuleArtifact,
        packageInvocationConfig,
    };
}

type TestPackageMutationBindingOverride =
    Omit<Partial<ReturnType<typeof testPackageMutationToolBinding>>, 'kind'>
    & Readonly<{kind?: 'integration' | 'tool'}>;

function testEngineActionAdmission(
    operation: string,
): WorkflowActionAdapterAdmission {
    const contracts = testMutationToolDescriptor(operation);
    const descriptorIdentity = {
        namespace: 'test',
        descriptorVersion: 1,
        operation,
        requestContractId: contracts.input.contractId,
        requestSchemaDigest: contracts.input.schemaDigest,
        resultContractId: contracts.output.contractId,
        resultSchemaDigest: contracts.output.schemaDigest,
        requiredApproval: 'critical' as const,
        requestBindingRef: null,
    };
    const descriptor = {
        ...descriptorIdentity,
        descriptorDigest: stableSha256(descriptorIdentity),
    };
    return {
        capabilityDigest: stableSha256({
            kind: 'engine_builtin_action_admission',
            descriptorDigest: descriptor.descriptorDigest,
            requiredIntegrations: [],
        }),
        requiredIntegrations: [],
        requiredApproval: 'critical',
        requestBindingRef: null,
        engineDescriptor: descriptor,
    };
}

class TestCipher {
    isReady(): boolean {
        return true;
    }

    encrypt(plaintext: string): string {
        return plaintext;
    }

    decrypt(value: string): string {
        return value;
    }
}

class TestRunRepository {
    readonly saved: WorkflowRunEntity[] = [];

    create(input: Partial<WorkflowRunEntity>): WorkflowRunEntity {
        return input as WorkflowRunEntity;
    }

    async save(entity: WorkflowRunEntity): Promise<WorkflowRunEntity> {
        this.saved.push(entity);
        return entity;
    }

    async findOne(input: {
        where: Partial<WorkflowRunEntity>;
    }): Promise<WorkflowRunEntity | null> {
        return this.saved.find((entity) =>
            Object.entries(input.where).every(([key, value]) =>
                entity[key as keyof WorkflowRunEntity] === value
            )
        ) ?? null;
    }

    async findOneBy(where: Partial<WorkflowRunEntity>): Promise<WorkflowRunEntity | null> {
        return this.findOne({where});
    }
}

class MissThenFindRunRepository extends TestRunRepository {
    findCalls = 0;

    constructor(private readonly winner: WorkflowRunEntity) {
        super();
    }

    override async findOne(input: {
        where: Partial<WorkflowRunEntity>;
    }): Promise<WorkflowRunEntity | null> {
        this.findCalls += 1;
        if (this.findCalls === 1) return null;
        return Object.entries(input.where).every(([key, value]) =>
            this.winner[key as keyof WorkflowRunEntity] === value
        ) ? this.winner : null;
    }
}

class TestBudgetRepository {
    readonly saved: WorkflowBudgetAccountEntity[] = [];

    create(input: Partial<WorkflowBudgetAccountEntity>): WorkflowBudgetAccountEntity {
        return input as WorkflowBudgetAccountEntity;
    }

    async save(entity: WorkflowBudgetAccountEntity): Promise<WorkflowBudgetAccountEntity> {
        this.saved.push(entity);
        return entity;
    }
}

class AbortingBudgetRepository extends TestBudgetRepository {
    constructor(private readonly controller: AbortController) {
        super();
    }

    override async save(
        entity: WorkflowBudgetAccountEntity,
    ): Promise<WorkflowBudgetAccountEntity> {
        const saved = await super.save(entity);
        this.controller.abort(new Error('request ended during persistence'));
        return saved;
    }
}

class TestStepRepository {
    readonly saved: WorkflowStepStateEntity[] = [];

    async findOneBy(
        where: Partial<WorkflowStepStateEntity>,
    ): Promise<WorkflowStepStateEntity | null> {
        return this.saved.find((entity) =>
            Object.entries(where).every(([key, value]) =>
                entity[key as keyof WorkflowStepStateEntity] === value
            )
        ) ?? null;
    }
}

void test('launch request independently validates idempotency pairs and channel delivery', () => {
    const idempotencyCases = [
        {scope: undefined, key: undefined, valid: true},
        {scope: 'scope-1', key: undefined, valid: false},
        {scope: undefined, key: 'key-1', valid: false},
        {scope: 'scope-1', key: 'key-1', valid: true},
    ] as const;
    for (const idempotency of idempotencyCases) {
        for (const hasDestination of [false, true]) {
            const parsed = WorkflowEngineLaunchRequestSchema.safeParse({
                workflowName: 'example',
                userId: 'user-1',
                inputs: {task: 'inspect'},
                resultDelivery: 'channel',
                destination: hasDestination
                    ? slackDestination('user-1')
                    : null,
                ...(idempotency.scope === undefined
                    ? {}
                    : {idempotencyScope: idempotency.scope}),
                ...(idempotency.key === undefined
                    ? {}
                    : {idempotencyKey: idempotency.key}),
            });
            assert.equal(
                parsed.success,
                idempotency.valid && hasDestination,
                `scope=${String(idempotency.scope)} key=${String(idempotency.key)} `
                + `destination=${hasDestination}`,
            );
        }
    }
});

void test('launch request accepts alias-keyed exact connection selection and rejects legacy bindings', () => {
    const baseRequest = {
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    };
    assert.deepEqual(WorkflowEngineLaunchRequestSchema.parse({
        ...baseRequest,
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }).integrationConnections, {jira: 'jira-connection-ref-1'});
    assert.equal(WorkflowEngineLaunchRequestSchema.safeParse({
        ...baseRequest,
        connectionBindings: {jira: {source: 'user'}},
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }).success, false);
    assert.equal(WorkflowEngineLaunchRequestSchema.parse({
        ...baseRequest,
        integrationConnections: {},
    }).integrationConnections, undefined);
});

void test('launch rejects exact connection selections for unknown workflow aliases', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });

    assert.deepEqual(await service.checkAvailability({
        workflowName: 'example',
        userId: 'user-1',
        connectionBindings: {jira: {source: 'user'}},
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }), {canRun: false, reasonCode: 'invalid_request'});

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            integrationConnections: {jira: 'jira-connection-ref-1'},
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request'
            && /unknown workflow aliases: jira\./u.test(error.message)
            && /declares no integration aliases/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);

    // A provider name is the obvious wrong guess, so the rejection has to name
    // the aliases this workflow actually declares.
    const aliased = createService({
        definition: requestBoundStorageWorkflowDefinition(),
        repository: new TestRunRepository(),
        cipher: new TestCipher(),
        actionOperations: ['gitlab_publish', STORAGE_ACTION_OPERATIONS.checkout],
        actionRequiredIntegrations: {gitlab_publish: ['gitlab']},
        actionAdmissions: {
            [STORAGE_ACTION_OPERATIONS.checkout]:
                ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.checkout].admission,
        },
        packageModuleArtifacts: [testExecutablePackageArtifact(
            [testPackageMutationToolBinding('gitlab_publish')],
            ['gitlab'],
        )],
    });
    await assert.rejects(
        aliased.launch({
            workflowName: 'request-bound-storage',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            integrationConnections: {gitlab: 'gitlab-connection-ref-1'},
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request'
            && /unknown workflow aliases: gitlab\./u.test(error.message)
            && /Declared aliases: source \(gitlab\)\./u.test(error.message),
    );
});

void test('launch requires an exact selection for every alias that shares a provider', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(undefined, true, {
            source: 'gitlab',
            mirror: 'gitlab',
        }),
        repository,
        cipher: new TestCipher(),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            integrationConnections: {source: 'gitlab-ref-1'},
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request'
            && /multiple "gitlab" aliases/u.test(error.message)
            && /"mirror"/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('launch persists only a canonical source agent run owned by the caller and team outside workflow context', async () => {
    for (const source of [{teamId: 'team-1', principalUserId: 'user-1'},
        {teamId: 'foreign', principalUserId: 'user-1'}, {teamId: 'team-1', principalUserId: 'other-user'}]) {
        const repository = new TestRunRepository();
        const service = createService({definition: valueWorkflowDefinition(), repository, cipher: new TestCipher(),
            users: {'user-1': {role: 'user', teamId: 'team-1'}}, sourceAgentRuns: [{id: 41, ...source}]});
        const launch = service.launch({workflowName: 'example', userId: 'user-1', sourceAgentRunId: 41, inputs: {task: 'inspect'}});
        if (source.teamId === 'team-1' && source.principalUserId === 'user-1') {
            await launch;
            assert.equal(repository.saved[0].sourceAgentRunId, 41);
            assert.deepEqual(JSON.parse(repository.saved[0].callerContextJson ?? '{}'), {});
        } else {
            await assert.rejects(launch, /source agent run/u);
            assert.equal(repository.saved.length, 0);
        }
    }
});

void test('launch request accepts only bounded immutable trigger ancestry', () => {
    const baseRequest = {
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    };
    const parsed = WorkflowEngineLaunchRequestSchema.parse({
        ...baseRequest,
        triggerAncestry: ['trigger-a', 'trigger-b'],
    });
    assert.deepEqual(parsed.triggerAncestry, ['trigger-a', 'trigger-b']);
    assert.equal(Object.isFrozen(parsed.triggerAncestry), true);
    assert.equal(WorkflowEngineLaunchRequestSchema.safeParse({
        ...baseRequest,
        triggerAncestry: ['trigger-a', 'trigger-a'],
    }).success, false);
    assert.equal(WorkflowEngineLaunchRequestSchema.safeParse({
        ...baseRequest,
        triggerAncestry: Array.from({length: 17}, (_, index) => `trigger-${index}`),
    }).success, false);
});

void test('launch request strips engine-owned workflow lineage from caller context', () => {
    const parsed = WorkflowEngineLaunchRequestSchema.parse({
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        context: {
            rootWorkflowRunId: 'caller-controlled-root',
            businessKey: 'caller-owned-value',
        },
    });

    assert.deepEqual(parsed.context, {businessKey: 'caller-owned-value'});
});

void test('launch constraints reject an aborted request before persistence', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });
    const controller = new AbortController();
    controller.abort(new Error('eval request ended'));

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, {
            signal: controller.signal,
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'admission_failed',
    );
    assert.equal(repository.saved.length, 0);
});

void test('launch abort after run and budget writes rolls the transaction back before commit', async () => {
    const repository = new TestRunRepository();
    const controller = new AbortController();
    const transactionEvents: string[] = [];
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        budgetRepository: new AbortingBudgetRepository(controller),
        cipher: new TestCipher(),
        transactionEvents,
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, {
            signal: controller.signal,
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'admission_failed',
    );
    assert.deepEqual(transactionEvents, [
        'transaction:start',
        'run:save',
        'transaction:rollback',
    ]);
});

void test('evaluation launch pins an internal workflow without exposing it as an entrypoint', async (t) => {
    const originalNodeEnvironment = process.env.NODE_ENV;
    t.after(() => {
        if (originalNodeEnvironment === undefined) {
            delete process.env.NODE_ENV;
            return;
        }
        process.env.NODE_ENV = originalNodeEnvironment;
    });
    process.env.NODE_ENV = 'production';
    const evalUserId = 'eval:workflow:run-1';
    const definition = valueWorkflowDefinition(undefined, false);
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const snapshotLookups: string[] = [];
    const wrongEvaluationAuthority = Symbol('wrong-evaluation-authority');
    const service = createService({
        definition,
        repository,
        cipher,
        snapshotLookups,
        users: {
            [evalUserId]: {
                role: 'user',
                teamId: 'eval',
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'workflow_not_found',
    );
    await assert.rejects(
        service.launchEvaluationWorkflow({
            workflowName: definition.name,
            userId: evalUserId,
            inputs: {task: 'inspect'},
        }, WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request'
            && error.message === 'Workflow evaluation launch authority is invalid.',
    );
    process.env.NODE_ENV = 'test';
    await assert.rejects(
        service.launchEvaluationWorkflow({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request',
    );
    await assert.rejects(
        service.launchEvaluationWorkflow({
            workflowName: definition.name,
            userId: evalUserId,
            teamId: 'production-team',
            inputs: {task: 'inspect'},
        }, WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request',
    );
    await assert.rejects(
        service.launchEvaluationWorkflow({
            workflowName: definition.name,
            userId: evalUserId,
            inputs: {task: 'inspect'},
        }, wrongEvaluationAuthority as never),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request'
            && error.message === 'Workflow evaluation launch authority is invalid.',
    );
    assert.equal(repository.saved.length, 0);

    const launched = await service.launchEvaluationWorkflow({
        workflowName: definition.name,
        userId: evalUserId,
        teamId: 'eval',
        inputs: {task: 'inspect'},
    }, WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY);

    assert.equal(launched.envelope.status, 'queued');
    assert.equal(launched.workflowConfigId, definition.id);
    assert.equal(launched.catalogSnapshotId, definition.catalogSnapshotId);
    assert.deepEqual(
        JSON.parse(stableJson(launched.acceptedInputs)),
        {task: 'inspect', attempts: 2},
    );
    assert.deepEqual(snapshotLookups, [`${definition.catalogSnapshotId}:${definition.name}`]);
    assert.equal(repository.saved.length, 1);
    const stored = repository.saved[0];
    assert.ok(stored);
    assert.equal(stored.scope, 'team');
    assert.equal(stored.ownerUserId, null);
    assert.equal(stored.direction, 'eval');
    const executableSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(
        JSON.parse(cipher.decrypt(stored.executableSnapshotJson)) as unknown,
    );
    assert.equal(executableSnapshot.graph.entrypoint, false);
    assert.equal(executableSnapshot.resultDelivery, 'none');
});

void test('catalog-backed admission applies input defaults, reduces policy and queues an exact plaintext snapshot', async () => {
    const presetRunId = '11111111-1111-4111-8111-111111111111';
    const packageRuntimePolicy = {
        limits: {
            toolCalls: 7,
            parallelSteps: 3,
        },
    } as const;
    const definition = {
        ...valueWorkflowDefinition(),
        packageRuntimePolicy,
        packagePolicyDigest: stableSha256(packageRuntimePolicy),
    };
    const repository = new TestRunRepository();
    const budgetRepository = new TestBudgetRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition,
        repository,
        budgetRepository,
        cipher,
    });

    const launched = await service.launch({
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        context: {businessKey: 'visible'},
        parentRuntimePolicy: {
            limits: {selectedItems: 5, parallelSteps: 4},
        },
        runtimePolicy: {
            limits: {selectedItems: 10, parallelSteps: 10},
        },
        destination: slackDestination('user-1'),
    }, {presetRunId});

    assert.equal(launched.envelope.status, 'queued');
    assert.equal(launched.envelope.runId, presetRunId);
    assert.equal(launched.workflowConfigId, definition.id);
    assert.equal(launched.catalogSnapshotId, definition.catalogSnapshotId);
    assert.deepEqual(
        JSON.parse(stableJson(launched.acceptedInputs)),
        {task: 'inspect', attempts: 2},
    );
    assert.equal(launched.runtimePolicy.limits.selectedItems, 5);
    assert.equal(launched.runtimePolicy.limits.toolCalls, 7);
    assert.equal(launched.runtimePolicy.limits.parallelSteps, 3);
    assert.equal(repository.saved.length, 1);

    const stored = repository.saved[0];
    assert.equal(stored?.id, presetRunId);
    assert.equal(stored?.status, 'queued');
    assert.equal(stored?.workflowConfigId, definition.id);
    assert.equal(stored?.catalogSnapshotId, definition.catalogSnapshotId);
    assert.equal(stored?.workflowDisplayName, definition.name);
    assert.equal(stored?.workflowDescription, definition.description);
    assert.equal(stored?.conversationTraceId, 'slack:channel-1');
    assert.deepEqual(JSON.parse(stored?.inputsJson ?? ''), {
        attempts: 2,
        task: 'inspect',
    });
    assert.doesNotThrow(() => JSON.parse(stored?.executableSnapshotJson ?? ''));
    assert.doesNotThrow(() => JSON.parse(stored?.connectionBindingsJson ?? ''));
    assert.match(stored?.executableSnapshotJson ?? '', /"nodes"/u);
    assert.deepEqual(JSON.parse(stored?.callerContextJson ?? ''), {
        businessKey: 'visible',
    });
    assert.equal(
        (JSON.parse(stored?.workflowConfigJson ?? '') as {compiledVersion?: unknown})
            .compiledVersion,
        COMPILED_WORKFLOW_GRAPH_VERSION,
    );

    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.source, {
        type: 'catalog-v1',
        workflowConfigId: definition.id,
    });
    assert.equal(snapshot.workflowDisplayName, definition.name);
    assert.equal(snapshot.dynamicWorkflowSource, null);
    assert.equal(snapshot.dynamicWorkflowSourceDigest, null);
    assert.equal(snapshot.catalogSnapshotId, definition.catalogSnapshotId);
    assert.equal(snapshot.graph.graphDigest, definition.graphDigest);
    assert.equal(snapshot.inputDigest, stableSha256({task: 'inspect', attempts: 2}));
    assert.equal(snapshot.runtimePolicy.limits.selectedItems, 5);
    assert.equal(snapshot.runtimePolicy.limits.parallelSteps, 3);
    assert.equal(
        snapshot.definitions[0]?.packagePolicyDigest,
        definition.packagePolicyDigest,
    );
    assert.deepEqual(Object.keys(snapshot.contracts), [
        'sprout://contracts/example-input',
        'sprout://contracts/example-output',
    ]);
    assert.deepEqual(snapshot.definitions.map(({name}) => name), ['example']);
    assert.deepEqual(snapshot.modelDecisions, []);
    const connectionBindings = JSON.parse(
        cipher.decrypt(stored?.connectionBindingsJson ?? ''),
    ) as unknown;
    const expectedInitialInputBytes = Buffer.byteLength(stableJson({
        inputs: {task: 'inspect', attempts: 2},
        context: {businessKey: 'visible'},
        executableSnapshot: snapshot,
        connectionBindings,
    }), 'utf8');
    assert.equal(budgetRepository.saved.length, 1);
    assert.equal(budgetRepository.saved[0]?.workflowRunId, stored?.id);
    assert.equal(budgetRepository.saved[0]?.inputBytes, expectedInitialInputBytes);
    assert.equal(
        budgetRepository.saved[0]?.maxInputBytes,
        launched.runtimePolicy.limits.contextBytes,
    );
    assert.equal(budgetRepository.saved[0]?.maxToolCalls, 7);
    assert.equal(budgetRepository.saved[0]?.toolCalls, 0);
});

void test('catalog inherited actions persist one launch approval instead of exact action approvals', async () => {
    const definition = actionWorkflowDefinition('inherited');
    const actionPackageBinding = testPackageMutationToolBinding('jira_publish');
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition,
        repository,
        cipher,
        actionOperations: ['jira_publish'],
        packageModuleArtifacts: [testExecutablePackageArtifact([actionPackageBinding])],
    });

    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const stored = repository.saved[0];
    assert.ok(stored);
    assert.equal(stored.dynamicLaunchApprovalAttestationJson, null);
    const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
        JSON.parse(stored.catalogLaunchApprovalAttestationJson ?? 'null') as unknown,
    );
    assert.equal(attestation.source, 'catalog-v1');
    assert.equal(attestation.authorization.outcome, 'authorization_required');
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(snapshot.dynamicApproval?.source, 'catalog-v1');
    assert.equal(snapshot.dynamicApproval?.requiredApproval, 'normal');
    assert.equal(snapshot.dynamicApproval?.inheritedActions.length, 1);
    const actionNode = snapshot.graph.nodes[0];
    assert.ok(actionNode && 'tool' in actionNode.definition);
    assert.equal(
        (actionNode.definition as {mutation?: {executionApproval?: string} | null})
            .mutation?.executionApproval,
        'none',
    );
});

void test('a review-shaped catalog launch pairs one inherited launch approval with an exact critical action set', async () => {
    const definition = reviewShapedCatalogWorkflowDefinition();
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const operations = [
        ...REVIEW_SHAPED_INHERITED_OPERATIONS,
        REVIEW_SHAPED_EXACT_OPERATION,
    ];
    const service = createService({
        definition,
        repository,
        cipher,
        actionOperations: [...operations],
        actionRequiredApprovals: {[REVIEW_SHAPED_EXACT_OPERATION]: 'critical'},
        packageModuleArtifacts: [testExecutablePackageArtifact(
            operations.map((operation) => testPackageMutationToolBinding(operation)),
        )],
    });

    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const stored = repository.saved[0];
    assert.ok(stored);
    assert.equal(stored.dynamicLaunchApprovalAttestationJson, null);
    const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
        JSON.parse(stored.catalogLaunchApprovalAttestationJson ?? 'null') as unknown,
    );
    assert.equal(attestation.source, 'catalog-v1');
    assert.equal(attestation.authorization.outcome, 'authorization_required');

    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson ?? ''),
    ) as unknown);
    const resolution = snapshot.dynamicApproval;
    assert.ok(resolution);
    assert.equal(resolution.source, 'catalog-v1');
    assert.equal(resolution.requiredApproval, 'normal');
    assert.deepEqual(
        [...resolution.inheritedActions.map(({stepId}) => stepId)].sort(),
        ['publication', 'replies', 'resolution'],
    );
    assert.deepEqual(
        resolution.exactActionSets.map(({stepId, approval}) => ({stepId, approval})),
        [{stepId: 'approval', approval: 'critical'}],
    );

    const subject = snapshot.dynamicLaunchApprovalSubject;
    assert.ok(subject);
    assert.equal(subject.source, 'catalog-v1');
    assert.equal(subject.requiredApproval, 'normal');
    assert.equal(subject.requiresApproval, true);
    const grantSubject = dynamicWorkflowLaunchApprovalGrantSubject(subject);
    assert.equal(grantSubject.kind, 'catalog_workflow_launch');
    assert.equal(grantSubject.actionName, 'workflow.run.catalog');
    assert.equal(grantSubject.workflowName, definition.name);
    assert.equal(attestation.subjectDigest, subject.subjectDigest);

    const executionApprovalByStepId = new Map(
        snapshot.graph.nodes.map((node) => [
            node.id,
            (node.definition as {mutation?: {executionApproval?: string} | null})
                .mutation?.executionApproval ?? null,
        ]),
    );
    assert.deepEqual(
        [...executionApprovalByStepId.entries()].sort(([left], [right]) =>
            left.localeCompare(right)
        ),
        [
            ['approval', 'critical'],
            ['publication', 'none'],
            ['replies', 'none'],
            ['resolution', 'none'],
        ],
    );

    const authorization = {
        dynamicApproval: resolution,
        dynamicLaunchApprovalSubject: subject,
        dynamicLaunchApprovalAttestation: createDynamicWorkflowLaunchApprovalAttestation({
            subject,
            authorization: {
                outcome: 'grant_consumed',
                grantId: 'grant-1',
                consumptionIdempotencyKey: `${stored.id}:launch`,
            },
        }),
    };
    for (const stepId of ['publication', 'resolution', 'replies']) {
        assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
            compiledWorkflow: snapshot.graph,
            stepId,
            rootWorkflowSource: 'catalog-v1',
            ...authorization,
        }), {
            approvalLevel: 'none',
            authorization: 'dynamic_launch',
        });
    }
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: snapshot.graph,
        stepId: 'approval',
        rootWorkflowSource: 'catalog-v1',
        ...authorization,
    }), {
        approvalLevel: 'critical',
        authorization: 'exact_action',
    });
});

void test('catalog root without a manifest resolves its inherited child at child launch', async () => {
    const [root, child] = catalogInheritedActionChildWorkflowDefinitions();
    const actionPackageBinding = testPackageMutationToolBinding('jira_publish');
    const repository = new TestRunRepository();
    const stepRepository = new TestStepRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: root,
        childDefinitions: [child],
        repository,
        stepRepository,
        cipher,
        actionOperations: ['jira_publish'],
        packageModuleArtifacts: [testExecutablePackageArtifact([actionPackageBinding])],
    });

    await service.launch({
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const parent = repository.saved[0];
    assert.ok(parent);
    const persistedParentSnapshot = parent.executableSnapshotJson;
    const parentSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(persistedParentSnapshot),
    ) as unknown);
    assert.equal(root.compiledGraph.dynamicApproval, undefined);
    assert.equal(child.compiledGraph.dynamicApproval?.source, 'catalog-v1');
    assert.equal(parentSnapshot.dynamicApproval, null);
    assert.equal(parentSnapshot.dynamicLaunchApprovalSubject, null);
    assert.equal(parent.catalogLaunchApprovalAttestationJson, null);

    parent.status = 'running';
    parent.executionEpoch = 2;
    parent.leaseToken = 'child-approval-lease';
    parent.lockExpiresAt = new Date(Date.now() + 60_000);
    stepRepository.saved.push(activeStepAttempt({
        id: 11,
        runId: parent.id,
        stateScope: root.name,
        stepId: 'child',
        executionEpoch: 2,
        leaseToken: 'child-approval-lease',
    }));

    const launched = await service.launchPersistedChildFromSnapshot({
        parentWorkflowRunId: parent.id,
        parentExecutionEpoch: 2,
        parentLeaseToken: 'child-approval-lease',
        parentExecutableSnapshot: parentSnapshot,
        callerWorkflowName: root.name,
        callerGraphDigest: root.graphDigest,
        callerStateScope: root.name,
        callerStepId: 'child',
        parentStepAttemptId: 11,
        childWorkflowName: child.name,
        inputs: {task: 'child-inspect'},
        parentStepId: 'child',
        itemKey: null,
        connectionBindingsJson: parent.connectionBindingsJson ?? '',
    });

    assert.equal(parent.executableSnapshotJson, persistedParentSnapshot);
    const childRun = repository.saved.find(({id}) => id === launched.childRunId);
    assert.ok(childRun);
    const childSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(childRun.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(childSnapshot.graph.name, child.name);
    assert.equal(childSnapshot.dynamicApproval?.source, 'catalog-v1');
    assert.equal(childSnapshot.dynamicApproval?.graphDigest, child.graphDigest);
    assert.equal(childSnapshot.dynamicApproval?.requiredApproval, 'normal');
    assert.deepEqual(childSnapshot.dynamicApproval?.inheritedActions.map(({stepId}) => stepId), [
        'mutate',
    ]);
    assert.equal(childSnapshot.dynamicLaunchApprovalSubject?.workflowName, child.name);
    assert.equal(
        childSnapshot.dynamicLaunchApprovalSubject?.graphDigest,
        child.graphDigest,
    );
    assert.equal(
        childSnapshot.dynamicLaunchApprovalSubject?.rootWorkflowRunId,
        childRun.id,
    );
    const childAttestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(JSON.parse(
        childRun.catalogLaunchApprovalAttestationJson ?? 'null',
    ) as unknown);
    assert.deepEqual(childAttestation.authorization, {outcome: 'authorization_required'});
});

void test('reachable child launch approval source mismatch remains fail closed', async () => {
    const [root, child] = catalogInheritedActionChildWorkflowDefinitions();
    const manifest = child.compiledGraph.dynamicApproval;
    assert.ok(manifest);
    const mismatchedChild: ActiveWorkflowDefinition = {
        ...child,
        compiledGraph: {
            ...child.compiledGraph,
            dynamicApproval: {
                ...manifest,
                source: 'dynamic-v1',
            },
        },
    };
    const repository = new TestRunRepository();
    const actionPackageBinding = testPackageMutationToolBinding('jira_publish');
    const service = createService({
        definition: root,
        childDefinitions: [mismatchedChild],
        repository,
        cipher: new TestCipher(),
        actionOperations: ['jira_publish'],
        packageModuleArtifacts: [testExecutablePackageArtifact([actionPackageBinding])],
    });

    await assert.rejects(
        service.launch({
            workflowName: root.name,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'admission_failed'
            && /has no exact launch approval admission binding/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('dynamic launch resolves the active owned definition and persists an exact self-contained snapshot', async () => {
    const dynamic = dynamicValueWorkflowDefinition();
    const repository = new TestRunRepository();
    const budgetRepository = new TestBudgetRepository();
    const cipher = new TestCipher();
    const bindingLookups: unknown[] = [];
    const definitionLookups: unknown[] = [];
    const admissionAssertions: DynamicWorkflowDefinition[] = [];
    const artifactResolutions: DynamicWorkflowDefinition[] = [];
    const fenceBindingLookups: unknown[] = [];
    const fenceDefinitionLookups: unknown[] = [];
    const transactionEvents: string[] = [];
    const service = createService({
        definition: null,
        repository,
        budgetRepository,
        cipher,
        dynamicDefinition: dynamic,
        dynamicBindingLookups: bindingLookups,
        dynamicDefinitionLookups: definitionLookups,
        dynamicAdmissionAssertions: admissionAssertions,
        dynamicArtifactResolutions: artifactResolutions,
        dynamicFenceBindingLookups: fenceBindingLookups,
        dynamicFenceDefinitionLookups: fenceDefinitionLookups,
        transactionEvents,
    });

    const launched = await service.launchDynamic({
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    assert.equal(launched.envelope.status, 'queued');
    assert.equal(launched.workflowName, dynamic.definition.compiledGraph.name);
    assert.equal(launched.workflowConfigId, null);
    assert.equal(launched.dynamicWorkflowDefinitionId, dynamic.id);
    assert.equal(
        launched.dynamicWorkflowDefinitionDigest,
        dynamic.definitionDigest,
    );
    assert.deepEqual(launched.source, dynamic.origin);
    assert.deepEqual(bindingLookups, [{
        callerAgent: 'assistant',
        principalUserId: 'user-1',
        teamId: null,
        targetAgent: 'workflow-master',
    }]);
    assert.deepEqual(definitionLookups, [{
        id: dynamic.id,
        ownerUserId: 'user-1',
        ownerTeamId: null,
        conversationBindingId: dynamic.provenance.conversationBindingId,
    }]);
    assert.deepEqual(admissionAssertions, [dynamic]);
    assert.deepEqual(artifactResolutions, [dynamic]);
    assert.equal(fenceBindingLookups.length, 1);
    assert.equal(fenceDefinitionLookups.length, 1);
    assert.deepEqual(transactionEvents, [
        'transaction:start',
        'fence:binding',
        'fence:definition',
        'fence:user',
        'run:save',
        'transaction:commit',
    ]);

    assert.equal(repository.saved.length, 1);
    const stored = repository.saved[0];
    assert.ok(stored);
    assert.equal(stored.workflowSource, 'dynamic');
    assert.equal(stored.workflowDisplayName, dynamic.workflowName);
    assert.equal(stored.workflowDescription, dynamic.description);
    assert.equal(stored.workflowConfigId, null);
    assert.equal(stored.dynamicWorkflowDefinitionId, dynamic.id);
    assert.equal(stored.dynamicWorkflowDefinitionDigest, dynamic.definitionDigest);
    assert.equal(stored.launchExecutableDigest, dynamic.graphDigest);
    assert.equal(stored.launchInputDigest, stableSha256({task: 'inspect'}));
    assert.equal(budgetRepository.saved[0]?.workflowRunId, stored.id);

    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson),
    ) as unknown);
    assert.deepEqual(snapshot.source, dynamic.origin);
    assert.equal(snapshot.workflowDisplayName, dynamic.workflowName);
    assert.deepEqual(snapshot.dynamicWorkflowSource, dynamic.source);
    assert.equal(snapshot.dynamicWorkflowSourceDigest, stableSha256(dynamic.source));
    assert.equal(snapshot.packageName, '@sprout/dynamic');
    assert.equal(snapshot.packageVersion, '1');
    assert.equal(snapshot.sourcePath, `dynamic://${dynamic.id}`);
    assert.deepEqual(snapshot.graph, dynamic.definition.compiledGraph);
    assert.deepEqual(snapshot.inputSchema, dynamic.inputSchema);
    assert.deepEqual(snapshot.outputSchema, dynamic.outputSchema);
    assert.deepEqual(snapshot.contracts, Object.fromEntries(
        dynamic.contracts.map(({contractId, schema}) => [contractId, schema]),
    ));
    assert.equal(snapshot.definitions.length, 1);
    assert.equal(snapshot.definitions[0]?.workflowConfigId, null);
    assert.deepEqual(
        snapshot.definitions[0]?.graph,
        dynamic.definition.compiledGraph,
    );
    assert.deepEqual(snapshot.packageModuleArtifacts, []);
    assert.deepEqual(snapshot.packageInvocationConfigs, []);
    assert.equal(snapshot.dynamicApproval?.requiredApproval, 'none');
    assert.deepEqual(snapshot.dynamicApproval?.inheritedActions, []);
    assert.equal(snapshot.dynamicLaunchApprovalSubject?.requiresApproval, false);
    assert.equal(
        snapshot.dynamicLaunchApprovalSubject?.launchCapabilityDigest,
        stored.launchCapabilityDigest,
    );
    const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
        JSON.parse(stored.dynamicLaunchApprovalAttestationJson ?? '') as unknown,
    );
    assert.equal(attestation.subjectDigest, snapshot.dynamicLaunchApprovalSubject?.subjectDigest);
    assert.deepEqual(attestation.authorization, {outcome: 'not_required'});
});

void test('dynamic launch accepts exact persisted engine storage contracts', async () => {
    const dynamic = dynamicStorageCreateWorkflowDefinition();
    const repository = new TestRunRepository();
    const runtime = ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.create];
    const service = createService({
        definition: null,
        repository,
        cipher: new TestCipher(),
        dynamicDefinition: dynamic,
        actionOperations: [STORAGE_ACTION_OPERATIONS.create],
        actionAdmissions: {
            [STORAGE_ACTION_OPERATIONS.create]: runtime.admission,
        },
    });

    const launched = await service.launchDynamic({
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    assert.equal(launched.envelope.status, 'queued');
    assert.equal(repository.saved.length, 1);
});

void test('dynamic inherited mutation persists an authorization-required launch attestation', async () => {
    const dynamic = dynamicInheritedActionWorkflowDefinition();
    const actionPackageBinding = testPackageMutationToolBinding('jira_publish');
    const unrelatedBinding = {
        ...actionPackageBinding,
        id: 'jira.unused',
        descriptorDigest: stableSha256({kind: 'unused-function'}),
        handlerDigest: stableSha256({kind: 'unused-function-handler'}),
    };
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: null,
        repository,
        cipher,
        dynamicDefinition: dynamic,
        actionOperations: ['jira_publish'],
        dynamicPackageModuleArtifacts: [testExecutablePackageArtifact([
            actionPackageBinding,
            unrelatedBinding,
        ])],
    });

    await service.launchDynamic({
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
        inputs: {task: 'publish'},
    });

    const stored = repository.saved[0];
    assert.ok(stored);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson),
    ) as unknown);
    assert.equal(snapshot.dynamicApproval?.requiredApproval, 'normal');
    assert.equal(snapshot.dynamicApproval?.inheritedActions.length, 1);
    assert.equal(snapshot.dynamicApproval?.inheritedActions[0]?.operation, 'jira_publish');
    assert.deepEqual(
        snapshot.packageModuleArtifacts.flatMap((artifact) =>
            artifact.runtime.descriptors.map(({binding}) => binding.id)
        ),
        ['jira_publish'],
    );
    assert.equal(snapshot.dynamicLaunchApprovalSubject?.requiredApproval, 'normal');
    assert.equal(snapshot.dynamicLaunchApprovalSubject?.requiresApproval, true);
    const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
        JSON.parse(stored.dynamicLaunchApprovalAttestationJson ?? '') as unknown,
    );
    assert.deepEqual(attestation.authorization, {outcome: 'authorization_required'});
});

void test('dynamic availability fails closed for stale bindings, admission drift and deleted definitions', async () => {
    const dynamic = dynamicValueWorkflowDefinition();
    const request = {
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
    };
    const create = (override: Readonly<{
        dynamicBindingAvailable?: boolean;
        dynamicDefinitionAvailable?: boolean;
        dynamicAdmissionError?: Error;
    }> = {}) => createService({
        definition: null,
        repository: new TestRunRepository(),
        cipher: new TestCipher(),
        dynamicDefinition: dynamic,
        ...override,
    });

    assert.deepEqual(await create().checkDynamicAvailability(request), {
        canRun: true,
    });
    assert.deepEqual(await create({
        dynamicBindingAvailable: false,
    }).checkDynamicAvailability(request), {
        canRun: false,
        reasonCode: 'workflow_not_found',
    });
    assert.deepEqual(await create({
        dynamicDefinitionAvailable: false,
    }).checkDynamicAvailability(request), {
        canRun: false,
        reasonCode: 'workflow_not_found',
    });
    assert.deepEqual(await create({
        dynamicAdmissionError: new Error('capability drift'),
    }).checkDynamicAvailability(request), {
        canRun: false,
        reasonCode: 'admission_failed',
    });
});

void test('catalog launch rejects case-distinct teams and revoked membership before persistence', async () => {
    for (const scenario of ['preflight-team', 'transaction-team', 'transaction-revoked'] as const) {
        const repository = new TestRunRepository();
        const service = createService({definition: valueWorkflowDefinition(), repository, cipher: new TestCipher(),
            users: {'user-1': {role: 'user', teamId: scenario === 'preflight-team' ? 'Core' : 'core'}},
            dynamicFenceUser: {userId: 'user-1', teamId: scenario === 'transaction-team' ? 'Core' : 'core', role: 'user', active: scenario !== 'transaction-revoked'} as UserEntity,
        });
        await assert.rejects(service.launch({workflowName: valueWorkflowDefinition().name, userId: 'user-1', teamId: 'core', inputs: {task: 'inspect'}}), (error: unknown) => error instanceof WorkflowEngineLaunchError && error.code === (scenario === 'transaction-revoked' ? 'user_not_found' : 'team_access_denied'));
        assert.equal(repository.saved.length, 0);
    }
});

void test('dynamic launch transaction fence rejects reset and deletion races before persistence', async () => {
    const dynamic = dynamicValueWorkflowDefinition();
    const cases = [
        {
            name: 'reset binding',
            override: {dynamicFenceBinding: null},
            events: [
                'transaction:start',
                'fence:binding',
                'transaction:rollback',
            ],
        },
        {
            name: 'deleted definition',
            override: {dynamicFenceDefinition: null},
            events: [
                'transaction:start',
                'fence:binding',
                'fence:definition',
                'transaction:rollback',
            ],
        },
    ] as const;

    for (const testCase of cases) {
        const repository = new TestRunRepository();
        const budgetRepository = new TestBudgetRepository();
        const transactionEvents: string[] = [];
        const service = createService({
            definition: null,
            repository,
            budgetRepository,
            cipher: new TestCipher(),
            dynamicDefinition: dynamic,
            transactionEvents,
            ...testCase.override,
        });

        await assert.rejects(
            service.launchDynamic({
                dynamicWorkflowDefinitionId: dynamic.id,
                userId: 'user-1',
                inputs: {task: 'inspect'},
            }),
            (error: unknown) =>
                error instanceof WorkflowEngineLaunchError
                && error.code === 'workflow_not_found',
            testCase.name,
        );
        assert.deepEqual(transactionEvents, testCase.events, testCase.name);
        assert.equal(repository.saved.length, 0, testCase.name);
        assert.equal(budgetRepository.saved.length, 0, testCase.name);
    }
});

void test('dynamic launch transaction fence rejects principal, team and channel identity drift', async () => {
    const personal = dynamicValueWorkflowDefinition();
    const teamDefinition = Object.freeze({
        ...personal,
        provenance: Object.freeze({
            ...personal.provenance,
            ownerTeamId: 'team-1',
        }),
    });
    const cases = [
        {
            name: 'deleted user',
            definition: personal,
            request: {},
            service: {dynamicFenceUser: null},
            code: 'user_not_found',
        },
        {
            name: 'revoked user',
            definition: personal,
            request: {},
            service: {dynamicFenceUser: {userId: 'user-1', role: 'user', teamId: 'team-1', active: false} as UserEntity},
            code: 'user_not_found',
        },
        {
            name: 'case-distinct team',
            definition: teamDefinition,
            request: {teamId: 'team-1'},
            service: {
                users: {'user-1': {role: 'user' as const, teamId: 'team-1'}},
                dynamicFenceUser: {userId: 'user-1', role: 'user', teamId: 'TEAM-1', active: true} as UserEntity,
            },
            code: 'team_access_denied',
        },
        {
            name: 'team membership revoked',
            definition: teamDefinition,
            request: {teamId: 'team-1'},
            service: {
                users: {
                    'user-1': {role: 'user' as const, teamId: 'team-1'},
                },
                dynamicFenceUser: {
                    userId: 'user-1',
                    role: 'user' as const,
                    teamId: 'other-team',
                    active: true,
                } as UserEntity,
            },
            code: 'team_access_denied',
        },
        {
            name: 'channel identity relinked',
            definition: personal,
            request: {destination: slackDestination('user-1')},
            service: {
                dynamicFenceIdentity: {
                    userId: 'different-user',
                    channel: 'slack',
                    externalId: 'user-1',
                } as UserIdentityEntity,
            },
            code: 'invalid_request',
        },
    ] as const;

    for (const testCase of cases) {
        const repository = new TestRunRepository();
        const budgetRepository = new TestBudgetRepository();
        await assert.rejects(
            createService({
                definition: null,
                repository,
                budgetRepository,
                cipher: new TestCipher(),
                dynamicDefinition: testCase.definition,
                ...testCase.service,
            }).launchDynamic({
                dynamicWorkflowDefinitionId: testCase.definition.id,
                userId: 'user-1',
                inputs: {task: 'inspect'},
                ...testCase.request,
            }),
            (error: unknown) =>
                error instanceof WorkflowEngineLaunchError
                && error.code === testCase.code,
            testCase.name,
        );
        assert.equal(repository.saved.length, 0, testCase.name);
        assert.equal(budgetRepository.saved.length, 0, testCase.name);
    }
});

void test('dynamic idempotency restores an accepted run after definition revocation and a concurrent preflight miss', async () => {
    const dynamic = dynamicValueWorkflowDefinition();
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const request = {
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
        inputs: {task: 'inspect'},
        idempotencyScope: 'mcp:user-1',
        idempotencyKey: 'dynamic-request-1',
    } as const;
    const first = await createService({
        definition: null,
        repository,
        cipher,
        dynamicDefinition: dynamic,
    }).launchDynamic(request);

    const revokedBindingLookups: unknown[] = [];
    const restored = await createService({
        definition: null,
        repository,
        cipher,
        dynamicDefinition: dynamic,
        dynamicBindingAvailable: false,
        dynamicDefinitionAvailable: false,
        dynamicBindingLookups: revokedBindingLookups,
    }).launchDynamic(request);
    assert.equal(restored.envelope.runId, first.envelope.runId);
    assert.deepEqual(revokedBindingLookups, []);

    const winner = repository.saved[0];
    assert.ok(winner);
    const racingRepository = new MissThenFindRunRepository(winner);
    const racingBindingLookups: unknown[] = [];
    const raced = await createService({
        definition: null,
        repository: racingRepository,
        cipher,
        dynamicDefinition: dynamic,
        dynamicBindingAvailable: false,
        dynamicBindingLookups: racingBindingLookups,
    }).launchDynamic(request);
    assert.equal(raced.envelope.runId, first.envelope.runId);
    assert.equal(racingRepository.findCalls, 2);
    assert.equal(racingBindingLookups.length, 1);

    await assert.rejects(
        createService({
            definition: null,
            repository,
            cipher,
            dynamicDefinition: dynamic,
            dynamicBindingAvailable: false,
        }).launchDynamic({...request, inputs: {task: 'different'}}),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'idempotency_conflict',
    );
    assert.equal(repository.saved.length, 1);
});

void test('realtime reporting requires a channel destination', async () => {
    const repository = new TestRunRepository();
    const runReports: string[] = [];
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        runReports,
        cipher: new TestCipher(),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            realtimeReport: true,
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request',
    );
    assert.equal(repository.saved.length, 0);
    assert.deepEqual(runReports, []);
});

void test('realtime reporting materializes exactly one report row in the launch transaction', async () => {
    const repository = new TestRunRepository();
    const runReports: string[] = [];
    const transactionEvents: string[] = [];
    const launch = await createService({
        definition: valueWorkflowDefinition(),
        repository,
        runReports,
        transactionEvents,
        cipher: new TestCipher(),
    }).launch({
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        destination: slackDestination('user-1'),
        resultDelivery: 'channel',
        realtimeReport: true,
    });

    assert.deepEqual(runReports, [launch.envelope.runId]);
    // Inside the same transaction as the run: a crash right after commit must not leave a run that
    // was promised a report without one.
    assert.ok(transactionEvents.indexOf('run:save') < transactionEvents.indexOf('transaction:commit'));
});

void test('a launch without the flag creates no report row', async () => {
    const repository = new TestRunRepository();
    const runReports: string[] = [];
    await createService({
        definition: valueWorkflowDefinition(),
        repository,
        runReports,
        cipher: new TestCipher(),
    }).launch({
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        destination: slackDestination('user-1'),
        resultDelivery: 'channel',
    });

    assert.deepEqual(runReports, []);
});

void test('realtimeReport participates in the idempotency request hash', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const request = {
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        destination: slackDestination('user-1'),
        resultDelivery: 'channel' as const,
        realtimeReport: true,
        idempotencyScope: 'test-scope',
        idempotencyKey: 'report-42',
    };
    await createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher,
    }).launch(request);

    // Without the flag in the hash the second caller would silently restore the first run and get
    // no report at all.
    await assert.rejects(
        createService({
            definition: valueWorkflowDefinition(),
            repository,
            cipher,
        }).launch({...request, realtimeReport: false}),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'idempotency_conflict',
    );
    assert.equal(repository.saved.length, 1);
});

void test('preflight input failure does not create a workflow run', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_validation_failed',
    );
    assert.equal(repository.saved.length, 0);
});

void test('exact Zod input defaults and refinements apply before persistence and hashing', async () => {
    const exactSchema = z.object({
        task: z.string(),
        attempts: z.number().int().default(4),
    }).strict().refine(({task}) => task !== 'blocked', {
        message: 'blocked tasks are forbidden',
    });
    const definition = exactZodInputWorkflowDefinition(exactSchema);
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const packageModuleArtifact = testPackageModuleArtifactSnapshot(
        definition.packageName,
        definition.packageVersion,
    );
    const zodRegistryLookups: Array<{
        catalogSnapshotId: string;
        artifactDigests: readonly string[];
    }> = [];
    const service = createService({
        definition,
        repository,
        cipher,
        zodSchemas: {
            [definition.compiledGraph.inputSchema]: exactSchema,
        },
        packageModuleArtifacts: [packageModuleArtifact],
        zodRegistryLookups,
    });

    const launched = await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    assert.equal(Object.getPrototypeOf(launched.acceptedInputs), null);
    assert.deepEqual(
        JSON.parse(stableJson(launched.acceptedInputs)),
        {attempts: 4, task: 'inspect'},
    );
    const stored = repository.saved[0];
    assert.deepEqual(JSON.parse(stored?.inputsJson ?? ''), {
        attempts: 4,
        task: 'inspect',
    });
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(snapshot.inputDigest, stableSha256({attempts: 4, task: 'inspect'}));
    assert.deepEqual(snapshot.packageModuleArtifacts, []);
    assert.deepEqual(zodRegistryLookups, [{
        catalogSnapshotId: definition.catalogSnapshotId,
        artifactDigests: [packageModuleArtifact.artifactDigest],
    }]);

    await assert.rejects(
        service.launch({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'blocked'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_validation_failed'
            && /exact live Zod validation/u.test(error.message),
    );
    assert.equal(repository.saved.length, 1);
});

void test('launch rejects a catalog snapshot without exact package artifacts', async () => {
    const definition = valueWorkflowDefinition();
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        packageModuleArtifacts: [],
    });

    await assert.rejects(
        service.launch({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_schema_invalid'
            && /no exact package artifacts/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('launch omits package config when its package has no executable binding', async () => {
    const definition = valueWorkflowDefinition();
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const {packageModuleArtifact, packageInvocationConfig} =
        testPackageInvocationFixture(definition);
    const service = createService({
        definition,
        repository,
        cipher,
        packageModuleArtifacts: [packageModuleArtifact],
        packageInvocationConfigs: [packageInvocationConfig],
    });

    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const stored = repository.saved[0];
    assert.ok(stored);
    assert.doesNotMatch(JSON.stringify(stored), /package-secret-token/u);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.packageInvocationConfigs, []);

    const unavailableRepository = new TestRunRepository();
    const unavailableService = createService({
        definition,
        repository: unavailableRepository,
        cipher,
        packageModuleArtifacts: [packageModuleArtifact],
    });
    await unavailableService.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });
    assert.equal(unavailableRepository.saved.length, 1);
});

void test('launch accepts immutable package snapshots when building executable snapshots', async () => {
    const definition = agentWorkflowDefinition();
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const {packageModuleArtifact, packageInvocationConfig} =
        testPackageInvocationFixture(definition);
    const packageModuleArtifacts = Object.freeze([packageModuleArtifact] as const);
    const packageInvocationConfigs = Object.freeze([packageInvocationConfig] as const);
    const service = createService({
        definition,
        repository,
        cipher,
        agent: {
            name: 'reporter',
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider: string) {
                return {
                    accessToken: `${provider}-secret-token`,
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
        packageModuleArtifacts,
        packageInvocationConfigs,
    });

    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const stored = repository.saved[0];
    assert.ok(stored);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.packageInvocationConfigs, []);
    const executableDefinition = snapshot.definitions.find(
        ({name}) => name === definition.name,
    );
    assert.ok(executableDefinition);
    assert.equal(executableDefinition.agentBindings[0]?.agentName, 'reporter');
});

void test('input validator receives and returns an exact Zod-normalized value fail closed', async () => {
    const exactSchema = z.object({
        task: z.string(),
        attempts: z.number().int().default(5),
    }).strict().refine(({task}) => task !== 'blocked', {
        message: 'blocked tasks are forbidden',
    });
    const definition = exactZodInputWorkflowDefinition(
        exactSchema,
        'example.validateInput',
    );
    const repository = new TestRunRepository();
    let observedInput: unknown;
    const service = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        zodSchemas: {
            [definition.compiledGraph.inputSchema]: exactSchema,
        },
        inputValidators: {
            async validate(_name, input) {
                observedInput = input;
                return {task: 'blocked', attempts: 5};
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_validation_failed'
            && /input validator result failed exact live Zod validation/u.test(error.message),
    );
    assert.equal(Object.getPrototypeOf(observedInput), null);
    assert.deepEqual(
        JSON.parse(stableJson(observedInput)),
        {attempts: 5, task: 'inspect'},
    );
    assert.equal(repository.saved.length, 0);
});

void test('exact Zod registry unavailability fails closed before persistence', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        zodRegistryError: new Error('retired artifact is unavailable'),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_schema_invalid'
            && /exact live Zod schemas are unavailable/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('declarative input validator sees JSON-schema defaults before root persistence', async () => {
    const repository = new TestRunRepository();
    let observedInput: unknown;
    const service = createService({
        definition: valueWorkflowDefinition('example.validateInput'),
        repository,
        cipher: new TestCipher(),
        inputValidators: {
            async validate(name, input) {
                assert.equal(name, 'example.validateInput');
                observedInput = input;
                return input;
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    assert.deepEqual(
        JSON.parse(stableJson(observedInput)),
        {task: 'inspect', attempts: 2},
    );
    assert.equal(
        stableJson(launched.acceptedInputs),
        stableJson(observedInput),
    );
    assert.equal(repository.saved.length, 1);
});

void test('root input validators preserve typed failures and fail closed on generic errors', async () => {
    const typedRepository = new TestRunRepository();
    const typedService = createService({
        definition: valueWorkflowDefinition('example.validateInput'),
        repository: typedRepository,
        cipher: new TestCipher(),
        inputValidators: {
            async validate(name) {
                assert.equal(name, 'example.validateInput');
                throw new WorkflowInputValidatorFailureError(
                    'classify_task.input_binding_invalid',
                    'Test input binding is invalid.',
                );
            },
        },
    });

    await assert.rejects(
        typedService.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'classify_task.input_binding_invalid',
    );
    assert.equal(typedRepository.saved.length, 0);

    const genericRepository = new TestRunRepository();
    const genericService = createService({
        definition: valueWorkflowDefinition('example.validateInput'),
        repository: genericRepository,
        cipher: new TestCipher(),
        inputValidators: {
            async validate() {
                throw new Error('validator defect');
            },
        },
    });
    await assert.rejects(
        genericService.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'input_validation_failed',
    );
    assert.equal(genericRepository.saved.length, 0);
});

void test('immutable launch context must fit the effective budget before persistence', async () => {
    const repository = new TestRunRepository();
    const budgetRepository = new TestBudgetRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        budgetRepository,
        cipher: new TestCipher(),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            runtimePolicy: {
                limits: {contextBytes: 1},
            },
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'context_limit_exceeded',
    );
    assert.equal(repository.saved.length, 0);
    assert.equal(budgetRepository.saved.length, 0);
});

void test('channel destination must match the exact requester identity', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        identityExternalIds: {
            'slack:user-1': 'external-user-1',
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            destination: slackDestination('user-1'),
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'invalid_request',
    );
    assert.equal(repository.saved.length, 0);
});

void test('availability performs admission without validating inputs or creating a run', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });

    assert.deepEqual(await service.checkAvailability({
        workflowName: 'example',
        userId: 'user-1',
    }), {canRun: true});
    assert.equal(repository.saved.length, 0);

    const unavailable = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser() {
                return null;
            },
        },
    });
    assert.deepEqual(await unavailable.checkAvailability({
        workflowName: 'agent-example',
        userId: 'user-1',
    }), {
        canRun: false,
        reasonCode: 'llm_credentials_unavailable',
    });
    assert.equal(repository.saved.length, 0);
});

void test('availability defers input-bound question delivery while launch remains fail closed', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: dynamicQuestionWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });

    assert.deepEqual(await service.checkAvailability({
        workflowName: 'question-input-example',
        userId: 'user-1',
    }), {canRun: true});
    await assert.rejects(
        service.launch({
            workflowName: 'question-input-example',
            userId: 'user-1',
            inputs: {task: 'inspect', responders: ['user-1']},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'question_delivery_unavailable',
    );
    assert.equal(repository.saved.length, 0);
});

void test('immutable false conditions prune admission while true and dynamic conditions fail closed', async () => {
    const definition = conditionalAdmissionWorkflowDefinition();
    const catalogAgent = {
        name: 'conditional-reporter',
        tools: [],
        requiredIntegrations: [],
        runtime: {mode: 'direct'},
        llm: {
            candidates: [{provider: 'codex', model: 'gpt-5.6'}],
        },
    } as unknown as AgentConfig;
    const moduleChecks: string[] = [];
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        catalogAgent,
        moduleChecks,
        actionOperations: [],
    });
    const allPruned = {
        task: 'inspect',
        runAgent: false,
        askQuestion: false,
        runFunction: false,
        publish: false,
    };

    const launched = await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: allPruned,
    });

    assert.equal(launched.envelope.status, 'queued');
    const stored = repository.saved[0];
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        new TestCipher().decrypt(stored?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.reachability.definitions, [{
        workflowName: definition.name,
        graphDigest: definition.graphDigest,
        reachableStepIds: ['result'],
        dynamicStepIds: [],
        prunedStepIds: ['ask', 'publish', 'review', 'transform'],
        reachableChildWorkflowNames: [],
        dynamicChildWorkflowNames: [],
        prunedChildWorkflowNames: [],
    }]);
    assert.deepEqual(snapshot.modelDecisions, []);
    assert.deepEqual(snapshot.agentSnapshots, []);
    assert.deepEqual(snapshot.actionBindings, []);
    assert.deepEqual(snapshot.questionResponderBindings, []);
    assert.equal(
        moduleChecks.some((entry) =>
            entry.includes('conditional-reporter')
            || entry.includes('example_transform')
            || entry.includes('example_publish')
        ),
        false,
    );

    const failureCases = [
        {
            inputs: {...allPruned, runAgent: true},
            code: 'llm_credentials_unavailable',
        },
        {
            inputs: {...allPruned, askQuestion: true},
            code: 'question_delivery_unavailable',
        },
        {
            inputs: {...allPruned, runFunction: true},
            code: 'tool_not_found',
        },
        {
            inputs: {...allPruned, publish: true},
            code: 'action_adapter_not_found',
        },
    ] as const;
    for (const failure of failureCases) {
        await assert.rejects(
            service.launch({
                workflowName: definition.name,
                userId: 'user-1',
                inputs: failure.inputs,
            }),
            (error: unknown) =>
                error instanceof WorkflowEngineLaunchError
                && error.code === failure.code,
        );
    }
    assert.deepEqual(await service.checkAvailability({
        workflowName: definition.name,
        userId: 'user-1',
    }), {
        canRun: false,
        reasonCode: 'llm_credentials_unavailable',
    });
});

void test('immutable false child references do not expand the executable closure', async () => {
    const definition = conditionalChildWorkflowDefinition();
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        childDefinitions: [],
        repository,
        cipher: new TestCipher(),
    });

    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        inputs: {task: 'inspect', includeChild: false},
    });
    assert.equal(repository.saved.length, 1);

    await assert.rejects(
        service.launch({
            workflowName: definition.name,
            userId: 'user-1',
            inputs: {task: 'inspect', includeChild: true},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'child_workflow_unavailable',
    );
});

void test('workflow access preflight separates root ACL from runtime prerequisites', async () => {
    const definition = valueWorkflowDefinition();
    const repository = new TestRunRepository();
    const denied = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        deniedModuleCapabilities: [definition.name],
    });
    assert.deepEqual(await denied.checkWorkflowAccess({
        workflowName: definition.name,
        userId: 'user-1',
    }), {status: 'denied'});
    assert.deepEqual(await denied.checkAvailability({
        workflowName: definition.name,
        userId: 'user-1',
    }), {
        canRun: false,
        reasonCode: 'workflow_access_denied',
    });
    assert.deepEqual(await denied.checkWorkflowAccess({
        workflowName: 'missing-workflow',
        userId: 'user-1',
    }), {status: 'not_found'});
    assert.equal(repository.saved.length, 0);
});

void test('run inspection enforces ACL and returns only redacted exact snapshot metadata', async () => {
    const definition = valueWorkflowDefinition();
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        users: {
            'user-1': {role: 'user', teamId: 'core'},
            teammate: {role: 'user', teamId: 'core'},
            outsider: {role: 'user', teamId: 'other'},
            admin: {role: 'admin', teamId: ''},
        },
    });
    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        teamId: 'core',
        inputs: {task: 'inspect'},
        context: {privateBusinessContext: 'must-not-be-in-inspection'},
    });
    const run = repository.saved[0];
    assert.ok(run);

    assert.equal(await service.getRunInspection(run.id, 'outsider'), null);
    for (const requester of ['user-1', 'teammate', 'admin']) {
        const inspection = await service.getRunInspection(run.id, requester);
        assert.ok(inspection);
        assert.equal('workflowConfigId' in inspection, false);
        assert.equal('catalogSnapshotId' in inspection, false);
        assert.equal('catalogSnapshotHash' in inspection, false);
        assert.equal(inspection.workflowGraphHash, definition.graphDigest);
        assert.deepEqual(inspection.definitions[0]?.steps.map((step) => step.stepId), [
            'result',
        ]);
        assert.doesNotMatch(
            JSON.stringify(inspection),
            /privateBusinessContext|connectionBindings|contracts|agentSnapshots|inputSchema/u,
        );
    }

    run.launchInputDigest = stableSha256({changed: true});
    await assert.rejects(
        service.getRunInspection(run.id, 'user-1'),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'persistence_failed',
    );
});

void test('question admission freezes authorized responder destinations without YAML identity scope', async () => {
    const definition = questionWorkflowDefinition('all', ['user-1', 'user-2']);
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition,
        repository,
        cipher,
        users: {
            'user-1': {role: 'user', teamId: 'core'},
            'user-2': {role: 'user', teamId: 'core'},
        },
        identityExternalIds: {
            'slack:user-1': 'external-1',
            'slack:user-2': 'external-2',
        },
    });
    await service.launch({
        workflowName: definition.name,
        userId: 'user-1',
        teamId: 'core',
        inputs: {task: 'inspect'},
        destination: {
            ...slackDestination('user-1'),
            context: {
                ...slackDestination('user-1').context,
                externalUserId: 'external-1',
            },
        },
    });
    const run = repository.saved[0];
    assert.ok(run);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(run.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(
        snapshot.questionResponderBindings[0]?.responders.map((responder) => ({
            userId: responder.userId,
            externalUserId: responder.destination.context.externalUserId,
            channelId: responder.destination.context.channelId,
        })),
        [
            {userId: 'user-1', externalUserId: 'external-1', channelId: 'channel-1'},
            {userId: 'user-2', externalUserId: 'external-2', channelId: 'channel-1'},
        ],
    );
    assert.deepEqual(JSON.parse(run.callerContextJson), {});

    const directRepository = new TestRunRepository();
    const directService = createService({
        definition,
        repository: directRepository,
        cipher,
        users: {
            'user-1': {role: 'user', teamId: 'core'},
            'user-2': {role: 'user', teamId: 'core'},
        },
        identityExternalIds: {
            'slack:user-1': 'external-1',
            'slack:user-2': 'external-2',
        },
    });
    await assert.rejects(
        directService.launch({
            workflowName: definition.name,
            userId: 'user-1',
            teamId: 'core',
            inputs: {task: 'inspect'},
            destination: {
                channel: 'slack',
                context: {
                    ...slackDestination('user-1').context,
                    externalUserId: 'external-1',
                    isDirectMessage: true,
                },
            },
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'question_delivery_unavailable',
    );
    assert.equal(directRepository.saved.length, 0);
});

void test('input validation bundles external contract references and applies nested defaults', async () => {
    const definition = externalRefWorkflowDefinition();
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        extraContracts: [{
            contractId: 'sprout://contracts/shared-task',
            schema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                $id: 'sprout://contracts/shared-task',
                type: 'object',
                additionalProperties: false,
                properties: {
                    task: {type: 'string'},
                    attempts: {type: 'integer', default: 3},
                },
                required: ['task'],
            },
        }],
        repository,
        cipher: new TestCipher(),
    });

    const launched = await service.launch({
        workflowName: 'external-ref-example',
        userId: 'user-1',
        inputs: {payload: {task: 'inspect'}},
    });

    assert.deepEqual(
        JSON.parse(stableJson(launched.acceptedInputs)),
        {payload: {task: 'inspect', attempts: 3}},
    );
    assert.equal(repository.saved.length, 1);
});

void test('caller-scoped idempotency returns the exact stored envelope and rejects hash mismatch', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: valueWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
    });
    const request = {
        workflowName: 'example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        idempotencyScope: 'mcp:tenant-1',
        idempotencyKey: 'request-42',
    } as const;

    const first = await service.launch(request);
    const duplicate = await service.launch(request);

    assert.equal(duplicate.envelope.runId, first.envelope.runId);
    assert.equal(repository.saved.length, 1);
    assert.match(repository.saved[0]?.idempotencyScope ?? '', /^sha256:/u);
    assert.equal(repository.saved[0]?.idempotencyKey, 'request-42');
    assert.match(repository.saved[0]?.idempotencyRequestHash ?? '', /^sha256:/u);
    assert.equal(
        (await service.getResultEnvelope(first.envelope.runId, 'user-1'))?.runId,
        first.envelope.runId,
    );

    await assert.rejects(
        service.launch({
            ...request,
            inputs: {task: 'different'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'idempotency_conflict',
    );
    assert.equal(repository.saved.length, 1);
});

void test('ordered model candidates choose the first credential available and persist plaintext non-secret bindings', async () => {
    const definition = agentWorkflowDefinition(undefined, undefined, {
        source: 'gitlab',
    });
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const credentialCalls: string[] = [];
    const exactIntegrationCalls: Array<{
        userId: string;
        provider: string;
        connectionRef: string;
    }> = [];
    const moduleChecks: string[] = [];
    const gitlabIntegrationBinding: PackageRuntimeBinding = {
        packageName: '@sprout/scm',
        packageVersion: '1.0.0',
        artifactDigest: stableSha256({kind: 'gitlab-integration-artifact'}),
        kind: 'integration',
        id: 'gitlab',
        descriptorDigest: stableSha256({kind: 'gitlab-integration'}),
        handlerDigest: stableSha256({kind: 'gitlab-integration-handler'}),
    };
    const service = createService({
        definition,
        repository,
        cipher,
        agent: {
            name: 'reporter',
            tools: ['scm.read'],
            requiredIntegrations: ['gitlab'],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider: string) {
                credentialCalls.push(provider);
                if (provider === 'anthropic') return null;
                return {
                    accessToken: 'llm-secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
        integrationCredentials: {
            async resolveCredentialBindingByRef(userId, provider, connectionRef) {
                exactIntegrationCalls.push({userId, provider, connectionRef});
                if (connectionRef === 'gitlab-ref-throw') {
                    throw new Error('sensitive disabled connection record 123');
                }
                return {
                    provider: 'gitlab',
                    authType: 'pat_bearer' as const,
                    accessToken: 'integration-secret-token',
                    scopes: 'read_api',
                    isUserOwned: true,
                    accountId: 'account-1',
                    integrationConfig: {},
                    audit: {
                        source: 'user' as const,
                        provider: 'gitlab' as const,
                    },
                    connectionId: 'connection-gitlab-1',
                    connectionReference: {
                        provider: 'gitlab',
                        scope: {kind: 'user' as const, id: 'user-1'},
                        connectionRef: 'gitlab-ref-1',
                    },
                    packageBinding: {
                        packageName: '@sprout/scm',
                        packageVersion: '1.0.0',
                        credentialSchemaVersion: 1,
                        configRevision: 'v1',
                    },
                    credentialOwnerUserId: 'user-1',
                    credentialRevision: '2026-07-28T00:00:00.000Z',
                    credentialDigest: stableSha256({credential: 'revision-1'}),
                };
            },
        },
        moduleChecks,
        packageModuleArtifacts: [testExecutablePackageArtifact([
            gitlabIntegrationBinding,
        ])],
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        integrationConnections: {source: 'gitlab-ref-1'},
        destination: slackDestination('user-1', 'tenant-1'),
        idempotencyScope: 'mcp:user-1',
        idempotencyKey: 'selected-connection',
    });

    assert.deepEqual(credentialCalls, ['anthropic', 'openai']);
    assert.deepEqual(exactIntegrationCalls, [{
        userId: 'user-1',
        provider: 'gitlab',
        connectionRef: 'gitlab-ref-1',
    }]);
    assert.equal(launched.modelDecisions.length, 1);
    const modelDecision = launched.modelDecisions[0];
    assert.ok(modelDecision);
    const {
        agentConfigDigest,
        toolCapabilityDigest,
        allowedToolNames,
        integrationBindingRefs,
        ...decisionWithoutCapabilities
    } = modelDecision;
    assert.match(agentConfigDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.match(toolCapabilityDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(allowedToolNames, ['scm.read']);
    assert.equal(integrationBindingRefs.length, 1);
    assert.match(integrationBindingRefs[0] ?? '', /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(decisionWithoutCapabilities, {
        workflowName: 'agent-example',
        stepId: 'review',
        agentName: 'reporter',
        provider: 'openai',
        model: 'gpt-5.6',
        runtimeMode: 'direct',
        reasoningEffort: 'high',
        parameters: null,
        independenceGroupId: null,
        credential: {
            ownerUserId: 'user-1',
            source: 'personal',
        },
    });
    assert.ok(moduleChecks.includes('@sprout/workflows-example:workflow:agent-example'));
    assert.ok(moduleChecks.includes('scm:tool:scm.read'));
    assert.ok(moduleChecks.includes('@sprout/scm:integration:gitlab'));
    assert.equal(repository.saved.length, 1);

    const stored = repository.saved[0];
    const persistedText = JSON.stringify(stored);
    assert.doesNotMatch(persistedText, /llm-secret-token/u);
    assert.doesNotMatch(persistedText, /integration-secret-token/u);
    const bindings = cipher.decrypt(stored?.connectionBindingsJson ?? '');
    assert.doesNotMatch(bindings, /secret-token/u);
    assert.match(bindings, /"provider":"openai"/u);
    assert.match(bindings, /"provider":"gitlab"/u);
    assert.match(bindings, /"connectionRef":"gitlab-ref-1"/u);
    assert.match(bindings, /"credentialRevision":"2026-07-28T00:00:00.000Z"/u);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(snapshot.agentSnapshots[0]?.workflowName, 'agent-example');
    assert.equal(snapshot.agentSnapshots[0]?.name, 'reporter');
    assert.equal(snapshot.agentSnapshots[0]?.tools[0]?.name, 'scm.read');
    assert.match(snapshot.agentSnapshots[0]?.tools[0]?.inputSchemaDigest ?? '', /^sha256:/u);
    const executableDefinition = snapshot.definitions.find(
        ({name}) => name === definition.name,
    );
    assert.ok(executableDefinition);
    assert.deepEqual(
        executableDefinition.agentBindings[0]?.candidates.map(
            ({provider, model}) => ({provider, model}),
        ),
        [
            {provider: 'anthropic', model: 'claude-opus'},
            {provider: 'openai', model: 'gpt-5.6'},
        ],
    );
    assert.equal(
        executableDefinition.agentBindingsDigest,
        stableSha256(executableDefinition.agentBindings),
    );
    assert.equal(
        executableDefinition.agentBindings[0]?.agentConfigDigest,
        agentConfigDigest,
    );
    const inspection = await service.getRunInspection(stored.id, 'user-1');
    const agentPresentation = inspection?.definitions[0]?.steps[0]?.presentation;
    assert.equal(agentPresentation?.kind, 'agent');
    if (agentPresentation?.kind === 'agent') {
        assert.equal(agentPresentation.agentName, 'reporter');
        assert.equal(agentPresentation.provider, 'openai');
        assert.equal(agentPresentation.model, 'gpt-5.6');
        assert.equal(agentPresentation.reasoningEffort, 'high');
        assert.deepEqual(agentPresentation.tools, ['scm.read']);
        assert.deepEqual(agentPresentation.integrations, [{
            workflowAlias: 'source',
            provider: 'gitlab',
            ownerKind: 'personal',
            alias: null,
            accountId: 'account-1',
            credentialOwnerUserId: 'user-1',
        }]);
        assert.match(agentPresentation.systemPrompt, /reporter/u);
    }
    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            integrationConnections: {source: 'gitlab-ref-throw'},
            destination: slackDestination('user-1', 'tenant-1'),
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'integration_credentials_unavailable'
            && !/sensitive|disabled|record 123|gitlab-ref-throw/u.test(error.message),
    );
    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            integrationConnections: {source: 'gitlab-ref-2'},
            destination: slackDestination('user-1', 'tenant-1'),
            idempotencyScope: 'mcp:user-1',
            idempotencyKey: 'selected-connection',
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'idempotency_conflict',
    );
    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            destination: slackDestination('user-1', 'tenant-1'),
        }, {
            requiredModelProvider: 'anthropic',
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_credentials_unavailable',
    );
    assert.equal(repository.saved.length, 1);
    stored.executableSnapshotJson = cipher.encrypt(stableJson({
        ...snapshot,
        agentSnapshots: snapshot.agentSnapshots.map((agent, index) =>
            index === 0
                ? {
                    ...agent,
                    config: {
                        ...agent.config,
                        name: 'tampered-agent',
                    },
                }
                : agent
        ),
    }));
    assert.equal((await service.getRunInspection(stored.id, 'user-1'))?.workflowName, definition.name);
});

void test('DSL communication grants exact room tools without adding them to agent config', async () => {
    const definition = agentWorkflowDefinition(undefined, ['architecture', 'delivery']);
    const repository = new TestRunRepository();
    const service = createService({
        definition,
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {candidates: [{provider: 'codex', model: 'fallback-model'}]},
        } as unknown as AgentConfig,
        toolReadOnlyHints: {
            send_message: false,
            read_messages: true,
            wait_for_message: true,
        },
        credentials: {
            async getCredentialForUser(provider: string) {
                if (provider !== 'openai') return null;
                return {
                    accessToken: 'llm-secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'discuss'},
        destination: slackDestination('user-1', 'tenant-1'),
    });

    assert.deepEqual(launched.modelDecisions[0]?.allowedToolNames, [
        'read_messages',
        'send_message',
        'wait_for_message',
    ]);
});

void test('launch fails closed when persisted agent config and binding disagree', async () => {
    const repository = new TestRunRepository();
    let credentialCalls = 0;
    const catalogAgent = {
        name: 'reporter',
        tools: [],
        requiredIntegrations: [],
        runtime: {mode: 'direct'},
        llm: {
            candidates: [{provider: 'codex', model: 'catalog-fallback'}],
        },
    } as unknown as AgentConfig;
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        catalogAgent,
        agent: {
            ...catalogAgent,
            tools: ['scm.read'],
        },
        credentials: {
            async getCredentialForUser() {
                credentialCalls += 1;
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_selection_unresolvable',
    );
    assert.equal(credentialCalls, 0);
    assert.equal(repository.saved.length, 0);
});

void test('child workflows are admitted from the exact root snapshot and embedded in the executable closure', async () => {
    const [root, child] = childWorkflowDefinitions();
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const snapshotLookups: string[] = [];
    const service = createService({
        definition: root,
        childDefinitions: [child],
        extraContracts: [
            {
                contractId: 'sprout://contracts/child-agent-output',
                schema: {
                    $id: 'sprout://contracts/child-agent-output',
                    type: 'object',
                    properties: {
                        finding: {$ref: 'sprout://contracts/shared-finding'},
                    },
                },
            },
            {
                contractId: 'sprout://contracts/shared-finding',
                schema: {
                    $id: 'sprout://contracts/shared-finding',
                    type: 'object',
                    properties: {id: {type: 'string'}},
                },
            },
        ],
        repository,
        cipher,
        snapshotLookups,
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider: string) {
                return {
                    accessToken: `${provider}-secret-token`,
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'parent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        runtimePolicy: {
            limits: {agentCalls: 3, parallelSteps: 1},
        },
    });

    assert.deepEqual(snapshotLookups, ['snapshot-1:child-example']);
    assert.deepEqual(launched.modelDecisions.map((decision) => ({
        workflowName: decision.workflowName,
        stepId: decision.stepId,
    })), [{
        workflowName: 'child-example',
        stepId: 'review',
    }]);
    const stored = repository.saved[0];
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.definitions.map(({name}) => name), [
        'child-example',
        'parent-example',
    ]);
    assert.ok('sprout://contracts/child-agent-output' in snapshot.contracts);
    assert.ok('sprout://contracts/shared-finding' in snapshot.contracts);
    const childSnapshot = snapshot.definitions.find(({name}) => name === 'child-example');
    assert.equal(childSnapshot?.catalogSnapshotId, root.catalogSnapshotId);
    assert.equal(childSnapshot?.graph.graphDigest, child.graphDigest);
    // Shared budgets are inherited, but step concurrency is not: it describes
    // how many steps of one graph may run at once, and a child keeps its own.
    assert.equal(childSnapshot?.runtimePolicy.limits.agentCalls, 3);
    assert.equal(childSnapshot?.runtimePolicy.limits.parallelSteps, 0);
    assert.equal(snapshot.runtimePolicy.limits.parallelSteps, 1);
});

void test('same agent name remains scoped to each immutable workflow definition', async () => {
    const [root, child] = scopedAgentWorkflowDefinitions();
    const repository = new TestRunRepository();
    const stepRepository = new TestStepRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: root,
        childDefinitions: [child],
        repository,
        stepRepository,
        cipher,
        agentsByWorkflow: {
            [root.name]: {
                name: 'reporter',
                identity: {
                    description: 'Parent workflow reporter.',
                    task: 'Return the parent classification.',
                },
                runtime: {mode: 'direct'},
                tools: [],
                requiredIntegrations: [],
            } as unknown as AgentConfig,
            [child.name]: {
                name: 'reporter',
                identity: {
                    description: 'Child workflow reporter.',
                    task: 'Return the child classification.',
                },
                runtime: {mode: 'direct'},
                tools: [],
                requiredIntegrations: [],
            } as unknown as AgentConfig,
        },
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    await service.launch({
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const run = repository.saved[0];
    assert.ok(run);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(run.executableSnapshotJson ?? ''),
    ) as unknown);
    const parentAgent = snapshot.agentSnapshots.find(
        (agent) => agent.workflowName === root.name && agent.name === 'reporter',
    );
    const childAgent = snapshot.agentSnapshots.find(
        (agent) => agent.workflowName === child.name && agent.name === 'reporter',
    );
    assert.ok(parentAgent);
    assert.ok(childAgent);
    assert.notEqual(parentAgent.configDigest, childAgent.configDigest);
    assert.equal(
        snapshot.modelDecisions.find(({workflowName}) =>
            workflowName === root.name
        )?.agentConfigDigest,
        parentAgent.configDigest,
    );
    assert.equal(
        snapshot.modelDecisions.find(({workflowName}) =>
            workflowName === child.name
        )?.agentConfigDigest,
        childAgent.configDigest,
    );

    run.status = 'running';
    run.executionEpoch = 3;
    run.leaseToken = 'lease-scoped-parent';
    run.lockExpiresAt = new Date(Date.now() + 60_000);
    stepRepository.saved.push(activeStepAttempt({
        id: 91,
        runId: run.id,
        stateScope: root.name,
        stepId: 'child',
        executionEpoch: 3,
        leaseToken: 'lease-scoped-parent',
    }));
    const projected = await service.launchPersistedChildFromSnapshot({
        parentWorkflowRunId: run.id,
        parentExecutionEpoch: 3,
        parentLeaseToken: 'lease-scoped-parent',
        parentExecutableSnapshot: snapshot,
        callerWorkflowName: root.name,
        callerGraphDigest: root.graphDigest,
        callerStateScope: root.name,
        callerStepId: 'child',
        parentStepAttemptId: 91,
        childWorkflowName: child.name,
        inputs: {task: 'child inspect'},
        parentStepId: 'child',
        itemKey: null,
        connectionBindingsJson: run.connectionBindingsJson ?? '',
    });
    const childRun = repository.saved.find(({id}) => id === projected.childRunId);
    assert.ok(childRun);
    const childExecutable = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(childRun.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(childExecutable.agentSnapshots.map((agent) => ({
        workflowName: agent.workflowName,
        name: agent.name,
        configDigest: agent.configDigest,
    })), [{
        workflowName: child.name,
        name: 'reporter',
        configDigest: childAgent.configDigest,
    }]);
});

void test('persisted child launch inherits the exact snapshot and is idempotent by parent step and item', async () => {
    const [root, child] = childWorkflowDefinitions('example.validateChild');
    const repository = new TestRunRepository();
    const budgetRepository = new TestBudgetRepository();
    const stepRepository = new TestStepRepository();
    const cipher = new TestCipher();
    const observedChildInputs: unknown[] = [];
    const currentUser = {userId: 'user-1', teamId: 'original-team', role: 'user', active: true} as UserEntity;
    const zodRegistryLookups: Array<{
        catalogSnapshotId: string;
        artifactDigests: readonly string[];
    }> = [];
    let rejectChildInput = false;
    let relation: WorkflowRunRelation | null = null;
    const runRelations = {
        async requireActiveRunChainWithManager(
            _manager: EntityManager,
            workflowRunId: string,
        ) {
            const run = repository.saved.find(({id}) => id === workflowRunId);
            assert.ok(run);
            return [{
                workflowRunId: run.id,
                executionEpoch: run.executionEpoch,
                status: run.status,
                catalogSnapshotId: run.catalogSnapshotId,
                runtimePolicyJson: run.runtimePolicyJson,
            }];
        },
        async findByParentStepItemWithManager() {
            return relation;
        },
        async createWithManager(_manager: EntityManager, input: {
            parentWorkflowRunId: string;
            childWorkflowRunId: string;
            stepId: string;
            itemKey?: string | null;
        }) {
            relation = {
                id: `relation-${input.childWorkflowRunId}`,
                parentWorkflowRunId: input.parentWorkflowRunId,
                childWorkflowRunId: input.childWorkflowRunId,
                stepId: input.stepId,
                itemKey: input.itemKey ?? null,
                parentExecutionEpoch: 4,
                childExecutionEpoch: 0,
                status: 'active',
                cancellationRequestedAt: null,
                cancellationRequestDigest: null,
                terminalStatus: null,
                terminalCompletionSequence: null,
                terminalResultDigest: null,
                terminalAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            return relation;
        },
    } as unknown as Pick<
        WorkflowRunRelationService,
        | 'requireActiveRunChainWithManager'
        | 'findByParentStepItemWithManager'
        | 'createWithManager'
    >;
    const service = createService({
        definition: root,
        dynamicFenceUser: currentUser,
        childDefinitions: [child],
        extraContracts: [{
            contractId: 'sprout://contracts/child-agent-output',
            schema: {
                $id: 'sprout://contracts/child-agent-output',
                type: 'object',
                properties: {finding: {type: 'string'}},
            },
        }],
        repository,
        budgetRepository,
        stepRepository,
        cipher,
        runRelations,
        zodRegistryLookups,
        inputValidators: {
            async validate(name, input) {
                assert.equal(name, 'example.validateChild');
                observedChildInputs.push(input);
                if (rejectChildInput) {
                    throw new WorkflowInputValidatorFailureError(
                        'child.input_binding_invalid',
                        'Child input binding is invalid.',
                    );
                }
                return input;
            },
        },
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'gpt-5.6'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });
    const parentLaunch = await service.launch({
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
        context: {
            rootWorkflowRunId: 'caller-controlled-root',
            businessKey: 'caller-owned-value',
        },
        destination: {
            channel: 'slack',
            context: {...slackDestination('user-1', 'tenant-1').context,
                threadId: 'thread-1', isDirectMessage: true},
        },
    });
    const parent = repository.saved[0];
    assert.ok(parent);
    assert.deepEqual(JSON.parse(parent.callerContextJson), {
        businessKey: 'caller-owned-value',
    });
    parent.sourceAgentRunId = 41;
    parent.status = 'running';
    parent.executionEpoch = 4;
    parent.leaseToken = 'lease-parent-4';
    parent.lockExpiresAt = new Date(Date.now() + 60_000);
    stepRepository.saved.push(activeStepAttempt({
        id: 41,
        runId: parent.id,
        stateScope: root.name,
        stepId: 'child',
        executionEpoch: 4,
        leaseToken: 'lease-parent-4',
    }));
    const parentSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(parent.executableSnapshotJson ?? ''),
    ) as unknown);
    const request = {
        parentWorkflowRunId: parent.id,
        parentExecutionEpoch: 4,
        parentLeaseToken: 'lease-parent-4',
        parentExecutableSnapshot: parentSnapshot,
        callerWorkflowName: root.name,
        callerGraphDigest: root.graphDigest,
        callerStateScope: root.name,
        callerStepId: 'child',
        parentStepAttemptId: 41,
        childWorkflowName: child.name,
        inputs: {task: 'child-inspect'},
        parentStepId: 'child',
        itemKey: 'finding-1',
        connectionBindingsJson: parent.connectionBindingsJson ?? '',
    } as const;

    await assert.rejects(
        service.launchPersistedChildFromSnapshot({
            ...request,
            parentStepId: 'different-step',
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'child_workflow_unavailable',
    );
    await assert.rejects(
        service.launchPersistedChildFromSnapshot({
            ...request,
            parentStepAttemptId: 42,
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'persistence_failed',
    );
    rejectChildInput = true;
    await assert.rejects(
        service.launchPersistedChildFromSnapshot(request),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'child.input_binding_invalid',
    );
    assert.equal(repository.saved.length, 1);
    rejectChildInput = false;
    WorkflowLiveExecutableRegistryService.delete(parent.id);
    currentUser.active = false;
    await assert.rejects(service.launchPersistedChildFromSnapshot(request), (error: unknown) => error instanceof WorkflowEngineLaunchError && error.code === 'user_not_found');
    assert.equal(repository.saved.length, 1);
    currentUser.active = true;
    const first = await service.launchPersistedChildFromSnapshot(request);
    WorkflowLiveExecutableRegistryService.delete(first.childRunId);
    currentUser.active = false;
    await assert.rejects(service.launchPersistedChildFromSnapshot(request), (error: unknown) => error instanceof WorkflowEngineLaunchError && error.code === 'user_not_found');
    currentUser.active = true;
    parent.scope = 'team'; parent.direction = 'old-team';
    await assert.rejects(service.launchPersistedChildFromSnapshot(request), (error: unknown) => error instanceof WorkflowEngineLaunchError && error.code === 'team_access_denied');
    parent.scope = 'personal'; parent.direction = null;
    const duplicate = await service.launchPersistedChildFromSnapshot(request);

    assert.equal(duplicate.childRunId, first.childRunId);
    assert.equal(repository.saved.length, 2);
    assert.equal(budgetRepository.saved.length, 2);
    assert.ok(zodRegistryLookups.length >= 2);
    const parentArtifactDigests = parentSnapshot.packageModuleArtifacts.map(
        ({artifactDigest}) => artifactDigest,
    );
    assert.equal(parentArtifactDigests.length, 0);
    assert.ok(zodRegistryLookups.every((lookup) =>
        lookup.catalogSnapshotId === parentSnapshot.catalogSnapshotId
    ));
    assert.ok(zodRegistryLookups.some((lookup) =>
        stableJson(lookup.artifactDigests) === stableJson(parentArtifactDigests)
    ));
    const childRun = repository.saved[1];
    assert.equal(childRun?.workflowName, child.name);
    assert.equal(childRun?.workflowDisplayName, child.name);
    assert.equal(childRun?.workflowDescription, child.description);
    assert.equal(childRun?.catalogSnapshotId, parent.catalogSnapshotId);
    assert.equal(childRun?.connectionBindingsJson, parent.connectionBindingsJson);
    assert.equal(childRun?.conversationTraceId, parent.conversationTraceId);
    assert.equal(childRun?.sourceAgentRunId, parent.sourceAgentRunId);
    assert.equal(childRun?.launchChannel, parent.launchChannel);
    assert.equal(childRun?.launchChannelId, parent.launchChannelId);
    assert.equal(childRun?.launchThreadId, parent.launchThreadId);
    assert.equal(childRun?.launchExternalUserId, parent.launchExternalUserId);
    assert.equal(childRun?.launchTenantId, parent.launchTenantId);
    assert.equal(childRun?.launchIsDirectMessage, parent.launchIsDirectMessage);
    assert.deepEqual(JSON.parse(childRun?.callerContextJson ?? ''), {
        rootWorkflowRunId: parent.id,
    });
    if (childRun !== undefined) {
        childRun.callerContextJson = stableJson({
            rootWorkflowRunId: 'caller-controlled-root',
        });
        await assert.rejects(
            service.launchPersistedChildFromSnapshot(request),
            (error: unknown) =>
                error instanceof WorkflowEngineLaunchError
                && error.code === 'persistence_failed',
        );
        childRun.callerContextJson = stableJson({rootWorkflowRunId: parent.id});
        childRun.connectionBindingsJson = cipher.encrypt(stableJson({integrations: []}));
        await assert.rejects(
            service.launchPersistedChildFromSnapshot(request),
            (error: unknown) => error instanceof WorkflowEngineLaunchError
                && error.code === 'persistence_failed',
        );
        childRun.connectionBindingsJson = parent.connectionBindingsJson;
    }
    assert.deepEqual(JSON.parse(childRun?.workflowConfigJson ?? ''), {
        id: child.id,
        catalogSnapshotId: child.catalogSnapshotId,
        catalogSnapshotHash: parentSnapshot.catalogSnapshotHash,
        graphDigest: child.graphDigest,
        compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
    });
    const childSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(childRun?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(childSnapshot.graph.name, child.name);
    assert.equal(childSnapshot.workflowDisplayName, child.name);
    assert.equal(
        childSnapshot.dynamicWorkflowSourceDigest,
        parentSnapshot.dynamicWorkflowSourceDigest,
    );
    assert.equal(childSnapshot.resultDelivery, 'none');
    assert.equal(childSnapshot.catalogSnapshotId, parentLaunch.catalogSnapshotId);
    assert.deepEqual(
        childSnapshot.packageModuleArtifacts,
        parentSnapshot.packageModuleArtifacts,
    );
    assert.equal(
        childSnapshot.reachability.acceptedInputDigest,
        stableSha256({task: 'child-inspect'}),
    );
    assert.deepEqual(childSnapshot.definitions.map(({name}) => name), [child.name]);
    const childBudget = budgetRepository.saved.find(
        ({workflowRunId}) => workflowRunId === childRun?.id,
    );
    assert.ok(childBudget);
    const plaintextConnectionBindings = JSON.parse(cipher.decrypt(
        childRun?.connectionBindingsJson ?? '',
    )) as unknown;
    assert.equal(childBudget.inputBytes, Buffer.byteLength(stableJson({
        inputs: {task: 'child-inspect'},
        context: {rootWorkflowRunId: parent.id},
        executableSnapshot: childSnapshot,
        connectionBindings: plaintextConnectionBindings,
    }), 'utf8'));
    assert.equal(
        observedChildInputs.some((input) =>
            stableJson(input) === stableJson({task: 'child-inspect'})
        ),
        true,
    );
});

void test('nested persisted child is authorized by the exact executing definition', async () => {
    const [root, nested, leaf] = nestedChildWorkflowDefinitions();
    const repository = new TestRunRepository();
    const stepRepository = new TestStepRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: root,
        childDefinitions: [nested, leaf],
        repository,
        stepRepository,
        cipher,
        authoritativeRootWorkflowRunId: 'root-workflow-run',
    });
    await service.launch({
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });
    const parent = repository.saved[0];
    assert.ok(parent);
    parent.status = 'running';
    parent.executionEpoch = 2;
    parent.leaseToken = 'nested-lease';
    parent.lockExpiresAt = new Date(Date.now() + 60_000);
    parent.callerContextJson = stableJson({
        rootWorkflowRunId: 'caller-controlled-root',
        businessKey: 'must-not-cross-the-child-boundary',
    });
    const nestedStateScope = `${nested.name}@test-state`;
    stepRepository.saved.push(activeStepAttempt({
        id: 21,
        runId: parent.id,
        stateScope: nestedStateScope,
        stepId: 'child',
        executionEpoch: 2,
        leaseToken: 'nested-lease',
    }));
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(parent.executableSnapshotJson ?? ''),
    ) as unknown);
    const baseRequest = {
        parentWorkflowRunId: parent.id,
        parentExecutionEpoch: 2,
        parentLeaseToken: 'nested-lease',
        parentExecutableSnapshot: snapshot,
        childWorkflowName: leaf.name,
        inputs: {task: 'inspect'},
        callerStateScope: nestedStateScope,
        callerStepId: 'child',
        parentStepAttemptId: 21,
        parentStepId: workflowRuntimeStepId(nestedStateScope, 'child'),
        itemKey: null,
        connectionBindingsJson: parent.connectionBindingsJson ?? '',
    } as const;

    await assert.rejects(
        service.launchPersistedChildFromSnapshot({
            ...baseRequest,
            callerWorkflowName: root.name,
            callerGraphDigest: root.graphDigest,
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'child_workflow_unavailable',
    );
    const launched = await service.launchPersistedChildFromSnapshot({
        ...baseRequest,
        callerWorkflowName: nested.name,
        callerGraphDigest: nested.graphDigest,
    });
    const childRun = repository.saved.find((run) => run.id === launched.childRunId);
    assert.equal(childRun?.workflowName, leaf.name);
    assert.deepEqual(JSON.parse(childRun?.callerContextJson ?? ''), {
        rootWorkflowRunId: 'root-workflow-run',
    });
    const childSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(childRun?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(childSnapshot.definitions.map(({name}) => name), [leaf.name]);
});

void test('catalog persisted grandchild launches from its self-rooted parent subject', async () => {
    const [root, middle, leaf] = nestedApprovalPersistedChildWorkflowDefinitions();
    const repository = new TestRunRepository();
    const stepRepository = new TestStepRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: root,
        childDefinitions: [middle, leaf],
        repository,
        stepRepository,
        cipher,
        actionOperations: ['jira_publish'],
        actionRequiredApprovals: {jira_publish: 'none'},
        authoritativeRootWorkflowRunId: 'lineage-root-run',
    });

    await service.launch({
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });
    const rootRun = repository.saved[0];
    assert.ok(rootRun);
    const rootSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(rootRun.executableSnapshotJson),
    ) as unknown);
    assert.equal(rootSnapshot.dynamicLaunchApprovalSubject, null);
    rootRun.status = 'running';
    rootRun.executionEpoch = 2;
    rootRun.leaseToken = 'root-lease';
    rootRun.lockExpiresAt = new Date(Date.now() + 60_000);
    stepRepository.saved.push(activeStepAttempt({
        id: 71,
        runId: rootRun.id,
        stateScope: root.name,
        stepId: 'child',
        executionEpoch: 2,
        leaseToken: 'root-lease',
    }));

    const middleLaunch = await service.launchPersistedChildFromSnapshot({
        parentWorkflowRunId: rootRun.id,
        parentExecutionEpoch: 2,
        parentLeaseToken: 'root-lease',
        parentExecutableSnapshot: rootSnapshot,
        callerWorkflowName: root.name,
        callerGraphDigest: root.graphDigest,
        callerStateScope: root.name,
        callerStepId: 'child',
        parentStepAttemptId: 71,
        childWorkflowName: middle.name,
        inputs: {task: 'middle-inspect'},
        parentStepId: 'child',
        itemKey: null,
        connectionBindingsJson: rootRun.connectionBindingsJson ?? '',
    });
    const middleRun = repository.saved.find(({id}) => id === middleLaunch.childRunId);
    assert.ok(middleRun);
    assert.equal(middleRun.workflowSource, 'catalog');
    assert.deepEqual(JSON.parse(middleRun.callerContextJson), {
        rootWorkflowRunId: 'lineage-root-run',
    });
    const middleSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(middleRun.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(middleSnapshot.source.type, 'catalog-v1');
    assert.equal(
        middleSnapshot.dynamicLaunchApprovalSubject?.rootWorkflowRunId,
        middleRun.id,
    );
    assert.equal(middleSnapshot.dynamicLaunchApprovalSubject?.requiresApproval, false);
    const middleAttestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(JSON.parse(
        middleRun.catalogLaunchApprovalAttestationJson ?? 'null',
    ) as unknown);
    assert.deepEqual(middleAttestation.authorization, {outcome: 'not_required'});

    middleRun.status = 'running';
    middleRun.executionEpoch = 3;
    middleRun.leaseToken = 'middle-lease';
    middleRun.lockExpiresAt = new Date(Date.now() + 60_000);
    stepRepository.saved.push(activeStepAttempt({
        id: 72,
        runId: middleRun.id,
        stateScope: middle.name,
        stepId: 'child',
        executionEpoch: 3,
        leaseToken: 'middle-lease',
    }));

    const leafLaunch = await service.launchPersistedChildFromSnapshot({
        parentWorkflowRunId: middleRun.id,
        parentExecutionEpoch: 3,
        parentLeaseToken: 'middle-lease',
        parentExecutableSnapshot: middleSnapshot,
        callerWorkflowName: middle.name,
        callerGraphDigest: middle.graphDigest,
        callerStateScope: middle.name,
        callerStepId: 'child',
        parentStepAttemptId: 72,
        childWorkflowName: leaf.name,
        inputs: {task: 'leaf-inspect'},
        parentStepId: 'child',
        itemKey: null,
        connectionBindingsJson: middleRun.connectionBindingsJson ?? '',
    });
    const leafRun = repository.saved.find(({id}) => id === leafLaunch.childRunId);
    assert.ok(leafRun);
    assert.equal(leafRun.workflowName, leaf.name);
    assert.deepEqual(JSON.parse(leafRun.callerContextJson), {
        rootWorkflowRunId: 'lineage-root-run',
    });
    const leafSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(leafRun.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(leafSnapshot.definitions.map(({name}) => name), [leaf.name]);
    assert.equal(leafSnapshot.dynamicLaunchApprovalSubject, null);
});

void test('dynamic persisted child keeps the inherited lineage-rooted subject', async () => {
    const leaf = nestedApprovalPersistedChildWorkflowDefinitions()[2];
    const dynamic = dynamicPersistedChildWorkflowDefinition(leaf);
    const launchDynamicParent = async (
        authoritativeRootWorkflowRunId?: string,
    ) => {
        const repository = new TestRunRepository();
        const stepRepository = new TestStepRepository();
        const cipher = new TestCipher();
        const service = createService({
            definition: null,
            childDefinitions: [leaf],
            repository,
            stepRepository,
            cipher,
            dynamicDefinition: dynamic,
            ...(authoritativeRootWorkflowRunId === undefined
                ? {}
                : {authoritativeRootWorkflowRunId}),
        });
        await service.launchDynamic({
            dynamicWorkflowDefinitionId: dynamic.id,
            userId: 'user-1',
            inputs: {task: 'inspect'},
        });
        const parent = repository.saved[0];
        assert.ok(parent);
        assert.equal(parent.workflowSource, 'dynamic');
        parent.status = 'running';
        parent.executionEpoch = 2;
        parent.leaseToken = 'dynamic-lease';
        parent.lockExpiresAt = new Date(Date.now() + 60_000);
        const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
            cipher.decrypt(parent.executableSnapshotJson),
        ) as unknown);
        assert.equal(snapshot.source.type, 'dynamic-v1');
        assert.equal(
            snapshot.dynamicLaunchApprovalSubject?.rootWorkflowRunId,
            parent.id,
        );
        stepRepository.saved.push(activeStepAttempt({
            id: 81,
            runId: parent.id,
            stateScope: dynamic.definition.compiledGraph.name,
            stepId: 'child',
            executionEpoch: 2,
            leaseToken: 'dynamic-lease',
        }));
        return {
            repository,
            cipher,
            parent,
            request: {
                parentWorkflowRunId: parent.id,
                parentExecutionEpoch: 2,
                parentLeaseToken: 'dynamic-lease',
                parentExecutableSnapshot: snapshot,
                callerWorkflowName: dynamic.definition.compiledGraph.name,
                callerGraphDigest: dynamic.graphDigest,
                callerStateScope: dynamic.definition.compiledGraph.name,
                callerStepId: 'child',
                parentStepAttemptId: 81,
                childWorkflowName: leaf.name,
                inputs: {task: 'leaf-inspect'},
                parentStepId: 'child',
                itemKey: null,
                connectionBindingsJson: parent.connectionBindingsJson ?? '',
            },
            service,
        };
    };

    const inherited = await launchDynamicParent();
    const launched = await inherited.service.launchPersistedChildFromSnapshot(
        inherited.request,
    );
    const childRun = inherited.repository.saved.find(({id}) => id === launched.childRunId);
    assert.ok(childRun);
    assert.deepEqual(JSON.parse(childRun.callerContextJson), {
        rootWorkflowRunId: inherited.parent.id,
    });
    const childSnapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        inherited.cipher.decrypt(childRun.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.equal(childSnapshot.source.type, 'dynamic-v1');
    assert.equal(
        childSnapshot.dynamicLaunchApprovalSubject?.rootWorkflowRunId,
        inherited.parent.id,
    );

    const detached = await launchDynamicParent('other-lineage-root');
    await assert.rejects(
        detached.service.launchPersistedChildFromSnapshot(detached.request),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'persistence_failed'
            && /inconsistent authoritative lineage/u.test(error.message),
    );
    assert.equal(detached.repository.saved.length, 1);
});

void test('missing child definition fails before persistence', async () => {
    const [root] = childWorkflowDefinitions();
    const repository = new TestRunRepository();
    const service = createService({
        definition: root,
        childDefinitions: [],
        repository,
        cipher: new TestCipher(),
    });

    await assert.rejects(
        service.launch({
            workflowName: 'parent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'child_workflow_unavailable',
    );
    assert.equal(repository.saved.length, 0);
});

void test('missing model credentials fail before persistence', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition(undefined, undefined, {
            source: 'gitlab',
            tracker: 'jira',
        }),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser() {
                return null;
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_credentials_unavailable',
    );
    assert.equal(repository.saved.length, 0);
});

void test('model constraints permit a pure JavaScript dynamic workflow and its idempotent restore', async () => {
    const name = 'dynamic-code-runtime';
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            result: {
                with: {task: '${inputs.task}'},
                code: 'return {outcome: inputs.task};',
                outputSchema: `sprout://contracts/${name}-output`,
            },
        },
        returns: '${steps.result.output}',
    });
    const dynamic = dynamicDefinition(graph, taskInputSchema(name), name);
    const repository = new TestRunRepository();
    const service = createService({
        definition: null,
        dynamicDefinition: dynamic,
        repository,
        cipher: new TestCipher(),
        credentials: {
            async getCredentialForUser() {
                assert.fail('Pure JavaScript must not resolve an LLM credential.');
            },
        },
    });
    const request = {
        dynamicWorkflowDefinitionId: dynamic.id,
        userId: 'user-1',
        inputs: {task: 'inspect'},
        idempotencyScope: 'eval-control',
        idempotencyKey: 'pure-code',
    };
    const constraints = {
        requiredModelProvider: 'openai',
        requiredRuntimeMode: 'agent',
    } as const;

    const launched = await service.launchDynamic(request, constraints);
    const restored = await service.launchDynamic(request, constraints);

    assert.deepEqual(launched.modelDecisions, []);
    assert.deepEqual(restored.modelDecisions, []);
    assert.equal(restored.envelope.runId, launched.envelope.runId);
    assert.equal(repository.saved.length, 1);
});

void test('model constraints reject a mismatched decision in a mixed parent and child workflow', async () => {
    const [root, child] = scopedAgentWorkflowDefinitions('anthropic');
    const repository = new TestRunRepository();
    const service = createService({
        definition: root,
        childDefinitions: [child],
        repository,
        cipher: new TestCipher(),
        agentsByWorkflow: {
            [root.name]: normalizeAgentFixture({
                name: 'reporter',
                tools: [],
                requiredIntegrations: [],
                runtime: {mode: 'direct'},
            } as unknown as AgentConfig),
            [child.name]: normalizeAgentFixture({
                name: 'reporter',
                tools: [],
                requiredIntegrations: [],
                runtime: {mode: 'agent'},
            } as unknown as AgentConfig),
        },
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });
    const request = {
        workflowName: root.name,
        userId: 'user-1',
        inputs: {task: 'inspect'},
        idempotencyScope: 'eval-case',
        idempotencyKey: 'mixed-model-constraints',
    };
    const launched = await service.launch(request);
    assert.deepEqual(
        launched.modelDecisions
            .map(({provider, runtimeMode}) => ({provider, runtimeMode}))
            .sort((left, right) => left.provider.localeCompare(right.provider)),
        [
            {provider: 'anthropic', runtimeMode: 'agent'},
            {provider: 'openai', runtimeMode: 'direct'},
        ],
    );

    await assert.rejects(
        service.launch(request, {requiredModelProvider: 'openai'}),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_selection_unresolvable'
            && /selected anthropic, openai/u.test(error.message),
    );
    await assert.rejects(
        service.launch(request, {requiredRuntimeMode: 'direct'}),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_mode_unsupported'
            && /selected agent, direct/u.test(error.message),
    );
    await assert.rejects(
        service.launch({...request, idempotencyKey: 'fresh-provider'}, {
            requiredModelProvider: 'openai',
        }),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_credentials_unavailable',
    );
    assert.equal(repository.saved.length, 1);
});

void test('an agent without an immutable model binding cannot bypass model constraints', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        omitAgentBindings: true,
        agent: normalizeAgentFixture({
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
        } as unknown as AgentConfig),
        credentials: {
            async getCredentialForUser() {
                assert.fail('Missing model bindings must fail before credential lookup.');
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, {requiredModelProvider: 'openai', requiredRuntimeMode: 'agent'}),
        (error: unknown) => error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_selection_unresolvable'
            && /immutable agent binding count/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('required model provider filters workflow agent candidates before credential lookup', async () => {
    const repository = new TestRunRepository();
    const credentialCalls: string[] = [];
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            llm: {
                candidates: [
                    {provider: 'codex', model: 'openai-fallback'},
                    {provider: 'claude', model: 'claude-required'},
                ],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider) {
                credentialCalls.push(provider);
                if (provider !== 'anthropic') {
                    throw new Error(`unexpected credential lookup for ${provider}`);
                }
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    }, {
        requiredModelProvider: 'anthropic',
    });

    assert.deepEqual(credentialCalls, ['anthropic']);
    assert.equal(launched.modelDecisions[0]?.provider, 'anthropic');
    assert.equal(launched.modelDecisions[0]?.model, 'claude-opus');
});

void test('required runtime mode overrides and persists the configured agent mode', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher,
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider) {
                if (provider !== 'openai') return null;
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    }, {
        requiredModelProvider: 'openai',
        requiredRuntimeMode: 'agent',
    });

    assert.equal(launched.modelDecisions[0]?.runtimeMode, 'agent');
    const stored = repository.saved[0];
    assert.ok(stored);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(stored.executableSnapshotJson),
    ) as unknown);
    assert.equal(snapshot.modelDecisions[0]?.runtimeMode, 'agent');
});

void test('dynamic mounts reject an explicit direct runtime override before persistence', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition(undefined, undefined, {}, undefined, true),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
            runtime: {
                mode: 'agent',
                mounts: [{name: 'workspace', target: '/workspace', access: 'readWrite'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider) {
                if (provider !== 'openai') return null;
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, {
            requiredModelProvider: 'openai',
            requiredRuntimeMode: 'direct',
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_mode_unsupported'
            && /dynamic mounts require managed agent/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('runtime mode override rejects incompatible model parameters before persistence', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition({temperature: 0.5}),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider) {
                if (provider !== 'openai') return null;
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }, {
            requiredModelProvider: 'openai',
            requiredRuntimeMode: 'agent',
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_mode_unsupported'
            && /runtime mode "agent"/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('idempotent restore rejects a different required runtime mode', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: [],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'fallback-model'}],
            },
        } as unknown as AgentConfig,
        credentials: {
            async getCredentialForUser(provider) {
                if (provider !== 'openai') return null;
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });
    const request = {
        workflowName: 'agent-example' as const,
        userId: 'user-1',
        inputs: {task: 'inspect'},
        idempotencyScope: 'eval-case',
        idempotencyKey: 'runtime-mode',
    };

    const launched = await service.launch(request, {
        requiredModelProvider: 'openai',
    });
    assert.equal(launched.modelDecisions[0]?.runtimeMode, 'direct');
    await assert.rejects(
        service.launch(request, {requiredRuntimeMode: 'agent'}),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'llm_mode_unsupported'
            && /requires "agent", selected direct/u.test(error.message),
    );
    assert.equal(repository.saved.length, 1);
});

void test('model parameters incompatible with the agent runtime mode fail before persistence', () => {
    const repository = new TestRunRepository();
    assert.throws(
        () => createService({
            definition: unsupportedModeWorkflowDefinition(),
            repository,
            cipher: new TestCipher(),
            agent: {
                name: 'reporter',
                tools: [],
                requiredIntegrations: [],
                runtime: {mode: 'direct'},
                llm: {
                    candidates: [{provider: 'codex', model: 'fallback-model'}],
                },
            } as unknown as AgentConfig,
            credentials: {
                async getCredentialForUser() {
                    return {
                        accessToken: 'secret-token',
                        ownerUserId: 'user-1',
                        source: 'personal' as const,
                    };
                },
            },
        }),
        (error: unknown) =>
            error instanceof WorkflowAgentLlmResolutionError
            && /unsupported in "direct" runtime mode/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('a read_only agent step admits the delegation platform allowlist', async () => {
    const packageMutation = testPackageMutationAgentTool('scm.write');
    const repository = new TestRunRepository();
    const service = createService({
        definition: agentWorkflowDefinition(undefined, undefined, {}, 'read_only'),
        repository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: ['scm.read', packageMutation.name, 'delegate_run', 'list_agents'],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {candidates: [{provider: 'codex', model: 'gpt-5.6'}]},
        } as unknown as AgentConfig,
        toolDefinitions: {[packageMutation.name]: packageMutation},
        packageModuleArtifacts: [testExecutablePackageArtifact([
            testPackageMutationToolBinding(packageMutation.name),
        ])],
        toolReadOnlyHints: {
            'scm.read': true,
            delegate_run: false,
            list_agents: true,
        },
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
        destination: slackDestination('user-1', 'tenant-1'),
    });

    assert.deepEqual(launched.modelDecisions[0]?.allowedToolNames, [
        'delegate_run',
        'list_agents',
        'scm.read',
        packageMutation.name,
    ]);
    const run = repository.saved[0];
    assert.ok(run);
    const inspection = await service.getRunInspection(run.id, 'user-1');
    const presentation = inspection?.definitions[0]?.steps[0]?.presentation;
    assert.ok(presentation && presentation.kind === 'agent');
    assert.deepEqual(presentation.tools, ['delegate_run', 'list_agents', 'scm.read']);
});

void test('a full agent step still rejects the delegation platform allowlist', async () => {
    const service = createService({
        definition: agentWorkflowDefinition(),
        repository: new TestRunRepository(),
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: ['delegate_run'],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {candidates: [{provider: 'codex', model: 'gpt-5.6'}]},
        } as unknown as AgentConfig,
        toolReadOnlyHints: {delegate_run: false},
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });

    await assert.rejects(
        service.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
            destination: slackDestination('user-1', 'tenant-1'),
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'agent_tool_unsafe',
    );
});

void test('non-read-only agent tools are rejected before persistence', async () => {
    const toolRepository = new TestRunRepository();
    const toolService = createService({
        definition: agentWorkflowDefinition(),
        repository: toolRepository,
        cipher: new TestCipher(),
        agent: {
            name: 'reporter',
            tools: ['scm_write'],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'gpt-5.6'}],
            },
        } as unknown as AgentConfig,
        toolReadOnlyHints: {scm_write: false},
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
    });
    await assert.rejects(
        toolService.launch({
            workflowName: 'agent-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'agent_tool_unsafe',
    );
    assert.equal(toolRepository.saved.length, 0);
});

void test('exact package mutation snapshots one Tool binding and all integration bindings', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const toolBinding = {
        packageName: '@sprout/package-tools',
        packageVersion: '1.0.0',
        artifactDigest: `sha256:${'1'.repeat(64)}`,
        kind: 'tool' as const,
        id: 'package.mutate',
        descriptorDigest: `sha256:${'2'.repeat(64)}`,
        handlerDigest: `sha256:${'3'.repeat(64)}`,
    };
    const tool: McpToolDefinition = {
        name: toolBinding.id,
        description: 'Mutate through an exact package Tool.',
        parameters: z.object({}).strict(),
        output: z.object({}).strict(),
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        approval: 'critical',
        requiredIntegrations: ['gitlab', 'jira'],
        annotations: {readOnlyHint: false},
        module: {
            moduleId: toolBinding.packageName,
            kind: 'tool',
            capability: toolBinding.id,
        },
        packageRuntime: {
            toolBinding,
            surfaces: ['agent', 'workflow'],
            mutation: {
                toolId: toolBinding.id,
                toolBinding,
                capabilityDigest: toolBinding.descriptorDigest,
                requiredApproval: 'critical',
                requiredIntegrations: ['gitlab', 'jira'],
            },
            parseInput: (value) => value,
            parseOutput: (value) => value,
        },
        async handler() {
            throw new Error('Package mutation handlers are not invoked directly.');
        },
    };
    const service = createService({
        definition: agentWorkflowDefinition(undefined, undefined, {
            source: 'gitlab',
            tracker: 'jira',
        }),
        repository,
        cipher,
        agent: {
            name: 'reporter',
            tools: [tool.name],
            requiredIntegrations: [],
            runtime: {mode: 'direct'},
            llm: {
                candidates: [{provider: 'codex', model: 'gpt-5.6'}],
            },
        } as unknown as AgentConfig,
        toolDefinitions: {[tool.name]: tool},
        packageModuleArtifacts: [testExecutablePackageArtifact(
            [toolBinding],
            ['gitlab', 'jira'],
        )],
        credentials: {
            async getCredentialForUser() {
                return {
                    accessToken: 'secret-token',
                    ownerUserId: 'user-1',
                    source: 'personal' as const,
                };
            },
        },
        integrationCredentials: {
            async resolveCredentialBinding(_userId, provider) {
                return {
                    provider,
                    authType: 'pat_bearer' as const,
                    accessToken: `${provider}-secret`,
                    scopes: null,
                    isUserOwned: true,
                    accountId: `${provider}-account`,
                    integrationConfig: {},
                    audit: {source: 'user' as const, provider},
                    connectionId: `${provider}-connection`,
                    connectionReference: {
                        provider,
                        scope: {kind: 'user' as const, id: 'user-1'},
                        connectionRef: `${provider}-ref`,
                    },
                    packageBinding: {
                        packageName: `@sprout/${provider}`,
                        packageVersion: '1.0.0',
                        credentialSchemaVersion: 1,
                        configRevision: 'v1',
                    },
                    credentialOwnerUserId: 'user-1',
                    credentialRevision: '2026-07-29T00:00:00.000Z',
                    credentialDigest: stableSha256({provider}),
                };
            },
        },
    });

    const launched = await service.launch({
        workflowName: 'agent-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    assert.equal(launched.modelDecisions[0]?.integrationBindingRefs.length, 2);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(repository.saved[0]?.executableSnapshotJson ?? ''),
    ) as unknown);
    const capability = snapshot.agentSnapshots[0]?.tools[0];
    assert.equal(capability?.readOnlyHint, false);
    assert.deepEqual(capability?.packageRuntimeBinding, toolBinding);
    assert.deepEqual(capability?.requiredIntegrations, ['gitlab', 'jira']);
});

void test('a request-bound mutation may select any connection the launch admitted', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const runtime = ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.checkout];
    const service = createService({
        definition: requestBoundStorageWorkflowDefinition(),
        repository,
        cipher,
        actionOperations: ['gitlab_publish', STORAGE_ACTION_OPERATIONS.checkout],
        actionRequiredIntegrations: {gitlab_publish: ['gitlab']},
        actionAdmissions: {
            [STORAGE_ACTION_OPERATIONS.checkout]: runtime.admission,
        },
        packageModuleArtifacts: [testExecutablePackageArtifact(
            [testPackageMutationToolBinding('gitlab_publish')],
            ['gitlab'],
        )],
        integrationCredentials: {
            async resolveCredentialBinding() {
                return gitlabCredentialBinding();
            },
        },
    });

    await service.launch({
        workflowName: 'request-bound-storage',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const run = repository.saved[0];
    assert.ok(run);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(run.executableSnapshotJson ?? ''),
    ) as unknown);
    const admitted = (JSON.parse(
        cipher.decrypt(run.connectionBindingsJson ?? ''),
    ) as {integrations: Array<{bindingRef: string}>}).integrations.map(
        ({bindingRef}) => bindingRef,
    );
    assert.equal(admitted.length, 1);

    const checkout = snapshot.actionBindings.find(({operation}) =>
        operation === STORAGE_ACTION_OPERATIONS.checkout
    );
    assert.ok(checkout);
    assert.deepEqual(checkout.requestBindingRef, {
        path: ['source', 'connectionBindingRef'],
        required: false,
    });
    // The step declares no integrations of its own, so without the run-wide
    // selectable set every request-carried ref would be rejected.
    assert.deepEqual(checkout.bindingRefs, []);
    assert.deepEqual(checkout.selectableBindingRefs, admitted);

    const publish = snapshot.actionBindings.find(({operation}) =>
        operation === 'gitlab_publish'
    );
    assert.ok(publish);
    assert.equal(publish.requestBindingRef, null);
    assert.deepEqual(publish.bindingRefs, admitted);
    assert.deepEqual(publish.selectableBindingRefs, []);
});

void test('a read package Tool admits against a package artifact that carries no approval floor', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const toolDescriptor = testReadPackageToolDescriptor('jira_observe');
    const service = createService({
        definition: actionWorkflowDefinition(
            undefined,
            toolDescriptor,
            'jira_observe',
            {},
        ),
        repository,
        cipher,
        packageModuleArtifacts: [testExecutablePackageArtifact(
            [testPackageMutationToolBinding('jira_observe')],
            [],
        )],
    });

    await service.launch({
        workflowName: 'action-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const run = repository.saved[0];
    assert.ok(run);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(run.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(snapshot.actionBindings, []);
    assert.equal(snapshot.graph.nodes[0]?.toolDescriptor?.requiredApproval, null);
});

void test('action admission snapshots exact capability and opaque integration binding refs', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const actionPackageBinding = testPackageMutationToolBinding('jira_publish');
    const toolDescriptor = testMutationToolDescriptor('jira_publish', 'normal', ['jira']);
    const service = createService({
        definition: actionWorkflowDefinition(undefined, toolDescriptor, 'jira_publish', {
            tracker: 'jira',
        }),
        repository,
        cipher,
        actionOperations: ['jira_publish'],
        actionRequiredIntegrations: {jira_publish: ['jira']},
        packageModuleArtifacts: [testExecutablePackageArtifact(
            [actionPackageBinding],
            ['jira'],
        )],
        integrationCredentials: {
            async resolveCredentialBinding() {
                return {
                    provider: 'jira',
                    authType: 'pat_bearer' as const,
                    accessToken: 'jira-secret-token',
                    scopes: 'write:jira',
                    isUserOwned: true,
                    accountId: 'jira-account',
                    integrationConfig: {},
                    audit: {
                        source: 'user' as const,
                        provider: 'jira' as const,
                    },
                    connectionId: 'jira-connection-1',
                    connectionReference: {
                        provider: 'jira',
                        scope: {kind: 'user' as const, id: 'user-1'},
                        connectionRef: 'jira-ref-1',
                    },
                    packageBinding: {
                        packageName: '@sprout/jira',
                        packageVersion: '1.0.0',
                        credentialSchemaVersion: 1,
                        configRevision: 'v1',
                    },
                    credentialOwnerUserId: 'user-1',
                    credentialRevision: '2026-07-28T00:00:00.000Z',
                    credentialDigest: stableSha256({credential: 'jira-revision'}),
                };
            },
        },
    });
    await service.launch({
        workflowName: 'action-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });

    const run = repository.saved[0];
    assert.ok(run);
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(run.executableSnapshotJson ?? ''),
    ) as unknown);
    const encryptedBindings = JSON.parse(
        cipher.decrypt(run.connectionBindingsJson ?? ''),
    ) as {integrations?: Array<{bindingRef?: string}>};
    const actionBinding = snapshot.actionBindings[0];
    assert.equal(actionBinding?.operation, 'jira_publish');
    assert.match(actionBinding?.capabilityDigest ?? '', /^sha256:[a-f0-9]{64}$/u);
    const mutationNode = snapshot.graph.nodes[0];
    assert.deepEqual(mutationNode?.toolDescriptor, {
        toolId: 'jira_publish',
        effect: 'mutation',
        idempotent: true,
        descriptorDigest: toolDescriptor.descriptorDigest,
        requiredApproval: toolDescriptor.requiredApproval,
        surfaces: ['workflow'],
        integrationIds: ['jira'],
        packageRuntimeBinding: toolDescriptor.packageRuntimeBinding,
        input: toolDescriptor.input,
        inspection: toolDescriptor.inspection,
        output: toolDescriptor.output,
    });
    assert.equal(
        (mutationNode?.definition as {mutation?: {actionId?: string} | null} | undefined)
            ?.mutation?.actionId,
        'invoke',
    );
    assert.deepEqual(
        actionBinding?.packageRuntimeBinding,
        mutationNode?.toolDescriptor?.packageRuntimeBinding,
    );
    for (const usage of ['request', 'inspection', 'result'] as const) {
        const schema = testActionContractSchema('jira_publish', usage);
        assert.deepEqual(snapshot.contracts[schema.$id], schema);
    }
    assert.deepEqual(actionBinding?.bindingRefs, [
        encryptedBindings.integrations?.[0]?.bindingRef,
    ]);
    assert.doesNotMatch(JSON.stringify(snapshot), /jira-secret-token/u);
    const inspection = await service.getRunInspection(run.id, 'user-1');
    assert.ok(inspection);
    const mutationStep = inspection.definitions[0]?.steps.find(({stepId}) =>
        stepId === 'mutate'
    );
    assert.deepEqual(mutationStep?.presentation, {
        kind: 'tool',
        toolName: 'jira_publish',
        integrations: [{
            workflowAlias: 'tracker',
            provider: 'jira',
            ownerKind: 'personal',
            alias: null,
            accountId: 'jira-account',
            credentialOwnerUserId: 'user-1',
        }],
    });
    assert.equal(
        mutationStep?.presentation !== undefined
        && 'actions' in mutationStep.presentation,
        false,
    );
});

void test('mutation Tools without registered durable adapters fail before persistence', async () => {
    const actionRepository = new TestRunRepository();
    const actionService = createService({
        definition: actionWorkflowDefinition(),
        repository: actionRepository,
        cipher: new TestCipher(),
        actionOperations: [],
    });
    await assert.rejects(
        actionService.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'action_adapter_not_found',
    );
    assert.equal(actionRepository.saved.length, 0);
});

void test('package Tool admission uses the exact package module policy identity', async () => {
    const repository = new TestRunRepository();
    const moduleChecks: string[] = [];
    const toolName = 'jira_publish';
    const toolBinding = testPackageMutationToolBinding(toolName);
    const service = createService({
        definition: actionWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        actionOperations: [toolName],
        packageModuleArtifacts: [testExecutablePackageArtifact([toolBinding])],
        moduleChecks,
        deniedModuleIds: [toolBinding.packageName],
    });

    await assert.rejects(
        service.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'capability_denied',
    );
    assert.equal(repository.saved.length, 0);
    assert.ok(moduleChecks.includes(`${toolBinding.packageName}:tool:${toolName}`));
    assert.ok(!moduleChecks.includes(`jira:tool:${toolName}`));
});

void test('engine storage Tool admission binds exact persisted contracts', async () => {
    const repository = new TestRunRepository();
    const cipher = new TestCipher();
    const service = createService({
        definition: storageInspectWorkflowDefinition(false),
        repository,
        cipher,
    });
    await service.launch({
        workflowName: 'storage-inspect-example',
        userId: 'user-1',
        inputs: {task: 'inspect'},
    });
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(
        cipher.decrypt(repository.saved[0]?.executableSnapshotJson ?? ''),
    ) as unknown);
    assert.deepEqual(
        Object.keys(snapshot.contracts).sort(),
        [
            'sprout://contracts/storage-inspect-example-input',
            'sprout://contracts/storage-inspect-example-output',
            storageInspectDescriptor().input.contractId,
            storageInspectDescriptor().output.contractId,
        ].sort(),
    );
    assert.equal(snapshot.graph.nodes[0]?.toolDescriptor?.toolId,
        STORAGE_INSPECT_WORKSPACE_TOOL);
    assert.equal(snapshot.graph.nodes[0]?.toolDescriptor?.descriptorDigest,
        storageInspectDescriptor().descriptorDigest);

    const tamperedRepository = new TestRunRepository();
    const tamperedService = createService({
        definition: storageInspectWorkflowDefinition(true),
        repository: tamperedRepository,
        cipher: new TestCipher(),
    });
    await assert.rejects(
        tamperedService.launch({
            workflowName: 'storage-inspect-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'contract_unavailable'
            && /does not match its exact compiled schema identity/u.test(error.message),
    );
    assert.equal(tamperedRepository.saved.length, 0);

    const moduleRepository = new TestRunRepository();
    const moduleService = createService({
        definition: storageInspectWorkflowDefinition(false),
        repository: moduleRepository,
        cipher: new TestCipher(),
        deniedModuleIds: [STORAGE_INSPECT_WORKSPACE_TOOL],
    });
    await assert.rejects(
        moduleService.launch({
            workflowName: 'storage-inspect-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'capability_denied',
    );
    assert.equal(moduleRepository.saved.length, 0);
});

void test('mutation Tool floor rejects a lower authored approval during compilation', () => {
    assert.throws(
        () => actionWorkflowDefinition(
            'normal',
            testMutationToolDescriptor('jira_publish', 'critical'),
        ),
        (error: unknown) =>
            error instanceof WorkflowCompilationError
            && /declares approval "normal" below required floor "critical"/u.test(
                error.message,
            ),
    );
});

void test('action admission rejects a runtime descriptor that differs from the catalog graph', async () => {
    const repository = new TestRunRepository();
    const service = createService({
        definition: actionWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        actionOperations: ['jira_publish'],
        actionDescriptorDigests: {
            jira_publish: `sha256:${'f'.repeat(64)}`,
        },
    });
    await assert.rejects(
        service.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'admission_failed'
            && /does not match its exact compiled descriptor/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

void test('package mutation admission rejects exact runtime binding drift', async () => {
    const cases: readonly Readonly<{
        label: string;
        override: TestPackageMutationBindingOverride;
        errorCode: 'admission_failed' | 'action_adapter_not_found';
    }>[] = [
        {
            label: 'packageVersion',
            override: {packageVersion: '2.0.0'},
            errorCode: 'admission_failed',
        },
        {
            label: 'artifactDigest',
            override: {artifactDigest: stableSha256({drift: 'artifact'})},
            errorCode: 'admission_failed',
        },
        {
            label: 'handlerDigest',
            override: {handlerDigest: stableSha256({drift: 'handler'})},
            errorCode: 'admission_failed',
        },
        {
            label: 'kind',
            override: {kind: 'integration'},
            errorCode: 'action_adapter_not_found',
        },
    ];
    for (const drift of cases) {
        const repository = new TestRunRepository();
        const service = createService({
            definition: actionWorkflowDefinition(),
            repository,
            cipher: new TestCipher(),
            actionOperations: ['jira_publish'],
            actionPackageBindingOverrides: {jira_publish: drift.override},
        });
        await assert.rejects(
            service.launch({
                workflowName: 'action-example',
                userId: 'user-1',
                inputs: {task: 'inspect'},
            }),
            (error: unknown) =>
                error instanceof WorkflowEngineLaunchError
                && error.code === drift.errorCode,
            drift.label,
        );
        assert.equal(repository.saved.length, 0, drift.label);
    }
});

void test('mutation Tool admission requires the compiled authority to match live authority', async () => {
    const packageRepository = new TestRunRepository();
    const packageDescriptor = testMutationToolDescriptor('jira_publish');
    const packageService = createService({
        definition: actionWorkflowDefinition('critical', {
            ...packageDescriptor,
            packageRuntimeBinding: null,
        }),
        repository: packageRepository,
        cipher: new TestCipher(),
        actionOperations: ['jira_publish'],
    });
    await assert.rejects(
        packageService.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'tool_not_found',
    );
    assert.equal(packageRepository.saved.length, 0);

    const authorityRepository = new TestRunRepository();
    const authorityService = createService({
        definition: actionWorkflowDefinition(),
        repository: authorityRepository,
        cipher: new TestCipher(),
        actionOperations: ['jira_publish'],
        actionAdmissions: {
            jira_publish: testEngineActionAdmission('jira_publish'),
        },
    });
    await assert.rejects(
        authorityService.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'admission_failed',
    );
    assert.equal(authorityRepository.saved.length, 0);
});

void test('action admission rejects a stored schema that differs from the compiled identity', async () => {
    const repository = new TestRunRepository();
    const request = testActionContractSchema('jira_publish', 'request');
    const service = createService({
        definition: actionWorkflowDefinition(),
        repository,
        cipher: new TestCipher(),
        actionOperations: ['jira_publish'],
        extraContracts: [{
            contractId: request.$id,
            schema: {...request, additionalProperties: false},
        }],
    });
    await assert.rejects(
        service.launch({
            workflowName: 'action-example',
            userId: 'user-1',
            inputs: {task: 'inspect'},
        }),
        (error: unknown) =>
            error instanceof WorkflowEngineLaunchError
            && error.code === 'contract_unavailable'
            && /does not match its exact compiled schema identity/u.test(error.message),
    );
    assert.equal(repository.saved.length, 0);
});

function createService(input: {
    definition: ActiveWorkflowDefinition | null;
    childDefinitions?: ActiveWorkflowDefinition[];
    extraContracts?: Array<{
        contractId: string;
        schema: Readonly<Record<string, unknown>>;
    }>;
    repository: TestRunRepository;
    budgetRepository?: TestBudgetRepository;
    stepRepository?: TestStepRepository;
    /** Collects the run ids a live report row was created for. */
    runReports?: string[];
    cipher: TestCipher;
    agent?: AgentConfig;
    omitAgentBindings?: boolean;
    catalogAgent?: AgentConfig;
    agentsByWorkflow?: Readonly<Record<string, AgentConfig>>;
    catalogAgentsByWorkflow?: Readonly<Record<string, AgentConfig>>;
    credentials?: Pick<CredentialManagerService, 'getCredentialForUser'>;
    integrationCredentials?: Partial<Pick<
        IntegrationCredentialService,
        'resolveCredentialBinding' | 'resolveCredentialBindingByRef'
    >>;
    moduleChecks?: string[];
    deniedModuleCapabilities?: string[];
    deniedModuleIds?: string[];
    users?: Record<string, {
        role: 'user' | 'admin';
        teamId: string;
    }>;
    sourceAgentRuns?: Array<{id: number; teamId: string; principalUserId: string}>;
    identityExternalIds?: Record<string, string | null>;
    snapshotLookups?: string[];
    actionOperations?: string[];
    actionRequiredIntegrations?: Record<string, string[]>;
    actionRequiredApprovals?: Record<string, 'none' | 'normal' | 'critical'>;
    actionDescriptorDigests?: Record<string, string>;
    actionPackageBindingOverrides?: Record<string, TestPackageMutationBindingOverride>;
    actionAdmissions?: Record<string, WorkflowActionAdapterAdmission>;
    toolReadOnlyHints?: Record<string, boolean | null>;
    toolDefinitions?: Record<string, McpToolDefinition>;
    runRelations?: Pick<
        WorkflowRunRelationService,
        | 'requireActiveRunChainWithManager'
        | 'findByParentStepItemWithManager'
        | 'createWithManager'
    >;
    authoritativeRootWorkflowRunId?: string;
    inputValidators?: Pick<WorkflowInputValidatorRegistryService, 'validate'>
        & Partial<Pick<WorkflowInputValidatorRegistryService, 'packageBinding'>>;
    zodSchemas?: Readonly<Record<string, z.ZodType>>;
    zodRegistryLookups?: Array<Readonly<{
        catalogSnapshotId: string;
        artifactDigests: readonly string[];
    }>>;
    zodRegistryError?: Error;
    packageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[];
    packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
    dynamicDefinition?: DynamicWorkflowDefinition;
    dynamicBindingAvailable?: boolean;
    dynamicDefinitionAvailable?: boolean;
    dynamicAdmissionError?: Error;
    dynamicBindingLookups?: unknown[];
    dynamicDefinitionLookups?: unknown[];
    dynamicAdmissionAssertions?: DynamicWorkflowDefinition[];
    dynamicArtifactResolutions?: DynamicWorkflowDefinition[];
    dynamicPackageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[];
    dynamicFenceBinding?: AgentConversationBindingEntity | null;
    dynamicFenceDefinition?: DynamicWorkflowDefinitionEntity | null;
    dynamicFenceUser?: UserEntity | null;
    dynamicFenceIdentity?: UserIdentityEntity | null;
    dynamicFenceBindingLookups?: unknown[];
    dynamicFenceDefinitionLookups?: unknown[];
    dynamicFenceUserLookups?: unknown[];
    dynamicFenceIdentityLookups?: unknown[];
    transactionEvents?: string[];
}): WorkflowEngineLaunchService {
    const moduleChecks = input.moduleChecks ?? [];
    const budgetRepository = input.budgetRepository ?? new TestBudgetRepository();
    const stepRepository = input.stepRepository ?? new TestStepRepository();
    const runtimeAgent = input.agent === undefined
        ? undefined
        : normalizeAgentFixture(input.agent);
    const catalogAgent = input.catalogAgent === undefined
        ? runtimeAgent
        : normalizeAgentFixture(input.catalogAgent);
    const persistedAgent = runtimeAgent ?? catalogAgent;
    const agentsByWorkflow = new Map(
        Object.entries(input.agentsByWorkflow ?? {}).map(([workflowName, agent]) => [
            workflowName,
            normalizeAgentFixture(agent),
        ]),
    );
    const catalogAgentsByWorkflow = new Map(
        Object.entries(input.catalogAgentsByWorkflow ?? {}).map(([workflowName, agent]) => [
            workflowName,
            normalizeAgentFixture(agent),
        ]),
    );
    const prepareDefinition = (
        candidate: ActiveWorkflowDefinition,
    ): ActiveWorkflowDefinition => {
        const definitionAgent = agentsByWorkflow.get(candidate.name) ?? persistedAgent;
        const bindingAgent = catalogAgentsByWorkflow.get(candidate.name)
            ?? agentsByWorkflow.get(candidate.name)
            ?? catalogAgent;
        const agentBindings = (input.omitAgentBindings ? [] : candidate.compiledGraph.nodes)
            .filter((node) => 'agent' in node.definition)
            .map((node) => {
                if (!('agent' in node.definition)) {
                    throw new Error(`Step "${node.id}" is not an agent step.`);
                }
                if (
                    bindingAgent === undefined
                    || bindingAgent.name !== node.definition.agent
                ) {
                    throw new Error(
                        `No catalog agent fixture for "${node.definition.agent}".`,
                    );
                }
                return resolveWorkflowAgentLlmBinding({
                    stepId: node.id,
                    agentName: node.definition.agent,
                    stepSelection: node.definition.llm,
                    agentConfig: bindingAgent,
                });
            });
        return {
            ...candidate,
            agents: definitionAgent === undefined ? [] : [definitionAgent],
            agentsDigest: stableSha256(
                definitionAgent === undefined ? [] : [definitionAgent],
            ),
            agentBindings,
            agentBindingsDigest: stableSha256(agentBindings),
        };
    };
    const rootDefinition = input.definition === null
        ? null
        : prepareDefinition(input.definition);
    const childDefinitions = (input.childDefinitions ?? []).map(prepareDefinition);
    const activeDefinition = rootDefinition ?? childDefinitions[0] ?? null;
    const preparedDefinitions = [
        ...(rootDefinition === null ? [] : [rootDefinition]),
        ...childDefinitions,
    ];
    const compiledToolNodes = [
        ...preparedDefinitions.map(({compiledGraph}) => compiledGraph),
        ...(input.dynamicDefinition === undefined
            ? []
            : [input.dynamicDefinition.definition.compiledGraph]),
    ].flatMap(({nodes}) => nodes.filter((node) => node.toolDescriptor !== undefined));
    const definitionArtifacts = preparedDefinitions.filter((definition, index, definitions) =>
        definitions.findIndex((candidate) =>
            candidate.packageName === definition.packageName
            && candidate.packageVersion === definition.packageVersion
        ) === index
    ).map((definition) => testPackageModuleArtifactSnapshot(
        definition.packageName,
        definition.packageVersion,
    ));
    const packageToolBindings = compiledToolNodes.flatMap((node) => {
            const binding = node.toolDescriptor?.packageRuntimeBinding;
            return binding === null || binding === undefined ? [] : [binding];
        });
    const packageToolArtifacts = packageToolBindings
        .filter((binding, index, bindings) =>
            bindings.findIndex((candidate) =>
                candidate.packageName === binding.packageName
                && candidate.packageVersion === binding.packageVersion
                && candidate.artifactDigest === binding.artifactDigest
            ) === index
        )
        .map((binding) => testExecutablePackageArtifact(
            packageToolBindings.filter((candidate) =>
                candidate.packageName === binding.packageName
                && candidate.packageVersion === binding.packageVersion
                && candidate.artifactDigest === binding.artifactDigest
            ),
        ));
    const packageModuleArtifacts = input.packageModuleArtifacts ?? [
        ...definitionArtifacts,
        ...packageToolArtifacts,
    ];
    const zodRuntime = {
        async forExecutableSnapshot(snapshot: {
            catalogSnapshotId: string;
            packageModuleArtifacts: readonly {artifactDigest: string}[];
        }) {
            input.zodRegistryLookups?.push({
                catalogSnapshotId: snapshot.catalogSnapshotId,
                artifactDigests: snapshot.packageModuleArtifacts.map(
                    ({artifactDigest}) => artifactDigest,
                ),
            });
            if (input.zodRegistryError !== undefined) throw input.zodRegistryError;
            const registry = new ZodContractRegistry();
            const fallbackSchemas = new Map<string, z.ZodType>();
            for (const definition of [
                ...(rootDefinition === null ? [] : [rootDefinition]),
                ...childDefinitions,
            ]) {
                const contractId = definition.compiledGraph.inputSchema;
                const schema = input.zodSchemas?.[contractId]
                    ?? fallbackSchemas.get(contractId)
                    ?? z.unknown();
                fallbackSchemas.set(contractId, schema);
                registry.register(
                    {
                        contractId,
                        schemaDigest: stableSha256(definition.inputSchema),
                    },
                    schema,
                );
            }
            if (input.dynamicDefinition !== undefined) {
                const contractId = input.dynamicDefinition.definition.compiledGraph
                    .inputSchema;
                const schema = input.zodSchemas?.[contractId] ?? z.unknown();
                registry.register(
                    {
                        contractId,
                        schemaDigest: stableSha256(input.dynamicDefinition.inputSchema),
                    },
                    schema,
                );
            }
            return registry;
        },
    } as unknown as WorkflowZodRuntimeRegistryService;
    const catalog = {
        async getActiveWorkflow(name: string) {
            return rootDefinition?.name === name && rootDefinition.entrypoint
                ? rootDefinition
                : null;
        },
        async listPackageModuleSnapshots(snapshotId?: string) {
            if (
                snapshotId !== undefined
                && activeDefinition?.catalogSnapshotId !== snapshotId
            ) {
                return [];
            }
            return packageModuleArtifacts;
        },
        async getActiveSnapshot() {
            if (activeDefinition === null) return null;
            return {
                id: activeDefinition.catalogSnapshotId,
                catalogSnapshotHash: activeDefinition.catalogSnapshotHash,
                status: 'active' as const,
                engineVersion: 'workflow-engine-test',
                sourceConfigDigest: stableSha256({source: 'test'}),
                builtAt: activeDefinition.builtAt,
                activatedAt: activeDefinition.builtAt,
            };
        },
        async getWorkflowFromSnapshot(snapshotId: string, name: string) {
            input.snapshotLookups?.push(`${snapshotId}:${name}`);
            return [
                ...(rootDefinition === null ? [] : [rootDefinition]),
                ...childDefinitions,
            ].find((definition) =>
                definition.catalogSnapshotId === snapshotId
                && definition.name === name
            ) ?? null;
        },
        async getContractsFromSnapshot(snapshotId: string) {
            const definitions = [
                ...(rootDefinition === null ? [] : [rootDefinition]),
                ...childDefinitions,
            ].filter((definition) => definition.catalogSnapshotId === snapshotId);
            const contracts = new Map<string, Readonly<Record<string, unknown>>>();
            for (const definition of definitions) {
                for (const schema of [definition.inputSchema, definition.outputSchema]) {
                    const contractId = schema.$id;
                    if (typeof contractId === 'string') contracts.set(contractId, schema);
                }
                for (const node of definition.compiledGraph.nodes) {
                    const toolDescriptor = node.toolDescriptor;
                    if (
                        toolDescriptor !== undefined
                        && resolveWorkflowEngineToolCompilationDescriptor(
                            toolDescriptor.toolId,
                            definition.name,
                        ) === undefined
                    ) {
                        for (const usage of ['request', 'result'] as const) {
                            const schema = testActionContractSchema(
                                toolDescriptor.toolId,
                                usage,
                            );
                            contracts.set(schema.$id, schema);
                        }
                        const inspection = compiledToolInspectionContract(toolDescriptor);
                        if (inspection !== null) {
                            const schema = testActionContractSchema(
                                toolDescriptor.toolId,
                                'inspection',
                            );
                            contracts.set(schema.$id, schema);
                        }
                    }
                }
            }
            for (const contract of input.extraContracts ?? []) {
                contracts.set(contract.contractId, contract.schema);
            }
            return [...contracts.entries()].map(([contractId, schema], index) => {
                const schemaDigest = stableSha256(schema);
                return {
                    id: `contract-${index}`,
                    catalogSnapshotId: snapshotId,
                    packageName: '@sprout/workflows-example',
                    packageVersion: '1.0.0',
                    contractId,
                    sourcePath: `schemas/${index}.schema.json`,
                    schemaDigest,
                    effectiveSchemaId:
                        `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
                    schema,
                    builtAt: new Date('2026-07-28T00:00:00.000Z'),
                };
            });
        },
    } as WorkflowCatalogRegistryService;
    const users = {
        async findByUserId(userId: string) {
            const configured = input.users?.[userId];
            if (configured !== undefined) {
                return {
                    userId,
                    active: true,
                    ...configured,
                };
            }
            if (userId !== 'user-1') return null;
            return {
                userId,
                active: true,
                role: 'user' as const,
                teamId: '',
            };
        },
    } as UserService;
    const credentials = input.credentials ?? {
        async getCredentialForUser() {
            return null;
        },
    };
    const identities = {
        async findExternalIdForChannel(userId: string, channel: string) {
            const key = `${channel}:${userId}`;
            return key in (input.identityExternalIds ?? {})
                ? input.identityExternalIds?.[key] ?? null
                : userId;
        },
    } as UserIdentityService;
    const integrations = {
        async resolveCredentialBinding() {
            return null;
        },
        async resolveCredentialBindingByRef() {
            return null;
        },
        ...input.integrationCredentials,
    };
    const tools = {
        byName(name: string) {
            const exact = input.toolDefinitions?.[name];
            if (exact !== undefined) return exact;
            const workflowName = activeDefinition?.name
                ?? input.dynamicDefinition?.definition.compiledGraph.name;
            const engine = workflowName === undefined
                ? undefined
                : resolveWorkflowEngineToolCompilationDescriptor(name, workflowName);
            if (engine !== undefined) {
                return {
                    name,
                    description: name,
                    parameters: z.object({}).passthrough(),
                    inputContractId: engine.input.contractId,
                    output: z.unknown(),
                    outputContractId: engine.output.contractId,
                    effect: engine.effect,
                    idempotent: engine.idempotent,
                    surfaces: engine.surfaces,
                    ...(engine.requiredApproval === null
                        ? {}
                        : {approvalFloor: engine.requiredApproval}),
                    annotations: {readOnlyHint: engine.effect === 'read'},
                    module: {
                        moduleId: name,
                        kind: 'tool' as const,
                        capability: name,
                    },
                    async handler() {
                        return null;
                    },
                };
            }
            const configured = input.toolReadOnlyHints?.[name];
            if (configured === null) return undefined;
            return {
                name,
                description: name,
                parameters: z.object({}).strict(),
                annotations: {readOnlyHint: configured ?? true},
                module: {
                    moduleId: name.split('.')[0] ?? name,
                    kind: 'tool' as const,
                    capability: name,
                },
                async handler() {
                    return null;
                },
            };
        },
        activePackageBinding(name: string) {
            return input.toolDefinitions?.[name]?.packageRuntime?.toolBinding ?? null;
        },
    } as ToolRegistryService;
    const actionAdapters = {
        listOperations() {
            return input.actionOperations ?? [];
        },
        getAdmission(operation: string) {
            if (input.actionOperations?.includes(operation) !== true) {
                throw new Error(`Unknown action operation "${operation}".`);
            }
            const configuredAdmission = input.actionAdmissions?.[operation];
            if (configuredAdmission !== undefined) return configuredAdmission;
            const packageRuntimeBinding = {
                ...testPackageMutationToolBinding(operation),
                ...input.actionPackageBindingOverrides?.[operation],
            };
            return {
                capabilityDigest:
                    testPackageMutationToolBinding(operation).descriptorDigest,
                requiredIntegrations:
                    input.actionRequiredIntegrations?.[operation] ?? [],
                requiredApproval: input.actionRequiredApprovals?.[operation] ?? 'normal',
                requestBindingRef: null,
                packageRuntimeBinding: {
                    ...packageRuntimeBinding,
                    descriptorDigest: input.actionDescriptorDigests?.[operation]
                        ?? packageRuntimeBinding.descriptorDigest,
                },
            };
        },
    } as unknown as WorkflowActionAdapterRegistry;
    const loadedPackageTools = compiledToolNodes.flatMap((node) => {
            const descriptor = node.toolDescriptor;
            const binding = descriptor?.packageRuntimeBinding;
            if (descriptor === undefined || binding === null || binding === undefined) {
                return [];
            }
            const materializedSchema = (
                identity: WorkflowResolvedToolDescriptor['input'],
            ) => ({
                source: 'contract' as const,
                ...identity,
                jsonSchema: {
                    $id: identity.contractId,
                    type: 'object',
                    additionalProperties: true,
                },
            });
            const toolDescriptor: SproutTool = {
                kind: 'tool',
                id: descriptor.toolId,
                effect: descriptor.effect,
                idempotent: descriptor.idempotent,
                surfaces: descriptor.surfaces,
                ...(descriptor.effect === 'mutation'
                    ? {approvalFloor: descriptor.requiredApproval ?? 'normal'}
                    : {}),
                ...(descriptor.integrationIds.length === 0
                    ? {}
                    : {integrationIds: descriptor.integrationIds}),
                inputContractId: descriptor.input.contractId,
                outputContractId: descriptor.output.contractId,
                async handler() {
                    return {};
                },
            } as SproutTool;
            const loaded: LoadedPackageDescriptor<SproutTool> = {
                packageName: binding.packageName,
                packageVersion: binding.packageVersion,
                artifactDigest: binding.artifactDigest,
                descriptorDigest: binding.descriptorDigest,
                handlerDigest: binding.handlerDigest,
                binding,
                descriptor: toolDescriptor,
                schemas: {
                    input: materializedSchema(descriptor.input),
                    output: materializedSchema(descriptor.output),
                },
            };
            return [loaded];
        });
    const loadedPackageModules = loadedPackageTools
        .filter((loaded, index, all) => all.findIndex((candidate) =>
            candidate.packageName === loaded.packageName
            && candidate.packageVersion === loaded.packageVersion
            && candidate.artifactDigest === loaded.artifactDigest
        ) === index)
        .map((loaded): LoadedPackageModule => {
            const snapshot = packageModuleArtifacts.find((candidate) =>
                candidate.packageName === loaded.packageName
                && candidate.packageVersion === loaded.packageVersion
                && candidate.artifactDigest === loaded.artifactDigest
            );
            return {
                packageName: loaded.packageName,
                packageVersion: loaded.packageVersion,
                dependencies: [],
                artifactDigest: loaded.artifactDigest,
                artifactBase64: snapshot?.artifactBase64 ?? '',
                descriptorDigest: snapshot?.descriptorDigest
                    ?? stableSha256({package: loaded.packageName, kind: 'descriptor'}),
                handlerDigest: snapshot?.handlerDigest
                    ?? stableSha256({package: loaded.packageName, kind: 'handler'}),
                handlerRuntime: 'live_nest',
                definition: {} as LoadedPackageModule['definition'],
                descriptors: loadedPackageTools.filter((candidate) =>
                    candidate.packageName === loaded.packageName
                    && candidate.packageVersion === loaded.packageVersion
                    && candidate.artifactDigest === loaded.artifactDigest
                ),
            };
        });
    const packageRuntime = {
        resolveExact(binding: PackageRuntimeBinding) {
            const loaded = loadedPackageTools.find((candidate) =>
                stableJson(candidate.binding) === stableJson(binding)
            );
            if (loaded === undefined) {
                throw new Error(`Unknown exact package Tool binding "${binding.id}".`);
            }
            return loaded;
        },
        resolveExactModule(binding: Pick<
            PackageRuntimeBinding,
            'packageName' | 'packageVersion' | 'artifactDigest'
        >) {
            const loaded = loadedPackageModules.find((candidate) =>
                candidate.packageName === binding.packageName
                && candidate.packageVersion === binding.packageVersion
                && candidate.artifactDigest === binding.artifactDigest
            );
            if (loaded === undefined) {
                throw new Error(`Unknown exact package module "${binding.packageName}".`);
            }
            return loaded;
        },
    };
    const modulePolicies = {
        checkAccess(request: {moduleId: string; kind: string; capability?: string}) {
            moduleChecks.push(
                `${request.moduleId}:${request.kind}:${request.capability ?? ''}`,
            );
            if (request.capability !== undefined
                && input.deniedModuleCapabilities?.includes(request.capability) === true) {
                return {
                    ok: false as const,
                    code: 'capability_denied' as const,
                    message: `Capability "${request.capability}" is denied.`,
                };
            }
            if (input.deniedModuleIds?.includes(request.moduleId) === true) {
                return {
                    ok: false as const,
                    code: 'module_disabled' as const,
                    message: `Module "${request.moduleId}" is disabled.`,
                };
            }
            return {ok: true as const};
        },
    } as TeamModulePolicyService;
    const dynamicDefinition = input.dynamicDefinition;
    const agentConversations = dynamicDefinition === undefined
        ? undefined
        : {
            async resolveActiveBinding(key: unknown) {
                input.dynamicBindingLookups?.push(key);
                if (input.dynamicBindingAvailable === false) return null;
                return {
                    id: dynamicDefinition.provenance.conversationBindingId,
                    revision: dynamicDefinition.provenance.conversationBindingRevision,
                    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
                };
            },
        } as AgentConversationSessionService;
    const dynamicDefinitions = dynamicDefinition === undefined
        ? undefined
        : {
            async getActiveOwned(lookup: unknown) {
                input.dynamicDefinitionLookups?.push(lookup);
                return input.dynamicDefinitionAvailable === false
                    ? null
                    : dynamicDefinition;
            },
            async assertCurrentAdmission(definition: DynamicWorkflowDefinition) {
                input.dynamicAdmissionAssertions?.push(definition);
                if (input.dynamicAdmissionError !== undefined) {
                    throw input.dynamicAdmissionError;
                }
            },
            async resolvePackageArtifacts(definition: DynamicWorkflowDefinition) {
                input.dynamicArtifactResolutions?.push(definition);
                return input.dynamicPackageModuleArtifacts ?? [];
            },
        } as unknown as DynamicWorkflowDefinitionService;
    const fenceBinding = input.dynamicFenceBinding === undefined
        ? dynamicDefinition === undefined
            ? null
            : ({
                id: dynamicDefinition.provenance.conversationBindingId,
                expiresAt: new Date('2099-01-01T00:00:00.000Z'),
            } as AgentConversationBindingEntity)
        : input.dynamicFenceBinding;
    const fenceDefinition = input.dynamicFenceDefinition === undefined
        ? dynamicDefinition === undefined
            ? null
            : ({
                id: dynamicDefinition.id,
                conversationBindingId:
                    dynamicDefinition.provenance.conversationBindingId,
                ownerUserId: dynamicDefinition.provenance.ownerUserId,
                ownerTeamId: dynamicDefinition.provenance.ownerTeamId,
                definitionDigest: dynamicDefinition.definitionDigest,
            } as unknown as DynamicWorkflowDefinitionEntity)
        : input.dynamicFenceDefinition;
    const configuredFenceUser = input.users?.[
        dynamicDefinition?.provenance.ownerUserId ?? 'user-1'
    ];
    const fenceUser = input.dynamicFenceUser === undefined
        ? ({
            userId: dynamicDefinition?.provenance.ownerUserId ?? 'user-1',
            active: true,
            role: configuredFenceUser?.role ?? 'user',
            teamId: configuredFenceUser?.teamId ?? '',
        } as UserEntity)
        : input.dynamicFenceUser;
    const fenceIdentity = input.dynamicFenceIdentity === undefined
        ? ({
            userId: dynamicDefinition?.provenance.ownerUserId ?? 'user-1',
            channel: 'slack',
            externalId: dynamicDefinition?.provenance.ownerUserId ?? 'user-1',
        } as UserIdentityEntity)
        : input.dynamicFenceIdentity;
    return new WorkflowEngineLaunchService(
        catalog,
        {
            async transaction<T>(run: (manager: EntityManager) => Promise<T>): Promise<T> {
                input.transactionEvents?.push('transaction:start');
                const manager = {
                    async query(sql: string, parameters: readonly unknown[]) {
                        assert.equal(sql, 'SELECT id FROM runs WHERE id=? AND teamId IS ? AND principalUserId=?');
                        return (input.sourceAgentRuns ?? []).filter((run) => run.id === parameters[0]
                            && run.teamId === parameters[1] && run.principalUserId === parameters[2]).map(({id}) => ({id}));
                    },
                    getRepository(target: unknown) {
                        if (target === WorkflowBudgetAccountEntity) return budgetRepository;
                        if (target === WorkflowStepStateEntity) return stepRepository;
                        if (target === AgentConversationBindingEntity) {
                            return {
                                async findOne(lookup: unknown) {
                                    input.transactionEvents?.push('fence:binding');
                                    input.dynamicFenceBindingLookups?.push(lookup);
                                    return fenceBinding;
                                },
                            };
                        }
                        if (target === DynamicWorkflowDefinitionEntity) {
                            return {
                                async findOne(lookup: unknown) {
                                    input.transactionEvents?.push('fence:definition');
                                    input.dynamicFenceDefinitionLookups?.push(lookup);
                                    return fenceDefinition;
                                },
                            };
                        }
                        if (target === UserEntity) {
                            return {
                                async findOneBy(where: {userId: string}) {
                                    if (input.dynamicFenceUser !== undefined) return input.dynamicFenceUser;
                                    return {...fenceUser, userId: where.userId, ...input.users?.[where.userId]};
                                },
                                async findOne(lookup: unknown) {
                                    input.transactionEvents?.push('fence:user');
                                    input.dynamicFenceUserLookups?.push(lookup);
                                    return fenceUser;
                                },
                            };
                        }
                        if (target === UserIdentityEntity) {
                            return {
                                async findOne(lookup: unknown) {
                                    input.transactionEvents?.push('fence:identity');
                                    input.dynamicFenceIdentityLookups?.push(lookup);
                                    return fenceIdentity;
                                },
                            };
                        }
                        if (input.transactionEvents === undefined) {
                            return input.repository;
                        }
                        return {
                            async findOne(lookup: {where: Partial<WorkflowRunEntity>}) {
                                input.transactionEvents?.push('run:find');
                                return input.repository.findOne(lookup);
                            },
                            async save(entity: WorkflowRunEntity) {
                                input.transactionEvents?.push('run:save');
                                return input.repository.save(entity);
                            },
                        };
                    },
                } as unknown as EntityManager;
                try {
                    const result = await run(manager);
                    input.transactionEvents?.push('transaction:commit');
                    return result;
                } catch (error) {
                    input.transactionEvents?.push('transaction:rollback');
                    throw error;
                }
            },
        } as DataSource,
        input.repository as unknown as Repository<WorkflowRunEntity>,
        users,
        identities,
        credentials as CredentialManagerService,
        integrations as IntegrationCredentialService,
        tools,
        actionAdapters,
        {
            approvalPolicyMode: 'approvals_for_all',
            approvalPolicyAllowedModes: [
                'full_auto',
                'critical_only',
                'approvals_for_all',
            ],
            approvalPolicyMinimumNoApprovalLevel: undefined,
        } as unknown as AppConfig,
        modulePolicies,
        (input.runRelations ?? {
            async requireActiveRunChainWithManager(
                _manager: EntityManager,
                workflowRunId: string,
            ) {
                const run = await input.repository.findOneBy({id: workflowRunId});
                assert.ok(run);
                const current = {
                    workflowRunId: run.id,
                    executionEpoch: run.executionEpoch,
                    status: run.status,
                    catalogSnapshotId: run.catalogSnapshotId,
                    runtimePolicyJson: run.runtimePolicyJson,
                };
                const rootWorkflowRunId = input.authoritativeRootWorkflowRunId
                    ?? workflowRunId;
                return rootWorkflowRunId === workflowRunId
                    ? [current]
                    : [{...current, workflowRunId: rootWorkflowRunId}, current];
            },
            async findByParentStepItemWithManager() {
                return null;
            },
            async createWithManager(_manager: EntityManager, relation: {
                parentWorkflowRunId: string;
                childWorkflowRunId: string;
                stepId: string;
                itemKey?: string | null;
            }) {
                return {
                    id: `relation-${relation.childWorkflowRunId}`,
                    parentWorkflowRunId: relation.parentWorkflowRunId,
                    childWorkflowRunId: relation.childWorkflowRunId,
                    stepId: relation.stepId,
                    itemKey: relation.itemKey ?? null,
                    parentExecutionEpoch: 0,
                    childExecutionEpoch: 0,
                    status: 'active' as const,
                    cancellationRequestedAt: null,
                    cancellationRequestDigest: null,
                    terminalStatus: null,
                    terminalCompletionSequence: null,
                    terminalResultDigest: null,
                    terminalAt: null,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                };
            },
        }) as unknown as WorkflowRunRelationService,
        input.inputValidators === undefined
            ? undefined
            : {
                ...input.inputValidators,
                packageBinding: input.inputValidators.packageBinding
                    ?? (() => undefined),
            } as WorkflowInputValidatorRegistryService,
        packageRuntime as unknown as PackageRuntimeRegistryService,
        zodRuntime,
        input.packageInvocationConfigs === undefined
            ? undefined
            : {
                packageInvocationConfigsForArtifacts() {
                    return input.packageInvocationConfigs ?? [];
                },
            } as unknown as PackageRuntimeBridgeService,
        agentConversations,
        dynamicDefinitions,
        input.runReports === undefined
            ? undefined
            : ({
                async createWithManager(
                    _manager: EntityManager,
                    report: {workflowRunId: string},
                ) {
                    input.runReports?.push(report.workflowRunId);
                },
            } as unknown as WorkflowRunReportService),
        new WorkflowLiveExecutableRegistryService(
        ),
    );
}

function valueWorkflowDefinition(
    inputValidator?: string,
    entrypoint = true,
    integrations: Readonly<Record<string, string>> = {},
): ActiveWorkflowDefinition {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'example',
        integrations,
        entrypoint,
        inputSchema: 'sprout://contracts/example-input',
        ...(inputValidator === undefined ? {} : {inputValidator}),
        outputSchema: 'sprout://contracts/example-output',
        steps: {
            result: {value: {outcome: 'ok'}},
        },
        returns: '${steps.result.output}',
    });
    return definition('example', graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/example-input',
        type: 'object',
        additionalProperties: false,
        properties: {
            task: {type: 'string'},
            attempts: {type: 'integer', default: 2},
        },
        required: ['task'],
    });
}

function exactZodInputWorkflowDefinition(
    schema: z.ZodType,
    inputValidator?: string,
): ActiveWorkflowDefinition {
    const inputContractId = 'sprout://contracts/exact-zod-input';
    const inputSchema = {
        ...z.toJSONSchema(schema, {target: 'draft-2020-12'}),
        $id: inputContractId,
    };
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'exact-zod-example',
        entrypoint: true,
        inputSchema: inputContractId,
        ...(inputValidator === undefined ? {} : {inputValidator}),
        outputSchema: 'sprout://contracts/exact-zod-output',
        steps: {
            result: {value: {outcome: 'ok'}},
        },
        returns: '${steps.result.output}',
    });
    return definition('exact-zod-example', graph, inputSchema);
}

function agentWorkflowDefinition(
    openAiParameters?: Readonly<{temperature: number}>,
    communicationRooms?: readonly string[],
    integrations: Readonly<Record<string, string>> = {},
    toolMode?: 'full' | 'read_only',
    dynamicMounts = false,
): ActiveWorkflowDefinition {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'agent-example',
        integrations,
        inputSchema: 'sprout://contracts/agent-example-input',
        outputSchema: 'sprout://contracts/agent-example-output',
        steps: {
            review: {
                agent: 'reporter',
                ...(Object.keys(integrations).length === 0 ? {} : {
                    integrations: Object.fromEntries(
                        Object.entries(integrations).map(([alias, provider]) => [provider, alias]),
                    ),
                }),
                llm: {
                    candidates: [
                        {
                            provider: 'anthropic',
                            model: 'claude-opus',
                        },
                        {
                            provider: 'openai',
                            model: 'gpt-5.6',
                            reasoningEffort: 'high',
                            ...(openAiParameters === undefined
                                ? {}
                                : {parameters: openAiParameters}),
                        },
                    ],
                },
                ...(communicationRooms === undefined ? {} : {
                    rooms: [...communicationRooms],
                }),
                ...(toolMode === undefined ? {} : {toolMode}),
                ...(dynamicMounts ? {mounts: '${[]}'} : {}),
                with: {task: '${inputs.task}'},
                outputSchema: 'sprout://contracts/agent-example-output',
            },
        },
        returns: '${steps.review.output}',
    });
    return definition('agent-example', graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/agent-example-input',
        type: 'object',
        additionalProperties: false,
        properties: {
            task: {type: 'string'},
        },
        required: ['task'],
    });
}

function externalRefWorkflowDefinition(): ActiveWorkflowDefinition {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'external-ref-example',
        inputSchema: 'sprout://contracts/external-ref-example-input',
        outputSchema: 'sprout://contracts/external-ref-example-output',
        steps: {
            result: {value: {outcome: 'ok'}},
        },
        returns: '${steps.result.output}',
    });
    return definition('external-ref-example', graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/external-ref-example-input',
        type: 'object',
        additionalProperties: false,
        properties: {
            payload: {$ref: 'sprout://contracts/shared-task'},
        },
        required: ['payload'],
    });
}

function childWorkflowDefinitions(
    inputValidator?: string,
): [
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
] {
    const rootGraph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'parent-example',
        inputSchema: 'sprout://contracts/parent-example-input',
        outputSchema: 'sprout://contracts/parent-example-output',
        steps: {
            child: {
                workflow: 'child-example',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.child.output}',
    });
    const childGraph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'child-example',
        inputSchema: 'sprout://contracts/child-example-input',
        ...(inputValidator === undefined ? {} : {inputValidator}),
        outputSchema: 'sprout://contracts/child-example-output',
        steps: {
            review: {
                agent: 'reporter',
                llm: {
                    provider: 'openai',
                    model: 'gpt-5.6',
                },
                with: {task: '${inputs.task}'},
                outputSchema: 'sprout://contracts/child-agent-output',
            },
        },
        returns: '${steps.review.output}',
    });
    const rootInputSchema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/parent-example-input',
        type: 'object',
        additionalProperties: false,
        properties: {task: {type: 'string'}},
        required: ['task'],
    };
    const childInputSchema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/child-example-input',
        type: 'object',
        additionalProperties: false,
        properties: {task: {type: 'string'}},
        required: ['task'],
    };
    return [
        definition('parent-example', rootGraph, rootInputSchema),
        definition('child-example', childGraph, childInputSchema),
    ];
}

const REVIEW_SHAPED_INHERITED_OPERATIONS = [
    'jira_publish',
    'jira_resolve',
    'jira_reply',
] as const;
const REVIEW_SHAPED_EXACT_OPERATION = 'jira_approve';

function reviewShapedCatalogWorkflowDefinition(): ActiveWorkflowDefinition {
    const name = 'review-shaped-example';
    const descriptors = new Map<string, WorkflowResolvedToolDescriptor>([
        ...REVIEW_SHAPED_INHERITED_OPERATIONS.map((operation) =>
            [operation, testMutationToolDescriptor(operation)] as const
        ),
        [
            REVIEW_SHAPED_EXACT_OPERATION,
            testMutationToolDescriptor(REVIEW_SHAPED_EXACT_OPERATION, 'critical'),
        ],
    ]);
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            publication: {
                tool: 'jira_publish',
                approval: 'inherited',
                with: {task: '${inputs.task}'},
            },
            resolution: {
                tool: 'jira_resolve',
                approval: 'inherited',
                with: {task: '${inputs.task}'},
            },
            replies: {
                tool: 'jira_reply',
                approval: 'inherited',
                with: {task: '${inputs.task}'},
            },
            approval: {
                tool: REVIEW_SHAPED_EXACT_OPERATION,
                approval: 'critical',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.approval.output}',
    }, {
        resolveToolDescriptor: ({toolId}) => descriptors.get(toolId),
    });
    return definition(name, graph, taskInputSchema(name));
}

function catalogInheritedActionChildWorkflowDefinitions(): [
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
] {
    const child = actionWorkflowDefinition('inherited');
    const name = 'approval-child-parent';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            child: {
                workflow: child.name,
                execution: 'persistedChild',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.child.output}',
    });
    return [
        definition(name, graph, taskInputSchema(name)),
        child,
    ];
}

function scopedAgentWorkflowDefinitions(childProvider: 'openai' | 'anthropic' = 'openai'): [
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
] {
    const rootGraph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'scoped-agent-parent',
        inputSchema: 'sprout://contracts/scoped-agent-parent-input',
        outputSchema: 'sprout://contracts/scoped-agent-parent-output',
        steps: {
            parentReview: {
                agent: 'reporter',
                llm: {provider: 'openai', model: 'parent-model'},
                with: {task: '${inputs.task}'},
                outputSchema: 'sprout://contracts/scoped-agent-parent-output',
            },
            child: {
                workflow: 'scoped-agent-child',
                execution: 'persistedChild',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.child.output}',
    });
    const childGraph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'scoped-agent-child',
        inputSchema: 'sprout://contracts/scoped-agent-child-input',
        outputSchema: 'sprout://contracts/scoped-agent-child-output',
        steps: {
            childReview: {
                agent: 'reporter',
                llm: {provider: childProvider, model: 'child-model'},
                with: {task: '${inputs.task}'},
                outputSchema: 'sprout://contracts/scoped-agent-child-output',
            },
        },
        returns: '${steps.childReview.output}',
    });
    return [
        definition(
            'scoped-agent-parent',
            rootGraph,
            taskInputSchema('scoped-agent-parent'),
        ),
        definition(
            'scoped-agent-child',
            childGraph,
            taskInputSchema('scoped-agent-child'),
        ),
    ];
}

/**
 * Root → middle → leaf, both edges persisted children. The middle inherits its
 * mutation step approval, so it is launched with its own launch approval
 * subject — the shape a persisted grandchild launch has to accept.
 */
function nestedApprovalPersistedChildWorkflowDefinitions(): [
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
] {
    const leafName = 'nested-approval-leaf';
    const leaf = definition(
        leafName,
        compileWorkflowDsl({
            dslVersion: 3,
            name: leafName,
            inputSchema: `sprout://contracts/${leafName}-input`,
            outputSchema: `sprout://contracts/${leafName}-output`,
            steps: {result: {value: {outcome: 'ok'}}},
            returns: '${steps.result.output}',
        }),
        taskInputSchema(leafName),
    );
    const middleName = 'nested-approval-middle';
    const toolDescriptor = testMutationToolDescriptor('jira_publish', 'none');
    const middle = definition(
        middleName,
        compileWorkflowDsl({
            dslVersion: 3,
            name: middleName,
            inputSchema: `sprout://contracts/${middleName}-input`,
            outputSchema: `sprout://contracts/${middleName}-output`,
            steps: {
                mutate: {
                    tool: 'jira_publish',
                    with: {task: '${inputs.task}'},
                    approval: 'inherited',
                },
                child: {
                    workflow: leafName,
                    execution: 'persistedChild',
                    with: {task: '${inputs.task}'},
                },
            },
            returns: '${steps.child.output}',
        }, {
            resolveToolDescriptor: ({toolId}) =>
                toolId === 'jira_publish' ? toolDescriptor : undefined,
        }),
        taskInputSchema(middleName),
    );
    const rootName = 'nested-approval-root';
    const root = definition(
        rootName,
        compileWorkflowDsl({
            dslVersion: 3,
            name: rootName,
            inputSchema: `sprout://contracts/${rootName}-input`,
            outputSchema: `sprout://contracts/${rootName}-output`,
            steps: {
                child: {
                    workflow: middleName,
                    execution: 'persistedChild',
                    with: {task: '${inputs.task}'},
                },
            },
            returns: '${steps.child.output}',
        }),
        taskInputSchema(rootName),
    );
    return [root, middle, leaf];
}

function dynamicPersistedChildWorkflowDefinition(
    child: ActiveWorkflowDefinition,
): DynamicWorkflowDefinition {
    const name = 'dynamic-persisted-child-runtime';
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            child: {
                workflow: child.name,
                execution: 'persistedChild',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.child.output}',
    });
    return dynamicDefinition(
        graph,
        taskInputSchema(name),
        'dynamic-child-workflow',
        [child.inputSchema, child.outputSchema],
        [],
        [child],
    );
}

function nestedChildWorkflowDefinitions(): [
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
    ActiveWorkflowDefinition,
] {
    const workflow = (
        name: string,
        childName: string | null,
    ): ActiveWorkflowDefinition => {
        const graph = compileWorkflowDsl({
            dslVersion: 3,
            name,
            inputSchema: `sprout://contracts/${name}-input`,
            outputSchema: `sprout://contracts/${name}-output`,
            steps: childName === null
                ? {result: {value: {outcome: 'ok'}}}
                : {
                    child: {
                        workflow: childName,
                        with: {task: '${inputs.task}'},
                    },
                },
            returns: childName === null
                ? '${steps.result.output}'
                : '${steps.child.output}',
        });
        return definition(name, graph, taskInputSchema(name));
    };
    return [
        workflow('nested-root', 'nested-middle'),
        workflow('nested-middle', 'nested-leaf'),
        workflow('nested-leaf', null),
    ];
}

function unsupportedModeWorkflowDefinition(): ActiveWorkflowDefinition {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'unsupported-mode',
        inputSchema: 'sprout://contracts/unsupported-mode-input',
        outputSchema: 'sprout://contracts/unsupported-mode-output',
        steps: {
            review: {
                agent: 'reporter',
                llm: {
                    provider: 'openai',
                    model: 'gpt-5.6',
                    parameters: {frequencyPenalty: 0.5},
                },
                with: {task: '${inputs.task}'},
                outputSchema: 'sprout://contracts/unsupported-mode-output',
            },
        },
        returns: '${steps.review.output}',
    });
    return definition('unsupported-mode', graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'sprout://contracts/unsupported-mode-input',
        type: 'object',
        additionalProperties: false,
        properties: {task: {type: 'string'}},
        required: ['task'],
    });
}

function storageInspectWorkflowDefinition(
    tamperOutputContract: boolean,
): ActiveWorkflowDefinition {
    const descriptor = storageInspectDescriptor();
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'storage-inspect-example',
        inputSchema: 'sprout://contracts/storage-inspect-example-input',
        outputSchema: 'sprout://contracts/storage-inspect-example-output',
        steps: {
            inspect: {
                tool: STORAGE_INSPECT_WORKSPACE_TOOL,
                with: {
                    storage: {
                        id: '79ffed71-ea73-46b6-98ae-84ab46f2391b',
                        name: 'storage-inspect-example',
                        owner: {kind: 'workflow', id: 'run-1'},
                    },
                    path: 'repo',
                },
            },
            result: {
                value: {outcome: 'ok'},
            },
        },
        returns: '${steps.result.output}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === STORAGE_INSPECT_WORKSPACE_TOOL ? descriptor : undefined,
    });
    return {
        ...definition(
            'storage-inspect-example',
            graph,
            taskInputSchema('storage-inspect-example'),
        ),
        engineContracts: storageInspectEngineContracts(tamperOutputContract),
    };
}

function storageInspectDescriptor(): WorkflowResolvedToolDescriptor {
    const descriptor = resolveWorkflowEngineToolCompilationDescriptor(
        STORAGE_INSPECT_WORKSPACE_TOOL,
        'storage-inspect-example',
    );
    assert.ok(descriptor);
    return descriptor;
}

function storageInspectEngineContracts(
    tamperOutputContract: boolean,
): ActiveWorkflowDefinition['engineContracts'] {
    const descriptor = storageInspectDescriptor();
    const input = workflowEngineContractArtifact(descriptor.input.contractId);
    const output = workflowEngineContractArtifact(descriptor.output.contractId);
    assert.ok(input);
    assert.ok(output);
    const persistedOutput = tamperOutputContract
        ? (() => {
            const jsonSchema = {...output.jsonSchema, title: 'tampered'};
            const schemaDigest = stableSha256(jsonSchema);
            return {
                ...output,
                schemaDigest,
                effectiveSchemaId:
                    `${output.contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
                jsonSchema,
            };
        })()
        : output;
    return [input, persistedOutput];
}

function actionWorkflowDefinition(
    approval?: 'inherited' | 'none' | 'normal' | 'critical',
    toolDescriptor: WorkflowResolvedToolDescriptor =
        testMutationToolDescriptor('jira_publish'),
    operation = 'jira_publish',
    integrations: Readonly<Record<string, string>> = Object.fromEntries(
        (toolDescriptor.integrationIds ?? []).map((provider) => [provider, provider]),
    ),
): ActiveWorkflowDefinition {
    const withInput = operation === STORAGE_ACTION_OPERATIONS.create
        ? {
            name: 'action-example',
            description: 'Engine Tool admission fixture.',
            type: 'docker',
            owner: {kind: 'workflow'},
        }
        : {task: '${inputs.task}'};
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'action-example',
        integrations,
        inputSchema: 'sprout://contracts/action-example-input',
        outputSchema: 'sprout://contracts/action-example-output',
        steps: {
            mutate: {
                tool: operation,
                ...(Object.keys(integrations).length === 0 ? {} : {
                    integrations: Object.fromEntries(
                        Object.entries(integrations).map(([alias, provider]) => [provider, alias]),
                    ),
                }),
                with: withInput,
                ...(approval === undefined ? {} : {approval}),
            },
        },
        returns: '${steps.mutate.output}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === operation ? toolDescriptor : undefined,
    });
    const compiled = definition(
        'action-example',
        graph,
        taskInputSchema('action-example'),
    );
    if (toolDescriptor.packageRuntimeBinding !== null) return compiled;
    const input = workflowEngineContractArtifact(toolDescriptor.input.contractId);
    const output = workflowEngineContractArtifact(toolDescriptor.output.contractId);
    if (input === null || output === null) return compiled;
    return {...compiled, engineContracts: [input, output]};
}

function questionWorkflowDefinition(
    policy: 'first' | 'all' | 'quorum',
    responders?: string[],
): ActiveWorkflowDefinition {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'question-example',
        inputSchema: 'sprout://contracts/question-example-input',
        outputSchema: 'sprout://contracts/question-example-output',
        steps: {
            clarify: {
                questionSet: {
                    idempotencyKey: '${inputs.task}',
                    policy,
                    ...(responders === undefined ? {} : {responders}),
                    ...(policy === 'quorum' ? {quorum: 1} : {}),
                    timeoutMs: 60_000,
                    questions: [{
                        id: 'scope',
                        prompt: 'Which scope?',
                        required: true,
                    }],
                },
            },
        },
        returns: '${steps.clarify.output}',
    });
    return definition(
        'question-example',
        graph,
        taskInputSchema('question-example'),
    );
}

function dynamicQuestionWorkflowDefinition(): ActiveWorkflowDefinition {
    const name = 'question-input-example';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            clarify: {
                questionSet: {
                    idempotencyKey: '${inputs.task}',
                    policy: 'all',
                    responders: '${inputs.responders}',
                    timeoutMs: 60_000,
                    questions: [{
                        id: 'scope',
                        prompt: 'Which scope?',
                        required: true,
                    }],
                },
            },
        },
        returns: '${steps.clarify.output}',
    });
    return definition(name, graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `sprout://contracts/${name}-input`,
        type: 'object',
        additionalProperties: false,
        properties: {
            task: {type: 'string'},
            responders: {
                type: 'array',
                minItems: 1,
                maxItems: 50,
                items: {type: 'string'},
            },
        },
        required: ['task', 'responders'],
    });
}

function conditionalAdmissionWorkflowDefinition(): ActiveWorkflowDefinition {
    const name = 'conditional-admission';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            review: {
                when: '${inputs.runAgent}',
                agent: 'conditional-reporter',
                llm: {
                    provider: 'openai',
                    model: 'gpt-5.6',
                },
                outputSchema: `sprout://contracts/${name}-output`,
            },
            ask: {
                when: '${inputs.askQuestion}',
                questionSet: {
                    idempotencyKey: '${inputs.task}',
                    policy: 'first',
                    timeoutMs: 60_000,
                    questions: [{
                        id: 'scope',
                        prompt: 'Which scope?',
                        required: true,
                    }],
                },
            },
            transform: {
                when: '${inputs.runFunction}',
                tool: 'example_transform',
                with: {},
            },
            publish: {
                when: '${inputs.publish}',
                tool: 'example_publish',
                with: {task: '${inputs.task}'},
            },
            result: {
                value: {outcome: 'ok'},
            },
        },
        returns: '${steps.result.output}',
    }, {
        resolveToolDescriptor: ({toolId}) => toolId === 'example_transform'
            ? testReadToolDescriptor(toolId)
            : toolId === 'example_publish'
                ? testMutationToolDescriptor(toolId, 'critical')
                : undefined,
    });
    return definition(name, graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `sprout://contracts/${name}-input`,
        type: 'object',
        additionalProperties: false,
        properties: {
            task: {type: 'string'},
            runAgent: {type: 'boolean'},
            askQuestion: {type: 'boolean'},
            runFunction: {type: 'boolean'},
            publish: {type: 'boolean'},
        },
        required: [
            'task',
            'runAgent',
            'askQuestion',
            'runFunction',
            'publish',
        ],
    });
}

function conditionalChildWorkflowDefinition(): ActiveWorkflowDefinition {
    const name = 'conditional-child-parent';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            child: {
                when: '${inputs.includeChild}',
                workflow: 'missing-conditional-child',
            },
            result: {
                value: {outcome: 'ok'},
            },
        },
        returns: '${steps.result.output}',
    });
    return definition(name, graph, {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `sprout://contracts/${name}-input`,
        type: 'object',
        additionalProperties: false,
        properties: {
            task: {type: 'string'},
            includeChild: {type: 'boolean'},
        },
        required: ['task', 'includeChild'],
    });
}

function taskInputSchema(name: string): Readonly<Record<string, unknown>> {
    return {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `sprout://contracts/${name}-input`,
        type: 'object',
        additionalProperties: false,
        properties: {task: {type: 'string'}},
        required: ['task'],
    };
}

function dynamicValueWorkflowDefinition(): DynamicWorkflowDefinition {
    const name = 'dynamic-inspection-runtime';
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {result: {value: {outcome: 'ok'}}},
        returns: '${steps.result.output}',
    });
    return dynamicDefinition(
        graph,
        taskInputSchema(name),
        'friendly-dynamic-workflow',
    );
}

function gitlabCredentialBinding() {
    return {
        provider: 'gitlab' as const,
        authType: 'pat_bearer' as const,
        accessToken: 'gitlab-secret-token',
        scopes: 'api',
        isUserOwned: true,
        accountId: 'gitlab-account',
        integrationConfig: {},
        audit: {source: 'user' as const, provider: 'gitlab' as const},
        connectionId: 'gitlab-connection-1',
        connectionReference: {
            provider: 'gitlab',
            scope: {kind: 'user' as const, id: 'user-1'},
            connectionRef: 'gitlab-ref-1',
        },
        packageBinding: {
            packageName: '@sprout/scm',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialOwnerUserId: 'user-1',
        credentialRevision: '2026-07-28T00:00:00.000Z',
        credentialDigest: stableSha256({credential: 'gitlab-revision'}),
    };
}

function requestBoundStorageWorkflowDefinition(): ActiveWorkflowDefinition {
    const name = 'request-bound-storage';
    const publishDescriptor = testMutationToolDescriptor(
        'gitlab_publish',
        'normal',
        ['gitlab'],
    );
    const checkoutDescriptor = resolveWorkflowEngineToolCompilationDescriptor(
        STORAGE_ACTION_OPERATIONS.checkout,
        name,
    );
    assert.ok(checkoutDescriptor);
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name,
        integrations: {source: 'gitlab'},
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            publish: {
                tool: 'gitlab_publish',
                integrations: {gitlab: 'source'},
                with: {task: '${inputs.task}'},
            },
            checkout: {
                tool: STORAGE_ACTION_OPERATIONS.checkout,
                with: {
                    storage: {
                        id: '11111111-1111-4111-8111-111111111111',
                        name: 'request-bound-storage',
                        owner: {kind: 'workflow', id: 'workflow-1'},
                    },
                    path: '.',
                    source: {
                        repository: {
                            provider: 'gitlab',
                            externalId: '3351',
                            path: 'group/project',
                        },
                        repositoryUrl: 'https://gitlab.example.test/group/project.git',
                        base: {ref: 'master', sha: 'a'.repeat(40)},
                        head: {ref: 'feature', sha: 'b'.repeat(40)},
                    },
                },
            },
        },
        returns: '${steps.checkout.output}',
    }, {
        resolveToolDescriptor: ({toolId}) => {
            if (toolId === 'gitlab_publish') return publishDescriptor;
            return toolId === STORAGE_ACTION_OPERATIONS.checkout
                ? checkoutDescriptor
                : undefined;
        },
    });
    const runtime = ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.checkout];
    const requestContract = workflowEngineContractArtifact(runtime.request.contractId);
    const resultContract = workflowEngineContractArtifact(runtime.result.contractId);
    assert.ok(requestContract);
    assert.ok(resultContract);
    return {
        ...definition(name, graph, taskInputSchema(name)),
        engineContracts: [requestContract, resultContract],
    };
}

function dynamicStorageCreateWorkflowDefinition(): DynamicWorkflowDefinition {
    const name = 'dynamic-storage-create-runtime';
    const runtime = ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.create];
    const toolDescriptor = resolveWorkflowEngineToolCompilationDescriptor(
        STORAGE_ACTION_OPERATIONS.create,
        name,
    );
    assert.ok(toolDescriptor);
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            storage: {
                tool: STORAGE_ACTION_OPERATIONS.create,
                approval: 'inherited',
                onFailure: 'fail',
                with: {
                    name: 'dynamic-storage',
                    description: 'Dynamic storage launch regression.',
                    type: 'docker',
                    owner: {kind: 'workflow'},
                },
            },
        },
        returns: '${steps.storage.output}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === STORAGE_ACTION_OPERATIONS.create
                ? toolDescriptor
                : undefined,
    });
    const requestContract = workflowEngineContractArtifact(runtime.request.contractId);
    const resultContract = workflowEngineContractArtifact(runtime.result.contractId);
    assert.ok(requestContract);
    assert.ok(resultContract);
    return dynamicDefinition(
        graph,
        taskInputSchema(name),
        'friendly-dynamic-storage',
        [requestContract.jsonSchema, resultContract.jsonSchema],
        [requestContract, resultContract],
    );
}

function dynamicInheritedActionWorkflowDefinition(): DynamicWorkflowDefinition {
    const name = 'dynamic-inherited-action-runtime';
    const operation = 'jira_publish';
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            mutate: {
                tool: operation,
                approval: 'inherited',
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.mutate.output}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === operation
                ? testMutationToolDescriptor(operation, 'normal')
                : undefined,
    });
    return dynamicDefinition(
        graph,
        taskInputSchema(name),
        'friendly-dynamic-mutation',
        [
            testActionContractSchema(operation, 'request'),
            testActionContractSchema(operation, 'inspection'),
            testActionContractSchema(operation, 'result'),
        ],
    );
}

function dynamicDefinition(
    graph: ReturnType<typeof compileDynamicWorkflowDsl>,
    inputSchema: Readonly<Record<string, unknown>>,
    workflowName: string,
    additionalContracts: readonly Readonly<Record<string, unknown>>[] = [],
    engineContracts: DynamicWorkflowDefinition['definition']['engineContracts'] = [],
    reachable: readonly ActiveWorkflowDefinition[] = [],
): DynamicWorkflowDefinition {
    const id = workflowName === 'friendly-dynamic-workflow'
        ? '93f2205d-21fa-45ba-88c2-a82c7292ba55'
        : '01239cd4-d321-41af-b4f4-e8f998129ce5';
    const conversationBindingId = '8e63ad17-e9cb-4927-bb74-b332195805e4';
    const createdAt = new Date('2026-08-11T08:00:00.000Z');
    const outputSchema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: graph.outputSchema,
        type: 'object',
    } as const;
    const source = {
        dslVersion: 3,
        name: workflowName,
        inputSchema: graph.inputSchema,
        outputSchema: graph.outputSchema,
    };
    const contracts = [inputSchema, outputSchema, ...additionalContracts].map(
        (schema) => {
            const contractId = z.string().min(1).parse(schema.$id);
            const schemaDigest = stableSha256(schema);
            return {
                contractId,
                schemaDigest,
                effectiveSchemaId:
                    `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
                schema,
            };
        },
    );
    const reachableDefinitions = reachable.map((candidate) => ({
        catalogSnapshotId: candidate.catalogSnapshotId,
        catalogSnapshotHash: candidate.catalogSnapshotHash,
        packageName: candidate.packageName,
        packageVersion: candidate.packageVersion,
        name: candidate.name,
        graphDigest: candidate.graphDigest,
        inputSchema: candidate.inputSchema,
        outputSchema: candidate.outputSchema,
        definition: {
            compiledGraph: candidate.compiledGraph,
            engineContracts: candidate.engineContracts,
            agents: candidate.agents,
            agentsDigest: candidate.agentsDigest,
            agentBindings: candidate.agentBindings,
            agentBindingsDigest: candidate.agentBindingsDigest,
        },
    }));
    const capabilityBindings = reachableDefinitions.map((candidate) => ({
        kind: 'workflow' as const,
        id: candidate.name,
        descriptorDigest: candidate.graphDigest,
        packageBinding: null,
    }));
    const envelope = DynamicWorkflowPersistedEnvelopeSchema.parse({
        version: 1,
        id,
        source,
        sourceDigest: stableSha256(source),
        definitionDigest: graph.definitionDigest,
        graphDigest: graph.graphDigest,
        catalogSnapshotId: 'snapshot-1',
        catalogSnapshotHash: stableSha256({snapshot: 1}),
        packageActivationDigest: stableSha256({activation: 1}),
        capabilityDigest: stableSha256(capabilityBindings),
        capabilityBindings,
        inputSchema,
        outputSchema,
        definition: {
            compiledGraph: graph,
            engineContracts,
            agents: [],
            agentsDigest: stableSha256([]),
            agentBindings: [],
            agentBindingsDigest: stableSha256([]),
        },
        reachableDefinitions,
        contracts,
        requiredPackageModules: [],
        provenance: {
            source: 'workflow-master',
            authorAgentName: 'workflow-master',
            ownerUserId: 'user-1',
            ownerTeamId: null,
            conversationBindingId,
            conversationBindingRevision: 3,
            createdAt: createdAt.toISOString(),
        },
    });
    return Object.freeze({
        ...envelope,
        origin: Object.freeze({
            type: 'dynamic-v1' as const,
            definitionId: envelope.id,
            digest: envelope.definitionDigest,
        }),
        workflowName,
        description: null,
        createdAt,
    });
}

function slackDestination(userId: string, tenantId: string | null = null) {
    return {
        channel: 'slack' as const,
        context: {
            channel: 'slack' as const,
            channelId: 'channel-1',
            threadId: null,
            externalUserId: userId,
            userId,
            tenantId,
            isDirectMessage: false,
        },
    };
}

function definition(
    name: string,
    compiledGraph: ReturnType<typeof compileWorkflowDsl>,
    inputSchema: Readonly<Record<string, unknown>>,
): ActiveWorkflowDefinition {
    return {
        id: `config-${name}`,
        catalogSnapshotId: 'snapshot-1',
        catalogSnapshotHash: stableSha256({snapshot: 1}),
        packageName: '@sprout/workflows-example',
        packageVersion: '1.0.0',
        name,
        entrypoint: compiledGraph.entrypoint ?? true,
        description: null,
        goal: null,
        assistantGuide: compiledGraph.assistantGuide,
        sourcePath: `workflows/${name}/workflow.yaml`,
        yamlDigest: stableSha256({name, yaml: true}),
        graphDigest: compiledGraph.graphDigest,
        inputSchema,
        outputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: compiledGraph.outputSchema,
            type: 'object',
        },
        packageRuntimePolicy: {},
        packagePolicyDigest: stableSha256({}),
        builtAt: new Date('2026-07-28T00:00:00.000Z'),
        compiledGraph,
        engineContracts: [],
        agents: [],
        agentsDigest: stableSha256([]),
        agentBindings: [],
        agentBindingsDigest: stableSha256([]),
    };
}

void test('managed catalog versions admit without package handlers and reject other teams', async () => {
    const managed = {...valueWorkflowDefinition(), managedTeamId: 'team-1', displayName: 'Release checks', packageName: '@sprout/managed',
        id: 'managed:11111111-1111-4111-8111-111111111111:1', catalogSnapshotId: 'managed:11111111-1111-4111-8111-111111111111:1'};
    const repository = new TestRunRepository();
    const service = createService({definition: managed, repository, cipher: new TestCipher(), packageModuleArtifacts: [],
        users: {'user-1': {role: 'user', teamId: 'team-1'}, outsider: {role: 'user', teamId: 'team-2'}}});
    const launched = await service.launch({workflowName: managed.name, userId: 'user-1', teamId: 'team-1',
        inputs: {task: 'inspect'}, destination: slackDestination('user-1')});
    assert.equal(launched.envelope.status, 'queued');
    assert.equal(repository.saved[0]?.workflowDisplayName, 'Release checks');
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(repository.saved[0]!.executableSnapshotJson));
    assert.equal(snapshot.source.type, 'catalog-v1');
    assert.equal(snapshot.catalogSnapshotId, managed.catalogSnapshotId);
    assert.deepEqual(snapshot.packageModuleArtifacts, []);
    await assert.rejects(service.launch({workflowName: managed.name, userId: 'outsider', teamId: 'team-2',
        inputs: {task: 'inspect'}, destination: slackDestination('outsider')}), /different team/);
    assert.equal(repository.saved.length, 1);
});

function normalizeAgentFixture(agent: AgentConfig): AgentConfig {
    const identity = agent.identity as Partial<AgentConfig['identity']> | undefined;
    return AgentConfigSchema.parse({
        ...agent,
        schemaVersion: 2,
        identity: {
            ...(identity ?? {}),
            description: identity?.description ?? `Test agent ${agent.name}`,
            task: identity?.task ?? `Test task for ${agent.name}`,
        },
        inputs: agent.inputs ?? {},
        outputs: agent.outputs ?? {},
        runtime: agent.runtime ?? {mode: 'direct'},
        approvalOverrides: agent.approvalOverrides ?? {},
        sharedFields: agent.sharedFields ?? [],
    });
}

function activeStepAttempt(input: {
    id: number;
    runId: string;
    stateScope: string;
    stepId: string;
    executionEpoch: number;
    leaseToken: string;
}): WorkflowStepStateEntity {
    return {
        id: input.id,
        workflowRunId: input.runId,
        workflowName: input.stateScope,
        stepId: input.stepId,
        stepType: 'workflow',
        attempt: 1,
        status: 'started',
        executionEpoch: input.executionEpoch,
        leaseToken: input.leaseToken,
        waitRequestId: null,
        subjectDigest: null,
        executionPhase: 'source',
        idempotencyKey: stableSha256(input),
        inputJson: null,
        outputJson: null,
        metadataJson: '{}',
        error: null,
        durationMs: null,
        startedAt: new Date(),
        finishedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
    };
}
