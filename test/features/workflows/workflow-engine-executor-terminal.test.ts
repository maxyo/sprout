import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SproutWorkflowFailureError} from '@sprout/sdk/package';
import type {ModuleRef} from '@nestjs/core';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    AgentConfigSchema,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    ContinuationOutcomeUncertainError,
} from '../../../src/features/agents/llm/continuations/continuation.errors';
import type {
    IntegrationCredentialService,
} from '../../../src/features/identity/auth/integration-credential.service';
import type {ApprovalService} from '../../../src/features/approvals/approval.service';
import type {
    McpRuntimeToolBudgetHooks,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {TeamModulePolicyService} from '../../../src/features/modules/team-module-policy.service';
import {
    WorkflowResultOutboxEntity,
    WorkflowRunRelationEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {
    WorkflowStepStateEntity,
} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import {
    MemoryRecallOutputSchema,
    MemoryRememberInputSchema,
} from '../../../src/features/memory/memory-tool-contracts';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {
    stableJson,
    stableSha256,
    WORKFLOW_ENGINE_VERSION,
    type WorkflowValue,
} from '../../../src/features/workflows/engine/common';
import {workflowIntegrationBindingRef} from '../../../src/features/workflows/engine/action-admission';
import {
    compileDynamicWorkflowDsl,
    compileWorkflowDsl,
    COMPILED_WORKFLOW_GRAPH_VERSION,
    WORKFLOW_SCRIPT_PROGRAM_VERSION,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import type {CompiledWorkflowGraph} from '../../../src/features/workflows/engine/compiled-workflow';
import {
    createDynamicWorkflowLaunchApprovalAttestation,
    dynamicWorkflowLaunchApprovalGrantSubject,
    dynamicWorkflowLaunchApprovalGrantSubjectDigest,
    createDynamicWorkflowLaunchApprovalSubject,
    DynamicWorkflowLaunchApprovalAttestationSchema,
    resolveDynamicWorkflowApproval,
    type DynamicWorkflowApprovalResolution,
    type DynamicWorkflowLaunchApprovalAttestation,
    type DynamicWorkflowLaunchApprovalSubject,
} from '../../../src/features/workflows/engine/dynamic-action-approval';
import {JS_RUNTIME_VERSION} from '../../../src/features/workflows/engine/expression';
import {
    buildWorkflowReachabilityAttestation,
    resolveWorkflowGraphReachability,
} from '../../../src/features/workflows/engine/reachability';
import {
    WorkflowLiveExecutableRegistryService,
} from '../../../src/features/workflows/engine/runtime/workflow-live-executable-registry.service';
import {
    executableSnapshotCapabilityDigest,
    WorkflowEngineExecutableSnapshotSchema,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import type {WorkflowActionSetService} from '../../../src/features/workflows/engine/actions';
import {
    WorkflowEngineBudgetFenceError,
    WorkflowEngineBudgetHooksService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-budget-hooks.service';
import {
    WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS,
    persistedChildActiveLimit,
    workflowActionDeadlineMs,
} from '../../../src/features/workflows/engine/runtime/workflow-runtime-limits';
import type {WorkflowSession} from '../../../src/features/workflows/engine/workflow-agent-step-config';
import type {
    WorkflowEngineAgentAdapter,
    WorkflowEngineAgentAdapterInput,
    WorkflowEngineToolAdapter,
} from '../../../src/features/workflows/engine/runtime/runtime-contracts';
import {
    WorkflowEngineExecutionError,
    WorkflowEngineExecutorService,
    WorkflowEngineFenceError,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';
import {
    resolveWorkflowEngineTool,
    resolveWorkflowEngineToolCompilationDescriptor,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    WorkflowResultOutboxService,
    type WorkflowRunRelationService,
} from '../../../src/features/workflows/engine/state';
import type {
    WorkflowSessionCheckpointService,
} from '../../../src/features/workflows/engine/state/workflow-session-checkpoint.service';
import {
    attachWorkflowFailureStepPath,
} from '../../../src/features/workflows/runtime/workflow-node.error';
import {
    WorkflowStepStateService,
} from '../../../src/features/workflows/runtime/workflow-step-state.service';
import type {
    WorkflowInputValidatorRegistryService,
} from '../../../src/features/workflows/validators/workflow-input-validator-registry.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {boundedActionTimeoutMs} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';

type PrivateExecutor = {
    assertActiveLease(acquired: unknown): Promise<void>;
    executeDefinition(
        definition: unknown,
        stateScope: string,
        scope: unknown,
        context: unknown,
    ): Promise<unknown>;
    normalizeStepExecutionError(error: unknown, stepId: string): unknown;
    withDeadline<T>(
        context: {
            budget: {
                assertWallClock(): void;
                remainingWallClockMs(): number;
            };
            signal: AbortSignal;
            acquired: {run: {id: string}};
        },
        execute: (signal: AbortSignal) => Promise<T>,
        localLimitMs?: number,
    ): Promise<T>;
    persistForEachCheckpoint(
        context: unknown,
        attempt: {id: number; attempt: number},
        node: unknown,
        child: unknown,
        items: readonly {key: string; index: number}[],
        completed: readonly {key: string; index: number; output: unknown}[],
    ): Promise<void>;
    tryResolveDeclaredPartial(context: unknown): Promise<unknown | null>;
    finalizeCompleted(context: unknown, output: unknown): Promise<{
        status: string;
        output: unknown;
    }>;
    finalizeWaiting(
        acquired: unknown,
        snapshot: unknown,
        wait: unknown,
    ): Promise<{
        status: string;
        output: unknown;
        error: {code: string; category: string} | null;
    }>;
    executeNodeWithRetries(
        definition: unknown,
        stateScope: string,
        node: unknown,
        scope: unknown,
        completed: ReadonlyMap<string, unknown>,
        context: unknown,
    ): Promise<unknown>;
    loadCompletedSteps(
        runId: string,
        stateScope: string,
        graph: unknown,
        context: unknown,
    ): Promise<Map<string, {
        output: unknown;
        sessionRef: string | null;
        selectedTargetStepId: string | null;
        runtime?: {finishedAt: string | null};
    }>>;
    executeAgentStep(
        definition: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        step: unknown,
        expressionScope: Readonly<Record<string, unknown>>,
        context: unknown,
        preparedData?: Record<string, unknown>,
        evaluateExpression?: (
            source: string,
            scope: Readonly<Record<string, unknown>>,
        ) => Promise<unknown>,
    ): Promise<unknown>;
    reserveAgentMcpToolCall(
        context: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        maximum: number | undefined,
    ): Promise<void>;
    persistAgentSession(...args: unknown[]): Promise<string | null>;
    resolveAggregateStepInput(...args: unknown[]): Record<string, never>;
    reserveAggregateUsage(...args: unknown[]): Promise<void>;
    reserveDynamicUsage(...args: unknown[]): Promise<void>;
    executeStep(...args: unknown[]): Promise<unknown>;
    ensureDynamicLaunchApproval(
        acquired: unknown,
        snapshot: unknown,
    ): Promise<unknown | null>;
    assertCurrentDynamicIntegrationBindings(
        run: WorkflowRunEntity,
        snapshot: unknown,
    ): Promise<void>;
    normalizeContractValue(
        context: unknown,
        contractId: string,
        definition: unknown,
        value: unknown,
        label: string,
        code: string,
        stepId?: string,
    ): Promise<unknown>;
    validateNestedChildInputs(...args: unknown[]): Promise<unknown>;
    failAttempt(
        context: unknown,
        attempt: {id: number; attempt: number},
        error: unknown,
        stepId: string,
        retryFailure: unknown,
    ): Promise<void>;
    loadAndValidateSnapshot(run: WorkflowRunEntity): Promise<unknown>;
};

type DynamicApprovalExecutorHarness = PrivateExecutor & {
    acquireNext(
        workerId: string,
        now?: Date,
    ): Promise<{
        run: WorkflowRunEntity;
        lease: unknown;
    } | null>;
    acquireById(
        runId: string,
        workerId: string,
        now?: Date,
    ): Promise<{
        run: WorkflowRunEntity;
        lease: unknown;
    } | null>;
};

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DYNAMIC_DEFINITION_ID = '11111111-1111-4111-8111-111111111111';

void test('JavaScript steps bind only with inputs, validate output and reuse their durable result', async (t) => {
    const dataSource = await createDataSource();
    t.after(async () => dataSource.destroy());
    const run = await saveRunningRun(dataSource);
    await saveActiveBudget(dataSource, run.id);
    const base = toolRetryFixture(run, 0);
    const outputSchema = 'sprout://contracts/fixture-read-output';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'runtime-code',
        inputSchema: 'sprout://contracts/runtime-code-input',
        outputSchema,
        steps: {
            normalize: {
                with: {value: '${inputs.value}'},
                code: 'return {value: [...new Set(inputs.value.split(","))].sort().join(",")};',
                outputSchema,
            },
            clock: {
                value: {value: '${requirePresent(steps.normalize.runtime.finishedAt, "Completion is missing.")}'},
                outputSchema,
            },
        },
        returns: '${steps.normalize.output}',
    }, {
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'inputs', type: '{value: string; privateData: string}'},
                {name: 'steps', type: '{normalize: {output: {value: string}; runtime: {finishedAt: string | null}}}'},
            ],
            contractBindings: [{role: 'step:normalize', contractId: outputSchema,
                schemaDigest: DIGEST_A, scriptType: '{value: string}', environmentDigest: DIGEST_B}],
        }),
    });
    const node = graph.nodes[0];
    assert.ok(node);
    assert.equal(node.kind, 'code');
    const definition = {name: graph.name, graphDigest: graph.graphDigest, graph};
    const context = {
        ...base.context,
        snapshot: {...base.context.snapshot, graph, definitions: [definition],
            reachability: {definitions: [{workflowName: graph.name, graphDigest: graph.graphDigest,
                reachableStepIds: graph.nodes.map(step => step.id), dynamicStepIds: [], prunedStepIds: [],
                reachableChildWorkflowNames: [], dynamicChildWorkflowNames: [], prunedChildWorkflowNames: []}]},
        },
        definitions: new Map([[definition.name, definition]]),
    };
    const executor = retryExecutor(dataSource);
    const scope = {inputs: {value: 'b,a,b', privateData: 'not-bound'}, context: {}};
    const result = await executor.executeNodeWithRetries(
        definition, definition.name, node, scope, new Map(), context,
    );
    const attempts = await dataSource.getRepository(WorkflowStepStateEntity).find({where: {stepId: node.id}});
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.status, 'completed');
    assert.equal(attempts[0]?.inputJson, stableJson({value: 'b,a,b'}));
    assert.equal(attempts[0]?.outputJson, stableJson({value: 'a,b'}));
    const finishedAt = attempts[0]?.finishedAt?.toISOString();
    assert.ok(finishedAt);
    assertWorkflowJsonEqual(result, {
        output: {value: 'a,b'}, sessionRef: null, selectedTargetStepId: null, runtime: {finishedAt},
    });
    const restored = await executor.loadCompletedSteps(run.id, definition.name, graph, context);
    assertWorkflowJsonEqual(restored.get(node.id)?.output, {value: 'a,b'});
    assert.deepEqual(restored.get(node.id)?.runtime, {finishedAt});
    const clock = graph.nodes.find(step => step.id === 'clock');
    assert.ok(clock);
    const observed = await executor.executeNodeWithRetries(
        definition, definition.name, clock, scope, restored, context,
    );
    assert.equal(z.object({output: z.object({value: z.string()})}).parse(observed).output.value, finishedAt);
});

function deferredVoid(): Readonly<{promise: Promise<void>; resolve: () => void}> {
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
        resolve = complete;
    });
    return {promise, resolve};
}

function executorToolDescriptor(
    toolId: string,
    effect: 'read' | 'mutation',
    requiredApproval: 'none' | 'normal' | 'critical',
    integrationIds: readonly string[] = [],
): WorkflowResolvedToolDescriptor {
    const contract = (usage: 'input' | 'inspection' | 'output') => {
        const contractId = `sprout://contracts/${toolId}-${usage}`;
        const schemaDigest = stableSha256({toolId, usage});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect,
        idempotent: true,
        surfaces: ['workflow'],
        integrationIds,
        descriptorDigest: stableSha256({toolId}),
        requiredApproval: effect === 'mutation' ? requiredApproval : null,
        packageRuntimeBinding: null,
        input: contract('input'),
        inspection: effect === 'mutation' ? contract('inspection') : null,
        output: contract('output'),
    };
}

function compileExecutorActionWorkflow(input: Readonly<{
    name: string;
    toolId: string;
    approval: 'normal' | 'critical';
    onFailure: 'fail' | 'return';
}>) {
    return compileWorkflowDsl({
        dslVersion: 3,
        name: input.name,
        inputSchema: 'sprout://contracts/executor-action-input',
        outputSchema: 'sprout://contracts/executor-action-output',
        steps: {
            publish: {
                tool: input.toolId,
                approval: input.approval,
                onFailure: input.onFailure,
                with: {publicationId: 'publication-1'},
            },
        },
        returns: {status: 'ok'},
    }, {
        resolveToolDescriptor: ({toolId}) =>
            executorToolDescriptor(toolId, 'mutation', input.approval),
    });
}

type DynamicApprovalFixtureKind =
    | 'mutation_free'
    | 'inherited_none'
    | 'inherited_normal'
    | 'inherited_critical'
    | 'read_only_tool'
    | 'input_validator'
    | 'explicit_normal';

function compileDynamicApprovalFixture(
    kind: DynamicApprovalFixtureKind,
    source: 'catalog-v1' | 'dynamic-v1' = 'dynamic-v1',
): CompiledWorkflowGraph {
    const name = `dynamic-executor-${kind.replace(/_/gu, '-')}`;
    const mutationFree = kind === 'mutation_free';
    const readOnlyTool = kind === 'read_only_tool';
    const requiredApproval = kind === 'inherited_none'
        ? 'none'
        : kind === 'inherited_critical'
            ? 'critical'
            : 'normal';
    const approval = kind === 'explicit_normal' ? 'normal' : 'inherited';
    const definition = {
        dslVersion: 3,
        name,
        entrypoint: true,
        agents: {},
        ...(kind === 'input_validator'
            ? {inputValidator: 'fixture.validate'}
            : {}),
        inputSchema: 'sprout://contracts/dynamic-executor-input',
        outputSchema: 'sprout://contracts/dynamic-executor-output',
        steps: mutationFree
            ? {result: {value: {status: 'ready'}}}
            : readOnlyTool
                ? {read: {tool: 'fixture_read', with: {}}}
                : {
                    mutate: {
                        tool: 'fixture_write',
                        approval,
                        with: {status: 'ready'},
                    },
                },
        returns: {status: 'ready'},
    };
    const options = {
        resolveToolDescriptor: ({toolId}: {toolId: string}) =>
            executorToolDescriptor(
                toolId,
                toolId === 'fixture_read' ? 'read' : 'mutation',
                requiredApproval,
            ),
    } satisfies Parameters<typeof compileWorkflowDsl>[1];
    return source === 'dynamic-v1'
        ? compileDynamicWorkflowDsl(definition, options)
        : compileWorkflowDsl(definition, options);
}

function createDynamicApprovalFixture(
    kind: DynamicApprovalFixtureKind,
    options: Readonly<{
        requiresApproval?: boolean;
        approvalPolicy?: {
            mode: 'full_auto' | 'critical_only' | 'approvals_for_all';
            allowedModes: Array<'full_auto' | 'critical_only' | 'approvals_for_all'>;
            minimumNoApprovalLevel?: 'normal' | 'critical';
        };
        source?: 'catalog-v1' | 'dynamic-v1';
    }> = {},
): {
    graph: CompiledWorkflowGraph;
    resolution: DynamicWorkflowApprovalResolution;
    subject: DynamicWorkflowLaunchApprovalSubject;
    attestation: DynamicWorkflowLaunchApprovalAttestation;
    snapshot: Record<string, unknown>;
} {
    const source = options.source ?? 'dynamic-v1';
    const graph = compileDynamicApprovalFixture(kind, source);
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    const requiresApproval = options.requiresApproval
        ?? resolution.requiredApproval !== 'none';
    const definitionDigest = source === 'dynamic-v1'
        ? stableSha256({definition: graph.name})
        : graph.definitionDigest;
    const subject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        rootWorkflowRunId: 'partial-terminal-run',
        definitionId: DYNAMIC_DEFINITION_ID,
        definitionDigest,
        inputDigest: DIGEST_A,
        launchCapabilityDigest: DIGEST_B,
        policyDigest: DIGEST_A,
        ownerUserId: 'user-1',
        ownerTeamId: null,
        requiresApproval,
    });
    const attestation = createDynamicWorkflowLaunchApprovalAttestation({
        subject,
        authorization: requiresApproval
            ? {outcome: 'authorization_required'}
            : {outcome: 'not_required'},
    });
    return {
        graph,
        resolution,
        subject,
        attestation,
        snapshot: {
            source: source === 'dynamic-v1'
                ? {
                    type: 'dynamic-v1',
                    definitionId: DYNAMIC_DEFINITION_ID,
                    digest: definitionDigest,
                }
                : {
                    type: 'catalog-v1',
                    workflowConfigId: DYNAMIC_DEFINITION_ID,
                },
            workflowDisplayName: 'Session dynamic workflow',
            catalogSnapshotId: 'snapshot-1',
            catalogSnapshotHash: DIGEST_A,
            inputDigest: subject.inputDigest,
            graph,
            definitions: [{
                name: graph.name,
                packageName: '@sprout/dynamic-executor-fixture',
                graph,
                graphDigest: graph.graphDigest,
                integrationAliasRouting: {},
            }],
            reachability: buildWorkflowReachabilityAttestation(
                subject.inputDigest,
                [resolveWorkflowGraphReachability({graph, inputs: undefined})],
            ),
            agentSnapshots: [],
            modelDecisions: [],
            dynamicApproval: resolution,
            dynamicLaunchApprovalSubject: subject,
            runtimePolicy: runtimePolicy(),
            approval: {
                policy: options.approvalPolicy ?? {
                    mode: 'approvals_for_all',
                    allowedModes: [
                        'full_auto',
                        'critical_only',
                        'approvals_for_all',
                    ],
                },
                policyDigest: DIGEST_A,
                requester: {userId: 'user-1', roles: []},
                approverConstraints: {
                    userIds: [],
                    externalUserIds: [],
                    channels: [],
                    teamIds: [],
                    roles: [],
                    requireRequesterMatch: false,
                },
                deliveryReference: null,
                contextDigest: DIGEST_A,
            },
            actionBindings: [
                ...resolution.inheritedActions,
                ...resolution.exactActionSets.flatMap((actionSet) => actionSet.actions),
            ].map((action) => ({
                workflowName: graph.name,
                stepId: action.stepId,
                actionId: action.actionId,
                operation: action.operation,
                capabilityDigest: action.descriptorDigest,
                requiredApproval: action.capabilityFloor,
                requestBindingRef: null,
                bindingRefs: [],
                selectableBindingRefs: [],
            })),
            inputValidatorBindings: [],
            questionResponderBindings: [],
            packageModuleArtifacts: [],
            packageInvocationConfigs: [],
        },
    };
}

