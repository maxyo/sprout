import {IntegrationInvocationService, type InvocationConnectionSnapshot} from '../../integrations/audit/integration-invocation.service';
import {integrationInvocationContext, retainCredentialInvocationEvidence, type InvocationAttribution} from '../../integrations/audit/integration-invocation-context';
import {Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {
    parseWorkflowZodContractValue,
    WorkflowZodRuntimeRegistryError,
} from '../engine/runtime/workflow-zod-runtime-registry.service';
import {
    isSproutWorkflowFailureError,
    SproutWorkflowFailureError,
    SproutRepositoryAuthRequestSchema,
    SproutRepositoryAuthResultSchema,
    type IntegrationProviderId,
    type McpToolContext,
    type SproutBoundIntegrationInvocationContext,
    type BoundIntegration,
    type SproutAgentToolContext,
    type SproutHostCapabilityDispatcher,
    type SproutIntegration,
    type SproutIntegrationConnectorContext,
    type SproutIntegrationInvocation,
    type SproutInvocationContext,
    type SproutRepositoryAuthResult,
    type SproutTool,
    type SproutMutationToolContext,
    type SproutWorkflowToolContext,
    type SproutTrigger,
    type SproutWebhook,
    type SproutWebhookContext,
} from '@sprout/sdk';
import type {ZodType} from 'zod';
import {
    workflowIntegrationBindingRef,
    WorkflowActionApprovalLevelSchema,
    workflowActionApprovalSatisfies,
    type WorkflowEngineIntegrationCredentialBinding,
} from '../engine/action-admission';
import {
    IntegrationCredentialService,
    type ResolvedIntegrationCredentialBinding,
} from '../../identity/auth/integration-credential.service';
import {
    userContext,
    type BoundIntegrationCredential,
    type BoundIntegrationCredentials,
} from '../../identity/auth/user-context';
import type {McpToolDefinition} from '../../mcp/contracts/mcp-tool.types';
import type {
    IntegrationConnector,
    IntegrationConnectorConfig,
    IntegrationProviderRegistration,
    IntegrationSavedTokenCredential,
    IntegrationSavedUsernamePasswordCredential,
    IntegrationUsernamePasswordInput,
} from '../../integrations/core';
import {IntegrationRegistryService} from '../../integrations/core';
import {ToolRegistryService} from '../../mcp/tools/tool-registry.service';
import {assertToolWorkflowVisibility} from '../../mcp/tools/tool-surfaces';
import {ModuleAuditService, TeamModulePolicyService} from '../../modules';
import type {
    WorkflowActionAdapter,
    WorkflowActionAdapterContext,
} from '../engine/actions/workflow-action-adapter';
import {
    WorkflowActionInspectionSchema,
    type WorkflowActionInspection,
} from '../engine/actions/action-contracts';
import type {WorkflowActionAdapterAdmission} from '../engine/action-admission';
import type {WorkflowActionPackageRuntimeBinding} from '../engine/action-admission';
import {
    WorkflowActionPackageRuntimeBindingSchema,
    WorkflowEngineIntegrationCredentialBindingSchema,
} from '../engine/action-admission';
import {WorkflowActionAdapterRegistry} from '../engine/actions/workflow-action-adapter';
import {
    WorkflowInputValidatorRegistryService,
} from '../validators/workflow-input-validator-registry.service';
import {
    bundleWorkflowContractSchema,
    compileWorkflowJsonSchema,
} from '../engine/json-schema-validation';
import {
    stableJson,
    stableSha256,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../engine/common';
import type {NodeRunnerContext} from './node-runner';
import {
    PackageRuntimeRegistryService,
    type PreparedPackageRuntimeActivation,
} from '../catalog/package-runtime-registry.service';
import {
    preparePackageInvocationConfigSnapshots,
    parsePackageInvocationConfigSnapshot,
    projectPublicPackageConfig,
    resolvePackageInvocationConfig,
    selectPackageInvocationConfigSnapshots,
    type PackageInvocationConfigSnapshot,
    type PackageInvocationConfigSource,
} from '../catalog/package-invocation-config';
import type {MaterializedPackageSchema} from '../catalog/package-schema-materialization';
import {
    createExactPackageModuleZodContractRegistry,
    packageDescriptorIntegrationIds,
} from '../catalog/package-module-loader';
import type {
    LoadedPackageDescriptor,
    LoadedPackageModule,
    PackageModuleArtifactSnapshot,
    PackageModuleRegistries,
    PackageRuntimeBinding,
} from '../catalog/package-module-loader';
import {
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityInvocation,
} from './package-host-capability-registry.service';
import {
    type RepositoryAuthResolutionRequest,
    type RepositoryAuthResolver,
} from './repository-auth-resolver';

type InvocationPrincipal = Readonly<{
    userId: string | null;
    teamId: string | null;
    sessionId?: string;
}>;

type InvocationExecution = Readonly<{
    runId: string;
    rootWorkflowRunId: string;
    workflowName: string;
    stepId: string;
    catalogSnapshotId: string;
    stepAttemptId: number;
    runStartedAt: string | null;
    context: Readonly<Record<string, unknown>>;
    packageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[];
    packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
}>;

export type PreparedPackageRuntimeBridgeActivation = PreparedPackageRuntimeActivation & Readonly<{
    packageInvocationConfigs: readonly PackageInvocationConfigSnapshot[];
}>;

type LoadedDescriptorByKind<TKind extends PackageRuntimeBinding['kind']> =
    Extract<LoadedPackageDescriptor['descriptor'], {kind: TKind}>;

export type ActivePackageModuleCapability = Readonly<{
    moduleId: string;
    // `function` remains only as the module-policy category for input validators.
    kind: 'workflow' | 'function' | 'tool' | 'integration';
    capability: string;
}>;

export type PackageWorkflowModuleCapability = Readonly<{
    packageName: string;
    workflowName: string;
}>;

export type WebhookConnectionIdentity = Readonly<{
    connectionRef: string;
    config: Readonly<Record<string, unknown>>;
}>;

@Injectable()
export class PackageRuntimeBridgeService implements OnModuleInit, RepositoryAuthResolver {
    private readonly logger = new Logger(PackageRuntimeBridgeService.name);

    public constructor(
        private readonly runtime: PackageRuntimeRegistryService,
        private readonly capabilities: PackageHostCapabilityRegistry,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly validators: WorkflowInputValidatorRegistryService,
        private readonly tools: ToolRegistryService,
        private readonly actions: WorkflowActionAdapterRegistry,
        private readonly integrations: IntegrationRegistryService,
        private readonly modulePolicies: TeamModulePolicyService,
        private readonly moduleAudit: ModuleAuditService,
        @Optional() private readonly invocationHistory?: IntegrationInvocationService,
    ) {}
    private readonly auditConnections = new WeakMap<SproutIntegrationInvocation, InvocationConnectionSnapshot>();
    private activeModuleCapabilities = new Set<string>();
    private activePackageInvocationConfigs: readonly PackageInvocationConfigSnapshot[] =
        Object.freeze([]);

    onModuleInit(): void {
        this.validators.setPackageDelegate(this);
        this.tools.setPackageDelegate(this);
        this.actions.setPackageDelegate(this);
        const active = this.runtime.activeSnapshot();
        if (active !== null) this.assertRegistriesAvailable(active);
    }

    preflight(
        registries: PackageModuleRegistries,
        packageConfigs: PackageInvocationConfigSource = {},
    ): PreparedPackageRuntimeBridgeActivation {
        const prepared = this.runtime.prepare(registries);
        this.assertRegistriesAvailable(registries);
        return Object.freeze({
            ...prepared,
            packageInvocationConfigs: preparePackageInvocationConfigSnapshots(
                registries.modules,
                packageConfigs,
            ),
        });
    }

    private assertRegistriesAvailable(registries: PackageModuleRegistries): void {
        this.validators.assertPackageNamesAvailable([...registries.validators.keys()]);
        this.tools.assertPackageNamesAvailable([...registries.tools.keys()]);
        this.actions.assertPackageNamesAvailable(
            mutationToolNames(registries),
        );
        for (const module of registries.modules) {
            this.capabilities.assertAvailable(module.definition.requiredHostCapabilities);
        }
    }

    activate(
        registries: PackageModuleRegistries,
        packageConfigs: PackageInvocationConfigSource = {},
    ): void {
        this.activatePrepared(this.preflight(registries, packageConfigs));
    }

    activatePrepared(prepared: PreparedPackageRuntimeBridgeActivation): void {
        this.runtime.activatePrepared(prepared);
        this.activePackageInvocationConfigs = prepared.packageInvocationConfigs;
        this.integrations.activate(
            prepared.activationDigest,
            this.integrationRegistrations(),
        );
        this.replaceModuleCapabilities(prepared.registries);
    }

    syncActivatedCapabilities(
        registries: PackageModuleRegistries,
        workflows: readonly PackageWorkflowModuleCapability[] = [],
        packageInvocationConfigs: readonly PackageInvocationConfigSnapshot[] =
            this.activePackageInvocationConfigs,
    ): void {
        if (this.runtime.activationDigest() !== registries.activationDigest) {
            throw new Error('Package capability catalog does not match active package runtime.');
        }
        this.integrations.activate(
            registries.activationDigest,
            this.integrationRegistrations(),
        );
        this.assertPackageInvocationConfigs(registries, packageInvocationConfigs);
        this.activePackageInvocationConfigs = Object.freeze(
            packageInvocationConfigs.map(parsePackageInvocationConfigSnapshot),
        );
        this.replaceModuleCapabilities(registries, workflows);
    }

    commitPublishedCapabilities(
        registries: PackageModuleRegistries,
        workflows: readonly PackageWorkflowModuleCapability[] = [],
        packageInvocationConfigs: readonly PackageInvocationConfigSnapshot[] = [],
    ): void {
        if (this.runtime.activationDigest() !== registries.activationDigest) {
            throw new Error('Package capability catalog does not match active package runtime.');
        }
        this.integrations.activate(
            registries.activationDigest,
            this.integrationRegistrations(),
        );
        this.assertPackageInvocationConfigs(registries, packageInvocationConfigs);
        this.activePackageInvocationConfigs = Object.freeze(
            packageInvocationConfigs.map(parsePackageInvocationConfigSnapshot),
        );
        this.replaceModuleCapabilities(registries, workflows);
    }

    packageInvocationConfigsForArtifacts(
        artifacts: readonly PackageModuleArtifactSnapshot[],
    ): readonly PackageInvocationConfigSnapshot[] {
        return selectPackageInvocationConfigSnapshots(
            this.activePackageInvocationConfigs,
            artifacts,
        );
    }

    private assertPackageInvocationConfigs(
        registries: PackageModuleRegistries,
        snapshots: readonly PackageInvocationConfigSnapshot[],
    ): void {
        for (const module of registries.modules) {
            resolvePackageInvocationConfig(module, snapshots);
        }
        for (const snapshot of snapshots) {
            const exact = registries.modules.some((module) =>
                module.packageName === snapshot.packageName
                && module.packageVersion === snapshot.packageVersion
                && module.artifactDigest === snapshot.artifactDigest
            );
            if (!exact) {
                throw new Error(
                    `Package "${snapshot.packageName}" invocation config has no exact module.`,
                );
            }
        }
    }

    activeModuleCapabilitySnapshot(): readonly ActivePackageModuleCapability[] {
        return Object.freeze(
            [...this.activeModuleCapabilities]
                .sort()
                .map((key) => Object.freeze(parseModuleCapabilityKey(key))),
        );
    }

    activeValidatorBinding(id: string): PackageRuntimeBinding | undefined {
        return this.runtime.validator(id)?.binding;
    }

    activeToolBinding(id: string): PackageRuntimeBinding | undefined {
        return this.runtime.tool(id)?.binding;
    }

    activeMutationToolBinding(
        id: string,
    ): WorkflowActionPackageRuntimeBinding | undefined {
        const loaded = this.runtime.tool(id);
        if (loaded?.descriptor.effect !== 'mutation') return undefined;
        return {...loaded.binding, kind: 'tool'};
    }

    activeWebhookDescriptors(
        provider: string,
    ): readonly LoadedPackageDescriptor<SproutWebhook>[] {
        return [...(this.runtime.activeSnapshot()?.webhooks.values() ?? [])]
            .filter((loaded) => loaded.descriptor.provider === provider)
            .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id));
    }

    activeTriggerDescriptors(
        provider: string,
    ): readonly LoadedPackageDescriptor<SproutTrigger>[] {
        return [...(this.runtime.activeSnapshot()?.triggers.values() ?? [])]
            .filter((loaded) => loaded.descriptor.provider === provider)
            .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id));
    }

    validatorNames(): readonly string[] {
        return [...(this.runtime.activeSnapshot()?.validators.keys() ?? [])].sort();
    }

    toolNames(): readonly string[] {
        return [...(this.runtime.activeSnapshot()?.tools.keys() ?? [])].sort();
    }

    mutationToolNames(): readonly string[] {
        const registries = this.runtime.activeSnapshot();
        return registries === null
            ? []
            : [...registries.tools.values()]
                .filter(({descriptor}) => descriptor.effect === 'mutation')
                .map(({descriptor}) => descriptor.id)
                .sort();
    }

    async validateInput(
        binding: PackageRuntimeBinding,
        rawInput: unknown,
    ): Promise<unknown> {
        const loaded = this.exactDescriptor(binding, 'validator');
        const descriptor = loaded.descriptor;
        const input = this.parseDescriptorSlot(loaded, 'input', rawInput);
        await descriptor.validate(input);
        return input;
    }

    async runReadTool(
        binding: PackageRuntimeBinding & Readonly<{kind: 'tool'}>,
        rawInput: Readonly<Record<string, unknown>>,
        context: NodeRunnerContext,
        boundIntegrationCredentials: BoundIntegrationCredentials,
    ): Promise<WorkflowValue> {
        const loaded = this.exactDescriptor(binding, 'tool');
        const descriptor = loaded.descriptor;
        if (descriptor.effect !== 'read') {
            throw new Error(
                `Mutating package tool "${binding.id}" requires durable action dispatch.`,
            );
        }
        const execution = exactNodeExecution(context, binding);
        this.assertWorkflowToolAccess(loaded, execution.workflowName);
        const input = this.parseExactToolSlot(
            loaded,
            'input',
            rawInput,
            execution.packageModuleArtifacts,
        );
        const invocation = this.workflowToolContext(
            loaded,
            nodePrincipal(context),
            execution,
            requireNodeSignal(context, binding.id),
            boundIntegrationCredentials,
        );
        const output = await this.invokeAuditedTool(descriptor, invocation, () => descriptor.handler(input, invocation), {rootWorkflowRunId: execution.rootWorkflowRunId});
        return WorkflowValueSchema.parse(
            this.parseExactToolSlot(
                loaded,
                'output',
                output,
                execution.packageModuleArtifacts,
            ),
        );
    }

    toolDefinition(binding: PackageRuntimeBinding): McpToolDefinition {
        const loaded = this.exactDescriptor(binding, 'tool');
        const descriptor = loaded.descriptor;
        const inputSchema = this.requiredOriginalSchema(descriptor, 'input', loaded);
        const mutation = descriptor.effect === 'mutation' ? loaded : undefined;
        const requiredIntegrations = this.descriptorIntegrationIds(loaded);
        return {
            name: descriptor.id,
            description: descriptor.description ?? descriptor.id,
            parameters: inputSchema,
            ...(requiredIntegrations.length === 1
                ? {requiredIntegration: requiredIntegrations[0]}
                : {}),
            requiredIntegrations,
            effect: descriptor.effect,
            idempotent: descriptor.idempotent,
            surfaces: [...descriptor.surfaces],
            ...(descriptor.effect === 'mutation'
                ? {
                    approvalFloor: descriptor.approvalFloor,
                    ...(descriptor.resolveApproval === undefined ? {} : {
                        approval: async (rawInput: unknown, context: McpToolContext) => {
                            const invocation = this.agentToolContext(
                                loaded,
                                {
                                    userId: context.userId ?? null,
                                    teamId: context.teamId ?? null,
                                    ...(context.scopeId === undefined ? {} : {sessionId: context.scopeId}),
                                },
                                mcpExecution(context, this.activePackageInvocationConfigs),
                                context.signal ?? new AbortController().signal,
                                requireAgentOrigin(context),
                                userContext.get()?.boundIntegrationCredentials ?? new Map(),
                            );
                            const approval = WorkflowActionApprovalLevelSchema.parse(
                                await descriptor.resolveApproval?.(
                                    this.parseExactToolSlot(loaded, 'input', rawInput), invocation,
                                ),
                            );
                            return approval === 'none' ? undefined : approval;
                        },
                    }),
                }
                : {}),
            output: this.requiredOriginalSchema(descriptor, 'output', loaded),
            ...(descriptor.visibility === undefined
                ? {}
                : {
                    visibility: {
                        ...descriptor.visibility,
                        ...(descriptor.visibility.channels === undefined
                            ? {}
                            : {channels: [...descriptor.visibility.channels]}),
                        ...(descriptor.visibility.allowedAgents === undefined
                            ? {}
                            : {allowedAgents: [...descriptor.visibility.allowedAgents]}),
                        ...(descriptor.visibility.allowedUsers === undefined
                            ? {}
                            : {allowedUsers: [...descriptor.visibility.allowedUsers]}),
                        ...(descriptor.visibility.allowedWorkflows === undefined
                            ? {}
                            : {allowedWorkflows: [...descriptor.visibility.allowedWorkflows]}),
                    },
                }),
            ...(descriptor.redaction === undefined
                ? {}
                : {
                    redaction: {
                        ...(descriptor.redaction.input === undefined
                            ? {}
                            : {input: [...descriptor.redaction.input]}),
                        ...(descriptor.redaction.output === undefined
                            ? {}
                            : {output: [...descriptor.redaction.output]}),
                    },
                }),
            annotations: {
                ...descriptor.annotations,
                readOnlyHint: descriptor.effect === 'read',
            },
            module: {
                moduleId: loaded.packageName,
                kind: 'tool',
                capability: descriptor.id,
            },
            packageRuntime: {
                toolBinding: loaded.binding,
                surfaces: [...descriptor.surfaces],
                ...(mutation === undefined
                    ? {}
                    : {
                        mutation: {
                            toolId: mutation.descriptor.id,
                            toolBinding: {
                                ...mutation.binding,
                                kind: 'tool' as const,
                            },
                            capabilityDigest: mutation.descriptorDigest,
                            requiredApproval: requiredToolMutationApproval(descriptor),
                            requiredIntegrations,
                        },
                    }),
                parseInput: (input: unknown) =>
                    this.parseExactToolSlot(loaded, 'input', input),
                parseOutput: (output: unknown) => WorkflowValueSchema.parse(
                    this.parseExactToolSlot(loaded, 'output', output),
                ),
            },
            handler: async (rawInput: unknown, context: McpToolContext): Promise<unknown> => {
                const agentName = requireAgentOrigin(context);
                const input = this.parseExactToolSlot(loaded, 'input', rawInput);
                const invocation = this.agentToolContext(
                    loaded,
                    {
                        userId: context.userId ?? null,
                        teamId: context.teamId ?? null,
                        ...(context.scopeId === undefined
                            ? {}
                            : {sessionId: context.scopeId}),
                    },
                    mcpExecution(context, this.activePackageInvocationConfigs),
                    context.signal ?? new AbortController().signal,
                    agentName,
                    userContext.get()?.boundIntegrationCredentials ?? new Map(),
                );
                const output = await this.invokeAuditedTool(descriptor, invocation, () => mutation === undefined
                    ? descriptor.handler(input, invocation as never)
                    : descriptor.handler(input, {
                        ...invocation,
                        action: {
                            idempotencyKey: context.idempotencyKey ?? randomUUID(),
                            actionSetId: 'standalone-mcp',
                            actionId: 'standalone-mcp',
                            approvalLevel: 'none',
                        },
                    } as SproutMutationToolContext));
                return WorkflowValueSchema.parse(
                    this.parseExactToolSlot(loaded, 'output', output),
                );
            },
        };
    }

    mutationToolAdmission(id: string): WorkflowActionAdapterAdmission | undefined {
        const loaded = this.mutationTool(id);
        return loaded === undefined
            ? undefined
            : this.mutationToolAdmissionForExact(loaded);
    }

    mutationToolAdapter(
        binding: WorkflowActionPackageRuntimeBinding,
    ): WorkflowActionAdapter {
        const exactBinding = WorkflowActionPackageRuntimeBindingSchema.parse(binding);
        const loaded = this.exactDescriptor(exactBinding, 'tool');
        const descriptor = loaded.descriptor;
        if (descriptor.effect !== 'mutation') {
            throw new Error(
                `Read-only package tool "${descriptor.id}" cannot bind a `
                + 'durable action adapter.',
            );
        }
        const admission = this.mutationToolAdmissionForExact(loaded);
        return {
            operation: descriptor.id,
            admission,
            ...(descriptor.resolveApproval === undefined ? {} : {
                resolveApproval: async (context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>) => {
                    const input = this.parseExactToolSlot(
                        loaded, 'input', JSON.parse(Buffer.from(context.requestBytes).toString('utf8')) as unknown,
                    );
                    const invocation = await this.mutationToolHandlerContext(loaded, context);
                    return WorkflowActionApprovalLevelSchema.parse(
                        await descriptor.resolveApproval?.(input, invocation),
                    );
                },
            }),
            inspect: async (context) => {
                if (context.phase === 'before_dispatch') {
                    const request = this.parseExactToolSlot(
                        loaded,
                        'input',
                        JSON.parse(Buffer.from(context.requestBytes).toString('utf8')) as unknown,
                    );
                    if (descriptor.resolveApproval !== undefined) {
                        await this.assertMutationToolApproval(
                            descriptor, request, await this.mutationToolHandlerContext(loaded, context),
                        );
                    }
                    return packageToolRequestInspection(request);
                }
                return ambiguousPackageToolInspection();
            },
            dispatch: async (context) => {
                const persistedRequest = packageToolRequest(context);
                if (persistedRequest === undefined) {
                    throw new Error(
                        `Mutating package tool "${descriptor.id}" has no `
                        + 'persisted exact request inspection.',
                    );
                }
                const input = this.parseExactToolSlot(
                    loaded,
                    'input',
                    persistedRequest,
                );
                const invocation = await this.mutationToolHandlerContext(loaded, context);
                let result: unknown;
                try {
                    await this.assertMutationToolApproval(descriptor, input, invocation);
                    result = await this.invokeAuditedTool(descriptor, invocation, () => descriptor.handler(input, invocation), {rootWorkflowRunId: context.rootWorkflowRunId});
                } catch (error) {
                    if (
                        isSproutWorkflowFailureError(error)
                        && error.workflowFailure.sideEffectState === 'none'
                    ) {
                        return packageToolNotAppliedInspection(input, error);
                    }
                    throw error;
                }
                const output = this.parseExactToolSlot(
                    loaded,
                    'output',
                    result,
                );
                return packageToolResultInspection(input, output);
            },
        };
    }

    activeIntegrationDescriptors(): readonly LoadedPackageDescriptor<SproutIntegration>[] {
        return [...(this.runtime.activeSnapshot()?.integrations.values() ?? [])]
            .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id));
    }

    integrationRegistrations(): readonly IntegrationProviderRegistration[] {
        return this.activeIntegrationDescriptors().map((loaded) => ({
            id: loaded.descriptor.id,
            label: loaded.descriptor.label,
            ...(loaded.descriptor.order === undefined
                ? {}
                : {order: loaded.descriptor.order}),
            ...(loaded.descriptor.capabilities === undefined
                ? {}
                : {capabilities: loaded.descriptor.capabilities}),
            ...(loaded.connectionPackageBinding === undefined
                ? {}
                : {packageBinding: this.runtimeConnectionPackageBinding(loaded)}),
            connector: this.integrationConnector(loaded),
            configSchema: loaded.descriptor.config,
            configSecretFields: loaded.descriptor.configSecretFields,
        }));
    }

    private runtimeConnectionPackageBinding(
        loaded: LoadedPackageDescriptor<SproutIntegration>,
    ): NonNullable<LoadedPackageDescriptor<SproutIntegration>[
        'connectionPackageBinding'
    ]> {
        if (loaded.connectionPackageBinding === undefined) {
            throw new Error(
                `Integration "${loaded.descriptor.id}" has no package connection binding.`,
            );
        }
        // The revision tracks the config schema, not the value a connection holds:
        // a new shape means existing connections must reconnect, while editing a
        // connection's own config is an ordinary update.
        return {...loaded.connectionPackageBinding};
    }

    private integrationConnector(
        loaded: LoadedPackageDescriptor<SproutIntegration>,
    ): IntegrationConnector {
        const descriptor = loaded.descriptor;
        const context = (
            config: IntegrationConnectorConfig,
        ): SproutIntegrationConnectorContext<IntegrationConnectorConfig> => {
            const signal = new AbortController().signal;
            const module = this.runtime.resolveExactModule(loaded.binding);
            const packageConfig = resolvePackageInvocationConfig(
                module,
                this.activePackageInvocationConfigs,
            );
            const invocation = this.invocationContext(
                module,
                {userId: null, teamId: null},
                undefined,
                signal,
                packageConfig,
                undefined,
                {
                    provider: descriptor.id,
                    config: asRecord(projectPublicPackageConfig(
                        config,
                        descriptor.configSecretFields,
                    )),
                },
            );
            return {
                signal,
                host: invocation.host,
                integration: {
                    provider: descriptor.id,
                    config,
                },
            };
        };
        return {
            ...(descriptor.connector.getSetupBootstrapConfigPaths === undefined
                ? {}
                : {
                    getSetupBootstrapConfigPaths: () => {
                        const result = descriptor.connector.getSetupBootstrapConfigPaths?.();
                        if (isPromise(result) || result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" setup bootstrap paths must resolve synchronously.`,
                            );
                        }
                        return [...result];
                    },
                }),
            ...(descriptor.connector.prepareSetup === undefined
                ? {}
                : {
                    prepareSetup: async (config: IntegrationConnectorConfig) => {
                        const result = await descriptor.connector.prepareSetup?.(
                            config,
                            context(config),
                        );
                        if (result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" setup preparation is unavailable.`,
                            );
                        }
                        return result;
                    },
                }),
            ...(descriptor.connector.getOAuthConfig === undefined
                ? {}
                : {
                    getOAuthConfig: (
                        redirectUri: string,
                        config: IntegrationConnectorConfig,
                    ) => {
                        const result = descriptor.connector.getOAuthConfig?.(
                            redirectUri,
                            context(config),
                        );
                        if (isPromise(result)) {
                            throw new Error(
                                `Integration "${descriptor.id}" OAuth config must resolve synchronously.`,
                            );
                        }
                        if (result === null || result === undefined) return null;
                        return {
                            ...result,
                            provider: descriptor.id,
                            scopes: [...result.scopes],
                            ...(result.authorizationParams === undefined
                                ? {}
                                : {
                                    authorizationParams: {
                                        ...result.authorizationParams,
                                    },
                                }),
                        };
                    },
                }),
            ...(descriptor.connector.isPatAvailable === undefined
                ? {}
                : {
                    isPatAvailable: (config: IntegrationConnectorConfig) => {
                        const result = descriptor.connector.isPatAvailable?.(context(config));
                        if (isPromise(result)) {
                            throw new Error(
                                `Integration "${descriptor.id}" PAT availability must resolve synchronously.`,
                            );
                        }
                        return result === true;
                    },
                }),
            ...(descriptor.connector.getPatHints === undefined
                ? {}
                : {
                    getPatHints: (config: IntegrationConnectorConfig) => {
                        const result = descriptor.connector.getPatHints?.(context(config));
                        if (isPromise(result) || result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" PAT hints must resolve synchronously.`,
                            );
                        }
                        return result;
                    },
                }),
            ...(descriptor.connector.validatePat === undefined
                ? {}
                : {
                    validatePat: async (
                        input: string,
                        config: IntegrationConnectorConfig,
                    ): Promise<IntegrationSavedTokenCredential> => {
                        const result = await descriptor.connector.validatePat?.(
                            input,
                            context(config),
                        );
                        if (result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" PAT validation is unavailable.`,
                            );
                        }
                        return {
                            ...result,
                            expiresAt: result.expiresAt === null
                                ? null
                                : new Date(result.expiresAt),
                        };
                    },
                }),
            ...(descriptor.connector.isUsernamePasswordAvailable === undefined
                ? {}
                : {
                    isUsernamePasswordAvailable: (config: IntegrationConnectorConfig) => {
                        const result = descriptor.connector.isUsernamePasswordAvailable?.(
                            context(config),
                        );
                        if (isPromise(result)) {
                            throw new Error(
                                `Integration "${descriptor.id}" username/password availability `
                                + 'must resolve synchronously.',
                            );
                        }
                        return result === true;
                    },
                }),
            ...(descriptor.connector.getUsernamePasswordHints === undefined
                ? {}
                : {
                    getUsernamePasswordHints: (config: IntegrationConnectorConfig) => {
                        const result = descriptor.connector.getUsernamePasswordHints?.(
                            context(config),
                        );
                        if (isPromise(result) || result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" username/password hints `
                                + 'must resolve synchronously.',
                            );
                        }
                        return result;
                    },
                }),
            ...(descriptor.connector.validateUsernamePassword === undefined
                ? {}
                : {
                    validateUsernamePassword: async (
                        input: IntegrationUsernamePasswordInput,
                        config: IntegrationConnectorConfig,
                    ): Promise<IntegrationSavedUsernamePasswordCredential> => {
                        const result = await descriptor.connector.validateUsernamePassword?.(
                            input,
                            context(config),
                        );
                        if (result === undefined) {
                            throw new Error(
                                `Integration "${descriptor.id}" username/password validation `
                                + 'is unavailable.',
                            );
                        }
                        return result;
                    },
                }),
        };
    }

    private replaceModuleCapabilities(
        registries: PackageModuleRegistries,
        workflows: readonly PackageWorkflowModuleCapability[] = [],
    ): void {
        const next = new Map<string, ActivePackageModuleCapability>();
        for (const module of registries.modules) {
            for (const loaded of module.descriptors) {
                const kind = moduleKindForDescriptor(loaded.descriptor.kind);
                if (kind === null) continue;
                const ref = {
                    moduleId: module.packageName,
                    kind,
                    capability: loaded.descriptor.id,
                } as const;
                next.set(moduleCapabilityKey(ref), ref);
            }
        }
        for (const workflow of workflows) {
            const ref = {
                moduleId: workflow.packageName,
                kind: 'workflow',
                capability: workflow.workflowName,
            } as const;
            next.set(moduleCapabilityKey(ref), ref);
        }
        const previous = this.activeModuleCapabilities;
        this.activeModuleCapabilities = new Set([...next.keys()].sort());
        for (const key of [...next.keys()].sort()) {
            if (!previous.has(key)) {
                const ref = next.get(key);
                if (ref === undefined) continue;
                try {
                    this.modulePolicies.register({
                        ...ref,
                        details: {source: 'package-runtime'},
                    });
                } catch {
                    this.logger.warn(
                        `Failed to audit package capability registration for `
                        + `"${ref.moduleId}:${ref.capability}".`,
                    );
                }
            }
        }
        for (const key of [...previous].sort()) {
            if (next.has(key)) continue;
            const ref = parseModuleCapabilityKey(key);
            try {
                this.moduleAudit.record({
                    action: 'disable',
                    ...ref,
                    status: 'ok',
                    message: 'Package runtime capability was removed from the active snapshot.',
                });
            } catch {
                this.logger.warn(
                    `Failed to audit package capability removal for `
                    + `"${ref.moduleId}:${ref.capability}".`,
                );
            }
        }
    }

    // The webhook verifies its own delivery with a secret that belongs to one
    // connection, so the caller resolves the connection from the request path and
    // hands its config in; the host never guesses which connection a delivery is for.
    webhookContext(
        loaded: LoadedPackageDescriptor<SproutWebhook>,
        signal: AbortSignal,
        connection: WebhookConnectionIdentity,
    ): SproutWebhookContext {
        const module = this.runtime.resolveExactModule(loaded.binding);
        const packageConfig = resolvePackageInvocationConfig(
            module,
            this.activePackageInvocationConfigs,
        );
        return this.invocationContext(
            module,
            {userId: null, teamId: null},
            undefined,
            signal,
            packageConfig,
            this.webhookIntegration(module, loaded.descriptor.provider, connection),
        ) as SproutWebhookContext;
    }

    private exactDescriptor<TKind extends PackageRuntimeBinding['kind']>(
        binding: PackageRuntimeBinding,
        kind: TKind,
    ): LoadedPackageDescriptor<LoadedDescriptorByKind<TKind>> {
        if (binding.kind !== kind) {
            throw new Error(
                `Package runtime binding "${binding.id}" is ${binding.kind}, expected ${kind}.`,
            );
        }
        const loaded = this.runtime.resolveExact(binding);
        if (loaded.descriptor.kind !== kind) {
            throw new Error(
                `Exact package runtime binding "${binding.id}" resolved to the wrong kind.`,
            );
        }
        return loaded as LoadedPackageDescriptor<LoadedDescriptorByKind<TKind>>;
    }

    private mutationToolAdmissionForExact(
        loaded: LoadedPackageDescriptor<SproutTool>,
    ): WorkflowActionAdapterAdmission {
        if (loaded.descriptor.effect !== 'mutation') {
            throw new Error(
                `Read-only package tool "${loaded.descriptor.id}" cannot bind `
                + 'durable action admission.',
            );
        }
        return {
            capabilityDigest: loaded.descriptorDigest,
            requiredIntegrations: this.descriptorIntegrationIds(loaded),
            requiredApproval: loaded.descriptor.approvalFloor,
            requestBindingRef: null,
            packageRuntimeBinding:
                {...loaded.binding, kind: 'tool'},
        };
    }

    private mutationTool(
        id: string,
    ): LoadedPackageDescriptor<SproutTool> | undefined {
        const loaded = this.runtime.tool(id);
        return loaded?.descriptor.effect === 'mutation' ? loaded : undefined;
    }

    private descriptorIntegrationIds(
        loaded: LoadedPackageDescriptor,
    ): IntegrationProviderId[] {
        const descriptor = loaded.descriptor;
        if (descriptor.kind !== 'tool') {
            return [];
        }
        return [...packageDescriptorIntegrationIds(
            this.runtime.resolveExactModule(loaded.binding),
            descriptor,
        )];
    }

    private async assertMutationToolApproval(
        descriptor: SproutTool,
        input: unknown,
        invocation: SproutMutationToolContext,
    ): Promise<void> {
        if (descriptor.effect !== 'mutation' || descriptor.resolveApproval === undefined) return;
        try {
            const required = WorkflowActionApprovalLevelSchema.parse(
                await descriptor.resolveApproval(input, invocation),
            );
            if (!workflowActionApprovalSatisfies(invocation.action.approvalLevel, required)) {
                throw new Error('The resolved tool approval exceeds its authorized action level.');
            }
        } catch (error) {
            throw new SproutWorkflowFailureError(
                `Package tool "${descriptor.id}" approval could not be verified before dispatch.`,
                {kind: 'approval', code: 'package_tool.approval_changed', retryable: false, sideEffectState: 'none'},
                error,
            );
        }
    }

    private async mutationToolHandlerContext(
        loaded: LoadedPackageDescriptor<SproutTool>,
        context: WorkflowActionAdapterContext | Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<SproutMutationToolContext> {
        if (
            context.catalogSnapshotId.length === 0
            || context.stepAttemptId === null
            || !Number.isInteger(context.stepAttemptId)
            || context.stepAttemptId < 1
        ) {
            throw new Error(
                `Mutating package tool "${loaded.descriptor.id}" has no exact `
                + 'engine binding.',
            );
        }
        const execution = {
            runId: context.workflowRunId,
            rootWorkflowRunId: context.rootWorkflowRunId,
            workflowName: context.workflowName,
            stepId: context.stepId,
            catalogSnapshotId: context.catalogSnapshotId,
            stepAttemptId: context.stepAttemptId,
            runStartedAt: context.runStartedAt ?? null,
            context: {},
            ...(context.packageInvocationConfigs === undefined
                ? {}
                : {packageInvocationConfigs: context.packageInvocationConfigs}),
        } satisfies InvocationExecution;
        const integrations = await this.resolvePersistedToolIntegrations(
            loaded,
            {
                userId: context.principal.userId,
                teamId: context.principal.teamId,
            },
            execution.workflowName,
            context.bindingAuthority.bindings,
        );
        const invocation = this.createWorkflowToolContext(
            loaded,
            {
                userId: context.principal.userId,
                teamId: context.principal.teamId,
            },
            execution,
            context.signal,
            integrations,
        );
        return {
            ...invocation,
            action: {
                idempotencyKey: actionIdempotencyKey(context),
                actionSetId: context.actionSetId,
                actionId: context.actionId,
                approvalLevel: context.approvalLevel,
            },
        };
    }

    private workflowToolContext(
        loaded: LoadedPackageDescriptor<SproutTool>,
        principal: InvocationPrincipal,
        execution: InvocationExecution,
        signal: AbortSignal,
        boundIntegrationCredentials: BoundIntegrationCredentials,
    ): SproutWorkflowToolContext {
        const integrations = this.resolveAdmittedToolIntegrations(
            loaded,
            principal,
            boundIntegrationCredentials,
        );
        return this.createWorkflowToolContext(
            loaded,
            principal,
            execution,
            signal,
            integrations,
        );
    }

    private createWorkflowToolContext(
        loaded: LoadedPackageDescriptor<SproutTool>,
        principal: InvocationPrincipal,
        execution: InvocationExecution,
        signal: AbortSignal,
        integrations: ReadonlyMap<string, BoundIntegration>,
    ): SproutWorkflowToolContext {
        const module = this.runtime.resolveExactModule(loaded.binding);
        const packageConfig = resolvePackageInvocationConfig(
            module,
            execution.packageInvocationConfigs ?? [],
        );
        const invocation = this.invocationContext(
            module,
            principal,
            execution,
            signal,
            packageConfig,
            primaryIntegration(integrations),
        );
        return {
            ...invocation,
            origin: {
                kind: 'workflow',
                runId: execution.runId,
                stepId: execution.stepId,
                workflow: workflowInvocation(execution),
            },
            caller: exactCaller(principal),
            integrations,
            packageSnapshot: exactPackageSnapshot(loaded, invocation),
        };
    }

    private agentToolContext(
        loaded: LoadedPackageDescriptor<SproutTool>,
        principal: InvocationPrincipal,
        execution: InvocationExecution,
        signal: AbortSignal,
        agentName: string,
        boundIntegrationCredentials: BoundIntegrationCredentials,
    ): SproutAgentToolContext {
        this.assertAgentToolAccess(loaded, agentName);
        const module = this.runtime.resolveExactModule(loaded.binding);
        const packageConfig = resolvePackageInvocationConfig(
            module,
            execution.packageInvocationConfigs ?? [],
        );
        const integrations = this.resolveAdmittedToolIntegrations(
            loaded,
            principal,
            boundIntegrationCredentials,
        );
        const invocation = this.invocationContext(
            module,
            principal,
            execution,
            signal,
            packageConfig,
            primaryIntegration(integrations),
        );
        return {
            ...invocation,
            origin: {kind: 'agent', agentName},
            caller: exactCaller(principal),
            integrations,
            packageSnapshot: exactPackageSnapshot(loaded, invocation),
        };
    }

    private resolveAdmittedToolIntegrations(
        loaded: LoadedPackageDescriptor<SproutTool>,
        principal: InvocationPrincipal,
        credentials: BoundIntegrationCredentials,
    ): ReadonlyMap<string, BoundIntegration> {
        const integrations = new Map<string, BoundIntegration>();
        for (const provider of this.descriptorIntegrationIds(loaded)) {
            const credential = credentials.get(provider);
            if (credential === undefined || principal.userId === null) {
                throw new Error(
                    `Package tool "${loaded.descriptor.id}" exact integration credential `
                    + `"${provider}" is unavailable.`,
                );
            }
            const retained = this.retainedIntegration(
                credential.provider,
                credential.packageBinding,
            );
            const invocation = this.integrationInvocation(credential, retained);
            integrations.set(provider, {id: provider, invocation});
        }
        return integrations;
    }

    private async resolvePersistedToolIntegrations(
        loaded: LoadedPackageDescriptor<SproutTool>,
        principal: InvocationPrincipal,
        workflowName: string,
        bindings: readonly WorkflowActionAdapterContext['bindingAuthority']['bindings'][number][],
    ): Promise<ReadonlyMap<string, BoundIntegration>> {
        const integrations = new Map<string, BoundIntegration>();
        for (const provider of this.descriptorIntegrationIds(loaded)) {
            const candidates = bindings.filter((binding) => binding.provider === provider);
            if (candidates.length !== 1 || principal.userId === null) {
                throw new Error(
                    `Package tool "${loaded.descriptor.id}" exact integration binding `
                    + `"${provider}" is missing or duplicated.`,
                );
            }
            const invocation = await this.resolveBoundIntegration(
                candidates[0],
                principal.userId,
                workflowName,
            );
            integrations.set(provider, {id: provider, invocation});
        }
        return integrations;
    }

    private assertWorkflowToolAccess(
        loaded: LoadedPackageDescriptor<SproutTool>,
        workflowName: string,
    ): void {
        if (!loaded.descriptor.surfaces.includes('workflow')) {
            throw new Error(
                `Package tool "${loaded.descriptor.id}" is unavailable to workflows.`,
            );
        }
        assertToolWorkflowVisibility(
            loaded.descriptor.visibility,
            workflowName,
            loaded.descriptor.id,
        );
    }

    private assertAgentToolAccess(
        loaded: LoadedPackageDescriptor<SproutTool>,
        agentName: string,
    ): void {
        if (!loaded.descriptor.surfaces.includes('agent')) {
            throw new Error(
                `Package tool "${loaded.descriptor.id}" is unavailable to agents.`,
            );
        }
        const allowed = loaded.descriptor.visibility?.allowedAgents;
        if (allowed !== undefined && !allowed.includes(agentName)) {
            throw new Error(
                `Package tool "${loaded.descriptor.id}" is unavailable to agent `
                + `"${agentName}".`,
            );
        }
    }

    private invocationContext(
        module: LoadedPackageModule,
        principal: InvocationPrincipal,
        execution: InvocationExecution | undefined,
        signal: AbortSignal,
        packageConfig: unknown,
        integration?: SproutIntegrationInvocation,
        capabilityIntegrationOverride?: PackageHostCapabilityInvocation['integration'],
    ): SproutInvocationContext {
        const capabilityPackageConfig = packageConfig === undefined
            ? undefined
            : projectPublicPackageConfig(
                packageConfig,
                module.definition.invocation?.configSecretFields ?? [],
            );
        const configRevision = stableSha256({
            schemaRevision: module.invocation?.configRevision ?? stableSha256(null),
            config: capabilityPackageConfig ?? null,
        });
        const capabilityIntegration = integration === undefined
            ? capabilityIntegrationOverride
            : this.hostCapabilityIntegration(integration);
        const capabilityBase: Omit<
            PackageHostCapabilityInvocation,
            'capability' | 'operation' | 'input'
        > = {
            packageName: module.packageName,
            packageVersion: module.packageVersion,
            packageDependencies: module.dependencies,
            signal,
            principal,
            ...(execution === undefined ? {} : {execution}),
            ...(capabilityPackageConfig === undefined
                ? {}
                : {packageConfig: capabilityPackageConfig}),
            ...(capabilityIntegration === undefined
                ? {}
                : {integration: capabilityIntegration}),
        };
        const host: SproutHostCapabilityDispatcher = {
            invoke: ({capability, operation, input}) => this.capabilities.invoke({
                ...capabilityBase,
                capability,
                operation,
                input,
            }),
        };
        return {
            signal,
            host,
            package: {
                name: module.packageName,
                version: module.packageVersion,
                configRevision,
                ...(packageConfig === undefined ? {} : {config: packageConfig}),
            },
            ...(integration === undefined ? {} : {integration}),
        };
    }

    private hostCapabilityIntegration(
        integration: SproutIntegrationInvocation,
    ): NonNullable<PackageHostCapabilityInvocation['integration']> {
        const packageBinding = {
            packageName: integration.connection.packageName,
            packageVersion: integration.connection.packageVersion,
            credentialSchemaVersion: integration.connection.credentialSchemaVersion,
            configRevision: integration.connection.configRevision,
        };
        const loaded = this.retainedIntegration(
            integration.provider,
            packageBinding,
        );
        return {
            provider: integration.provider,
            config: asRecord(projectPublicPackageConfig(
                integration.config,
                loaded.descriptor.configSecretFields,
            )),
        };
    }

    async resolveRepositoryAuth(
        request: RepositoryAuthResolutionRequest,
    ): Promise<SproutRepositoryAuthResult> {
        const binding = WorkflowEngineIntegrationCredentialBindingSchema.parse(request.binding);
        const repositoryRequest = SproutRepositoryAuthRequestSchema.parse({
            repositoryUrl: request.repositoryUrl,
            ...(request.purpose === undefined ? {} : {purpose: request.purpose}),
        });
        const loaded = this.retainedIntegration(
            binding.provider,
            binding.packageBinding,
        );
        const integration = await this.resolveBoundIntegration(
            binding,
            request.callerUserId,
            request.workflowName,
            loaded,
        );
        if (
            loaded.descriptor.capabilities?.repositoryAuth !== true
            || loaded.descriptor.connector.resolveRepositoryAuth === undefined
        ) {
            throw new Error(
                `Integration "${binding.provider}" has no repository authentication connector.`,
            );
        }
        const module = this.runtime.resolveExactModule(loaded.binding);
        const packageConfig = resolvePackageInvocationConfig(
            module,
            this.activePackageInvocationConfigs,
        );
        const context = this.invocationContext(
            module,
            {userId: request.callerUserId, teamId: null},
            undefined,
            request.signal,
            packageConfig,
            integration,
        );
        if (context.integration === undefined) {
            throw new Error(
                `Integration "${binding.provider}" repository authentication is unbound.`,
            );
        }
        const boundContext: SproutBoundIntegrationInvocationContext = {
            ...context,
            integration: context.integration,
        };
        const snapshot = this.auditConnections.get(integration);
        if (this.invocationHistory && !snapshot) throw new Error('Integration audit binding is unavailable.');
        const attribution = {...integrationInvocationContext.get(), ...request.attribution,
            actorUserId: request.callerUserId, workflowName: request.workflowName,
            ...(snapshot?.scope.kind === 'team' ? {teamId: snapshot.scope.id} : {}),
        };
        const repositoryAuth = loaded.descriptor.connector.resolveRepositoryAuth.bind(loaded.descriptor.connector);
        const resolveAuth = () => repositoryAuth(repositoryRequest, boundContext);
        const result = this.invocationHistory && snapshot && repositoryRequest.purpose === 'commit'
            ? await this.invocationHistory.invoke({operation: 'storage.git_commit_identity', source: 'storage',
                connections: [snapshot], attribution}, () => Promise.resolve(resolveAuth()))
            : await resolveAuth();
        const credential = SproutRepositoryAuthResultSchema.parse(result);
        if (snapshot) retainCredentialInvocationEvidence(credential, {connections: [snapshot], attribution});
        return credential;
    }

    private async resolveBoundIntegration(
        binding: WorkflowEngineIntegrationCredentialBinding,
        callerUserId: string | null,
        workflowName: string,
        retainedIntegration?: LoadedPackageDescriptor<SproutIntegration>,
    ): Promise<SproutIntegrationInvocation> {
        if (callerUserId === null) {
            throw new Error('Package integration invocation requires an exact caller.');
        }
        const resolved = await this.integrationCredentials.resolveBoundCredential({
            callerUserId,
            workflowName,
            binding,
        });
        if (resolved === null) {
            throw new Error('Exact package integration credential is unavailable.');
        }
        const loaded = retainedIntegration
            ?? this.retainedIntegration(resolved.provider, resolved.packageBinding);
        return this.integrationInvocation(resolved, loaded, binding.bindingRef);
    }

    private integrationInvocation(
        credential: BoundIntegrationCredential,
        loaded: LoadedPackageDescriptor<SproutIntegration>,
        admittedBindingRef = credential.admittedBindingRef,
    ): SproutIntegrationInvocation {
        const runtimePackageBinding = this.runtimeConnectionPackageBinding(loaded);
        if (
            loaded.descriptor.id !== credential.provider
            || stableJson(runtimePackageBinding) !== stableJson(credential.packageBinding)
        ) {
            throw new Error(
                `Exact integration package binding for "${credential.provider}" is unavailable.`,
            );
        }
        const config = credential.integrationConfig;
        const material = loaded.descriptor.credential.parse(
            credential.authType === 'username_password'
                ? {
                    authType: credential.authType,
                    username: credential.username,
                    password: credential.password,
                }
                : {
                    authType: credential.authType,
                    accessToken: credential.accessToken,
                    refreshToken: null,
                    expiresAt: null,
                    accountId: credential.accountId,
                    scopes: credential.scopes,
                },
        );
        const invocation = {
            provider: credential.provider,
            config,
            credential: material,
            connection: {
                // A package puts this ref into anything a later mutation must be
                // bound to, so it is always the binding digest admission checks.
                // The digest covers the workflow alias, which the resolved
                // credential does not carry, so recomputing it here would hand
                // the package a ref the run never admitted; the admitted ref is
                // passed through whenever the caller holds the engine binding.
                ref: admittedBindingRef ?? workflowIntegrationBindingRef(credential),
                ...runtimePackageBinding,
            },
        };
        this.auditConnections.set(invocation, {...credential.connectionReference, packageBinding: credential.packageBinding});
        return invocation;
    }


    private invokeAuditedTool<T>(
        descriptor: SproutTool,
        invocation: SproutAgentToolContext | SproutWorkflowToolContext | SproutMutationToolContext,
        execute: () => T | Promise<T>,
        extra: InvocationAttribution = {},
    ): Promise<T> {
        if (!this.invocationHistory) return Promise.resolve(execute());
        const connections = [...invocation.integrations.values()].map(integration => this.auditConnections.get(integration.invocation));
        if (connections.some(connection => connection === undefined)) throw new Error('Integration audit binding is unavailable.');
        const inherited = integrationInvocationContext.get();
        const workflow = invocation.origin.kind === 'workflow' ? invocation.origin : null;
        const action = 'action' in invocation ? invocation.action : null;
        const attribution: InvocationAttribution = {
            ...inherited, actorUserId: invocation.caller.userId, teamId: invocation.caller.teamId,
            ...(workflow ? {workflowRunId: workflow.runId, rootWorkflowRunId: inherited.rootWorkflowRunId ?? workflow.runId,
                workflowName: workflow.workflow.name, stepId: workflow.stepId} : {}),
            ...(action && action.actionSetId !== 'standalone-mcp' ? {actionSetId: action.actionSetId} : {}),
            ...extra,
        };
        return this.invocationHistory.invoke({operation: descriptor.id, source: workflow ? 'workflow' : 'mcp',
            attribution, connections: connections.filter((connection): connection is InvocationConnectionSnapshot => connection !== undefined),
            mutating: descriptor.effect === 'mutation'}, () => Promise.resolve(execute()));
    }

    private retainedIntegration(
        provider: string,
        packageBinding: ResolvedIntegrationCredentialBinding['packageBinding'],
    ): LoadedPackageDescriptor<SproutIntegration> {
        const candidates = this.runtime.retainedIntegrationCandidates(
            packageBinding.packageName,
            packageBinding.packageVersion,
            provider,
        ).filter((candidate) =>
            candidate.descriptor.credentialSchemaVersion
                === packageBinding.credentialSchemaVersion
            && stableJson(this.runtimeConnectionPackageBinding(candidate))
                === stableJson(packageBinding)
        );
        if (candidates.length !== 1) {
            throw new Error(
                `Exact retained integration package binding for "${provider}" is unavailable.`,
            );
        }
        return candidates[0];
    }

    private webhookIntegration(
        module: LoadedPackageModule,
        provider: string,
        connection: WebhookConnectionIdentity,
    ): SproutIntegrationInvocation | undefined {
        const loaded = module.descriptors.find(
            (candidate): candidate is LoadedPackageDescriptor<SproutIntegration> =>
                candidate.descriptor.kind === 'integration'
                && candidate.descriptor.id === provider,
        );
        if (loaded === undefined || loaded.connectionPackageBinding === undefined) {
            return undefined;
        }
        return {
            provider,
            config: connection.config,
            credential: undefined,
            connection: {
                ref: connection.connectionRef,
                ...this.runtimeConnectionPackageBinding(loaded),
            },
        };
    }

    private parseDescriptorSlot(
        loaded: LoadedPackageDescriptor,
        slot: string,
        value: unknown,
    ): unknown {
        const original = originalSchema(loaded.descriptor, slot);
        if (original !== undefined) return original.parse(value);
        const materialized = (loaded.schemas as Partial<Record<string, MaterializedPackageSchema>>)[slot];
        if (materialized === undefined) {
            throw new Error(
                `${loaded.descriptor.kind} "${loaded.descriptor.id}" has no ${slot} schema.`,
            );
        }
        const module = this.runtime.resolveExactModule(loaded.binding);
        const contracts: Record<string, Readonly<Record<string, unknown>>> = {};
        for (const candidate of module.descriptors) {
            for (const schema of Object.values(candidate.schemas)) {
                contracts[schema.contractId] = schema.jsonSchema;
            }
        }
        contracts[materialized.contractId] = materialized.jsonSchema;
        const validator = compileWorkflowJsonSchema(bundleWorkflowContractSchema(
            materialized.contractId,
            contracts,
        ));
        const result = validator.safeParse(value);
        if (!result.success) {
            throw new Error(
                `${loaded.descriptor.kind} "${loaded.descriptor.id}" ${slot} is invalid.`,
            );
        }
        return result.data;
    }

    private parseExactToolSlot(
        loaded: LoadedPackageDescriptor<SproutTool>,
        slot: 'input' | 'output',
        value: unknown,
        packageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[],
    ): WorkflowValue {
        const module = this.runtime.resolveExactModule(loaded.binding);
        const modules = this.exactToolValidationModules(module, packageModuleArtifacts)
            .map((candidate) => Object.freeze({
                ...candidate,
                descriptors: Object.freeze(candidate.descriptors.filter((descriptor) =>
                    descriptor.descriptor.kind === 'contract'
                    || (
                        candidate === module
                        && descriptor.binding.kind === 'tool'
                        && descriptor.binding.id === loaded.binding.id
                    )
                )),
            }));
        const registry = createExactPackageModuleZodContractRegistry(modules);
        return parseWorkflowZodContractValue(
            registry,
            requiredDescriptorSchema(loaded, slot),
            value,
            `Package Tool "${loaded.descriptor.id}" ${slot}`,
        );
    }

    private exactToolValidationModules(
        module: LoadedPackageModule,
        packageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[],
    ): readonly LoadedPackageModule[] {
        const available = packageModuleArtifacts === undefined
            ? this.runtime.activeSnapshot()?.modules
            : packageModuleArtifacts.map((artifact) => this.runtime.resolveExactModule(artifact));
        if (available === undefined) {
            throw new WorkflowZodRuntimeRegistryError(
                'Package Tool exact Zod validation requires an active package runtime.',
            );
        }
        const modulesByName = new Map(available.map((candidate) => [
            candidate.packageName,
            candidate,
        ]));
        const closure: LoadedPackageModule[] = [];
        const pending = [module];
        const visited = new Set<string>();
        while (pending.length > 0) {
            const current = pending.pop();
            if (current === undefined || visited.has(current.packageName)) continue;
            visited.add(current.packageName);
            closure.push(current);
            for (const dependencyName of current.dependencies) {
                const dependency = modulesByName.get(dependencyName);
                if (dependency === undefined) {
                    throw new WorkflowZodRuntimeRegistryError(
                        `Package Tool "${module.packageName}" exact Zod validation is missing `
                        + `dependency "${dependencyName}" from its package artifact closure.`,
                    );
                }
                pending.push(dependency);
            }
        }
        return Object.freeze(closure);
    }

    private requiredOriginalSchema(
        descriptor: SproutTool,
        slot: 'input' | 'output',
        loaded: LoadedPackageDescriptor,
    ): ZodType {
        const schema = originalSchema(descriptor, slot);
        if (schema !== undefined) return schema;
        return WorkflowValueSchema.refine((value) => {
            try {
                this.parseDescriptorSlot(loaded, slot, value);
                return true;
            } catch {
                return false;
            }
        });
    }

}

