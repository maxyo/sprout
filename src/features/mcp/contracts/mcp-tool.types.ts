import type {Socket} from 'node:net';
import type {RunMode} from '../../../shared/contracts/app.types';
import type {ModuleRegistrationRef} from '../../modules';
import type {PackageRuntimeBinding} from '../../workflows/catalog/package-module-loader';
import type {
    IntegrationProviderId,
    McpAgentConfig as SdkMcpAgentConfig,
    McpToolContext as SdkMcpToolContext,
    McpToolDefinition as SdkMcpToolDefinition,
    ToolSurface,
} from '@sprout/sdk';
import type {MemoryEvidenceRegistry, MemoryReviewConfirmationEvidence} from '../../../shared/contracts/memory-evidence';
import type {AgentToolMode} from '../tools/tool-mode';
import type {WorkflowDurableActionOutcomeError} from '../../workflows/runtime/workflow-recovery-required.error';

export type McpSocketHandlerHooks = {
    signal?: AbortSignal;
    onDurableActionOutcome?: (error: WorkflowDurableActionOutcomeError) => void;
};

export type McpSocketHandler = (socket: Socket, hooks?: McpSocketHandlerHooks) => Promise<void>;

export {
    ChannelKindSchema,
    McpChatContextSchema,
    McpToolArgRuleSchema,
    McpToolAnnotationsSchema,
    McpToolContextSchema,
    McpToolGrantSchema,
    McpToolPolicySchema,
    McpToolVisibilitySchema,
    McpWorkflowCatalogSchema,
    McpWorkflowRunContextSchema,
    ToolApprovalLevelSchema,
    ToolArgPrimitiveSchema,
    ToolRedactionSchema,
    WorkflowCredentialSelectionSchema,
    WorkflowCredentialSelectorSchema,
} from '@sprout/sdk';
export type {
    ApprovalLevel,
    McpChatContext,
    McpToolArgRule,
    McpToolAnnotations,
    McpToolGrant,
    McpToolPolicy,
    McpToolVisibility,
    McpWorkflowCatalog,
    McpWorkflowRunContext,
    ToolApproval,
    ToolApprovalFloor,
    ToolApprovalResolver,
    ToolEffect,
    ToolRedaction,
    ToolSurface,
} from '@sprout/sdk';

/** Engine-derived evidence that is never supplied by an MCP caller or model. */
export type McpToolContext = SdkMcpToolContext & Readonly<{
    memoryReviewConfirmations?: readonly MemoryReviewConfirmationEvidence[];
    memoryEvidenceRegistry?: MemoryEvidenceRegistry;
    toolMode?: AgentToolMode;
    delegates?: readonly string[];
}>;

export type McpToolDefinition = SdkMcpToolDefinition & {
    module?: ModuleRegistrationRef;
    packageRuntime?: PackageMcpToolRuntime;
};

export type PackageMcpToolMutationRuntime = Readonly<{
    toolId: string;
    toolBinding: PackageRuntimeBinding & Readonly<{kind: 'tool'}>;
    capabilityDigest: string;
    requiredApproval: 'none' | 'normal' | 'critical';
    requiredIntegrations: readonly IntegrationProviderId[];
}>;

export type PackageMcpToolRuntime = Readonly<{
    toolBinding: PackageRuntimeBinding;
    surfaces: readonly ToolSurface[];
    mutation?: PackageMcpToolMutationRuntime;
    parseInput(input: unknown): unknown;
    parseOutput(output: unknown): unknown;
}>;

export type McpAgentConfig = Omit<SdkMcpAgentConfig, 'mode' | 'tools'> & {
    tools: McpToolDefinition[];
    mode: RunMode;
    approvalOverrides?: Readonly<Record<string, 'normal' | 'critical'>>;
};

export type McpRuntimeToolBudgetHooks = {
    reserve(input: {
        toolName: string;
        input: unknown;
    }): Promise<{reservationId: string}>;
    settle(reservationId: string, output: unknown): Promise<void>;
    chargeUnknown(reservationId: string, error: unknown): Promise<void>;
};