function dynamicCredentialBinding(alias: string) {
    const immutableBinding = {
        workflowAlias: alias,
        provider: 'jira' as const,
        connectionId: `connection-${alias}`,
        connectionReference: {
            provider: 'jira' as const,
            scope: {kind: 'user' as const, id: 'user-1'},
            connectionRef: `jira-ref-${alias}`,
        },
        packageBinding: {
            packageName: '@sprout/jira',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialRevision: '2026-07-28T08:00:00.000Z',
        credentialDigest: DIGEST_A,
        credentialOwnerUserId: 'user-1',
        audit: {source: 'user' as const, provider: 'jira' as const, alias},
    };
    return {
        ...immutableBinding,
        bindingRef: workflowIntegrationBindingRef(immutableBinding),
        authType: 'pat_bearer',
        accountId: null,
        scopes: null,
    };
}

function createTestZodRegistry(
    entries: readonly {
        contractId: string;
        schemaDigest: string;
        schema: z.ZodType<unknown>;
    }[],
): ZodContractRegistry {
    const registry = new ZodContractRegistry();
    for (const entry of entries) {
        registry.register(
            {
                contractId: entry.contractId,
                schemaDigest: entry.schemaDigest,
            },
            entry.schema,
        );
    }
    return registry;
}

function assertWorkflowJsonEqual(actual: unknown, expected: unknown): void {
    assert.deepEqual(
        JSON.parse(stableJson(actual)),
        JSON.parse(stableJson(expected)),
    );
}

function ambiguousActionSetExecutorFixture(
    onFailure: 'fail' | 'return',
    storedStatus: 'consumed' | 'ambiguous',
    outcome: 'applied' | 'not_applied' | 'ambiguous' = 'ambiguous',
    notAppliedEvidence: WorkflowValue = {reason: 'guard rejected the mutation'},
    input: {schema: z.ZodType; value: Record<string, unknown>} = {
        schema: z.object({publicationId: z.string()}).strict(),
        value: {publicationId: 'publication-1'},
    },
): {
    execute: () => Promise<{output: unknown; execution: unknown}>;
    executeCalls: () => number;
    readResultCalls: () => number;
    exactPreparationInputs: unknown[];
    result: {actionSetId: string};
} {
    const actionSetId = '11111111-1111-4111-8111-111111111111';
    const action = outcome === 'applied'
        ? {
            actionId: 'invoke',
            operation: 'fixture_publish',
            requestDigest: DIGEST_A,
            outcome: 'applied' as const,
            evidence: {published: true},
            authoritativeLookup: null,
            pollAfterMs: null,
        }
        : outcome === 'not_applied'
            ? {
                actionId: 'invoke',
                operation: 'fixture_publish',
                requestDigest: DIGEST_A,
                outcome: 'not_applied' as const,
                evidence: notAppliedEvidence,
                authoritativeLookup: null,
                pollAfterMs: null,
            }
            : {
                actionId: 'invoke',
                operation: 'fixture_publish',
                requestDigest: DIGEST_A,
                outcome: 'ambiguous' as const,
                evidence: {
                    kind: 'dispatch_failure',
                    diagnostic: 'Checkout failed: Authorization: Bearer [REDACTED] '
                        + 'token=[REDACTED] '
                        + 'https://[REDACTED]:[REDACTED]@git.example.test/project.git',
                    adapterEvidence: {providerOutcome: 'unknown'},
                },
                authoritativeLookup: 'fixture.getPublication',
                pollAfterMs: null,
            };
    const result = {
        actionSetId,
        status: outcome === 'ambiguous'
            ? 'recovery_required' as const
            : 'completed' as const,
        outcome,
        pollAfterMs: null,
        actions: [action],
    };
    let executeCalls = 0;
    let readResultCalls = 0;
    const exactPreparationInputs: unknown[] = [];
    const dataSource = {
        getRepository: () => ({
            findOneByOrFail: () => Promise.resolve({id: actionSetId, status: storedStatus}),
        }),
    } as unknown as DataSource;
    const actionSets = {
        prepareOrAdoptExact: (input: unknown) => {
            exactPreparationInputs.push(input);
            return Promise.resolve({id: actionSetId});
        },
        execute: () => {
            executeCalls += 1;
            return Promise.resolve(result);
        },
        readResult: () => {
            readResultCalls += 1;
            return Promise.resolve(result);
        },
    } as unknown as WorkflowActionSetService;
    const executor = new WorkflowEngineExecutorService(
        dataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {
            reserveAggregateUsage: async () => undefined,
        } as unknown as WorkflowEngineBudgetHooksService,
        undefined,
        undefined,
        undefined,
        actionSets,
    ) as unknown as PrivateExecutor;
    const graph = compileExecutorActionWorkflow({
        name: 'mutation-root',
        toolId: 'fixture_publish',
        approval: 'normal',
        onFailure,
    });
    const definition = {
        name: graph.name,
        graphDigest: graph.graphDigest,
        graph,
    };
    const node = graph.nodes[0];
    assert.ok(node?.kind === 'tool' && 'tool' in node.definition);
    assert.ok(node.definition.mutation);
    const toolDescriptor = node.toolDescriptor;
    assert.ok(toolDescriptor);
    const context = {
        acquired: {
            run: {
                id: 'mutation-run',
                launchCapabilityDigest: DIGEST_A,
                workflowSource: 'catalog',
            },
            lease: {executionEpoch: 2, leaseToken: 'lease-2'},
        },
        snapshot: {
            catalogSnapshotId: 'catalog-1',
            approval: {policyDigest: DIGEST_A},
            dynamicApproval: null,
            dynamicLaunchApprovalSubject: null,
            actionBindings: [{
                workflowName: definition.name,
                stepId: node.id,
                actionId: 'invoke',
                operation: 'fixture_publish',
                capabilityDigest: toolDescriptor.descriptorDigest,
                requiredApproval: 'normal',
                requestBindingRef: null,
                bindingRefs: [],
                selectableBindingRefs: [],
            }],
        },
        connectionBindings: {integrations: []},
        zodRegistry: createTestZodRegistry([{
            contractId: toolDescriptor.input.contractId,
            schemaDigest: toolDescriptor.input.schemaDigest,
            schema: input.schema,
        }, {
            contractId: toolDescriptor.output.contractId,
            schemaDigest: toolDescriptor.output.schemaDigest,
            schema: z.object({published: z.boolean()}).strict(),
        }]),
        signal: new AbortController().signal,
        budget: {
            assertContext: () => undefined,
            assertWallClock: () => undefined,
            remainingWallClockMs: () => 10_000,
            reserveOnce: () => false,
        },
    };
    return {
        execute: () => executor.executeStep(
            definition,
            definition.name,
            node,
            {id: 42, attempt: 1},
            {inputs: {}, context: {}},
            new Map(),
            context,
            {kind: 'tool', data: input.value},
            async () => null,
        ) as Promise<{output: unknown; execution: unknown}>,
        executeCalls: () => executeCalls,
        readResultCalls: () => readResultCalls,
        exactPreparationInputs,
        result,
    };
}

void test('nested mutation workflows serialize otherwise ready sibling steps', async () => {
    const childGraph = {
        name: 'workspace-child',
        nodes: [{
            id: 'create',
            ordinal: 0,
            kind: 'tool',
            dependencies: [],
            childWorkflowNames: [],
            effectKinds: ['external_action'],
            definition: {id: 'create', tool: 'storage_create', with: {}},
            toolDescriptor: {
                toolId: 'storage_create',
                ...executorToolDescriptor('storage_create', 'mutation', 'none'),
            },
        }],
        edges: [],
        returns: {},
    } as unknown as CompiledWorkflowGraph;
    const rootGraph = {
        name: 'review-root',
        nodes: [{
            id: 'workspace',
            ordinal: 0,
            kind: 'workflow',
            dependencies: [],
            childWorkflowNames: [childGraph.name],
            effectKinds: ['child_workflow'],
            definition: {
                id: 'workspace',
                workflow: childGraph.name,
                execution: 'nested',
                with: {},
            },
        }, {
            id: 'discussion',
            ordinal: 1,
            kind: 'value',
            dependencies: [],
            childWorkflowNames: [],
            effectKinds: [],
            definition: {id: 'discussion', value: {status: 'ready'}},
        }],
        edges: [],
        returns: {status: 'completed'},
    } as unknown as CompiledWorkflowGraph;
    const child = {name: childGraph.name, graphDigest: DIGEST_B, graph: childGraph};
    const root = {name: rootGraph.name, graphDigest: DIGEST_A, graph: rootGraph};
    const executor = Object.create(
        WorkflowEngineExecutorService.prototype,
    ) as PrivateExecutor;
    const childStarted = deferredVoid();
    const childRelease = deferredVoid();
    const started: string[] = [];
    executor.loadCompletedSteps = async () => new Map();
    executor.assertActiveLease = async () => undefined;
    executor.executeNodeWithRetries = async (_definition, _stateScope, node) => {
        const stepId = (node as {id: string}).id;
        started.push(stepId);
        if (stepId === 'workspace') {
            childStarted.resolve();
            await childRelease.promise;
        }
        return {output: {}, sessionRef: null, selectedTargetStepId: null};
    };

    const execution = executor.executeDefinition(
        root,
        root.name,
        {inputs: {}, context: {}},
        {
            acquired: {run: {id: 'review-run'}},
            snapshot: {runtimePolicy: {limits: {parallelSteps: 2}}},
            definitions: new Map([[root.name, root], [child.name, child]]),
            budget: {
                assertWallClock: () => undefined,
                remainingWallClockMs: () => 10_000,
            },
            signal: new AbortController().signal,
        },
    );
    await childStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['workspace']);

    childRelease.resolve();
    assert.deepEqual(await execution, {status: 'completed'});
    assert.deepEqual(started, ['workspace', 'discussion']);
});

void test('mutation Tool failure policy raises recovery or returns transparent execution metadata', async () => {
    const failing = ambiguousActionSetExecutorFixture('fail', 'consumed');
    await assert.rejects(
        failing.execute(),
        (error: unknown) => error instanceof Error
            && error.name === 'WorkflowEngineRecoverySignal'
            && error.message === 'External action "invoke" has an ambiguous outcome. '
                + 'Dispatch failure: Checkout failed: Authorization: Bearer [REDACTED] '
                + 'token=[REDACTED] '
                + 'https://[REDACTED]:[REDACTED]@git.example.test/project.git',
    );
    assert.equal(failing.executeCalls(), 1);
    assert.equal(failing.readResultCalls(), 0);

    const returning = ambiguousActionSetExecutorFixture('return', 'consumed');
    const returned = await returning.execute();
    assert.equal(returned.output, null);
    assertWorkflowJsonEqual(returned.execution, {
        state: 'recovery_required',
        actionRef: {
            actionSetId: returning.result.actionSetId,
            actionId: 'invoke',
            toolId: 'fixture_publish',
            requestDigest: DIGEST_A,
        },
        failure: null,
        recovery: {authoritativeLookup: 'fixture.getPublication'},
    });
    assert.equal(returning.executeCalls(), 1);
    assert.equal(returning.readResultCalls(), 0);
});

void test('mutation Tool reconstructs transparent recovery metadata after restart', async () => {
    const fixture = ambiguousActionSetExecutorFixture('return', 'ambiguous');
    const returned = await fixture.execute();
    assert.equal(returned.output, null);
    assertWorkflowJsonEqual(returned.execution, {
        state: 'recovery_required',
        actionRef: {
            actionSetId: fixture.result.actionSetId,
            actionId: 'invoke',
            toolId: 'fixture_publish',
            requestDigest: DIGEST_A,
        },
        failure: null,
        recovery: {authoritativeLookup: 'fixture.getPublication'},
    });
    assert.equal(fixture.executeCalls(), 0, 'restart must not dispatch provider I/O');
    assert.equal(fixture.readResultCalls(), 1);
    assert.equal(fixture.exactPreparationInputs.length, 1);
    const exactInput = fixture.exactPreparationInputs[0] as {
        actions?: Array<{requestBytes?: Uint8Array}>;
    };
    assert.equal(
        Buffer.from(exactInput.actions?.[0]?.requestBytes ?? []).toString('utf8'),
        stableJson({publicationId: 'publication-1'}),
    );
});

void test('value steps can read the additive mutation outcome alias at runtime', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const base = toolRetryFixture(run, 0);
        const graph = compileWorkflowDsl({
            dslVersion: 3,
            name: 'runtime-step-outcome-alias',
            inputSchema: 'sprout://contracts/runtime-step-outcome-input',
            outputSchema: 'sprout://contracts/runtime-step-outcome-output',
            steps: {
                publish: {
                    tool: 'fixture_publish',
                    approval: 'normal',
                    onFailure: 'return',
                    with: {publicationId: 'publication-1'},
                },
                result: {
                    after: ['publish'],
                    value: {
                        message: "${((steps.publish.outcome.output == null) ? \"missing\" : (steps.publish.outcome.output.published ? \"ok\" : \"no\"))}",
                        state: '${steps.publish.outcome.execution.state}',
                    },
                },
            },
            returns: '${steps.result.output}',
        }, {
            resolveToolDescriptor: ({toolId}) =>
                toolId === 'fixture_publish'
                    ? executorToolDescriptor('fixture_publish', 'mutation', 'normal')
                    : undefined,
            resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
                namedTypes: [],
                variables: [
                    {name: 'context', type: 'unknown'},
                    {name: 'index', type: 'unknown'},
                    {name: 'inputs', type: 'unknown'},
                    {name: 'item', type: 'unknown'},
                    {name: 'session', type: 'unknown'},
                    {name: 'steps', type: '{publish: {outcome: {output: {published: boolean} | null; execution: {state: string}}}; result: {output: {message: string; state: string}}}'},
                ],
            }),
        });
        const resultNode = graph.nodes.find((node) => node.id === 'result');
        assert.ok(resultNode);
        const definition = {
            name: graph.name,
            graphDigest: graph.graphDigest,
            graph,
        };
        const context = {
            ...base.context,
            snapshot: {
                ...base.context.snapshot,
                graph,
                definitions: [definition],
                reachability: {
                    definitions: [{
                        workflowName: graph.name,
                        graphDigest: graph.graphDigest,
                        reachableStepIds: ['publish', 'result'],
                        dynamicStepIds: [],
                        prunedStepIds: [],
                        reachableChildWorkflowNames: [],
                        dynamicChildWorkflowNames: [],
                        prunedChildWorkflowNames: [],
                    }],
                },
            },
            definitions: new Map([[definition.name, definition]]),
        };

        const output = await retryExecutor(dataSource).executeNodeWithRetries(
            definition,
            definition.name,
            resultNode,
            {inputs: {}, context: {}},
            new Map([['publish', {
                output: {published: true},
                sessionRef: null,
                selectedTargetStepId: null,
                execution: {
                    state: 'recovery_required',
                    actionRef: {
                        actionSetId: '11111111-1111-4111-8111-111111111111',
                        actionId: 'invoke',
                        toolId: 'fixture_publish',
                        requestDigest: DIGEST_A,
                    },
                    recovery: {authoritativeLookup: 'fixture.lookup'},
                },
            }]]),
            context,
        ) as {output: unknown};

        assertWorkflowJsonEqual(output.output, {
            message: 'ok',
            state: 'recovery_required',
        });
    } finally {
        await dataSource.destroy();
    }
});

void test('mutation Tool fail policy reconstructs the durable dispatch diagnostic after restart', async () => {
    const fixture = ambiguousActionSetExecutorFixture('fail', 'ambiguous');
    await assert.rejects(
        fixture.execute(),
        (error: unknown) => error instanceof Error
            && error.name === 'WorkflowEngineRecoverySignal'
            && error.message.includes(
                'Dispatch failure: Checkout failed: Authorization: Bearer [REDACTED]',
            )
            && !error.message.includes('bearer-secret'),
    );
    assert.equal(fixture.executeCalls(), 0, 'restart must not dispatch provider I/O');
    assert.equal(fixture.readResultCalls(), 1);
});

void test('applied mutation Tool returns its exact output and durable execution reference', async () => {
    const fixture = ambiguousActionSetExecutorFixture('fail', 'consumed', 'applied');
    const returned = await fixture.execute();

    assertWorkflowJsonEqual(returned.output, {published: true});
    assertWorkflowJsonEqual(returned.execution, {
        state: 'applied',
        actionRef: {
            actionSetId: fixture.result.actionSetId,
            actionId: 'invoke',
            toolId: 'fixture_publish',
            requestDigest: DIGEST_A,
        },
        failure: null,
        recovery: null,
    });
});

void test('mutation Tool journals exact Zod defaults before durable dispatch', async () => {
    const request = {
        candidates: [
            {ref: 'repository', entity: 'ScmRepository', data: {provider: 'gitlab', repository: 'sprout/review'}},
            {ref: 'review', entity: 'ScmReviewRecord', data: {status: 'blocked'}, relations: [
                {relation: 'reviewRecordOf', direction: 'out', target: {candidateRef: 'repository'}},
            ]},
        ],
    };
    const expected = MemoryRememberInputSchema.parse(request);
    assert.notEqual(stableJson(request), stableJson(expected));
    for (const storedStatus of ['consumed', 'ambiguous'] as const) {
        const fixture = ambiguousActionSetExecutorFixture('fail', storedStatus, 'applied', {}, {
            schema: MemoryRememberInputSchema, value: request,
        });
        await fixture.execute();
        const preparation = z.object({actions: z.array(z.object({requestBytes: z.instanceof(Uint8Array)}))})
            .parse(fixture.exactPreparationInputs[0]);
        assert.equal(preparation.actions.length, 1);
        assert.equal(Buffer.from(preparation.actions[0]!.requestBytes).toString('utf8'), stableJson(expected));
        assert.equal(fixture.executeCalls(), storedStatus === 'consumed' ? 1 : 0);
        assert.equal(fixture.readResultCalls(), storedStatus === 'ambiguous' ? 1 : 0);
    }
});

void test('invalid mutation Tool input fails before journaling or dispatch', async () => {
    const fixture = ambiguousActionSetExecutorFixture('fail', 'consumed', 'applied', {}, {
        schema: MemoryRememberInputSchema,
        value: {candidates: [{ref: 'bad', entity: 'Note', data: {body: 'note'}, authority: 'forged'}]},
    });
    await assert.rejects(fixture.execute(), (error: unknown) =>
        error instanceof WorkflowEngineExecutionError && error.code === 'workflow.tool_input_invalid');
    assert.equal(fixture.exactPreparationInputs.length, 0);
    assert.equal(fixture.executeCalls(), 0);
});

void test('not-applied mutation Tool follows its authored failure policy', async () => {
    const failing = ambiguousActionSetExecutorFixture('fail', 'consumed', 'not_applied');
    await assert.rejects(
        failing.execute(),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.tool_not_applied'
            && error.message === 'Mutation Tool "fixture_publish" was not applied. '
                + 'Cause: guard rejected the mutation',
    );

    const returning = ambiguousActionSetExecutorFixture(
        'return',
        'consumed',
        'not_applied',
    );
    const returned = await returning.execute();
    assert.equal(returned.output, null);
    assertWorkflowJsonEqual(returned.execution, {
        state: 'not_applied',
        actionRef: {
            actionSetId: returning.result.actionSetId,
            actionId: 'invoke',
            toolId: 'fixture_publish',
            requestDigest: DIGEST_A,
        },
        failure: {
            code: 'not_applied',
            message: 'guard rejected the mutation',
        },
        recovery: null,
    });
});

void test('not-applied mutation Tool exposes a persisted redacted dispatch diagnostic', async () => {
    const failing = ambiguousActionSetExecutorFixture(
        'fail',
        'consumed',
        'not_applied',
        {
            kind: 'dispatch_failure',
            diagnostic: 'Repository base ref changed while checkout was being prepared.',
            adapterEvidence: {reason: 'stale_checkout_spec'},
        },
    );
    await assert.rejects(
        failing.execute(),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.tool_not_applied'
            && error.message === 'Mutation Tool "fixture_publish" was not applied. Cause: '
                + 'Repository base ref changed while checkout was being prepared.',
    );
});

void test('not-applied package mutation Tool exposes its typed failure message safely', async () => {
    const failing = ambiguousActionSetExecutorFixture(
        'fail',
        'consumed',
        'not_applied',
        {
            packageToolRequest: {target: 'resource-1'},
            packageToolFailure: {
                message: 'GitLab rejected the request: token=provider-secret',
                kind: 'external_terminal',
                code: 'gitlab.rejected',
                retryable: false,
                sideEffectState: 'none',
            },
        },
    );
    await assert.rejects(
        failing.execute(),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.message === 'Mutation Tool "fixture_publish" was not applied. Cause: '
                + 'GitLab rejected the request: token=[REDACTED]'
            && !error.message.includes('provider-secret'),
    );

    const returning = ambiguousActionSetExecutorFixture(
        'return',
        'consumed',
        'not_applied',
        {
            packageToolRequest: {target: 'resource-1'},
            packageToolFailure: {
                message: 'GitLab rejected the request: token=provider-secret',
                kind: 'external_terminal',
                code: 'stale_head',
                retryable: false,
                sideEffectState: 'none',
            },
        },
    );
    const returned = await returning.execute();
    const execution = returned.execution as Readonly<{failure?: unknown}>;
    assertWorkflowJsonEqual(execution.failure, {
        code: 'stale_head',
        message: 'GitLab rejected the request: token=[REDACTED]',
    });
});

void test('provider budget exhaustion becomes a non-retryable step budget failure', () => {
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
    ) as unknown as PrivateExecutor;

    const normalized = executor.normalizeStepExecutionError(
        new WorkflowEngineBudgetFenceError(
            'Workflow model-call budget is exhausted.',
            'budget_exhausted',
        ),
        'classify',
    );

    assert.ok(normalized instanceof WorkflowEngineExecutionError);
    assert.equal(normalized.code, 'workflow.budget_exhausted');
    assert.equal(normalized.category, 'budget');
    assert.equal(normalized.stepId, 'classify');

    const fenced = executor.normalizeStepExecutionError(
        new WorkflowEngineBudgetFenceError('Workflow lease is stale.', 'execution_fence'),
        'classify',
    );
    assert.ok(fenced instanceof WorkflowEngineFenceError);
});

void test('executor applies exact Zod defaults and refinements after JSON Schema validation', async () => {
    const contractId = 'sprout://contracts/executor-exact-input';
    const jsonSchema = {
        type: 'object',
        properties: {
            name: {type: 'string'},
            label: {type: 'string'},
        },
        required: ['name'],
        additionalProperties: false,
    };
    const context = {
        contracts: {[contractId]: jsonSchema},
        contractBundles: new Map(),
        zodRegistry: createTestZodRegistry([{
            contractId,
            schemaDigest: stableSha256(jsonSchema),
            schema: z.object({
                name: z.string().min(3),
                label: z.string().default('default-label'),
            }).strict(),
        }]),
    };
    const definition = {
        name: 'exact-root',
        graphDigest: DIGEST_B,
        graph: {name: 'exact-root'},
    };
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
    ) as unknown as PrivateExecutor;

    const normalized = await executor.normalizeContractValue(
        context,
        contractId,
        definition,
        {name: 'Ada'},
        'Exact executor input',
        'workflow.input_validation_failed',
    );
    assertWorkflowJsonEqual(normalized, {
        name: 'Ada',
        label: 'default-label',
    });
    assert.equal(Object.getPrototypeOf(normalized), null);

    await assert.rejects(
        executor.normalizeContractValue(
            context,
            contractId,
            definition,
            {name: 'x'},
            'Exact executor input',
            'workflow.input_validation_failed',
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.input_validation_failed'
            && error.category === 'validation',
    );
});