function originalSchema(
    descriptor: LoadedPackageDescriptor['descriptor'],
    slot: string,
): ZodType | undefined {
    const value = (descriptor as unknown as Readonly<Record<string, unknown>>)[slot];
    return isZodSchema(value) ? value : undefined;
}

function isZodSchema(value: unknown): value is ZodType {
    return typeof value === 'object'
        && value !== null
        && typeof (value as {parse?: unknown}).parse === 'function';
}

function requiredToolMutationApproval(
    descriptor: SproutTool,
): 'none' | 'normal' | 'critical' {
    if (descriptor.effect !== 'mutation') {
        throw new Error(
            `Mutating package tool "${descriptor.id}" has no explicit approval level.`,
        );
    }
    return descriptor.approvalFloor;
}

function nodePrincipal(context: NodeRunnerContext): InvocationPrincipal {
    const sessionId = stringOrNull(context.context.sessionId);
    return {
        userId: stringOrNull(context.context.userId),
        teamId: context.teamId ?? stringOrNull(context.context.teamId),
        ...(sessionId === null ? {} : {sessionId}),
    };
}

function exactCaller(principal: InvocationPrincipal): Readonly<{
    userId?: string;
    teamId?: string;
    sessionId?: string;
}> {
    return {
        ...(principal.userId === null ? {} : {userId: principal.userId}),
        ...(principal.teamId === null ? {} : {teamId: principal.teamId}),
        ...(principal.sessionId === undefined ? {} : {sessionId: principal.sessionId}),
    };
}

