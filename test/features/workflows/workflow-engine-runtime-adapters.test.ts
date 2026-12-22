import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ModuleRef} from '@nestjs/core';
import type {McpToolContext} from '@sprout/sdk';
import {z} from 'zod';
import {
    AgentConfigSchema,
    type AgentRuntimeMount,
    type WorkflowAgentRuntimeMount,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {
    AgentRunParams,
    AgentService,
} from '../../../src/features/agents/runtime/agent.service';
import {WorkflowLlmExecutionDecisionSchema} from '../../../src/features/agents/llm/contracts/workflow-llm-decision';
import type {
    AssertLlmContinuationLineageInput,
    LlmContinuationStore,
} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import type {
    IntegrationCredentialService,
    ResolvedIntegrationCredentialBinding,
} from '../../../src/features/identity/auth/integration-credential.service';
import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {TeamModulePolicyService} from '../../../src/features/modules';
import {
    stableJson,
    stableSha256,
    type WorkflowValue,
} from '../../../src/features/workflows/engine/common';
import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../../../src/features/workflows/engine/action-admission';
import type {
    WorkflowEngineAgentSnapshot,
    WorkflowEngineModelDecision,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {
    DefaultWorkflowEngineAgentAdapter,
    DefaultWorkflowEngineToolAdapter,
    WorkflowEngineAdapterError,
    resolveWorkflowAgentRuntimeMounts,
} from '../../../src/features/workflows/engine/runtime/adapters';
import {
    WorkflowEngineAgentRetryableError,
    type WorkflowEngineAdapterContext,
    type WorkflowEngineAgentAdapterInput,
    type WorkflowEngineToolAdapterInput,
} from '../../../src/features/workflows/engine/runtime/runtime-contracts';

const PROVIDER_BUDGET: WorkflowEngineAgentAdapterInput['providerBudget'] = {
    reserve: () => Promise.resolve({attemptId: 'attempt-1'}),
    settle: () => Promise.resolve(),
    release: () => Promise.resolve(),
    chargeUnknown: () => Promise.resolve(),
};

const TOOL_BUDGET: WorkflowEngineAgentAdapterInput['toolBudget'] = {
    reserve: () => Promise.resolve({reservationId: 'reservation-1'}),
    settle: () => Promise.resolve(),
    chargeUnknown: () => Promise.resolve(),
};

void test('dynamic read-only mounts remain read-only and preserve their exact owner', () => {
    const mount = workflowMount('readOnly');
    assert.deepEqual(
        resolveWorkflowAgentRuntimeMounts([], [mount]),
        [mount],
    );
    assert.equal(resolveWorkflowAgentRuntimeMounts([], [mount])[0]?.owner?.id, 'child-run');
});

void test('dynamic read-write mounts require an exact static writer declaration', () => {
    const mount = workflowMount('readWrite');
    const staticWriter: AgentRuntimeMount = {
        name: 'SCM-WORKSPACE',
        target: '/workspace',
        access: 'readWrite',
    };

    assert.deepEqual(
        resolveWorkflowAgentRuntimeMounts([staticWriter], [mount]),
        [mount],
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([], [mount]),
        /must match an existing static readWrite mount/u,
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([{
            ...staticWriter,
            access: 'readOnly',
        }], [mount]),
        /must match an existing static readWrite mount/u,
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([{
            ...staticWriter,
            name: 'other-workspace',
        }], [mount]),
        /must match an existing static readWrite mount/u,
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([{
            ...staticWriter,
            target: '/workspace/source',
        }], [mount]),
        /must match an existing static readWrite mount/u,
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([{
            ...staticWriter,
            id: '22222222-2222-4222-8222-222222222222',
        }], [mount]),
        /does not match the static storage id/u,
    );
    assert.throws(
        () => resolveWorkflowAgentRuntimeMounts([{
            ...staticWriter,
            owner: {kind: 'workflow', id: 'other-run'},
        }], [mount]),
        /does not match the static storage owner/u,
    );
});

void test('agent adapter forwards a nested owner mount without changing its access', async () => {
    const fixture = managedMountAgentFixture('readWrite', 'readOnly');
    let observedRun: AgentRunParams | undefined;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: (input: AgentRunParams) => {
                observedRun = input;
                return Promise.resolve({
                    status: 'completed',
                    result: 'ok',
                    structuredResult: {ok: true},
                    sessionId: null,
                    continuation: {kind: 'none' as const},
                    runId: 1,
                    llmVariant: {
                        provider: fixture.decision.provider,
                        model: fixture.decision.model,
                        reasoningEffort: fixture.decision.reasoningEffort,
                    },
                });
            },
        } as unknown as AgentService,
        {byName: () => fixture.tool} as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await adapter.execute(fixture.input);

    assert.equal(observedRun?.workflowRun?.id, 'root-run');
    assert.deepEqual(observedRun?.mounts, [workflowMount('readOnly')]);
    assert.equal(observedRun?.mounts?.[0]?.owner?.id, 'child-run');
});

void test('agent adapter rejects an unauthorized dynamic write before credentials or agent execution', async () => {
    const fixture = managedMountAgentFixture('readOnly', 'readWrite');
    let credentialCalls = 0;
    let agentCalls = 0;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => {
                agentCalls += 1;
                return Promise.reject(new Error('agent must not run'));
            },
        } as unknown as AgentService,
        {byName: () => fixture.tool} as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => {
                credentialCalls += 1;
                return Promise.resolve(fixture.resolvedCredential);
            },
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute(fixture.input),
        /must match an existing static readWrite mount/u,
    );
    assert.equal(credentialCalls, 0);
    assert.equal(agentCalls, 0);
});

