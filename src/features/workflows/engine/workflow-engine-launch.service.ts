import {canReadWorkflowRun} from '../runtime/workflow-run-access';
import {randomUUID} from 'node:crypto';
import {Injectable, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {z} from 'zod';
import {DataSource, IsNull, type EntityManager, type Repository} from 'typeorm';
import {
    IntegrationProviderIdSchema,
    WorkflowCredentialSelectionSchema,
    type IntegrationProviderId,
    type SproutTool,
} from '@sprout/sdk';
import {
    agentToolNames,
    type AgentConfig,
} from '../../agent-configs/schemas/agent-config.schema';
import {
    assertWorkflowLlmDecisionSupportsMode,
    WorkflowLlmExecutionDecisionSchema,
} from '../../agents/llm/contracts/workflow-llm-decision';
import {resolveRuntimeMode} from '../../agents/runtime/agent-mode';
import {
    ASSISTANT_AGENT_NAME,
    AgentConversationBindingUnavailableError,
    AgentConversationSessionService,
    WORKFLOW_MASTER_AGENT_NAME,
    agentConversationTeamKey,
    workflowMasterConversationKey,
    type AgentConversationBindingRef,
} from '../../agents/llm/sessions/agent-conversation-session.service';
import {
    AgentConversationBindingEntity,
} from '../../agents/llm/sessions/agent-conversation-binding.entity';
import type {LlmProvider} from '../../identity/auth/auth.types';
import {
    CredentialManagerService,
    type ResolvedCredential,
} from '../../identity/auth/credential-manager.service';
import {
    IntegrationCredentialService,
    type ResolvedIntegrationCredentialBinding,
} from '../../identity/auth/integration-credential.service';
import type {CredentialAuditRef} from '../../identity/auth/team-credential.types';
import {UserService} from '../../identity/users/user.service';
import {UserIdentityService} from '../../identity/users/user-identity.service';
import {UserEntity} from '../../identity/users/user.entity';
import {UserIdentityEntity} from '../../identity/users/entities/user-identity.entity';
import {TeamModulePolicyService} from '../../modules';
import {ToolRegistryService} from '../../mcp/tools/tool-registry.service';
import {assertToolWorkflowVisibility} from '../../mcp/tools/tool-surfaces';
import {
    ApprovalApproverConstraintsSchema,
    ApprovalRequesterConstraintsSchema,
} from '../../approvals/approval-contracts';
import {
    type ApprovalPolicyConfig,
    ApprovalPolicyConfigSchema,
    buildApprovalPolicyConfig,
    intersectApprovalPolicies,
    requiresApprovalForAction,
} from '../../approvals/approval-policy';
import {AppConfig} from '../../../platform/config/app.config';
import {
    WorkflowChannelDeliveryDestinationSchema,
} from '../../channels/core/workflow-question-delivery';
import {resolveConversationTraceId} from '../../channels/core/conversation/channel-scope.util';
import {
    WorkflowCatalogRegistryService,
    type ActiveWorkflowDefinition,
    type WorkflowCatalogContract,
    PackageRuntimeRegistryService,
} from '../catalog';
import {PackageRuntimeBindingSchema} from '../catalog/package-runtime-binding';
import {
    createExactPackageModuleZodContractRegistry,
    packageDescriptorIntegrationIds,
    parsePackageModuleArtifactSnapshot,
    selectExecutablePackageModuleArtifacts,
    snapshotPackageModuleArtifact,
    type LoadedPackageDescriptor,
    type PackageModuleArtifactSnapshot,
    type PackageRuntimeBinding,
} from '../catalog/package-module-loader';
import {
    resolveWorkflowEngineToolCompilationDescriptor,
    workflowEngineContractArtifact,
} from '../catalog/workflow-engine-tool-catalog';
import {
    PackageInvocationConfigSnapshotSchema,
    type PackageInvocationConfigSnapshot,
} from '../catalog/package-invocation-config';
import {PackageRuntimeBridgeService} from '../runtime/package-runtime-bridge.service';
import {WorkflowRunEntity} from '../entities/workflow-run.entity';
import {
    isWorkflowCommunicationTool,
    WORKFLOW_COMMUNICATION_TOOL_NAMES,
} from '../../mcp/contracts/workflow-communication-tools';
import {
    isReadOnlyModeTool,
    type AgentToolMode,
} from '../../mcp/tools/tool-mode';
import {WorkflowBudgetAccountEntity} from '../entities/workflow-recovery-state.entities';
import {WorkflowStepStateEntity} from '../entities/workflow-step-state.entity';
import {
    WorkflowInputValidatorFailureError,
    type WorkflowInputValidatorFailureCode,
} from '../validators/workflow-input-validator.decorator';
import {
    WorkflowInputValidatorRegistryService,
} from '../validators/workflow-input-validator-registry.service';
import {WorkflowActionAdapterRegistry} from './actions/workflow-action-adapter';
import {
    WorkflowActionAdapterAdmissionSchema,
    workflowActionApprovalSatisfies,
    WorkflowEngineActionAdmissionBindingSchema,
    WorkflowEngineIntegrationCredentialBindingSchema,
    workflowIntegrationBindingRef,
    type WorkflowEngineActionAdmissionBinding,
    type WorkflowEngineIntegrationCredentialBinding,
} from './action-admission';
import {WorkflowRunRelationService} from './state/workflow-run-relation.service';
import {WorkflowRunReportService} from './state/workflow-run-report.service';
import {
    DynamicWorkflowOriginSchema,
    DynamicWorkflowSourceSchema,
    type DynamicWorkflowDefinition,
    type DynamicWorkflowReachableDefinition,
    type DynamicWorkflowOrigin,
    type DynamicWorkflowSource,
} from '../dynamic/dynamic-workflow.contracts';
import {
    DynamicWorkflowAdmissionError,
    DynamicWorkflowDefinitionService,
} from '../dynamic/dynamic-workflow-definition.service';
import {
    DynamicWorkflowDefinitionEntity,
} from '../dynamic/dynamic-workflow-definition.entity';
import {
    ContractIdSchema,
    isRecord,
    stableJson,
    stableSha256,
    WORKFLOW_ENGINE_VERSION,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
    WorkflowValueSchema,
    workflowRuntimeStepId,
    type WorkflowValue,
} from './common';
import {
    COMPILED_WORKFLOW_GRAPH_VERSION,
    compileWorkflowDsl,
    CompiledWorkflowGraphSchema,
    type WorkflowActionDescriptorContract,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
    type CompiledWorkflowToolDescriptor,
    type WorkflowExpressionProgramEnvironmentRequest,
} from './compiler';
import {
    WorkflowAgentLlmBindingSchema,
    WorkflowCatalogAgentConfigSchema,
    type WorkflowAgentLlmBinding,
} from './agent-llm-resolution';
import {
    WorkflowIntegrationAliasSchema,
    WorkflowQuestionResponderUserIdSchema,
} from './dsl';
import {evaluateWorkflowExpressionAsync} from './expression';
import {
    DynamicWorkflowApprovalResolutionSchema,
    DynamicWorkflowLaunchApprovalAttestationSchema,
    DynamicWorkflowLaunchApprovalSubjectSchema,
    assertDynamicWorkflowLaunchApprovalAuthorized,
    assertDynamicWorkflowLaunchApprovalAttestation,
    createDynamicWorkflowLaunchApprovalAttestation,
    createDynamicWorkflowLaunchApprovalSubject,
    resolveDynamicWorkflowApproval,
    type DynamicWorkflowLaunchApprovalAttestation,
    type DynamicWorkflowLaunchApprovalSubject,
    type DynamicWorkflowApprovalResolution,
} from './dynamic-action-approval';
import {
    bundleWorkflowContractSchema,
    compileWorkflowJsonSchema,
    formatWorkflowJsonSchemaValidationError,
    type CompiledWorkflowJsonSchema,
} from './json-schema-validation';
import {
    type WorkflowLlmCandidate,
} from './llm-selection';
import {
    WorkflowResultEnvelopeSchema,
    type WorkflowResultEnvelope,
    type WorkflowRuntimeMetadata,
} from './result-envelope';
import {
    reduceWorkflowRuntimePolicy,
    WorkflowRuntimePolicyReductionSchema,
    WorkflowRuntimePolicySchema,
    type WorkflowRuntimePolicy,
} from './runtime-policy';
import {
    parseWorkflowZodContractValue,
    WorkflowZodRuntimeRegistryError,
    WorkflowZodRuntimeRegistryService,
} from './runtime/workflow-zod-runtime-registry.service';
import {WorkflowLiveExecutableRegistryService} from './runtime/workflow-live-executable-registry.service';
import {isUnlimitedWorkflowRuntimeLimit} from './runtime/workflow-runtime-limits';
import type {ZodContractRegistry} from './zod-contract-registry';
import {compileZodScriptType, type ZodScriptNamedType} from './zod-script-bridge';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
    WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
    workflowScriptSyntheticTypeName,
    type WorkflowScriptTypeEnvironmentDescriptor,
} from './workflow-script-type-environment';
import {
    buildWorkflowReachabilityAttestation,
    isWorkflowStepAdmitted,
    resolveWorkflowGraphReachabilityAsync,
    WorkflowEngineReachabilityAttestationSchema,
    type WorkflowEngineDefinitionReachability,
    type WorkflowEngineReachabilityAttestation,
} from './reachability';

const WorkflowTriggerAncestrySchema = z.array(
    z.string().trim().min(1).max(256),
).max(16).superRefine((ancestry, context) => {
    const seen = new Set<string>();
    for (const [index, triggerId] of ancestry.entries()) {
        if (!seen.has(triggerId)) {
            seen.add(triggerId);
            continue;
        }
        context.addIssue({
            code: 'custom',
            path: [index],
            message: 'must not contain duplicate trigger ids',
        });
    }
}).transform((ancestry) => Object.freeze([...ancestry]));

const WorkflowCallerContextSchema = z.record(
    z.string().min(1),
    WorkflowValueSchema,
).transform((context) => {
    const callerContext = {...context};
    delete callerContext.rootWorkflowRunId;
    return callerContext;
});

const WorkflowIntegrationConnectionsSchema = z.record(
    WorkflowIntegrationAliasSchema,
    z.string().trim().min(1).max(1_024),
)
    .optional()
    .transform((selection) => selection !== undefined && Object.keys(selection).length > 0
        ? selection
        : undefined);

const WorkflowEngineLaunchRequestBaseSchema = z.object({
    workflowName: WorkflowNameSchema,
    userId: z.string().trim().min(1).max(256),
    teamId: z.string().trim().min(1).max(256).nullable().optional(),
    inputs: WorkflowValueSchema,
    context: WorkflowCallerContextSchema.default({}),
    sourceAgentRunId: z.number().int().positive().nullable().default(null),
    triggerAncestry: WorkflowTriggerAncestrySchema.prefault([]),
    connectionBindings: WorkflowCredentialSelectionSchema.default({}),
    integrationConnections: WorkflowIntegrationConnectionsSchema,
    parentRuntimePolicy: WorkflowRuntimePolicyReductionSchema.optional(),
    runtimePolicy: WorkflowRuntimePolicyReductionSchema.optional(),
    destination: WorkflowChannelDeliveryDestinationSchema.nullable().default(null),
    resultDelivery: z.enum(['channel', 'none']).default('none'),
    realtimeReport: z.boolean().default(false),
    approverConstraints: ApprovalApproverConstraintsSchema.prefault({}),
    idempotencyScope: z.string().trim().min(1).max(256).optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
}).strict();

export const WorkflowEngineLaunchRequestSchema = WorkflowEngineLaunchRequestBaseSchema
    .superRefine(validateLaunchRequestEnvelope);

export const WorkflowEngineDynamicLaunchRequestSchema =
    WorkflowEngineLaunchRequestBaseSchema.omit({workflowName: true}).safeExtend({
        dynamicWorkflowDefinitionId: DynamicWorkflowOriginSchema.shape.definitionId,
    }).strict().superRefine(validateLaunchRequestEnvelope);

function validateLaunchRequestEnvelope(
    request: Readonly<{
        idempotencyScope?: string;
        idempotencyKey?: string;
        resultDelivery: 'channel' | 'none';
        realtimeReport: boolean;
        destination: z.infer<typeof WorkflowChannelDeliveryDestinationSchema> | null;
        userId: string;
        connectionBindings: Readonly<Record<string, unknown>>;
        integrationConnections?: Readonly<Record<string, string>>;
    }>,
    ctx: z.RefinementCtx,
): void {
    validateIntegrationConnectionSelection(request, ctx);
    if ((request.idempotencyScope === undefined) !== (request.idempotencyKey === undefined)) {
        ctx.addIssue({
            code: 'custom',
            message: 'idempotencyScope and idempotencyKey must be provided together',
            path: request.idempotencyScope === undefined
                ? ['idempotencyScope']
                : ['idempotencyKey'],
        });
    }
    if (request.resultDelivery === 'channel' && request.destination === null) {
        ctx.addIssue({
            code: 'custom',
            message: 'channel result delivery requires a channel destination',
            path: ['resultDelivery'],
        });
    }
    if (request.realtimeReport && request.destination === null) {
        ctx.addIssue({
            code: 'custom',
            message: 'realtime reporting requires a channel destination',
            path: ['realtimeReport'],
        });
    }
    if (
        request.destination !== null
        && request.destination.context.userId !== request.userId
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'destination.context.userId must match launch userId',
            path: ['destination', 'context', 'userId'],
        });
    }
}

function validateIntegrationConnectionSelection(
    request: Readonly<{
        connectionBindings: Readonly<Record<string, unknown>>;
        integrationConnections?: Readonly<Record<string, string>>;
    }>,
    ctx: z.RefinementCtx,
): void {
    const deprecatedProviderSelections = Object.keys(request.connectionBindings);
    if (deprecatedProviderSelections.length > 0) {
        ctx.addIssue({
            code: 'custom',
            message: 'provider-keyed connectionBindings are not supported for workflow runs; '
                + 'use alias-keyed integrationConnections',
            path: ['connectionBindings', deprecatedProviderSelections.sort()[0]],
        });
    }
}

export type WorkflowEngineLaunchRequest = z.input<typeof WorkflowEngineLaunchRequestSchema>;
export type WorkflowEngineDynamicLaunchRequest =
    z.input<typeof WorkflowEngineDynamicLaunchRequestSchema>;

export type WorkflowEngineLaunchConstraints = {
    readonly requiredModelProvider?: LlmProvider;
    readonly requiredRuntimeMode?: 'direct' | 'agent';
    readonly presetRunId?: string;
    readonly signal?: AbortSignal;
};

export const WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY: unique symbol =
    Symbol('WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY');

const WorkflowEngineEvaluationLaunchRequestSchema = z.object({
    workflowName: WorkflowNameSchema,
    userId: z.string()
        .trim()
        .min(1)
        .max(256)
        .startsWith('eval:workflow:'),
    teamId: z.string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^eval(?::|$)/u, 'evaluation teams must be "eval" or prefixed with "eval:"')
        .optional(),
    inputs: WorkflowValueSchema,
    // Evaluation-only: lets a case provision a workflow-owned storage before the
    // run exists, which is otherwise impossible because storage mounts resolve
    // against the root run id.
    runId: z.uuid().optional(),
    // Evaluation-only: a workflow that mutates anything waits for approval, so a
    // case has to be able to answer. The destination routes those approvals to the
    // scripted eval gateway instead of a real channel.
    destination: WorkflowChannelDeliveryDestinationSchema.nullable().optional(),
}).strict();

type WorkflowEngineEvaluationLaunchRequest =
    z.input<typeof WorkflowEngineEvaluationLaunchRequestSchema>;

type WorkflowEngineRootDefinitionVisibility = 'entrypoint' | 'evaluation';

export const WorkflowEngineAvailabilityRequestSchema = z.object({
    workflowName: WorkflowNameSchema,
    userId: z.string().trim().min(1).max(256),
    teamId: z.string().trim().min(1).max(256).nullable().optional(),
    connectionBindings: WorkflowCredentialSelectionSchema.default({}),
    integrationConnections: WorkflowIntegrationConnectionsSchema,
}).strict().superRefine(validateIntegrationConnectionSelection);

export type WorkflowEngineAvailabilityRequest =
    z.input<typeof WorkflowEngineAvailabilityRequestSchema>;

export const WorkflowEngineDynamicAvailabilityRequestSchema = z.object({
    dynamicWorkflowDefinitionId: DynamicWorkflowOriginSchema.shape.definitionId,
    userId: z.string().trim().min(1).max(256),
    teamId: z.string().trim().min(1).max(256).nullable().optional(),
    connectionBindings: WorkflowCredentialSelectionSchema.default({}),
    integrationConnections: WorkflowIntegrationConnectionsSchema,
}).strict().superRefine(validateIntegrationConnectionSelection);

export type WorkflowEngineDynamicAvailabilityRequest =
    z.input<typeof WorkflowEngineDynamicAvailabilityRequestSchema>;

export const WorkflowEngineAvailabilityReasonCodeSchema = z.enum([
    'invalid_request',
    'workflow_not_found',
    'child_workflow_unavailable',
    'contract_unavailable',
    'user_not_found',
    'team_access_denied',
    'workflow_access_denied',
    'agent_not_found',
    'agent_tool_unsafe',
    'function_not_found',
    'function_mutation_forbidden',
    'function_retry_unsupported',
    'action_adapter_not_found',
    'action_approval_insufficient',
    'question_delivery_unavailable',
    'question_responder_denied',
    'capability_denied',
    'llm_profile_unresolvable',
    'llm_selection_unresolvable',
    'llm_mode_unsupported',
    'llm_credentials_unavailable',
    'integration_credentials_unavailable',
    'admission_failed',
]);

export type WorkflowEngineAvailabilityReasonCode =
    z.infer<typeof WorkflowEngineAvailabilityReasonCodeSchema>;

export type WorkflowEngineAvailability =
    | {canRun: true}
    | {canRun: false; reasonCode: WorkflowEngineAvailabilityReasonCode};

export const WorkflowEngineWorkflowAccessRequestSchema = z.object({
    workflowName: WorkflowNameSchema,
    userId: z.string().trim().min(1).max(256),
    teamId: z.string().trim().min(1).max(256).nullable().optional(),
}).strict();

export type WorkflowEngineWorkflowAccessRequest =
    z.input<typeof WorkflowEngineWorkflowAccessRequestSchema>;

export type WorkflowEngineWorkflowAccess =
    | {status: 'allowed'}
    | {status: 'denied'}
    | {status: 'not_found'};

export const WorkflowEngineExecutableSourceSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('catalog-v1'),
        workflowConfigId: z.string().min(1),
    }).strict(),
    DynamicWorkflowOriginSchema,
]);

export type WorkflowEngineExecutableSource =
    | {type: 'catalog-v1'; workflowConfigId: string}
    | DynamicWorkflowOrigin;

const WorkflowEngineCompiledMutationDefinitionSchema = z.object({
    actionId: z.literal('invoke'),
    executionApproval: z.enum(['none', 'normal', 'critical']),
    onFailure: z.enum(['fail', 'return']),
    maxApprovalSetStages: z.literal(1),
    maxKnownContinuationAttemptsPerStage: z.literal(1),
}).strict();

type WorkflowEngineCompiledMutationDefinition =
    z.infer<typeof WorkflowEngineCompiledMutationDefinitionSchema>;

const WorkflowEngineInspectionIntegrationSchema = z.object({
    workflowAlias: WorkflowIntegrationAliasSchema,
    provider: IntegrationProviderIdSchema,
    ownerKind: z.enum(['personal', 'team']),
    alias: z.string().min(1).max(256).nullable(),
    accountId: z.string().nullable(),
    credentialOwnerUserId: z.string().min(1).max(256),
}).strict();

const WorkflowEngineInspectionStepSchema = z.object({
    workflowName: WorkflowNameSchema,
    stepId: z.string().min(1).max(128),
    ordinal: z.number().int().nonnegative(),
    kind: z.enum([
        'tool',
        'agent',
        'workflow',
        'branch',
        'forEach',
        'repeat',
        'questionSet',
        'value',
        'code',
    ]),
    dependencies: z.array(z.string().min(1).max(128)),
    effectKinds: z.array(z.enum([
        'tool_call',
        'model_call',
        'child_workflow',
        'question_wait',
        'external_action',
    ])),
    report: z.enum(['visible', 'internal']),
    presentation: z.discriminatedUnion('kind', [
        z.object({
            kind: z.literal('tool'),
            toolName: z.string().min(1).max(256),
            integrations: z.array(WorkflowEngineInspectionIntegrationSchema),
        }).strict(),
        z.object({
            kind: z.literal('agent'),
            agentName: z.string().min(1).max(256),
            provider: z.enum(['openai', 'anthropic']),
            model: z.string().min(1).max(256),
            reasoningEffort: z.string().min(1).max(64).nullable(),
            systemPrompt: z.string().min(1),
            tools: z.array(z.string().min(1).max(256)),
            integrations: z.array(WorkflowEngineInspectionIntegrationSchema),
            storages: z.array(z.object({
                name: z.string().min(1).max(128),
                target: z.string().min(1).max(1_024),
                access: z.enum(['readOnly', 'readWrite']),
            }).strict()),
        }).strict(),
        z.object({
            kind: z.literal('subworkflow'),
            targets: z.array(z.object({
                workflowName: WorkflowNameSchema,
                execution: z.enum(['nested', 'persistedChild']),
            }).strict()).min(1),
            collection: z.boolean(),
        }).strict(),
        z.object({kind: z.literal('other')}).strict(),
    ]),
}).strict();

const WorkflowEngineInspectionDefinitionSchema = z.object({
    workflowName: WorkflowNameSchema,
    packageName: z.string().min(1),
    packageVersion: z.string().min(1),
    sourcePath: z.string().min(1),
    yamlDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    graphDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    agentBindingsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    steps: z.array(WorkflowEngineInspectionStepSchema),
}).strict();

export const WorkflowEngineRunInspectionSchema = z.object({
    runId: z.string().min(1).max(256),
    workflowName: WorkflowNameSchema,
    workflowDisplayName: z.string().trim().min(1).max(256).nullable().default(null),
    workflowDescription: z.string().trim().min(1).max(2_000).nullable().default(null),
    status: z.enum([
        'queued',
        'running',
        'waiting',
        'cancelling',
        'completed',
        'failed',
        'cancelled',
        'recovery_required',
    ]),
    dynamicWorkflowDefinitionId: z.string().min(1).nullable().optional(),
    workflowGraphHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    runtimePolicyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    approvalPolicyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    resultDelivery: z.enum(['channel', 'none']),
    definitions: z.array(WorkflowEngineInspectionDefinitionSchema).min(1),
    resultEnvelope: WorkflowResultEnvelopeSchema,
    completionSequence: z.number().int().nonnegative(),
    createdAt: z.iso.datetime({offset: true}),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
}).strict();

export type WorkflowEngineRunInspection =
    z.infer<typeof WorkflowEngineRunInspectionSchema>;

const ModelCredentialBindingSchema = z.object({
    ownerUserId: z.string().min(1),
    source: z.enum(['personal', 'team']),
    // Only in earlier persisted runs, whose capability digest covers it. New launches omit it.
    expiresAt: z.iso.datetime({offset: true}).nullable().optional(),
}).strict();

export const WorkflowEngineModelDecisionSchema = z.object({
    workflowName: WorkflowNameSchema,
    stepId: z.string().min(1).max(128),
    agentName: z.string().min(1).max(256),
    agentConfigDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    toolCapabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    allowedToolNames: z.array(z.string().min(1).max(256)),
    integrationBindingRefs: z.array(z.string().regex(/^sha256:[a-f0-9]{64}$/)),
    provider: z.enum(['openai', 'anthropic']),
    model: z.string().min(1).max(256),
    runtimeMode: z.enum(['direct', 'agent']),
    reasoningEffort: z.string().min(1).max(64).nullable(),
    parameters: z.record(z.string(), WorkflowValueSchema).nullable(),
    independenceGroupId: z.string().min(1).max(128).nullable(),
    credential: ModelCredentialBindingSchema,
}).strict();

export type WorkflowEngineModelDecision = z.infer<typeof WorkflowEngineModelDecisionSchema>;

export const WorkflowEngineToolCapabilitySnapshotSchema = z.object({
    name: z.string().min(1).max(256),
    readOnlyHint: z.boolean(),
    requiredIntegration: z.string().min(1).max(128).nullable(),
    requiredIntegrations: z.array(IntegrationProviderIdSchema).max(32),
    moduleId: z.string().min(1).max(160),
    workflowCommunication: z.literal(true).optional(),
    inputSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    capabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    packageRuntimeBinding: PackageRuntimeBindingSchema.safeExtend({
        kind: z.literal('tool'),
    }).nullable(),
}).strict().superRefine((capability, context) => {
    const {
        capabilityDigest,
        ...content
    } = capability;
    if (capabilityDigest !== stableSha256(content)) {
        context.addIssue({
            code: 'custom',
            path: ['capabilityDigest'],
            message: 'must match the exact immutable tool capability',
        });
    }
    if (
        !capability.readOnlyHint
        && capability.workflowCommunication !== true
        && !isReadOnlyModeTool(capability.name)
    ) {
        const tool = capability.packageRuntimeBinding;
        if (tool === null) {
            context.addIssue({
                code: 'custom',
                path: ['packageRuntimeBinding'],
                message: 'mutating package Tools require an exact package Tool binding',
            });
        }
    }
});

export const WorkflowEngineInputValidatorRuntimeBindingSchema = z.object({
    workflowName: WorkflowNameSchema,
    validatorName: z.string().min(1).max(256),
    packageRuntimeBinding: PackageRuntimeBindingSchema.safeExtend({
        kind: z.literal('validator'),
    }),
}).strict();