void test('nested child input validators receive and return exact Zod-normalized values', async () => {
    const contractId = 'sprout://contracts/executor-child-input';
    const jsonSchema = {
        type: 'object',
        properties: {
            name: {type: 'string'},
            label: {type: 'string'},
        },
        required: ['name'],
        additionalProperties: false,
    };
    let validatorInput: unknown;
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
            validate: async (_name: string, input: unknown) => {
                validatorInput = input;
                return {name: 'Alan'};
            },
        } as never,
    ) as unknown as PrivateExecutor;
    const child = {
        name: 'child',
        graphDigest: DIGEST_B,
        graph: {
            inputSchema: contractId,
            inputValidator: 'fixture.validator',
        },
    };
    const context = {
        snapshot: {inputValidatorBindings: []},
        contracts: {[contractId]: jsonSchema},
        contractBundles: new Map(),
        zodRegistry: createTestZodRegistry([{
            contractId,
            schemaDigest: stableSha256(jsonSchema),
            schema: z.object({
                name: z.string().min(3),
                label: z.string().default('default-label'),
            }).strict(),
        }]),
    };

    const normalized = await executor.validateNestedChildInputs(
        child,
        {id: 'child-step'},
        {name: 'Ada'},
        context,
    );
    assertWorkflowJsonEqual(validatorInput, {
        name: 'Ada',
        label: 'default-label',
    });
    assertWorkflowJsonEqual(normalized, {
        name: 'Alan',
        label: 'default-label',
    });
});

void test('read Tool retries exact idempotent handlers and charges every attempt', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const fixture = toolRetryFixture(run, 1);
        let calls = 0;
        const adapter: WorkflowEngineToolAdapter = {
            execute: async (input) => {
                assert.equal(input.toolName, 'fixture_read');
                assert.equal(input.descriptor.effect, 'read');
                assert.equal(input.descriptor.packageRuntimeBinding, null);
                calls++;
                if (calls === 1) throw new Error('retryable Tool failure');
                return {value: input.data.value};
            },
        };
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
            adapter,
        ) as unknown as PrivateExecutor;

        const result = await executor.executeNodeWithRetries(
            fixture.definition,
            fixture.definition.name,
            fixture.node,
            fixture.scope,
            new Map(),
            fixture.context,
        ) as {output: unknown};

        assertWorkflowJsonEqual(result.output, {value: 'input'});
        assert.equal(calls, 2);
        const attempts = await dataSource.getRepository(WorkflowStepStateEntity)
            .find({
                where: {
                    workflowRunId: run.id,
                    workflowName: fixture.definition.name,
                    stepId: fixture.node.id,
                },
                order: {attempt: 'ASC'},
            });
        const metadata = attempts.map((attempt) => JSON.parse(attempt.metadataJson) as {
            usage: {toolCalls: number};
            reservations: Array<{key: string}>;
        });
        assert.deepEqual(
            attempts.map(({status}) => status),
            ['failed', 'completed'],
        );
        assert.equal(attempts[1]?.inputJson, stableJson({value: 'input'}));
        assert.equal(attempts[1]?.outputJson, stableJson({value: 'input'}));
        assert.equal(
            Object.prototype.hasOwnProperty.call(metadata[1] ?? {}, 'payloadProtection'),
            false,
        );
        assert.equal(
            metadata.reduce((sum, entry) => sum + entry.usage.toolCalls, 0),
            2,
        );
        assert.deepEqual(
            metadata.flatMap(({reservations}) => reservations)
                .filter(({key}) => key.includes(':tool:fixture_read'))
                .map(({key}) => Number(/:attempt:(\d+):/u.exec(key)?.[1])),
            [1, 2],
        );
        const account = await dataSource.getRepository(WorkflowBudgetAccountEntity)
            .findOneByOrFail({workflowRunId: run.id});
        assert.equal(account.toolCalls, 2);
    } finally {
        await dataSource.destroy();
    }
});

void test('engine Tool step state persists plaintext replay input and output', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const fixture = protectedMemoryRecallFixture(run);
        let dispatchCalls = 0;
        const adapter: WorkflowEngineToolAdapter = {
            execute: async (input) => {
                dispatchCalls += 1;
                assert.equal(input.toolName, 'memory_recall');
                assert.equal(input.data.query, 'private-query-canary');
                return {
                    hits: [],
                    contextJson: 'private-output-canary',
                    hitCount: 0,
                };
            },
        };
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
            adapter,
        ) as unknown as PrivateExecutor;

        await executor.executeNodeWithRetries(
            fixture.definition,
            fixture.definition.name,
            fixture.recallNode,
            fixture.scope,
            new Map(),
            fixture.context,
        );

        const repository = dataSource.getRepository(WorkflowStepStateEntity);
        const persisted = await repository.findOneByOrFail({
            workflowRunId: run.id,
            workflowName: fixture.definition.name,
            stepId: fixture.recallNode.id,
        });
        assert.match(persisted.inputJson ?? '', /private-query-canary/u);
        assert.match(persisted.outputJson ?? '', /private-output-canary/u);
        assert.match(persisted.idempotencyKey, /^sha256:[a-f0-9]{64}$/u);
        assert.equal(
            (JSON.parse(persisted.metadataJson) as {payloadProtection?: unknown})
                .payloadProtection,
            undefined,
        );
        const account = await dataSource.getRepository(WorkflowBudgetAccountEntity)
            .findOneByOrFail({workflowRunId: run.id});
        assert.ok(account.inputBytes > 0);

        const inspected = await new WorkflowStepStateService(repository).getLatestForStep(
            run.id,
            fixture.definition.name,
            fixture.recallNode.id,
            {includeInput: true, includeOutput: true},
        );
        assert.match(JSON.stringify(inspected?.input), /private-query-canary/u);
        assert.match(JSON.stringify(inspected?.output), /private-output-canary/u);
        const inspectedJson = JSON.stringify(inspected);
        assert.equal(inspectedJson.includes('test-enc:'), false);
        assert.equal(inspectedJson.includes('private-output-canary'), true);

        const restarted = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
            {
                execute: async () => assert.fail('completed recall must not dispatch again'),
            },
        ) as unknown as PrivateExecutor;
        const output = await restarted.executeDefinition(
            fixture.definition,
            fixture.definition.name,
            fixture.scope,
            fixture.context,
        );
        assertWorkflowJsonEqual(output, {value: 'private-output-canary'});
        assert.equal(dispatchCalls, 1);

    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic Tool reservations persist once and enforce the durable cap', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: run.id},
            {maxToolCalls: 1},
        );
        const step = await saveStartedForEach(dataSource, run.id);
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
        ) as unknown as PrivateExecutor;
        const {context, root, node} = runtimeFixture(run);
        (context as unknown as {budget: {reserveOnce(): boolean}}).budget = {
            reserveOnce: () => true,
        };
        const usage = {...emptyUsage(), toolCalls: 1};
        const key = 'partial-root:fan:attempt:1:tool:fixture_read';

        await executor.reserveDynamicUsage(
            root,
            context,
            root.name,
            node,
            {id: step.id, attempt: step.attempt},
            usage,
            key,
        );
        await executor.reserveDynamicUsage(
            root,
            context,
            root.name,
            node,
            {id: step.id, attempt: step.attempt},
            usage,
            key,
        );

        const persisted = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({id: step.id});
        const metadata = JSON.parse(persisted.metadataJson) as {
            usage: {toolCalls: number};
            reservations: Array<{
                key: string;
                usage: {toolCalls: number};
            }>;
        };
        assert.equal(metadata.usage.toolCalls, 1);
        assert.equal(metadata.reservations.length, 1);
        assert.equal(metadata.reservations[0]?.key, key);
        const account = await dataSource.getRepository(WorkflowBudgetAccountEntity)
            .findOneByOrFail({workflowRunId: run.id});
        assert.equal(account.toolCalls, 1);

        await assert.rejects(
            executor.reserveDynamicUsage(
                root,
                context,
                root.name,
                node,
                {id: step.id, attempt: step.attempt},
                usage,
                `${key}:retry`,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.category === 'budget',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('an agent step pruned by launch admission skips without demanding its agent snapshot', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        const whenSource = "${memberOf(\"correctness\", inputs.domains)}";
        const node = {
            ...fixture.node,
            definition: {
                ...fixture.node.definition,
                when: whenSource,
            },
        };
        const graph = {
            ...fixture.definition.graph,
            nodes: [node],
            expressionPrograms: [{
                programVersion: WORKFLOW_SCRIPT_PROGRAM_VERSION,
                source: whenSource,
                bodyDigest: stableSha256(whenSource.slice(2, -1)),
                jsRuntimeVersion: JS_RUNTIME_VERSION,
                zodEnvironmentDigest: DIGEST_A,
                stepReferences: [],
            }],
        };
        const definition = {...fixture.definition, graph};
        // Launch admission resolves this `when` against the launch inputs, prunes
        // the step and deliberately leaves its agent out of the snapshot. Nothing
        // stubs execution here, so a guard that ran too late would fail loudly.
        const context = {
            ...fixture.context,
            snapshot: {
                ...fixture.context.snapshot,
                graph,
                definitions: [definition],
                agentSnapshots: [],
                reachability: {
                    definitions: [{
                        ...fixture.context.snapshot.reachability.definitions[0],
                        reachableStepIds: [],
                        prunedStepIds: [node.id],
                    }],
                },
            },
        };

        const result = await retryExecutor(dataSource).executeNodeWithRetries(
            definition,
            definition.name,
            node,
            {inputs: {domains: ['tests']}, context: {}},
            new Map(),
            context,
        ) as {output: unknown; sessionRef: unknown};

        assert.equal(result.output, null);
        assert.equal(result.sessionRef, null);
        const step = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({
                workflowRunId: run.id,
                workflowName: definition.name,
                stepId: node.id,
            });
        assert.equal(step.status, 'completed');
    } finally {
        await dataSource.destroy();
    }
});

void test('a conditional false agent reloads its skipped null after a later suspension', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        const whenSource = '${false}';
        const skippedNode = {
            ...fixture.node,
            definition: {
                ...fixture.node.definition,
                when: whenSource,
            },
        };
        const suspendedNode = {
            id: 'suspend-later',
            kind: 'value',
            ordinal: 1,
            dependencies: [skippedNode.id],
            childWorkflowNames: [],
            effectKinds: [],
            definition: {
                id: 'suspend-later',
                value: null,
            },
        };
        const graph = {
            ...fixture.definition.graph,
            nodes: [skippedNode, suspendedNode],
            edges: [],
            expressionPrograms: [{
                programVersion: WORKFLOW_SCRIPT_PROGRAM_VERSION,
                source: whenSource,
                bodyDigest: stableSha256('false'),
                jsRuntimeVersion: JS_RUNTIME_VERSION,
                zodEnvironmentDigest: DIGEST_A,
                stepReferences: [],
            }],
        };
        const definition = {...fixture.definition, graph};
        const context = {
            ...fixture.context,
            snapshot: {
                ...fixture.context.snapshot,
                graph,
                definitions: [definition],
                agentSnapshots: [],
                reachability: {
                    definitions: [{
                        ...fixture.context.snapshot.reachability.definitions[0],
                        reachableStepIds: [suspendedNode.id],
                        prunedStepIds: [skippedNode.id],
                    }],
                },
            },
            definitions: new Map([[definition.name, definition]]),
        };
        const executor = retryExecutor(dataSource);

        const skipped = await executor.executeNodeWithRetries(
            definition,
            definition.name,
            skippedNode,
            {inputs: {}, context: {}},
            new Map(),
            context,
        ) as {output: unknown};
        assert.equal(skipped.output, null);

        const repository = dataSource.getRepository(WorkflowStepStateEntity);
        const skippedRow = await repository.findOneByOrFail({
            workflowRunId: run.id,
            workflowName: definition.name,
            stepId: skippedNode.id,
        });
        const skippedMetadata = JSON.parse(skippedRow.metadataJson) as Record<string, unknown>;
        assert.equal(skippedMetadata.skipped, true);
        await repository.save(repository.create({
            workflowRunId: run.id,
            workflowName: definition.name,
            stepId: suspendedNode.id,
            stepType: 'value',
            attempt: 1,
            status: 'waiting',
            executionEpoch: run.executionEpoch,
            leaseToken: run.leaseToken,
            waitRequestId: 'wait-later',
            subjectDigest: DIGEST_A,
            executionPhase: 'source',
            idempotencyKey: DIGEST_B,
            outputJson: null,
            metadataJson: stableJson({usage: emptyUsage(), reservations: []}),
            error: null,
            durationMs: 1,
            startedAt: new Date(),
            finishedAt: new Date(),
        }));

        const completed = await executor.loadCompletedSteps(
            run.id,
            definition.name,
            graph,
            context,
        );
        assert.deepEqual(completed.get(skippedNode.id), {
            output: null,
            sessionRef: null,
            selectedTargetStepId: null,
            execution: null,
            runtime: {finishedAt: skippedRow.finishedAt?.toISOString() ?? null},
        });

        const legacyMetadata = Object.fromEntries(
            Object.entries(skippedMetadata).filter(([key]) => key !== 'skipped'),
        );
        await repository.update({id: skippedRow.id}, {
            metadataJson: stableJson(legacyMetadata),
        });
        await assert.rejects(
            executor.loadCompletedSteps(run.id, definition.name, graph, context),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.output_validation_failed',
        );

        await repository.update({id: skippedRow.id}, {
            outputJson: stableJson({value: 'not-skipped'}),
            metadataJson: stableJson({...skippedMetadata, skipped: true}),
        });
        await assert.rejects(
            executor.loadCompletedSteps(run.id, definition.name, graph, context),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.skipped_step_state_invalid',
        );

        await repository.update({id: skippedRow.id}, {
            outputJson: 'null',
            metadataJson: stableJson({
                ...skippedMetadata,
                skipped: true,
                sessionRef: '11111111-1111-4111-8111-111111111111',
            }),
        });
        await assert.rejects(
            executor.loadCompletedSteps(run.id, definition.name, graph, context),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.skipped_step_state_invalid',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('a skipped mutation Tool does not reserve tool budget', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const base = agentRetryFixture(run, 1);
        const conditionSource = '${false}';
        const compiled = compileExecutorActionWorkflow({
            name: 'mutation-skip-root',
            toolId: 'fixture_publish',
            approval: 'normal',
            onFailure: 'fail',
        });
        const compiledNode = compiled.nodes[0];
        assert.ok(compiledNode);
        const node = {
            ...compiledNode,
            definition: {...compiledNode.definition, when: conditionSource},
        };
        const graph = {
            ...compiled,
            nodes: [node],
            expressionPrograms: [{
                programVersion: WORKFLOW_SCRIPT_PROGRAM_VERSION,
                source: conditionSource,
                bodyDigest: stableSha256('false'),
                jsRuntimeVersion: JS_RUNTIME_VERSION,
                zodEnvironmentDigest: DIGEST_A,
                stepReferences: [],
            }],
        };
        const definition = {
            name: graph.name,
            graphDigest: graph.graphDigest,
            graph,
        };
        let reservedToolCalls = 0;
        const context = {
            ...base.context,
            snapshot: {
                ...base.context.snapshot,
                graph,
                definitions: [definition],
                agentSnapshots: [],
                reachability: {
                    definitions: [{
                        workflowName: graph.name,
                        graphDigest: graph.graphDigest,
                        reachableStepIds: [],
                        dynamicStepIds: [],
                        prunedStepIds: [node.id],
                        reachableChildWorkflowNames: [],
                        dynamicChildWorkflowNames: [],
                        prunedChildWorkflowNames: [],
                    }],
                },
            },
            definitions: new Map([[definition.name, definition]]),
            budget: {
                ...base.context.budget,
                reserve: (usage: {toolCalls: number}) => {
                    reservedToolCalls += usage.toolCalls;
                    if (usage.toolCalls > 0) {
                        throw new WorkflowEngineExecutionError(
                            'Tool-call budget is exhausted.',
                            'workflow.budget_exhausted',
                            'budget',
                            node.id,
                        );
                    }
                    return false;
                },
                assertOutput: () => undefined,
            },
        };

        const result = await retryExecutor(dataSource).executeNodeWithRetries(
            definition,
            definition.name,
            node,
            {inputs: {}, context: {}},
            new Map(),
            context,
        ) as {output: unknown};

        assert.equal(result.output, null);
        assert.equal(reservedToolCalls, 0);
    } finally {
        await dataSource.destroy();
    }
});

void test('host executor recognizes a typed failure created through the package SDK', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 1);
        const executor = retryExecutor(dataSource);
        const packageFailure = new SproutWorkflowFailureError(
            'The package provider is temporarily unavailable.',
            {
                kind: 'provider_transient',
                code: 'package_provider_temporarily_unavailable',
                retryable: true,
                sideEffectState: 'none',
            },
        );
        assert.equal(
            attachWorkflowFailureStepPath(packageFailure, ['retry-root', 'review']),
            packageFailure,
        );
        assert.deepEqual(
            packageFailure.workflowFailure.stepPath,
            ['retry-root', 'review'],
        );
        installRetryExecutionStubs(executor, packageFailure);

        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.step_retries_exhausted',
        );

        const attempt = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
                attempt: 1,
            });
        const metadata = JSON.parse(attempt.metadataJson) as {
            retryFailure?: {
                disposition?: string;
                failure?: {
                    code?: string;
                    category?: string;
                };
            };
        };
        assert.equal(metadata.retryFailure?.disposition, 'retryable');
        assert.equal(
            metadata.retryFailure?.failure?.code,
            'workflow.agent_typed_failure',
        );
        assert.equal(metadata.retryFailure?.failure?.category, 'provider');
    } finally {
        await dataSource.destroy();
    }
});

void test('read Tool typed terminal failure preserves its code and message', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = toolRetryFixture(run, 0);
        const executor = retryExecutor(dataSource);
        const message = 'The requested resource does not exist.';
        installRetryExecutionStubs(
            executor,
            new SproutWorkflowFailureError(message, {
                kind: 'external_terminal',
                code: 'fixture_resource_not_found',
                retryable: false,
                sideEffectState: 'none',
            }),
        );

        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.agent_typed_failure'
                && error.message === message,
        );

        const attempt = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            });
        const metadata = JSON.parse(attempt.metadataJson) as {
            retryFailure?: {disposition?: string};
        };
        assert.equal(metadata.retryFailure?.disposition, 'terminal');
    } finally {
        await dataSource.destroy();
    }
});

void test('handled read failure persists a null result and its cause', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = toolRetryFixture(run, 0);
        fixture.node.definition.onFailure = 'return';
        const executor = retryExecutor(dataSource);
        installRetryExecutionStubs(executor, new WorkflowEngineExecutionError(
            'Optional memory is unavailable.', 'fixture.memory_unavailable', 'provider',
        ));
        const result = await executor.executeNodeWithRetries(
            fixture.definition, fixture.definition.name, fixture.node,
            fixture.scope, new Map(), fixture.context,
        );
        assert.equal(z.object({output: z.null()}).safeParse(result).success, true);
        const attempt = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({workflowRunId: run.id, stepId: fixture.node.id});
        const metadata = JSON.parse(attempt.metadataJson) as {
            handledFailure?: {code: string; message: string};
        };
        assert.equal(metadata.handledFailure?.code, 'fixture.memory_unavailable');
        assert.equal(metadata.handledFailure?.message, 'Optional memory is unavailable.');
    } finally {
        await dataSource.destroy();
    }
});

void test('handled reads do not absorb approval, cancellation or budget errors', async () => {
    const dataSource = await createDataSource();
    try {
        for (const category of ['approval', 'cancelled', 'budget'] as const) {
            const run = await saveRunningRun(dataSource);
            const fixture = toolRetryFixture(run, 0);
            fixture.node.definition.onFailure = 'return';
            const executor = retryExecutor(dataSource);
            installRetryExecutionStubs(executor, new WorkflowEngineExecutionError(
                'Execution must stop.', `fixture.${category}`, category,
            ));
            await assert.rejects(executor.executeNodeWithRetries(
                fixture.definition, fixture.definition.name, fixture.node,
                fixture.scope, new Map(), fixture.context,
            ));
        }
    } finally {
        await dataSource.destroy();
    }
});

void test('read Tool typed retryable failure exhausts its read-only allowance', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = toolRetryFixture(run, 1);
        const executor = retryExecutor(dataSource);
        const failure = new SproutWorkflowFailureError(
            'The package provider is temporarily unavailable.',
            {
                kind: 'provider_transient',
                code: 'fixture_provider_temporarily_unavailable',
                retryable: true,
                sideEffectState: 'reconciled',
            },
        );
        let executions = 0;
        installRetryExecutionStubs(executor, failure);
        executor.executeStep = () => {
            executions += 1;
            return Promise.reject(failure);
        };

        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.step_retries_exhausted'
                && error.message.includes(failure.message),
        );

        assert.equal(executions, 2);
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            }),
            2,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('unlimited active wall-clock policy uses a finite hard-capped deadline', async () => {
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
    ) as unknown as PrivateExecutor;
    const controller = new AbortController();

    const result = await executor.withDeadline({
        budget: {
            assertWallClock: () => undefined,
            remainingWallClockMs: () => Number.POSITIVE_INFINITY,
        },
        signal: controller.signal,
        acquired: {run: {id: 'unlimited-wall-clock'}},
    }, async (signal) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(signal.aborted, false);
        return 'completed';
    });

    assert.equal(result, 'completed');
    assert.equal(
        workflowActionDeadlineMs(Number.POSITIVE_INFINITY),
        WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS,
    );
    assert.equal(workflowActionDeadlineMs(Number.POSITIVE_INFINITY, 25), 25);
    assert.equal(persistedChildActiveLimit(0, 50), 50);
    assert.equal(persistedChildActiveLimit(0, 1), 1);
});