function workflowInvocation(execution: InvocationExecution) {
    return {
        name: execution.workflowName,
        catalogSnapshotId: execution.catalogSnapshotId,
        stepAttemptId: String(execution.stepAttemptId),
        runStartedAt: execution.runStartedAt,
    } as const;
}

function exactPackageSnapshot(
    loaded: LoadedPackageDescriptor<SproutTool>,
    invocation: SproutInvocationContext,
) {
    return {
        name: invocation.package.name,
        version: invocation.package.version,
        artifactDigest: loaded.binding.artifactDigest,
        configRevision: invocation.package.configRevision,
    } as const;
}

function primaryIntegration(
    integrations: ReadonlyMap<string, BoundIntegration>,
): SproutIntegrationInvocation | undefined {
    if (integrations.size !== 1) return undefined;
    return integrations.values().next().value?.invocation;
}

function requireAgentOrigin(context: McpToolContext): string {
    if (context.origin?.kind !== 'agent') {
        throw new Error('Package Tool MCP invocation requires an exact agent origin.');
    }
    if (
        context.agentName !== undefined
        && context.agentName !== context.origin.agentName
    ) {
        throw new Error('Package Tool MCP invocation has mismatched agent identities.');
    }
    return context.origin.agentName;
}

function mutationToolNames(registries: PackageModuleRegistries): string[] {
    return [...registries.tools.values()]
        .filter((loaded) => loaded.descriptor.effect === 'mutation')
        .map((loaded) => loaded.descriptor.id)
        .sort((left, right) => left.localeCompare(right));
}