export const WorkflowEngineAgentSnapshotSchema = z.object({
    workflowName: WorkflowNameSchema,
    name: z.string().min(1).max(256),
    config: z.record(z.string(), WorkflowValueSchema),
    configDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredIntegrations: z.array(z.string().min(1).max(128)),
    tools: z.array(WorkflowEngineToolCapabilitySnapshotSchema),
    toolCapabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict().superRefine((agent, context) => {
    if (agent.configDigest !== stableSha256(agent.config)) {
        context.addIssue({
            code: 'custom',
            path: ['configDigest'],
            message: 'must match the exact immutable agent config',
        });
    }
    if (agent.toolCapabilityDigest !== stableSha256(agent.tools)) {
        context.addIssue({
            code: 'custom',
            path: ['toolCapabilityDigest'],
            message: 'must match the exact immutable tool capability set',
        });
    }
});

export type WorkflowEngineAgentSnapshot =
    z.infer<typeof WorkflowEngineAgentSnapshotSchema>;

export const WorkflowEngineApprovalAdmissionSchema = z.object({
    policy: ApprovalPolicyConfigSchema,
    policyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requester: ApprovalRequesterConstraintsSchema,
    approverConstraints: ApprovalApproverConstraintsSchema,
    deliveryReference: WorkflowChannelDeliveryDestinationSchema.nullable(),
    contextDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export type WorkflowEngineApprovalAdmission =
    z.infer<typeof WorkflowEngineApprovalAdmissionSchema>;

export const WorkflowEngineQuestionResponderBindingSchema = z.object({
    userId: z.string().trim().min(1).max(256),
    destination: WorkflowChannelDeliveryDestinationSchema,
}).strict();

export const WorkflowEngineQuestionResponderSetBindingSchema = z.object({
    workflowName: WorkflowNameSchema,
    stepId: z.string().min(1).max(128),
    responders: z.array(WorkflowEngineQuestionResponderBindingSchema).min(1).max(50),
}).strict();

export type WorkflowEngineQuestionResponderSetBinding =
    z.infer<typeof WorkflowEngineQuestionResponderSetBindingSchema>;

const WorkflowEngineConnectionBindingsSchema = z.object({
    selectors: WorkflowCredentialSelectionSchema,
    models: z.array(z.object({
        workflowName: WorkflowNameSchema,
        stepId: z.string().min(1),
        provider: z.enum(['openai', 'anthropic']),
        credential: ModelCredentialBindingSchema,
    }).strict()),
    integrations: z.array(WorkflowEngineIntegrationCredentialBindingSchema),
}).strict();

const PackageModuleArtifactSnapshotValueSchema = z.unknown().transform((value, context) => {
    try {
        return parsePackageModuleArtifactSnapshot(value);
    } catch (error) {
        context.addIssue({
            code: 'custom',
            message: error instanceof Error ? error.message : String(error),
        });
        return z.NEVER;
    }
});

const WorkflowEngineStandalonePackageMutationMetadataSchema = z.object({
    toolBinding: PackageRuntimeBindingSchema.safeExtend({
        kind: z.literal('tool'),
    }),
    toolCapabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

const WorkflowEngineExecutableDefinitionSchema = z.object({
    workflowConfigId: z.string().min(1).nullable(),
    catalogSnapshotId: z.string().min(1),
    name: WorkflowNameSchema,
    packageName: z.string().min(1),
    packageVersion: z.string().min(1),
    sourcePath: z.string().min(1),
    yamlDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    graphDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    graph: CompiledWorkflowGraphSchema,
    integrationAliasRouting: z.record(
        WorkflowIntegrationAliasSchema,
        WorkflowIntegrationAliasSchema,
    ).default({}),
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()),
    packageRuntimePolicy: WorkflowRuntimePolicyReductionSchema,
    packagePolicyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    agentBindings: z.array(WorkflowAgentLlmBindingSchema),
    agentBindingsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    runtimePolicy: WorkflowRuntimePolicySchema,
}).strict().superRefine((definition, context) => {
    if (definition.graphDigest !== definition.graph.graphDigest) {
        context.addIssue({
            code: 'custom',
            path: ['graphDigest'],
            message: 'must match the exact compiled graph digest',
        });
    }
    if (definition.packagePolicyDigest !== stableSha256(
        definition.packageRuntimePolicy,
    )) {
        context.addIssue({
            code: 'custom',
            path: ['packagePolicyDigest'],
            message: 'must match the exact package runtime policy',
        });
    }
    if (definition.agentBindingsDigest !== stableSha256(definition.agentBindings)) {
        context.addIssue({
            code: 'custom',
            path: ['agentBindingsDigest'],
            message: 'must match the exact immutable agent bindings',
        });
    }
});

export const WorkflowEngineExecutableSnapshotSchema = z.object({
    contractId: z.literal('sprout://contracts/workflow-executable-snapshot'),
    engineVersion: z.literal(WORKFLOW_ENGINE_VERSION),
    source: WorkflowEngineExecutableSourceSchema,
    workflowDisplayName: z.string().trim().min(1).max(256).nullable().default(null),
    dynamicWorkflowSource: DynamicWorkflowSourceSchema.nullable().default(null),
    dynamicWorkflowSourceDigest: z.string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .nullable()
        .default(null),
    catalogSnapshotId: z.string().min(1),
    catalogSnapshotHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    packageName: z.string().min(1),
    packageVersion: z.string().min(1),
    sourcePath: z.string().min(1),
    graph: CompiledWorkflowGraphSchema,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()),
    inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    reachability: WorkflowEngineReachabilityAttestationSchema,
    runtimePolicy: WorkflowRuntimePolicySchema,
    runtimePolicyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    resultDelivery: z.enum(['channel', 'none']),
    approval: WorkflowEngineApprovalAdmissionSchema,
    dynamicApproval: DynamicWorkflowApprovalResolutionSchema.nullable().default(null),
    dynamicLaunchApprovalSubject:
        DynamicWorkflowLaunchApprovalSubjectSchema.nullable().default(null),
    contracts: z.record(
        z.string().min(1),
        z.record(z.string(), z.unknown()),
    ),
    definitions: z.array(WorkflowEngineExecutableDefinitionSchema).min(1),
    agentSnapshots: z.array(WorkflowEngineAgentSnapshotSchema),
    modelDecisions: z.array(WorkflowEngineModelDecisionSchema),
    actionBindings: z.array(WorkflowEngineActionAdmissionBindingSchema),
    inputValidatorBindings: z.array(WorkflowEngineInputValidatorRuntimeBindingSchema),
    questionResponderBindings: z.array(WorkflowEngineQuestionResponderSetBindingSchema),
    packageModuleArtifacts: z.array(PackageModuleArtifactSnapshotValueSchema).default([]),
    packageInvocationConfigs: z.array(PackageInvocationConfigSnapshotSchema).default([]),
    standalonePackageMutation:
        WorkflowEngineStandalonePackageMutationMetadataSchema.nullable().default(null),
}).strict().superRefine((snapshot, context) => {
    if (
        snapshot.dynamicWorkflowSource === null
        !== (snapshot.dynamicWorkflowSourceDigest === null)
        || (
            snapshot.dynamicWorkflowSource !== null
            && snapshot.dynamicWorkflowSourceDigest
                !== stableSha256(snapshot.dynamicWorkflowSource)
        )
        || (
            snapshot.source.type === 'catalog-v1'
            && snapshot.dynamicWorkflowSource !== null
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['dynamicWorkflowSourceDigest'],
            message: 'must bind the exact authored dynamic workflow source',
        });
    }
    const compiledApprovalManifest = snapshot.graph.dynamicApproval;
    const expectedDefinitionId = snapshot.source.type === 'dynamic-v1'
        ? snapshot.source.definitionId
        : snapshot.source.workflowConfigId;
    const expectedDefinitionDigest = snapshot.source.type === 'dynamic-v1'
        ? snapshot.source.digest
        : snapshot.graph.definitionDigest;
    const carriesDynamicParentApproval = snapshot.source.type === 'dynamic-v1'
        && compiledApprovalManifest === undefined
        && snapshot.dynamicApproval !== null
        && snapshot.dynamicLaunchApprovalSubject !== null
        && snapshot.dynamicLaunchApprovalSubject.workflowName !== snapshot.graph.name;
    const hasNoLaunchApproval = compiledApprovalManifest === undefined
        && snapshot.dynamicApproval === null
        && snapshot.dynamicLaunchApprovalSubject === null;
    const hasExactRootLaunchApproval = compiledApprovalManifest !== undefined
        && snapshot.dynamicApproval !== null
        && snapshot.dynamicLaunchApprovalSubject !== null
        && snapshot.dynamicLaunchApprovalSubject.workflowName === snapshot.graph.name;
    if (
        (!hasNoLaunchApproval && !hasExactRootLaunchApproval && !carriesDynamicParentApproval)
        || (
            snapshot.dynamicApproval !== null
            && snapshot.dynamicLaunchApprovalSubject !== null
            && (
                snapshot.dynamicApproval.source !== snapshot.source.type
                || snapshot.dynamicLaunchApprovalSubject.source !== snapshot.source.type
                || snapshot.dynamicLaunchApprovalSubject.definitionId !== expectedDefinitionId
                || (
                    !carriesDynamicParentApproval
                    && snapshot.dynamicLaunchApprovalSubject.definitionDigest
                        !== expectedDefinitionDigest
                )
                || snapshot.dynamicLaunchApprovalSubject.graphDigest
                    !== snapshot.dynamicApproval.graphDigest
                || snapshot.dynamicLaunchApprovalSubject.policyDigest
                    !== snapshot.approval.policyDigest
                || snapshot.dynamicLaunchApprovalSubject.approvalBindingDigest
                    !== snapshot.dynamicApproval.bindingDigest
            )
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['dynamicLaunchApprovalSubject'],
            message: 'executable snapshot requires its exact compiled launch approval subject',
        });
    }
    if (snapshot.inputDigest !== snapshot.reachability.acceptedInputDigest) {
        context.addIssue({
            code: 'custom',
            path: ['reachability', 'acceptedInputDigest'],
            message: 'must match the exact accepted input digest',
        });
    }
    const definitions = new Map(snapshot.definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    if (definitions.size !== snapshot.definitions.length) {
        context.addIssue({
            code: 'custom',
            path: ['definitions'],
            message: 'must contain unique workflow definitions',
        });
    }
    for (const reachability of snapshot.reachability.definitions) {
        const definition = definitions.get(reachability.workflowName);
        if (
            definition === undefined
            || definition.graphDigest !== reachability.graphDigest
        ) {
            context.addIssue({
                code: 'custom',
                path: ['reachability', 'definitions'],
                message: 'must reference exact executable workflow definitions',
            });
            continue;
        }
        const stepIds = [
            ...reachability.reachableStepIds,
            ...reachability.dynamicStepIds,
            ...reachability.prunedStepIds,
        ].sort();
        const graphStepIds = definition.graph.nodes.map(({id}) => id).sort();
        if (stableJson(stepIds) !== stableJson(graphStepIds)) {
            context.addIssue({
                code: 'custom',
                path: ['reachability', 'definitions'],
                message: 'must classify every executable workflow step exactly once',
            });
        }
        const childNames = [
            ...reachability.reachableChildWorkflowNames,
            ...reachability.dynamicChildWorkflowNames,
            ...reachability.prunedChildWorkflowNames,
        ].sort();
        if (
            stableJson(childNames)
            !== stableJson([...definition.graph.literalChildWorkflowNames].sort())
        ) {
            context.addIssue({
                code: 'custom',
                path: ['reachability', 'definitions'],
                message: 'must classify every literal child workflow exactly once',
            });
        }
        for (const childName of [
            ...reachability.reachableChildWorkflowNames,
            ...reachability.dynamicChildWorkflowNames,
        ]) {
            if (definitions.has(childName)) continue;
            context.addIssue({
                code: 'custom',
                path: ['definitions'],
                message: `must include admitted child workflow "${childName}"`,
            });
        }
    }
    if (snapshot.reachability.definitions.length !== definitions.size) {
        context.addIssue({
            code: 'custom',
            path: ['reachability', 'definitions'],
            message: 'must attest every executable workflow definition exactly once',
        });
    }
    const integrationRoutingError = executableIntegrationRoutingError(
        snapshot.graph.name,
        definitions,
        snapshot.reachability,
    );
    if (integrationRoutingError !== null) {
        context.addIssue({
            code: 'custom',
            path: ['definitions'],
            message: integrationRoutingError,
        });
    }
    const agentKeys = new Set(snapshot.agentSnapshots.map((agent) =>
        workflowAgentKey(agent.workflowName, agent.name)
    ));
    if (agentKeys.size !== snapshot.agentSnapshots.length) {
        context.addIssue({
            code: 'custom',
            path: ['agentSnapshots'],
            message: 'must contain unique workflow-scoped agent snapshots',
        });
    }
    for (const agent of snapshot.agentSnapshots) {
        if (definitions.has(agent.workflowName)) continue;
        context.addIssue({
            code: 'custom',
            path: ['agentSnapshots'],
            message: `agent snapshot references unknown workflow "${agent.workflowName}"`,
        });
    }
});

export type WorkflowEngineExecutableSnapshot =
    z.infer<typeof WorkflowEngineExecutableSnapshotSchema>;

type WorkflowEngineExecutableDefinitionInput =
    z.input<typeof WorkflowEngineExecutableDefinitionSchema>;

type WorkflowEngineExecutableSnapshotInput =
    z.input<typeof WorkflowEngineExecutableSnapshotSchema>;

export type WorkflowEngineExecutableSnapshotCapabilityInput = Pick<
    WorkflowEngineExecutableSnapshotInput,
    | 'definitions'
    | 'agentSnapshots'
    | 'modelDecisions'
    | 'actionBindings'
    | 'inputValidatorBindings'
    | 'questionResponderBindings'
>;

export const WorkflowEngineStandalonePackageMutationRunLaunchRequestSchema = z.object({
    userId: z.string().trim().min(1).max(256),
    teamId: z.string().trim().min(1).max(256).nullable().optional(),
    input: WorkflowValueSchema,
    context: WorkflowCallerContextSchema.default({}),
    toolBinding: PackageRuntimeBindingSchema.safeExtend({
        kind: z.literal('tool'),
    }),
    toolCapabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredApproval: z.enum(['none', 'normal', 'critical']),
    integrationBindings: z.array(WorkflowEngineIntegrationCredentialBindingSchema),
    connectionBindings: WorkflowCredentialSelectionSchema.default({}),
    approvalAdmission: WorkflowEngineApprovalAdmissionSchema,
    idempotencyScope: z.string().trim().min(1).max(256),
    idempotencyKey: z.string().trim().min(1).max(256),
}).strict();

export type WorkflowEngineStandalonePackageMutationRunLaunchRequest =
    z.input<typeof WorkflowEngineStandalonePackageMutationRunLaunchRequestSchema>;

export const WorkflowEnginePersistedChildLaunchRequestSchema = z.object({
    parentWorkflowRunId: z.string().trim().min(1).max(256),
    parentExecutionEpoch: z.number().int().nonnegative(),
    parentLeaseToken: z.string().trim().min(1).max(256),
    parentExecutableSnapshot: WorkflowEngineExecutableSnapshotSchema,
    callerWorkflowName: WorkflowNameSchema,
    callerGraphDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    callerStateScope: z.string().trim().min(1).max(512),
    callerStepId: WorkflowStepIdSchema,
    parentStepAttemptId: z.number().int().positive(),
    childWorkflowName: WorkflowNameSchema,
    inputs: WorkflowValueSchema,
    parentStepId: z.string().trim().min(1).max(128),
    itemKey: z.string().trim().min(1).max(256).nullable(),
    connectionBindingsJson: z.string().min(1),
    maxActiveChildren: z.number().int().min(1).max(50).optional(),
}).strict();

export type WorkflowEnginePersistedChildLaunchRequest =
    z.input<typeof WorkflowEnginePersistedChildLaunchRequestSchema>;

export type WorkflowEnginePersistedChildLaunchResult = {
    childRunId: string;
};

export type WorkflowEngineQueuedEnvelope = {
    runId: string;
    status: 'queued';
    output: null;
    error: null;
    recovery: null;
    runtimeMetadata: WorkflowRuntimeMetadata;
};

export type WorkflowEngineLaunchRecord = {
    workflowName: string;
    workflowConfigId: string | null;
    dynamicWorkflowDefinitionId?: string | null;
    dynamicWorkflowDefinitionDigest?: string | null;
    source?: WorkflowEngineExecutableSource;
    catalogSnapshotId: string;
    acceptedInputs: WorkflowValue;
    runtimePolicy: WorkflowRuntimePolicy;
    modelDecisions: WorkflowEngineModelDecision[];
    envelope: WorkflowResultEnvelope<unknown>;
};

export type WorkflowEngineLaunchErrorCode =
    | 'invalid_request'
    | 'workflow_not_found'
    | 'child_workflow_unavailable'
    | 'contract_unavailable'
    | 'input_schema_invalid'
    | 'input_validation_failed'
    | WorkflowInputValidatorFailureCode
    | 'context_limit_exceeded'
    | 'user_not_found'
    | 'team_access_denied'
    | 'workflow_access_denied'
    | 'agent_not_found'
    | 'agent_tool_unsafe'
    | 'tool_not_found'
    | 'tool_retry_unsupported'
    | 'action_adapter_not_found'
    | 'action_approval_insufficient'
    | 'question_delivery_unavailable'
    | 'question_responder_denied'
    | 'capability_denied'
    | 'llm_profile_unresolvable'
    | 'llm_selection_unresolvable'
    | 'llm_mode_unsupported'
    | 'llm_credentials_unavailable'
    | 'integration_credentials_unavailable'
    | 'admission_failed'
    | 'idempotency_conflict'
    | 'persistence_failed';

export class WorkflowEngineLaunchError extends Error {
    public constructor(
        public readonly code: WorkflowEngineLaunchErrorCode,
        message: string,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'WorkflowEngineLaunchError';
    }
}

type ParsedLaunchRequest = z.output<typeof WorkflowEngineLaunchRequestSchema>;
type ParsedDynamicLaunchRequest = z.output<
    typeof WorkflowEngineDynamicLaunchRequestSchema
>;

type WorkflowEngineLaunchIdempotency = Readonly<{
    scope: string;
    key: string;
    requestHash: string;
}>;

type AdmissionGraph = {
    source: WorkflowEngineExecutableSource;
    workflowDisplayName: string;
    dynamicWorkflowSource: DynamicWorkflowSource | null;
    dynamicWorkflowSourceDigest: string | null;
    request: ParsedLaunchRequest;
    definition: ActiveWorkflowDefinition;
    definitions: ActiveWorkflowDefinition[];
    packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
    reachability: WorkflowEngineReachabilityAttestation;
    definitionPolicies: ReadonlyMap<string, WorkflowRuntimePolicy>;
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    runtimePolicy: WorkflowRuntimePolicy;
    approval: WorkflowEngineApprovalAdmission;
    dynamicApproval: DynamicWorkflowApprovalResolution | null;
};

type AdmissionBase = AdmissionGraph & {
    acceptedInputs: WorkflowValue;
};

type AdmissionState = AdmissionBase & {
    modelDecisions: WorkflowEngineModelDecision[];
    agentSnapshots: WorkflowEngineAgentSnapshot[];
    actionBindings: WorkflowEngineActionAdmissionBinding[];
    inputValidatorBindings: z.infer<typeof WorkflowEngineInputValidatorRuntimeBindingSchema>[];
    questionResponderBindings: WorkflowEngineQuestionResponderSetBinding[];
    integrationAliasRouting: ReadonlyMap<string, Readonly<Record<string, string>>>;
    integrations: WorkflowEngineIntegrationCredentialBinding[];
};

@Injectable()
export class WorkflowEngineLaunchService {
    public constructor(
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly dataSource: DataSource,
        @InjectRepository(WorkflowRunEntity)
        private readonly runs: Repository<WorkflowRunEntity>,
        private readonly users: UserService,
        private readonly identities: UserIdentityService,
        private readonly credentials: CredentialManagerService,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly tools: ToolRegistryService,
        private readonly actionAdapters: WorkflowActionAdapterRegistry,
        private readonly appConfig: AppConfig,
        private readonly modulePolicies: TeamModulePolicyService,
        private readonly runRelations: WorkflowRunRelationService,
        @Optional()
        private readonly inputValidators?: WorkflowInputValidatorRegistryService,
        @Optional()
        private readonly packageRuntime?: PackageRuntimeRegistryService,
        @Optional()
        private readonly zodRuntime?: WorkflowZodRuntimeRegistryService,
        @Optional()
        private readonly packageBridge?: PackageRuntimeBridgeService,
        @Optional()
        private readonly agentConversations?: AgentConversationSessionService,
        @Optional()
        private readonly dynamicDefinitions?: DynamicWorkflowDefinitionService,
        @Optional()
        private readonly runReports?: WorkflowRunReportService,
        @Optional()
        private readonly liveExecutables?: WorkflowLiveExecutableRegistryService,
    ) {}

    async launchStandalonePackageMutation(
        rawRequest: WorkflowEngineStandalonePackageMutationRunLaunchRequest,
    ): Promise<WorkflowEngineLaunchRecord> {
        const parsed = WorkflowEngineStandalonePackageMutationRunLaunchRequestSchema.safeParse(
            rawRequest,
        );
        if (!parsed.success) {
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                `Invalid standalone package mutation launch request: ${z.prettifyError(parsed.error)}`,
                parsed.error,
            );
        }
        const request = parsed.data;
        const approvalAdmission = this.resolveStandaloneApprovalAdmission({
            requestedPolicy: request.approvalAdmission.policy,
            requester: request.approvalAdmission.requester,
            approverConstraints: request.approvalAdmission.approverConstraints,
            deliveryReference: request.approvalAdmission.deliveryReference,
            teamId: request.teamId ?? null,
            toolBinding: request.toolBinding,
        });
        await this.assertOwnerAccess(WorkflowEngineLaunchRequestSchema.parse({
            workflowName: standalonePackageMutationWorkflowName(),
            userId: request.userId,
            ...(request.teamId === undefined ? {} : {teamId: request.teamId}),
            inputs: request.input,
            context: request.context,
            connectionBindings: request.connectionBindings,
            triggerAncestry: [],
            destination: approvalAdmission.deliveryReference,
            resultDelivery: 'none',
            approverConstraints: approvalAdmission.approverConstraints,
            idempotencyScope: request.idempotencyScope,
            idempotencyKey: request.idempotencyKey,
        }));

        const packageRuntime = this.requirePackageRuntime();
        const tool = this.requireStandaloneToolDescriptor(packageRuntime, request.toolBinding);
        const toolApproval = requireExplicitMutationToolApproval(tool);
        if (
            request.toolCapabilityDigest !== tool.descriptorDigest
            || !workflowActionApprovalSatisfies(request.requiredApproval, toolApproval)
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Standalone package mutation binding no longer matches the exact active tool.',
            );
        }
        this.assertModuleAccess({
            moduleId: tool.packageName,
            kind: 'tool',
            capability: tool.descriptor.id,
            teamId: request.teamId ?? null,
        });
        const module = packageRuntime.resolveExactModule(request.toolBinding);
        const moduleSnapshot = snapshotPackageModuleArtifact(module);
        const activeModules = packageRuntime.activeSnapshot()?.modules;
        if (activeModules === undefined) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Standalone package mutation launch requires an active package runtime.',
            );
        }
        const availableModules = new Map(activeModules.map((candidate) => [
            candidate.packageName,
            candidate,
        ]));
        availableModules.set(module.packageName, module);
        const packageModuleArtifacts = selectExecutablePackageModuleArtifacts(
            [...availableModules.values()].map(snapshotPackageModuleArtifact),
            [request.toolBinding],
            request.integrationBindings.map(({provider}) => provider),
        );
        const exactValidationModules = packageModuleArtifacts.map((artifact) =>
            packageRuntime.resolveExactModule(artifact)
        );
        const standaloneCatalog = standalonePackageMutationCatalog(moduleSnapshot);
        const inputSchema = requirePackageToolSchema(tool, 'input');
        const outputSchema = requirePackageToolSchema(tool, 'output');
        const contracts: Record<string, Readonly<Record<string, unknown>>> = {
            ...standalonePackageContracts(packageModuleArtifacts),
        };
        const inputValidator = compileWorkflowJsonSchema(bundleWorkflowContractSchema(
            inputSchema.contractId,
            contracts,
        ));
        const validatedInput = inputValidator.safeParse(request.input);
        if (!validatedInput.success) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `Standalone package mutation input is invalid: `
                + formatWorkflowJsonSchemaValidationError(validatedInput.error),
                validatedInput.error,
            );
        }
        const zodContracts = createExactPackageModuleZodContractRegistry(
            exactValidationModules,
        );
        const acceptedInputs = this.parseExactInput(
            zodContracts,
            packageDescriptorContractIdentity(inputSchema),
            validatedInput.data,
            'Standalone package mutation input',
        );
        if (!isRecord(acceptedInputs)) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                'Standalone package mutation requests must be canonical objects.',
            );
        }
        const workflowName = standalonePackageMutationWorkflowName();
        const workflowConfigId = standalonePackageMutationWorkflowConfigId(request.toolBinding);
        const catalogSnapshotId = standaloneCatalog.id;
        const sourcePath = standalonePackageMutationSourcePath(tool);
        const compiledGraph = compileWorkflowDsl({
            dslVersion: 3,
            name: workflowName,
            entrypoint: true,
            inputSchema: inputSchema.contractId,
            outputSchema: outputSchema.contractId,
            steps: {
                dispatch: {
                    tool: request.toolBinding.id,
                    with: '${inputs}',
                    approval: request.requiredApproval,
                    onFailure: 'fail',
                },
            },
            returns: '${steps.dispatch.output}',
        }, {
            resolveZodEnvironment: (environment) =>
                standalonePackageMutationZodEnvironment(
                    environment,
                    zodContracts,
                    packageDescriptorContractIdentity(inputSchema),
                    packageDescriptorContractIdentity(outputSchema),
                ),
            resolveToolDescriptor: ({toolId}) =>
                toolId === request.toolBinding.id
                    ? {
                        effect: 'mutation',
                        idempotent: tool.descriptor.idempotent,
                        surfaces: [...tool.descriptor.surfaces],
                        integrationIds: [...packageDescriptorIntegrationIds(
                            module,
                            tool.descriptor,
                        )],
                        descriptorDigest: tool.descriptorDigest,
                        requiredApproval: toolApproval,
                        input: packageDescriptorContractIdentity(inputSchema),
                        inspection: packageDescriptorContractIdentity(inputSchema),
                        output: packageDescriptorContractIdentity(outputSchema),
                        packageRuntimeBinding: request.toolBinding,
                    }
                    : undefined,
        });
        const definitionReachability = await this.resolveStandaloneDefinitionReachability(
            compiledGraph,
            acceptedInputs,
        );
        const reachability = buildWorkflowReachabilityAttestation(
            stableSha256(acceptedInputs),
            [definitionReachability],
        );
        const packageRuntimePolicy = {};
        const packagePolicyDigest = stableSha256(packageRuntimePolicy);
        const runtimePolicy = compiledGraph.runtimePolicy;
        const definition = WorkflowEngineExecutableDefinitionSchema.parse({
            workflowConfigId,
            catalogSnapshotId,
            name: workflowName,
            packageName: tool.packageName,
            packageVersion: tool.packageVersion,
            sourcePath,
            yamlDigest: stableSha256({
                workflowName,
                toolBinding: request.toolBinding,
            }),
            graphDigest: compiledGraph.graphDigest,
            graph: compiledGraph,
            inputSchema: inputSchema.jsonSchema,
            outputSchema: outputSchema.jsonSchema,
            packageRuntimePolicy,
            packagePolicyDigest,
            agentBindings: [],
            agentBindingsDigest: stableSha256([]),
            runtimePolicy,
        });
        const actionBindings = [WorkflowEngineActionAdmissionBindingSchema.parse({
            workflowName,
            stepId: 'dispatch',
            actionId: 'invoke',
            operation: request.toolBinding.id,
            capabilityDigest: request.toolCapabilityDigest,
            requiredApproval: request.requiredApproval,
            requestBindingRef: null,
            packageRuntimeBinding: request.toolBinding,
            bindingRefs: [...new Set(request.integrationBindings.map(({bindingRef}) => bindingRef))]
                .sort(),
            selectableBindingRefs: [],
        })];
        const packageInvocationConfigs = this.resolvePackageInvocationConfigs(
            packageModuleArtifacts,
        );
        const executableSnapshot = WorkflowEngineExecutableSnapshotSchema.parse({
            contractId: 'sprout://contracts/workflow-executable-snapshot',
            engineVersion: WORKFLOW_ENGINE_VERSION,
            source: {type: 'catalog-v1', workflowConfigId},
            workflowDisplayName: workflowName,
            dynamicWorkflowSource: null,
            dynamicWorkflowSourceDigest: null,
            catalogSnapshotId,
            catalogSnapshotHash: standaloneCatalog.hash,
            packageName: tool.packageName,
            packageVersion: tool.packageVersion,
            sourcePath,
            graph: compiledGraph,
            inputSchema: inputSchema.jsonSchema,
            outputSchema: outputSchema.jsonSchema,
            inputDigest: stableSha256(acceptedInputs),
            reachability,
            runtimePolicy,
            runtimePolicyDigest: stableSha256(runtimePolicy),
            resultDelivery: 'none',
            approval: approvalAdmission,
            contracts,
            definitions: [definition],
            agentSnapshots: [],
            modelDecisions: [],
            actionBindings,
            inputValidatorBindings: [],
            questionResponderBindings: [],
            packageModuleArtifacts,
            packageInvocationConfigs,
            standalonePackageMutation: {
                toolBinding: request.toolBinding,
                toolCapabilityDigest: request.toolCapabilityDigest,
            },
        });
        const connectionBindings = WorkflowEngineConnectionBindingsSchema.parse({
            selectors: request.connectionBindings,
            models: [],
            integrations: request.integrationBindings,
        });
        const initialInputBytes = this.assertInitialContextBudget(
            runtimePolicy,
            {
                inputs: acceptedInputs,
                context: request.context,
                executableSnapshot,
                connectionBindings,
            },
            workflowName,
        );
        const requestHash = stableSha256({
            workflowConfigId,
            catalogSnapshotId,
            catalogSnapshotHash: standaloneCatalog.hash,
            input: acceptedInputs,
            context: request.context,
            toolBinding: request.toolBinding,
            toolCapabilityDigest: request.toolCapabilityDigest,
            requiredApproval: request.requiredApproval,
            integrationBindingRefs: actionBindings[0].bindingRefs,
            approvalPolicyDigest: approvalAdmission.policyDigest,
        });
        const idempotency = {
            scope: stableSha256({
                userId: request.userId,
                teamId: request.teamId ?? null,
                callerScope: request.idempotencyScope,
            }),
            key: request.idempotencyKey,
            requestHash,
        };
        const existing = await this.findIdempotentRun(idempotency);
        if (existing !== null) {
            return await this.restoreLaunchRecord(existing, requestHash);
        }

        const runId = randomUUID();
        const createdAt = new Date();
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId,
            status: 'queued',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: standaloneCatalog.hash,
                workflowGraphHash: compiledGraph.graphDigest,
                executionEpoch: 0,
                createdAt: createdAt.toISOString(),
                startedAt: null,
                finishedAt: null,
                durationMs: null,
            },
        }) as WorkflowEngineQueuedEnvelope;
        const executableSnapshotJson = stableJson(executableSnapshot);
        const connectionBindingsJson = stableJson(connectionBindings);
        const launchCapabilityDigest = executableSnapshotCapabilityDigest(
            executableSnapshot,
        );
        const entity = this.runs.create(this.buildStandalonePackageMutationRunEntity({
            runId,
            workflowName,
            workflowConfigId,
            catalogSnapshotId,
            catalogSnapshotHash: standaloneCatalog.hash,
            sourcePath,
            graphDigest: compiledGraph.graphDigest,
            userId: request.userId,
            teamId: request.teamId ?? null,
            acceptedInputs,
            context: {
                ...request.context,
                packageMutation: {
                    toolBinding: request.toolBinding,
                    toolCapabilityDigest: request.toolCapabilityDigest,
                },
            },
            executableSnapshotJson,
            connectionBindingsJson,
            runtimePolicy,
            approvalPolicyDigest: approvalAdmission.policyDigest,
            idempotency,
            launchCapabilityDigest,
            createdAt,
            envelope,
        }));
        WorkflowLiveExecutableRegistryService.set(runId, executableSnapshot);
        try {
            await this.dataSource.transaction(async (manager) => {
                const attributionActor = await manager.getRepository(UserEntity).findOneBy({userId: entity.createdByUserId});
                if (attributionActor === null || !attributionActor.active) throw new WorkflowEngineLaunchError('user_not_found', 'The initiating user is unavailable.');
                if (entity.direction !== null && attributionActor.role !== 'admin' && attributionActor.teamId !== entity.direction) {
                    throw new WorkflowEngineLaunchError('team_access_denied', 'The initiating user no longer belongs to this team.');
                }
                entity.attributionTeamId = entity.direction ?? attributionActor.teamId;
                await this.assertMemoryOrigin(manager, entity);
                await manager.getRepository(WorkflowRunEntity).save(entity);
                await this.saveInitialBudgetAccount(
                    manager,
                    runId,
                    runtimePolicy,
                    initialInputBytes,
                );
            });
        } catch (error) {
            const raced = await this.findIdempotentRun(idempotency);
            if (raced !== null) return await this.restoreLaunchRecord(raced, requestHash);
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Standalone package mutation tool "${request.toolBinding.id}" `
                + 'could not be queued.',
                error,
            );
        }

        return {
            workflowName,
            workflowConfigId,
            dynamicWorkflowDefinitionId: null,
            dynamicWorkflowDefinitionDigest: null,
            source: executableSnapshot.source,
            catalogSnapshotId,
            acceptedInputs,
            runtimePolicy,
            modelDecisions: [],
            envelope,
        };
    }

    private async resolveStandaloneDefinitionReachability(
        graph: z.infer<typeof CompiledWorkflowGraphSchema>,
        acceptedInputs: WorkflowValue,
    ): Promise<WorkflowEngineDefinitionReachability> {
        try {
            return await resolveWorkflowGraphReachabilityAsync({
                graph,
                inputs: acceptedInputs,
            });
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                'Standalone package mutation reachability could not be resolved.',
                error,
            );
        }
    }

    private requirePackageRuntime(): PackageRuntimeRegistryService {
        if (this.packageRuntime !== undefined) return this.packageRuntime;
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            'Standalone package mutation launch requires the package runtime registry.',
        );
    }

    private requireStandaloneToolDescriptor(
        packageRuntime: PackageRuntimeRegistryService,
        binding: PackageRuntimeBinding,
    ): LoadedPackageDescriptor<SproutTool> {
        if (binding.kind !== 'tool') {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Standalone package mutation tool binding "${binding.id}" is `
                + `${binding.kind}, expected tool.`,
            );
        }
        const loaded = packageRuntime.resolveExact(binding);
        if (
            loaded.descriptor.kind !== 'tool'
            || loaded.descriptor.effect !== 'mutation'
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Exact standalone package tool "${binding.id}" must resolve to a mutation Tool.`,
            );
        }
        return loaded as LoadedPackageDescriptor<SproutTool>;
    }

    private resolveStandaloneApprovalAdmission(input: {
        requestedPolicy: ApprovalPolicyConfig;
        requester: WorkflowEngineApprovalAdmission['requester'];
        approverConstraints: WorkflowEngineApprovalAdmission['approverConstraints'];
        deliveryReference: WorkflowEngineApprovalAdmission['deliveryReference'];
        teamId: string | null;
        toolBinding: PackageRuntimeBinding;
    }): WorkflowEngineApprovalAdmission {
        let policy = intersectApprovalPolicies(
            buildApprovalPolicyConfig({
                mode: this.appConfig.approvalPolicyMode,
                allowedModes: this.appConfig.approvalPolicyAllowedModes,
                ...(this.appConfig.approvalPolicyMinimumNoApprovalLevel === undefined
                    ? {}
                    : {
                        minimumNoApprovalLevel:
                            this.appConfig.approvalPolicyMinimumNoApprovalLevel,
                    }),
            }),
            input.requestedPolicy,
        );
        const bypassPermitted = !requiresApprovalForAction(policy, 'normal').requiresApproval
            || !requiresApprovalForAction(policy, 'critical').requiresApproval;
        const bypassDenied = !this.modulePolicies.checkAccess({
            moduleId: input.toolBinding.packageName,
            kind: 'tool',
            capability: input.toolBinding.id,
            teamId: input.teamId,
            approval: {bypass: true},
        }).ok;
        if (bypassPermitted && bypassDenied) {
            policy = intersectApprovalPolicies(policy, {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            });
        }
        const approvalContext = {
            requester: input.requester,
            approverConstraints: input.approverConstraints,
            deliveryReference: input.deliveryReference,
        };
        return WorkflowEngineApprovalAdmissionSchema.parse({
            policy,
            policyDigest: stableSha256(policy),
            ...approvalContext,
            contextDigest: stableSha256(approvalContext),
        });
    }

    async launch(
        rawRequest: WorkflowEngineLaunchRequest,
        constraints: WorkflowEngineLaunchConstraints = {},
    ): Promise<WorkflowEngineLaunchRecord> {
        this.assertLaunchNotAborted(constraints.signal);
        const presetRunId = parsePresetRunId(constraints.presetRunId);
        const request = this.parseRequest(rawRequest);
        return this.launchParsedRequest(request, constraints, 'entrypoint', presetRunId);
    }

    async launchDynamic(
        rawRequest: WorkflowEngineDynamicLaunchRequest,
        constraints: WorkflowEngineLaunchConstraints = {},
    ): Promise<WorkflowEngineLaunchRecord> {
        this.assertLaunchNotAborted(constraints.signal);
        const presetRunId = parsePresetRunId(constraints.presetRunId);
        const parsed = WorkflowEngineDynamicLaunchRequestSchema.safeParse(rawRequest);
        if (!parsed.success) {
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                `Invalid dynamic workflow launch request: ${z.prettifyError(parsed.error)}`,
                parsed.error,
            );
        }
        const idempotency = this.resolveDynamicRequestIdempotency(parsed.data);
        if (idempotency !== null) {
            const existing = await this.findIdempotentRunSerialized(idempotency);
            if (existing !== null) {
                this.assertLaunchNotAborted(constraints.signal);
                const record = await this.restoreLaunchRecord(
                    existing,
                    idempotency.requestHash,
                );
                this.assertLaunchConstraints(record.modelDecisions, constraints);
                return record;
            }
        }
        try {
            const resolved = await this.resolveOwnedDynamicDefinition(parsed.data);
            const request = this.dynamicRequestAsParsedLaunch(
                parsed.data,
                resolved.definition.definition.compiledGraph.name,
            );
            const admission = await this.prepareDynamicAdmission(
                request,
                resolved.definition,
            );
            return await this.launchPreparedAdmission(
                admission,
                constraints,
                presetRunId,
                (manager) => this.assertDynamicLaunchFenceWithManager(manager, {
                    definition: resolved.definition,
                    request,
                    conversationBindingId: resolved.conversationBindingId,
                }),
                idempotency,
            );
        } catch (error) {
            if (idempotency === null) throw error;
            let existing: WorkflowRunEntity | null;
            try {
                existing = await this.findIdempotentRunSerialized(idempotency);
            } catch {
                throw error;
            }
            if (existing === null) throw error;
            this.assertLaunchNotAborted(constraints.signal);
            const record = await this.restoreLaunchRecord(
                existing,
                idempotency.requestHash,
            );
            this.assertLaunchConstraints(record.modelDecisions, constraints);
            return record;
        }
    }

    async launchEvaluationWorkflow(
        rawRequest: WorkflowEngineEvaluationLaunchRequest,
        authority: typeof WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY,
        constraints: WorkflowEngineLaunchConstraints = {},
    ): Promise<WorkflowEngineLaunchRecord> {
        this.assertLaunchNotAborted(constraints.signal);
        if (
            process.env.NODE_ENV !== 'test'
            || authority !== WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY
        ) {
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                'Workflow evaluation launch authority is invalid.',
            );
        }
        const parsed = WorkflowEngineEvaluationLaunchRequestSchema.safeParse(rawRequest);
        if (!parsed.success) {
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                `Invalid workflow evaluation launch request: ${z.prettifyError(parsed.error)}`,
                parsed.error,
            );
        }
        const {runId: presetRunId, destination, ...evaluationRequest} = parsed.data;
        const request = WorkflowEngineLaunchRequestSchema.parse({
            ...evaluationRequest,
            teamId: evaluationRequest.teamId ?? null,
            context: {},
            connectionBindings: {},
            destination: destination ?? null,
            resultDelivery: 'none',
        });
        return this.launchParsedRequest(request, constraints, 'evaluation', presetRunId);
    }

    private async assertMemoryOrigin(manager: EntityManager, run: WorkflowRunEntity): Promise<void> {
        if (run.sourceAgentRunId == null) return;
        const rows: unknown = await manager.query('SELECT id FROM runs WHERE id=? AND teamId IS ? AND principalUserId=?',
            [run.sourceAgentRunId, run.attributionTeamId, run.createdByUserId]);
        if (z.array(z.object({id: z.number()})).parse(rows).length !== 1) {
            throw new WorkflowEngineLaunchError('team_access_denied', 'The source agent run does not belong to this workflow caller and team.');
        }
    }

    private async launchParsedRequest(
        request: ParsedLaunchRequest,
        constraints: WorkflowEngineLaunchConstraints,
        rootVisibility: WorkflowEngineRootDefinitionVisibility,
        presetRunId?: string,
    ): Promise<WorkflowEngineLaunchRecord> {
        const admissionBase = await this.prepareAdmission(request, rootVisibility);
        return this.launchPreparedAdmission(
            admissionBase,
            constraints,
            presetRunId,
        );
    }

    private async launchPreparedAdmission(
        admissionBase: AdmissionBase,
        constraints: WorkflowEngineLaunchConstraints,
        presetRunId?: string,
        beforePersist?: (manager: EntityManager) => Promise<void>,
        idempotencyOverride?: WorkflowEngineLaunchIdempotency | null,
    ): Promise<WorkflowEngineLaunchRecord> {
        this.assertLaunchNotAborted(constraints.signal);
        const idempotency = idempotencyOverride
            ?? this.resolveIdempotency(admissionBase);
        if (idempotency !== null) {
            const existing = await this.findIdempotentRunSerialized(idempotency);
            if (existing !== null) {
                this.assertLaunchNotAborted(constraints.signal);
                const record = await this.restoreLaunchRecord(
                    existing,
                    idempotency.requestHash,
                );
                this.assertLaunchConstraints(record.modelDecisions, constraints);
                return record;
            }
        }
        const admission = await this.completeAdmission(admissionBase, constraints);
        this.assertLaunchNotAborted(constraints.signal);
        this.assertLaunchConstraints(admission.modelDecisions, constraints);
        const packageModuleArtifacts = this.selectExecutablePackageArtifacts(admission);
        const packageInvocationConfigs = this.resolvePackageInvocationConfigs(
            packageModuleArtifacts,
        );
        const runId = presetRunId ?? randomUUID();
        const createdAt = new Date();
        const executableDefinitions: WorkflowEngineExecutableDefinitionInput[] =
            admission.definitions.map((definition) => ({
                workflowConfigId: admission.source.type === 'dynamic-v1'
                    && definition.name === admission.definition.name
                    ? null
                    : definition.id,
                catalogSnapshotId: definition.catalogSnapshotId,
                name: definition.name,
                packageName: definition.packageName,
                packageVersion: definition.packageVersion,
                sourcePath: definition.sourcePath,
                yamlDigest: definition.yamlDigest,
                graphDigest: definition.graphDigest,
                graph: definition.compiledGraph,
                integrationAliasRouting: canonicalIntegrationAliasRouting(
                    Object.entries(
                        admission.integrationAliasRouting.get(definition.name) ?? {},
                    ),
                ),
                inputSchema: definition.inputSchema,
                outputSchema: definition.outputSchema,
                packageRuntimePolicy: definition.packageRuntimePolicy,
                packagePolicyDigest: definition.packagePolicyDigest,
                agentBindings: [...definition.agentBindings],
                agentBindingsDigest: definition.agentBindingsDigest,
                runtimePolicy: requiredDefinitionPolicy(
                    admission.definitionPolicies,
                    definition.name,
                ),
            }));
        const executableSnapshotInput: WorkflowEngineExecutableSnapshotInput = {
            contractId: 'sprout://contracts/workflow-executable-snapshot',
            engineVersion: WORKFLOW_ENGINE_VERSION,
            source: admission.source,
            workflowDisplayName: admission.workflowDisplayName,
            dynamicWorkflowSource: admission.dynamicWorkflowSource,
            dynamicWorkflowSourceDigest: admission.dynamicWorkflowSourceDigest,
            catalogSnapshotId: admission.definition.catalogSnapshotId,
            catalogSnapshotHash: admission.definition.catalogSnapshotHash,
            packageName: admission.definition.packageName,
            packageVersion: admission.definition.packageVersion,
            sourcePath: admission.definition.sourcePath,
            graph: admission.definition.compiledGraph,
            inputSchema: admission.definition.inputSchema,
            outputSchema: admission.definition.outputSchema,
            inputDigest: stableSha256(admission.acceptedInputs),
            reachability: admission.reachability,
            runtimePolicy: admission.runtimePolicy,
            runtimePolicyDigest: stableSha256(admission.runtimePolicy),
            resultDelivery: admission.request.resultDelivery,
            approval: admission.approval,
            dynamicApproval: admission.dynamicApproval,
            dynamicLaunchApprovalSubject: null,
            contracts: admission.contracts,
            definitions: executableDefinitions,
            agentSnapshots: admission.agentSnapshots,
            modelDecisions: admission.modelDecisions,
            actionBindings: admission.actionBindings,
            inputValidatorBindings: admission.inputValidatorBindings,
            questionResponderBindings: admission.questionResponderBindings,
            packageModuleArtifacts: [...packageModuleArtifacts],
            packageInvocationConfigs: [...packageInvocationConfigs],
        };
        const launchCapabilityDigest = executableSnapshotCapabilityDigest(
            executableSnapshotInput,
        );
        const dynamicLaunchApprovalSubject = admission.dynamicApproval !== null
            ? this.createDynamicLaunchApprovalSubject({
                admission,
                runId,
                launchCapabilityDigest,
            })
            : null;
        const executableSnapshot = WorkflowEngineExecutableSnapshotSchema.parse({
            ...executableSnapshotInput,
            dynamicLaunchApprovalSubject,
        });
        const connectionBindings = WorkflowEngineConnectionBindingsSchema.parse({
            selectors: admission.request.connectionBindings,
            models: admission.modelDecisions.map((decision) => ({
                workflowName: decision.workflowName,
                stepId: decision.stepId,
                provider: decision.provider,
                credential: decision.credential,
            })),
            integrations: admission.integrations,
        });
        const dynamicLaunchApprovalAttestation = dynamicLaunchApprovalSubject === null
            ? null
            : createDynamicWorkflowLaunchApprovalAttestation({
                subject: dynamicLaunchApprovalSubject,
                authorization: dynamicLaunchApprovalSubject.requiresApproval
                    ? {outcome: 'authorization_required'}
                    : {outcome: 'not_required'},
            });
        const initialInputBytes = this.assertInitialContextBudget(
            admission.runtimePolicy,
            {
                inputs: admission.acceptedInputs,
                context: admission.request.context,
                executableSnapshot,
                connectionBindings,
            },
            admission.definition.name,
        );
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId,
            status: 'queued',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: admission.definition.catalogSnapshotHash,
                workflowGraphHash: admission.definition.graphDigest,
                executionEpoch: 0,
                createdAt: createdAt.toISOString(),
                startedAt: null,
                finishedAt: null,
                durationMs: null,
            },
        }) as WorkflowEngineQueuedEnvelope;

        const executableSnapshotJson = stableJson(executableSnapshot);
        const connectionBindingsJson = stableJson(connectionBindings);
        const entity = this.runs.create(this.buildRunEntity({
            admission,
            runId,
            createdAt,
            executableSnapshotJson,
            connectionBindingsJson,
            envelope,
            idempotency,
            launchCapabilityDigest,
            dynamicLaunchApprovalAttestation,
        }));
        WorkflowLiveExecutableRegistryService.set(runId, executableSnapshot);
        try {
            this.assertLaunchNotAborted(constraints.signal);
            const restored = await this.dataSource.transaction(async (manager) => {
                await beforePersist?.(manager);
                this.assertLaunchNotAborted(constraints.signal);
                if (idempotency !== null) {
                    const existing = await this.findIdempotentRunWithManager(
                        manager,
                        idempotency,
                    );
                    if (existing !== null) {
                        const record = await this.restoreLaunchRecord(
                            existing,
                            idempotency.requestHash,
                        );
                        this.assertLaunchConstraints(record.modelDecisions, constraints);
                        // The restored run may still be active, so it can still want a report.
                        // The insert ignores conflicts, which makes this safe to repeat.
                        await this.createRunReportWithManager(manager, admission, existing.id);
                        return record;
                    }
                }
                const attributionActor = await manager.getRepository(UserEntity).findOneBy({userId: entity.createdByUserId});
                if (attributionActor === null || !attributionActor.active) throw new WorkflowEngineLaunchError('user_not_found', 'The initiating user is unavailable.');
                if (entity.direction !== null && attributionActor.role !== 'admin' && attributionActor.teamId !== entity.direction) {
                    throw new WorkflowEngineLaunchError('team_access_denied', 'The initiating user no longer belongs to this team.');
                }
                entity.attributionTeamId = entity.direction ?? attributionActor.teamId;
                await this.assertMemoryOrigin(manager, entity);
                await manager.getRepository(WorkflowRunEntity).save(entity);
                await this.saveInitialBudgetAccount(
                    manager,
                    runId,
                    admission.runtimePolicy,
                    initialInputBytes,
                );
                await this.createRunReportWithManager(manager, admission, runId);
                this.assertLaunchNotAborted(constraints.signal);
                return null;
            });
            if (restored !== null) return restored;
        } catch (error) {
            if (idempotency !== null && !(error instanceof WorkflowEngineLaunchError)) {
                let raced: WorkflowRunEntity | null = null;
                try {
                    raced = await this.findIdempotentRunSerialized(idempotency);
                } catch {
                    raced = null;
                }
                if (raced !== null) {
                    this.assertLaunchNotAborted(constraints.signal);
                    const restored = await this.restoreLaunchRecord(
                        raced,
                        idempotency.requestHash,
                    );
                    this.assertLaunchConstraints(restored.modelDecisions, constraints);
                    return restored;
                }
            }
            if (error instanceof WorkflowEngineLaunchError) throw error;
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Workflow "${admission.definition.name}" could not be queued.`,
                error,
            );
        }

        const sourceMetadata = workflowRunSourceMetadata(executableSnapshot.source);
        return {
            workflowName: admission.definition.name,
            workflowConfigId: sourceMetadata.workflowConfigId,
            dynamicWorkflowDefinitionId: sourceMetadata.dynamicWorkflowDefinitionId,
            dynamicWorkflowDefinitionDigest:
                sourceMetadata.dynamicWorkflowDefinitionDigest,
            source: executableSnapshot.source,
            catalogSnapshotId: admission.definition.catalogSnapshotId,
            acceptedInputs: admission.acceptedInputs,
            runtimePolicy: admission.runtimePolicy,
            modelDecisions: admission.modelDecisions,
            envelope,
        };
    }

    private assertLaunchNotAborted(signal: AbortSignal | undefined): void {
        if (signal?.aborted !== true) return;
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            'Workflow launch was aborted before persistence.',
            signal.reason,
        );
    }

    private assertLaunchConstraints(
        modelDecisions: readonly WorkflowEngineModelDecision[],
        constraints: WorkflowEngineLaunchConstraints,
    ): void {
        if (constraints.requiredModelProvider !== undefined && modelDecisions.some(
            (decision) => decision.provider !== constraints.requiredModelProvider,
        )) {
            const chosen = [...new Set(modelDecisions.map(({provider}) => provider))]
                .sort()
                .join(', ');
            throw new WorkflowEngineLaunchError(
                'llm_selection_unresolvable',
                `Workflow model provider constraint requires `
                + `"${constraints.requiredModelProvider}", selected ${chosen || '(none)'}.`,
            );
        }
        if (constraints.requiredRuntimeMode !== undefined && modelDecisions.some(
            (decision) => decision.runtimeMode !== constraints.requiredRuntimeMode,
        )) {
            const chosen = [...new Set(modelDecisions.map(({runtimeMode}) => runtimeMode))]
                .sort()
                .join(', ');
            throw new WorkflowEngineLaunchError(
                'llm_mode_unsupported',
                `Workflow runtime mode constraint requires `
                + `"${constraints.requiredRuntimeMode}", selected ${chosen || '(none)'}.`,
            );
        }
    }

    async launchPersistedChildFromSnapshot(
        rawRequest: WorkflowEnginePersistedChildLaunchRequest,
    ): Promise<WorkflowEnginePersistedChildLaunchResult> {
        const parsed = WorkflowEnginePersistedChildLaunchRequestSchema.safeParse(rawRequest);
        if (!parsed.success) {
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                `Invalid persisted child launch request: ${z.prettifyError(parsed.error)}`,
                parsed.error,
            );
        }
        const callerDefinition = parsed.data.parentExecutableSnapshot.definitions.find(
            (definition) => definition.name === parsed.data.callerWorkflowName,
        );
        const childDefinition = parsed.data.parentExecutableSnapshot.definitions.find(
            (definition) => definition.name === parsed.data.childWorkflowName,
        );
        const callerNode = callerDefinition?.graph.nodes.find(
            (node) => node.id === parsed.data.callerStepId,
        );
        if (
            callerDefinition === undefined
            || callerDefinition.graphDigest !== parsed.data.callerGraphDigest
            || childDefinition === undefined
            || callerNode === undefined
            || !callerNode.childWorkflowNames.includes(parsed.data.childWorkflowName)
            || parsed.data.parentStepId !== workflowRuntimeStepId(
                parsed.data.callerStateScope,
                parsed.data.callerStepId,
            )
        ) {
            throw new WorkflowEngineLaunchError(
                'child_workflow_unavailable',
                `Workflow "${parsed.data.childWorkflowName}" is not bound to exact caller `
                + `step "${parsed.data.callerWorkflowName}.${parsed.data.callerStepId}".`,
            );
        }
        const zodContracts = await this.loadExactZodRegistry(
            {
                ...parsed.data.parentExecutableSnapshot,
                allowPackageFreeSnapshot:
                    parsed.data.parentExecutableSnapshot.source.type === 'dynamic-v1'
                    || parsed.data.parentExecutableSnapshot.packageModuleArtifacts.length === 0,
            },
            `Child workflow "${childDefinition.name}" inputs`,
        );
        const acceptedInputs = await this.validateSnapshotInputs(
            childDefinition.name,
            childDefinition.graph.inputSchema,
            childDefinition.graph.inputValidator,
            parsed.data.inputs,
            parsed.data.parentExecutableSnapshot.contracts,
            zodContracts,
            parsed.data.parentExecutableSnapshot.inputValidatorBindings.find((binding) =>
                binding.workflowName === childDefinition.name
                && binding.validatorName === childDefinition.graph.inputValidator
            )?.packageRuntimeBinding,
        );
        const runtimePolicy = reduceWorkflowRuntimePolicy(
            childDefinition.runtimePolicy,
            runtimePolicyAsReduction(parsed.data.parentExecutableSnapshot.runtimePolicy),
        );
        const inputDigest = stableSha256(acceptedInputs);
        const childProjection = await projectPersistedChildExecutableSnapshot({
            parent: parsed.data.parentExecutableSnapshot,
            childWorkflowName: childDefinition.name,
            acceptedInputs,
        });

        return this.dataSource.transaction(async (manager) => {
            const runs = manager.getRepository(WorkflowRunEntity);
            const parent = await runs.findOneBy({id: parsed.data.parentWorkflowRunId});
            if (parent === null
                || parent.executionEpoch !== parsed.data.parentExecutionEpoch
                || parent.leaseToken !== parsed.data.parentLeaseToken
                || parent.lockExpiresAt <= new Date()
                || !['running', 'waiting'].includes(parent.status)
                || parent.cancellationRequestedAt !== null) {
                throw new WorkflowEngineLaunchError(
                    'persistence_failed',
                    `Parent workflow run "${parsed.data.parentWorkflowRunId}" is stale or fenced.`,
                );
            }
            const actor = await manager.getRepository(UserEntity).findOneBy({userId: parent.createdByUserId});
            if (actor === null || !actor.active) throw new WorkflowEngineLaunchError('user_not_found', 'The initiating user is unavailable.');
            if (parent.scope === 'team' && actor.role !== 'admin' && actor.teamId !== parent.direction) {
                throw new WorkflowEngineLaunchError('team_access_denied', 'The initiating user no longer belongs to this team.');
            }
            await this.assertExactParentLaunchState(parent, parsed.data);
            this.assertParentDynamicLaunchApproval(
                parent,
                parsed.data.parentExecutableSnapshot,
            );
            const parentAttempt = await manager.getRepository(WorkflowStepStateEntity)
                .findOneBy({id: parsed.data.parentStepAttemptId});
            if (
                parentAttempt === null
                || parentAttempt.workflowRunId !== parent.id
                || parentAttempt.workflowName !== parsed.data.callerStateScope
                || parentAttempt.stepId !== parsed.data.callerStepId
                || parentAttempt.status !== 'started'
                || parentAttempt.executionEpoch !== parsed.data.parentExecutionEpoch
                || parentAttempt.leaseToken !== parsed.data.parentLeaseToken
            ) {
                throw new WorkflowEngineLaunchError(
                    'persistence_failed',
                    `Parent workflow run "${parent.id}" has no exact active caller step attempt.`,
                );
            }
            const callerContext = await this.persistedChildCallerContext(
                manager,
                parent,
                parsed.data.parentExecutableSnapshot,
            );
            const existing = await this.runRelations.findByParentStepItemWithManager(
                manager,
                {
                    parentWorkflowRunId: parent.id,
                    stepId: parsed.data.parentStepId,
                    itemKey: parsed.data.itemKey,
                },
            );
            if (existing !== null) {
                const existingChild = await runs.findOneBy({id: existing.childWorkflowRunId});
                if (existingChild === null
                    || existingChild.workflowName !== childDefinition.name
                    || existingChild.launchInputDigest !== inputDigest
                    || existingChild.callerContextJson !== stableJson(callerContext)
                    || (existingChild.sourceAgentRunId ?? null) !== (parent.sourceAgentRunId ?? null)
                    || existingChild.connectionBindingsJson
                        !== parent.connectionBindingsJson) {
                    throw new WorkflowEngineLaunchError(
                        'persistence_failed',
                        `Persisted child identity for parent "${parent.id}" step `
                        + `"${parsed.data.parentStepId}" conflicts with this launch request.`,
                    );
                }
                return {childRunId: existing.childWorkflowRunId};
            }

            const connectionBindings = this.restorePersistedConnectionBindings(
                parent.connectionBindingsJson,
                parent.id,
            );
            const childRunId = randomUUID();
            const createdAt = new Date();
            const source = childExecutableSource(
                parsed.data.parentExecutableSnapshot.source,
                childDefinition,
            );
            if (
                childDefinition.graph.dynamicApproval !== undefined
                && source.type !== childDefinition.graph.dynamicApproval.source
            ) {
                throw new WorkflowEngineLaunchError(
                    'child_workflow_unavailable',
                    `Workflow "${childDefinition.name}" launch approval source does not match `
                    + 'its persisted child source.',
                );
            }
            const childApproval = source.type === 'dynamic-v1'
                ? parsed.data.parentExecutableSnapshot.dynamicApproval
                : childDefinition.graph.dynamicApproval === undefined
                    ? null
                    : this.resolveLaunchApproval(
                    childDefinition.graph,
                    parent.scope === 'team' ? parent.direction : null,
                    );
            const executableSnapshotInput = {
                ...parsed.data.parentExecutableSnapshot,
                source,
                workflowDisplayName: childDefinition.name,
                catalogSnapshotId: childDefinition.catalogSnapshotId,
                packageName: childDefinition.packageName,
                packageVersion: childDefinition.packageVersion,
                sourcePath: childDefinition.sourcePath,
                graph: childDefinition.graph,
                inputSchema: childDefinition.inputSchema,
                outputSchema: childDefinition.outputSchema,
                inputDigest,
                reachability: childProjection.reachability,
                runtimePolicy,
                runtimePolicyDigest: stableSha256(runtimePolicy),
                resultDelivery: 'none',
                dynamicApproval: childApproval,
                dynamicLaunchApprovalSubject: null,
                definitions: childProjection.definitions,
                agentSnapshots: childProjection.agentSnapshots,
                modelDecisions: childProjection.modelDecisions,
                actionBindings: childProjection.actionBindings,
                inputValidatorBindings: childProjection.inputValidatorBindings,
                questionResponderBindings: childProjection.questionResponderBindings,
            };
            const launchCapabilityDigest = executableSnapshotCapabilityDigest(
                executableSnapshotInput,
            );
            const childLaunchApprovalSubject = source.type === 'dynamic-v1'
                ? parsed.data.parentExecutableSnapshot.dynamicLaunchApprovalSubject
                : childApproval === null
                ? null
                : createDynamicWorkflowLaunchApprovalSubject({
                    compiledWorkflow: childDefinition.graph,
                    approvalResolution: childApproval,
                    rootWorkflowRunId: childRunId,
                    definitionId: source.workflowConfigId,
                    definitionDigest: childDefinition.graph.definitionDigest,
                    inputDigest,
                    launchCapabilityDigest,
                    policyDigest: parsed.data.parentExecutableSnapshot.approval.policyDigest,
                    ownerUserId: parent.createdByUserId,
                    ownerTeamId: parent.scope === 'team' ? parent.direction : null,
                    requiresApproval: childApproval.requiredApproval === 'none'
                        ? false
                        : requiresApprovalForAction(
                            parsed.data.parentExecutableSnapshot.approval.policy,
                            childApproval.requiredApproval,
                        ).requiresApproval,
                });
            const executableSnapshot = WorkflowEngineExecutableSnapshotSchema.parse({
                ...executableSnapshotInput,
                dynamicLaunchApprovalSubject: childLaunchApprovalSubject,
            });
            const childLaunchApprovalAttestation = source.type === 'dynamic-v1'
                ? DynamicWorkflowLaunchApprovalAttestationSchema.parse(JSON.parse(
                    parent.dynamicLaunchApprovalAttestationJson ?? 'null',
                ) as unknown)
                : childLaunchApprovalSubject === null
                ? null
                : createDynamicWorkflowLaunchApprovalAttestation({
                    subject: childLaunchApprovalSubject,
                    authorization: childLaunchApprovalSubject.requiresApproval
                        ? {outcome: 'authorization_required'}
                        : {outcome: 'not_required'},
                });
            const initialInputBytes = this.assertInitialContextBudget(
                runtimePolicy,
                {
                    inputs: acceptedInputs,
                    context: callerContext,
                    executableSnapshot,
                    connectionBindings,
                },
                childDefinition.name,
            );
            const envelope = WorkflowResultEnvelopeSchema.parse({
                runId: childRunId,
                status: 'queued',
                output: null,
                error: null,
                recovery: null,
                runtimeMetadata: {
                    catalogSnapshotHash: executableSnapshot.catalogSnapshotHash,
                    workflowGraphHash: childDefinition.graphDigest,
                    executionEpoch: 0,
                    createdAt: createdAt.toISOString(),
                    startedAt: null,
                    finishedAt: null,
                    durationMs: null,
                },
            }) as WorkflowEngineQueuedEnvelope;
            const child = runs.create(this.buildChildRunEntity({
                parent,
                childRunId,
                childDefinition,
                acceptedInputs,
                callerContext,
                catalogSnapshotHash: executableSnapshot.catalogSnapshotHash,
                runtimePolicy,
                connectionBindingsJson: parent.connectionBindingsJson,
                executableSnapshotJson: stableJson(executableSnapshot),
                envelope,
                createdAt,
                launchCapabilityDigest,
                launchApprovalAttestation: childLaunchApprovalAttestation,
            }));
            WorkflowLiveExecutableRegistryService.set(childRunId, executableSnapshot);
            await runs.save(child);
            await this.saveInitialBudgetAccount(
                manager,
                childRunId,
                runtimePolicy,
                initialInputBytes,
            );
            await this.runRelations.createWithManager(manager, {
                parentWorkflowRunId: parent.id,
                childWorkflowRunId: childRunId,
                expectedParentExecutionEpoch: parsed.data.parentExecutionEpoch,
                expectedParentLeaseToken: parsed.data.parentLeaseToken,
                stepId: parsed.data.parentStepId,
                itemKey: parsed.data.itemKey,
                ...(parsed.data.maxActiveChildren === undefined
                    ? {}
                    : {maxActiveChildren: parsed.data.maxActiveChildren}),
            });
            return {childRunId};
        });
    }

    async getResultEnvelope(
        runId: string,
        userId: string,
    ): Promise<WorkflowResultEnvelope<unknown> | null> {
        const parsedRunId = z.string().trim().min(1).max(256).parse(runId);
        const parsedUserId = z.string().trim().min(1).max(256).parse(userId);
        const run = await this.runs.findOne({where: {id: parsedRunId}});
        if (run === null || !await this.canReadRun(run, parsedUserId)) return null;
        return parseStoredEnvelope(run);
    }

    async getRunInspection(
        runId: string,
        requesterUserId: string,
    ): Promise<WorkflowEngineRunInspection | null> {
        const parsedRunId = z.string().trim().min(1).max(256).parse(runId);
        const parsedUserId = z.string().trim().min(1).max(256).parse(requesterUserId);
        const run = await this.runs.findOne({where: {id: parsedRunId}});
        if (run === null || !await this.canReadRun(run, parsedUserId)) return null;
        let snapshot: WorkflowEngineExecutableSnapshot;
        let runtimePolicy: WorkflowRuntimePolicy;
        try {
            snapshot = await this.requireExecutableSnapshot(run);
            runtimePolicy = WorkflowRuntimePolicySchema.parse(JSON.parse(
                run.runtimePolicyJson,
            ) as unknown);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Workflow run "${run.id}" immutable launch metadata cannot be inspected.`,
                error,
            );
        }
        const resultEnvelope = parseStoredEnvelope(run);
        this.assertInspectionConsistency(run, snapshot, runtimePolicy, resultEnvelope);
        const connectionBindings = this.restorePersistedConnectionBindings(
            run.connectionBindingsJson,
            run.id,
        );
        return WorkflowEngineRunInspectionSchema.parse({
            runId: run.id,
            workflowName: run.workflowName,
            workflowDisplayName: snapshot.workflowDisplayName,
            workflowDescription: snapshot.graph.description,
            status: run.status,
            dynamicWorkflowDefinitionId: run.dynamicWorkflowDefinitionId,
            workflowGraphHash: snapshot.graph.graphDigest,
            inputDigest: snapshot.inputDigest,
            runtimePolicyDigest: snapshot.runtimePolicyDigest,
            approvalPolicyDigest: snapshot.approval.policyDigest,
            resultDelivery: snapshot.resultDelivery,
            definitions: snapshot.definitions.map((definition) => ({
                workflowName: definition.name,
                packageName: definition.packageName,
                packageVersion: definition.packageVersion,
                sourcePath: definition.sourcePath,
                yamlDigest: definition.yamlDigest,
                graphDigest: definition.graphDigest,
                agentBindingsDigest: definition.agentBindingsDigest,
                steps: definition.graph.nodes.map((node) => ({
                    workflowName: definition.name,
                    stepId: node.id,
                    ordinal: node.ordinal,
                    kind: node.kind,
                    dependencies: node.dependencies,
                    effectKinds: node.effectKinds,
                    report: node.definition.report,
                    presentation: inspectionStepPresentation({
                        workflowName: definition.name,
                        node,
                        snapshot,
                        integrationBindings: connectionBindings.integrations,
                    }),
                })),
            })),
            resultEnvelope,
            completionSequence: run.completionSequence,
            createdAt: run.createdAt.toISOString(),
            startedAt: run.startedAt?.toISOString() ?? null,
            finishedAt: run.finishedAt?.toISOString() ?? null,
        });
    }

    async checkWorkflowAccess(
        rawRequest: WorkflowEngineWorkflowAccessRequest,
    ): Promise<WorkflowEngineWorkflowAccess> {
        const parsed = WorkflowEngineWorkflowAccessRequestSchema.safeParse(rawRequest);
        if (!parsed.success) return {status: 'denied'};
        const definition = await this.catalog.getActiveWorkflow(parsed.data.workflowName);
        if (definition === null) return {status: 'not_found'};
        const request = WorkflowEngineLaunchRequestSchema.parse({
            ...parsed.data,
            inputs: null,
        });
        try {
            await this.assertOwnerAccess(request);
            this.assertWorkflowCapability(
                definition,
                request.teamId ?? null,
                true,
            );
            return {status: 'allowed'};
        } catch (error) {
            if (error instanceof WorkflowEngineLaunchError
                && ['user_not_found', 'team_access_denied', 'workflow_access_denied']
                    .includes(error.code)) {
                return {status: 'denied'};
            }
            return {status: 'denied'};
        }
    }

    async checkAvailability(
        rawRequest: WorkflowEngineAvailabilityRequest,
    ): Promise<WorkflowEngineAvailability> {
        const parsed = WorkflowEngineAvailabilityRequestSchema.safeParse(rawRequest);
        if (!parsed.success) {
            return {canRun: false, reasonCode: 'invalid_request'};
        }
        const request = WorkflowEngineLaunchRequestSchema.parse({
            ...parsed.data,
            inputs: null,
        });
        try {
            const admission = await this.prepareGraphAdmission(request);
            await this.completeAdmission(admission);
            return {canRun: true};
        } catch (error) {
            if (error instanceof WorkflowEngineLaunchError) {
                const reason = WorkflowEngineAvailabilityReasonCodeSchema.safeParse(error.code);
                if (reason.success) {
                    return {canRun: false, reasonCode: reason.data};
                }
            }
            return {canRun: false, reasonCode: 'admission_failed'};
        }
    }

    async checkDynamicAvailability(
        rawRequest: WorkflowEngineDynamicAvailabilityRequest,
    ): Promise<WorkflowEngineAvailability> {
        const parsed = WorkflowEngineDynamicAvailabilityRequestSchema.safeParse(rawRequest);
        if (!parsed.success) {
            return {canRun: false, reasonCode: 'invalid_request'};
        }
        try {
            const resolved = await this.resolveOwnedDynamicDefinition(parsed.data);
            const request = this.dynamicRequestAsParsedLaunch(
                {
                    ...parsed.data,
                    inputs: null,
                    context: {},
                    destination: null,
                    resultDelivery: 'none',
                    approverConstraints: {},
                    triggerAncestry: [],
                },
                resolved.definition.definition.compiledGraph.name,
            );
            const admission = await this.prepareDynamicGraphAdmission(
                request,
                resolved.definition,
            );
            await this.completeAdmission(admission);
            return {canRun: true};
        } catch (error) {
            if (error instanceof WorkflowEngineLaunchError) {
                const reason = WorkflowEngineAvailabilityReasonCodeSchema.safeParse(error.code);
                if (reason.success) {
                    return {canRun: false, reasonCode: reason.data};
                }
            }
            return {canRun: false, reasonCode: 'admission_failed'};
        }
    }

    private parseRequest(rawRequest: WorkflowEngineLaunchRequest): ParsedLaunchRequest {
        const parsed = WorkflowEngineLaunchRequestSchema.safeParse(rawRequest);
        if (parsed.success) return parsed.data;
        throw new WorkflowEngineLaunchError(
            'invalid_request',
            `Invalid workflow launch request: ${z.prettifyError(parsed.error)}`,
            parsed.error,
        );
    }

    private dynamicRequestAsParsedLaunch(
        rawRequest: unknown,
        workflowName: string,
    ): ParsedLaunchRequest {
        const {
            dynamicWorkflowDefinitionId: _dynamicWorkflowDefinitionId,
            ...request
        } = WorkflowEngineDynamicLaunchRequestSchema.parse(rawRequest);
        return WorkflowEngineLaunchRequestSchema.parse({
            ...request,
            workflowName,
        });
    }

    private requireAgentConversations(): AgentConversationSessionService {
        if (this.agentConversations !== undefined) return this.agentConversations;
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            'Dynamic workflow launch requires the active conversation binding service.',
        );
    }

    private requireDynamicDefinitions(): DynamicWorkflowDefinitionService {
        if (this.dynamicDefinitions !== undefined) return this.dynamicDefinitions;
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            'Dynamic workflow definition service is unavailable.',
        );
    }

    private async assertDynamicLaunchFenceWithManager(
        manager: EntityManager,
        input: Readonly<{
            definition: DynamicWorkflowDefinition;
            request: ParsedLaunchRequest;
            conversationBindingId: string;
        }>,
    ): Promise<void> {
        const ownerUserId = input.request.userId;
        const ownerTeamId = input.request.teamId ?? null;
        const now = new Date();
        const binding = await manager.getRepository(AgentConversationBindingEntity)
            .findOne({
                where: {
                    id: input.conversationBindingId,
                    callerAgent: ASSISTANT_AGENT_NAME,
                    principalUserId: ownerUserId,
                    teamKey: agentConversationTeamKey(ownerTeamId),
                    targetAgent: WORKFLOW_MASTER_AGENT_NAME,
                },
            });
        if (binding === null || binding.expiresAt <= now) {
            throw new WorkflowEngineLaunchError(
                'workflow_not_found',
                'Dynamic workflow conversation binding is no longer active.',
            );
        }
        const definition = await manager.getRepository(DynamicWorkflowDefinitionEntity)
            .findOne({
                where: {
                    id: input.definition.id,
                    conversationBindingId: input.conversationBindingId,
                    ownerUserId,
                    ownerTeamId: ownerTeamId ?? IsNull(),
                    sourceDigest: input.definition.sourceDigest,
                },
            });
        if (definition === null) {
            throw new WorkflowEngineLaunchError(
                'workflow_not_found',
                'Dynamic workflow definition is no longer active.',
            );
        }
        await this.assertOwnerAccessWithManager(manager, input.request);
    }

    private async assertOwnerAccessWithManager(
        manager: EntityManager,
        request: ParsedLaunchRequest,
    ): Promise<void> {
        const user = await manager.getRepository(UserEntity).findOne({
            where: {userId: request.userId},
        });
        if (user === null || !user.active) {
            throw new WorkflowEngineLaunchError(
                'user_not_found',
                `Workflow launch user "${request.userId}" is not registered.`,
            );
        }
        if (request.destination !== null) {
            const identity = await manager.getRepository(UserIdentityEntity).findOne({
                where: {
                    channel: request.destination.channel,
                    externalId: request.destination.context.externalUserId,
                },
            });
            if (
                identity === null
                || identity.userId !== request.userId
            ) {
                throw new WorkflowEngineLaunchError(
                    'invalid_request',
                    `Workflow launch destination does not match user "${request.userId}" `
                    + `${request.destination.channel} identity.`,
                );
            }
        }
        const teamId = request.teamId ?? null;
        if (teamId === null || user.role === 'admin') return;
        if (user.teamId === teamId) return;
        throw new WorkflowEngineLaunchError(
            'team_access_denied',
            `User "${request.userId}" is not a member of team "${teamId}".`,
        );
    }

    private async resolveOwnedDynamicDefinition(request: Readonly<{
        dynamicWorkflowDefinitionId: string;
        userId: string;
        teamId?: string | null;
    }>): Promise<Readonly<{
        definition: DynamicWorkflowDefinition;
        conversationBindingId: string;
    }>> {
        const teamId = request.teamId ?? null;
        const conversations = this.requireAgentConversations();
        let binding: AgentConversationBindingRef | null;
        try {
            binding = await conversations.resolveActiveBinding(
                workflowMasterConversationKey(request.userId, teamId),
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Dynamic workflow conversation binding could not be resolved.',
                error,
            );
        }
        if (binding === null) {
            throw new WorkflowEngineLaunchError(
                'workflow_not_found',
                'Dynamic workflow definition is not active.',
            );
        }
        const definitions = this.requireDynamicDefinitions();
        let definition: DynamicWorkflowDefinition | null;
        try {
            definition = await definitions.getActiveOwned({
                id: request.dynamicWorkflowDefinitionId,
                ownerUserId: request.userId,
                ownerTeamId: teamId,
                conversationBindingId: binding.id,
            });
        } catch (error) {
            if (error instanceof AgentConversationBindingUnavailableError) {
                throw new WorkflowEngineLaunchError(
                    'workflow_not_found',
                    'Dynamic workflow definition is not active.',
                    error,
                );
            }
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Dynamic workflow definition could not be resolved.',
                error,
            );
        }
        if (definition === null) {
            throw new WorkflowEngineLaunchError(
                'workflow_not_found',
                'Dynamic workflow definition is not active.',
            );
        }
        try {
            await definitions.assertCurrentAdmission(definition);
        } catch (error) {
            if (error instanceof AgentConversationBindingUnavailableError) {
                throw new WorkflowEngineLaunchError(
                    'workflow_not_found',
                    'Dynamic workflow definition is not active.',
                    error,
                );
            }
            const detail = error instanceof DynamicWorkflowAdmissionError
                ? ` ${error.message}`
                : '';
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Dynamic workflow definition no longer passes current admission.${detail}`,
                error,
            );
        }
        return {
            definition,
            conversationBindingId: binding.id,
        };
    }

    private async prepareDynamicAdmission(
        request: ParsedLaunchRequest,
        persisted: DynamicWorkflowDefinition,
    ): Promise<AdmissionBase> {
        const definition = dynamicRootDefinition(persisted);
        await this.assertOwnerAccess(request);
        const packageModuleArtifacts = await this.resolveDynamicPackageArtifacts(persisted);
        const rootContracts = await this.resolveContractClosure(
            definition.catalogSnapshotId,
            [definition],
            persisted.contracts,
        );
        const acceptedInputs = await this.validateInputs(
            definition,
            request.inputs,
            rootContracts,
            packageModuleArtifacts,
            true,
        );
        const admission = await this.prepareDynamicResolvedGraphAdmission(
            request,
            persisted,
            definition,
            acceptedInputs,
            packageModuleArtifacts,
        );
        return {...admission, acceptedInputs};
    }

    private async prepareDynamicGraphAdmission(
        request: ParsedLaunchRequest,
        persisted: DynamicWorkflowDefinition,
    ): Promise<AdmissionGraph> {
        const definition = dynamicRootDefinition(persisted);
        await this.assertOwnerAccess(request);
        const packageModuleArtifacts = await this.resolveDynamicPackageArtifacts(persisted);
        return this.prepareDynamicResolvedGraphAdmission(
            request,
            persisted,
            definition,
            undefined,
            packageModuleArtifacts,
        );
    }

    private async resolveDynamicPackageArtifacts(
        definition: DynamicWorkflowDefinition,
    ): Promise<readonly PackageModuleArtifactSnapshot[]> {
        try {
            return await this.requireDynamicDefinitions().resolvePackageArtifacts(definition);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Dynamic workflow "${definition.workflowName}" exact package artifacts `
                + 'are unavailable.',
                error,
            );
        }
    }

    private async prepareAdmission(
        request: ParsedLaunchRequest,
        rootVisibility: WorkflowEngineRootDefinitionVisibility = 'entrypoint',
    ): Promise<AdmissionBase> {
        const definition = await this.resolveRootDefinition(request, rootVisibility);
        const rootContracts = await this.resolveContractClosure(
            definition.catalogSnapshotId,
            [definition],
        );
        const packageModuleArtifacts = await this.resolvePackageModuleArtifacts(
            definition,
        );
        const acceptedInputs = await this.validateInputs(
            definition,
            request.inputs,
            rootContracts,
            packageModuleArtifacts,
            definition.managedTeamId !== undefined,
        );
        const admission = await this.prepareResolvedGraphAdmission(
            request,
            definition,
            acceptedInputs,
            packageModuleArtifacts,
        );
        return {
            ...admission,
            acceptedInputs,
        };
    }

    private async prepareGraphAdmission(request: ParsedLaunchRequest): Promise<AdmissionGraph> {
        const definition = await this.resolveRootDefinition(request);
        const packageModuleArtifacts = await this.resolvePackageModuleArtifacts(
            definition,
        );
        return this.prepareResolvedGraphAdmission(
            request,
            definition,
            undefined,
            packageModuleArtifacts,
        );
    }

    private async resolvePackageModuleArtifacts(
        definition: ActiveWorkflowDefinition,
    ): Promise<readonly PackageModuleArtifactSnapshot[]> {
        let packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
        try {
            packageModuleArtifacts = await this.catalog.listPackageModuleSnapshots(
                definition.catalogSnapshotId,
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `Workflow "${definition.name}" exact package artifacts are unavailable.`,
                error,
            );
        }
        if (packageModuleArtifacts.length === 0 && definition.managedTeamId === undefined) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `Workflow "${definition.name}" catalog snapshot has no exact package artifacts.`,
            );
        }
        return packageModuleArtifacts;
    }

    private async resolveRootDefinition(
        request: ParsedLaunchRequest,
        rootVisibility: WorkflowEngineRootDefinitionVisibility = 'entrypoint',
    ): Promise<ActiveWorkflowDefinition> {
        const definition = rootVisibility === 'entrypoint'
            ? await this.catalog.getActiveWorkflow(request.workflowName)
            : await this.resolveActiveEvaluationWorkflow(request.workflowName);
        if (definition === null) {
            throw new WorkflowEngineLaunchError(
                'workflow_not_found',
                `Workflow "${request.workflowName}" is not registered in the active catalog snapshot.`,
            );
        }
        await this.assertOwnerAccess(request);
        this.assertWorkflowCapability(definition, request.teamId ?? null, true);
        return definition;
    }

    private async resolveActiveEvaluationWorkflow(
        workflowName: string,
    ): Promise<ActiveWorkflowDefinition | null> {
        const activeSnapshot = await this.catalog.getActiveSnapshot();
        if (activeSnapshot === null) return null;
        const definition = await this.catalog.getWorkflowFromSnapshot(
            activeSnapshot.id,
            workflowName,
        );
        if (definition === null) return null;
        if (
            definition.catalogSnapshotId !== activeSnapshot.id
            || definition.catalogSnapshotHash !== activeSnapshot.catalogSnapshotHash
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Workflow "${workflowName}" does not match the exact active catalog snapshot.`,
            );
        }
        return definition;
    }

    private async prepareResolvedGraphAdmission(
        request: ParsedLaunchRequest,
        definition: ActiveWorkflowDefinition,
        acceptedInputs: WorkflowValue | undefined,
        packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[],
    ): Promise<AdmissionGraph> {
        const executable = await this.resolveExecutableDefinitions(
            definition,
            acceptedInputs,
        );
        const definitions = executable.definitions;
        const contracts = await this.resolveContractClosure(
            definition.catalogSnapshotId,
            definitions,
        );
        for (const executableDefinition of definitions) {
            if (executableDefinition.id === definition.id) continue;
            this.assertWorkflowCapability(
                executableDefinition,
                request.teamId ?? null,
                false,
            );
        }
        const runtimePolicy = reduceWorkflowRuntimePolicy(
            definition.compiledGraph.runtimePolicy,
            definition.packageRuntimePolicy,
            ...(request.parentRuntimePolicy === undefined ? [] : [request.parentRuntimePolicy]),
            ...(request.runtimePolicy === undefined ? [] : [request.runtimePolicy]),
        );
        const definitionPolicies = resolveDefinitionPolicies(
            definition.name,
            definitions,
            runtimePolicy,
            executable.reachability,
        );
        const approval = this.resolveApprovalAdmission(
            request,
            definitions,
            executable.reachability,
        );
        return {
            source: {
                type: 'catalog-v1',
                workflowConfigId: definition.id,
            },
            workflowDisplayName: definition.displayName ?? definition.name,
            dynamicWorkflowSource: null,
            dynamicWorkflowSourceDigest: null,
            request,
            definition,
            definitions,
            packageModuleArtifacts,
            reachability: executable.reachability,
            definitionPolicies,
            contracts,
            runtimePolicy,
            approval,
            dynamicApproval: definition.compiledGraph.dynamicApproval === undefined
                ? null
                : this.resolveLaunchApproval(definition.compiledGraph, request.teamId ?? null),
        };
    }

    private async prepareDynamicResolvedGraphAdmission(
        request: ParsedLaunchRequest,
        persisted: DynamicWorkflowDefinition,
        definition: ActiveWorkflowDefinition,
        acceptedInputs: WorkflowValue | undefined,
        packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[],
    ): Promise<AdmissionGraph> {
        const executable = await this.resolveDynamicExecutableDefinitions(
            definition,
            persisted,
            acceptedInputs,
        );
        const definitions = executable.definitions;
        const contracts = await this.resolveContractClosure(
            persisted.catalogSnapshotId,
            definitions,
            persisted.contracts,
        );
        for (const executableDefinition of definitions) {
            if (executableDefinition.id === definition.id) continue;
            this.assertWorkflowCapability(
                executableDefinition,
                request.teamId ?? null,
                false,
            );
        }
        const runtimePolicy = reduceWorkflowRuntimePolicy(
            definition.compiledGraph.runtimePolicy,
            definition.packageRuntimePolicy,
            ...(request.parentRuntimePolicy === undefined ? [] : [request.parentRuntimePolicy]),
            ...(request.runtimePolicy === undefined ? [] : [request.runtimePolicy]),
        );
        const definitionPolicies = resolveDefinitionPolicies(
            definition.name,
            definitions,
            runtimePolicy,
            executable.reachability,
        );
        const approval = this.resolveApprovalAdmission(
            request,
            definitions,
            executable.reachability,
        );
        const dynamicApproval = this.resolveLaunchApproval(
            definition.compiledGraph,
            request.teamId ?? null,
        );
        return {
            source: persisted.origin,
            workflowDisplayName: persisted.workflowName,
            dynamicWorkflowSource: persisted.source,
            dynamicWorkflowSourceDigest: stableSha256(persisted.source),
            request,
            definition,
            definitions,
            packageModuleArtifacts,
            reachability: executable.reachability,
            definitionPolicies,
            contracts,
            runtimePolicy,
            approval,
            dynamicApproval,
        };
    }

    private async resolveDynamicExecutableDefinitions(
        root: ActiveWorkflowDefinition,
        persisted: DynamicWorkflowDefinition,
        acceptedInputs: WorkflowValue | undefined,
    ): Promise<{
        definitions: ActiveWorkflowDefinition[];
        reachability: WorkflowEngineReachabilityAttestation;
    }> {
        const storedByName = new Map(persisted.reachableDefinitions.map((definition) => [
            definition.name,
            definition,
        ]));
        const definitions = new Map<string, ActiveWorkflowDefinition>([[root.name, root]]);
        const reachability = new Map<string, WorkflowEngineDefinitionReachability>();
        const rootReachability = await this.resolveDefinitionReachability(root, acceptedInputs);
        reachability.set(root.name, rootReachability);
        const pending = admittedChildWorkflowNames(rootReachability);
        while (pending.length > 0) {
            const childName = pending.shift();
            if (childName === undefined || definitions.has(childName)) continue;
            const stored = storedByName.get(childName);
            if (stored === undefined) {
                throw new WorkflowEngineLaunchError(
                    'child_workflow_unavailable',
                    `Dynamic workflow exact snapshot omits child "${childName}".`,
                );
            }
            const child = await this.catalog.getWorkflowFromSnapshot(
                stored.catalogSnapshotId,
                childName,
            );
            if (child === null) {
                throw new WorkflowEngineLaunchError(
                    'child_workflow_unavailable',
                    `Dynamic workflow child "${childName}" exact definition is unavailable.`,
                );
            }
            assertDynamicReachableDefinition(child, stored);
            definitions.set(child.name, child);
            const childReachability = await this.resolveDefinitionReachability(child, undefined);
            reachability.set(child.name, childReachability);
            for (const nestedName of admittedChildWorkflowNames(childReachability)) {
                if (!definitions.has(nestedName) && !pending.includes(nestedName)) {
                    pending.push(nestedName);
                }
            }
            pending.sort();
        }
        const orderedDefinitions = [...definitions.values()].sort((left, right) =>
            left.name.localeCompare(right.name)
        );
        return {
            definitions: orderedDefinitions,
            reachability: buildWorkflowReachabilityAttestation(
                stableSha256(acceptedInputs ?? null),
                orderedDefinitions.map((definition) =>
                    requiredDefinitionReachability(reachability, definition.name)
                ),
            ),
        };
    }

    private resolvePackageInvocationConfigs(
        packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[],
    ): readonly PackageInvocationConfigSnapshot[] {
        const requiresConfig = packageModuleArtifacts.some((artifact) =>
            artifact.runtime.invocation?.schemas.config !== undefined
        );
        if (!requiresConfig) return Object.freeze([]);
        if (this.packageBridge === undefined) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Package invocation config runtime is unavailable.',
            );
        }
        try {
            return this.packageBridge.packageInvocationConfigsForArtifacts(
                packageModuleArtifacts,
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Exact package invocation config is unavailable.',
                error,
            );
        }
    }

    private selectExecutablePackageArtifacts(
        admission: AdmissionState,
    ): readonly PackageModuleArtifactSnapshot[] {
        const bindings = new Map<string, PackageRuntimeBinding>();
        const addBinding = (binding: PackageRuntimeBinding | null | undefined): void => {
            if (binding === null || binding === undefined) return;
            bindings.set(stableJson(binding), binding);
        };
        for (const snapshot of admission.agentSnapshots) {
            for (const tool of snapshot.tools) {
                addBinding(tool.packageRuntimeBinding);
            }
        }
        for (const binding of admission.actionBindings) {
            addBinding(binding.packageRuntimeBinding);
        }
        for (const definition of admission.definitions) {
            for (const node of definition.compiledGraph.nodes) {
                addBinding(node.toolDescriptor?.packageRuntimeBinding);
            }
        }
        for (const binding of admission.inputValidatorBindings) {
            addBinding(binding.packageRuntimeBinding);
        }
        try {
            return selectExecutablePackageModuleArtifacts(
                admission.packageModuleArtifacts,
                [...bindings.values()],
                admission.integrations.map(({provider}) => provider),
                Object.keys(admission.contracts),
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Workflow "${admission.definition.name}" executable package closure `
                + 'could not be materialized.',
                error,
            );
        }
    }

    private async completeAdmission<TAdmission extends AdmissionGraph>(
        base: TAdmission,
        constraints: WorkflowEngineLaunchConstraints = {},
    ): Promise<TAdmission & Pick<
        AdmissionState,
        | 'actionBindings'
        | 'agentSnapshots'
        | 'inputValidatorBindings'
        | 'integrations'
        | 'integrationAliasRouting'
        | 'modelDecisions'
        | 'questionResponderBindings'
    >> {
        const modelAdmission = await this.resolveModelDecisions(
            base.request,
            base.definitions,
            base.reachability,
            constraints,
        );
        this.assertToolsAndActions(
            base.definitions,
            base.reachability,
            base.definitionPolicies,
            base.request.teamId ?? null,
            base.definition.name,
            base.source,
            base.dynamicApproval,
        );
        const integrations = await this.resolveIntegrationBindings(
            base.request,
            base.definition,
        );
        const integrationAliasRouting = resolveWorkflowIntegrationAliasRouting(
            base.definition.name,
            base.definitions,
            base.reachability,
        );
        const modelDecisions = this.bindModelDecisionIntegrations(
            modelAdmission.decisions,
            modelAdmission.agentSnapshots,
            base.definitions,
            integrations,
            integrationAliasRouting,
        );
        const actionBindings = this.resolveActionBindings(
            base.definitions,
            base.reachability,
            integrations,
            integrationAliasRouting,
        );
        const inputValidatorBindings = this.resolveInputValidatorBindings(
            base.definitions,
        );
        const questionResponderBindings = await this.resolveQuestionResponderBindings(
            base.request,
            base.definitions,
            base.reachability,
            'acceptedInputs' in base
                ? {
                    available: true,
                    value: (base as AdmissionBase).acceptedInputs,
                }
                : {available: false},
        );
        return {
            ...base,
            actionBindings,
            inputValidatorBindings,
            integrations,
            modelDecisions,
            agentSnapshots: modelAdmission.agentSnapshots,
            questionResponderBindings,
            integrationAliasRouting,
        };
    }

    private async resolveExecutableDefinitions(
        root: ActiveWorkflowDefinition,
        acceptedInputs: WorkflowValue | undefined,
    ): Promise<{
        definitions: ActiveWorkflowDefinition[];
        reachability: WorkflowEngineReachabilityAttestation;
    }> {
        const definitions = new Map<string, ActiveWorkflowDefinition>([[root.name, root]]);
        const reachability = new Map<string, WorkflowEngineDefinitionReachability>();
        const rootReachability = await this.resolveDefinitionReachability(
            root,
            acceptedInputs,
        );
        reachability.set(root.name, rootReachability);
        const pending = admittedChildWorkflowNames(rootReachability);
        while (pending.length > 0) {
            const childName = pending.shift();
            if (childName === undefined || definitions.has(childName)) continue;
            const child = await this.catalog.getWorkflowFromSnapshot(
                root.catalogSnapshotId,
                childName,
            );
            if (child === null || child.catalogSnapshotId !== root.catalogSnapshotId) {
                throw new WorkflowEngineLaunchError(
                    'child_workflow_unavailable',
                    `Child workflow "${childName}" is unavailable in catalog snapshot `
                    + `"${root.catalogSnapshotId}".`,
                );
            }
            definitions.set(child.name, child);
            const childReachability = await this.resolveDefinitionReachability(
                child,
                undefined,
            );
            reachability.set(child.name, childReachability);
            for (const nestedName of admittedChildWorkflowNames(childReachability)) {
                if (!definitions.has(nestedName) && !pending.includes(nestedName)) {
                    pending.push(nestedName);
                }
            }
            pending.sort();
        }
        const orderedDefinitions = [...definitions.values()].sort((left, right) =>
            left.name.localeCompare(right.name)
        );
        return {
            definitions: orderedDefinitions,
            reachability: buildWorkflowReachabilityAttestation(
                stableSha256(acceptedInputs ?? null),
                orderedDefinitions.map((definition) =>
                    requiredDefinitionReachability(reachability, definition.name)
                ),
            ),
        };
    }

    private async resolveDefinitionReachability(
        definition: ActiveWorkflowDefinition,
        acceptedInputs: WorkflowValue | undefined,
    ): Promise<WorkflowEngineDefinitionReachability> {
        try {
            return await resolveWorkflowGraphReachabilityAsync({
                graph: definition.compiledGraph,
                inputs: acceptedInputs,
            });
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${definition.name}" immutable reachability could not be resolved.`,
                error,
            );
        }
    }

    private async resolveContractClosure(
        catalogSnapshotId: string,
        definitions: readonly ActiveWorkflowDefinition[],
        additionalContracts: readonly Readonly<{
            contractId: string;
            schemaDigest: string;
            effectiveSchemaId: string;
            schema: Readonly<Record<string, unknown>>;
        }>[] = [],
    ): Promise<Readonly<Record<string, Readonly<Record<string, unknown>>>>> {
        const storedContracts = await this.catalog.getContractsFromSnapshot(catalogSnapshotId);
        const contractsById = new Map(storedContracts.map((contract) => [
            contract.contractId,
            contract,
        ]));
        for (const contract of additionalContracts) {
            const engineContract = workflowEngineContractArtifact(contract.contractId);
            if (engineContract !== null) {
                if (
                    engineContract.schemaDigest !== contract.schemaDigest
                    || engineContract.effectiveSchemaId !== contract.effectiveSchemaId
                    || stableJson(engineContract.jsonSchema) !== stableJson(contract.schema)
                ) {
                    throw new WorkflowEngineLaunchError(
                        'contract_unavailable',
                        `Dynamic engine contract "${contract.contractId}" does not match the `
                        + 'current immutable engine schema.',
                    );
                }
                continue;
            }
            const existing = contractsById.get(contract.contractId);
            if (existing !== undefined) {
                if (
                    existing.schemaDigest !== contract.schemaDigest
                    || existing.effectiveSchemaId !== contract.effectiveSchemaId
                    || stableJson(existing.schema) !== stableJson(contract.schema)
                ) {
                    throw new WorkflowEngineLaunchError(
                        'contract_unavailable',
                        `Dynamic contract "${contract.contractId}" conflicts with catalog `
                        + `snapshot "${catalogSnapshotId}".`,
                    );
                }
                continue;
            }
            contractsById.set(contract.contractId, {
                id: `dynamic-contract:${contract.schemaDigest}`,
                catalogSnapshotId,
                packageName: '@sprout/dynamic',
                packageVersion: '1',
                contractId: contract.contractId,
                sourcePath: `dynamic://${contract.contractId}`,
                schemaDigest: contract.schemaDigest,
                effectiveSchemaId: contract.effectiveSchemaId,
                schema: contract.schema,
                builtAt: new Date(0),
            });
        }
        const engineContracts = new Map<string, Readonly<Record<string, unknown>>>();
        for (const definition of definitions) {
            for (const contract of definitionEngineContracts(definition)) {
                if (contractsById.has(contract.contractId)) {
                    throw new WorkflowEngineLaunchError(
                        'contract_unavailable',
                        `Engine-owned contract "${contract.contractId}" collides with a package `
                        + `contract in catalog snapshot "${catalogSnapshotId}".`,
                    );
                }
                const existing = engineContracts.get(contract.contractId);
                if (
                    existing !== undefined
                    && stableJson(existing) !== stableJson(contract.jsonSchema)
                ) {
                    throw new WorkflowEngineLaunchError(
                        'contract_unavailable',
                        `Engine-owned contract "${contract.contractId}" has inconsistent `
                        + `immutable schemas in catalog snapshot "${catalogSnapshotId}".`,
                    );
                }
                engineContracts.set(contract.contractId, contract.jsonSchema);
            }
        }
        const pending = new Set<string>();
        const compiledContractIdentities = new Map<string, {
            schemaDigest: string;
            effectiveSchemaId: string;
        }>();
        const bindCompiledContract = (
            contract: WorkflowActionDescriptorContract,
        ) => {
            const existing = compiledContractIdentities.get(contract.contractId);
            if (
                existing !== undefined
                && (
                    existing.schemaDigest !== contract.schemaDigest
                    || existing.effectiveSchemaId !== contract.effectiveSchemaId
                )
            ) {
                throw new WorkflowEngineLaunchError(
                    'contract_unavailable',
                    `Contract "${contract.contractId}" has conflicting compiled `
                    + `identities in catalog snapshot "${catalogSnapshotId}".`,
                );
            }
            compiledContractIdentities.set(contract.contractId, {
                schemaDigest: contract.schemaDigest,
                effectiveSchemaId: contract.effectiveSchemaId,
            });
            pending.add(contract.contractId);
        };
        for (const definition of definitions) {
            pending.add(definition.compiledGraph.inputSchema);
            pending.add(definition.compiledGraph.outputSchema);
            for (const contract of definitionEngineContracts(definition)) {
                pending.add(contract.contractId);
            }
            for (const node of definition.compiledGraph.nodes) {
                if (
                    'outputSchema' in node.definition
                    && node.definition.outputSchema !== undefined
                ) {
                    pending.add(node.definition.outputSchema);
                }
                if (node.toolDescriptor === undefined) continue;
                bindCompiledContract(node.toolDescriptor.input);
                const inspection = compiledToolInspectionContract(node.toolDescriptor);
                if (inspection !== null) {
                    bindCompiledContract(inspection);
                }
                bindCompiledContract(node.toolDescriptor.output);
            }
        }
        for (const [contractId, identity] of compiledContractIdentities) {
            const stored = contractsById.get(contractId);
            const engineSchema = engineContracts.get(contractId);
            const schema = stored?.schema ?? engineSchema;
            if (
                schema === undefined
                || stableSha256(schema) !== identity.schemaDigest
                || (
                    stored !== undefined
                    && (
                        stored.schemaDigest !== identity.schemaDigest
                        || stored.effectiveSchemaId !== identity.effectiveSchemaId
                    )
                )
            ) {
                throw new WorkflowEngineLaunchError(
                    'contract_unavailable',
                    `Contract "${contractId}" does not match its exact compiled `
                    + `schema identity in catalog snapshot "${catalogSnapshotId}".`,
                );
            }
        }
        const closure = new Map<string, Readonly<Record<string, unknown>>>();
        while (pending.size > 0) {
            const contractId = [...pending].sort()[0];
            pending.delete(contractId);
            if (closure.has(contractId)) continue;
            const contract = contractsById.get(contractId);
            const engineContract = engineContracts.get(contractId);
            if (contract === undefined && engineContract === undefined) {
                throw new WorkflowEngineLaunchError(
                    'contract_unavailable',
                    `Contract "${contractId}" is unavailable in catalog snapshot `
                    + `"${catalogSnapshotId}".`,
                );
            }
            const schema = contract?.schema ?? engineContract;
            if (schema === undefined) {
                throw new WorkflowEngineLaunchError(
                    'contract_unavailable',
                    `Contract "${contractId}" has no immutable schema in catalog snapshot `
                    + `"${catalogSnapshotId}".`,
                );
            }
            closure.set(contractId, schema);
            for (const reference of collectExternalContractReferences({contractId, schema})) {
                if (!closure.has(reference)) pending.add(reference);
            }
        }
        return Object.fromEntries(
            [...closure.entries()].sort(([left], [right]) => left.localeCompare(right)),
        );
    }

    private async assertOwnerAccess(request: ParsedLaunchRequest): Promise<void> {
        const user = await this.users.findByUserId(request.userId);
        if (user === null || !user.active) {
            throw new WorkflowEngineLaunchError(
                'user_not_found',
                `Workflow launch user "${request.userId}" is not registered.`,
            );
        }
        if (request.destination !== null) {
            const externalUserId = await this.identities.findExternalIdForChannel(
                request.userId,
                request.destination.channel,
            );
            if (
                externalUserId === null
                || externalUserId !== request.destination.context.externalUserId
            ) {
                throw new WorkflowEngineLaunchError(
                    'invalid_request',
                    `Workflow launch destination does not match user "${request.userId}" `
                    + `${request.destination.channel} identity.`,
                );
            }
        }
        const teamId = request.teamId ?? null;
        if (teamId === null || user.role === 'admin') return;
        if (user.teamId === teamId) return;
        throw new WorkflowEngineLaunchError(
            'team_access_denied',
            `User "${request.userId}" is not a member of team "${teamId}".`,
        );
    }

    private assertWorkflowCapability(
        definition: ActiveWorkflowDefinition,
        teamId: string | null,
        root: boolean,
    ): void {
        if (definition.managedTeamId !== undefined && definition.managedTeamId !== teamId) {
            throw new WorkflowEngineLaunchError(
                'workflow_access_denied', 'Managed workflow belongs to a different team.',
            );
        }
        const decision = this.modulePolicies.checkAccess({
            moduleId: definition.packageName,
            kind: 'workflow',
            capability: definition.name,
            teamId,
        });
        if (decision.ok) return;
        if (root) {
            throw new WorkflowEngineLaunchError(
                'workflow_access_denied',
                decision.message,
            );
        }
        throw new WorkflowEngineLaunchError(
            'capability_denied',
            decision.message,
        );
    }

    private async validateInputs(
        definition: ActiveWorkflowDefinition,
        inputs: WorkflowValue,
        contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
        packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[],
        allowPackageFreeSnapshot = false,
        packageRuntimeBinding?: z.infer<
            typeof WorkflowEngineInputValidatorRuntimeBindingSchema
        >['packageRuntimeBinding'],
    ): Promise<WorkflowValue> {
        const zodContracts = await this.loadExactZodRegistry(
            {
                catalogSnapshotId: definition.catalogSnapshotId,
                packageModuleArtifacts,
                contracts,
                allowPackageFreeSnapshot,
            },
            `Workflow "${definition.name}" inputs`,
        );
        return this.validateSnapshotInputs(
            definition.name,
            definition.compiledGraph.inputSchema,
            definition.compiledGraph.inputValidator,
            inputs,
            contracts,
            zodContracts,
            packageRuntimeBinding,
        );
    }

    private async validateSnapshotInputs(
        workflowName: string,
        inputContractId: string,
        inputValidatorName: string | null | undefined,
        inputs: WorkflowValue,
        contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
        zodContracts: ZodContractRegistry,
        packageRuntimeBinding?: z.infer<
            typeof WorkflowEngineInputValidatorRuntimeBindingSchema
        >['packageRuntimeBinding'],
    ): Promise<WorkflowValue> {
        let validator: CompiledWorkflowJsonSchema;
        try {
            const bundledSchema = bundleContractSchema(
                inputContractId,
                contracts,
            );
            validator = compileWorkflowJsonSchema(bundledSchema);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `Workflow "${workflowName}" has an input schema that cannot be compiled.`,
                error,
            );
        }
        const parsed = validator.safeParse(inputs);
        if (!parsed.success) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${workflowName}" inputs are invalid: `
                + formatWorkflowJsonSchemaValidationError(parsed.error),
                parsed.error,
            );
        }
        const jsonValue = WorkflowValueSchema.safeParse(parsed.data);
        if (!jsonValue.success) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${workflowName}" input defaults produced a non-JSON value.`,
                jsonValue.error,
            );
        }
        const inputIdentity = this.resolveExactInputIdentity(
            workflowName,
            inputContractId,
            contracts,
        );
        const exactInput = this.parseExactInput(
            zodContracts,
            inputIdentity,
            jsonValue.data,
            `Workflow "${workflowName}" inputs`,
        );
        if (inputValidatorName === null || inputValidatorName === undefined) {
            return exactInput;
        }
        if (this.inputValidators === undefined) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${workflowName}" input validator `
                + `"${inputValidatorName}" is unavailable.`,
            );
        }
        let validatedInput: WorkflowValue;
        try {
            validatedInput = await this.inputValidators.validate(
                inputValidatorName,
                exactInput,
                packageRuntimeBinding,
            );
        } catch (error) {
            if (error instanceof WorkflowInputValidatorFailureError) {
                throw new WorkflowEngineLaunchError(
                    error.code,
                    error.message,
                    error,
                );
            }
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${workflowName}" input validator `
                + `"${inputValidatorName}" failed closed.`,
                error,
            );
        }
        return this.parseExactInput(
            zodContracts,
            inputIdentity,
            validatedInput,
            `Workflow "${workflowName}" input validator result`,
        );
    }

    private async loadExactZodRegistry(
        snapshot: Readonly<{
            catalogSnapshotId: string;
            packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
            contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
            allowPackageFreeSnapshot?: boolean;
        }>,
        label: string,
    ): Promise<ZodContractRegistry> {
        if (this.zodRuntime === undefined) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `${label} exact live Zod registry is unavailable.`,
            );
        }
        try {
            return await this.zodRuntime.forExecutableSnapshot(snapshot);
        } catch (error) {
            const detail = error instanceof WorkflowZodRuntimeRegistryError
                ? error.message
                : 'unexpected exact Zod registry failure';
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `${label} exact live Zod schemas are unavailable: ${detail}`,
                error,
            );
        }
    }

    private resolveExactInputIdentity(
        workflowName: string,
        inputContractId: string,
        contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
    ): Readonly<{contractId: string; schemaDigest: string}> {
        const schema = Object.prototype.hasOwnProperty.call(contracts, inputContractId)
            ? contracts[inputContractId]
            : undefined;
        if (schema === undefined) {
            throw new WorkflowEngineLaunchError(
                'input_schema_invalid',
                `Workflow "${workflowName}" exact input contract `
                + `"${inputContractId}" is unavailable.`,
            );
        }
        return {
            contractId: ContractIdSchema.parse(inputContractId),
            schemaDigest: stableSha256(schema),
        };
    }

    private parseExactInput(
        registry: ZodContractRegistry,
        identity: Readonly<{contractId: string; schemaDigest: string}>,
        value: unknown,
        label: string,
    ): WorkflowValue {
        try {
            return parseWorkflowZodContractValue(
                registry,
                identity,
                value,
                label,
            );
        } catch (error) {
            const detail = error instanceof WorkflowZodRuntimeRegistryError
                ? error.message
                : 'unexpected exact Zod validation failure';
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `${label} failed exact live Zod validation: ${detail}`,
                error,
            );
        }
    }

    private async resolveModelDecisions(
        request: ParsedLaunchRequest,
        definitions: readonly ActiveWorkflowDefinition[],
        reachability: WorkflowEngineReachabilityAttestation,
        constraints: WorkflowEngineLaunchConstraints = {},
    ): Promise<{
        decisions: WorkflowEngineModelDecision[];
        agentSnapshots: WorkflowEngineAgentSnapshot[];
    }> {
        const credentialCache = new Map<LlmProvider, Promise<ResolvedCredential | null>>();
        const decisions: WorkflowEngineModelDecision[] = [];
        const agentSnapshots = new Map<string, WorkflowEngineAgentSnapshot>();
        for (const definition of definitions) {
            const persistedBindings = this.indexPersistedAgentBindings(definition);
            const admittedNodes = admittedDefinitionNodes(definition, reachability);
            const communicationAgents = new Set(admittedNodes
                .filter((node) => (
                    'agent' in node.definition
                    && node.definition.rooms !== undefined
                ))
                .map((node) => (
                    'agent' in node.definition ? node.definition.agent : ''
                )));
            const readOnlyAgents = resolveReadOnlyToolModeAgents(admittedNodes);
            for (const node of admittedNodes) {
                if (!('agent' in node.definition)) continue;
                const communicationEnabled = node.definition.rooms !== undefined;
                const agent = this.resolveDefinitionAgent(
                    definition,
                    node.definition.agent,
                );
                const agentSnapshot = this.snapshotAgentCapabilities(
                    definition.name,
                    agent,
                    request.teamId ?? null,
                    communicationAgents.has(agent.name),
                    readOnlyAgents.has(agent.name),
                );
                const agentKey = workflowAgentKey(definition.name, agent.name);
                const existingAgentSnapshot = agentSnapshots.get(agentKey);
                if (existingAgentSnapshot !== undefined
                    && existingAgentSnapshot.configDigest !== agentSnapshot.configDigest) {
                    throw new WorkflowEngineLaunchError(
                        'agent_not_found',
                        `Agent "${definition.name}.${agent.name}" changed while workflow `
                        + 'admission was in progress.',
                    );
                }
                agentSnapshots.set(agentKey, agentSnapshot);
                const binding = persistedBindings.get(node.id);
                if (
                    binding === undefined
                    || binding.agentName !== agent.name
                    || binding.agentConfigDigest !== agentSnapshot.configDigest
                ) {
                    throw new WorkflowEngineLaunchError(
                        'llm_selection_unresolvable',
                        `Workflow "${definition.name}" step "${node.id}" immutable agent `
                        + `binding no longer matches agent "${agent.name}".`,
                    );
                }
                const candidates = constraints.requiredModelProvider === undefined
                    ? binding.candidates
                    : binding.candidates.filter(
                        (candidate) => candidate.provider === constraints.requiredModelProvider,
                    );
                let chosen: {
                    candidate: WorkflowLlmCandidate;
                    credential: ResolvedCredential;
                } | null = null;
                for (const candidate of candidates) {
                    const provider = candidate.provider;
                    const credentialPromise = credentialCache.get(provider)
                        ?? this.credentials.getCredentialForUser(
                            provider,
                            request.userId,
                        );
                    credentialCache.set(provider, credentialPromise);
                    const credential = await credentialPromise;
                    if (credential !== null) {
                        chosen = {candidate, credential};
                        break;
                    }
                }
                if (chosen === null) {
                    const candidateNames = candidates
                        .map((candidate) => `${candidate.provider}/${candidate.model}`)
                        .join(', ');
                    throw new WorkflowEngineLaunchError(
                        'llm_credentials_unavailable',
                        `No permitted LLM credential is available for workflow `
                        + `"${definition.name}" step "${node.id}" candidates: ${candidateNames}`,
                    );
                }
                const runtimeMode = resolveRuntimeMode({
                    agentName: agent.name,
                    configuredMode: agent.runtime.mode,
                    explicitMode: constraints.requiredRuntimeMode,
                });
                if (node.definition.mounts !== undefined && (
                    agent.runtime.mode !== 'agent'
                    || runtimeMode !== 'agent'
                )) {
                    throw new WorkflowEngineLaunchError(
                        'llm_mode_unsupported',
                        `Workflow "${definition.name}" step "${node.id}" dynamic mounts require `
                        + `managed agent "${agent.name}".`,
                    );
                }
                const decision = WorkflowEngineModelDecisionSchema.parse({
                    workflowName: definition.name,
                    stepId: node.id,
                    agentName: agent.name,
                    agentConfigDigest: agentSnapshot.configDigest,
                    toolCapabilityDigest: agentSnapshot.toolCapabilityDigest,
                    allowedToolNames: agentSnapshot.tools
                        .filter(({name}) => (
                            !isWorkflowCommunicationTool(name)
                            || communicationEnabled
                        ))
                        .map(({name}) => name),
                    integrationBindingRefs: [],
                    provider: chosen.candidate.provider,
                    model: chosen.candidate.model,
                    runtimeMode,
                    reasoningEffort: 'reasoningEffort' in chosen.candidate
                        ? chosen.candidate.reasoningEffort ?? null
                        : null,
                    parameters: chosen.candidate.parameters ?? null,
                    independenceGroupId: chosen.candidate.independenceGroupId ?? null,
                    credential: {
                        ownerUserId: chosen.credential.ownerUserId,
                        source: chosen.credential.source,
                    },
                });
                try {
                    assertWorkflowLlmDecisionSupportsMode(
                        WorkflowLlmExecutionDecisionSchema.parse({
                            workflowName: decision.workflowName,
                            stepId: decision.stepId,
                            agentName: decision.agentName,
                            provider: decision.provider,
                            model: decision.model,
                            reasoningEffort: decision.reasoningEffort,
                            parameters: decision.parameters,
                            independenceGroupId: decision.independenceGroupId,
                            credential: decision.credential,
                        }),
                        runtimeMode,
                    );
                } catch (error) {
                    if (error instanceof WorkflowEngineLaunchError) throw error;
                    throw new WorkflowEngineLaunchError(
                        'llm_mode_unsupported',
                        `Workflow "${definition.name}" step "${node.id}" model decision `
                        + `cannot execute in runtime mode "${runtimeMode}".`,
                        error,
                    );
                }
                decisions.push(decision);
            }
        }
        return {
            decisions,
            agentSnapshots: [...agentSnapshots.values()].sort((left, right) =>
                workflowAgentKey(left.workflowName, left.name).localeCompare(
                    workflowAgentKey(right.workflowName, right.name),
                )
            ),
        };
    }

    private indexPersistedAgentBindings(
        definition: ActiveWorkflowDefinition,
    ): ReadonlyMap<string, WorkflowAgentLlmBinding> {
        const parsedBindings = z.array(WorkflowAgentLlmBindingSchema).safeParse(
            definition.agentBindings,
        );
        if (!parsedBindings.success) {
            throw new WorkflowEngineLaunchError(
                'llm_selection_unresolvable',
                `Workflow "${definition.name}" immutable agent bindings are invalid.`,
                parsedBindings.error,
            );
        }
        if (definition.agentBindingsDigest !== stableSha256(parsedBindings.data)) {
            throw new WorkflowEngineLaunchError(
                'llm_selection_unresolvable',
                `Workflow "${definition.name}" immutable agent binding digest is invalid.`,
            );
        }
        const agentNodes = definition.compiledGraph.nodes.filter((node) =>
            'agent' in node.definition
        );
        if (parsedBindings.data.length !== agentNodes.length) {
            throw new WorkflowEngineLaunchError(
                'llm_selection_unresolvable',
                `Workflow "${definition.name}" immutable agent binding count does not match `
                + 'its compiled graph.',
            );
        }
        const bindings = new Map<string, WorkflowAgentLlmBinding>();
        for (const binding of parsedBindings.data) {
            const node = agentNodes.find((candidate) => candidate.id === binding.stepId);
            if (
                node === undefined
                || !('agent' in node.definition)
                || node.definition.agent !== binding.agentName
                || bindings.has(binding.stepId)
            ) {
                throw new WorkflowEngineLaunchError(
                    'llm_selection_unresolvable',
                    `Workflow "${definition.name}" has an agent binding that does not match `
                    + `compiled step "${binding.stepId}".`,
                );
            }
            bindings.set(binding.stepId, binding);
        }
        for (const node of agentNodes) {
            if (bindings.has(node.id)) continue;
            throw new WorkflowEngineLaunchError(
                'llm_selection_unresolvable',
                `Workflow "${definition.name}" step "${node.id}" has no immutable agent binding.`,
            );
        }
        return bindings;
    }

    private resolveDefinitionAgent(
        definition: ActiveWorkflowDefinition,
        agentName: string,
    ): AgentConfig {
        const parsedAgents = z.array(WorkflowCatalogAgentConfigSchema).safeParse(
            definition.agents,
        );
        if (!parsedAgents.success) {
            throw new WorkflowEngineLaunchError(
                'agent_not_found',
                `Workflow "${definition.name}" immutable agent definitions are invalid.`,
                parsedAgents.error,
            );
        }
        if (definition.agentsDigest !== stableSha256(parsedAgents.data)) {
            throw new WorkflowEngineLaunchError(
                'agent_not_found',
                `Workflow "${definition.name}" immutable agent definition digest is invalid.`,
            );
        }
        const matches = parsedAgents.data.filter((agent) => agent.name === agentName);
        if (matches.length !== 1) {
            throw new WorkflowEngineLaunchError(
                'agent_not_found',
                `Workflow "${definition.name}" requires exactly one immutable definition for `
                + `agent "${agentName}", found ${matches.length}.`,
            );
        }
        const [agent] = matches;
        return agent;
    }

    private snapshotAgentCapabilities(
        workflowName: string,
        agent: AgentConfig,
        teamId: string | null,
        communicationEnabled: boolean,
        readOnlyToolMode: boolean,
    ): WorkflowEngineAgentSnapshot {
        const toolSnapshots: z.infer<typeof WorkflowEngineToolCapabilitySnapshotSchema>[] = [];
        const configuredToolNames = agentToolNames(agent.tools);
        const configuredCommunicationTool = configuredToolNames.find(
            isWorkflowCommunicationTool,
        );
        if (configuredCommunicationTool !== undefined) {
            throw new WorkflowEngineLaunchError(
                'agent_tool_unsafe',
                `Agent "${agent.name}" cannot declare engine-owned communication tool `
                + `"${configuredCommunicationTool}"; grant it through workflow DSL communication.`,
            );
        }
        const toolNames = new Set(configuredToolNames);
        if (communicationEnabled) {
            for (const toolName of WORKFLOW_COMMUNICATION_TOOL_NAMES) {
                toolNames.add(toolName);
            }
        }
        for (const toolName of toolNames) {
            const tool = this.tools.byName(toolName);
            const readOnlyHint = tool?.annotations?.readOnlyHint;
            const activePackageBinding = this.tools.activePackageBinding(toolName) ?? null;
            const workflowCommunicationTool = communicationEnabled
                && isWorkflowCommunicationTool(toolName);
            const readOnlyModeGrant = readOnlyToolMode && isReadOnlyModeTool(toolName);
            if (
                tool === undefined
                || (readOnlyHint !== true && readOnlyHint !== false)
                || (
                    !readOnlyHint
                    && !workflowCommunicationTool
                    && !readOnlyModeGrant
                    && (
                        activePackageBinding === null
                        || stableJson(tool.packageRuntime?.toolBinding)
                            !== stableJson(activePackageBinding)
                    )
                )
            ) {
                throw new WorkflowEngineLaunchError(
                    'agent_tool_unsafe',
                    `Agent "${agent.name}" tool "${toolName}" is unknown or has no exact `
                    + 'read-only/package-mutation Tool capability binding.',
                );
            }
            this.assertModuleAccess({
                moduleId: tool.module?.moduleId ?? moduleId(toolName),
                kind: 'tool',
                capability: toolName,
                teamId,
            });
            let inputSchemaDigest: string;
            try {
                inputSchemaDigest = stableSha256(z.toJSONSchema(tool.parameters, {
                    target: 'draft-2020-12',
                    io: 'input',
                }));
            } catch (error) {
                throw new WorkflowEngineLaunchError(
                    'agent_tool_unsafe',
                    `Agent "${agent.name}" tool "${toolName}" input contract cannot be `
                    + 'snapshotted exactly.',
                    error,
                );
            }
            const capability = {
                name: toolName,
                readOnlyHint,
                ...(workflowCommunicationTool ? {workflowCommunication: true as const} : {}),
                requiredIntegration: tool.requiredIntegration ?? null,
                requiredIntegrations: [...(tool.requiredIntegrations ?? [])].sort(),
                moduleId: tool.module?.moduleId ?? moduleId(toolName),
                inputSchemaDigest,
                packageRuntimeBinding: activePackageBinding,
            };
            toolSnapshots.push(WorkflowEngineToolCapabilitySnapshotSchema.parse({
                ...capability,
                capabilityDigest: stableSha256(capability),
            }));
        }
        toolSnapshots.sort((left, right) => left.name.localeCompare(right.name));
        let immutableAgentConfig: z.output<typeof WorkflowCatalogAgentConfigSchema>;
        try {
            immutableAgentConfig = WorkflowCatalogAgentConfigSchema.parse(agent);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'agent_not_found',
                `Agent "${agent.name}" immutable configuration is invalid.`,
                error,
            );
        }
        const config = WorkflowValueSchema.parse(
            JSON.parse(stableJson(immutableAgentConfig)) as unknown,
        );
        if (typeof config !== 'object' || config === null || Array.isArray(config)) {
            throw new WorkflowEngineLaunchError(
                'agent_not_found',
                `Agent "${agent.name}" config is not a JSON object.`,
            );
        }
        return WorkflowEngineAgentSnapshotSchema.parse({
            workflowName,
            name: agent.name,
            config,
            configDigest: stableSha256(config),
            requiredIntegrations: [...agent.requiredIntegrations].sort(),
            tools: toolSnapshots,
            toolCapabilityDigest: stableSha256(toolSnapshots),
        });
    }

    private async resolveIntegrationBindings(
        request: ParsedLaunchRequest,
        rootDefinition: ActiveWorkflowDefinition,
    ): Promise<WorkflowEngineIntegrationCredentialBinding[]> {
        const exactSelections = request.integrationConnections ?? {};
        const aliases = Object.entries(rootDefinition.compiledGraph.integrations)
            .map(([workflowAlias, provider]) => ({
                workflowAlias,
                provider: IntegrationProviderIdSchema.parse(provider),
            }))
            .sort((left, right) => left.workflowAlias.localeCompare(right.workflowAlias));
        const aliasesByProvider = new Map<IntegrationProviderId, string[]>();
        for (const {workflowAlias, provider} of aliases) {
            const providerAliases = aliasesByProvider.get(provider) ?? [];
            providerAliases.push(workflowAlias);
            aliasesByProvider.set(provider, providerAliases);
        }
        const unknownAliases = Object.keys(exactSelections)
            .filter((alias) => !aliases.some(({workflowAlias}) => workflowAlias === alias))
            .sort();
        if (unknownAliases.length > 0) {
            // The selection is keyed by workflow alias, not by provider, so a
            // caller that guessed the provider name cannot recover without being
            // told what this workflow actually declares.
            const declared = aliases
                .map(({workflowAlias, provider}) => `${workflowAlias} (${provider})`)
                .join(', ');
            throw new WorkflowEngineLaunchError(
                'invalid_request',
                `Exact integration connection selection has unknown workflow aliases: `
                + `${unknownAliases.join(', ')}. `
                + (declared.length === 0
                    ? 'This workflow declares no integration aliases.'
                    : `Declared aliases: ${declared}.`),
            );
        }
        const resolved: WorkflowEngineIntegrationCredentialBinding[] = [];
        for (const {workflowAlias, provider} of aliases) {
            let credential: ResolvedIntegrationCredentialBinding | null;
            const hasExactSelection = Object.prototype.hasOwnProperty.call(
                exactSelections,
                workflowAlias,
            );
            if (!hasExactSelection && (aliasesByProvider.get(provider)?.length ?? 0) > 1) {
                throw new WorkflowEngineLaunchError(
                    'invalid_request',
                    `Workflow "${rootDefinition.name}" declares multiple "${provider}" aliases; `
                    + `select a connection explicitly for alias "${workflowAlias}".`,
                );
            }
            try {
                if (hasExactSelection) {
                    credential = await this.integrationCredentials
                        .resolveCredentialBindingByRef(
                            request.userId,
                            provider,
                            exactSelections[workflowAlias],
                            rootDefinition.name,
                        );
                } else {
                    credential = await this.integrationCredentials.resolveCredentialBinding(
                        request.userId,
                        provider,
                        {},
                        rootDefinition.name,
                    );
                }
            } catch (error) {
                if (hasExactSelection) {
                    throw new WorkflowEngineLaunchError(
                        'integration_credentials_unavailable',
                        `Integration credential for workflow alias "${workflowAlias}" `
                        + `(${provider}) is unavailable for workflow "${rootDefinition.name}".`,
                        error,
                    );
                }
                throw new WorkflowEngineLaunchError(
                    'integration_credentials_unavailable',
                    `Integration credential for workflow alias "${workflowAlias}" `
                    + `(${provider}) is not permitted for workflow `
                    + `"${rootDefinition.name}": `
                    + (error instanceof Error ? error.message : String(error)),
                    error,
                );
            }
            if (credential === null) {
                throw new WorkflowEngineLaunchError(
                    'integration_credentials_unavailable',
                `Integration credential for workflow alias "${workflowAlias}" `
                    + `(${provider}) is unavailable for workflow "${rootDefinition.name}".`,
                );
            }
            this.assertIntegrationCapability(
                provider,
                credential.audit,
                credential.packageBinding.packageName,
                request.teamId ?? null,
            );
            const identity = {
                workflowAlias,
                provider,
                connectionId: credential.connectionId,
                connectionReference: credential.connectionReference,
                packageBinding: credential.packageBinding,
                credentialOwnerUserId: credential.credentialOwnerUserId,
                credentialRevision: credential.credentialRevision,
                credentialDigest: credential.credentialDigest,
                authType: credential.authType,
                accountId: credential.accountId,
                scopes: credential.scopes,
                audit: credential.audit,
            };
            resolved.push(WorkflowEngineIntegrationCredentialBindingSchema.parse({
                ...identity,
                bindingRef: workflowIntegrationBindingRef(identity),
            }));
        }
        return resolved;
    }

    private bindModelDecisionIntegrations(
        decisions: readonly WorkflowEngineModelDecision[],
        agentSnapshots: readonly WorkflowEngineAgentSnapshot[],
        definitions: readonly ActiveWorkflowDefinition[],
        integrations: readonly WorkflowEngineIntegrationCredentialBinding[],
        integrationAliasRouting: ReadonlyMap<string, Readonly<Record<string, string>>>,
    ): WorkflowEngineModelDecision[] {
        const snapshots = new Map(agentSnapshots.map((snapshot) => [
            workflowAgentKey(snapshot.workflowName, snapshot.name),
            snapshot,
        ]));
        const definitionsByName = new Map(definitions.map((definition) => [
            definition.name,
            definition,
        ]));
        const bindings = new Map(integrations.map((binding) => [
            binding.workflowAlias ?? binding.provider,
            binding.bindingRef,
        ]));
        return decisions.map((decision) => {
            const snapshot = snapshots.get(workflowAgentKey(
                decision.workflowName,
                decision.agentName,
            ));
            if (snapshot === undefined
                || snapshot.configDigest !== decision.agentConfigDigest
                || snapshot.toolCapabilityDigest !== decision.toolCapabilityDigest) {
                throw new WorkflowEngineLaunchError(
                    'agent_not_found',
                    `Agent capability snapshot for "${decision.workflowName}.${decision.stepId}" `
                    + 'changed during admission.',
                );
            }
            const providers = new Set(snapshot.requiredIntegrations);
            for (const tool of snapshot.tools) {
                if (tool.requiredIntegration !== null) {
                    providers.add(tool.requiredIntegration);
                }
                for (const provider of tool.requiredIntegrations) {
                    providers.add(provider);
                }
            }
            const definition = definitionsByName.get(decision.workflowName);
            const node = definition?.compiledGraph.nodes.find(({id}) => id === decision.stepId);
            if (definition === undefined || node === undefined || !('agent' in node.definition)) {
                throw new WorkflowEngineLaunchError(
                    'agent_not_found',
                    `Agent step "${decision.workflowName}.${decision.stepId}" changed during admission.`,
                );
            }
            const mappings = workflowStepIntegrationAliases(
                node.definition,
                requiredWorkflowIntegrationAliasRouting(
                    integrationAliasRouting,
                    definition.name,
                ),
            );
            const integrationBindingRefs = [...providers].sort().map((provider) => {
                const workflowAlias = integrationAliasValue(mappings, provider);
                const bindingRef = workflowAlias === undefined ? undefined : bindings.get(workflowAlias);
                if (bindingRef === undefined) {
                    throw new WorkflowEngineLaunchError(
                        'integration_credentials_unavailable',
                        `Agent step "${decision.workflowName}.${decision.stepId}" has no exact `
                        + `binding for integration "${provider}".`,
                    );
                }
                return bindingRef;
            });
            return WorkflowEngineModelDecisionSchema.parse({
                ...decision,
                integrationBindingRefs,
            });
        });
    }

    private resolveActionBindings(
        definitions: readonly ActiveWorkflowDefinition[],
        reachability: WorkflowEngineReachabilityAttestation,
        integrations: readonly WorkflowEngineIntegrationCredentialBinding[],
        integrationAliasRouting: ReadonlyMap<string, Readonly<Record<string, string>>>,
    ): WorkflowEngineActionAdmissionBinding[] {
        const bindings = new Map(integrations.map((binding) => [
            binding.workflowAlias ?? binding.provider,
            binding.bindingRef,
        ]));
        /**
         * A request-selected binding is by definition not one the step's own
         * integrations resolve — a provider-neutral engine Tool declares none and
         * takes the connection from its request instead. The selectable set is
         * therefore every connection this launch admitted, so admission still
         * fences the run against connections it never resolved.
         */
        const admittedBindingRefs = [...new Set(
            integrations.map(({bindingRef}) => bindingRef),
        )].sort();
        const result: WorkflowEngineActionAdmissionBinding[] = [];
        for (const definition of definitions) {
            for (const node of admittedDefinitionNodes(definition, reachability)) {
                const toolDescriptor = node.toolDescriptor;
                if (toolDescriptor?.effect !== 'mutation') continue;
                const mutation = requireCompiledMutationDefinition(
                    definition.name,
                    node,
                );
                const admission = this.actionAdapterAdmission(toolDescriptor.toolId);
                this.assertMutationToolAdmission(
                    definition.name,
                    node.id,
                    toolDescriptor,
                    mutation,
                    admission,
                );
                const mappings = workflowStepIntegrationAliases(
                    node.definition,
                    requiredWorkflowIntegrationAliasRouting(
                        integrationAliasRouting,
                        definition.name,
                    ),
                );
                const bindingRefs = [...new Set(toolDescriptor.integrationIds)]
                    .sort()
                    .map((provider) => {
                        const workflowAlias = integrationAliasValue(mappings, provider);
                        const bindingRef = workflowAlias === undefined
                            ? undefined
                            : bindings.get(workflowAlias);
                        if (bindingRef === undefined) {
                            throw new WorkflowEngineLaunchError(
                                'integration_credentials_unavailable',
                                `Action "${definition.name}.${node.id}.${mutation.actionId}" has no `
                                + `exact binding for integration "${provider}".`,
                            );
                        }
                        return bindingRef;
                    });
                result.push(WorkflowEngineActionAdmissionBindingSchema.parse({
                    workflowName: definition.name,
                    stepId: node.id,
                    actionId: mutation.actionId,
                    operation: toolDescriptor.toolId,
                    capabilityDigest: admission.capabilityDigest,
                    requiredApproval: admission.requiredApproval,
                    requestBindingRef: admission.requestBindingRef,
                    ...(admission.engineDescriptor === undefined
                        ? {}
                        : {engineDescriptor: admission.engineDescriptor}),
                    ...(admission.hostToolBinding === undefined
                        ? {}
                        : {hostToolBinding: admission.hostToolBinding}),
                    ...(admission.packageRuntimeBinding === undefined
                        ? {}
                        : {
                            packageRuntimeBinding:
                                admission.packageRuntimeBinding,
                        }),
                    bindingRefs,
                    selectableBindingRefs: admission.requestBindingRef === null
                        ? []
                        : admittedBindingRefs,
                }));
            }
        }
        return result.sort((left, right) =>
            left.workflowName.localeCompare(right.workflowName)
            || left.stepId.localeCompare(right.stepId)
            || left.actionId.localeCompare(right.actionId)
        );
    }

    private resolveInputValidatorBindings(
        definitions: readonly ActiveWorkflowDefinition[],
    ): z.infer<typeof WorkflowEngineInputValidatorRuntimeBindingSchema>[] {
        const result: z.infer<typeof WorkflowEngineInputValidatorRuntimeBindingSchema>[] = [];
        for (const definition of definitions) {
            const validatorName = definition.compiledGraph.inputValidator;
            if (validatorName === null) continue;
            if (this.inputValidators === undefined) {
                throw new WorkflowEngineLaunchError(
                    'admission_failed',
                    `Input validator "${definition.name}.${validatorName}" has no runtime `
                    + 'registry for an immutable binding.',
                );
            }
            const binding = this.inputValidators.packageBinding(validatorName);
            if (binding === undefined) continue;
            result.push(WorkflowEngineInputValidatorRuntimeBindingSchema.parse({
                workflowName: definition.name,
                validatorName,
                packageRuntimeBinding: binding,
            }));
        }
        return result.sort((left, right) =>
            left.workflowName.localeCompare(right.workflowName)
            || left.validatorName.localeCompare(right.validatorName)
        );
    }

    private async resolveQuestionResponderBindings(
        request: ParsedLaunchRequest,
        definitions: readonly ActiveWorkflowDefinition[],
        reachability: WorkflowEngineReachabilityAttestation,
        acceptedInputs:
            | {available: true; value: WorkflowValue}
            | {available: false},
    ): Promise<WorkflowEngineQuestionResponderSetBinding[]> {
        const questionNodes = definitions.flatMap((definition) =>
            admittedDefinitionNodes(definition, reachability).flatMap((node) =>
                'questionSet' in node.definition
                    ? [{definition, node}]
                    : []
            )
        );
        if (questionNodes.length === 0) return [];
        if (!acceptedInputs.available) return [];
        const destination = request.destination;
        if (destination === null) {
            throw new WorkflowEngineLaunchError(
                'question_delivery_unavailable',
                `Workflow "${request.workflowName}" contains questions but has no exact `
                + 'channel delivery destination.',
            );
        }
        const bindings: WorkflowEngineQuestionResponderSetBinding[] = [];
        for (const {definition, node} of questionNodes) {
            if (!('questionSet' in node.definition)) continue;
            let responderUserIds: string[];
            const configuredResponders = node.definition.questionSet.responders;
            if (typeof configuredResponders === 'string') {
                if (definition.name !== request.workflowName) {
                    throw new WorkflowEngineLaunchError(
                        'question_responder_denied',
                        `Question responder expressions are only available to the root workflow `
                        + `during input admission; "${definition.name}.${node.id}" is not eligible.`,
                    );
                }
                try {
                    responderUserIds = z.array(
                        WorkflowQuestionResponderUserIdSchema,
                    ).min(1).max(50).parse(await evaluateWorkflowExpressionAsync(
                        configuredResponders,
                        {inputs: acceptedInputs.value},
                    ));
                } catch (error) {
                    throw new WorkflowEngineLaunchError(
                        'question_responder_denied',
                        `Question responders for "${definition.name}.${node.id}" did not resolve `
                        + 'to a bounded canonical user-id array.',
                        error,
                    );
                }
                if (new Set(responderUserIds).size !== responderUserIds.length) {
                    throw new WorkflowEngineLaunchError(
                        'question_responder_denied',
                        `Question responders for "${definition.name}.${node.id}" contain `
                        + 'duplicates.',
                    );
                }
                const quorum = node.definition.questionSet.quorum;
                if (quorum !== undefined && quorum > responderUserIds.length) {
                    throw new WorkflowEngineLaunchError(
                        'question_responder_denied',
                        `Question quorum for "${definition.name}.${node.id}" exceeds the `
                        + 'resolved responder count.',
                    );
                }
            } else {
                responderUserIds = configuredResponders ?? [request.userId];
            }
            const responders: z.infer<
                typeof WorkflowEngineQuestionResponderBindingSchema
            >[] = [];
            for (const responderUserId of responderUserIds) {
                const user = await this.users.findByUserId(responderUserId);
                const allowed = user !== null && (
                    request.teamId === undefined
                    || request.teamId === null
                        ? responderUserId === request.userId
                        : user.role === 'admin'
                            || user.teamId.trim().toLowerCase()
                                === request.teamId.trim().toLowerCase()
                );
                if (!allowed) {
                    throw new WorkflowEngineLaunchError(
                        'question_responder_denied',
                        `Question responder "${responderUserId}" is not authorized for `
                        + `workflow "${definition.name}" step "${node.id}".`,
                    );
                }
                if (
                    destination.context.isDirectMessage
                    && responderUserId !== request.userId
                ) {
                    throw new WorkflowEngineLaunchError(
                        'question_delivery_unavailable',
                        `Question responder "${responderUserId}" cannot reuse the requester's `
                        + 'direct-message destination.',
                    );
                }
                const externalUserId = await this.identities.findExternalIdForChannel(
                    responderUserId,
                    destination.channel,
                );
                if (externalUserId === null
                    || (responderUserId === request.userId
                        && externalUserId !== destination.context.externalUserId)) {
                    throw new WorkflowEngineLaunchError(
                        'question_delivery_unavailable',
                        `Question responder "${responderUserId}" has no matching `
                        + `${destination.channel} identity.`,
                    );
                }
                responders.push(WorkflowEngineQuestionResponderBindingSchema.parse({
                    userId: responderUserId,
                    destination: {
                        channel: destination.channel,
                        context: {
                            ...destination.context,
                            userId: responderUserId,
                            externalUserId,
                        },
                    },
                }));
            }
            bindings.push(WorkflowEngineQuestionResponderSetBindingSchema.parse({
                workflowName: definition.name,
                stepId: node.id,
                responders,
            }));
        }
        return bindings.sort((left, right) =>
            left.workflowName.localeCompare(right.workflowName)
            || left.stepId.localeCompare(right.stepId)
        );
    }

    private assertMutationToolAdmission(
        workflowName: string,
        stepId: string,
        descriptor: CompiledWorkflowToolDescriptor,
        mutation: WorkflowEngineCompiledMutationDefinition,
        admission: z.infer<typeof WorkflowActionAdapterAdmissionSchema>,
    ): void {
        const engineDescriptor = admission.engineDescriptor;
        const hostToolBinding = admission.hostToolBinding;
        const packageBinding = admission.packageRuntimeBinding;
        const compiledPackageBinding = descriptor.packageRuntimeBinding;
        const compiledInspection = compiledToolInspectionContract(descriptor);
        const requiredApproval = descriptor.requiredApproval;
        const exactAuthorityCount = Number(
            hostToolBinding !== undefined || engineDescriptor !== undefined,
        )
            + Number(packageBinding !== undefined);
        const engineMatches = engineDescriptor !== undefined
            && compiledPackageBinding === null
            && compiledInspection === null
            && engineDescriptor.operation === descriptor.toolId
            && (
                hostToolBinding !== undefined
                || engineDescriptor.descriptorDigest === descriptor.descriptorDigest
            )
            && engineDescriptor.requiredApproval === requiredApproval
            && engineDescriptor.requestContractId === descriptor.input.contractId
            && engineDescriptor.requestSchemaDigest === descriptor.input.schemaDigest
            && engineDescriptor.resultContractId === descriptor.output.contractId
            && engineDescriptor.resultSchemaDigest === descriptor.output.schemaDigest;
        const hostToolMatches = hostToolBinding !== undefined
            && compiledPackageBinding === null
            && compiledInspection === null
            && hostToolBinding.id === descriptor.toolId
            && hostToolBinding.descriptorDigest === descriptor.descriptorDigest
            && admission.capabilityDigest === descriptor.descriptorDigest
            && admission.requiredApproval === requiredApproval;
        const packageMatches = packageBinding !== undefined
            && compiledPackageBinding !== null
            && packageBinding.id === descriptor.toolId
            && packageBinding.descriptorDigest === descriptor.descriptorDigest
            && admission.requiredApproval === requiredApproval
            && stableJson(packageBinding) === stableJson(compiledPackageBinding)
            && admission.capabilityDigest === packageBinding.descriptorDigest;
        if (
            descriptor.effect !== 'mutation'
            || requiredApproval === null
            || exactAuthorityCount !== 1
            || (engineDescriptor !== undefined && !engineMatches)
            || (hostToolBinding !== undefined && !hostToolMatches)
            || (packageBinding !== undefined && !packageMatches)
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Action "${workflowName}.${stepId}.${mutation.actionId}" runtime admission `
                + 'does not match its exact compiled descriptor and schema identities.',
            );
        }
    }

    private actionAdapterAdmission(
        operation: string,
    ): z.infer<typeof WorkflowActionAdapterAdmissionSchema> {
        try {
            return WorkflowActionAdapterAdmissionSchema.parse(
                this.actionAdapters.getAdmission(operation),
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'action_adapter_not_found',
                `Workflow action operation "${operation}" has no immutable admission metadata.`,
                error,
            );
        }
    }

    private assertCompiledToolAdmission(
        workflowName: string,
        stepId: string,
        descriptor: CompiledWorkflowToolDescriptor,
    ): void {
        if (
            !descriptor.surfaces.includes('workflow')
            || descriptor.toolId.trim().length === 0
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Workflow Tool "${workflowName}.${stepId}" has an invalid workflow surface.`,
            );
        }
        const binding = descriptor.packageRuntimeBinding;
        if (binding === null) {
            const canonical = resolveWorkflowEngineToolCompilationDescriptor(
                descriptor.toolId,
                workflowName,
            );
            const definition = this.tools.byName(descriptor.toolId);
            if (
                canonical === undefined
                || definition === undefined
                || definition.effect !== descriptor.effect
                || definition.idempotent !== descriptor.idempotent
                || definition.inputContractId !== descriptor.input.contractId
                || definition.outputContractId !== descriptor.output.contractId
                || definition.surfaces?.includes('workflow') !== true
                || (definition.approvalFloor ?? null) !== descriptor.requiredApproval
                || stableJson(canonical) !== stableJson({
                    effect: descriptor.effect,
                    idempotent: descriptor.idempotent,
                    surfaces: descriptor.surfaces,
                    integrationIds: descriptor.integrationIds,
                    descriptorDigest: descriptor.descriptorDigest,
                    requiredApproval: descriptor.requiredApproval,
                    packageRuntimeBinding: null,
                    input: descriptor.input,
                    inspection: compiledToolInspectionContract(descriptor),
                    output: descriptor.output,
                })
            ) {
                throw new WorkflowEngineLaunchError(
                    'tool_not_found',
                    `Workflow Tool "${workflowName}.${stepId}.${descriptor.toolId}" no longer `
                    + 'matches its canonical host descriptor.',
                );
            }
            assertToolVisibleToWorkflow(definition.visibility, workflowName, descriptor.toolId);
            return;
        }
        const packageRuntime = this.requirePackageRuntime();
        const resolved = packageRuntime.resolveExact(binding);
        if (resolved.descriptor.kind !== 'tool') {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Workflow Tool "${workflowName}.${stepId}.${descriptor.toolId}" resolved `
                + 'to a non-Tool package descriptor.',
            );
        }
        const loaded = resolved as LoadedPackageDescriptor<SproutTool>;
        if (
            loaded.descriptor.id !== descriptor.toolId
            || loaded.descriptor.effect !== descriptor.effect
            || loaded.descriptor.idempotent !== descriptor.idempotent
            || packageToolRequiredApproval(loaded.descriptor) !== descriptor.requiredApproval
            || stableJson([...loaded.descriptor.surfaces]) !== stableJson(descriptor.surfaces)
            || stableJson(packageDescriptorIntegrationIds(
                packageRuntime.resolveExactModule(binding),
                loaded.descriptor,
            )) !== stableJson(descriptor.integrationIds)
            || !samePackageSchemaIdentity(
                requirePackageToolSchema(loaded, 'input'),
                descriptor.input,
            )
            || !samePackageSchemaIdentity(
                requirePackageToolSchema(loaded, 'output'),
                descriptor.output,
            )
        ) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                `Workflow Tool "${workflowName}.${stepId}.${descriptor.toolId}" no longer `
                + 'matches its exact package artifact.',
            );
        }
        assertToolVisibleToWorkflow(
            loaded.descriptor.visibility,
            workflowName,
            descriptor.toolId,
        );
    }

    private assertIntegrationCapability(
        provider: IntegrationProviderId,
        audit: CredentialAuditRef,
        packageName: string,
        teamId: string | null,
    ): void {
        this.assertModuleAccess({
            moduleId: packageName,
            kind: 'integration',
            capability: provider,
            teamId,
            credential: {
                source: audit.source,
                ...(audit.alias === undefined ? {} : {alias: audit.alias}),
                ...(audit.scope === undefined ? {} : {scope: audit.scope}),
            },
        });
    }

    private assertToolsAndActions(
        definitions: readonly ActiveWorkflowDefinition[],
        reachability: WorkflowEngineReachabilityAttestation,
        definitionPolicies: ReadonlyMap<string, WorkflowRuntimePolicy>,
        teamId: string | null,
        rootWorkflowName: string,
        source: WorkflowEngineExecutableSource,
        rootDynamicApproval: DynamicWorkflowApprovalResolution | null,
    ): void {
        const knownActionOperations = new Set(this.actionAdapters.listOperations());
        for (const definition of definitions) {
            for (const node of admittedDefinitionNodes(definition, reachability)) {
                const toolDescriptor = node.toolDescriptor;
                if (toolDescriptor !== undefined) {
                    const policy = requiredDefinitionPolicy(
                        definitionPolicies,
                        definition.name,
                    );
                    if (
                        toolDescriptor.effect === 'read'
                        && policy.retry.readOnlyRetries > 0
                        && !toolDescriptor.idempotent
                    ) {
                        throw new WorkflowEngineLaunchError(
                            'tool_retry_unsupported',
                            `Workflow Tool "${toolDescriptor.toolId}" is not declared `
                            + 'idempotent but the effective policy permits read retries.',
                        );
                    }
                    this.assertCompiledToolAdmission(definition.name, node.id, toolDescriptor);
                    this.assertModuleAccess({
                        moduleId: toolDescriptor.packageRuntimeBinding?.packageName
                            ?? moduleId(toolDescriptor.toolId),
                        kind: 'tool',
                        capability: toolDescriptor.toolId,
                        teamId,
                    });
                }
                const mutationToolDescriptor = toolDescriptor?.effect === 'mutation'
                    ? toolDescriptor
                    : null;
                const mutation = mutationToolDescriptor === null
                    ? null
                    : requireCompiledMutationDefinition(definition.name, node);
                if (mutation === null || mutationToolDescriptor === null) continue;
                const dynamicBinding = definition.compiledGraph.dynamicApproval
                    ?.actionSets.find(({stepId}) => stepId === node.id);
                if (
                    definition.compiledGraph.dynamicApproval !== undefined
                    && (
                        source.type !== definition.compiledGraph.dynamicApproval.source
                        || dynamicBinding === undefined
                        || (
                            definition.name === rootWorkflowName
                            && rootDynamicApproval === null
                        )
                    )
                ) {
                    throw new WorkflowEngineLaunchError(
                        'admission_failed',
                        `Workflow action set "${definition.name}.${node.id}" has no exact `
                        + 'launch approval admission binding.',
                    );
                }
                const executionApproval = dynamicBinding === undefined
                    ? {
                        approvalLevel: mutation.executionApproval,
                        authorization: 'exact_action' as const,
                    }
                    : dynamicBinding.mode === 'inherited'
                        ? {
                            approvalLevel: 'none' as const,
                            authorization: 'dynamic_launch' as const,
                        }
                        : {
                            approvalLevel: dynamicBinding.mode,
                            authorization: 'exact_action' as const,
                        };
                if (!knownActionOperations.has(mutationToolDescriptor.toolId)) {
                    throw new WorkflowEngineLaunchError(
                        'action_adapter_not_found',
                        `Workflow action operation "${mutationToolDescriptor.toolId}" has no registered `
                        + 'exact-byte execution adapter.',
                    );
                }
                const admission = this.actionAdapterAdmission(mutationToolDescriptor.toolId);
                this.assertMutationToolAdmission(
                    definition.name,
                    node.id,
                    mutationToolDescriptor,
                    mutation,
                    admission,
                );
                const requiredApproval = mutationToolDescriptor.requiredApproval;
                if (requiredApproval === null) {
                    throw new WorkflowEngineLaunchError(
                        'admission_failed',
                        `Workflow mutation Tool "${definition.name}.${node.id}" lost its required approval floor.`,
                    );
                }
                if (
                    executionApproval.authorization === 'exact_action'
                    && !workflowActionApprovalSatisfies(
                        executionApproval.approvalLevel,
                        requiredApproval,
                    )
                ) {
                    throw new WorkflowEngineLaunchError(
                        'action_approval_insufficient',
                        `Workflow action "${definition.name}.${node.id}.${mutation.actionId}" `
                        + `requires at least "${requiredApproval}" approval `
                        + `for operation "${mutationToolDescriptor.toolId}".`,
                    );
                }
            }
        }
    }

    private resolveApprovalAdmission(
        request: ParsedLaunchRequest,
        definitions: readonly ActiveWorkflowDefinition[],
        reachability: WorkflowEngineReachabilityAttestation,
    ): WorkflowEngineApprovalAdmission {
        let policy = buildApprovalPolicyConfig({
            mode: this.appConfig.approvalPolicyMode,
            allowedModes: this.appConfig.approvalPolicyAllowedModes,
            ...(this.appConfig.approvalPolicyMinimumNoApprovalLevel === undefined
                ? {}
                : {
                    minimumNoApprovalLevel:
                        this.appConfig.approvalPolicyMinimumNoApprovalLevel,
                }),
        });
        const bypassPermitted = !requiresApprovalForAction(policy, 'normal').requiresApproval
            || !requiresApprovalForAction(policy, 'critical').requiresApproval;
        if (bypassPermitted) {
            const actionOperations = definitions.flatMap((definition) =>
                admittedDefinitionNodes(definition, reachability).flatMap((node) =>
                    node.toolDescriptor?.effect === 'mutation'
                        ? [node.toolDescriptor.toolId]
                        : []
                )
            );
            const bypassDenied = actionOperations.some((operation) => {
                const packageMutationBinding = this.actionAdapterAdmission(
                    operation,
                ).packageRuntimeBinding;
                return !this.modulePolicies.checkAccess({
                    moduleId: packageMutationBinding?.packageName
                        ?? moduleId(operation),
                    kind: 'tool',
                    capability: operation,
                    teamId: request.teamId ?? null,
                    approval: {bypass: true},
                }).ok;
            });
            if (bypassDenied) {
                policy = intersectApprovalPolicies(policy, {
                    mode: 'approvals_for_all',
                    allowedModes: ['approvals_for_all'],
                });
            }
        }
        const requester = ApprovalRequesterConstraintsSchema.parse({
            userId: request.userId,
            ...(request.destination === null
                ? {}
                : {externalUserId: request.destination.context.externalUserId}),
            ...(request.destination === null
                ? {}
                : {channel: request.destination.channel}),
            ...(request.teamId === undefined || request.teamId === null
                ? {}
                : {teamId: request.teamId}),
            roles: [],
        });
        const deliveryReference = request.destination;
        const approvalContext = {
            requester,
            approverConstraints: request.approverConstraints,
            deliveryReference,
        };
        return WorkflowEngineApprovalAdmissionSchema.parse({
            policy,
            policyDigest: stableSha256(policy),
            ...approvalContext,
            contextDigest: stableSha256(approvalContext),
        });
    }

    private createDynamicLaunchApprovalSubject(input: Readonly<{
        admission: AdmissionState;
        runId: string;
        launchCapabilityDigest: string;
    }>): DynamicWorkflowLaunchApprovalSubject {
        const {admission} = input;
        if (admission.dynamicApproval === null) {
            throw new WorkflowEngineLaunchError(
                'admission_failed',
                'Workflow launch approval resolution is unavailable.',
            );
        }
        const requiredApproval = admission.dynamicApproval.requiredApproval;
        const requiresApproval = requiredApproval === 'none'
            ? false
            : requiresApprovalForAction(
                admission.approval.policy,
                requiredApproval,
            ).requiresApproval;
        return createDynamicWorkflowLaunchApprovalSubject({
            compiledWorkflow: admission.definition.compiledGraph,
            approvalResolution: admission.dynamicApproval,
            rootWorkflowRunId: input.runId,
            definitionId: admission.source.type === 'dynamic-v1'
                ? admission.source.definitionId
                : admission.source.workflowConfigId,
            definitionDigest: admission.source.type === 'dynamic-v1'
                ? admission.source.digest
                : admission.definition.compiledGraph.definitionDigest,
            inputDigest: stableSha256(admission.acceptedInputs),
            launchCapabilityDigest: input.launchCapabilityDigest,
            policyDigest: admission.approval.policyDigest,
            ownerUserId: admission.request.userId,
            ownerTeamId: admission.request.teamId ?? null,
            requiresApproval,
        });
    }

    private resolveLaunchApproval(
        compiledWorkflow: CompiledWorkflowGraph,
        teamId: string | null,
    ): DynamicWorkflowApprovalResolution {
        try {
            return resolveDynamicWorkflowApproval({
                compiledWorkflow,
                effectiveFloor: ({operation, capabilityFloor}) => {
                    const actionAdmission = this.actionAdapterAdmission(operation);
                    const packageMutationBinding = actionAdmission.packageRuntimeBinding;
                    const bypassAllowed = this.modulePolicies.checkAccess({
                        moduleId: packageMutationBinding?.packageName ?? moduleId(operation),
                        kind: packageMutationBinding === undefined ? 'tool' : 'function',
                        capability: operation,
                        teamId,
                        approval: {bypass: true},
                    }).ok;
                    if (bypassAllowed || capabilityFloor !== 'none') return capabilityFloor;
                    return 'normal';
                },
            });
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'action_approval_insufficient',
                `Workflow "${compiledWorkflow.name}" launch approval plan is invalid.`,
                error,
            );
        }
    }

    private assertModuleAccess(
        request: Parameters<TeamModulePolicyService['checkAccess']>[0],
    ): void {
        const decision = this.modulePolicies.checkAccess(request);
        if (decision.ok) return;
        throw new WorkflowEngineLaunchError(
            'capability_denied',
            decision.message,
        );
    }

    private assertInitialContextBudget(
        policy: WorkflowRuntimePolicy,
        value: unknown,
        workflowName: string,
    ): number {
        const bytes = Buffer.byteLength(stableJson(value), 'utf8');
        if (
            !isUnlimitedWorkflowRuntimeLimit(policy.limits.contextBytes)
            && bytes > policy.limits.contextBytes
        ) {
            throw new WorkflowEngineLaunchError(
                'context_limit_exceeded',
                `Workflow "${workflowName}" immutable input context is ${bytes} bytes, `
                + `exceeding the ${policy.limits.contextBytes}-byte limit.`,
            );
        }
        return bytes;
    }

    /**
     * Materializes the live report row for runs that opted into `realtimeReport`.
     *
     * Runs in the launch transaction so a crash right after commit cannot leave a run that was
     * promised a report without one. Deliberately not part of the executable snapshot: the flag is
     * a delivery preference, and folding it in would churn `launchCapabilityDigest`, which fences
     * dynamic launch approval.
     */
    private async createRunReportWithManager(
        manager: EntityManager,
        admission: AdmissionBase,
        workflowRunId: string,
    ): Promise<void> {
        if (!admission.request.realtimeReport) return;
        if (this.runReports === undefined) return;
        await this.runReports.createWithManager(manager, {
            workflowRunId,
            transportMode: 'legacy_message',
        });
    }

    private async saveInitialBudgetAccount(
        manager: EntityManager,
        workflowRunId: string,
        policy: WorkflowRuntimePolicy,
        inputBytes: number,
    ): Promise<void> {
        const repository = manager.getRepository(WorkflowBudgetAccountEntity);
        await repository.save(repository.create({
            id: randomUUID(),
            workflowRunId,
            maxTokens: 0,
            usedTokens: 0,
            reservedTokens: 0,
            maxCostNanoUsd: 0,
            usedCostNanoUsd: 0,
            reservedCostNanoUsd: 0,
            maxActiveWallClockMs: policy.limits.wallClockMs,
            activeWallClockMs: 0,
            activeSessionStartedAt: null,
            activeSessionToken: null,
            maxCalendarAgeMs: policy.dependencyWait.maxSuspendedMs,
            maxLlmTurns: policy.limits.agentCalls,
            llmTurns: 0,
            maxToolCalls: policy.limits.toolCalls,
            toolCalls: 0,
            maxAgentCalls: policy.limits.agentCalls,
            agentCalls: 0,
            maxSelectedItems: policy.limits.selectedItems,
            selectedItems: 0,
            maxLoopIterations: policy.limits.loopIterations,
            loopIterations: 0,
            maxInputBytes: policy.limits.contextBytes,
            inputBytes,
            maxOutputBytes: policy.limits.outputBytes,
            outputBytes: 0,
            exhaustedDimension: null,
        }));
    }


    private resolveIdempotency(admission: AdmissionBase): {
        scope: string;
        key: string;
        requestHash: string;
    } | null {
        const callerScope = admission.request.idempotencyScope;
        const key = admission.request.idempotencyKey;
        if (callerScope === undefined || key === undefined) return null;
        return {
            scope: stableSha256({
                userId: admission.request.userId,
                teamId: admission.request.teamId ?? null,
                callerScope,
            }),
            key,
            requestHash: stableSha256({
                source: admission.source,
                catalogSnapshotId: admission.definition.catalogSnapshotId,
                catalogSnapshotHash: admission.definition.catalogSnapshotHash,
                inputs: admission.acceptedInputs,
                runtimePolicy: admission.runtimePolicy,
                userId: admission.request.userId,
                teamId: admission.request.teamId ?? null,
                context: admission.request.context,
                connectionBindings: admission.request.connectionBindings,
                ...(admission.request.integrationConnections === undefined
                    ? {}
                    : {integrationConnections: admission.request.integrationConnections}),
                triggerAncestry: admission.request.triggerAncestry,
                destination: admission.request.destination,
                resultDelivery: admission.request.resultDelivery,
                realtimeReport: admission.request.realtimeReport,
                approverConstraints: admission.request.approverConstraints,
                approvalPolicyDigest: admission.approval.policyDigest,
            }),
        };
    }

    private resolveDynamicRequestIdempotency(
        request: ParsedDynamicLaunchRequest,
    ): WorkflowEngineLaunchIdempotency | null {
        const callerScope = request.idempotencyScope;
        const key = request.idempotencyKey;
        if (callerScope === undefined || key === undefined) return null;
        return {
            scope: stableSha256({
                userId: request.userId,
                teamId: request.teamId ?? null,
                callerScope,
            }),
            key,
            requestHash: stableSha256({
                contract: 'dynamic-workflow-launch-request-v1',
                request,
            }),
        };
    }

    private async findIdempotentRun(idempotency: {
        scope: string;
        key: string;
    }): Promise<WorkflowRunEntity | null> {
        return this.runs.findOne({
            where: {
                idempotencyScope: idempotency.scope,
                idempotencyKey: idempotency.key,
            },
        });
    }

    private async findIdempotentRunWithManager(
        manager: EntityManager,
        idempotency: {scope: string; key: string},
    ): Promise<WorkflowRunEntity | null> {
        return manager.getRepository(WorkflowRunEntity).findOne({
            where: {
                idempotencyScope: idempotency.scope,
                idempotencyKey: idempotency.key,
            },
        });
    }

    private async findIdempotentRunSerialized(
        idempotency: {scope: string; key: string},
    ): Promise<WorkflowRunEntity | null> {
        try {
            return await this.dataSource.transaction((manager) =>
                this.findIdempotentRunWithManager(manager, idempotency)
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                'Workflow launch idempotency state could not be read.',
                error,
            );
        }
    }

    private async restoreLaunchRecord(
        run: WorkflowRunEntity,
        requestHash: string,
    ): Promise<WorkflowEngineLaunchRecord> {
        if (run.idempotencyRequestHash !== requestHash) {
            throw new WorkflowEngineLaunchError(
                'idempotency_conflict',
                `Idempotency key for workflow "${run.workflowName}" was already used by a `
                + 'different launch request.',
            );
        }
        let snapshot: WorkflowEngineExecutableSnapshot;
        try {
            snapshot = await this.requireExecutableSnapshot(run);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Workflow run "${run.id}" executable snapshot cannot be restored.`,
                error,
            );
        }
        return {
            workflowName: run.workflowName,
            workflowConfigId: snapshot.source.type === 'catalog-v1'
                ? snapshot.source.workflowConfigId
                : null,
            dynamicWorkflowDefinitionId: run.dynamicWorkflowDefinitionId,
            dynamicWorkflowDefinitionDigest: snapshot.source.type === 'dynamic-v1'
                ? snapshot.source.digest
                : null,
            source: snapshot.source,
            catalogSnapshotId: snapshot.catalogSnapshotId,
            acceptedInputs: parseStoredWorkflowValue(run.inputsJson, 'inputs', run.id),
            runtimePolicy: snapshot.runtimePolicy,
            modelDecisions: snapshot.modelDecisions,
            envelope: parseStoredEnvelope(run),
        };
    }

    private async canReadRun(run: WorkflowRunEntity, userId: string): Promise<boolean> {
        const user = await this.users.findByUserId(userId);
        return user !== null && canReadWorkflowRun(user, run);
    }

    private assertInspectionConsistency(
        run: WorkflowRunEntity,
        snapshot: WorkflowEngineExecutableSnapshot,
        runtimePolicy: WorkflowRuntimePolicy,
        envelope: WorkflowResultEnvelope<unknown>,
    ): void {
        const rootDefinition = snapshot.definitions.find((definition) =>
            definition.name === snapshot.graph.name
        );
        const sourceMetadata = workflowRunSourceMetadata(snapshot.source);
        if (
            run.workflowSource !== sourceMetadata.workflowSource
            || run.dynamicWorkflowDefinitionId
                !== sourceMetadata.dynamicWorkflowDefinitionId
            || run.workflowName !== snapshot.graph.name
            || (
                run.workflowDisplayName !== null
                && run.workflowDisplayName
                    !== (snapshot.workflowDisplayName ?? snapshot.graph.name)
            )
            || (
                run.workflowDescription !== null
                && run.workflowDescription !== snapshot.graph.description
            )
            || run.launchExecutableDigest !== snapshot.graph.graphDigest
            || run.launchInputDigest !== snapshot.inputDigest
            || run.launchCapabilityDigest !== executableSnapshotCapabilityDigest(snapshot)
            || run.launchPolicyDigest !== snapshot.approval.policyDigest
            || snapshot.runtimePolicyDigest !== stableSha256(snapshot.runtimePolicy)
            || stableJson(runtimePolicy) !== stableJson(snapshot.runtimePolicy)
            || rootDefinition === undefined
            || rootDefinition.name !== snapshot.graph.name
            || rootDefinition.graphDigest !== snapshot.graph.graphDigest
            || envelope.runId !== run.id
            || envelope.status !== run.status
            || envelope.runtimeMetadata.catalogSnapshotHash !== snapshot.catalogSnapshotHash
            || envelope.runtimeMetadata.workflowGraphHash !== snapshot.graph.graphDigest
        ) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Workflow run "${run.id}" inspection metadata is inconsistent.`,
            );
        }
    }

    private async assertExactParentLaunchState(
        parent: WorkflowRunEntity,
        request: z.output<typeof WorkflowEnginePersistedChildLaunchRequestSchema>,
    ): Promise<void> {
        const sourceMetadata = workflowRunSourceMetadata(
            request.parentExecutableSnapshot.source,
        );
        if (parent.workflowSource !== sourceMetadata.workflowSource
            || parent.dynamicWorkflowDefinitionId
                !== sourceMetadata.dynamicWorkflowDefinitionId
            || parent.workflowName !== request.parentExecutableSnapshot.graph.name
            || parent.connectionBindingsJson !== request.connectionBindingsJson) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parent.id}" does not match the persisted launch state.`,
            );
        }
        let storedSnapshot: WorkflowEngineExecutableSnapshot;
        try {
            storedSnapshot = await this.requireExecutableSnapshot(parent);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parent.id}" launch state cannot be restored.`,
                error,
            );
        }
        if (stableJson(storedSnapshot) !== stableJson(request.parentExecutableSnapshot)) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parent.id}" launch state changed before child creation.`,
            );
        }
    }

    private async requireExecutableSnapshot(
        run: Pick<WorkflowRunEntity, 'id' | 'executableSnapshotJson'>,
    ): Promise<WorkflowEngineExecutableSnapshot> {
        if (this.liveExecutables !== undefined) {
            return this.liveExecutables.resolve(run);
        }
        const snapshot = WorkflowLiveExecutableRegistryService.get(run.id);
        if (snapshot !== null) return snapshot;
        throw new WorkflowEngineLaunchError(
            'persistence_failed',
            `Workflow run "${run.id}" no longer has a live executable definition.`,
        );
    }

    private assertParentDynamicLaunchApproval(
        parent: WorkflowRunEntity,
        snapshot: WorkflowEngineExecutableSnapshot,
    ): void {
        if (snapshot.dynamicApproval === null) {
            if (
                parent.dynamicLaunchApprovalAttestationJson !== null
                || parent.catalogLaunchApprovalAttestationJson !== null
            ) {
                throw new WorkflowEngineLaunchError(
                    'persistence_failed',
                    `Parent workflow run "${parent.id}" carries unexpected launch approval state.`,
                );
            }
            return;
        }
        const subject = snapshot.dynamicLaunchApprovalSubject;
        const attestationJson = snapshot.source.type === 'dynamic-v1'
            ? parent.dynamicLaunchApprovalAttestationJson
            : parent.catalogLaunchApprovalAttestationJson;
        if (
            subject === null
            || attestationJson === null
        ) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Dynamic parent workflow run "${parent.id}" has no launch approval state.`,
            );
        }
        try {
            const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
                JSON.parse(attestationJson) as unknown,
            );
            assertDynamicWorkflowLaunchApprovalAttestation({subject, attestation});
            assertDynamicWorkflowLaunchApprovalAuthorized({subject, attestation});
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Dynamic parent workflow run "${parent.id}" launch approval is not authorized.`,
                error,
            );
        }
    }

    private async persistedChildCallerContext(
        manager: EntityManager,
        parent: WorkflowRunEntity,
        snapshot: WorkflowEngineExecutableSnapshot,
    ): Promise<Record<string, WorkflowValue>> {
        let runChain: Awaited<ReturnType<
            WorkflowRunRelationService['requireActiveRunChainWithManager']
        >>;
        try {
            runChain = await this.runRelations.requireActiveRunChainWithManager(
                manager,
                parent.id,
            );
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parent.id}" has no authoritative active lineage.`,
                error,
            );
        }
        const root = runChain.at(0);
        const current = runChain.at(-1);
        if (
            root === undefined
            || current?.workflowRunId !== parent.id
            || parent.workflowSource
                !== (snapshot.source.type === 'dynamic-v1' ? 'dynamic' : 'catalog')
            || (
                snapshot.dynamicLaunchApprovalSubject !== null
                && snapshot.dynamicLaunchApprovalSubject.rootWorkflowRunId
                    !== launchApprovalSubjectRootRunId(snapshot.source.type, parent.id, root)
            )
        ) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parent.id}" has inconsistent authoritative lineage.`,
            );
        }
        return {rootWorkflowRunId: root.workflowRunId};
    }

    private restorePersistedConnectionBindings(
        json: string,
        parentWorkflowRunId: string,
    ): z.output<typeof WorkflowEngineConnectionBindingsSchema> {
        try {
            return WorkflowEngineConnectionBindingsSchema.parse(JSON.parse(json) as unknown);
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Parent workflow run "${parentWorkflowRunId}" connection bindings `
                + 'cannot be restored for child admission.',
                error,
            );
        }
    }

    private buildChildRunEntity(input: {
        parent: WorkflowRunEntity;
        childRunId: string;
        childDefinition: z.infer<typeof WorkflowEngineExecutableDefinitionSchema>;
        acceptedInputs: WorkflowValue;
        callerContext: Record<string, WorkflowValue>;
        catalogSnapshotHash: string;
        runtimePolicy: WorkflowRuntimePolicy;
        connectionBindingsJson: string;
        executableSnapshotJson: string;
        envelope: WorkflowEngineQueuedEnvelope;
        createdAt: Date;
        launchCapabilityDigest: string;
        launchApprovalAttestation: DynamicWorkflowLaunchApprovalAttestation | null;
    }): Partial<WorkflowRunEntity> {
        return {
            id: input.childRunId,
            workflowName: input.childDefinition.name,
            workflowDisplayName: input.childDefinition.name,
            workflowDescription: input.childDefinition.graph.description,
            scope: input.parent.scope,
            ownerUserId: input.parent.ownerUserId,
            direction: input.parent.direction,
            attributionTeamId: input.parent.attributionTeamId,
            createdByUserId: input.parent.createdByUserId,
            workflowConfigId: input.parent.workflowConfigId === null
                ? null
                : input.childDefinition.workflowConfigId,
            dynamicWorkflowDefinitionId: input.parent.dynamicWorkflowDefinitionId,
            dynamicWorkflowDefinitionDigest: input.parent.dynamicWorkflowDefinitionDigest,
            idempotencyScope: null,
            idempotencyKey: null,
            idempotencyRequestHash: null,
            catalogSnapshotId: input.childDefinition.catalogSnapshotId,
            workflowSource: input.parent.workflowSource,
            triggerAncestryJson: input.parent.triggerAncestryJson,
            launchChannel: input.parent.launchChannel,
            launchChannelId: input.parent.launchChannelId,
            launchThreadId: input.parent.launchThreadId,
            launchExternalUserId: input.parent.launchExternalUserId,
            launchTenantId: input.parent.launchTenantId,
            launchIsDirectMessage: input.parent.launchIsDirectMessage,
            conversationTraceId: input.parent.conversationTraceId,
            sourceAgentRunId: input.parent.sourceAgentRunId ?? null,
            leaseOwnerId: '',
            executionEpoch: 0,
            leaseToken: '',
            executionPhase: 'source',
            resumeRequestedAt: null,
            completionMode: null,
            executableSnapshotJson: input.executableSnapshotJson,
            launchExecutableDigest: input.childDefinition.graphDigest,
            launchInputDigest: stableSha256(input.acceptedInputs),
            launchCapabilityDigest: input.launchCapabilityDigest,
            launchPolicyDigest: input.parent.launchPolicyDigest,
            dynamicLaunchApprovalAttestationJson:
                input.launchApprovalAttestation?.source === 'dynamic-v1'
                    ? stableJson(input.launchApprovalAttestation)
                    : null,
            catalogLaunchApprovalAttestationJson:
                input.launchApprovalAttestation?.source === 'catalog-v1'
                    ? stableJson(input.launchApprovalAttestation)
                    : null,
            heartbeatAt: input.createdAt,
            lockExpiresAt: input.createdAt,
            status: 'queued',
            workflowConfigJson: stableJson({
                id: input.childDefinition.workflowConfigId,
                catalogSnapshotId: input.childDefinition.catalogSnapshotId,
                catalogSnapshotHash: input.catalogSnapshotHash,
                graphDigest: input.childDefinition.graphDigest,
                compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
            }),
            inputsJson: stableJson(input.acceptedInputs),
            callerContextJson: stableJson(input.callerContext),
            connectionBindingsJson: input.connectionBindingsJson,
            runtimePolicyJson: stableJson(input.runtimePolicy),
            outputsJson: null,
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(input.envelope),
            completionSequence: 0,
            recoveryJson: null,
            startedAt: null,
            finishedAt: null,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
        };
    }

    private buildRunEntity(input: {
        admission: AdmissionState;
        runId: string;
        createdAt: Date;
        executableSnapshotJson: string;
        connectionBindingsJson: string;
        envelope: WorkflowEngineQueuedEnvelope;
        idempotency: {
            scope: string;
            key: string;
            requestHash: string;
        } | null;
        launchCapabilityDigest: string;
        dynamicLaunchApprovalAttestation:
            DynamicWorkflowLaunchApprovalAttestation | null;
    }): Partial<WorkflowRunEntity> {
        const {admission} = input;
        const teamId = admission.request.teamId ?? null;
        const sourceMetadata = workflowRunSourceMetadata(admission.source);
        return {
            id: input.runId,
            workflowName: admission.definition.name,
            workflowDisplayName: admission.workflowDisplayName,
            workflowDescription: admission.definition.compiledGraph.description,
            scope: teamId === null ? 'personal' : 'team',
            ownerUserId: teamId === null ? admission.request.userId : null,
            direction: teamId,
            createdByUserId: admission.request.userId,
            workflowConfigId: sourceMetadata.workflowConfigId,
            dynamicWorkflowDefinitionId: sourceMetadata.dynamicWorkflowDefinitionId,
            dynamicWorkflowDefinitionDigest:
                sourceMetadata.dynamicWorkflowDefinitionDigest,
            catalogSnapshotId: admission.definition.catalogSnapshotId,
            workflowSource: sourceMetadata.workflowSource,
            triggerAncestryJson: stableJson(admission.request.triggerAncestry),
            launchChannel: admission.request.destination?.channel ?? null,
            launchChannelId: admission.request.destination?.context.channelId ?? null,
            launchThreadId: admission.request.destination?.context.threadId ?? null,
            launchExternalUserId:
                admission.request.destination?.context.externalUserId ?? null,
            launchTenantId: admission.request.destination?.context.tenantId ?? null,
            launchIsDirectMessage:
                admission.request.destination?.context.isDirectMessage ?? false,
            conversationTraceId: admission.request.destination === null
                ? null
                : resolveConversationTraceId(admission.request.destination.context),
            sourceAgentRunId: admission.request.sourceAgentRunId,
            leaseOwnerId: '',
            executionEpoch: 0,
            leaseToken: '',
            executionPhase: 'source',
            resumeRequestedAt: null,
            completionMode: null,
            executableSnapshotJson: input.executableSnapshotJson,
            launchExecutableDigest: admission.definition.graphDigest,
            launchInputDigest: stableSha256(admission.acceptedInputs),
            launchCapabilityDigest: input.launchCapabilityDigest,
            launchPolicyDigest: admission.approval.policyDigest,
            dynamicLaunchApprovalAttestationJson:
                admission.source.type !== 'dynamic-v1'
                    || input.dynamicLaunchApprovalAttestation === null
                    ? null
                    : stableJson(input.dynamicLaunchApprovalAttestation),
            catalogLaunchApprovalAttestationJson:
                admission.source.type !== 'catalog-v1'
                    || input.dynamicLaunchApprovalAttestation === null
                    ? null
                    : stableJson(input.dynamicLaunchApprovalAttestation),
            heartbeatAt: input.createdAt,
            lockExpiresAt: input.createdAt,
            status: 'queued',
            workflowConfigJson: stableJson({
                source: admission.source,
                catalogSnapshotId: admission.definition.catalogSnapshotId,
                catalogSnapshotHash: admission.definition.catalogSnapshotHash,
                graphDigest: admission.definition.graphDigest,
                compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
            }),
            inputsJson: stableJson(admission.acceptedInputs),
            callerContextJson: stableJson(admission.request.context),
            connectionBindingsJson: input.connectionBindingsJson,
            runtimePolicyJson: stableJson(admission.runtimePolicy),
            outputsJson: null,
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(input.envelope),
            idempotencyScope: input.idempotency?.scope ?? null,
            idempotencyKey: input.idempotency?.key ?? null,
            idempotencyRequestHash: input.idempotency?.requestHash ?? null,
            completionSequence: 0,
            recoveryJson: null,
            startedAt: null,
            finishedAt: null,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
        };
    }

    private buildStandalonePackageMutationRunEntity(input: {
        runId: string;
        workflowName: string;
        workflowConfigId: string;
        catalogSnapshotId: string;
        catalogSnapshotHash: string;
        sourcePath: string;
        graphDigest: string;
        userId: string;
        teamId: string | null;
        acceptedInputs: WorkflowValue;
        context: Readonly<Record<string, WorkflowValue>>;
        executableSnapshotJson: string;
        connectionBindingsJson: string;
        runtimePolicy: WorkflowRuntimePolicy;
        approvalPolicyDigest: string;
        idempotency: {
            scope: string;
            key: string;
            requestHash: string;
        };
        launchCapabilityDigest: string;
        createdAt: Date;
        envelope: WorkflowResultEnvelope<unknown>;
    }): Partial<WorkflowRunEntity> {
        return {
            id: input.runId,
            workflowName: input.workflowName,
            workflowDisplayName: input.workflowName,
            workflowDescription: null,
            scope: input.teamId === null ? 'personal' : 'team',
            ownerUserId: input.teamId === null ? input.userId : null,
            direction: input.teamId,
            createdByUserId: input.userId,
            workflowConfigId: input.workflowConfigId,
            dynamicWorkflowDefinitionId: null,
            dynamicWorkflowDefinitionDigest: null,
            catalogSnapshotId: input.catalogSnapshotId,
            workflowSource: 'catalog',
            triggerAncestryJson: stableJson([]),
            launchChannel: null,
            launchChannelId: null,
            launchThreadId: null,
            launchExternalUserId: null,
            launchTenantId: null,
            launchIsDirectMessage: false,
            conversationTraceId: null,
            sourceAgentRunId: null,
            leaseOwnerId: '',
            executionEpoch: 0,
            leaseToken: '',
            executionPhase: 'source',
            resumeRequestedAt: null,
            completionMode: null,
            executableSnapshotJson: input.executableSnapshotJson,
            launchExecutableDigest: input.graphDigest,
            launchInputDigest: stableSha256(input.acceptedInputs),
            launchCapabilityDigest: input.launchCapabilityDigest,
            launchPolicyDigest: input.approvalPolicyDigest,
            dynamicLaunchApprovalAttestationJson: null,
            catalogLaunchApprovalAttestationJson: null,
            heartbeatAt: input.createdAt,
            lockExpiresAt: input.createdAt,
            status: 'queued',
            workflowConfigJson: stableJson({
                id: input.workflowConfigId,
                catalogSnapshotId: input.catalogSnapshotId,
                catalogSnapshotHash: input.catalogSnapshotHash,
                graphDigest: input.graphDigest,
                compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
                sourcePath: input.sourcePath,
            }),
            inputsJson: stableJson(input.acceptedInputs),
            callerContextJson: stableJson(input.context),
            connectionBindingsJson: input.connectionBindingsJson,
            runtimePolicyJson: stableJson(input.runtimePolicy),
            outputsJson: null,
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(input.envelope),
            idempotencyScope: input.idempotency.scope,
            idempotencyKey: input.idempotency.key,
            idempotencyRequestHash: input.idempotency.requestHash,
            completionSequence: 0,
            recoveryJson: null,
            startedAt: null,
            finishedAt: null,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
        };
    }
}

function parsePresetRunId(value: string | undefined): string | undefined {
    return value === undefined ? undefined : z.uuid().parse(value);
}

type InspectionIntegration = {
    workflowAlias: string;
    provider: IntegrationProviderId;
    ownerKind: 'personal' | 'team';
    alias: string | null;
    accountId: string | null;
    credentialOwnerUserId: string;
};

function inspectionStepPresentation(input: {
    workflowName: string;
    node: CompiledWorkflowNode;
    snapshot: WorkflowEngineExecutableSnapshot;
    integrationBindings: readonly WorkflowEngineIntegrationCredentialBinding[];
}): z.input<typeof WorkflowEngineInspectionStepSchema>['presentation'] {
    const toolDescriptor = input.node.toolDescriptor;
    if (toolDescriptor?.effect === 'mutation') {
        requireCompiledMutationDefinition(input.workflowName, input.node);
    }
    if (toolDescriptor !== undefined) {
        return {
            kind: 'tool',
            toolName: toolDescriptor.toolId,
            integrations: inspectionIntegrationsByProviders(
                input.integrationBindings,
                toolDescriptor.integrationIds,
            ),
        };
    }
    const definition = input.node.definition;
    if ('agent' in definition) {
        const decision = input.snapshot.modelDecisions.find((candidate) =>
            candidate.workflowName === input.workflowName
            && candidate.stepId === input.node.id
        );
        const agent = input.snapshot.agentSnapshots.find((candidate) =>
            candidate.workflowName === input.workflowName
            && candidate.name === definition.agent
        );
        if (decision === undefined || agent === undefined) {
            throw new WorkflowEngineLaunchError(
                'persistence_failed',
                `Workflow agent step "${input.workflowName}.${input.node.id}" has no immutable presentation binding.`,
            );
        }
        const config = WorkflowCatalogAgentConfigSchema.parse(agent.config);
        return {
            kind: 'agent',
            agentName: decision.agentName,
            provider: decision.provider,
            model: decision.model,
            reasoningEffort: decision.reasoningEffort,
            systemPrompt: config.identity.task,
            tools: inspectionAgentToolNames(decision, agent, definition.toolMode ?? 'full'),
            integrations: inspectionIntegrationsByRefs(
                input.integrationBindings,
                decision.integrationBindingRefs,
            ),
            storages: config.runtime.mode === 'agent'
                ? config.runtime.mounts.map((mount) => ({
                    name: mount.name,
                    target: mount.target,
                    access: mount.access,
                }))
                : [],
        };
    }
    const subworkflowTargets = inspectionSubworkflowTargets(input.node);
    if (subworkflowTargets.length > 0) {
        return {
            kind: 'subworkflow',
            targets: subworkflowTargets,
            collection: 'forEach' in definition || 'repeat' in definition,
        };
    }
    return {kind: 'other'};
}

/**
 * The approval card must show what the run can actually call, so a read-only
 * step drops the tools its published catalog removes.
 */
function inspectionAgentToolNames(
    decision: WorkflowEngineModelDecision,
    agent: WorkflowEngineAgentSnapshot,
    toolMode: AgentToolMode,
): string[] {
    const names = [...decision.allowedToolNames].sort();
    if (toolMode === 'full') return names;
    return names.filter((name) => (
        isReadOnlyModeTool(name)
        || agent.tools.some((tool) => tool.name === name && tool.readOnlyHint)
    ));
}

function inspectionSubworkflowTargets(
    node: CompiledWorkflowNode,
): Array<{workflowName: string; execution: 'nested' | 'persistedChild'}> {
    const definition = node.definition;
    const targets: Array<{workflowName: string; execution: 'nested' | 'persistedChild'}> = [];
    if ('workflow' in definition) {
        targets.push({workflowName: definition.workflow, execution: definition.execution});
    } else if ('forEach' in definition) {
        targets.push({
            workflowName: definition.forEach.workflow,
            execution: definition.forEach.execution,
        });
    } else if ('repeat' in definition) {
        targets.push({
            workflowName: definition.repeat.workflow,
            execution: definition.repeat.execution,
        });
    } else if ('branch' in definition) {
        const branchTargets = [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
        ];
        for (const target of branchTargets) {
            if ('workflow' in target) {
                targets.push({workflowName: target.workflow, execution: target.execution});
            }
        }
    }
    const unique = new Map(targets.map((target) => [
        `${target.workflowName}:${target.execution}`,
        target,
    ]));
    return [...unique.values()];
}

function inspectionIntegrationsByProviders(
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[],
    providers: readonly string[],
): InspectionIntegration[] {
    const providerSet = new Set(providers);
    return inspectionIntegrations(bindings.filter((binding) => providerSet.has(binding.provider)));
}

function inspectionIntegrationsByRefs(
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[],
    refs: readonly string[],
): InspectionIntegration[] {
    const refSet = new Set(refs);
    return inspectionIntegrations(bindings.filter((binding) => refSet.has(binding.bindingRef)));
}

function inspectionIntegrations(
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[],
): InspectionIntegration[] {
    return bindings.map((binding) => ({
        workflowAlias: binding.workflowAlias ?? binding.provider,
        provider: binding.provider,
        ownerKind: binding.audit.source === 'team' ? 'team' : 'personal',
        alias: binding.audit.alias?.trim() || null,
        accountId: binding.accountId,
        credentialOwnerUserId: binding.credentialOwnerUserId,
    }));
}

function compiledToolInspectionContract(
    descriptor: CompiledWorkflowToolDescriptor,
): WorkflowActionDescriptorContract | null {
    return (descriptor as CompiledWorkflowToolDescriptor & {
        inspection?: WorkflowActionDescriptorContract | null;
    }).inspection ?? null;
}

function requireCompiledMutationDefinition(
    workflowName: string,
    node: CompiledWorkflowNode,
): WorkflowEngineCompiledMutationDefinition {
    const definition = node.definition as {tool?: unknown; mutation?: unknown};
    const parsed = WorkflowEngineCompiledMutationDefinitionSchema.safeParse(
        definition.mutation,
    );
    if (parsed.success) return parsed.data;
    throw new WorkflowEngineLaunchError(
        'admission_failed',
        `Workflow mutation Tool "${workflowName}.${node.id}" has invalid compiled mutation metadata.`,
        parsed.error,
    );
}

export function executableSnapshotCapabilityDigest(
    snapshot: WorkflowEngineExecutableSnapshotCapabilityInput,
): string {
    return stableSha256({
        definitions: snapshot.definitions.map((definition) => ({
            name: definition.name,
            graphDigest: definition.graphDigest,
            effects: definition.graph.effects,
            packagePolicyDigest: definition.packagePolicyDigest,
            agentBindingsDigest: definition.agentBindingsDigest,
            runtimePolicy: definition.runtimePolicy,
        })),
        agentSnapshots: snapshot.agentSnapshots.map((agent) => ({
            workflowName: agent.workflowName,
            name: agent.name,
            configDigest: agent.configDigest,
            toolCapabilityDigest: agent.toolCapabilityDigest,
            requiredIntegrations: agent.requiredIntegrations,
        })),
        modelDecisions: snapshot.modelDecisions,
        actionBindings: snapshot.actionBindings,
        inputValidatorBindings: snapshot.inputValidatorBindings,
        questionResponderBindings: snapshot.questionResponderBindings,
    });
}

function standalonePackageMutationWorkflowName(): string {
    return 'package-mutation-dispatch';
}

type StandalonePackageMutationCatalog = Readonly<{
    id: string;
    hash: string;
}>;

function standalonePackageMutationWorkflowConfigId(
    toolBinding: PackageRuntimeBinding,
): string {
    return `package-mutation:${stableSha256({
        tool: toolBinding,
    }).slice('sha256:'.length)}`;
}

function standalonePackageMutationCatalog(
    snapshot: PackageModuleArtifactSnapshot,
): StandalonePackageMutationCatalog {
    return Object.freeze({
        id: `package-runtime:${snapshot.packageName}:${snapshot.packageVersion}:${snapshot.artifactDigest}`,
        hash: stableSha256({
            kind: 'standalone_package_mutation_catalog',
            module: snapshot,
        }),
    });
}

function standalonePackageMutationSourcePath(
    tool: LoadedPackageDescriptor<SproutTool>,
): string {
    return `internal://package-mutation/${encodeURIComponent(tool.packageName)}`
        + `/${encodeURIComponent(tool.descriptor.id)}`;
}

function standalonePackageMutationZodEnvironment(
    request: WorkflowExpressionProgramEnvironmentRequest,
    registry: ZodContractRegistry,
    input: WorkflowActionDescriptorContract,
    output: WorkflowActionDescriptorContract,
): WorkflowScriptTypeEnvironmentDescriptor {
    const compile = (
        role: string,
        identity: WorkflowActionDescriptorContract,
    ) => {
        const registered = registry.require(identity);
        const compilation = compileZodScriptType(registered.schema, {
            registry,
            contractId: identity.contractId,
            schemaDigest: identity.schemaDigest,
        });
        return {
            role,
            contractId: identity.contractId,
            schemaDigest: identity.schemaDigest,
            scriptType: compilation.scriptType,
            environmentDigest: compilation.environmentDigest,
            compilation,
        };
    };
    const contracts = [compile('inputs', input), compile('returns', output)];
    const namedTypes: ZodScriptNamedType[] = contracts.flatMap(({compilation}) =>
        compilation.namedTypes
    );
    const syntheticType = (
        role: string,
        fields: Readonly<Record<string, string>>,
    ): string => {
        const name = workflowScriptSyntheticTypeName(request.workflowName, role, fields);
        namedTypes.push(Object.freeze({
            name,
            fields: Object.freeze({...fields}),
        }));
        return name;
    };
    const outputContract = contracts[1];
    const dispatchExecutionType = syntheticType('steps.dispatch.execution', {
        state: 'string',
        actionRef: 'unknown',
        failure: 'unknown',
        recovery: 'unknown',
    });
    const dispatchOutcomeType = syntheticType('steps.dispatch.outcome', {
        output: outputContract.scriptType,
        execution: dispatchExecutionType,
    });
    const dispatchStepType = syntheticType('steps.dispatch', {
        output: outputContract.scriptType,
        execution: dispatchExecutionType,
        sessionRef: 'unknown',
        outcome: dispatchOutcomeType,
        report: syntheticType(
            'steps.dispatch.report',
            WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
        ),
    });
    const stepsType = syntheticType('steps', {dispatch: dispatchStepType});
    const runType = syntheticType('run', {
        id: 'string',
        workflowName: 'string',
        startedAt: 'string',
    });
    const inputContract = contracts[0];
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes,
        variables: [
            {name: 'accumulator', type: 'unknown'},
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: inputContract.scriptType},
            {name: 'item', type: 'unknown'},
            {name: 'iteration', type: 'number'},
            {name: 'run', type: runType},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: stepsType},
        ],
        contractBindings: contracts.map((contract) => ({
            role: contract.role,
            contractId: contract.contractId,
            schemaDigest: contract.schemaDigest,
            scriptType: contract.scriptType,
            environmentDigest: contract.environmentDigest,
        })),
    });
}