void test('local agent wall-clock limit caps an otherwise unlimited workflow deadline', async () => {
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
    ) as unknown as PrivateExecutor;
    const controller = new AbortController();
    const localSignal: {value: AbortSignal | null} = {value: null};

    await assert.rejects(
        executor.withDeadline({
            budget: {
                assertWallClock: () => undefined,
                remainingWallClockMs: () => Number.POSITIVE_INFINITY,
            },
            signal: controller.signal,
            acquired: {run: {id: 'local-wall-clock'}},
        }, (signal) => {
            localSignal.value = signal;
            return new Promise<never>(() => undefined);
        }, 10),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.wall_clock_exhausted',
    );
    assert.equal(localSignal.value?.aborted, true);
});

void test('agent maxInputBytes rejects the exact step attempt while omission is unlimited', async () => {
    let calls = 0;
    const adapter: WorkflowEngineAgentAdapter = {
        execute: (input) => {
            calls += 1;
            assertAgentAttemptContext(input);
            return Promise.resolve({output: {value: 'ok'}, continuation: {kind: 'none'}});
        },
    };
    const limited = agentExecutionLimitFixture({maxInputBytes: 24}, 'x'.repeat(64));
    await assert.rejects(
        agentLimitExecutor(adapter).executeAgentStep(
            limited.definition,
            limited.definition.name,
            limited.node,
            limited.attempt,
            limited.step,
            limited.expressionScope,
            limited.context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.agent_input_limit_exhausted'
            && error.stepId === limited.node.id,
    );
    assert.equal(calls, 0);

    const unlimited = agentExecutionLimitFixture(undefined, 'x'.repeat(64));
    const result = await agentLimitExecutor(adapter).executeAgentStep(
        unlimited.definition,
        unlimited.definition.name,
        unlimited.node,
        unlimited.attempt,
        unlimited.step,
        unlimited.expressionScope,
        unlimited.context,
    );
    assertWorkflowJsonEqual(result, {
        output: {value: 'ok'},
        sessionRef: null,
        selectedTargetStepId: null,
    });
    assert.equal(calls, 1);
});

void test('agent step resolves exact read-only dynamic mounts before adapter execution', async () => {
    const fixture = agentExecutionLimitFixture();
    const mount = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'scm-planning-primary',
        owner: {kind: 'workflow', id: 'root-run'},
        target: '/workspace/repositories/primary',
        access: 'readOnly',
    };
    const step = {...fixture.step, mounts: '${inputs.mounts}'};
    let calls = 0;
    const adapter: WorkflowEngineAgentAdapter = {
        execute(input) {
            calls += 1;
            assert.deepEqual(input.runtimeMounts, [mount]);
            return Promise.resolve({output: {value: 'ok'}, continuation: {kind: 'none'}});
        },
    };
    const evaluate = (source: string): Promise<unknown> => {
        if (source === '${inputs.mounts}') return Promise.resolve([mount]);
        if (source === '${inputs.payload}') return Promise.resolve(fixture.expressionScope.inputs.payload);
        return Promise.reject(new Error(`Unexpected expression ${source}`));
    };
    await agentLimitExecutor(adapter).executeAgentStep(
        fixture.definition,
        fixture.definition.name,
        fixture.node,
        fixture.attempt,
        step,
        fixture.expressionScope,
        fixture.context,
        undefined,
        evaluate,
    );
    assert.equal(calls, 1);

    await assert.rejects(
        agentLimitExecutor(adapter).executeAgentStep(
            fixture.definition,
            fixture.definition.name,
            fixture.node,
            fixture.attempt,
            step,
            fixture.expressionScope,
            fixture.context,
            undefined,
            (source) => source === '${inputs.mounts}'
                ? Promise.resolve([{...mount, access: 'execute'}])
                : evaluate(source),
        ),
        /Invalid option: expected one of.*readOnly.*readWrite/u,
    );
    assert.equal(calls, 1);
});

void test('agent step validates explicit memory delivery before forwarding the artifact to the adapter', async () => {
    const fixture = agentExecutionLimitFixture();
    const artifact = {text:'kept text',references:[{entity:'Note',id:'kept'}]};
    const step = {...fixture.step,memoryDelivery:'${inputs.memoryDelivery}'};
    let calls = 0;
    const adapter: WorkflowEngineAgentAdapter = {execute(input) {
        calls += 1;
        assert.deepEqual(input.memoryDelivery,[artifact]);
        return Promise.resolve({output:{value:'ok'},continuation:{kind:'none'}});
    }};
    const invoke = (delivery:unknown) => agentLimitExecutor(adapter).executeAgentStep(fixture.definition,fixture.definition.name,
        fixture.node,fixture.attempt,step,fixture.expressionScope,fixture.context,undefined,
        (source) => Promise.resolve(source==='${inputs.memoryDelivery}' ? delivery : fixture.expressionScope.inputs.payload));
    await invoke([artifact]);
    assert.equal(calls,1);
    await assert.rejects(invoke([{text:'invalid',references:[{entity:'Note'}]}]),/id/u);
    assert.equal(calls,1);
});

void test('agent maxStructuredOutputBytes rejects the exact step attempt while omission is unlimited', async () => {
    const adapter: WorkflowEngineAgentAdapter = {
        execute: (input) => {
            assertAgentAttemptContext(input);
            return Promise.resolve({
                output: {value: 'x'.repeat(64)},
                continuation: {kind: 'none'},
            });
        },
    };
    const limited = agentExecutionLimitFixture({maxStructuredOutputBytes: 24});
    await assert.rejects(
        agentLimitExecutor(adapter).executeAgentStep(
            limited.definition,
            limited.definition.name,
            limited.node,
            limited.attempt,
            limited.step,
            limited.expressionScope,
            limited.context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.agent_output_limit_exhausted'
            && error.stepId === limited.node.id,
    );

    const unlimited = agentExecutionLimitFixture();
    const result = await agentLimitExecutor(adapter).executeAgentStep(
        unlimited.definition,
        unlimited.definition.name,
        unlimited.node,
        unlimited.attempt,
        unlimited.step,
        unlimited.expressionScope,
        unlimited.context,
    );
    assertWorkflowJsonEqual(result, {
        output: {value: 'x'.repeat(64)},
        sessionRef: null,
        selectedTargetStepId: null,
    });
});

void test('structured-output retry branches from the original source, never the failed child', async () => {
    const session = {
        strategy: 'fork',
        policy: 'required',
        bindTo: '${inputs.binding}',
        from: '${inputs.sessionRef}',
    } satisfies WorkflowSession;
    const fixture = agentExecutionLimitFixture(undefined, 'ok', session);
    const expressionScope = {
        inputs: {
            payload: 'ok',
            binding: {repository: 'sprout'},
            sessionRef: 'checkpoint-parent',
        },
        context: {},
        steps: {},
    };
    const readCalls: Array<Parameters<WorkflowSessionCheckpointService['read']>[0]> = [];
    const createCalls: Array<Parameters<WorkflowSessionCheckpointService['create']>[0]> = [];
    const sessions: Pick<
        WorkflowSessionCheckpointService,
        'create' | 'read'
    > = {
        async read(input) {
            readCalls.push(input);
            assert.equal(input.checkpointId, 'checkpoint-parent');
            return {
                checkpointId: 'checkpoint-parent',
                continuationId: 'continuation-parent',
            } as Awaited<ReturnType<WorkflowSessionCheckpointService['read']>>;
        },
        async create(input) {
            createCalls.push(input);
            return {
                checkpointId: 'checkpoint-retry',
            } as Awaited<ReturnType<WorkflowSessionCheckpointService['create']>>;
        },
    };
    const adapterInputs: WorkflowEngineAgentAdapterInput[] = [];
    const adapter: WorkflowEngineAgentAdapter = {
        execute(input) {
            adapterInputs.push(input);
            return Promise.resolve(adapterInputs.length === 1
                ? {
                    output: {unexpected: true},
                    continuation: {
                        kind: 'branched',
                        sourceContinuationId: 'continuation-parent',
                        continuationId: 'continuation-failed-child',
                    },
                }
                : {
                    output: {value: 'valid'},
                    continuation: {
                        kind: 'branched',
                        sourceContinuationId: 'continuation-parent',
                        continuationId: 'continuation-retry-child',
                    },
                });
        },
    };
    const executor = agentLimitExecutor(
        adapter,
        observedToolBudget().hooks,
        sessions,
    );
    const context = {
        ...fixture.context,
        sessionLaunchExecutableDigest: DIGEST_B,
    };
    const evaluateExpression = (source: string): Promise<unknown> => {
        if (source === '${inputs.payload}') return Promise.resolve(expressionScope.inputs.payload);
        if (source === '${inputs.binding}') return Promise.resolve(expressionScope.inputs.binding);
        if (source === '${inputs.sessionRef}') {
            return Promise.resolve(expressionScope.inputs.sessionRef);
        }
        throw new Error(`Unexpected workflow expression: ${source}`);
    };

    await assert.rejects(
        executor.executeAgentStep(
            fixture.definition,
            fixture.definition.name,
            fixture.node,
            {id: 42, attempt: 1},
            fixture.step,
            expressionScope,
            context,
            undefined,
            evaluateExpression,
        ),
        (error: unknown) => error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.output_validation_failed',
    );
    assert.equal(createCalls.length, 0);

    const retried = await executor.executeAgentStep(
        fixture.definition,
        fixture.definition.name,
        fixture.node,
        {id: 43, attempt: 2},
        fixture.step,
        expressionScope,
        context,
        undefined,
        evaluateExpression,
    );

    assertWorkflowJsonEqual(retried, {
        output: {value: 'valid'},
        sessionRef: 'checkpoint-retry',
        selectedTargetStepId: null,
    });
    assert.deepEqual(
        adapterInputs.map(({continuation}) => continuation),
        [
            {
                kind: 'branch',
                sourceContinuationId: 'continuation-parent',
                policy: 'required',
            },
            {
                kind: 'branch',
                sourceContinuationId: 'continuation-parent',
                policy: 'required',
            },
        ],
    );
    assert.equal(readCalls.length, 2);
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0]?.parentCheckpointId, 'checkpoint-parent');
    assert.equal(createCalls[0]?.continuationId, 'continuation-retry-child');
    assert.notEqual(createCalls[0]?.continuationId, 'continuation-failed-child');
});

void test('agent maxMcpToolCalls caps observed reservations while omission is unlimited', async () => {
    const adapter: WorkflowEngineAgentAdapter = {
        async execute(input) {
            assertAgentAttemptContext(input);
            await input.toolBudget.reserve({toolName: 'test_tool', input: {sequence: 1}});
            await input.toolBudget.reserve({toolName: 'test_tool', input: {sequence: 2}});
            return {output: {value: 'ok'}, continuation: {kind: 'none'}};
        },
    };
    const limitedBudget = observedToolBudget();
    const limited = agentExecutionLimitFixture({maxMcpToolCalls: 1});
    await assert.rejects(
        agentLimitExecutor(adapter, limitedBudget.hooks).executeAgentStep(
            limited.definition,
            limited.definition.name,
            limited.node,
            limited.attempt,
            limited.step,
            limited.expressionScope,
            limited.context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.agent_tool_limit_exhausted'
            && error.stepId === limited.node.id,
    );
    assert.equal(limitedBudget.reservations(), 1);

    const unlimitedBudget = observedToolBudget();
    const unlimited = agentExecutionLimitFixture();
    const result = await agentLimitExecutor(adapter, unlimitedBudget.hooks).executeAgentStep(
        unlimited.definition,
        unlimited.definition.name,
        unlimited.node,
        unlimited.attempt,
        unlimited.step,
        unlimited.expressionScope,
        unlimited.context,
    );
    assertWorkflowJsonEqual(result, {
        output: {value: 'ok'},
        sessionRef: null,
        selectedTargetStepId: null,
    });
    assert.equal(unlimitedBudget.reservations(), 2);
});

void test('agent maxMcpToolCalls survives a crash and fences the same persisted attempt', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentExecutionLimitFixture({maxMcpToolCalls: 1});
        fixture.context.acquired.run = run;
        fixture.context.acquired.lease = {
            executionEpoch: run.executionEpoch,
            leaseToken: run.leaseToken,
        };
        const repository = dataSource.getRepository(WorkflowStepStateEntity);
        const started = await repository.save(repository.create({
            workflowRunId: run.id,
            workflowName: fixture.definition.name,
            stepId: fixture.node.id,
            stepType: fixture.node.kind,
            attempt: 1,
            status: 'started',
            executionEpoch: run.executionEpoch,
            leaseToken: run.leaseToken,
            waitRequestId: null,
            subjectDigest: null,
            executionPhase: 'source',
            idempotencyKey: DIGEST_A,
            outputJson: null,
            metadataJson: stableJson({usage: emptyUsage(), reservations: []}),
            error: null,
            durationMs: null,
            startedAt: new Date(),
            finishedAt: null,
        }));
        fixture.attempt.id = started.id;
        fixture.attempt.attempt = started.attempt;
        const observed = observedToolBudget();
        const executor = (adapter: WorkflowEngineAgentAdapter) =>
            new WorkflowEngineExecutorService(
                dataSource,
                new WorkflowResultOutboxService(dataSource),
                {} as ModuleRef,
                {} as WorkflowRunRelationService,
                {} as AppConfig,
                agentLimitBudgetHooks(observed.hooks),
                undefined,
                adapter,
            ) as unknown as PrivateExecutor;
        const crashed = executor({
            async execute(input) {
                await input.toolBudget.reserve({
                    toolName: 'test_tool',
                    input: {sequence: 1},
                });
                throw new Error('simulated worker crash');
            },
        });
        await assert.rejects(
            crashed.executeAgentStep(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.attempt,
                fixture.step,
                fixture.expressionScope,
                fixture.context,
            ),
            /simulated worker crash/u,
        );
        assert.equal(observed.reservations(), 1);
        const afterCrash = await repository.findOneByOrFail({id: started.id});
        assert.equal(
            (JSON.parse(afterCrash.metadataJson ?? '{}') as {
                agentMcpToolCalls?: number;
            }).agentMcpToolCalls,
            1,
        );

        const restarted = executor({
            async execute(input) {
                await input.toolBudget.reserve({
                    toolName: 'test_tool',
                    input: {sequence: 2},
                });
                return {output: {value: 'unexpected'}, continuation: {kind: 'none'}};
            },
        });
        await assert.rejects(
            restarted.executeAgentStep(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.attempt,
                fixture.step,
                fixture.expressionScope,
                fixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.agent_tool_limit_exhausted'
                && error.stepId === fixture.node.id,
        );
        assert.equal(observed.reservations(), 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('agent maxWallClockMs caps the exact step attempt while omission is unlimited', async () => {
    const adapter: WorkflowEngineAgentAdapter = {
        async execute(input) {
            assertAgentAttemptContext(input);
            await new Promise<void>((resolve) => setTimeout(resolve, 30));
            return {output: {value: 'ok'}, continuation: {kind: 'none'}};
        },
    };
    const limited = agentExecutionLimitFixture({maxWallClockMs: 10});
    await assert.rejects(
        agentLimitExecutor(adapter).executeAgentStep(
            limited.definition,
            limited.definition.name,
            limited.node,
            limited.attempt,
            limited.step,
            limited.expressionScope,
            limited.context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.wall_clock_exhausted',
    );

    const unlimited = agentExecutionLimitFixture();
    const result = await agentLimitExecutor(adapter).executeAgentStep(
        unlimited.definition,
        unlimited.definition.name,
        unlimited.node,
        unlimited.attempt,
        unlimited.step,
        unlimited.expressionScope,
        unlimited.context,
    );
    assertWorkflowJsonEqual(result, {
        output: {value: 'ok'},
        sessionRef: null,
        selectedTargetStepId: null,
    });
});

void test('agent maxWallClockMs also covers output validation and session persistence', async () => {
    const adapter: WorkflowEngineAgentAdapter = {
        execute: (input) => {
            assertAgentAttemptContext(input);
            return Promise.resolve({output: {value: 'ok'}, continuation: {kind: 'none'}});
        },
    };
    const fixture = agentExecutionLimitFixture({maxWallClockMs: 10});
    const executor = agentLimitExecutor(adapter);
    executor.persistAgentSession = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        return null;
    };

    await assert.rejects(
        executor.executeAgentStep(
            fixture.definition,
            fixture.definition.name,
            fixture.node,
            fixture.attempt,
            fixture.step,
            fixture.expressionScope,
            fixture.context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.wall_clock_exhausted',
    );
});

void test('agent maxAttempts=2 remains a durable cap across a worker restart', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const firstFixture = agentRetryFixture(run, 2);
        const firstExecutor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            firstExecutor,
            new WorkflowEngineExecutionError(
                'Structured output did not match the contract.',
                'workflow.output_validation_failed',
                'validation',
                'review',
            ),
        );
        const persistFailure = firstExecutor.failAttempt.bind(firstExecutor);
        firstExecutor.failAttempt = async (
            context,
            attempt,
            error,
            stepId,
            retryFailure,
        ) => {
            await persistFailure(
                context,
                attempt,
                error,
                stepId,
                retryFailure,
            );
            throw new WorkflowEngineFenceError('Simulated worker restart.');
        };

        await assert.rejects(
            firstExecutor.executeNodeWithRetries(
                firstFixture.definition,
                firstFixture.definition.name,
                firstFixture.node,
                firstFixture.scope,
                new Map(),
                firstFixture.context,
            ),
            WorkflowEngineFenceError,
        );

        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun, 2);
        const restartedExecutor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            restartedExecutor,
            new WorkflowEngineExecutionError(
                'Structured output still does not match the contract.',
                'workflow.output_validation_failed',
                'validation',
                'review',
            ),
        );
        await assert.rejects(
            restartedExecutor.executeNodeWithRetries(
                restartedFixture.definition,
                restartedFixture.definition.name,
                restartedFixture.node,
                restartedFixture.scope,
                new Map(),
                restartedFixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.step_retries_exhausted',
        );

        const attempts = await dataSource.getRepository(WorkflowStepStateEntity).find({
            where: {
                workflowRunId: run.id,
                workflowName: firstFixture.definition.name,
                stepId: firstFixture.node.id,
            },
            order: {attempt: 'ASC'},
        });
        assert.deepEqual(
            attempts.map(({attempt, status, executionEpoch}) => ({
                attempt,
                status,
                executionEpoch,
            })),
            [
                {attempt: 1, status: 'failed', executionEpoch: 1},
                {attempt: 2, status: 'failed', executionEpoch: 2},
            ],
        );

        const postCrashExecutor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            postCrashExecutor,
            new Error('A capped attempt must not execute after restart.'),
        );
        await assert.rejects(
            postCrashExecutor.executeNodeWithRetries(
                restartedFixture.definition,
                restartedFixture.definition.name,
                restartedFixture.node,
                restartedFixture.scope,
                new Map(),
                restartedFixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.step_retries_exhausted',
        );
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: firstFixture.definition.name,
                stepId: firstFixture.node.id,
            }),
            2,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('agent maxAttempts omitted permits a later durable structured-output attempt', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const firstFixture = agentRetryFixture(run);
        const firstExecutor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            firstExecutor,
            new WorkflowEngineExecutionError(
                'First structured output is invalid.',
                'workflow.output_validation_failed',
                'validation',
                'review',
            ),
        );
        const persistFailure = firstExecutor.failAttempt.bind(firstExecutor);
        firstExecutor.failAttempt = async (
            context,
            attempt,
            error,
            stepId,
            retryFailure,
        ) => {
            await persistFailure(
                context,
                attempt,
                error,
                stepId,
                retryFailure,
            );
            throw new WorkflowEngineFenceError('Simulated worker restart.');
        };
        await assert.rejects(
            firstExecutor.executeNodeWithRetries(
                firstFixture.definition,
                firstFixture.definition.name,
                firstFixture.node,
                firstFixture.scope,
                new Map(),
                firstFixture.context,
            ),
            WorkflowEngineFenceError,
        );

        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun);
        const restartedExecutor = retryExecutor(dataSource);
        installSuccessfulRetryExecutionStubs(restartedExecutor);
        const value = await restartedExecutor.executeNodeWithRetries(
            restartedFixture.definition,
            restartedFixture.definition.name,
            restartedFixture.node,
            restartedFixture.scope,
            new Map(),
            restartedFixture.context,
        );
        const attempts = await dataSource.getRepository(WorkflowStepStateEntity).find({
            where: {
                workflowRunId: run.id,
                workflowName: firstFixture.definition.name,
                stepId: firstFixture.node.id,
            },
            order: {attempt: 'ASC'},
        });
        assert.deepEqual(value, {
            output: {status: 'valid'},
            sessionRef: null,
            selectedTargetStepId: null,
            runtime: {finishedAt: attempts[1]?.finishedAt?.toISOString()},
        });
        assert.deepEqual(
            attempts.map(({attempt, status}) => ({attempt, status})),
            [
                {attempt: 1, status: 'failed'},
                {attempt: 2, status: 'completed'},
            ],
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('agent retry loop does not replay an unclassified execution error', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        const executor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            executor,
            new Error('Adapter failed after an unknown operation.'),
        );
        const persistFailure = executor.failAttempt.bind(executor);
        executor.failAttempt = async (
            context,
            attempt,
            error,
            stepId,
            retryFailure,
        ) => {
            await persistFailure(
                context,
                attempt,
                error,
                stepId,
                retryFailure,
            );
            throw new WorkflowEngineFenceError('Simulated worker restart.');
        };

        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            WorkflowEngineFenceError,
        );
        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun, 2);
        const restartedExecutor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            restartedExecutor,
            new Error('A terminal failure must not execute after restart.'),
        );
        await assert.rejects(
            restartedExecutor.executeNodeWithRetries(
                restartedFixture.definition,
                restartedFixture.definition.name,
                restartedFixture.node,
                restartedFixture.scope,
                new Map(),
                restartedFixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.execution_failed'
                && /unknown operation/u.test(error.message),
        );
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            }),
            1,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('post-dispatch continuation uncertainty requires recovery without redispatch', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        let adapterCalls = 0;
        const executor = retryExecutor(dataSource);
        executor.resolveAggregateStepInput = () => ({});
        executor.reserveAggregateUsage = () => Promise.resolve();
        executor.executeStep = () => {
            adapterCalls += 1;
            return Promise.reject(
                new ContinuationOutcomeUncertainError('snapshot_persistence'),
            );
        };

        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            (error: unknown) => error instanceof Error
                && error.name === 'WorkflowEngineRecoverySignal'
                && error.message === 'The continuation outcome is uncertain after model dispatch.',
        );
        assert.equal(adapterCalls, 1);

        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun, 2);
        const restartedExecutor = retryExecutor(dataSource);
        restartedExecutor.resolveAggregateStepInput = () => ({});
        restartedExecutor.reserveAggregateUsage = () => Promise.resolve();
        restartedExecutor.executeStep = () => {
            adapterCalls += 1;
            return Promise.reject(new Error('Restart must not redispatch the agent.'));
        };
        await assert.rejects(
            restartedExecutor.executeNodeWithRetries(
                restartedFixture.definition,
                restartedFixture.definition.name,
                restartedFixture.node,
                restartedFixture.scope,
                new Map(),
                restartedFixture.context,
            ),
            (error: unknown) => error instanceof Error
                && error.name === 'WorkflowEngineRecoverySignal',
        );
        assert.equal(adapterCalls, 1);
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            }),
            1,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('restart maps an unfinished durable agent attempt to recovery without replay', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        const executor = retryExecutor(dataSource);
        let adapterCalls = 0;
        executor.resolveAggregateStepInput = () => ({});
        executor.reserveAggregateUsage = () => Promise.resolve();
        executor.executeStep = () => {
            adapterCalls += 1;
            return Promise.reject(
                new WorkflowEngineFenceError('Worker stopped after starting the agent call.'),
            );
        };
        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            WorkflowEngineFenceError,
        );

        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun, 2);
        const restartedExecutor = retryExecutor(dataSource);
        restartedExecutor.resolveAggregateStepInput = () => ({});
        restartedExecutor.reserveAggregateUsage = () => Promise.resolve();
        restartedExecutor.executeStep = () => {
            adapterCalls += 1;
            return Promise.resolve({
                output: {status: 'unexpected'},
                sessionRef: null,
                selectedTargetStepId: null,
            });
        };
        await assert.rejects(
            restartedExecutor.executeNodeWithRetries(
                restartedFixture.definition,
                restartedFixture.definition.name,
                restartedFixture.node,
                restartedFixture.scope,
                new Map(),
                restartedFixture.context,
            ),
            (error: unknown) => error instanceof Error
                && error.name === 'WorkflowEngineRecoverySignal'
                && /unfinished durable attempt/u.test(error.message),
        );
        assert.equal(adapterCalls, 1);
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            }),
            1,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('durable structured-output retry preserves and honors its backoff after restart', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        fixture.context.snapshot.runtimePolicy.retry.initialBackoffMs = 5_000;
        fixture.context.snapshot.runtimePolicy.retry.maxBackoffMs = 5_000;
        const executor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            executor,
            new WorkflowEngineExecutionError(
                'Structured output is invalid.',
                'workflow.output_validation_failed',
                'validation',
                fixture.node.id,
            ),
        );
        const persistFailure = executor.failAttempt.bind(executor);
        executor.failAttempt = async (
            context,
            attempt,
            error,
            stepId,
            retryFailure,
        ) => {
            await persistFailure(context, attempt, error, stepId, retryFailure);
            throw new WorkflowEngineFenceError('Simulated worker restart.');
        };
        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            WorkflowEngineFenceError,
        );

        const failedAttempt = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
                attempt: 1,
            });
        const metadata = JSON.parse(failedAttempt.metadataJson) as {
            retryFailure?: {
                disposition?: string;
                retryNotBefore?: string | null;
            };
        };
        assert.equal(metadata.retryFailure?.disposition, 'retryable');
        assert.equal(typeof metadata.retryFailure?.retryNotBefore, 'string');
        assert.ok(
            Date.parse(metadata.retryFailure?.retryNotBefore ?? '') > Date.now(),
        );

        const restartedRun = await advanceExecutionEpoch(dataSource, run.id);
        const restartedFixture = agentRetryFixture(restartedRun, 2);
        const abort = new AbortController();
        restartedFixture.context.signal = abort.signal;
        const restartedExecutor = retryExecutor(dataSource);
        installSuccessfulRetryExecutionStubs(restartedExecutor);
        const timer = setTimeout(() => abort.abort(), 20);
        try {
            await assert.rejects(
                restartedExecutor.executeNodeWithRetries(
                    restartedFixture.definition,
                    restartedFixture.definition.name,
                    restartedFixture.node,
                    restartedFixture.scope,
                    new Map(),
                    restartedFixture.context,
                ),
                (error: unknown) =>
                    error instanceof DOMException && error.name === 'AbortError',
            );
        } finally {
            clearTimeout(timer);
        }
        assert.equal(
            await dataSource.getRepository(WorkflowStepStateEntity).countBy({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
            }),
            1,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('budget failures persist a terminal retry disposition', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = agentRetryFixture(run, 2);
        const executor = retryExecutor(dataSource);
        installRetryExecutionStubs(
            executor,
            new WorkflowEngineExecutionError(
                'Workflow budget is exhausted.',
                'workflow.budget_exhausted',
                'budget',
                fixture.node.id,
            ),
        );
        await assert.rejects(
            executor.executeNodeWithRetries(
                fixture.definition,
                fixture.definition.name,
                fixture.node,
                fixture.scope,
                new Map(),
                fixture.context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.budget_exhausted',
        );

        const failedAttempt = await dataSource.getRepository(WorkflowStepStateEntity)
            .findOneByOrFail({
                workflowRunId: run.id,
                workflowName: fixture.definition.name,
                stepId: fixture.node.id,
                attempt: 1,
            });
        const metadata = JSON.parse(failedAttempt.metadataJson) as {
            retryFailure?: {disposition?: string};
        };
        assert.equal(metadata.retryFailure?.disposition, 'terminal');
    } finally {
        await dataSource.destroy();
    }
});