function requiredDescriptorSchema(
    loaded: LoadedPackageDescriptor,
    slot: 'input' | 'output',
): MaterializedPackageSchema {
    if (Object.prototype.hasOwnProperty.call(loaded.schemas, slot)) {
        return loaded.schemas[slot];
    }
    throw new Error(
        `${loaded.descriptor.kind} "${loaded.descriptor.id}" has no exact ${slot} schema identity.`,
    );
}

function nodeExecution(context: NodeRunnerContext): InvocationExecution {
    const workflowRun = context.workflow?.workflowRun;
    return {
        runId: context.runId,
        rootWorkflowRunId: workflowRun?.rootWorkflowRunId ?? context.runId,
        workflowName: context.workflow?.workflowName
            ?? workflowRun?.workflowName
            ?? 'unknown',
        stepId: context.nodeId ?? 'unknown',
        catalogSnapshotId: context.workflow?.engineBinding?.catalogSnapshotId ?? 'unknown',
        stepAttemptId: context.workflow?.engineBinding?.stepAttemptId ?? 0,
        runStartedAt: context.runStartedAt ?? null,
        context: context.context,
        ...(context.workflow?.engineBinding?.packageModuleArtifacts === undefined
            ? {}
            : {
                packageModuleArtifacts:
                    context.workflow.engineBinding.packageModuleArtifacts,
            }),
        ...(context.workflow?.engineBinding?.packageInvocationConfigs === undefined
            ? {}
            : {
                packageInvocationConfigs:
                    context.workflow.engineBinding.packageInvocationConfigs,
            }),
    };
}

