import {Injectable, Optional} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {z, type ZodType} from 'zod';
import {
    IntegrationProviderIdSchema,
    type IntegrationProviderId,
    type McpToolGrant,
    WorkflowCredentialSelectionSchema,
    type McpWorkflowRunContext,
} from '@sprout/sdk';
import {
    AgentConfigSchema,
    type AgentConfig,
    type AgentRuntimeMount,
    type WorkflowAgentRuntimeMount,
} from '../../../agent-configs/schemas/agent-config.schema';
import type {AgentChatContext} from '../../../agents/runtime/base-agent';
import {AgentService} from '../../../agents/runtime/agent.service';
import {ContinuationOutcomeSchema} from '../../../agents/llm/continuations/continuation.contracts';
import {LlmContinuationStore} from '../../../agents/llm/sessions/llm-continuation.store';
import {toExecutorProvider} from '../../../agents/llm/contracts/workflow-llm-decision';
import {
    IntegrationCredentialService,
    type ResolvedIntegrationCredentialBinding,
} from '../../../identity/auth/integration-credential.service';
import type {McpToolContext, McpToolDefinition} from '../../../mcp/contracts/mcp-tool.types';
import {deliveredReferences, MemoryHistoryService} from '../../../memory/history/memory-history.service';
import {ToolRegistryService} from '../../../mcp/tools/tool-registry.service';
import {assertToolWorkflowVisibility} from '../../../mcp/tools/tool-surfaces';
import {
    userContext,
    type BoundIntegrationCredential,
} from '../../../identity/auth/user-context';
import {TeamModulePolicyService} from '../../../modules';
import {
    WorkflowEngineIntegrationCredentialBindingSchema,
    type WorkflowEngineIntegrationCredentialBinding,
} from '../action-admission';
import {isWorkflowCommunicationTool} from '../../../mcp/contracts/workflow-communication-tools';
import {
    stableJson,
    stableSha256,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../common';
import {
    WorkflowEngineAgentRetryableError,
    type WorkflowEngineAdapterContext,
    type WorkflowEngineAgentAdapter,
    type WorkflowEngineAgentAdapterInput,
    type WorkflowEngineAgentAdapterResult,
    type WorkflowEngineToolAdapter,
    type WorkflowEngineToolAdapterInput,
    type WorkflowEngineStepCredentialAuthority,
} from './runtime-contracts';
import type {PackageRuntimeBridgeService} from '../../runtime/package-runtime-bridge.service';
import type {NodeRunnerContext} from '../../runtime/node-runner';

export const WORKFLOW_PACKAGE_TOOL_RUNTIME = Symbol('WORKFLOW_PACKAGE_TOOL_RUNTIME');

export type WorkflowPackageToolRuntime = Pick<
    PackageRuntimeBridgeService,
    'runReadTool'
>;

export * from './runtime-contracts';

export class WorkflowEngineAdapterError extends Error {
    override readonly name = 'WorkflowEngineAdapterError';
}

export function resolveWorkflowAgentRuntimeMounts(
    staticMounts: readonly AgentRuntimeMount[],
    dynamicMounts: readonly WorkflowAgentRuntimeMount[] | undefined,
): readonly AgentRuntimeMount[] {
    if (dynamicMounts === undefined) return staticMounts;
    return dynamicMounts.map((mount) => {
        const staticMount = staticMounts.find((candidate) => (
            normalizeStorageMountName(candidate.name) === normalizeStorageMountName(mount.name)
            && candidate.target === mount.target
        ));
        if (staticMount !== undefined) {
            if (staticMount.id !== undefined && staticMount.id !== mount.id) {
                throw new WorkflowEngineAdapterError(
                    `Dynamic storage mount "${mount.name}" does not match the static storage id.`,
                );
            }
            if (staticMount.owner !== undefined && !sameStorageOwner(staticMount.owner, mount.owner)) {
                throw new WorkflowEngineAdapterError(
                    `Dynamic storage mount "${mount.name}" does not match the static storage owner.`,
                );
            }
        }
        if (mount.access === 'readOnly') return mount;
        if (staticMount === undefined || staticMount.access !== 'readWrite') {
            throw new WorkflowEngineAdapterError(
                `Dynamic readWrite storage mount "${mount.name}" at "${mount.target}" `
                + 'must match an existing static readWrite mount.',
            );
        }
        return mount;
    });
}

@Injectable()
export class DefaultWorkflowEngineToolAdapter implements WorkflowEngineToolAdapter {
    constructor(
        private readonly tools: ToolRegistryService,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly modulePolicies: TeamModulePolicyService,
        private readonly moduleRef: ModuleRef,
        @Optional() private readonly memoryHistory?: MemoryHistoryService,
    ) {}

    async execute(input: WorkflowEngineToolAdapterInput): Promise<WorkflowValue> {
        throwIfAborted(input.signal);
        if (input.descriptor.effect !== 'read') {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" is mutating and must execute `
                + 'through the exact action-set protocol.',
            );
        }
        if (
            input.descriptor.toolId !== input.toolName
            || !input.descriptor.surfaces.includes('workflow')
        ) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" has an invalid immutable descriptor.`,
            );
        }
        const credentialAuthority = await this.resolveCredentialAuthority(input);
        const result = await this.executeRegisteredTool(input, credentialAuthority);
        throwIfAborted(input.signal);
        const output = parseWorkflowValue(
            result,
            `Workflow Tool "${input.toolName}" returned a non-JSON value.`,
        );
        if (input.toolName.startsWith('memory_')) {
            const deliveryId = `workflow-tool:${input.runId}:${input.stepId}:${input.stepAttemptId}`;
            await this.memoryHistory?.recordDelivery(workflowToolContext(input, credentialAuthority), output,
                deliveredReferences(output), deliveryId, 'workflow_step', deliveryId);
        }
        return output;
    }

    private async executeRegisteredTool(
        input: WorkflowEngineToolAdapterInput,
        credentialAuthority: WorkflowEngineStepCredentialAuthority,
    ): Promise<unknown> {
        const binding = input.descriptor.packageRuntimeBinding;
        const definition = this.tools.byName(input.toolName, binding ?? undefined);
        if (
            definition === undefined
            || definition.effect !== 'read'
            || definition.surfaces?.includes('workflow') !== true
        ) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" is unavailable on the workflow surface.`,
            );
        }
        if (
            (binding === null) !== (definition.packageRuntime === undefined)
            || definition.packageRuntime?.toolBinding.descriptorDigest
                !== binding?.descriptorDigest
        ) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" no longer matches its exact binding.`,
            );
        }
        assertWorkflowToolVisibility(definition, input);
        const moduleRef = definition.module ?? {
            moduleId: moduleId(input.toolName),
            kind: 'tool' as const,
            capability: input.toolName,
        };
        this.modulePolicies.assertAccess({
            moduleId: moduleRef.moduleId,
            kind: 'tool',
            capability: moduleRef.capability,
            ...(input.teamId === null ? {} : {teamId: input.teamId}),
        });
        if (binding !== null) {
            return this.packageRuntimeBridge().runReadTool(
                binding,
                input.data,
                packageNodeContext(input),
                credentialAuthority.boundCredentials,
            );
        }
        const output = await userContext.run({
            userId: input.userId,
            workflowName: input.workflowName,
            credentials: credentialAuthority.selectors,
            boundIntegrationCredentials: credentialAuthority.boundCredentials,
        }, () => definition.handler(input.data, workflowToolContext(input, credentialAuthority)));
        return definition.output === undefined ? output : definition.output.parse(output);
    }

    private packageRuntimeBridge(): WorkflowPackageToolRuntime {
        try {
            return this.moduleRef.get<WorkflowPackageToolRuntime>(
                WORKFLOW_PACKAGE_TOOL_RUNTIME,
                {strict: false},
            );
        } catch {
            throw new WorkflowEngineAdapterError(
                'The exact package Tool runtime bridge is unavailable.',
            );
        }
    }

    private async resolveCredentialAuthority(
        input: WorkflowEngineToolAdapterInput,
    ): Promise<WorkflowEngineStepCredentialAuthority> {
        const providers = [...new Set(input.descriptor.integrationIds)]
            .sort()
            .map((provider) => IntegrationProviderIdSchema.parse(provider));
        if (providers.length === 0) return EMPTY_CREDENTIAL_AUTHORITY;
        if (input.descriptor.packageRuntimeBinding === null && providers.length > 0) {
            throw new WorkflowEngineAdapterError(
                `Host workflow Tool "${input.toolName}" cannot declare package integrations.`,
            );
        }
        if (input.userId === null) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" cannot resolve admitted integration `
                + 'bindings without the exact workflow caller.',
            );
        }
        const rawBindings = input.connectionBindings.integrations;
        if (!Array.isArray(rawBindings)) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" immutable integration bindings are unavailable.`,
            );
        }
        const boundCredentials = new Map<
            IntegrationProviderId,
            BoundIntegrationCredential
        >();
        const selectorEntries: Array<readonly [IntegrationProviderId, unknown]> = [];
        for (const provider of providers) {
            const workflowAlias = integrationAliasValue(input.integrationAliases, provider);
            if (workflowAlias === undefined) {
                throw new WorkflowEngineAdapterError(
                    `Workflow Tool "${input.toolName}" has no immutable alias binding for `
                    + `integration "${provider}".`,
                );
            }
            const matches = rawBindings
                .map((value) => WorkflowEngineIntegrationCredentialBindingSchema.safeParse(value))
                .filter((candidate) => candidate.success
                    && candidate.data.provider === provider
                    && (candidate.data.workflowAlias ?? candidate.data.provider) === workflowAlias);
            if (matches.length !== 1 || !matches[0].success) {
                throw new WorkflowEngineAdapterError(
                    `Workflow Tool "${input.toolName}" exact integration binding for `
                    + `"${provider}" is missing or duplicated.`,
                );
            }
            const binding = matches[0].data;
            let resolved: ResolvedIntegrationCredentialBinding | null;
            try {
                resolved = await this.integrationCredentials.resolveBoundCredential({
                    callerUserId: input.userId,
                    workflowName: input.workflowName,
                    binding,
                });
            } catch {
                resolved = null;
            }
            if (resolved === null
                || resolved.provider !== binding.provider
                || resolved.authType !== binding.authType
                || resolved.accountId !== binding.accountId
                || resolved.scopes !== binding.scopes) {
                throw new WorkflowEngineAdapterError(
                    `Workflow Tool "${input.toolName}" exact integration credential `
                    + `"${provider}" is unavailable or changed after workflow admission.`,
                );
            }
            boundCredentials.set(provider, {
                ...resolved,
                admittedBindingRef: binding.bindingRef,
                admittedWorkflowAlias: binding.workflowAlias ?? binding.provider,
            });
            selectorEntries.push([provider, credentialSelector(binding)]);
        }
        const selectors = WorkflowCredentialSelectionSchema.safeParse(
            Object.fromEntries(selectorEntries),
        );
        if (!selectors.success || boundCredentials.size !== providers.length) {
            throw new WorkflowEngineAdapterError(
                `Workflow Tool "${input.toolName}" exact integration credential selectors `
                + 'are invalid.',
            );
        }
        return {selectors: selectors.data, boundCredentials};
    }
}