function packageDescriptorContractIdentity(
    schema: ReturnType<typeof requirePackageToolSchema>,
): WorkflowActionDescriptorContract {
    return {
        contractId: schema.contractId,
        schemaDigest: schema.schemaDigest,
        effectiveSchemaId: schema.effectiveSchemaId,
    };
}

function standalonePackageContracts(
    artifacts: readonly PackageModuleArtifactSnapshot[],
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
    const contracts: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const artifact of artifacts) {
        for (const descriptor of artifact.runtime.descriptors) {
            for (const schema of Object.values(descriptor.schemas)) {
                contracts[schema.contractId] = schema.jsonSchema;
            }
        }
    }
    return contracts;
}

function requirePackageToolSchema(
    tool: LoadedPackageDescriptor<SproutTool>,
    slot: 'input' | 'output',
) {
    return tool.schemas[slot];
}

function packageToolRequiredApproval(
    descriptor: SproutTool,
): NonNullable<SproutTool['approvalFloor']> | null {
    return descriptor.effect === 'mutation' ? descriptor.approvalFloor : null;
}

function samePackageSchemaIdentity(
    schema: ReturnType<typeof requirePackageToolSchema>,
    identity: WorkflowActionDescriptorContract,
): boolean {
    return schema.contractId === identity.contractId
        && schema.schemaDigest === identity.schemaDigest
        && schema.effectiveSchemaId === identity.effectiveSchemaId;
}