function exactNodeExecution(
    context: NodeRunnerContext,
    binding: PackageRuntimeBinding,
): InvocationExecution {
    const execution = nodeExecution(context);
    if (
        context.workflow === undefined
        || context.workflow.workflowName === undefined
        || context.workflow.workflowName.trim().length === 0
        || context.nodeId === undefined
        || context.nodeId.trim().length === 0
        || context.workflow.engineBinding === undefined
        || execution.catalogSnapshotId === 'unknown'
        || execution.catalogSnapshotId.trim().length === 0
        || !Number.isInteger(execution.stepAttemptId)
        || execution.stepAttemptId < 1
    ) {
        throw new Error(
            `Package workflow Tool "${binding.id}" requires an exact engine binding.`,
        );
    }
    const exactArtifact = context.workflow.engineBinding.packageModuleArtifacts.find(
        (artifact) => artifact.packageName === binding.packageName
            && artifact.packageVersion === binding.packageVersion
            && artifact.artifactDigest === binding.artifactDigest,
    );
    if (
        exactArtifact === undefined
        || !exactArtifact.runtime.descriptors.some((descriptor) =>
            stableJson(descriptor.binding) === stableJson(binding)
        )
    ) {
        throw new Error(
            `Package workflow Tool "${binding.id}" exact artifact is absent from its `
            + 'executable snapshot.',
        );
    }
    return execution;
}