@Injectable()
export class DefaultWorkflowEngineAgentAdapter implements WorkflowEngineAgentAdapter {
    constructor(
        private readonly agents: AgentService,
        private readonly tools: ToolRegistryService,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly continuations: LlmContinuationStore,
    ) {}

    async execute(input: WorkflowEngineAgentAdapterInput): Promise<WorkflowEngineAgentAdapterResult> {
        throwIfAborted(input.signal);
        const {agentConfig, toolDefinitions: snapshotToolDefinitions} =
            this.validateAgentSnapshot(input);
        const runtimeMounts = agentConfig.runtime.mode === 'agent'
            ? resolveWorkflowAgentRuntimeMounts(agentConfig.runtime.mounts, input.runtimeMounts)
            : undefined;
        assertMatchingModelDecision(input);
        const allowedToolNames = new Set(input.modelDecision.allowedToolNames);
        const toolDefinitions = snapshotToolDefinitions.filter(({name}) =>
            allowedToolNames.has(name)
        );
        const credentialAuthority = await this.resolveCredentialAuthority(input);
        throwIfAborted(input.signal);
        const workflowToolGrants = toolDefinitions.map<McpToolGrant>(({name}) => ({
            name,
            approval: 'none',
            lockedArgs: {},
        }));
        const result = await this.agents.run({
            agentName: input.agentName,
            agentConfig,
            mode: input.modelDecision.runtimeMode,
            ...(agentConfig.runtime.mode === 'direct'
                && input.modelDecision.runtimeMode === 'agent'
                ? {restrictNativeTools: true}
                : {}),
            prompt: buildAgentPrompt(input),
            forwardedMemory: forwardedAgentMemory(input),
            scopeId: `workflow:${input.runId}:${input.stepId}`,
            scopeSource: 'workflow',
            continuation: input.continuation,
            continuationBinding: input.continuationBinding,
            llmDecision: toAgentLlmDecision(input),
            responseSchema: {...input.outputSchema},
            userId: input.userId,
            teamId: input.teamId,
            chat: buildAgentChatContext(input),
            signal: input.signal,
            workflowRun: buildWorkflowRunContext(input),
            workflowName: input.workflowName,
            ...(input.toolMode === undefined ? {} : {toolMode: input.toolMode}),
            ...(input.delegates === undefined ? {} : {delegates: input.delegates}),
            integrationCredentials: credentialAuthority.selectors,
            boundIntegrationCredentials: credentialAuthority.boundCredentials,
            workflowToolGrants,
            workflowToolDefinitions: toolDefinitions,
            workflowToolBudget: input.toolBudget,
            providerBudget: input.providerBudget,
            ...(agentConfig.runtime.mode === 'agent'
                && input.modelDecision.runtimeMode === 'agent'
                ? {
                    cwd: agentConfig.runtime.cwd,
                    mounts: runtimeMounts ?? agentConfig.runtime.mounts,
                    ...(agentConfig.runtime.network !== undefined
                        ? {network: agentConfig.runtime.network}
                        : {}),
                }
                : {}),
        });
        throwIfAborted(input.signal);

        if (result.status !== 'completed') {
            if (result.failureKind === 'structured_output') {
                throw new WorkflowEngineAgentRetryableError(
                    `Agent "${input.agentName}" returned invalid structured output at `
                    + `workflow step "${input.stepId}".`,
                    'structured_output',
                );
            }
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" failed at workflow step "${input.stepId}": `
                + (result.result ?? 'unknown agent failure'),
            );
        }
        if (
            result.llmVariant?.provider !== input.modelDecision.provider
            || result.llmVariant.model !== input.modelDecision.model
            || result.llmVariant.reasoningEffort !== input.modelDecision.reasoningEffort
        ) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" did not execute the immutable model decision `
                + `${input.modelDecision.provider}/${input.modelDecision.model}.`,
            );
        }
        if (result.structuredResult === undefined) {
            throw new WorkflowEngineAgentRetryableError(
                `Agent "${input.agentName}" returned no structured output for step "${input.stepId}".`,
                'structured_output',
            );
        }

        const continuation = ContinuationOutcomeSchema.safeParse(result.continuation);
        if (!continuation.success) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" did not attest its continuation outcome for `
                + `workflow step "${input.stepId}".`,
            );
        }
        const actualContinuation = continuation.data;
        const actualContinuationId = actualContinuation.kind === 'none'
            ? null
            : actualContinuation.continuationId;
        if (result.sessionId !== actualContinuationId) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" returned inconsistent continuation identifiers for `
                + `workflow step "${input.stepId}".`,
            );
        }
        await this.assertContinuationLineage(
            input,
            agentConfig,
            actualContinuation,
        );

        let output: WorkflowValue;
        try {
            output = parseWorkflowValue(
                result.structuredResult,
                `Agent "${input.agentName}" returned a non-JSON structured value.`,
            );
        } catch (error) {
            throw new WorkflowEngineAgentRetryableError(
                `Agent "${input.agentName}" returned a non-JSON structured value.`,
                'structured_output',
                error,
            );
        }
        return {
            output,
            continuation: actualContinuation,
        };
    }

    private async assertContinuationLineage(
        input: WorkflowEngineAgentAdapterInput,
        agentConfig: AgentConfig,
        outcome: WorkflowEngineAgentAdapterResult['continuation'],
    ): Promise<void> {
        const request = input.continuation;
        if (request.kind === 'disabled') {
            if (outcome.kind !== 'none') {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" returned a continuation for stateless workflow `
                    + `step "${input.stepId}".`,
                );
            }
            return;
        }
        if (outcome.kind === 'none') {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" returned no continuation for active workflow step `
                + `"${input.stepId}".`,
            );
        }
        let parentId: string | null;
        if (outcome.kind === 'fresh') {
            if (request.kind === 'branch' && request.policy === 'required') {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" returned a fresh continuation for required `
                    + `branch step "${input.stepId}".`,
                );
            }
            parentId = null;
        } else {
            if (
                request.kind !== 'branch'
                || outcome.sourceContinuationId !== request.sourceContinuationId
                || outcome.continuationId === outcome.sourceContinuationId
            ) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" returned an invalid branch lineage for `
                    + `workflow step "${input.stepId}".`,
                );
            }
            parentId = request.sourceContinuationId;
        }
        const provider = toExecutorProvider(input.modelDecision.provider);
        const runtimeMode = input.modelDecision.runtimeMode === 'direct' ? 'api' : 'cli';
        const scopeId = `workflow:${input.runId}:${input.stepId}`;
        await this.continuations.assertLineage({
            childId: outcome.continuationId,
            parentId,
            usage: 'workflow',
            provider,
            model: input.modelDecision.model,
            runtimeMode,
            principalUserId: input.userId,
            credentialOwnerUserId: input.modelDecision.credential.ownerUserId,
            credentialSource: input.modelDecision.credential.source,
            teamId: input.teamId,
            bindingDigest: input.continuationBinding.bindingDigest,
            agentName: input.agentName,
            scopeId,
        });
    }

    private validateAgentSnapshot(input: WorkflowEngineAgentAdapterInput): {
        agentConfig: AgentConfig;
        toolDefinitions: McpToolDefinition[];
    } {
        const snapshot = input.agentSnapshot;
        if (
            snapshot.workflowName !== input.workflowName
            || snapshot.name !== input.agentName
            || stableSha256(snapshot.config) !== snapshot.configDigest
        ) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.workflowName}.${input.agentName}" immutable config snapshot `
                + 'is inconsistent.',
            );
        }
        const agentConfig = AgentConfigSchema.parse(snapshot.config);
        if (agentConfig.name !== input.agentName) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" immutable config belongs to "${agentConfig.name}".`,
            );
        }
        if (stableJson(snapshot.requiredIntegrations)
            !== stableJson([...agentConfig.requiredIntegrations].sort())) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" immutable integration capability envelope `
                + 'is inconsistent.',
            );
        }
        const toolDefinitions = snapshot.tools.map((persisted) => {
            const current = this.tools.byName(
                persisted.name,
                persisted.packageRuntimeBinding ?? undefined,
            );
            if (
                current === undefined
                || current.annotations?.readOnlyHint !== persisted.readOnlyHint
            ) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" tool "${persisted.name}" is unavailable or no `
                    + 'longer matches its immutable Tool binding.',
                );
            }
            return current;
        });
        const currentCapabilities = toolDefinitions.map((current) => {
            const capability = {
                name: current.name,
                readOnlyHint: current.annotations?.readOnlyHint,
                ...(isWorkflowCommunicationTool(current.name)
                    ? {workflowCommunication: true as const}
                    : {}),
                requiredIntegration: current.requiredIntegration ?? null,
                requiredIntegrations: [...(current.requiredIntegrations ?? [])].sort(),
                moduleId: current.module?.moduleId ?? moduleId(current.name),
                inputSchemaDigest: stableSha256(zodInputSchema(current.parameters)),
                packageRuntimeBinding: current.packageRuntime?.toolBinding ?? null,
            };
            const persisted = snapshot.tools.find(({name}) => name === current.name);
            if (
                persisted === undefined
                || stableSha256(capability) !== persisted.capabilityDigest
            ) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" tool "${current.name}" capability changed `
                    + 'after workflow admission.',
                );
            }
            return {...capability, capabilityDigest: persisted.capabilityDigest};
        });
        if (stableSha256(currentCapabilities) !== snapshot.toolCapabilityDigest) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" immutable tool envelope is inconsistent.`,
            );
        }
        return {agentConfig, toolDefinitions};
    }

    private async resolveCredentialAuthority(
        input: WorkflowEngineAgentAdapterInput,
    ): Promise<WorkflowEngineStepCredentialAuthority> {
        const expectedProviders = requiredAgentIntegrationProviders(input);
        const bindingRefs = input.modelDecision.integrationBindingRefs;
        if (bindingRefs.length !== expectedProviders.length
            || new Set(bindingRefs).size !== bindingRefs.length) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" immutable integration binding envelope is inconsistent.`,
            );
        }
        if (bindingRefs.length === 0) return EMPTY_CREDENTIAL_AUTHORITY;
        if (input.userId === null) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" cannot resolve admitted integration bindings `
                + 'without the exact workflow caller.',
            );
        }

        const rawBindings = input.connectionBindings.integrations;
        if (!Array.isArray(rawBindings)) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" immutable integration bindings are unavailable.`,
            );
        }
        const boundCredentials = new Map<
            IntegrationProviderId,
            BoundIntegrationCredential
        >();
        const selectorEntries: Array<readonly [IntegrationProviderId, unknown]> = [];

        for (const [index, bindingRef] of bindingRefs.entries()) {
            const provider = expectedProviders[index];
            const workflowAlias = integrationAliasValue(input.integrationAliases, provider);
            if (workflowAlias === undefined) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" has no immutable alias binding for `
                    + `integration "${provider}".`,
                );
            }
            const candidates = rawBindings.filter((value) =>
                isRecord(value) && value.bindingRef === bindingRef
            );
            if (candidates.length !== 1) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" exact integration binding is missing or duplicated.`,
                );
            }
            const parsed = WorkflowEngineIntegrationCredentialBindingSchema.safeParse(candidates[0]);
            if (!parsed.success || persistedIntegrationBindingRef(parsed.data) !== bindingRef) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" exact integration binding is invalid.`,
                );
            }
            const binding = parsed.data;
            if (
                binding.provider !== provider
                || (binding.workflowAlias ?? binding.provider) !== workflowAlias
            ) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" integration binding order does not match its `
                    + 'immutable capability envelope.',
                );
            }

            let resolved: ResolvedIntegrationCredentialBinding | null;
            try {
                resolved = await this.integrationCredentials.resolveBoundCredential({
                    callerUserId: input.userId,
                    workflowName: input.workflowName,
                    binding,
                });
            } catch {
                resolved = null;
            }
            if (resolved === null
                || resolved.provider !== binding.provider
                || resolved.authType !== binding.authType
                || resolved.accountId !== binding.accountId
                || resolved.scopes !== binding.scopes) {
                throw new WorkflowEngineAdapterError(
                    `Agent "${input.agentName}" exact integration credential is unavailable `
                    + 'or changed after workflow admission.',
                );
            }
            boundCredentials.set(binding.provider, {
                ...resolved,
                admittedBindingRef: binding.bindingRef,
                admittedWorkflowAlias: binding.workflowAlias ?? binding.provider,
            });
            selectorEntries.push([
                binding.provider,
                credentialSelector(binding),
            ]);
        }

        const selectors = WorkflowCredentialSelectionSchema.safeParse(
            Object.fromEntries(selectorEntries),
        );
        if (!selectors.success || boundCredentials.size !== expectedProviders.length) {
            throw new WorkflowEngineAdapterError(
                `Agent "${input.agentName}" exact integration credential selectors are invalid.`,
            );
        }
        return {
            selectors: selectors.data,
            boundCredentials,
        };
    }
}