function assertToolVisibleToWorkflow(
    visibility: Readonly<{allowedWorkflows?: readonly string[]}> | undefined,
    workflowName: string,
    toolId: string,
): void {
    assertToolWorkflowVisibility(
        visibility,
        workflowName,
        toolId,
        (message) => new WorkflowEngineLaunchError('capability_denied', message),
    );
}

function requireExplicitMutationToolApproval(
    tool: LoadedPackageDescriptor<SproutTool>,
): 'none' | 'normal' | 'critical' {
    if (tool.descriptor.effect === 'read') {
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            `Standalone package mutation tool "${tool.descriptor.id}" is read-only.`,
        );
    }
    return tool.descriptor.approvalFloor;
}

function moduleId(capability: string): string {
    const first = capability.split('.')[0]?.trim();
    return first && first.length > 0 ? first : capability;
}

function dynamicRootDefinition(
    persisted: DynamicWorkflowDefinition,
): ActiveWorkflowDefinition {
    const graph = persisted.definition.compiledGraph;
    const packageRuntimePolicy = {};
    return {
        id: persisted.id,
        catalogSnapshotId: persisted.catalogSnapshotId,
        catalogSnapshotHash: persisted.catalogSnapshotHash,
        packageName: '@sprout/dynamic',
        packageVersion: '1',
        name: graph.name,
        entrypoint: true,
        description: persisted.description,
        goal: graph.goal,
        assistantGuide: graph.assistantGuide,
        sourcePath: `dynamic://${persisted.id}`,
        yamlDigest: persisted.sourceDigest,
        graphDigest: persisted.graphDigest,
        inputSchema: persisted.inputSchema,
        outputSchema: persisted.outputSchema,
        packageRuntimePolicy,
        packagePolicyDigest: stableSha256(packageRuntimePolicy),
        builtAt: persisted.createdAt,
        compiledGraph: graph,
        engineContracts: persisted.definition.engineContracts,
        agents: persisted.definition.agents,
        agentsDigest: persisted.definition.agentsDigest,
        agentBindings: persisted.definition.agentBindings,
        agentBindingsDigest: persisted.definition.agentBindingsDigest,
    };
}

