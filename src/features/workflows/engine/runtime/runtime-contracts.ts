import type {AgentProviderBudgetHooks} from '../../../agents/runtime/agent.service';
import type {
    ContinuationBinding,
    ContinuationOutcome,
    ContinuationRequest,
} from '../../../agents/llm/continuations/continuation.contracts';
import type {BoundIntegrationCredentials} from '../../../identity/auth/user-context';
import type {McpRuntimeToolBudgetHooks} from '../../../mcp/contracts/mcp-tool.types';
import type {AgentToolMode} from '../../../mcp/tools/tool-mode';
import type {WorkflowCredentialSelection} from '@sprout/sdk';
import type {
    WorkflowEngineAgentSnapshot,
    WorkflowEngineApprovalAdmission,
    WorkflowEngineModelDecision,
} from '../workflow-engine-launch.service';
import type {
    PackageModuleArtifactSnapshot,
} from '../../catalog/package-module-loader';
import type {
    PackageInvocationConfigSnapshot,
} from '../../catalog/package-invocation-config';
import type {CompiledWorkflowToolDescriptor} from '../compiler';
import type {
    WorkflowAgentRuntimeMount,
} from '../../../agent-configs/schemas/agent-config.schema';

export const WORKFLOW_ENGINE_TOOL_ADAPTER = Symbol('WORKFLOW_ENGINE_TOOL_ADAPTER');
export const WORKFLOW_ENGINE_AGENT_ADAPTER = Symbol('WORKFLOW_ENGINE_AGENT_ADAPTER');

export type WorkflowEngineAdapterContext = {
    runId: string;
    workflowName: string;
    stepId: string;
    userId: string | null;
    teamId: string | null;
    context: Readonly<Record<string, unknown>>;
    connectionBindings: Readonly<Record<string, unknown>>;
    integrationAliases: Readonly<Record<string, string>>;
    executionEpoch: number;
    leaseToken: string;
    stepAttemptId: number;
    runStartedAt: string | null;
    catalogSnapshotId: string;
    packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
    packageInvocationConfigs: readonly PackageInvocationConfigSnapshot[];
    workflowDigest: string;
    capabilityDigest: string;
    policyDigest: string;
    approvalAdmission: WorkflowEngineApprovalAdmission;
    rootWorkflowSource: 'catalog-v1' | 'dynamic-v1';
    signal: AbortSignal;
};

export type WorkflowEngineStepCredentialAuthority = {
    selectors: WorkflowCredentialSelection;
    boundCredentials: BoundIntegrationCredentials;
};

export type WorkflowEngineToolAdapterInput = WorkflowEngineAdapterContext & {
    toolName: string;
    data: Record<string, unknown>;
    descriptor: CompiledWorkflowToolDescriptor;
};

export interface WorkflowEngineToolAdapter {
    execute(input: WorkflowEngineToolAdapterInput): Promise<unknown>;
}

export type WorkflowEngineAgentAdapterInput = WorkflowEngineAdapterContext & {
    agentName: string;
    data: Record<string, unknown>;
    modelDecision: WorkflowEngineModelDecision;
    agentSnapshot: WorkflowEngineAgentSnapshot;
    outputSchema: Readonly<Record<string, unknown>>;
    continuation: ContinuationRequest;
    continuationBinding: ContinuationBinding;
    providerBudget: AgentProviderBudgetHooks;
    toolBudget: McpRuntimeToolBudgetHooks;
    runtimeMounts?: readonly WorkflowAgentRuntimeMount[];
    memoryDelivery?: readonly MemoryDeliveryArtifact[];
    communication?: Readonly<{
        rooms: readonly string[];
    }>;
    toolMode?: AgentToolMode;
    delegates?: readonly string[];
};

export type WorkflowEngineAgentAdapterResult = {
    output: unknown;
    continuation: ContinuationOutcome;
};

export class WorkflowEngineAgentRetryableError extends Error {
    override readonly name = 'WorkflowEngineAgentRetryableError';

    public constructor(
        message: string,
        public readonly reason: 'structured_output' | 'classified_retryable',
        public readonly cause?: unknown,
    ) {
        super(message);
    }
}

export interface WorkflowEngineAgentAdapter {
    execute(input: WorkflowEngineAgentAdapterInput): Promise<WorkflowEngineAgentAdapterResult>;
}
import type {MemoryDeliveryArtifact} from '../../../../shared/contracts/memory-delivery';