void test('mid-forEach budget exhaustion completes with a durable non-null partial output', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const step = await saveStartedForEach(dataSource, run.id);
        const outbox = new WorkflowResultOutboxService(dataSource);
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            outbox,
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        ) as unknown as PrivateExecutor;
        const {context, root, child, node} = runtimeFixture(run);

        await executor.persistForEachCheckpoint(
            context,
            {id: step.id, attempt: step.attempt},
            node,
            child,
            [
                {key: 'first', index: 0},
                {key: 'second', index: 1},
            ],
            [{key: 'first', index: 0, output: {value: 'complete'}}],
        );
        const finishedAt = new Date();
        await dataSource.getRepository(WorkflowStepStateEntity).update(
            {id: step.id, status: 'started'},
            {
                status: 'failed',
                error: 'Aggregate workflow budget is exhausted.',
                durationMs: 1,
                finishedAt,
            },
        );

        const partial = await executor.tryResolveDeclaredPartial(context);
        assertWorkflowJsonEqual(partial, {
            outcome: 'partial',
            completed: [{key: 'first', output: {value: 'complete'}}],
            missing: ['second'],
        });
        const envelope = await executor.finalizeCompleted(context, partial);

        assert.equal(envelope.status, 'completed');
        assert.notEqual(envelope.output, null);
        const persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(persisted.status, 'completed');
        assertWorkflowJsonEqual(
            JSON.parse(persisted.outputsJson ?? 'null'),
            partial,
        );
        assert.equal(persisted.error, null);
        assert.equal(persisted.completionSequence, 1);
        assert.equal(
            await dataSource.getRepository(WorkflowResultOutboxEntity).countBy({
                workflowRunId: run.id,
                completionSequence: 1,
            }),
            1,
        );
        assert.equal(root.graph.partialOutcome.literal, 'partial');
    } finally {
        await dataSource.destroy();
    }
});

void test('a root workflow may complete with null when its output contract is nullable', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        run.workflowName = 'nullable-root';
        await dataSource.getRepository(WorkflowRunEntity).save(run);
        await saveActiveBudget(dataSource, run.id);
        const outputContractId = 'sprout://contracts/nullable-root-output';
        const outputSchema = {type: 'null'};
        const graph = {
            name: run.workflowName,
            graphDigest: DIGEST_B,
            outputSchema: outputContractId,
        };
        const definition = {
            name: run.workflowName,
            graphDigest: graph.graphDigest,
            graph,
            outputSchema,
        };
        const context = {
            acquired: {
                run,
                lease: {
                    runId: run.id,
                    workerId: run.leaseOwnerId,
                    executionEpoch: run.executionEpoch,
                    leaseToken: run.leaseToken,
                    leaseExpiresAt: run.lockExpiresAt,
                },
            },
            snapshot: {
                catalogSnapshotHash: DIGEST_A,
                graph,
                definitions: [definition],
                resultDelivery: 'none',
            },
            definitions: new Map([[definition.name, definition]]),
            contracts: {[outputContractId]: outputSchema},
            contractBundles: new Map(),
            zodRegistry: createTestZodRegistry([{
                contractId: outputContractId,
                schemaDigest: stableSha256(outputSchema),
                schema: z.null(),
            }]),
            connectionBindings: {},
            userId: 'user-1',
            teamId: null,
            signal: new AbortController().signal,
            budget: {},
        };
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        ) as unknown as PrivateExecutor;

        const envelope = await executor.finalizeCompleted(context, null);

        assert.equal(envelope.status, 'completed');
        assert.equal(envelope.output, null);
        const persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(persisted.status, 'completed');
        assert.equal(persisted.outputsJson, 'null');
        assert.equal(
            (JSON.parse(persisted.resultEnvelopeJson) as {output: unknown}).output,
            null,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('terminal child completion atomically attests its relation, resumes the parent, and queues delivery', async () => {
    const dataSource = await createDataSource();
    try {
        const child = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, child.id);
        const runs = dataSource.getRepository(WorkflowRunEntity);
        const parent = await runs.save(runs.create({
            ...child,
            id: 'parent-terminal-run',
            workflowName: 'parent-workflow',
            status: 'waiting',
            executionEpoch: 5,
            leaseOwnerId: 'parent-worker',
            leaseToken: 'parent-lease',
            resumeRequestedAt: null,
            completionSequence: 0,
            lockExpiresAt: new Date(Date.now() + 60_000),
        }));
        await saveActiveBudget(dataSource, parent.id);
        const relation = await dataSource.getRepository(WorkflowRunRelationEntity).save({
            id: 'parent-child-terminal-relation',
            parentWorkflowRunId: parent.id,
            childWorkflowRunId: child.id,
            catalogSnapshotId: child.catalogSnapshotId,
            stepId: 'child',
            itemKey: null,
            parentExecutionEpoch: parent.executionEpoch,
            childExecutionEpoch: child.executionEpoch,
            status: 'active',
            cancellationRequestedAt: null,
            cancellationRequestDigest: null,
            terminalStatus: null,
            terminalCompletionSequence: null,
            terminalResultDigest: null,
            terminalAt: null,
        });
        const {context} = runtimeFixture(child);
        const failingOutbox = {
            enqueueWithManager: () => Promise.reject(new Error('injected outbox failure')),
        } as unknown as WorkflowResultOutboxService;
        const failingExecutor = new WorkflowEngineExecutorService(
            dataSource,
            failingOutbox,
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        ) as unknown as PrivateExecutor;

        const output = {outcome: 'partial', completed: [], missing: []};
        await assert.rejects(
            failingExecutor.finalizeCompleted(context, output),
            /injected outbox failure/u,
        );
        assert.equal((await runs.findOneByOrFail({id: child.id})).status, 'running');
        assert.equal(
            (await dataSource.getRepository(WorkflowRunRelationEntity)
                .findOneByOrFail({id: relation.id})).status,
            'active',
        );
        assert.equal((await runs.findOneByOrFail({id: parent.id})).resumeRequestedAt, null);
        assert.equal(await dataSource.getRepository(WorkflowResultOutboxEntity).count(), 0);

        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        ) as unknown as PrivateExecutor;
        const envelope = await executor.finalizeCompleted(context, output);
        const persistedChild = await runs.findOneByOrFail({id: child.id});
        const persistedRelation = await dataSource.getRepository(WorkflowRunRelationEntity)
            .findOneByOrFail({id: relation.id});
        const resumedParent = await runs.findOneByOrFail({id: parent.id});

        assert.equal(persistedChild.status, 'completed');
        assert.equal(persistedRelation.status, 'completed');
        assert.equal(persistedRelation.terminalStatus, 'completed');
        assert.equal(persistedRelation.terminalCompletionSequence, persistedChild.completionSequence);
        assert.equal(
            persistedRelation.terminalResultDigest,
            stableSha256(JSON.parse(persistedChild.resultEnvelopeJson)),
        );
        assert.notEqual(resumedParent.resumeRequestedAt, null);
        assert.equal(
            await dataSource.getRepository(WorkflowResultOutboxEntity).countBy({
                workflowRunId: child.id,
                completionSequence: persistedChild.completionSequence,
            }),
            1,
        );
        assert.equal(envelope.status, 'completed');
    } finally {
        await dataSource.destroy();
    }
});

void test('known pending action exceeding dependency wait terminates as failed timeout', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const prompt = {
            kind: 'action_set_pending',
            actionSetId: '11111111-1111-4111-8111-111111111111',
            pollAfterMs: 5_000,
        };
        const waiting = await saveExpiredWaitingStep(dataSource, run.id, prompt);
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        ) as unknown as PrivateExecutor;
        const {context} = runtimeFixture(run);
        const acquired = (context as {
            acquired: unknown;
        }).acquired;
        const snapshot = (context as {
            snapshot: Record<string, unknown>;
        }).snapshot;
        snapshot.runtimePolicy = {
            ...runtimePolicy(),
            dependencyWait: {
                ...runtimePolicy().dependencyWait,
                maxSuspendedMs: 1_000,
            },
        };

        const envelope = await executor.finalizeWaiting(
            acquired,
            snapshot,
            {
                stepId: 'publish',
                prompt,
                requireAttemptIdentity: () => ({
                    attemptId: waiting.id,
                    stateScope: 'partial-root',
                    subjectDigest: stableSha256(prompt),
                }),
            },
        );

        assert.equal(envelope.status, 'failed');
        assert.equal(envelope.output, null);
        assert.equal(envelope.error?.category, 'timeout');
        assert.equal(envelope.error?.code, 'workflow.dependency_wait_exhausted');
        const persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(persisted.status, 'failed');
        assert.equal(persisted.recoveryJson, null);
    } finally {
        await dataSource.destroy();
    }
});

void test('acquisition atomically persists the new running envelope and execution epoch', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        await saveActiveBudget(dataSource, run.id);
        const queuedEnvelope = {
            ...JSON.parse(run.resultEnvelopeJson) as Record<string, unknown>,
            status: 'queued',
            runtimeMetadata: {
                ...(JSON.parse(run.resultEnvelopeJson) as {
                    runtimeMetadata: Record<string, unknown>;
                }).runtimeMetadata,
                startedAt: null,
            },
        };
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {
                status: 'queued',
                leaseOwnerId: 'launcher',
                leaseToken: 'launch-token',
                startedAt: null,
                resultEnvelopeJson: stableJson(queuedEnvelope),
            },
        );
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: run.id},
            {
                activeSessionStartedAt: null,
                activeSessionToken: null,
            },
        );
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {
                async adoptChildExecutionEpochWithManager() {},
            } as unknown as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        );

        const acquired = await executor.acquireNext('worker-2', new Date());

        assert.notEqual(acquired, null);
        assert.equal(acquired?.run.status, 'running');
        assert.equal(acquired?.run.executionEpoch, 2);
        const envelope = JSON.parse(acquired?.run.resultEnvelopeJson ?? '{}') as {
            status?: string;
            runtimeMetadata?: {executionEpoch?: number; startedAt?: string | null};
        };
        assert.equal(envelope.status, 'running');
        assert.equal(envelope.runtimeMetadata?.executionEpoch, 2);
        assert.equal(typeof envelope.runtimeMetadata?.startedAt, 'string');
    } finally {
        await dataSource.destroy();
    }
});

void test('acquisition preserves dynamic workflow source metadata', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('mutation_free');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        const queuedEnvelope = {
            ...JSON.parse(run.resultEnvelopeJson) as Record<string, unknown>,
            status: 'queued',
            runtimeMetadata: {
                ...(JSON.parse(run.resultEnvelopeJson) as {
                    runtimeMetadata: Record<string, unknown>;
                }).runtimeMetadata,
                startedAt: null,
            },
        };
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {
                status: 'queued',
                leaseOwnerId: 'launcher',
                leaseToken: 'launch-token',
                startedAt: null,
                resultEnvelopeJson: stableJson(queuedEnvelope),
            },
        );
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: run.id},
            {
                activeSessionStartedAt: null,
                activeSessionToken: null,
            },
        );
        const executor = createDynamicApprovalExecutor(dataSource);

        const acquired = await executor.acquireNext('worker-dynamic', new Date());

        assert.notEqual(acquired, null);
        assert.equal(acquired?.run.workflowSource, 'dynamic');
        assert.equal(acquired?.run.workflowConfigId, null);
        assert.equal(
            acquired?.run.dynamicWorkflowDefinitionId,
            DYNAMIC_DEFINITION_ID,
        );
        assert.equal(
            acquired?.run.dynamicWorkflowDefinitionDigest,
            fixture.subject.definitionDigest,
        );
        assert.equal(
            acquired?.run.dynamicLaunchApprovalAttestationJson,
            stableJson(fixture.attestation),
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('mutation-free dynamic launch needs no top-level approval', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('mutation_free');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        let authorizationCalls = 0;
        const approvals = {
            authorize: () => {
                authorizationCalls += 1;
                throw new Error('mutation-free launch must not authorize');
            },
            consumeGrant: () => {
                throw new Error('mutation-free launch must not consume a grant');
            },
        } as unknown as ApprovalService;
        const executor = createDynamicApprovalExecutor(dataSource, approvals);

        const result = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        );

        assert.equal(result, null);
        assert.equal(authorizationCalls, 0);
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic launch fails closed when persisted admission digests drift from the subject', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('mutation_free');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {launchExecutableDigest: DIGEST_A},
        );
        const drifted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        const executor = createDynamicApprovalExecutor(dataSource);

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(drifted),
                fixture.snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_launch_approval_invalid'
                && error.category === 'validation',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('inherited none dynamic action uses its launch attestation without prompting', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_none');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        let authorizationCalls = 0;
        let modulePolicyChecks = 0;
        const approvals = {
            authorize: () => {
                authorizationCalls += 1;
                throw new Error('inherited none launch must not authorize');
            },
            consumeGrant: () => {
                throw new Error('inherited none launch must not consume a grant');
            },
        } as unknown as ApprovalService;
        const modulePolicies = {
            checkAccess: () => {
                modulePolicyChecks += 1;
                return {ok: true};
            },
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            approvals,
            modulePolicies,
        );

        const result = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        );

        assert.equal(result, null);
        assert.equal(authorizationCalls, 0);
        assert.ok(modulePolicyChecks >= 2);
    } finally {
        await dataSource.destroy();
    }
});