const NO_CONTINUATIONS = {} as LlmContinuationStore;

for (const canonicalTeam of [false, true]) {
void test(`catalog agent adapter resolves its exact ${canonicalTeam ? 'team' : 'personal'} binding`, async () => {
    const fixture = agentFixture(canonicalTeam);
    const agentRuns: AgentRunParams[] = [];
    const resolveInputs:
        Array<Parameters<IntegrationCredentialService['resolveBoundCredential']>[0]> = [];
    const agents = {
        run: (input: AgentRunParams) => {
            agentRuns.push(input);
            return Promise.resolve({
                status: 'completed',
                result: 'ok',
                structuredResult: {ok: true},
                sessionId: null,
                continuation: {kind: 'none' as const},
                runId: 1,
                llmVariant: {
                    provider: fixture.decision.provider,
                    model: fixture.decision.model,
                    reasoningEffort: fixture.decision.reasoningEffort,
                },
            });
        },
    } as unknown as AgentService;
    const tools = {
        byName: (name: string) => name === fixture.tool.name ? fixture.tool : undefined,
    } as unknown as ToolRegistryService;
    const credentials = {
        resolveBoundCredential: (
            input: Parameters<IntegrationCredentialService['resolveBoundCredential']>[0],
        ) => {
            resolveInputs.push(input);
            return Promise.resolve(fixture.resolvedCredential);
        },
    } as unknown as IntegrationCredentialService;

    const adapter = new DefaultWorkflowEngineAgentAdapter(
        agents,
        tools,
        credentials,
        NO_CONTINUATIONS,
    );
    const result = await adapter.execute(fixture.input);

    assert.deepEqual(result.output, {ok: true});
    assert.deepEqual(resolveInputs, [{
        callerUserId: 'user-1',
        workflowName: 'catalog.workflow',
        binding: fixture.binding,
    }]);
    const agentRun = agentRuns[0];
    assert.ok(agentRun);
    assert.equal(agentRun.agentConfig?.name, 'catalog-agent');
    assert.equal(
        agentRun.agentConfig?.identity.task,
        'Return a structured result.',
    );
    assert.deepEqual(agentRun.integrationCredentials, {
        jira: canonicalTeam
            ? {source: 'team', alias: `connection:${stableSha256(fixture.binding.connectionReference).slice(7)}`, fallback: 'none'}
            : {source: 'user', fallback: 'none'},
    });
    assert.equal(agentRun.boundIntegrationCredentials?.size, 1);
    assert.equal(
        agentRun.boundIntegrationCredentials?.get('jira')?.accessToken,
        'secret-access-token',
    );
    assert.equal('gitlab' in (agentRun.integrationCredentials ?? {}), false);
    assert.equal('agentConfigDigest' in (agentRun.llmDecision ?? {}), false);
    assert.equal('toolCapabilityDigest' in (agentRun.llmDecision ?? {}), false);
    assert.equal('integrationBindingRefs' in (agentRun.llmDecision ?? {}), false);
    assert.deepEqual(
        agentRun.workflowRun?.packageInvocationConfigs,
        fixture.input.packageInvocationConfigs,
    );
    assert.deepEqual(agentRun.continuation, fixture.input.continuation);
    assert.deepEqual(agentRun.continuationBinding, fixture.input.continuationBinding);
    assert.equal(agentRun.mode, 'direct');
    assert.equal(agentRun.restrictNativeTools, undefined);
    assert.deepEqual(result.continuation, {kind: 'none'});
});

}