function requireNodeSignal(context: NodeRunnerContext, toolId: string): AbortSignal {
    if (context.signal === undefined) {
        throw new Error(
            `Package workflow Tool "${toolId}" requires the engine cancellation signal.`,
        );
    }
    return context.signal;
}

function mcpExecution(
    context: McpToolContext,
    activePackageInvocationConfigs: readonly PackageInvocationConfigSnapshot[],
): InvocationExecution {
    const workflow = context.workflowRun;
    return {
        runId: workflow?.id ?? context.scopeId ?? 'mcp',
        rootWorkflowRunId: workflow?.rootWorkflowRunId ?? workflow?.id ?? 'mcp',
        workflowName: workflow?.executingWorkflowName
            ?? workflow?.workflowName
            ?? context.workflowName
            ?? 'mcp',
        stepId: workflow?.nodeId ?? context.actionInstanceId ?? 'tool',
        catalogSnapshotId: workflow?.catalogSnapshotId ?? 'mcp',
        stepAttemptId: workflow?.stepAttemptId ?? 0,
        runStartedAt: null,
        context: {},
        packageInvocationConfigs: workflow === undefined
            ? activePackageInvocationConfigs
            : workflow.packageInvocationConfigs ?? [],
    };
}

function actionIdempotencyKey(
    context: Pick<WorkflowActionAdapterContext, 'actionSetId' | 'actionId' | 'requestDigest'>,
): string {
    return stableSha256({
        actionSetId: context.actionSetId,
        actionId: context.actionId,
        requestDigest: context.requestDigest,
    });
}