function workflowToolContext(input: WorkflowEngineToolAdapterInput,
    credentialAuthority: WorkflowEngineStepCredentialAuthority): McpToolContext {
    return {
        origin: {kind: 'workflow', workflowName: input.workflowName, runId: input.runId, stepId: input.stepId},
        signal: input.signal,
        ...(input.userId === null ? {} : {userId: input.userId}),
        ...(input.teamId === null ? {} : {teamId: input.teamId}),
        workflowName: input.workflowName,
        workflowRun: buildWorkflowRunContext(input),
        credentials: credentialAuthority.selectors,
        scopeId: `workflow:${input.runId}:${input.stepId}`,
        scopeSource: 'workflow',
    };
}

function buildWorkflowRunContext(
    input: WorkflowEngineAdapterContext & Readonly<{
        communication?: WorkflowEngineAgentAdapterInput['communication'];
    }>,
): McpWorkflowRunContext {
    const rootWorkflowRunId = readString(input.context.rootWorkflowRunId);
    return {
        id: input.runId,
        workflowName: input.workflowName,
        nodeId: input.stepId,
        executionEpoch: input.executionEpoch,
        leaseToken: input.leaseToken,
        catalogSnapshotId: input.catalogSnapshotId,
        stepAttemptId: input.stepAttemptId,
        workflowDigest: input.workflowDigest,
        capabilityDigest: input.capabilityDigest,
        policyDigest: input.policyDigest,
        approvalAdmission: input.approvalAdmission,
        rootWorkflowSource: input.rootWorkflowSource,
        packageInvocationConfigs: input.packageInvocationConfigs,
        ...(input.communication === undefined ? {} : {
            communication: input.communication,
        }),
        ...(rootWorkflowRunId === null ? {} : {rootWorkflowRunId}),
    };
}