void test('agent adapter hands only the credential owner and source of a persisted decision to the run', async () => {
    const fixture = agentFixture();
    let observedRun: AgentRunParams | undefined;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: (input: AgentRunParams) => {
                observedRun = input;
                return Promise.resolve({
                    status: 'completed',
                    result: 'ok',
                    structuredResult: {ok: true},
                    sessionId: null,
                    continuation: {kind: 'none' as const},
                    runId: 1,
                    llmVariant: {
                        provider: fixture.decision.provider,
                        model: fixture.decision.model,
                        reasoningEffort: fixture.decision.reasoningEffort,
                    },
                });
            },
        } as unknown as AgentService,
        {byName: () => fixture.tool} as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await adapter.execute({
        ...fixture.input,
        modelDecision: {
            ...fixture.input.modelDecision,
            credential: {
                ownerUserId: 'user-1',
                source: 'personal',
                expiresAt: '2026-07-28T10:00:00.000Z',
            },
        },
    });

    const decision = WorkflowLlmExecutionDecisionSchema.parse(observedRun?.llmDecision);
    assert.deepEqual(decision.credential, {ownerUserId: 'user-1', source: 'personal'});
});

void test('catalog agent adapter preserves the exact durable mutation Tool runtime', async () => {
    const fixture = agentFixture();
    const toolBinding = {
        packageName: '@sprout/jira',
        packageVersion: '1.0.0',
        artifactDigest: digest('jira-artifact'),
        kind: 'tool' as const,
        id: fixture.tool.name,
        descriptorDigest: digest('jira-tool-descriptor'),
        handlerDigest: digest('jira-tool-handler'),
        handlerRuntime: 'live_nest' as const,
    };
    const mutationTool: McpToolDefinition = {
        ...fixture.tool,
        description: 'Update a Jira issue through durable dispatch.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        annotations: {readOnlyHint: false},
        packageRuntime: {
            toolBinding,
            surfaces: ['agent', 'workflow'],
            mutation: {
                toolId: toolBinding.id,
                toolBinding,
                capabilityDigest: toolBinding.descriptorDigest,
                requiredApproval: 'normal',
                requiredIntegrations: ['jira'],
            },
            parseInput: (input) => input,
            parseOutput: (output) => output,
        },
        handler: () => Promise.reject(
            new Error('Mutating package tools must use the durable dispatcher.'),
        ),
    };
    const capability = {
        name: mutationTool.name,
        readOnlyHint: false,
        requiredIntegration: mutationTool.requiredIntegration ?? null,
        requiredIntegrations: ['jira' as const],
        moduleId: 'jira',
        inputSchemaDigest: stableSha256(z.toJSONSchema(mutationTool.parameters, {
            target: 'draft-2020-12',
            io: 'input',
        })),
        packageRuntimeBinding: toolBinding,
    };
    const toolSnapshot = {
        ...capability,
        capabilityDigest: stableSha256(capability),
    };
    const snapshot = {
        ...fixture.input.agentSnapshot,
        tools: [toolSnapshot],
        toolCapabilityDigest: stableSha256([toolSnapshot]),
    };
    let admittedTool: McpToolDefinition | undefined;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: (input: AgentRunParams) => {
                admittedTool = input.workflowToolDefinitions?.[0];
                return Promise.resolve({
                    status: 'completed',
                    result: 'ok',
                    structuredResult: {ok: true},
                    sessionId: null,
                    continuation: {kind: 'none' as const},
                    runId: 1,
                    llmVariant: {
                        provider: fixture.decision.provider,
                        model: fixture.decision.model,
                        reasoningEffort: fixture.decision.reasoningEffort,
                    },
                });
            },
        } as unknown as AgentService,
        {
            byName: (name: string) => name === mutationTool.name
                ? mutationTool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await adapter.execute({
        ...fixture.input,
        agentSnapshot: snapshot,
        modelDecision: {
            ...fixture.input.modelDecision,
            toolCapabilityDigest: snapshot.toolCapabilityDigest,
        },
    });

    assert.equal(admittedTool, mutationTool);
    assert.deepEqual(admittedTool?.packageRuntime?.mutation, {
        toolId: toolBinding.id,
        toolBinding,
        capabilityDigest: toolBinding.descriptorDigest,
        requiredApproval: 'normal',
        requiredIntegrations: ['jira'],
    });
});