function assertDynamicReachableDefinition(
    current: ActiveWorkflowDefinition,
    stored: DynamicWorkflowReachableDefinition,
): void {
    if (
        current.catalogSnapshotId !== stored.catalogSnapshotId
        || current.catalogSnapshotHash !== stored.catalogSnapshotHash
        || current.packageName !== stored.packageName
        || current.packageVersion !== stored.packageVersion
        || current.name !== stored.name
        || current.graphDigest !== stored.graphDigest
        || stableJson(current.inputSchema) !== stableJson(stored.inputSchema)
        || stableJson(current.outputSchema) !== stableJson(stored.outputSchema)
        || stableJson(current.compiledGraph)
            !== stableJson(stored.definition.compiledGraph)
        || stableJson(current.engineContracts)
            !== stableJson(stored.definition.engineContracts)
        || current.agentsDigest !== stored.definition.agentsDigest
        || stableJson(current.agents) !== stableJson(stored.definition.agents)
        || current.agentBindingsDigest !== stored.definition.agentBindingsDigest
        || stableJson(current.agentBindings)
            !== stableJson(stored.definition.agentBindings)
    ) {
        throw new WorkflowEngineLaunchError(
            'child_workflow_unavailable',
            `Dynamic workflow child "${stored.name}" no longer matches its exact `
            + 'catalog definition.',
        );
    }
}