function packageNodeContext(input: WorkflowEngineToolAdapterInput): NodeRunnerContext {
    return {
        runId: input.runId,
        ...(input.teamId === null ? {} : {teamId: input.teamId}),
        context: {
            ...input.context,
            ...(input.userId === null ? {} : {userId: input.userId}),
            ...(input.teamId === null ? {} : {teamId: input.teamId}),
        },
        signal: input.signal,
        nodeId: input.stepId,
        ...(input.runStartedAt === null ? {} : {runStartedAt: input.runStartedAt}),
        executionEpoch: input.executionEpoch,
        workflow: {
            agents: {},
            workflowName: input.workflowName,
            workflowRun: buildWorkflowRunContext(input),
            engineBinding: {
                stepAttemptId: input.stepAttemptId,
                catalogSnapshotId: input.catalogSnapshotId,
                packageModuleArtifacts: input.packageModuleArtifacts,
                packageInvocationConfigs: input.packageInvocationConfigs,
            },
        },
    };
}

function assertMatchingModelDecision(input: WorkflowEngineAgentAdapterInput): void {
    const decision = input.modelDecision;
    const allowedToolNames = input.agentSnapshot.tools
        .filter(({name}) => (
            !isWorkflowCommunicationTool(name)
            || input.communication !== undefined
        ))
        .map(({name}) => name);
    if (
        decision.workflowName !== input.workflowName
        || decision.stepId !== input.stepId
        || decision.agentName !== input.agentName
        || decision.agentConfigDigest !== input.agentSnapshot.configDigest
        || decision.agentConfigDigest !== stableSha256(input.agentSnapshot.config)
        || decision.toolCapabilityDigest !== input.agentSnapshot.toolCapabilityDigest
        || decision.toolCapabilityDigest !== stableSha256(input.agentSnapshot.tools)
        || stableJson(decision.allowedToolNames) !== stableJson(allowedToolNames)
    ) {
        throw new WorkflowEngineAdapterError(
            `The immutable model decision does not belong to workflow `
            + `"${input.workflowName}" step "${input.stepId}" agent "${input.agentName}".`,
        );
    }
}