void test('agent adapter classifies only structured-output failures as retryable', async () => {
    const fixture = agentFixture();
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => Promise.resolve({
                status: 'failed',
                result: 'Malformed structured response.',
                failureKind: 'structured_output' as const,
                sessionId: null,
                runId: 1,
            }),
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name
                ? fixture.tool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute(fixture.input),
        (error: unknown) =>
            error instanceof WorkflowEngineAgentRetryableError
            && error.reason === 'structured_output',
    );
});

void test('agent adapter leaves unclassified failures terminal', async () => {
    const fixture = agentFixture();
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => Promise.resolve({
                status: 'failed',
                result: 'Unknown adapter failure.',
                sessionId: null,
                runId: 1,
            }),
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name
                ? fixture.tool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute(fixture.input),
        (error: unknown) =>
            error instanceof WorkflowEngineAdapterError
            && !(error instanceof WorkflowEngineAgentRetryableError),
    );
});

void test('agent adapter fails closed when a branch has no continuation attestation', async () => {
    const fixture = agentFixture();
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => Promise.resolve({
                status: 'completed',
                result: 'ok',
                structuredResult: {ok: true},
                sessionId: null,
                runId: 1,
                llmVariant: {
                    provider: fixture.decision.provider,
                    model: fixture.decision.model,
                    reasoningEffort: fixture.decision.reasoningEffort,
                },
            }),
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name
                ? fixture.tool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute({
            ...fixture.input,
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'continuation-parent',
                policy: 'required',
            },
            continuationBinding: {
                usage: 'workflow',
                bindingDigest: digest('session-binding'),
            },
        }),
        /did not attest its continuation outcome/u,
    );
});

void test('agent adapter rejects inconsistent continuation aliases', async () => {
    const fixture = agentFixture();
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => Promise.resolve({
                status: 'completed',
                result: 'ok',
                structuredResult: {ok: true},
                sessionId: 'different-continuation',
                continuation: {
                    kind: 'fresh' as const,
                    continuationId: 'continuation-child',
                },
                runId: 1,
                llmVariant: {
                    provider: fixture.decision.provider,
                    model: fixture.decision.model,
                    reasoningEffort: fixture.decision.reasoningEffort,
                },
            }),
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name
                ? fixture.tool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute({
            ...fixture.input,
            continuation: {kind: 'fresh', policy: 'required'},
            continuationBinding: {
                usage: 'workflow',
                bindingDigest: digest('session-binding'),
            },
        }),
        /inconsistent continuation identifiers/u,
    );
});

