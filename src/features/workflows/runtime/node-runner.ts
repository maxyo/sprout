import type {AgentConfig} from '../../agent-configs/schemas/agent-config.schema';
import type {McpWorkflowRunContext} from '@sprout/sdk';
import type {WorkflowCredentialSelection} from '../../identity/auth/team-credential.types';
import type {AgentProgressObserver} from '../../agents/runtime/base-agent';
import type {PackageModuleArtifactSnapshot} from '../catalog/package-module-loader';
import type {
    PackageInvocationConfigSnapshot,
} from '../catalog/package-invocation-config';

export type NodeRunnerContext = {
    runId: string;
    teamId?: string;
    context: Record<string, unknown>;
    signal?: AbortSignal;
    maxOutputTokens?: number;
    idempotencyKey?: string;
    nodeId?: string;
    runStartedAt?: string;
    executionEpoch?: number;
    executionPhase?: string;
    recoveryDepth?: number;
    agentProgress?: AgentProgressObserver;
    credentials?: WorkflowCredentialSelection;
    workflow?: {
        agents: Record<string, AgentConfig>;
        workflowName?: string;
        workflowRun?: McpWorkflowRunContext;
        workflowStack?: string[];
        engineBinding?: {
            stepAttemptId: number;
            catalogSnapshotId: string;
            packageModuleArtifacts: readonly PackageModuleArtifactSnapshot[];
            packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
        };
    };
};