function toAgentLlmDecision(input: WorkflowEngineAgentAdapterInput) {
    const decision = input.modelDecision;
    return {
        workflowName: decision.workflowName,
        stepId: decision.stepId,
        agentName: decision.agentName,
        provider: decision.provider,
        model: decision.model,
        reasoningEffort: decision.reasoningEffort,
        parameters: decision.parameters,
        independenceGroupId: decision.independenceGroupId,
        credential: {
            ownerUserId: decision.credential.ownerUserId,
            source: decision.credential.source,
        },
    };
}

function buildAgentPrompt(input: WorkflowEngineAgentAdapterInput): string {
    return [
        `Execute workflow "${input.workflowName}" step "${input.stepId}".`,
        'Use the following JSON object as the complete step input:',
        stableJson(input.data),
        'Return only the structured result required by the supplied output schema.',
    ].join('\n\n');
}

function forwardedAgentMemory(input: WorkflowEngineAgentAdapterInput): MemoryDeliveryArtifact[] {
    const values = new Set<string>();
    const visit = (value: unknown): void => {
        if (typeof value === 'string') values.add(value);
        else if (Array.isArray(value)) for (const child of value) visit(child);
        else if (value !== null && typeof value === 'object') for (const child of Object.values(value as Record<string, unknown>)) visit(child);
    };
    visit(input.data);
    return MemoryDeliveryArtifactsSchema.parse(input.memoryDelivery ?? [])
        .filter((artifact) => artifact.text.length > 0 && values.has(artifact.text));
}