void test('agent adapter verifies a branch against the immutable continuation store', async () => {
    const fixture = agentFixture();
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const bindingDigest = digest('session-binding');
    const lineageInputs: AssertLlmContinuationLineageInput[] = [];
    const agentRuns: AgentRunParams[] = [];
    const continuations = {
        assertLineage(input: AssertLlmContinuationLineageInput) {
            lineageInputs.push(input);
            return Promise.resolve();
        },
    } as unknown as LlmContinuationStore;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: (input: AgentRunParams) => {
                agentRuns.push(input);
                return Promise.resolve({
                    status: 'completed',
                    result: 'ok',
                    structuredResult: {ok: true},
                    sessionId: childId,
                    continuation: {
                        kind: 'branched' as const,
                        sourceContinuationId: parentId,
                        continuationId: childId,
                    },
                    runId: 1,
                    llmVariant: {
                        provider: fixture.decision.provider,
                        model: fixture.decision.model,
                        reasoningEffort: fixture.decision.reasoningEffort,
                    },
                });
            },
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name
                ? fixture.tool
                : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        continuations,
    );

    const result = await adapter.execute({
        ...fixture.input,
        modelDecision: {
            ...fixture.input.modelDecision,
            runtimeMode: 'agent',
            credential: {
                ownerUserId: 'team-credential-owner',
                source: 'team',
            },
        },
        continuation: {
            kind: 'branch',
            sourceContinuationId: parentId,
            policy: 'required',
        },
        continuationBinding: {usage: 'workflow', bindingDigest},
    });

    assert.deepEqual(result.continuation, {
        kind: 'branched',
        sourceContinuationId: parentId,
        continuationId: childId,
    });
    assert.equal(agentRuns[0]?.mode, 'agent');
    assert.equal(agentRuns[0]?.restrictNativeTools, true);
    assert.deepEqual(lineageInputs, [{
        childId,
        parentId,
        usage: 'workflow',
        provider: 'codex',
        model: fixture.decision.model,
        runtimeMode: 'cli',
        principalUserId: 'user-1',
        credentialOwnerUserId: 'team-credential-owner',
        credentialSource: 'team',
        teamId: 'team-1',
        bindingDigest,
        agentName: fixture.input.agentName,
        scopeId: 'workflow:run-1:read',
    }]);
});

void test('catalog agent adapter fails closed when the exact admitted binding changed', async () => {
    const fixture = agentFixture();
    let agentCalled = false;
    const agents = {
        run: () => {
            agentCalled = true;
            throw new Error('agent must not run');
        },
    } as unknown as AgentService;
    const tools = {
        byName: (name: string) => name === fixture.tool.name ? fixture.tool : undefined,
    } as unknown as ToolRegistryService;
    const credentials = {
        resolveBoundCredential: () => Promise.resolve(null),
    } as unknown as IntegrationCredentialService;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        agents,
        tools,
        credentials,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute(fixture.input),
        /exact integration credential is unavailable or changed after workflow admission/u,
    );
    assert.equal(agentCalled, false);
});

void test('catalog agent adapter validates model decision digests before credential resolution', async () => {
    const fixture = agentFixture();
    let credentialResolutionCalled = false;
    const agents = {
        run: () => Promise.reject(new Error('agent must not run')),
    } as unknown as AgentService;
    const tools = {
        byName: (name: string) => name === fixture.tool.name ? fixture.tool : undefined,
    } as unknown as ToolRegistryService;
    const credentials = {
        resolveBoundCredential: () => {
            credentialResolutionCalled = true;
            return Promise.resolve(fixture.resolvedCredential);
        },
    } as unknown as IntegrationCredentialService;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        agents,
        tools,
        credentials,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute({
            ...fixture.input,
            modelDecision: {
                ...fixture.decision,
                agentConfigDigest: digest('changed-agent-config'),
            },
        }),
        /immutable model decision does not belong/u,
    );
    assert.equal(credentialResolutionCalled, false);
});

void test('catalog agent adapter rejects a snapshot from another workflow', async () => {
    const fixture = agentFixture();
    let agentCalled = false;
    const adapter = new DefaultWorkflowEngineAgentAdapter(
        {
            run: () => {
                agentCalled = true;
                return Promise.reject(new Error('agent must not run'));
            },
        } as unknown as AgentService,
        {
            byName: (name: string) => name === fixture.tool.name ? fixture.tool : undefined,
        } as unknown as ToolRegistryService,
        {
            resolveBoundCredential: () => Promise.resolve(fixture.resolvedCredential),
        } as unknown as IntegrationCredentialService,
        NO_CONTINUATIONS,
    );

    await assert.rejects(
        adapter.execute({
            ...fixture.input,
            agentSnapshot: {
                ...fixture.input.agentSnapshot,
                workflowName: 'other.workflow',
            },
        }),
        /immutable config snapshot is inconsistent/u,
    );
    assert.equal(agentCalled, false);
});