void test('inherited normal dynamic action persists one prompt then consumes the exact grant', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        const authorizationInputs: unknown[] = [];
        const consumptionInputs: unknown[] = [];
        let promptCreations = 0;
        let activeGrantId: string | null = null;
        const approvals = {
            authorize: async (input: unknown) => {
                authorizationInputs.push(input);
                if (activeGrantId === null) {
                    activeGrantId = 'grant-1';
                    promptCreations += 1;
                    const grantSubject = dynamicWorkflowLaunchApprovalGrantSubject(
                        fixture.subject,
                    );
                    await dataSource.getRepository(WaitRequestEntity).save(
                        dataSource.getRepository(WaitRequestEntity).create({
                            id: activeGrantId,
                            workflowRunId: fixture.subject.rootWorkflowRunId,
                            workflowName: fixture.subject.workflowName,
                            workflowSource: 'dynamic-v1',
                            stepId: null,
                            originKind: 'workflow',
                            subjectKind: grantSubject.kind,
                            subjectKey: grantSubject.key,
                            subjectDigest:
                                dynamicWorkflowLaunchApprovalGrantSubjectDigest(
                                    fixture.subject,
                                ),
                            executableDigest: fixture.subject.graphDigest,
                            inputDigest: fixture.subject.inputDigest,
                            capabilityDigest: fixture.subject.launchCapabilityDigest,
                            rootWorkflowRunId: fixture.subject.rootWorkflowRunId,
                            executionEpoch: 1,
                            stepPathJson: '[]',
                            agentRunId: null,
                            definitionRevision: fixture.subject.definitionDigest,
                            type: 'approval',
                            status: 'active',
                            promptJson: '{}',
                            resumeContractJson: '{}',
                            approvalLevel: fixture.subject.requiredApproval,
                            policyDigest: fixture.subject.policyDigest,
                            requesterConstraintsJson: null,
                            approverConstraintsJson: null,
                            deliveryReferenceJson: null,
                            expiresAt: null,
                            consumedAt: null,
                            consumedByIdempotencyKey: null,
                        }),
                    );
                }
                return {
                    authorized: false as const,
                    waitRequestId: activeGrantId,
                    reason: 'approval required',
                };
            },
            consumeGrant: (input: unknown) => {
                consumptionInputs.push(input);
                return Promise.resolve('consumed' as const);
            },
        } as unknown as ApprovalService;
        const modulePolicies = {
            checkAccess: () => ({ok: true}),
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            approvals,
            modulePolicies,
        );

        const waiting = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        );

        assert.deepEqual(
            waiting === null ? null : (waiting as {status?: string}).status,
            'waiting',
        );
        assert.equal(authorizationInputs.length, 2);
        assert.equal(promptCreations, 1);
        const approvalDisplay = authorizationInputs[0] as {
            display?: {
                actionName?: string;
                args?: {
                    workflowName?: string;
                    inheritedActionCount?: number;
                    inheritedActions?: unknown[];
                };
            };
        };
        assert.equal(approvalDisplay.display?.actionName, 'workflow.run.dynamic');
        assert.equal(
            approvalDisplay.display?.args?.workflowName,
            'Session dynamic workflow',
        );
        assert.equal(approvalDisplay.display?.args?.inheritedActionCount, 1);
        assert.deepEqual(approvalDisplay.display?.args?.inheritedActions, [{
            stepId: 'mutate',
            actionId: 'invoke',
            operation: 'fixture_write',
            effectiveFloor: 'normal',
        }]);
        const waitingRun = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(waitingRun.status, 'waiting');
        const pendingPrompt = JSON.parse(waitingRun.pendingPromptJson ?? 'null') as {
            kind: string;
            waitRequestId: string;
            workflowName: string;
            requiredApproval: string;
            definitionId: string;
            subjectDigest: string;
            suspendedAt?: string;
            deadlineAt?: string | null;
        };
        assert.deepEqual({
            kind: pendingPrompt.kind,
            waitRequestId: pendingPrompt.waitRequestId,
            workflowName: pendingPrompt.workflowName,
            requiredApproval: pendingPrompt.requiredApproval,
            definitionId: pendingPrompt.definitionId,
            subjectDigest: pendingPrompt.subjectDigest,
            suspendedAt: typeof pendingPrompt.suspendedAt,
            deadlineAt: typeof pendingPrompt.deadlineAt,
        }, {
            kind: 'dynamic_workflow_launch_approval',
            waitRequestId: 'grant-1',
            workflowName: fixture.graph.name,
            requiredApproval: 'normal',
            definitionId: DYNAMIC_DEFINITION_ID,
            subjectDigest: fixture.subject.subjectDigest,
            suspendedAt: 'string',
            deadlineAt: 'string',
        });
        const resumeAt = new Date();
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {resumeRequestedAt: resumeAt, lockExpiresAt: resumeAt},
        );
        const resumed = await executor.acquireById(
            run.id,
            'worker-2',
            new Date(resumeAt.getTime() + 1),
        );
        assert.notEqual(resumed, null);
        const result = await executor.ensureDynamicLaunchApproval(
            resumed,
            fixture.snapshot,
        );

        assert.equal(result, null);
        assert.equal(consumptionInputs.length, 1);
        assert.equal(
            (authorizationInputs[0] as {workflowSource?: string}).workflowSource,
            'dynamic-v1',
        );
        assert.equal(
            (consumptionInputs[0] as {grantId?: string}).grantId,
            'grant-1',
        );
        assert.equal(
            (consumptionInputs[0] as {idempotencyKey?: string}).idempotencyKey,
            `dynamic-launch:${fixture.subject.subjectDigest}`,
        );
        const persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
            JSON.parse(persisted.dynamicLaunchApprovalAttestationJson ?? 'null') as unknown,
        );
        assert.equal(attestation.authorization.outcome, 'grant_consumed');
        if (attestation.authorization.outcome !== 'grant_consumed') {
            assert.fail('expected the dynamic launch grant to be consumed');
        }
        assert.equal(attestation.authorization.grantId, 'grant-1');
        assert.equal(
            attestation.authorization.consumptionIdempotencyKey,
            `dynamic-launch:${fixture.subject.subjectDigest}`,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('catalog inherited actions reuse one launch approval grant', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal', {
            source: 'catalog-v1',
        });
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        let promptCreations = 0;
        let authorizationCalls = 0;
        let consumptionCalls = 0;
        const approvals = {
            authorize: async () => {
                authorizationCalls += 1;
                if (promptCreations === 0) {
                    promptCreations += 1;
                    await saveDynamicApprovalWait(dataSource, fixture.subject);
                }
                return {
                    authorized: false as const,
                    waitRequestId: 'grant-1',
                    reason: 'approval required',
                };
            },
            consumeGrant: () => {
                consumptionCalls += 1;
                return Promise.resolve('consumed' as const);
            },
        } as unknown as ApprovalService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            approvals,
            {checkAccess: () => ({ok: true})} as unknown as TeamModulePolicyService,
        );

        const waiting = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        );
        assert.equal((waiting as {status?: string} | null)?.status, 'waiting');
        assert.equal(promptCreations, 1);
        assert.equal(authorizationCalls, 2);
        let persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(persisted.dynamicLaunchApprovalAttestationJson, null);
        assert.equal(
            DynamicWorkflowLaunchApprovalAttestationSchema.parse(JSON.parse(
                persisted.catalogLaunchApprovalAttestationJson ?? 'null',
            ) as unknown).authorization.outcome,
            'grant_required',
        );

        const resumeAt = new Date();
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {resumeRequestedAt: resumeAt, lockExpiresAt: resumeAt},
        );
        const resumed = await executor.acquireById(
            run.id,
            'catalog-worker-2',
            new Date(resumeAt.getTime() + 1),
        );
        assert.notEqual(resumed, null);
        assert.equal(
            await executor.ensureDynamicLaunchApproval(resumed, fixture.snapshot),
            null,
        );
        assert.equal(consumptionCalls, 1);
        persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(
            DynamicWorkflowLaunchApprovalAttestationSchema.parse(JSON.parse(
                persisted.catalogLaunchApprovalAttestationJson ?? 'null',
            ) as unknown).authorization.outcome,
            'grant_consumed',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic launch fails closed when the current approval policy becomes stricter', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal', {
            requiresApproval: false,
            approvalPolicy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
            },
        });
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        let authorizationCalls = 0;
        const approvals = {
            authorize: () => {
                authorizationCalls += 1;
                throw new Error('tightened launch must fail before authorization');
            },
            consumeGrant: () => {
                throw new Error('tightened launch must not consume a grant');
            },
        } as unknown as ApprovalService;
        const modulePolicies = {
            checkAccess: () => ({ok: true}),
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            approvals,
            modulePolicies,
        );

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(run),
                fixture.snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_launch_policy_changed'
                && error.category === 'approval',
        );
        assert.equal(authorizationCalls, 0);
    } finally {
        await dataSource.destroy();
    }
});

void test('explicit normal dynamic action remains per-action and does not prompt at launch', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('explicit_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        let authorizationCalls = 0;
        const approvals = {
            authorize: () => {
                authorizationCalls += 1;
                throw new Error('explicit approval must remain at the action set');
            },
            consumeGrant: () => {
                throw new Error('explicit approval must not consume at launch');
            },
        } as unknown as ApprovalService;
        let bypassChecks = 0;
        const modulePolicies = {
            checkAccess: (input: unknown) => {
                if ((input as {approval?: {bypass?: boolean}}).approval?.bypass === true) {
                    bypassChecks += 1;
                    return {ok: false, message: 'approval bypass disabled'};
                }
                return {ok: true};
            },
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            approvals,
            modulePolicies,
        );

        const result = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        );

        assert.equal(result, null);
        assert.equal(fixture.resolution.requiredApproval, 'none');
        assert.equal(fixture.resolution.exactActionSets[0]?.approval, 'normal');
        assert.equal(authorizationCalls, 0);
        assert.ok(bypassChecks > 0);
    } finally {
        await dataSource.destroy();
    }
});

for (const [kind, level] of [
    ['inherited_normal', 'normal'],
    ['inherited_critical', 'critical'],
] as const) {
    void test(`inherited ${level} launch rejects a revoked module approval bypass`, async () => {
        const dataSource = await createDataSource();
        try {
            const fixture = createDynamicApprovalFixture(kind, {
                requiresApproval: false,
                approvalPolicy: {mode: 'full_auto', allowedModes: ['full_auto']},
            });
            const run = await saveDynamicApprovalRun(dataSource, fixture);
            const modulePolicies = {
                checkAccess: (input: unknown) =>
                    (input as {approval?: {bypass?: boolean}}).approval?.bypass === true
                        ? {ok: false, message: 'approval bypass disabled'}
                        : {ok: true},
            } as unknown as TeamModulePolicyService;
            const executor = createDynamicApprovalExecutor(
                dataSource,
                undefined,
                modulePolicies,
                {
                    appConfig: {
                        approvalPolicyMode: 'full_auto',
                        approvalPolicyAllowedModes: ['full_auto'],
                    },
                },
            );

            await assert.rejects(
                executor.ensureDynamicLaunchApproval(
                    acquiredDynamicRun(run),
                    fixture.snapshot,
                ),
                (error: unknown) =>
                    error instanceof WorkflowEngineExecutionError
                    && error.code === 'workflow.dynamic_launch_policy_changed'
                    && error.category === 'approval',
            );
        } finally {
            await dataSource.destroy();
        }
    });
}

void test('explicit dynamic action fails closed when its current module access is revoked', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('explicit_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        const modulePolicies = {
            checkAccess: (input: unknown) => {
                const request = input as {capability?: string; approval?: unknown};
                if (request.capability === 'fixture_write' && request.approval === undefined) {
                    return {ok: false, message: 'module capability disabled'};
                }
                return {ok: true};
            },
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            undefined,
            modulePolicies,
        );

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(run),
                fixture.snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_capability_denied'
                && error.category === 'approval',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('inherited not-required action fails when bypass is revoked after launch admission', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal', {
            requiresApproval: false,
            approvalPolicy: {mode: 'full_auto', allowedModes: ['full_auto']},
        });
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        let bypassRevoked = false;
        const modulePolicies = {
            checkAccess: (input: unknown) =>
                bypassRevoked
                && (input as {approval?: {bypass?: boolean}}).approval?.bypass === true
                    ? {ok: false, message: 'approval bypass disabled'}
                    : {ok: true},
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            undefined,
            modulePolicies,
            {
                appConfig: {
                    approvalPolicyMode: 'full_auto',
                    approvalPolicyAllowedModes: ['full_auto'],
                },
                actionSets: {} as WorkflowActionSetService,
            },
        );
        assert.equal(await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        ), null);
        bypassRevoked = true;
        const definition = (fixture.snapshot.definitions as readonly unknown[])[0];
        const node = fixture.graph.nodes[0];
        assert.ok(node?.kind === 'tool' && 'tool' in node.definition);
        assert.ok(node.definition.mutation);
        assert.ok(node.toolDescriptor);

        await assert.rejects(
            executor.executeStep(
                definition,
                fixture.graph.name,
                node,
                {id: 1, attempt: 1},
                {inputs: {}, context: {}},
                new Map(),
                {
                    acquired: acquiredDynamicRun(run),
                    snapshot: fixture.snapshot,
                    connectionBindings: {integrations: []},
                    zodRegistry: createTestZodRegistry([{
                        contractId: node.toolDescriptor.input.contractId,
                        schemaDigest: node.toolDescriptor.input.schemaDigest,
                        schema: z.object({status: z.string()}).strict(),
                    }]),
                    signal: new AbortController().signal,
                    budget: {
                        assertContext: () => undefined,
                        assertWallClock: () => undefined,
                        remainingWallClockMs: () => 10_000,
                        reserveOnce: () => false,
                    },
                },
                {kind: 'tool', data: {status: 'ready'}},
                async () => null,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_launch_policy_changed',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic read-only Tool fails closed after module revocation', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('read_only_tool');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        const modulePolicies = {
            checkAccess: (input: unknown) => {
                const request = input as {kind?: string; capability?: string};
                if (
                    request.kind === 'tool'
                    && request.capability === 'fixture_read'
                ) return {ok: false, message: 'Tool module disabled'};
                return {ok: true};
            },
        } as unknown as TeamModulePolicyService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            undefined,
            modulePolicies,
        );

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(run),
                fixture.snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_capability_denied',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic launch fails closed when its admitted host input validator is removed', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('input_validator');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        const inputValidators = {
            has: () => false,
            packageBinding: () => undefined,
        } as unknown as WorkflowInputValidatorRegistryService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            undefined,
            undefined,
            {inputValidators},
        );

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(run),
                fixture.snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_binding_unavailable'
                && error.category === 'availability',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic launch fails closed when an exact integration credential is revoked', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('mutation_free');
        const graph = {
            ...fixture.graph,
            integrations: {tracker: 'jira'},
        };
        const baseDefinition = (
            fixture.snapshot.definitions as readonly Readonly<Record<string, unknown>>[]
        )[0];
        assert.ok(baseDefinition);
        const snapshot = {
            ...fixture.snapshot,
            graph,
            definitions: [{
                ...baseDefinition,
                graph,
                integrationAliasRouting: {tracker: 'tracker'},
            }],
        };
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        const immutableBinding = {
            workflowAlias: 'tracker',
            provider: 'jira' as const,
            connectionId: 'connection-jira-1',
            connectionReference: {
                provider: 'jira' as const,
                scope: {kind: 'user' as const, id: 'user-1'},
                connectionRef: 'jira-ref-1',
            },
            packageBinding: {
                packageName: '@sprout/jira',
                packageVersion: '1.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'v1',
            },
            credentialRevision: '2026-07-28T08:00:00.000Z',
            credentialDigest: DIGEST_A,
            credentialOwnerUserId: 'user-1',
            audit: {source: 'user' as const, provider: 'jira' as const},
        };
        const binding = {
            ...immutableBinding,
            bindingRef: workflowIntegrationBindingRef(immutableBinding),
            authType: 'pat_bearer',
            accountId: null,
            scopes: null,
        };
        run.connectionBindingsJson = stableJson({selectors: {}, integrations: [binding]});
        await dataSource.getRepository(WorkflowRunEntity).save(run);
        let resolutionCalls = 0;
        const integrationCredentials = {
            resolveBoundCredential: () => {
                resolutionCalls += 1;
                return Promise.resolve(null);
            },
        } as unknown as IntegrationCredentialService;
        const executor = createDynamicApprovalExecutor(
            dataSource,
            undefined,
            undefined,
            {
                integrationCredentials,
                connectionBindings: {selectors: {}, integrations: [binding]},
            },
        );

        await assert.rejects(
            executor.ensureDynamicLaunchApproval(
                acquiredDynamicRun(run),
                snapshot,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_credential_revoked'
                && error.category === 'approval',
        );
        assert.equal(resolutionCalls, 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic credential revalidation requires every declared alias even for pruned Tools', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const fixture = createDynamicApprovalFixture('read_only_tool');
        const node = fixture.graph.nodes[0];
        assert.ok(node?.toolDescriptor);
        const toolNode = {
            ...node,
            toolDescriptor: {...node.toolDescriptor, integrationIds: ['jira']},
            definition: {
                ...node.definition,
                integrations: {jira: 'tracker'},
            },
        };
        const graph = {
            ...fixture.graph,
            nodes: [toolNode],
            integrations: {tracker: 'jira'},
        };
        const baseDefinition = (
            fixture.snapshot.definitions as readonly Readonly<Record<string, unknown>>[]
        )[0];
        assert.ok(baseDefinition);
        const snapshot = {
            ...fixture.snapshot,
            graph,
            definitions: [{
                ...baseDefinition,
                graph,
                integrationAliasRouting: {tracker: 'tracker'},
            }],
            reachability: {
                definitions: [{
                    workflowName: graph.name,
                    graphDigest: graph.graphDigest,
                    reachableStepIds: [],
                    dynamicStepIds: [],
                    prunedStepIds: [toolNode.id],
                    reachableChildWorkflowNames: [],
                    dynamicChildWorkflowNames: [],
                    prunedChildWorkflowNames: [],
                }],
            },
            agentSnapshots: [],
            modelDecisions: [],
            actionBindings: [],
        };
        const executor = createDynamicApprovalExecutor(dataSource, undefined, undefined, {
            connectionBindings: {selectors: {}, integrations: []},
        });

        await assert.rejects(
            executor.assertCurrentDynamicIntegrationBindings(run, snapshot),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_binding_invalid',
        );
        const admittedSnapshot = {
            ...snapshot,
            reachability: {
                definitions: [{
                    ...snapshot.reachability.definitions[0],
                    reachableStepIds: [toolNode.id],
                    prunedStepIds: [],
                }],
            },
        };
        await assert.rejects(
            executor.assertCurrentDynamicIntegrationBindings(run, admittedSnapshot),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_binding_invalid',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic credential revalidation accepts routed child aliases with parent-superset bindings', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('read_only_tool');
        const node = fixture.graph.nodes[0];
        assert.ok(node?.toolDescriptor);
        const toolNode = {
            ...node,
            toolDescriptor: {...node.toolDescriptor, integrationIds: ['jira']},
            definition: {
                ...node.definition,
                integrations: {childTracker: 'tracker'},
            },
        };
        const graph = {
            ...fixture.graph,
            nodes: [toolNode],
            integrations: {childTracker: 'jira'},
        };
        const baseDefinition = (
            fixture.snapshot.definitions as readonly Readonly<Record<string, unknown>>[]
        )[0];
        assert.ok(baseDefinition);
        const snapshot = {
            ...fixture.snapshot,
            graph,
            definitions: [{
                ...baseDefinition,
                graph,
                integrationAliasRouting: {childTracker: 'rootTracker'},
            }],
        };
        const rootBinding = dynamicCredentialBinding('rootTracker');
        const parentExtraBinding = dynamicCredentialBinding('parentExtra');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        run.connectionBindingsJson = stableJson({
            selectors: {},
            integrations: [rootBinding, parentExtraBinding],
        });
        const integrationCredentials = {
            resolveBoundCredential: ({binding}: {binding: unknown}) =>
                Promise.resolve(binding),
        } as unknown as IntegrationCredentialService;
        const executor = createDynamicApprovalExecutor(dataSource, undefined, undefined, {
            integrationCredentials,
        });

        await executor.assertCurrentDynamicIntegrationBindings(run, snapshot);

        run.connectionBindingsJson = stableJson({
            selectors: {},
            integrations: [parentExtraBinding],
        });
        await assert.rejects(
            executor.assertCurrentDynamicIntegrationBindings(run, snapshot),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_binding_invalid'
                && error.message.includes('rootTracker'),
        );

        run.connectionBindingsJson = stableJson({
            selectors: {},
            integrations: [rootBinding, rootBinding],
        });
        await assert.rejects(
            executor.assertCurrentDynamicIntegrationBindings(run, snapshot),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.dynamic_runtime_binding_invalid'
                && error.message.includes('duplicated'),
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic approval wait uses its durable age for dependency timeout', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        const suspendedAt = new Date(Date.now() - 10_000);
        let created = false;
        const approvals = {
            authorize: async () => {
                if (!created) {
                    created = true;
                    await saveDynamicApprovalWait(
                        dataSource,
                        fixture.subject,
                        {createdAt: suspendedAt},
                    );
                }
                return {
                    authorized: false as const,
                    waitRequestId: 'grant-1',
                    reason: 'approval required',
                };
            },
            consumeGrant: () => Promise.resolve('unavailable' as const),
        } as unknown as ApprovalService;
        const snapshot = {
            ...fixture.snapshot,
            runtimePolicy: {
                ...runtimePolicy(),
                dependencyWait: {
                    ...runtimePolicy().dependencyWait,
                    maxSuspendedMs: 1_000,
                },
            },
        };
        const executor = createDynamicApprovalExecutor(dataSource, approvals);

        const envelope = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            snapshot,
        ) as {status: string; error: {code: string; category: string} | null};

        assert.equal(envelope.status, 'failed');
        assert.equal(envelope.error?.code, 'workflow.dependency_wait_exhausted');
        assert.equal(envelope.error?.category, 'timeout');
        assert.equal(
            (await dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: run.id})).status,
            'failed',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('dynamic approval wait tolerates approval racing to an exact resumed grant', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        let authorizationCalls = 0;
        const approvals = {
            authorize: async () => {
                authorizationCalls += 1;
                if (authorizationCalls === 1) {
                    await saveDynamicApprovalWait(
                        dataSource,
                        fixture.subject,
                        {status: 'resumed'},
                    );
                    return {
                        authorized: false as const,
                        waitRequestId: 'grant-1',
                        reason: 'approval required',
                    };
                }
                return {
                    authorized: true as const,
                    grantId: 'grant-1',
                    persistedPolicyGrant: false,
                };
            },
            consumeGrant: () => Promise.resolve('consumed' as const),
        } as unknown as ApprovalService;
        const executor = createDynamicApprovalExecutor(dataSource, approvals);

        const envelope = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        ) as {status: string};

        assert.equal(envelope.status, 'waiting');
        assert.equal(authorizationCalls, 2);
        const persisted = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: run.id});
        assert.equal(persisted.status, 'waiting');
        assert.notEqual(persisted.resumeRequestedAt, null);
    } finally {
        await dataSource.destroy();
    }
});