function packageToolRequest(
    context: Pick<WorkflowActionAdapterContext, 'originInspection'>,
): unknown {
    const persisted = WorkflowActionInspectionSchema.safeParse(context.originInspection);
    if (!persisted.success || persisted.data.decision !== 'dispatch') return undefined;
    const evidence = persisted.data.evidence;
    if (
        typeof evidence !== 'object'
        || evidence === null
        || Array.isArray(evidence)
    ) {
        return undefined;
    }
    const record = evidence as Readonly<Record<string, unknown>>;
    if (Object.prototype.hasOwnProperty.call(record, 'packageToolRequest')) {
        return record.packageToolRequest;
    }
    // Compatibility is intentionally decode-only: retired journal rows may be
    // resumed, but new inspections are emitted with packageTool* keys below.
    return record.packageFunctionRequest;
}

function packageToolRequestInspection(
    request: unknown,
): WorkflowActionInspection {
    return WorkflowActionInspectionSchema.parse({
        decision: 'dispatch',
        evidence: {
            packageToolRequest: WorkflowValueSchema.parse(request),
        },
        authoritativeLookup: null,
        pollAfterMs: null,
    });
}

function packageToolResultInspection(
    request: unknown,
    result: unknown,
): WorkflowActionInspection {
    return WorkflowActionInspectionSchema.parse({
        decision: 'applied',
        evidence: {
            packageToolRequest: WorkflowValueSchema.parse(request),
            packageToolResult: WorkflowValueSchema.parse(result),
        },
        authoritativeLookup: null,
        pollAfterMs: null,
    });
}