function collectExternalContractReferences(
    contract: Pick<WorkflowCatalogContract, 'contractId' | 'schema'>,
): string[] {
    const references = new Set<string>();
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        if (typeof value !== 'object' || value === null) return;
        for (const [key, nested] of Object.entries(value)) {
            if (key === '$ref' && typeof nested === 'string' && !nested.startsWith('#')) {
                const contractId = nested.split('#')[0] ?? '';
                const parsed = ContractIdSchema.safeParse(contractId);
                if (!parsed.success) {
                    throw new WorkflowEngineLaunchError(
                        'contract_unavailable',
                        `Contract "${contract.contractId}" contains invalid external reference `
                        + `"${nested}".`,
                        parsed.error,
                    );
                }
                references.add(parsed.data);
                continue;
            }
            visit(nested);
        }
    };
    visit(contract.schema);
    return [...references].sort();
}

export function bundleContractSchema(
    rootContractId: string,
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Readonly<Record<string, unknown>> {
    try {
        return bundleWorkflowContractSchema(rootContractId, contracts);
    } catch (error) {
        throw new WorkflowEngineLaunchError(
            'input_schema_invalid',
            `Workflow input contract "${rootContractId}" cannot be bundled.`,
            error,
        );
    }
}

function admittedDefinitionNodes(
    definition: ActiveWorkflowDefinition,
    reachability: WorkflowEngineReachabilityAttestation,
): CompiledWorkflowNode[] {
    const definitionReachability = requiredDefinitionReachability(
        new Map(reachability.definitions.map((candidate) => [
            candidate.workflowName,
            candidate,
        ])),
        definition.name,
    );
    return definition.compiledGraph.nodes.filter((node) =>
        isWorkflowStepAdmitted(definitionReachability, node.id)
    );
}

async function projectPersistedChildExecutableSnapshot(input: {
    parent: WorkflowEngineExecutableSnapshot;
    childWorkflowName: string;
    acceptedInputs: WorkflowValue;
}): Promise<Pick<
    WorkflowEngineExecutableSnapshot,
    | 'actionBindings'
    | 'agentSnapshots'
    | 'definitions'
    | 'inputValidatorBindings'
    | 'modelDecisions'
    | 'questionResponderBindings'
    | 'reachability'
>> {
    const availableDefinitions = new Map(input.parent.definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    const definitions = new Map<
        string,
        WorkflowEngineExecutableSnapshot['definitions'][number]
    >();
    const reachability = new Map<string, WorkflowEngineDefinitionReachability>();
    const pending: Array<{name: string; inputs: WorkflowValue | undefined}> = [{
        name: input.childWorkflowName,
        inputs: input.acceptedInputs,
    }];
    while (pending.length > 0) {
        const candidate = pending.shift();
        if (candidate === undefined || definitions.has(candidate.name)) continue;
        const definition = availableDefinitions.get(candidate.name);
        if (definition === undefined) {
            throw new WorkflowEngineLaunchError(
                'child_workflow_unavailable',
                `Persisted child snapshot is missing admitted workflow "${candidate.name}".`,
            );
        }
        let definitionReachability: WorkflowEngineDefinitionReachability;
        try {
            definitionReachability = await resolveWorkflowGraphReachabilityAsync({
                graph: definition.graph,
                inputs: candidate.inputs,
            });
        } catch (error) {
            throw new WorkflowEngineLaunchError(
                'input_validation_failed',
                `Workflow "${definition.name}" immutable child reachability could not be resolved.`,
                error,
            );
        }
        definitions.set(definition.name, definition);
        reachability.set(definition.name, definitionReachability);
        for (const childName of admittedChildWorkflowNames(definitionReachability)) {
            if (
                !definitions.has(childName)
                && !pending.some(({name}) => name === childName)
            ) {
                pending.push({name: childName, inputs: undefined});
            }
        }
        pending.sort((left, right) => left.name.localeCompare(right.name));
    }
    const orderedDefinitions = [...definitions.values()].sort((left, right) =>
        left.name.localeCompare(right.name)
    );
    const attestation = buildWorkflowReachabilityAttestation(
        stableSha256(input.acceptedInputs),
        orderedDefinitions.map((definition) =>
            requiredDefinitionReachability(reachability, definition.name)
        ),
    );
    const reachabilityByName = new Map(attestation.definitions.map((definition) => [
        definition.workflowName,
        definition,
    ]));
    const admittedStepKeys = new Set(orderedDefinitions.flatMap((definition) => {
        const definitionReachability = requiredDefinitionReachability(
            reachabilityByName,
            definition.name,
        );
        return definition.graph.nodes
            .filter((node) => isWorkflowStepAdmitted(definitionReachability, node.id))
            .map((node) => `${definition.name}\0${node.id}`);
    }));
    const modelDecisions = input.parent.modelDecisions.filter((decision) =>
        admittedStepKeys.has(`${decision.workflowName}\0${decision.stepId}`)
    );
    const admittedAgentKeys = new Set(modelDecisions.map((decision) =>
        workflowAgentKey(decision.workflowName, decision.agentName)
    ));
    return {
        definitions: orderedDefinitions,
        reachability: attestation,
        modelDecisions,
        agentSnapshots: input.parent.agentSnapshots.filter((snapshot) =>
            admittedAgentKeys.has(workflowAgentKey(snapshot.workflowName, snapshot.name))
        ),
        actionBindings: input.parent.actionBindings.filter((binding) =>
            admittedStepKeys.has(`${binding.workflowName}\0${binding.stepId}`)
        ),
        inputValidatorBindings: input.parent.inputValidatorBindings.filter((binding) =>
            definitions.has(binding.workflowName)
        ),
        questionResponderBindings: input.parent.questionResponderBindings.filter((binding) =>
            admittedStepKeys.has(`${binding.workflowName}\0${binding.stepId}`)
        ),
    };
}

function admittedChildWorkflowNames(
    reachability: WorkflowEngineDefinitionReachability,
): string[] {
    return [
        ...reachability.reachableChildWorkflowNames,
        ...reachability.dynamicChildWorkflowNames,
    ].sort();
}

/**
 * An agent runs with a read-only tool catalog only when every admitted step that
 * references it asks for it; otherwise one full-mode step would inherit the
 * relaxed capability envelope of a read-only one.
 */
function resolveReadOnlyToolModeAgents(
    admittedNodes: readonly CompiledWorkflowNode[],
): Set<string> {
    const readOnly = new Set<string>();
    const full = new Set<string>();
    for (const node of admittedNodes) {
        if (!('agent' in node.definition)) continue;
        const target = node.definition.toolMode === 'read_only' ? readOnly : full;
        target.add(node.definition.agent);
    }
    for (const agentName of full) readOnly.delete(agentName);
    return readOnly;
}

function workflowAgentKey(workflowName: string, agentName: string): string {
    return `${workflowName}\0${agentName}`;
}

function definitionEngineContracts(
    definition: ActiveWorkflowDefinition,
): ActiveWorkflowDefinition['engineContracts'] {
    return (definition as {
        engineContracts?: ActiveWorkflowDefinition['engineContracts'];
    }).engineContracts ?? [];
}

function requiredDefinitionReachability(
    reachability: ReadonlyMap<string, WorkflowEngineDefinitionReachability>,
    workflowName: string,
): WorkflowEngineDefinitionReachability {
    const definition = reachability.get(workflowName);
    if (definition !== undefined) return definition;
    throw new WorkflowEngineLaunchError(
        'child_workflow_unavailable',
        `Workflow "${workflowName}" has no immutable reachability attestation.`,
    );
}

function resolveDefinitionPolicies(
    rootWorkflowName: string,
    definitions: readonly ActiveWorkflowDefinition[],
    rootPolicy: WorkflowRuntimePolicy,
    reachability: WorkflowEngineReachabilityAttestation,
): ReadonlyMap<string, WorkflowRuntimePolicy> {
    const definitionsByName = new Map(definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    const reachabilityByName = new Map(reachability.definitions.map((definition) => [
        definition.workflowName,
        definition,
    ]));
    if (!definitionsByName.has(rootWorkflowName)) {
        throw new WorkflowEngineLaunchError(
            'workflow_not_found',
            `Root workflow "${rootWorkflowName}" is missing from the executable definition set.`,
        );
    }
    const policies = new Map<string, WorkflowRuntimePolicy>([[
        rootWorkflowName,
        rootPolicy,
    ]]);
    const pending = [rootWorkflowName];
    let iterations = 0;
    const iterationLimit = Math.max(1, definitions.length * definitions.length + 1);
    while (pending.length > 0) {
        iterations++;
        if (iterations > iterationLimit) {
            throw new WorkflowEngineLaunchError(
                'child_workflow_unavailable',
                'Child workflow runtime policy graph did not converge.',
            );
        }
        const parentName = pending.shift();
        if (parentName === undefined) continue;
        const parent = definitionsByName.get(parentName);
        const parentPolicy = policies.get(parentName);
        if (parent === undefined || parentPolicy === undefined) {
            throw new WorkflowEngineLaunchError(
                'child_workflow_unavailable',
                `Workflow "${parentName}" is missing from the executable definition set.`,
            );
        }
        const parentReachability = requiredDefinitionReachability(
            reachabilityByName,
            parent.name,
        );
        for (const childName of admittedChildWorkflowNames(parentReachability)) {
            const child = definitionsByName.get(childName);
            if (child === undefined) {
                throw new WorkflowEngineLaunchError(
                    'child_workflow_unavailable',
                    `Child workflow "${childName}" is missing from the executable definition set.`,
                );
            }
            const candidate = reduceWorkflowRuntimePolicy(
                child.compiledGraph.runtimePolicy,
                child.packageRuntimePolicy,
                runtimePolicyAsReduction(parentPolicy),
            );
            const existing = policies.get(childName);
            const effective = existing === undefined
                ? candidate
                : reduceWorkflowRuntimePolicy(existing, runtimePolicyAsReduction(candidate));
            if (existing !== undefined && stableJson(existing) === stableJson(effective)) continue;
            policies.set(childName, effective);
            if (!pending.includes(childName)) pending.push(childName);
        }
    }
    return policies;
}

/**
 * A parent policy expressed as a reduction for its children.
 *
 * `parallelSteps` is deliberately not carried across the boundary. It answers
 * "how many steps of *this* graph may run at once" — a workflow declares `1`
 * because its own steps share a writable workspace, which says nothing about a
 * child that keeps its own. Propagating it also leaked across siblings: a
 * definition reachable from two parents took the minimum of both, so a
 * permissive caller inherited a strict caller's limit. Every other budget —
 * tokens, wall clock, tool calls — remains inherited, because those are shared
 * for real.
 */
function runtimePolicyAsReduction(
    policy: WorkflowRuntimePolicy,
): z.input<typeof WorkflowRuntimePolicyReductionSchema> {
    const {parallelSteps: _parallelSteps, ...inheritedLimits} = policy.limits;
    return {
        limits: inheritedLimits,
        retry: {
            readOnlyRetries: policy.retry.readOnlyRetries,
            agentOutputRetries: policy.retry.agentOutputRetries,
            mutationRetries: policy.retry.mutationRetries,
        },
        dependencyWait: {
            maxSuspendedMs: policy.dependencyWait.maxSuspendedMs,
        },
        exhaustion: policy.exhaustion,
    };
}

function requiredDefinitionPolicy(
    policies: ReadonlyMap<string, WorkflowRuntimePolicy>,
    workflowName: string,
): WorkflowRuntimePolicy {
    const policy = policies.get(workflowName);
    if (policy !== undefined) return policy;
    throw new WorkflowEngineLaunchError(
        'child_workflow_unavailable',
        `Workflow "${workflowName}" has no resolved runtime policy.`,
    );
}

function workflowStepIntegrationAliases(
    definition: CompiledWorkflowNode['definition'],
    routing: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
    const mappings = 'integrations' in definition && definition.integrations !== undefined
        ? definition.integrations
        : {};
    return Object.fromEntries(Object.entries(mappings).map(([provider, alias]) => [
        provider,
        routing[alias] ?? alias,
    ]));
}

function resolveWorkflowIntegrationAliasRouting(
    rootWorkflowName: string,
    definitions: readonly ActiveWorkflowDefinition[],
    reachability: WorkflowEngineReachabilityAttestation,
): ReadonlyMap<string, Readonly<Record<string, string>>> {
    const definitionsByName = new Map(definitions.map((definition) => [
        definition.name,
        definition,
    ]));
    const root = definitionsByName.get(rootWorkflowName);
    if (root === undefined) {
        throw new WorkflowEngineLaunchError(
            'admission_failed',
            `Executable closure has no root workflow "${rootWorkflowName}".`,
        );
    }
    const routing = new Map<string, Readonly<Record<string, string>>>([[
        root.name,
        canonicalIntegrationAliasRouting(Object.keys(root.compiledGraph.integrations).map((alias) => [
            alias,
            alias,
        ])),
    ]]);
    const pending = [root];
    while (pending.length > 0) {
        const current = pending.shift();
        if (current === undefined) break;
        const currentRouting = requiredWorkflowIntegrationAliasRouting(routing, current.name);
        for (const node of admittedDefinitionNodes(current, reachability)) {
            for (const target of compiledChildWorkflowTargets(node)) {
                const child = definitionsByName.get(target.workflowName);
                if (child === undefined) continue;
                const childRouting = canonicalIntegrationAliasRouting(
                    Object.entries(child.compiledGraph.integrations).map(([childAlias, provider]) => {
                        const parentAlias = integrationAliasValue(target.mapping, childAlias);
                        const rootAlias = parentAlias === undefined
                            ? undefined
                            : integrationAliasValue(currentRouting, parentAlias);
                        if (
                            parentAlias === undefined
                            || rootAlias === undefined
                            || integrationAliasValue(
                                current.compiledGraph.integrations,
                                parentAlias,
                            ) !== provider
                        ) {
                            throw new WorkflowEngineLaunchError(
                                'admission_failed',
                                `Workflow "${current.name}" cannot route child "${child.name}" `
                                + `integration alias "${childAlias}" to the root workflow.`,
                            );
                        }
                        return [childAlias, rootAlias];
                    }),
                );
                const previous = routing.get(child.name);
                if (previous !== undefined) {
                    if (stableJson(previous) !== stableJson(childRouting)) {
                        throw new WorkflowEngineLaunchError(
                            'admission_failed',
                            `Executable closure maps child workflow "${child.name}" integrations inconsistently.`,
                        );
                    }
                    continue;
                }
                routing.set(child.name, childRouting);
                pending.push(child);
            }
        }
    }
    return routing;
}

function requiredWorkflowIntegrationAliasRouting(
    routing: ReadonlyMap<string, Readonly<Record<string, string>>>,
    workflowName: string,
): Readonly<Record<string, string>> {
    const value = routing.get(workflowName);
    if (value !== undefined) return value;
    throw new WorkflowEngineLaunchError(
        'admission_failed',
        `Executable closure has no integration routing for workflow "${workflowName}".`,
    );
}

function canonicalIntegrationAliasRouting(
    entries: Iterable<readonly [string, string]>,
): Readonly<Record<string, string>> {
    return Object.fromEntries([...entries].sort(([left], [right]) => left.localeCompare(right)));
}

function integrationAliasValue(
    mapping: Readonly<Record<string, string>>,
    alias: string,
): string | undefined {
    const value: unknown = mapping[alias];
    return typeof value === 'string' ? value : undefined;
}

function compiledChildWorkflowTargets(
    node: CompiledWorkflowNode,
): readonly Readonly<{workflowName: string; mapping: Readonly<Record<string, string>>}>[] {
    const definition = node.definition;
    if ('workflow' in definition) {
        return [{workflowName: definition.workflow, mapping: workflowStepIntegrationAliases(definition)}];
    }
    if ('forEach' in definition) {
        return [{
            workflowName: definition.forEach.workflow,
            mapping: definition.forEach.integrations ?? {},
        }];
    }
    if ('repeat' in definition) {
        return [{
            workflowName: definition.repeat.workflow,
            mapping: definition.repeat.integrations ?? {},
        }];
    }
    if (!('branch' in definition)) return [];
    return [
        ...definition.branch.cases.map((branchCase) => branchCase.target),
        ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
    ].flatMap((target) => 'workflow' in target
        ? [{workflowName: target.workflow, mapping: target.integrations ?? {}}]
        : []);
}

function executableIntegrationRoutingError(
    rootWorkflowName: string,
    definitions: ReadonlyMap<string, z.infer<typeof WorkflowEngineExecutableDefinitionSchema>>,
    reachability: WorkflowEngineReachabilityAttestation,
): string | null {
    const root = definitions.get(rootWorkflowName);
    if (root === undefined) return `must include root workflow "${rootWorkflowName}"`;
    const routing = new Map<string, Readonly<Record<string, string>>>([[
        root.name,
        canonicalIntegrationAliasRouting(Object.keys(root.graph.integrations).map((alias) => [
            alias,
            alias,
        ])),
    ]]);
    const pending = [root];
    while (pending.length > 0) {
        const current = pending.shift();
        if (current === undefined) break;
        const currentRouting = routing.get(current.name);
        if (currentRouting === undefined) return `has no alias routing for workflow "${current.name}"`;
        const currentReachability = reachability.definitions.find((candidate) =>
            candidate.workflowName === current.name
        );
        if (currentReachability === undefined) {
            return `has no reachability attestation for workflow "${current.name}"`;
        }
        const admittedStepIds = new Set([
            ...currentReachability.reachableStepIds,
            ...currentReachability.dynamicStepIds,
        ]);
        for (const node of current.graph.nodes) {
            if (!admittedStepIds.has(node.id)) continue;
            for (const target of compiledChildWorkflowTargets(node)) {
                const child = definitions.get(target.workflowName);
                if (child === undefined) continue;
                const expectedAliases = Object.keys(child.graph.integrations).sort();
                const actualAliases = Object.keys(target.mapping).sort();
                if (stableJson(expectedAliases) !== stableJson(actualAliases)) {
                    return `has an invalid integration mapping from "${current.name}" to child "${child.name}"`;
                }
                const childRoutingEntries: Array<readonly [string, string]> = [];
                for (const childAlias of expectedAliases) {
                    const parentAlias = integrationAliasValue(target.mapping, childAlias);
                    const rootAlias = parentAlias === undefined
                        ? undefined
                        : integrationAliasValue(currentRouting, parentAlias);
                    if (
                        rootAlias === undefined
                        || parentAlias === undefined
                        || integrationAliasValue(current.graph.integrations, parentAlias)
                            !== integrationAliasValue(child.graph.integrations, childAlias)
                    ) {
                        return `cannot route child alias "${childAlias}" from workflow "${child.name}" to the root`;
                    }
                    childRoutingEntries.push([childAlias, rootAlias]);
                }
                const childRouting = canonicalIntegrationAliasRouting(childRoutingEntries);
                const previous = routing.get(child.name);
                if (previous !== undefined) {
                    if (stableJson(previous) !== stableJson(childRouting)) {
                        return `maps child workflow "${child.name}" integrations inconsistently`;
                    }
                    continue;
                }
                routing.set(child.name, childRouting);
                pending.push(child);
            }
        }
    }
    for (const definition of definitions.values()) {
        const expected = routing.get(definition.name);
        if (expected === undefined) {
            return `has no root alias route for executable workflow "${definition.name}"`;
        }
        if (stableJson(definition.integrationAliasRouting) !== stableJson(expected)) {
            return `does not retain exact integration alias routing for workflow "${definition.name}"`;
        }
        for (const [alias, rootAlias] of Object.entries(expected)) {
            if (root.graph.integrations[rootAlias] === definition.graph.integrations[alias]) continue;
            return `routes workflow "${definition.name}" alias "${alias}" to an incompatible root provider`;
        }
    }
    return null;
}

/**
 * `catalog-v1` launch approval subjects are always self-rooted at the run that carries them:
 * `launch()` seeds them with the launched run id and `launchPersistedChildFromSnapshot` re-attests
 * every persisted child with `rootWorkflowRunId = childRunId`, so a nested persisted child is the
 * root of its own launch approval. `dynamic-v1` subjects are inherited byte-identically from the
 * dynamically launched run, so they stay pinned to the lineage root.
 */
function launchApprovalSubjectRootRunId(
    source: WorkflowEngineExecutableSource['type'],
    runId: string,
    lineageRoot: Readonly<{workflowRunId: string}>,
): string {
    return source === 'dynamic-v1' ? lineageRoot.workflowRunId : runId;
}

function childExecutableSource(
    parentSource: WorkflowEngineExecutableSource,
    childDefinition: z.infer<typeof WorkflowEngineExecutableDefinitionSchema>,
): WorkflowEngineExecutableSource {
    if (parentSource.type === 'dynamic-v1') return parentSource;
    if (childDefinition.workflowConfigId === null) {
        throw new WorkflowEngineLaunchError(
            'persistence_failed',
            `Catalog child workflow "${childDefinition.name}" has no catalog config identity.`,
        );
    }
    return {
        type: 'catalog-v1',
        workflowConfigId: childDefinition.workflowConfigId,
    };
}

function workflowRunSourceMetadata(source: WorkflowEngineExecutableSource): Pick<
    WorkflowRunEntity,
    | 'workflowSource'
    | 'workflowConfigId'
    | 'dynamicWorkflowDefinitionId'
    | 'dynamicWorkflowDefinitionDigest'
> {
    if (source.type === 'catalog-v1') {
        return {
            workflowSource: 'catalog',
            workflowConfigId: source.workflowConfigId,
            dynamicWorkflowDefinitionId: null,
            dynamicWorkflowDefinitionDigest: null,
        };
    }
    return {
        workflowSource: 'dynamic',
        workflowConfigId: null,
        dynamicWorkflowDefinitionId: source.definitionId,
        dynamicWorkflowDefinitionDigest: source.digest,
    };
}

function parseStoredEnvelope(
    run: WorkflowRunEntity,
): WorkflowResultEnvelope<unknown> {
    try {
        return WorkflowResultEnvelopeSchema.parse(
            JSON.parse(run.resultEnvelopeJson) as unknown,
        ) as WorkflowResultEnvelope<unknown>;
    } catch (error) {
        throw new WorkflowEngineLaunchError(
            'persistence_failed',
            `Workflow run "${run.id}" result envelope is invalid.`,
            error,
        );
    }
}

function parseStoredWorkflowValue(
    value: string,
    label: string,
    runId: string,
): WorkflowValue {
    try {
        return WorkflowValueSchema.parse(JSON.parse(value) as unknown);
    } catch (error) {
        throw new WorkflowEngineLaunchError(
            'persistence_failed',
            `Workflow run "${runId}" stored ${label} are invalid.`,
            error,
        );
    }
}