void test('expired active dynamic approval wait terminates instead of hot-looping', async () => {
    const dataSource = await createDataSource();
    try {
        const fixture = createDynamicApprovalFixture('inherited_normal');
        const run = await saveDynamicApprovalRun(dataSource, fixture);
        await saveActiveBudget(dataSource, run.id);
        let created = false;
        const approvals = {
            authorize: async () => {
                if (!created) {
                    created = true;
                    await saveDynamicApprovalWait(dataSource, fixture.subject, {
                        expiresAt: new Date(Date.now() - 1_000),
                    });
                }
                return {
                    authorized: false as const,
                    waitRequestId: 'grant-1',
                    reason: 'approval required',
                };
            },
            consumeGrant: () => Promise.resolve('unavailable' as const),
        } as unknown as ApprovalService;
        const executor = createDynamicApprovalExecutor(dataSource, approvals);

        const envelope = await executor.ensureDynamicLaunchApproval(
            acquiredDynamicRun(run),
            fixture.snapshot,
        ) as {status: string; error: {code: string} | null};

        assert.equal(envelope.status, 'failed');
        assert.equal(envelope.error?.code, 'workflow.dynamic_launch_approval_denied');
    } finally {
        await dataSource.destroy();
    }
});

void test('executor restores a persisted executable snapshot after live cache loss', async () => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const graph = compileWorkflowDsl({
            dslVersion: 3,
            name: run.workflowName,
            entrypoint: true,
            agents: {},
            inputSchema: 'sprout://contracts/executor-restore-input',
            outputSchema: 'sprout://contracts/executor-restore-output',
            steps: {
                result: {value: {status: 'ready'}},
            },
            returns: {status: 'ready'},
        });
        const inputDigest = stableSha256({});
        const snapshot = executableSnapshotForGraph({run, graph, inputDigest});
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: run.id},
            {
                launchExecutableDigest: graph.graphDigest,
                launchInputDigest: inputDigest,
                launchCapabilityDigest: executableSnapshotCapabilityDigest(snapshot),
                launchPolicyDigest: snapshot.approval.policyDigest,
                runtimePolicyJson: stableJson(runtimePolicy()),
                executableSnapshotJson: stableJson(snapshot),
            },
        );
        const persisted = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
            id: run.id,
        });
        WorkflowLiveExecutableRegistryService.delete(run.id);
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            new WorkflowLiveExecutableRegistryService(),
        ) as unknown as PrivateExecutor;

        const restored = await executor.loadAndValidateSnapshot(persisted) as {
            graph: {graphDigest: string};
        };

        assert.equal(restored.graph.graphDigest, graph.graphDigest);
        assert.equal(
            WorkflowLiveExecutableRegistryService.get(run.id)?.graph.graphDigest,
            graph.graphDigest,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('executor rejects a persisted old active snapshot without recompilation or history mutation', async (t) => {
    const dataSource = await createDataSource();
    try {
        const run = await saveRunningRun(dataSource);
        const graph = compileWorkflowDsl({
            dslVersion: 3,
            name: run.workflowName,
            entrypoint: true,
            agents: {},
            inputSchema: 'sprout://contracts/executor-restore-input',
            outputSchema: 'sprout://contracts/executor-restore-output',
            steps: {result: {value: {status: 'ready'}}},
            returns: {status: 'ready'},
        });
        const inputDigest = stableSha256({});
        const snapshot = executableSnapshotForGraph({run, graph, inputDigest});
        const oldGraph = {
            ...graph,
            compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION - 1,
        };
        const oldSnapshotJson = stableJson({
            ...snapshot,
            graph: oldGraph,
            definitions: snapshot.definitions.map((definition) => ({
                ...definition,
                graph: oldGraph,
            })),
        });
        const runs = dataSource.getRepository(WorkflowRunEntity);
        const steps = dataSource.getRepository(WorkflowStepStateEntity);
        await runs.update({id: run.id}, {
            launchExecutableDigest: graph.graphDigest,
            launchInputDigest: inputDigest,
            launchCapabilityDigest: executableSnapshotCapabilityDigest(snapshot),
            launchPolicyDigest: snapshot.approval.policyDigest,
            executableSnapshotJson: oldSnapshotJson,
        });
        await saveExpiredWaitingStep(dataSource, run.id, {question: 'Continue publication?'});
        const beforeRun = await runs.findOneByOrFail({id: run.id});
        const beforeSteps = await steps.findBy({workflowRunId: run.id});
        assert.equal(beforeRun.status, 'running');
        assert.equal(beforeSteps.length, 1);
        WorkflowLiveExecutableRegistryService.delete(run.id);
        const compiler = await import('../../../src/features/workflows/engine/compiler');
        const compileCatalog = t.mock.method(compiler, 'compileWorkflowDsl', () => {
            throw new Error('Active snapshots must never be recompiled.');
        });
        const compileDynamic = t.mock.method(compiler, 'compileDynamicWorkflowDsl', () => {
            throw new Error('Active snapshots must never be recompiled.');
        });
        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as ModuleRef,
            {} as WorkflowRunRelationService,
            {} as AppConfig,
            new WorkflowEngineBudgetHooksService(dataSource),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            new WorkflowLiveExecutableRegistryService(),
        ) as unknown as PrivateExecutor;

        await assert.rejects(executor.loadAndValidateSnapshot(beforeRun), (error: unknown) => {
            assert.ok(error instanceof WorkflowEngineExecutionError);
            assert.equal(error.code, 'workflow.definition_unavailable');
            assert.match(error.message, /compiledVersion/);
            return true;
        });

        assert.equal(compileCatalog.mock.callCount(), 0);
        assert.equal(compileDynamic.mock.callCount(), 0);
        assert.equal(WorkflowLiveExecutableRegistryService.get(run.id), null);
        assert.deepEqual(await runs.findOneByOrFail({id: run.id}), beforeRun);
        assert.deepEqual(await steps.findBy({workflowRunId: run.id}), beforeSteps);
        assert.equal((await runs.findOneByOrFail({id: run.id})).executableSnapshotJson, oldSnapshotJson);
    } finally {
        WorkflowLiveExecutableRegistryService.delete('partial-terminal-run');
        await dataSource.destroy();
    }
});

function createDynamicApprovalExecutor(
    dataSource: DataSource,
    approvals?: ApprovalService,
    modulePolicies?: TeamModulePolicyService,
    options: Readonly<{
        appConfig?: Partial<Pick<
            AppConfig,
            | 'approvalPolicyMode'
            | 'approvalPolicyAllowedModes'
            | 'approvalPolicyMinimumNoApprovalLevel'
        >>;
        moduleRef?: ModuleRef;
        actionSets?: WorkflowActionSetService;
        inputValidators?: WorkflowInputValidatorRegistryService;
        integrationCredentials?: IntegrationCredentialService;
        connectionBindings?: Readonly<Record<string, unknown>>;
    }> = {},
): DynamicApprovalExecutorHarness {
    const effectiveModulePolicies = modulePolicies ?? {
        checkAccess: () => ({ok: true}),
    } as unknown as TeamModulePolicyService;
    return new WorkflowEngineExecutorService(
        dataSource,
        new WorkflowResultOutboxService(dataSource),
        options.moduleRef ?? {} as ModuleRef,
        {
            async adoptChildExecutionEpochWithManager() {},
        } as unknown as WorkflowRunRelationService,
        {
            approvalPolicyMode: 'approvals_for_all',
            approvalPolicyAllowedModes: [
                'full_auto',
                'critical_only',
                'approvals_for_all',
            ],
            approvalPolicyMinimumNoApprovalLevel: undefined,
            ...options.appConfig,
        } as AppConfig,
        {
            reserveAggregateUsage: async () => undefined,
        } as unknown as WorkflowEngineBudgetHooksService,
        undefined,
        undefined,
        undefined,
        options.actionSets,
        undefined,
        options.inputValidators,
        approvals,
        effectiveModulePolicies,
        options.integrationCredentials,
    ) as unknown as DynamicApprovalExecutorHarness;
}

function acquiredDynamicRun(run: WorkflowRunEntity) {
    return {
        run,
        lease: {
            runId: run.id,
            workerId: 'worker-1',
            executionEpoch: run.executionEpoch,
            leaseToken: run.leaseToken,
            leaseExpiresAt: run.lockExpiresAt,
        },
    };
}

async function saveDynamicApprovalWait(
    dataSource: DataSource,
    subject: DynamicWorkflowLaunchApprovalSubject,
    options: Readonly<{
        id?: string;
        status?: WaitRequestEntity['status'];
        createdAt?: Date;
        expiresAt?: Date | null;
        consumedAt?: Date | null;
    }> = {},
): Promise<WaitRequestEntity> {
    const grantSubject = dynamicWorkflowLaunchApprovalGrantSubject(subject);
    const repository = dataSource.getRepository(WaitRequestEntity);
    return repository.save(repository.create({
        id: options.id ?? 'grant-1',
        workflowRunId: subject.rootWorkflowRunId,
        workflowName: subject.workflowName,
        workflowSource: subject.source,
        stepId: null,
        originKind: 'workflow',
        subjectKind: grantSubject.kind,
        subjectKey: grantSubject.key,
        subjectDigest: dynamicWorkflowLaunchApprovalGrantSubjectDigest(subject),
        executableDigest: subject.graphDigest,
        inputDigest: subject.inputDigest,
        capabilityDigest: subject.launchCapabilityDigest,
        rootWorkflowRunId: subject.rootWorkflowRunId,
        executionEpoch: 1,
        stepPathJson: '[]',
        agentRunId: null,
        definitionRevision: subject.definitionDigest,
        type: 'approval',
        status: options.status ?? 'active',
        promptJson: '{}',
        resumeContractJson: '{}',
        approvalLevel: subject.requiredApproval,
        policyDigest: subject.policyDigest,
        requesterConstraintsJson: null,
        approverConstraintsJson: null,
        deliveryReferenceJson: null,
        expiresAt: options.expiresAt ?? null,
        consumedAt: options.consumedAt ?? null,
        consumedByIdempotencyKey: null,
        ...(options.createdAt === undefined
            ? {}
            : {createdAt: options.createdAt, updatedAt: options.createdAt}),
    }));
}

async function saveDynamicApprovalRun(
    dataSource: DataSource,
    fixture: Readonly<{
        graph: CompiledWorkflowGraph;
        subject: DynamicWorkflowLaunchApprovalSubject;
        attestation: DynamicWorkflowLaunchApprovalAttestation;
    }>,
): Promise<WorkflowRunEntity> {
    const run = await saveRunningRun(dataSource);
    await dataSource.getRepository(WorkflowRunEntity).update(
        {id: run.id},
        fixture.subject.source === 'dynamic-v1' ? {
            workflowName: fixture.graph.name,
            workflowSource: 'dynamic',
            workflowConfigId: null,
            dynamicWorkflowDefinitionId: fixture.subject.definitionId,
            dynamicWorkflowDefinitionDigest: fixture.subject.definitionDigest,
            launchExecutableDigest: fixture.graph.graphDigest,
            launchInputDigest: fixture.subject.inputDigest,
            launchCapabilityDigest: fixture.subject.launchCapabilityDigest,
            launchPolicyDigest: fixture.subject.policyDigest,
            dynamicLaunchApprovalAttestationJson: stableJson(fixture.attestation),
            catalogLaunchApprovalAttestationJson: null,
        } : {
            workflowName: fixture.graph.name,
            workflowSource: 'catalog',
            dynamicWorkflowDefinitionId: null,
            dynamicWorkflowDefinitionDigest: null,
            launchExecutableDigest: fixture.graph.graphDigest,
            launchInputDigest: fixture.subject.inputDigest,
            launchCapabilityDigest: fixture.subject.launchCapabilityDigest,
            launchPolicyDigest: fixture.subject.policyDigest,
            dynamicLaunchApprovalAttestationJson: null,
            catalogLaunchApprovalAttestationJson: stableJson(fixture.attestation),
        },
    );
    return dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({id: run.id});
}

async function createDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            WorkflowActionJournalEntity,
            WorkflowBudgetAccountEntity,
            WorkflowResultOutboxEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
            WorkflowStepStateEntity,
            WaitRequestEntity,
        ],
    });
    await dataSource.initialize();
    return dataSource;
}

async function saveRunningRun(dataSource: DataSource): Promise<WorkflowRunEntity> {
    const now = new Date();
    const repository = dataSource.getRepository(WorkflowRunEntity);
    return repository.save(repository.create({
        id: 'partial-terminal-run',
        workflowName: 'partial-root',
        scope: 'personal',
        ownerUserId: 'user-1',
        direction: null,
        createdByUserId: 'user-1',
        workflowConfigId: 'workflow-config-1',
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: 'snapshot-1',
        workflowSource: 'catalog',
        launchChannel: null,
        launchChannelId: null,
        launchThreadId: null,
        launchExternalUserId: null,
        launchTenantId: null,
        launchIsDirectMessage: false,
        leaseOwnerId: 'worker-1',
        executionEpoch: 1,
        leaseToken: 'lease-1',
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'encrypted-snapshot',
        launchExecutableDigest: DIGEST_B,
        launchInputDigest: DIGEST_A,
        launchCapabilityDigest: DIGEST_A,
        launchPolicyDigest: DIGEST_A,
        heartbeatAt: now,
        lockExpiresAt: new Date(now.getTime() + 60_000),
        status: 'running',
        workflowConfigJson: stableJson({catalogSnapshotHash: DIGEST_A}),
        inputsJson: '{}',
        callerContextJson: '{}',
        connectionBindingsJson: stableJson({selectors: {}, integrations: []}),
        runtimePolicyJson: stableJson(runtimePolicy()),
        outputsJson: null,
        pendingPromptJson: null,
        error: null,
        cancellationRequestedAt: null,
        resultEnvelopeJson: stableJson({
            runId: 'partial-terminal-run',
            status: 'running',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: DIGEST_A,
                workflowGraphHash: DIGEST_B,
                executionEpoch: 1,
                createdAt: now.toISOString(),
                startedAt: now.toISOString(),
                finishedAt: null,
                durationMs: null,
            },
        }),
        completionSequence: 0,
        recoveryJson: null,
        startedAt: now,
        finishedAt: null,
    }));
}

async function saveActiveBudget(dataSource: DataSource, runId: string): Promise<void> {
    const repository = dataSource.getRepository(WorkflowBudgetAccountEntity);
    await repository.save(repository.create({
        id: `partial-terminal-budget-${runId}`,
        workflowRunId: runId,
        maxTokens: 0,
        usedTokens: 0,
        reservedTokens: 0,
        maxCostNanoUsd: 0,
        usedCostNanoUsd: 0,
        reservedCostNanoUsd: 0,
        maxActiveWallClockMs: 600_000,
        activeWallClockMs: 0,
        activeSessionStartedAt: new Date(),
        activeSessionToken: 'lease-1',
        maxCalendarAgeMs: 600_000,
        maxLlmTurns: 8,
        llmTurns: 0,
        maxAgentCalls: 8,
        agentCalls: 0,
        maxToolCalls: 1_000,
        toolCalls: 0,
        maxSelectedItems: 2,
        selectedItems: 2,
        maxLoopIterations: 2,
        loopIterations: 2,
        maxInputBytes: 100_000,
        inputBytes: 2,
        maxOutputBytes: 100_000,
        outputBytes: 0,
        exhaustedDimension: null,
    }));
}

async function saveStartedForEach(
    dataSource: DataSource,
    workflowRunId: string,
): Promise<WorkflowStepStateEntity> {
    const now = new Date();
    const repository = dataSource.getRepository(WorkflowStepStateEntity);
    return repository.save(repository.create({
        workflowRunId,
        workflowName: 'partial-root',
        stepId: 'fan',
        stepType: 'forEach',
        attempt: 1,
        status: 'started',
        executionEpoch: 1,
        leaseToken: 'lease-1',
        waitRequestId: null,
        subjectDigest: null,
        executionPhase: 'source',
        idempotencyKey: DIGEST_A,
        outputJson: null,
        metadataJson: stableJson({usage: emptyUsage(), reservations: []}),
        error: null,
        durationMs: null,
        startedAt: now,
        finishedAt: null,
    }));
}

async function saveExpiredWaitingStep(
    dataSource: DataSource,
    workflowRunId: string,
    prompt: unknown,
): Promise<WorkflowStepStateEntity> {
    const finishedAt = new Date(Date.now() - 5_000);
    const repository = dataSource.getRepository(WorkflowStepStateEntity);
    return repository.save(repository.create({
        workflowRunId,
        workflowName: 'partial-root',
        stepId: 'publish',
        stepType: 'tool',
        attempt: 1,
        status: 'waiting',
        executionEpoch: 1,
        leaseToken: 'lease-1',
        waitRequestId: null,
        subjectDigest: stableSha256(prompt),
        executionPhase: 'source',
        idempotencyKey: DIGEST_A,
        outputJson: null,
        metadataJson: stableJson({usage: emptyUsage(), reservations: []}),
        error: null,
        durationMs: 1,
        startedAt: new Date(finishedAt.getTime() - 1),
        finishedAt,
    }));
}

type AgentLocalLimits = {
    maxMcpToolCalls?: number;
    maxInputBytes?: number;
    maxStructuredOutputBytes?: number;
    maxWallClockMs?: number;
};

function agentExecutionLimitFixture(
    limits?: AgentLocalLimits,
    payload = 'ok',
    session?: WorkflowSession,
) {
    const contractId = 'sprout://contracts/agent-limit-output';
    const outputSchema = {
        $id: contractId,
        type: 'object',
        properties: {value: {type: 'string'}},
        required: ['value'],
        additionalProperties: false,
    };
    const agentConfig = AgentConfigSchema.parse({
        schemaVersion: 2,
        name: 'bounded-agent',
        identity: {
            description: 'Exercises immutable agent runtime limits.',
            task: 'Return a structured result.',
        },
        runtime: {
            mode: 'direct',
            ...(limits === undefined ? {} : {limits}),
        },
    });
    const step = {
        id: 'bounded',
        agent: agentConfig.name,
        with: {payload: '${inputs.payload}'},
        outputSchema: contractId,
        ...(session === undefined ? {} : {session}),
    };
    const node = {
        id: step.id,
        kind: 'agent',
        ordinal: 0,
        dependencies: [],
        childWorkflowNames: [],
        effectKinds: ['model_call'],
        definition: step,
    };
    const graph = {
        compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
        name: 'agent-limit-root',
        graphDigest: DIGEST_B,
        nodes: [node],
    };
    const definition = {
        name: graph.name,
        graphDigest: graph.graphDigest,
        graph,
    };
    const tools = [{name: 'test_tool'}];
    const configDigest = stableSha256(agentConfig);
    return {
        definition,
        node,
        step,
        attempt: {id: 42, attempt: 3},
        expressionScope: {
            inputs: {payload},
            context: {},
            steps: {},
        },
        context: {
            acquired: {
                run: {
                    id: 'agent-limit-run',
                    callerContextJson: '{}',
                },
                lease: {
                    executionEpoch: 7,
                    leaseToken: 'agent-limit-lease',
                },
            },
            snapshot: {
                catalogSnapshotId: 'agent-limit-catalog',
                graph,
                runtimePolicy: runtimePolicy(),
                approval: {policyDigest: DIGEST_A},
                modelDecisions: [{
                    workflowName: graph.name,
                    stepId: node.id,
                    agentName: agentConfig.name,
                    agentConfigDigest: configDigest,
                    toolCapabilityDigest: stableSha256(tools),
                    allowedToolNames: tools.map(({name}) => name),
                    integrationBindingRefs: [],
                    provider: 'openai',
                    model: 'gpt-test',
                    runtimeMode: 'direct',
                    reasoningEffort: null,
                    parameters: null,
                    independenceGroupId: null,
                    credential: {
                        ownerUserId: 'user-1',
                        source: 'personal',
                    },
                }],
                agentSnapshots: [{
                    workflowName: graph.name,
                    name: agentConfig.name,
                    config: agentConfig,
                    configDigest,
                    requiredIntegrations: [],
                    tools,
                }],
            },
            contracts: {[contractId]: outputSchema},
            contractBundles: new Map(),
            zodRegistry: createTestZodRegistry([{
                contractId,
                schemaDigest: stableSha256(outputSchema),
                schema: z.object({value: z.string()}).strict(),
            }]),
            connectionBindings: {},
            userId: 'user-1',
            teamId: null,
            signal: new AbortController().signal,
            budget: {
                assertContext: () => undefined,
                assertWallClock: () => undefined,
                remainingWallClockMs: () => Number.POSITIVE_INFINITY,
            },
        },
    };
}