void test('catalog Tool adapter preserves empty credentials, context, and output', async () => {
    const observedInputs: unknown[] = [];
    const observedContexts: McpToolContext[] = [];
    const tool: McpToolDefinition = {
        name: 'read_jira_issue',
        description: 'Read one Jira issue.',
        parameters: z.object({issueKey: z.string()}).strict(),
        output: z.object({ok: z.boolean()}).strict(),
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: ['catalog.workflow']},
        annotations: {readOnlyHint: true},
        module: {
            moduleId: '@sprout/jira',
            kind: 'tool',
            capability: 'read_jira_issue',
        },
        handler: (input, context) => {
            observedInputs.push(input);
            observedContexts.push(context);
            return Promise.resolve({ok: true});
        },
    };
    const observedModuleAccess:
        Array<Parameters<TeamModulePolicyService['assertAccess']>[0]> = [];
    const adapter = new DefaultWorkflowEngineToolAdapter(
        {
            byName: (name: string) => name === tool.name ? tool : undefined,
        } as unknown as ToolRegistryService,
        {} as IntegrationCredentialService,
        {
            assertAccess: (input: Parameters<TeamModulePolicyService['assertAccess']>[0]) => {
                observedModuleAccess.push(input);
            },
        } as unknown as TeamModulePolicyService,
        {} as ModuleRef,
    );
    const input: WorkflowEngineToolAdapterInput = {
        ...adapterContext(),
        toolName: tool.name,
        data: {issueKey: 'PAY-1'},
        descriptor: {
            toolId: tool.name,
            effect: 'read',
            idempotent: true,
            descriptorDigest: digest('jira-tool-descriptor'),
            requiredApproval: null,
            surfaces: ['workflow'],
            integrationIds: [],
            packageRuntimeBinding: null,
            input: compiledContract('read-jira-issue-input'),
            inspection: null,
            output: compiledContract('read-jira-issue-output'),
        },
        connectionBindings: {
            selectors: {
                jira: {source: 'user'},
                gitlab: {source: 'team', alias: 'engineering', fallback: 'none'},
            },
            integrations: [{bindingRef: digest('unrelated')}],
        },
    };

    assert.deepEqual(await adapter.execute(input), {ok: true});
    assert.deepEqual(observedInputs, [{issueKey: 'PAY-1'}]);
    assert.deepEqual(observedModuleAccess, [{
        moduleId: '@sprout/jira',
        kind: 'tool',
        capability: 'read_jira_issue',
        teamId: 'team-1',
    }]);
    const context = observedContexts[0];
    assert.ok(context);
    assert.deepEqual(context.origin, {
        kind: 'workflow',
        workflowName: 'catalog.workflow',
        runId: 'run-1',
        stepId: 'read',
    });
    assert.equal(context.signal, input.signal);
    assert.equal(context.userId, 'user-1');
    assert.equal(context.teamId, 'team-1');
    assert.equal(context.workflowName, 'catalog.workflow');
    assert.equal(context.scopeId, 'workflow:run-1:read');
    assert.equal(context.scopeSource, 'workflow');
    assert.deepEqual(context.credentials, {});
    assert.equal(context.workflowRun?.id, 'run-1');
    assert.equal(context.workflowRun?.nodeId, 'read');
    assert.equal(context.workflowRun?.executionEpoch, 2);
    assert.deepEqual(
        context.workflowRun?.packageInvocationConfigs,
        input.packageInvocationConfigs,
    );
    await assert.rejects(
        adapter.execute({...input, workflowName: 'other.workflow'}),
        /not visible/u,
    );
    assert.equal(observedInputs.length, 1);
    assert.equal(observedContexts.length, 1);
});

function workflowMount(access: WorkflowAgentRuntimeMount['access']): WorkflowAgentRuntimeMount {
    return {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'scm-workspace',
        owner: {kind: 'workflow', id: 'child-run'},
        target: '/workspace',
        access,
    };
}