function buildAgentChatContext(input: WorkflowEngineAdapterContext): AgentChatContext | undefined {
    const context = input.context;
    const channelId = readString(context.channelId);
    const channel = readString(context.channel);
    if (channelId === null || (channel !== 'slack' && channel !== 'telegram')) {
        return input.userId === null ? undefined : {userId: input.userId};
    }
    return {
        channel,
        channelId,
        ...(input.userId === null ? {} : {userId: input.userId}),
        threadTs: readString(context.threadId) ?? readString(context.threadTs),
        teamId: input.teamId,
        externalUserId: readString(context.externalUserId) ?? undefined,
        isDirectMessage: typeof context.isDirectMessage === 'boolean'
            ? context.isDirectMessage
            : undefined,
    };
}

function parseWorkflowValue(value: unknown, message: string): WorkflowValue {
    const parsed = WorkflowValueSchema.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowEngineAdapterError(`${message} ${parsed.error.message}`);
    }
    return parsed.data;
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeStorageMountName(name: string): string {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function sameStorageOwner(
    left: NonNullable<AgentRuntimeMount['owner']>,
    right: NonNullable<WorkflowAgentRuntimeMount['owner']>,
): boolean {
    return left.kind === right.kind && left.id === right.id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function throwIfAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    const reason = signal.reason as unknown;
    if (reason instanceof Error) throw reason;
    throw new DOMException('The workflow adapter operation was aborted.', 'AbortError');
}

function zodInputSchema(schema: ZodType): unknown {
    return z.toJSONSchema(schema, {target: 'draft-2020-12', io: 'input'});
}

function moduleId(capability: string): string {
    const first = capability.split('.')[0]?.trim();
    return first && first.length > 0 ? first : capability;
}

function assertWorkflowToolVisibility(
    definition: McpToolDefinition,
    input: WorkflowEngineToolAdapterInput,
): void {
    const visibility = definition.visibility;
    if (visibility === undefined) return;
    assertToolWorkflowVisibility(
        visibility,
        input.workflowName,
        input.toolName,
        (message) => new WorkflowEngineAdapterError(message),
    );
    const allowedUsers = visibility.allowedUsers;
    if (
        allowedUsers !== undefined
        && allowedUsers.length > 0
        && (input.userId === null || !allowedUsers.includes(input.userId))
    ) {
        throw new WorkflowEngineAdapterError(
            `Workflow Tool "${input.toolName}" is not visible to the workflow caller.`,
        );
    }
    if (visibility.requiresUserContext === true && input.userId === null) {
        throw new WorkflowEngineAdapterError(
            `Workflow Tool "${input.toolName}" requires an exact workflow caller.`,
        );
    }
    if (visibility.requiresChatContext === true && readString(input.context.channelId) === null) {
        throw new WorkflowEngineAdapterError(
            `Workflow Tool "${input.toolName}" requires an exact chat context.`,
        );
    }
    if (visibility.requiresAdmin === true) {
        throw new WorkflowEngineAdapterError(
            `Workflow Tool "${input.toolName}" requires an admin attestation unavailable `
            + 'to direct workflow steps.',
        );
    }
    const channels = visibility.channels;
    const channel = readString(input.context.channel);
    if (
        channels !== undefined
        && channels.length > 0
        && (channel === null || !channels.some((candidate) => candidate === channel))
    ) {
        throw new WorkflowEngineAdapterError(
            `Workflow Tool "${input.toolName}" is not visible in this launch channel.`,
        );
    }
}

function requiredAgentIntegrationProviders(
    input: WorkflowEngineAgentAdapterInput,
): IntegrationProviderId[] {
    return [...new Set([
        ...input.agentSnapshot.requiredIntegrations,
        ...input.agentSnapshot.tools.flatMap((tool) => [
            ...(tool.requiredIntegration === null ? [] : [tool.requiredIntegration]),
            ...tool.requiredIntegrations,
        ]),
    ])].sort().map((provider) => IntegrationProviderIdSchema.parse(provider));
}

function persistedIntegrationBindingRef(
    binding: WorkflowEngineIntegrationCredentialBinding,
): string {
    return stableSha256({
        kind: 'workflow_integration_binding',
        workflowAlias: binding.workflowAlias ?? binding.provider,
        provider: binding.provider,
        connectionId: binding.connectionId,
        connectionReference: binding.connectionReference,
        packageBinding: binding.packageBinding,
        credentialOwnerUserId: binding.credentialOwnerUserId,
        credentialRevision: binding.credentialRevision,
        credentialDigest: binding.credentialDigest,
    });
}

function integrationAliasValue(
    mapping: Readonly<Record<string, string>>,
    provider: string,
): string | undefined {
    const value: unknown = mapping[provider];
    return typeof value === 'string' ? value : undefined;
}

function credentialSelector(binding: WorkflowEngineIntegrationCredentialBinding): unknown {
    if (binding.connectionReference.scope.kind === 'team') {
        return {
            source: 'team',
            alias: `connection:${stableSha256(binding.connectionReference).slice(7)}`,
            fallback: 'none',
        };
    }
    if (binding.audit.source === 'user') {
        return {source: 'user', fallback: 'none'};
    }
    return {
        source: 'team',
        ...(binding.audit.alias === undefined ? {} : {alias: binding.audit.alias}),
        ...(binding.audit.scope === undefined ? {} : {scope: binding.audit.scope}),
        fallback: 'none',
    };
}

const EMPTY_CREDENTIAL_AUTHORITY: WorkflowEngineStepCredentialAuthority = {
    selectors: {},
    boundCredentials: new Map(),
};
import {MemoryDeliveryArtifactsSchema, type MemoryDeliveryArtifact} from '../../../../shared/contracts/memory-delivery';