function assertAgentAttemptContext(input: WorkflowEngineAgentAdapterInput): void {
    assert.equal(input.stepAttemptId, 42);
    assert.equal(input.catalogSnapshotId, 'agent-limit-catalog');
    assert.equal(input.rootWorkflowSource, 'catalog-v1');
    assert.deepEqual(input.continuation, {kind: 'disabled'});
    assert.deepEqual(input.continuationBinding, {usage: 'workflow', bindingDigest: null});
}

function observedToolBudget(): {
    hooks: McpRuntimeToolBudgetHooks;
    reservations(): number;
} {
    let reservations = 0;
    return {
        hooks: {
            reserve: () => {
                reservations += 1;
                return Promise.resolve({reservationId: `reservation-${reservations}`});
            },
            settle: () => Promise.resolve(),
            chargeUnknown: () => Promise.resolve(),
        },
        reservations: () => reservations,
    };
}

function agentLimitExecutor(
    adapter: WorkflowEngineAgentAdapter,
    toolBudget = observedToolBudget().hooks,
    sessions?: Pick<WorkflowSessionCheckpointService, 'create' | 'read'>,
): PrivateExecutor {
    const executor = new WorkflowEngineExecutorService(
        {} as DataSource,
        {} as WorkflowResultOutboxService,
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        agentLimitBudgetHooks(toolBudget),
        undefined,
        adapter,
        undefined,
        undefined,
        sessions as WorkflowSessionCheckpointService | undefined,
    ) as unknown as PrivateExecutor;
    let durableMcpToolCalls = 0;
    executor.reserveAgentMcpToolCall = async (
        _context,
        _stateScope,
        node,
        _attempt,
        maximum,
    ) => {
        if (maximum === undefined) return;
        if (durableMcpToolCalls >= maximum) {
            const stepId = (node as {id: string}).id;
            throw new WorkflowEngineExecutionError(
                `Agent step "${stepId}" exhausted its immutable maxMcpToolCalls limit.`,
                'workflow.agent_tool_limit_exhausted',
                'budget',
                stepId,
            );
        }
        durableMcpToolCalls += 1;
    };
    return executor;
}

function agentLimitBudgetHooks(
    toolBudget: McpRuntimeToolBudgetHooks,
): WorkflowEngineBudgetHooksService {
    return {
        providerBudget: () => ({
            reserve: () => Promise.resolve({attemptId: 'provider-attempt'}),
            settle: () => Promise.resolve(),
            release: () => Promise.resolve(),
            chargeUnknown: () => Promise.resolve(),
        }),
        toolBudget: () => toolBudget,
    } as unknown as WorkflowEngineBudgetHooksService;
}

function retryExecutor(dataSource: DataSource): PrivateExecutor {
    return new WorkflowEngineExecutorService(
        dataSource,
        new WorkflowResultOutboxService(dataSource),
        {} as ModuleRef,
        {} as WorkflowRunRelationService,
        {} as AppConfig,
        new WorkflowEngineBudgetHooksService(dataSource),
    ) as unknown as PrivateExecutor;
}

function installRetryExecutionStubs(
    executor: PrivateExecutor,
    error: unknown,
): void {
    executor.resolveAggregateStepInput = () => ({});
    executor.reserveAggregateUsage = () => Promise.resolve();
    executor.executeStep = () => Promise.reject(error);
}

function installSuccessfulRetryExecutionStubs(executor: PrivateExecutor): void {
    executor.resolveAggregateStepInput = () => ({});
    executor.reserveAggregateUsage = () => Promise.resolve();
    executor.executeStep = () => Promise.resolve({
        output: {status: 'valid'},
        sessionRef: null,
        selectedTargetStepId: null,
    });
}

async function advanceExecutionEpoch(
    dataSource: DataSource,
    runId: string,
): Promise<WorkflowRunEntity> {
    await dataSource.getRepository(WorkflowRunEntity).update(
        {id: runId},
        {
            executionEpoch: 2,
            leaseOwnerId: 'worker-2',
            leaseToken: 'lease-2',
        },
    );
    return dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({id: runId});
}

function agentRetryFixture(
    run: WorkflowRunEntity,
    maxAttempts?: number,
) {
    const outputContractId = 'sprout://contracts/retry-output';
    const outputSchema = {
        type: 'object',
        properties: {value: {type: 'string'}},
        required: ['value'],
        additionalProperties: false,
    };
    const agentConfig = AgentConfigSchema.parse({
        schemaVersion: 2,
        name: 'retry-agent',
        identity: {
            description: 'Exercises durable workflow step attempts.',
            task: 'Return a structured result.',
        },
        runtime: {
            mode: 'direct',
            ...(maxAttempts === undefined ? {} : {limits: {maxAttempts}}),
        },
    });
    const node = {
        id: 'review',
        kind: 'agent',
        ordinal: 0,
        dependencies: [],
        childWorkflowNames: [],
        effectKinds: ['model_call'],
        definition: {
            id: 'review',
            agent: 'retry-agent',
            outputSchema: outputContractId,
        },
    };
    const graph = {
        compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
        name: 'retry-root',
        graphDigest: DIGEST_B,
        nodes: [node],
    };
    const definition = {
        name: graph.name,
        graphDigest: graph.graphDigest,
        graph,
    };
    return {
        definition,
        node,
        scope: {inputs: {}, context: {}},
        context: {
            acquired: {
                run,
                lease: {
                    runId: run.id,
                    workerId: run.leaseOwnerId,
                    executionEpoch: run.executionEpoch,
                    leaseToken: run.leaseToken,
                    leaseExpiresAt: run.lockExpiresAt,
                },
            },
            snapshot: {
                graph,
                definitions: [definition],
                runtimePolicy: runtimePolicy(),
                reachability: {
                    definitions: [{
                        workflowName: graph.name,
                        graphDigest: graph.graphDigest,
                        reachableStepIds: [node.id],
                        dynamicStepIds: [],
                        prunedStepIds: [],
                        reachableChildWorkflowNames: [],
                        dynamicChildWorkflowNames: [],
                        prunedChildWorkflowNames: [],
                    }],
                },
                agentSnapshots: [{
                    workflowName: graph.name,
                    name: agentConfig.name,
                    config: agentConfig,
                    configDigest: stableSha256(agentConfig),
                    requiredIntegrations: [],
                    tools: [],
                }],
            },
            definitions: new Map([[graph.name, definition]]),
            contracts: {[outputContractId]: outputSchema},
            contractBundles: new Map(),
            zodRegistry: createTestZodRegistry([{
                contractId: outputContractId,
                schemaDigest: stableSha256(outputSchema),
                schema: z.object({value: z.string()}).strict(),
            }]),
            connectionBindings: {},
            userId: 'user-1',
            teamId: null,
            signal: new AbortController().signal,
            budget: {
                reserve: () => false,
                assertOutput: () => undefined,
                assertWallClock: () => undefined,
                remainingWallClockMs: () => Number.POSITIVE_INFINITY,
            },
        },
    };
}

function toolRetryFixture(
    run: WorkflowRunEntity,
    readOnlyRetries: number,
) {
    const base = agentRetryFixture(run, 1);
    const outputContractId = 'sprout://contracts/fixture-read-output';
    const outputSchema = {
        type: 'object',
        properties: {value: {type: 'string'}},
        required: ['value'],
        additionalProperties: false,
    };
    const descriptor = {
        toolId: 'fixture_read',
        ...executorToolDescriptor('fixture_read', 'read', 'none'),
        output: {
            contractId: outputContractId,
            schemaDigest: stableSha256(outputSchema),
            effectiveSchemaId: `${outputContractId}#sha256=`
                + stableSha256(outputSchema).slice('sha256:'.length),
        },
    };
    const node = {
        id: 'lookup',
        kind: 'tool',
        ordinal: 0,
        dependencies: [],
        childWorkflowNames: [],
        effectKinds: ['tool_call'],
        definition: {
            id: 'lookup',
            tool: 'fixture_read',
            with: {value: 'input'},
            onFailure: 'fail',
            outputSchema: outputContractId,
        },
        toolDescriptor: descriptor,
    };
    const graph = {
        ...base.definition.graph,
        name: 'tool-retry-root',
        nodes: [node],
    };
    const definition = {
        name: graph.name,
        graphDigest: graph.graphDigest,
        graph,
    };
    const runtimePolicyConfig = runtimePolicy();
    runtimePolicyConfig.retry.readOnlyRetries = readOnlyRetries;
    return {
        definition,
        node,
        scope: base.scope,
        context: {
            ...base.context,
            snapshot: {
                ...base.context.snapshot,
                catalogSnapshotId: run.catalogSnapshotId,
                graph,
                definitions: [definition],
                runtimePolicy: runtimePolicyConfig,
                approval: {policyDigest: DIGEST_A},
                packageModuleArtifacts: [],
                packageInvocationConfigs: [],
                reachability: {
                    definitions: [{
                        workflowName: graph.name,
                        graphDigest: graph.graphDigest,
                        reachableStepIds: [node.id],
                        dynamicStepIds: [],
                        prunedStepIds: [],
                        reachableChildWorkflowNames: [],
                        dynamicChildWorkflowNames: [],
                        prunedChildWorkflowNames: [],
                    }],
                },
                agentSnapshots: [],
            },
            definitions: new Map([[definition.name, definition]]),
            contracts: {[outputContractId]: outputSchema},
            zodRegistry: createTestZodRegistry([{
                contractId: outputContractId,
                schemaDigest: stableSha256(outputSchema),
                schema: z.object({value: z.string()}).strict(),
            }]),
            budget: {
                reserve: () => false,
                reserveOnce: () => true,
                assertContext: () => undefined,
                assertOutput: () => undefined,
                assertWallClock: () => undefined,
                remainingWallClockMs: () => Number.POSITIVE_INFINITY,
            },
        },
    };
}

function protectedMemoryRecallFixture(run: WorkflowRunEntity) {
    const workflowName = 'protected-memory-state';
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: workflowName,
        inputSchema: 'sprout://contracts/protected-memory-state-input',
        outputSchema: 'sprout://contracts/protected-memory-state-output',
        steps: {
            recall: {
                tool: 'memory_recall',
                with: {query: 'private-query-canary'},
            },
            consume: {
                value: '${steps.recall.output.contextJson}',
            },
        },
        returns: {value: '${steps.consume.output}'},
    }, {
        resolveToolDescriptor: ({toolId, workflowName: requester}) =>
            resolveWorkflowEngineToolCompilationDescriptor(toolId, requester),
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'context', type: 'unknown'},
                {name: 'index', type: 'unknown'},
                {name: 'inputs', type: 'unknown'},
                {name: 'item', type: 'unknown'},
                {name: 'session', type: 'unknown'},
                {name: 'steps', type: '{recall: {output: {contextJson: string}}; consume: {output: string}}'},
            ],
        }),
    });
    const definition = {name: graph.name, graphDigest: graph.graphDigest, graph};
    const recallNode = graph.nodes.find(({id}) => id === 'recall');
    const consumeNode = graph.nodes.find(({id}) => id === 'consume');
    assert.ok(recallNode?.toolDescriptor);
    assert.ok(consumeNode);
    const runtime = resolveWorkflowEngineTool('memory_recall');
    assert.ok(runtime);
    const base = toolRetryFixture(run, 0);
    return {
        definition,
        recallNode,
        consumeNode,
        scope: {
            inputs: {},
            context: {},
            run: {
                id: run.id,
                workflowName: run.workflowName,
                startedAt: run.startedAt?.toISOString() ?? new Date(0).toISOString(),
            },
        },
        context: {
            ...base.context,
            snapshot: {
                ...base.context.snapshot,
                graph,
                definitions: [definition],
                reachability: {
                    definitions: [{
                        workflowName: graph.name,
                        graphDigest: graph.graphDigest,
                        reachableStepIds: graph.nodes.map(({id}) => id),
                        dynamicStepIds: [],
                        prunedStepIds: [],
                        reachableChildWorkflowNames: [],
                        dynamicChildWorkflowNames: [],
                        prunedChildWorkflowNames: [],
                    }],
                },
            },
            definitions: new Map([[definition.name, definition]]),
            contracts: {
                [runtime.output.contractId]: runtime.output.jsonSchema,
            },
            zodRegistry: createTestZodRegistry([{
                contractId: runtime.output.contractId,
                schemaDigest: runtime.output.schemaDigest,
                schema: MemoryRecallOutputSchema,
            }]),
        },
    };
}

function runtimeFixture(
    run: WorkflowRunEntity,
    options: {normalizeChildOutput?: boolean} = {},
) {
    const childInputSchema = {type: 'object', additionalProperties: false};
    const rootInputSchema = {type: 'object', additionalProperties: false};
    const node = {
        id: 'fan',
        kind: 'forEach',
        ordinal: 0,
        dependencies: [],
        childWorkflowNames: ['partial-child'],
        effectKinds: [],
        definition: {
            id: 'fan',
            forEach: {
                workflow: 'partial-child',
                ordering: 'input',
            },
        },
    };
    const childOutput = {
        type: 'object',
        properties: {
            value: {type: 'string'},
            ...(options.normalizeChildOutput === true
                ? {normalized: {type: 'boolean'}}
                : {}),
        },
        required: ['value'],
        additionalProperties: false,
    };
    const child = {
        name: 'partial-child',
        graphDigest: DIGEST_A,
        graph: {
            name: 'partial-child',
            graphDigest: DIGEST_A,
            inputSchema: 'sprout://contracts/child-input',
            outputSchema: 'sprout://contracts/child-output',
            nodes: [],
        },
        inputSchema: childInputSchema,
        outputSchema: childOutput,
    };
    const rootOutput = {
        type: 'object',
        properties: {
            outcome: {const: 'partial'},
            completed: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        key: {type: 'string'},
                        output: childOutput,
                    },
                    required: ['key', 'output'],
                    additionalProperties: false,
                },
            },
            missing: {type: 'array', items: {type: 'string'}},
        },
        required: ['outcome', 'completed', 'missing'],
        additionalProperties: false,
    };
    const root = {
        name: 'partial-root',
        graphDigest: DIGEST_B,
        graph: {
            name: 'partial-root',
            graphDigest: DIGEST_B,
            inputSchema: 'sprout://contracts/root-input',
            outputSchema: 'sprout://contracts/root-output',
            partialOutcome: {
                discriminatorPath: '$.outcome',
                literal: 'partial',
                completedItemIdsPath: '$.completed[*].key',
                missingItemIdsPath: '$.missing',
            },
            returns: {
                outcome: 'partial',
                completed: '${steps.fan.output.completed}',
                missing: '${steps.fan.output.missingKeys}',
            },
            nodes: [node],
        },
        inputSchema: rootInputSchema,
        outputSchema: rootOutput,
    };
    const childOutputZod = options.normalizeChildOutput === true
        ? z.object({
            value: z.string(),
            normalized: z.boolean().default(true),
        }).strict()
        : z.object({
            value: z.string(),
        }).strict();
    const rootOutputZod = z.object({
        outcome: z.literal('partial'),
        completed: z.array(z.object({
            key: z.string(),
            output: childOutputZod,
        }).strict()),
        missing: z.array(z.string()),
    }).strict();
    const definitions = new Map<string, typeof root | typeof child>();
    definitions.set(root.name, root);
    definitions.set(child.name, child);
    return {
        root,
        child,
        node,
        context: {
            acquired: {
                run,
                lease: {
                    runId: run.id,
                    workerId: 'worker-1',
                    executionEpoch: 1,
                    leaseToken: 'lease-1',
                    leaseExpiresAt: run.lockExpiresAt,
                },
            },
            snapshot: {
                catalogSnapshotHash: DIGEST_A,
                graph: root.graph,
                definitions: [root, child],
                runtimePolicy: runtimePolicy(),
                resultDelivery: 'none',
            },
            definitions,
            contracts: {
                'sprout://contracts/root-output': rootOutput,
                'sprout://contracts/child-output': childOutput,
            },
            contractBundles: new Map(),
            zodRegistry: createTestZodRegistry([
                {
                    contractId: 'sprout://contracts/root-input',
                    schemaDigest: stableSha256(rootInputSchema),
                    schema: z.object({}).strict(),
                },
                {
                    contractId: 'sprout://contracts/root-output',
                    schemaDigest: stableSha256(rootOutput),
                    schema: rootOutputZod,
                },
                {
                    contractId: 'sprout://contracts/child-input',
                    schemaDigest: stableSha256(childInputSchema),
                    schema: z.object({}).strict(),
                },
                {
                    contractId: 'sprout://contracts/child-output',
                    schemaDigest: stableSha256(childOutput),
                    schema: childOutputZod,
                },
            ]),
            connectionBindings: {},
            userId: 'user-1',
            teamId: null,
            signal: new AbortController().signal,
            budget: {},
        },
    };
}

function runtimePolicy() {
    return {
        limits: {
            agentCalls: 8,
            toolCalls: 30,
            wallClockMs: 600_000,
            contextBytes: 100_000,
            outputBytes: 100_000,
            payloadReadBytesPerItem: 100_000,
            totalPayloadReadBytes: 100_000,
            evidenceItems: 100,
            parallelSteps: 2,
            loopIterations: 2,
            selectedItems: 2,
        },
        retry: {
            readOnlyRetries: 1,
            agentOutputRetries: 1,
            mutationRetries: 0,
            initialBackoffMs: 0,
            maxBackoffMs: 0,
            multiplier: 1,
        },
        dependencyWait: {
            maxSuspendedMs: 600_000,
            wakeIntervalMs: 5_000,
            leaseTtlMs: 30_000,
            leaseRenewalIntervalMs: 5_000,
            postTerminalArtifactRetentionMs: 60_000,
        },
        exhaustion: 'partial_if_supported' as const,
    };
}

function executableSnapshotForGraph(input: {
    run: WorkflowRunEntity;
    graph: CompiledWorkflowGraph;
    inputDigest: string;
}) {
    const policy = runtimePolicy();
    const approvalContext = {
        requester: {userId: input.run.createdByUserId, roles: []},
        approverConstraints: {
            userIds: [],
            externalUserIds: [],
            channels: [],
            teamIds: [],
            roles: [],
            requireRequesterMatch: false,
        },
        deliveryReference: null,
    };
    const packageRuntimePolicy = {};
    return WorkflowEngineExecutableSnapshotSchema.parse({
        contractId: 'sprout://contracts/workflow-executable-snapshot',
        engineVersion: WORKFLOW_ENGINE_VERSION,
        source: {
            type: 'catalog-v1',
            workflowConfigId: input.run.workflowConfigId,
        },
        workflowDisplayName: null,
        dynamicWorkflowSource: null,
        dynamicWorkflowSourceDigest: null,
        catalogSnapshotId: input.run.catalogSnapshotId,
        catalogSnapshotHash: DIGEST_A,
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        sourcePath: `workflows/${input.graph.name}.yaml`,
        graph: input.graph,
        inputSchema: {},
        outputSchema: {},
        inputDigest: input.inputDigest,
        reachability: buildWorkflowReachabilityAttestation(
            input.inputDigest,
            [resolveWorkflowGraphReachability({
                graph: input.graph,
                inputs: {},
            })],
        ),
        runtimePolicy: policy,
        runtimePolicyDigest: stableSha256(policy),
        resultDelivery: 'none',
        approval: {
            policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
            policyDigest: stableSha256({
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            }),
            ...approvalContext,
            contextDigest: stableSha256(approvalContext),
        },
        dynamicApproval: null,
        dynamicLaunchApprovalSubject: null,
        contracts: {},
        definitions: [{
            workflowConfigId: input.run.workflowConfigId,
            catalogSnapshotId: input.run.catalogSnapshotId,
            name: input.graph.name,
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            sourcePath: `workflows/${input.graph.name}.yaml`,
            yamlDigest: stableSha256({workflowName: input.graph.name, kind: 'yaml'}),
            graphDigest: input.graph.graphDigest,
            graph: input.graph,
            inputSchema: {},
            outputSchema: {},
            packageRuntimePolicy,
            packagePolicyDigest: stableSha256(packageRuntimePolicy),
            agentBindings: [],
            agentBindingsDigest: stableSha256([]),
            runtimePolicy: policy,
        }],
        agentSnapshots: [],
        modelDecisions: [],
        actionBindings: [],
        inputValidatorBindings: [],
        questionResponderBindings: [],
        packageModuleArtifacts: [],
        packageInvocationConfigs: [],
        standalonePackageMutation: null,
    });
}

function emptyUsage() {
    return {
        agentCalls: 0,
        toolCalls: 0,
        selectedItems: 0,
        loopIterations: 0,
    };
}

void test('an action deadline stays finite even when the workflow wall clock is unlimited', () => {
    // An unlimited wall clock leaves no remainder to derive a deadline from, and the
    // action option schema rejects a non-finite one, so the clamp is what lets such a
    // workflow run an action at all.
    assert.equal(boundedActionTimeoutMs(Number.POSITIVE_INFINITY), WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS);
    assert.equal(boundedActionTimeoutMs(Number.NaN), WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS);
    assert.equal(boundedActionTimeoutMs(WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS * 2), WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS);
    assert.equal(boundedActionTimeoutMs(1_500.7), 1_500);
    assert.equal(boundedActionTimeoutMs(0), 1);
    assert.equal(boundedActionTimeoutMs(-10), 1);
});