function managedMountAgentFixture(
    staticAccess: AgentRuntimeMount['access'],
    dynamicAccess: WorkflowAgentRuntimeMount['access'],
): ReturnType<typeof agentFixture> {
    const fixture = agentFixture();
    const agentConfig = AgentConfigSchema.parse({
        ...fixture.input.agentSnapshot.config,
        runtime: {
            mode: 'agent',
            cwd: '/workspace',
            mounts: [{
                name: 'SCM-WORKSPACE',
                target: '/workspace',
                access: staticAccess,
            }],
        },
    });
    const config = JSON.parse(stableJson(agentConfig)) as Record<string, WorkflowValue>;
    const agentSnapshot: WorkflowEngineAgentSnapshot = {
        ...fixture.input.agentSnapshot,
        config,
        configDigest: stableSha256(config),
    };
    return {
        ...fixture,
        input: {
            ...fixture.input,
            runId: 'root-run',
            agentSnapshot,
            modelDecision: {
                ...fixture.input.modelDecision,
                agentConfigDigest: agentSnapshot.configDigest,
                runtimeMode: 'agent',
            },
            runtimeMounts: [workflowMount(dynamicAccess)],
        },
    };
}

function agentFixture(canonicalTeam = false): {
    tool: {
        name: string;
        parameters: z.ZodObject<{issueKey: z.ZodString}>;
        annotations: {readOnlyHint: true};
        requiredIntegration: 'jira';
        requiredIntegrations: readonly ['jira'];
    };
    binding: WorkflowEngineIntegrationCredentialBinding;
    resolvedCredential: ResolvedIntegrationCredentialBinding;
    decision: WorkflowEngineModelDecision;
    input: WorkflowEngineAgentAdapterInput;
} {
    const agentConfig = AgentConfigSchema.parse({
        schemaVersion: 2,
        name: 'catalog-agent',
        identity: {
            description: 'Catalog runtime adapter test agent.',
            task: 'Return a structured result.',
        },
        llm: {profile: 'fast'},
        runtime: {mode: 'direct'},
        tools: ['read_jira_issue'],
        requiredIntegrations: ['jira'],
    });
    const tool = {
        name: 'read_jira_issue',
        parameters: z.object({issueKey: z.string()}).strict(),
        annotations: {readOnlyHint: true as const},
        requiredIntegration: 'jira' as const,
        requiredIntegrations: ['jira'] as const,
        module: {
            moduleId: 'jira',
            kind: 'tool' as const,
            capability: 'read_jira_issue',
        },
    };
    const capability = {
        name: tool.name,
        readOnlyHint: true as const,
        requiredIntegration: tool.requiredIntegration,
        requiredIntegrations: [...tool.requiredIntegrations],
        moduleId: 'jira',
        inputSchemaDigest: stableSha256(z.toJSONSchema(tool.parameters, {
            target: 'draft-2020-12',
            io: 'input',
        })),
        packageRuntimeBinding: null,
    };
    const toolSnapshot = {
        ...capability,
        capabilityDigest: stableSha256(capability),
    };
    const config = JSON.parse(stableJson(agentConfig)) as Record<string, WorkflowValue>;
    const snapshot: WorkflowEngineAgentSnapshot = {
        workflowName: 'catalog.workflow',
        name: agentConfig.name,
        config,
        configDigest: stableSha256(config),
        requiredIntegrations: [...agentConfig.requiredIntegrations].sort(),
        tools: [toolSnapshot],
        toolCapabilityDigest: stableSha256([toolSnapshot]),
    };
    const immutableBinding = {
        workflowAlias: 'tracker',
        provider: 'jira' as const,
        connectionId: 'connection-jira-1',
        connectionReference: {
            provider: 'jira' as const,
            scope: canonicalTeam ? {kind: 'team' as const, id: 'team-1'} : {kind: 'user' as const, id: 'user-1'},
            connectionRef: 'jira-ref-1',
        },
        packageBinding: {
            packageName: '@sprout/jira',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialRevision: '2026-07-28T08:00:00.000Z',
        credentialDigest: digest('credential'),
        credentialOwnerUserId: 'user-1',
        audit: {
            source: canonicalTeam ? 'team' as const : 'user' as const,
            ...(canonicalTeam ? {teamId: 'team-1'} : {}),
            provider: 'jira' as const,
        },
    };
    const bindingRef = stableSha256({
        kind: 'workflow_integration_binding',
        workflowAlias: immutableBinding.workflowAlias,
        provider: immutableBinding.provider,
        connectionId: immutableBinding.connectionId,
        connectionReference: immutableBinding.connectionReference,
        packageBinding: immutableBinding.packageBinding,
        credentialOwnerUserId: immutableBinding.credentialOwnerUserId,
        credentialRevision: immutableBinding.credentialRevision,
        credentialDigest: immutableBinding.credentialDigest,
    });
    const binding = {
        ...immutableBinding,
        bindingRef,
        authType: 'pat_bearer',
        accountId: null,
        scopes: null,
    };
    const resolvedCredential: ResolvedIntegrationCredentialBinding = {
        ...immutableBinding,
        authType: 'pat_bearer',
        accessToken: 'secret-access-token',
        scopes: null,
        isUserOwned: !canonicalTeam,
        accountId: null,
        integrationConfig: {},
    };
    const decision: WorkflowEngineModelDecision = {
        workflowName: 'catalog.workflow',
        stepId: 'read',
        agentName: agentConfig.name,
        agentConfigDigest: snapshot.configDigest,
        toolCapabilityDigest: snapshot.toolCapabilityDigest,
        allowedToolNames: [tool.name],
        integrationBindingRefs: [bindingRef],
        provider: 'openai',
        model: 'gpt-5.5-mini',
        runtimeMode: 'direct',
        reasoningEffort: null,
        parameters: null,
        independenceGroupId: null,
        credential: {
            ownerUserId: 'user-1',
            source: 'personal',
        },
    };
    return {
        tool,
        binding,
        resolvedCredential,
        decision,
        input: {
            ...adapterContext(),
            workflowName: decision.workflowName,
            stepId: decision.stepId,
            agentName: agentConfig.name,
            data: {issueKey: 'PAY-1'},
            connectionBindings: {
                selectors: {
                    jira: {source: 'user'},
                    gitlab: {source: 'team', alias: 'engineering', fallback: 'none'},
                },
                integrations: [
                    binding,
                    {bindingRef: digest('unrelated-global-binding')},
                ],
            },
            modelDecision: decision,
            agentSnapshot: snapshot,
            outputSchema: {
                type: 'object',
                required: ['ok'],
                properties: {ok: {type: 'boolean'}},
                additionalProperties: false,
            },
            continuation: {kind: 'disabled'},
            continuationBinding: {usage: 'workflow', bindingDigest: null},
            providerBudget: PROVIDER_BUDGET,
            toolBudget: TOOL_BUDGET,
        },
    };
}

function adapterContext(): WorkflowEngineAdapterContext {
    return {
        runId: 'run-1',
        workflowName: 'catalog.workflow',
        stepId: 'read',
        userId: 'user-1',
        teamId: 'team-1',
        context: {},
        connectionBindings: {},
        integrationAliases: {jira: 'tracker'},
        executionEpoch: 2,
        leaseToken: 'lease-1',
        stepAttemptId: 17,
        runStartedAt: null,
        catalogSnapshotId: 'catalog-snapshot-1',
        packageModuleArtifacts: [],
        packageInvocationConfigs: [{
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            artifactDigest: digest('package-artifact'),
            schemaRevision: digest('package-config-schema'),
            configRevision: digest('package-config-value'),
            config: {endpoint: 'https://original.example.test'},
        }],
        workflowDigest: digest('workflow'),
        capabilityDigest: digest('capability'),
        policyDigest: digest('policy'),
        approvalAdmission: {
            policy: {
                mode: 'approvals_for_all',
                allowedModes: [
                    'full_auto',
                    'critical_only',
                    'approvals_for_all',
                ],
            },
            policyDigest: digest('policy'),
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
            contextDigest: digest('approval-context'),
        },
        rootWorkflowSource: 'catalog-v1' as const,
        signal: new AbortController().signal,
    };
}

function digest(value: string): `sha256:${string}` {
    return `sha256:${Buffer.from(value).toString('hex').padEnd(64, '0').slice(0, 64)}`;
}

function compiledContract(name: string): {
    contractId: string;
    schemaDigest: `sha256:${string}`;
    effectiveSchemaId: string;
} {
    const contractId = `sprout://contracts/${name}`;
    const schemaDigest = digest(`${name}-schema`);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
    };
}