function packageToolNotAppliedInspection(
    request: unknown,
    error: Readonly<{
        message: string;
        workflowFailure: Readonly<Record<string, unknown>>;
    }>,
): WorkflowActionInspection {
    return WorkflowActionInspectionSchema.parse({
        decision: 'not_applied',
        evidence: {
            packageToolRequest: WorkflowValueSchema.parse(request),
            packageToolFailure: WorkflowValueSchema.parse({
                message: error.message,
                ...error.workflowFailure,
            }),
        },
        authoritativeLookup: null,
        pollAfterMs: null,
    });
}

function ambiguousPackageToolInspection(): WorkflowActionInspection {
    return WorkflowActionInspectionSchema.parse({
        decision: 'ambiguous',
        evidence: {packageToolRecovery: 'unavailable'},
        authoritativeLookup: null,
        pollAfterMs: null,
    });
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('Package integration config must be an object.');
    }
    return value as Readonly<Record<string, unknown>>;
}

function isPromise(value: unknown): value is Promise<unknown> {
    return typeof value === 'object'
        && value !== null
        && typeof (value as {then?: unknown}).then === 'function';
}

function moduleKindForDescriptor(
    kind: PackageRuntimeBinding['kind'],
): 'function' | 'tool' | 'integration' | null {
    if (kind === 'validator') return 'function';
    if (kind === 'tool') return 'tool';
    if (kind === 'integration' || kind === 'webhook' || kind === 'trigger') {
        return 'integration';
    }
    return null;
}

function moduleCapabilityKey(ref: {
    moduleId: string;
    kind: 'workflow' | 'function' | 'tool' | 'integration';
    capability: string;
}): string {
    return `${ref.moduleId}\u0000${ref.kind}\u0000${ref.capability}`;
}

function parseModuleCapabilityKey(key: string): {
    moduleId: string;
    kind: 'workflow' | 'function' | 'tool' | 'integration';
    capability: string;
} {
    const parts = key.split('\u0000');
    if (parts.length !== 3) {
        throw new Error('Invalid package module capability identity.');
    }
    const [moduleId, rawKind, capability] = parts;
    if (!['workflow', 'function', 'tool', 'integration'].includes(rawKind)) {
        throw new Error('Invalid package module capability identity.');
    }
    return {
        moduleId,
        kind: rawKind as 'workflow' | 'function' | 'tool' | 'integration',
        capability,
    };
}
