import type {EvalWorkflowCheckpointSpec, EvalWorkflowCheckpointResult} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import {request} from 'undici';
import {EvalGitLabDiscussionsRequestSchema, EvalGitLabDiscussionsReceiptSchema,
    type EvalGitLabDiscussionsRequest, type EvalGitLabDiscussionsReceipt} from '../overlay/src/eval/eval-gitlab-discussions.schemas';
import type {AgentRuntimeDiagnosticEvent} from '../../../src/platform/diagnostics/agent-runtime-diagnostics';
import {TransportCursorSchema, TransportSnapshotSchema, type TransportSnapshot} from '../overlay/src/eval/eval-transport-diagnostics';
import type {
    RunPromptMetadataV1,
} from '../../../src/features/agents/llm/run-prompt-metadata';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';
import type {WorkflowResultEnvelope} from '../../../src/features/workflows/engine/result-envelope';
import type {
    WorkflowEngineLaunchErrorCode,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {ContinuationIdSchema} from '../../../src/features/agents/llm/continuations/continuation.contracts';
import {EVAL_REQUEST_TIMEOUT_HEADER} from '../overlay/src/eval/eval-request-lifetime';
import {
    EvalWorkflowEvidenceRequestSchema,
    EvalWorkflowEvidenceResponseSchema,
    type EvalWorkflowEvidenceRequest,
    type EvalWorkflowEvidenceResponse,
} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import {
    EvalWorkflowDiagnosticsRequestSchema,
    EvalWorkflowDiagnosticsSchema,
    type EvalWorkflowDiagnostics,
    type EvalWorkflowDiagnosticsRequest,
} from '../overlay/src/eval/eval-workflow-diagnostics.schemas';
import {
    EvalWorkflowMemoryFixtureRequestSchema,
    EvalWorkflowMemoryFixtureResponseSchema,
    type EvalWorkflowMemoryFixtureRequest,
    type EvalWorkflowMemoryFixtureResponse,
} from '../overlay/src/eval/eval-workflow-memory-fixture.schemas';
import {
    EvalCredentialReferenceSchema,
    EvalCredentialSeedRequestSchema,
    type EvalCredentialReference,
    type EvalCredentialKind,
    type EvalCredentialSeedRequest,
    type EvalRuntimeMode,
} from '../overlay/src/eval/eval-request-contracts';

export type {
    EvalCredentialKind,
    EvalCredentialReference,
    EvalCredentialSeedRequest,
    EvalRuntimeMode,
};

export type EvalApprovalScriptRequest = {
    default: 'approve' | 'deny';
    sequence?: Array<'approve' | 'deny' | {comment: string}>;
};

export type EvalPrincipalRequest = {
    userId: string;
    teamId?: string;
};

export type EvalRunRequest = EvalCredentialReference & {
    agentName: string;
    prompt: string;
    observedAt?: string;
    sourceContinuationId?: string;
    /** Case-declared principal. Minted per trial so trials inside one cell stay isolated. */
    principal?: EvalPrincipalRequest;
    /** Starts a distinct runtime conversation. Omit to stay in the principal's default session. */
    sessionKey?: string;
    approvals?: EvalApprovalScriptRequest;
    workspace?: {
        userId: string;
        workflowRunId: string;
        workflowName: string;
        storage: {
            name: string;
            owner: {kind: 'workflow'; id: string};
        };
        path: string;
    };
};

export type EvalRunResponse = {
    success: boolean;
    result: string;
    continuationId: string | null;
    runId: number | null;
    tokenUsage: {
        inputTokens: number | null;
        cachedInputTokens: number | null;
        outputTokens: number | null;
    } | null;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct' | 'agent' | null;
};

export type EvalWorkflowRunRequest = EvalCredentialReference & {
    userId?: string;
    teamId?: string;
    runId?: string;
    workflowName: string;
    inputs: Record<string, WorkflowValue>;
    approvals?: EvalApprovalScript;
    /** Structured answers for the run's local agents, keyed by agent name. */
    agentOutputs?: Record<string, WorkflowValue>;
    initialAgentOutputs?: Record<string, WorkflowValue>;
    retainWorkflowStorages?: boolean;
    checkpoint?: EvalWorkflowCheckpointSpec;
};

export type EvalTerminalWorkflowResultEnvelope = Extract<
    WorkflowResultEnvelope<unknown>,
    {status: 'completed' | 'failed' | 'cancelled' | 'recovery_required'}
>;

export type EvalWorkflowAgentRunTelemetry = {
    runId: number;
    agent: string;
    workflowNodeId: string | null;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct' | 'agent' | null;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    cachedInputStatus: 'unavailable' | 'unsupported' | 'zero' | 'actual' | null;
    cachedInputSource: string | null;
    promptMetadata: RunPromptMetadataV1 | null;
    failure?: {
        code: string;
        message: string;
    } | null;
};

export type EvalWorkflowTerminalResponse = {
    kind: 'terminal';
    workflowName: string;
    workflowConfigId: string;
    catalogSnapshotId: string;
    catalogSnapshotHash: string;
    workflowGraphHash: string;
    requestedRuntimeMode: EvalRuntimeMode;
    envelope: EvalTerminalWorkflowResultEnvelope;
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    /** How often each scripted agent answered, so an unused script fails loudly. */
    scriptedAgentUses: Record<string, number>;
};

export type EvalWorkflowCheckpointResponse = Omit<EvalWorkflowTerminalResponse, 'kind' | 'envelope'> & {
    kind: 'checkpoint';
    envelope: WorkflowResultEnvelope<unknown> & {status: 'waiting'};
    checkpoint: EvalWorkflowCheckpointResult;
};

export type EvalWorkflowLaunchErrorResponse = {
    kind: 'launch_error';
    workflowName: string;
    requestedRuntimeMode: EvalRuntimeMode;
    error: {
        code: WorkflowEngineLaunchErrorCode;
        message: string;
    };
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    scriptedAgentUses: Record<string, number>;
};

export type EvalWorkflowRunResponse =
    | EvalWorkflowTerminalResponse
    | EvalWorkflowCheckpointResponse
    | EvalWorkflowLaunchErrorResponse;

export type EvalWorkflowStepOutput = {
    stepId: string;
    status: string;
    output: unknown;
};

export type EvalTraceRun = {
    id: number;
    agent: string;
    provider: string | null;
    model: string | null;
    reasoningEffort: string | null;
    credentialSource: string | null;
    mode: 'direct' | 'agent' | null;
    status: string;
    continuationId: string | null;
    scopeSource: string | null;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    createdAt: string;
    updatedAt: string;
};

export type EvalTraceToolCall = {
    id?: number;
    runId: number | null;
    agentName?: string;
    toolName: string;
    params: unknown;
    response: unknown;
    status: string;
    errorType: string | null;
    durationMs: number | null;
    createdAt: string;
};

export type EvalTraceContinuation = {
    continuationId: string;
    parentContinuationId: string | null;
    usage: string;
    provider: string;
    model: string;
    runtimeMode: string;
    agentName: string;
    scopeId: string | null;
    scopeSource: string | null;
    principalUserId: string | null;
    credentialOwnerUserId: string | null;
    teamId: string | null;
    credentialSource: string | null;
    stateKind: string | null;
    itemCount: number;
    itemKinds: string[];
    filePaths: string[];
    totalContentBytes: number;
    stateJson: string | null;
    decodedText: string;
    createdAt: string;
    expiresAt: string;
};

export type EvalTrace = {
    runtimeDiagnostics?: {
        captureEnabled: true;
        totalEvents: number;
        truncated: boolean;
        events: AgentRuntimeDiagnosticEvent[];
    };
    run: EvalTraceRun;
    continuation: EvalTraceContinuation | null;
    toolCalls: EvalTraceToolCall[];
};

type EvalDynamicWorkflowRunCommonResponse = {
    requestedRuntimeMode: EvalRuntimeMode;
    userId: string;
    assistant: {
        success: boolean;
        result: string;
        runId: number;
        continuationId: string;
        actualRuntimeMode: 'direct' | 'agent' | null;
    };
    runTree: Array<{
        runId: number;
        parentRunId: number | null;
        agent: string;
        toolCalls: EvalTraceToolCall[];
    }>;
    businessState: unknown | null;
    approvalSubjects: Array<{kind: string; level: string | null; status: string}>;
    agentMcpCalls: EvalAgentMcpCall[];
    agentMcpCallsTruncated: boolean;
    controls?: EvalDynamicWorkflowControlResult[];
};

export type EvalDynamicWorkflowControlResult = {
    id: string;
    dynamicWorkflowDefinitionId: string | null;
    inputs: Record<string, WorkflowValue> | null;
    workflowRunId: string | null;
    workflow: WorkflowResultEnvelope<unknown> | null;
    runTree: EvalDynamicWorkflowRunCommonResponse['runTree'];
    businessState: unknown | null;
    approvalSubjects: EvalDynamicWorkflowRunCommonResponse['approvalSubjects'];
    agentMcpCalls: EvalAgentMcpCall[];
    agentMcpCallsTruncated: boolean;
    error: string | null;
};

export type EvalBusinessControl = {
    jira?: {existingIssues: Array<{id: string; key: string; fields: Record<string, WorkflowValue>}>};
};

export type EvalAgentMcpCall = {
    runId: number;
    agentName: string;
    provider: string | null;
    server: string;
    operation: string;
    input: unknown;
    output: unknown;
    status: 'success';
};

export type EvalDynamicWorkflowRunResponse =
    | EvalDynamicWorkflowRunCommonResponse & {
        kind: 'orchestration_failed';
        workflowRunId: null;
        workflow: null;
        error: string;
    }
    | EvalDynamicWorkflowRunCommonResponse & {
        kind: 'terminal';
        workflowRunId: string;
        workflow: WorkflowResultEnvelope<unknown>;
        error: null;
    };

export type EvalDynamicWorkflowRunRequest = EvalCredentialReference & {
    prompt: string;
    approvals?: EvalApprovalScriptRequest;
    controls?: Array<{id: string; inputs?: Record<string, WorkflowValue>; business?: EvalBusinessControl}>;
    gitlab?: {
        fixture: string;
        patch?: string;
        patches?: string[];
        scenario: Record<string, unknown>;
    };
    business?: {
        jira?: {
            project: string;
            existingIssues?: Array<{id: string; key: string; fields: Record<string, WorkflowValue>}>;
            connections?: Array<{connectionAlias: string; accountId?: string}>;
        };
    };
};

export type EvalCredentialSeedResponse = {
    provider: EvalCredentialReference['provider'];
    credentialKind: EvalCredentialKind;
    ownerUserId: string;
    seeded: 'created' | 'existing';
};

export async function postEvalCredentials(
    baseUrl: string,
    body: EvalCredentialSeedRequest,
    timeoutMs: number,
): Promise<EvalCredentialSeedResponse> {
    return requestJson(`${baseUrl}/eval/credentials`, {
        method: 'POST',
        body: EvalCredentialSeedRequestSchema.parse(body),
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalDynamicWorkflow(
    baseUrl: string,
    body: EvalDynamicWorkflowRunRequest,
    timeoutMs: number,
): Promise<EvalDynamicWorkflowRunResponse> {
    return requestJson(`${baseUrl}/eval/dynamic-workflow`, {
        method: 'POST',
        body: {
            prompt: body.prompt,
            ...evalCredentialReference(body),
            approvals: body.approvals,
            gitlab: body.gitlab,
            business: body.business,
            controls: body.controls,
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalRun(
    baseUrl: string,
    body: EvalRunRequest,
    timeoutMs: number,
): Promise<EvalRunResponse> {
    const sourceContinuationId = body.sourceContinuationId === undefined
        ? undefined
        : ContinuationIdSchema.parse(body.sourceContinuationId);
    return requestJson(`${baseUrl}/eval/run`, {
        method: 'POST',
        body: {
            agentName: body.agentName,
            prompt: body.prompt,
            ...(body.observedAt === undefined ? {} : {observedAt: body.observedAt}),
            ...evalCredentialReference(body),
            ...(sourceContinuationId === undefined ? {} : {sourceContinuationId}),
            ...(body.principal === undefined ? {} : {principal: body.principal}),
            ...(body.sessionKey === undefined ? {} : {sessionKey: body.sessionKey}),
            approvals: body.approvals,
            workspace: body.workspace,
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export type EvalConversationReplayRequest = EvalCredentialReference & {
    agentName: string;
    principal: EvalPrincipalRequest;
    sessionKey: string;
    sourceSessionId: string;
    turnId: string;
    completion: {mode: 'importedAssistant' | 'generateAssistant'};
    sourceContinuationId?: string;
    messages: Array<{
        messageId: string;
        role: 'user' | 'assistant';
        content: string;
        observedAt: string;
        sessionNumber: number;
        messageNumber: number;
    }>;
};

export type EvalConversationReplayResponse = {
    turnId: string;
    runId: number;
    continuationId: string;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct';
    result: string;
    tokenUsage: {
        inputTokens: number | null;
        cachedInputTokens: number | null;
        outputTokens: number | null;
    } | null;
    completion: {mode: 'importedAssistant' | 'generateAssistant'};
};

export async function postEvalConversationReplay(
    baseUrl: string,
    body: EvalConversationReplayRequest,
    timeoutMs: number,
): Promise<EvalConversationReplayResponse> {
    return requestJson(`${baseUrl}/eval/conversation/replay`, {
        method: 'POST',
        body: {
            agentName: body.agentName,
            ...evalCredentialReference(body),
            principal: body.principal,
            sessionKey: body.sessionKey,
            sourceSessionId: body.sourceSessionId,
            turnId: body.turnId,
            completion: body.completion,
            sourceContinuationId: body.sourceContinuationId,
            messages: body.messages,
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export type EvalFormationJobResponse =
    | {status: 'missing'; sourceRunId: number}
    | {
        status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed';
        sourceRunId: number;
        reconcileModel: string;
        candidates?: ReadonlyArray<{
            ref?: string;
            entity: string;
            evidenceRefs: readonly string[];
            subjectRefs: readonly string[];
            observation: 'current' | 'historical' | 'recalled' | null;
            subjectKind: 'refs' | 'team' | null;
            diagnostic?: Record<string, unknown>;
        }>;
        evidenceRegistry?: {entries: ReadonlyArray<{
            ref: string;
            role?: 'user' | 'assistant';
            author?: {ref: string};
            observedAt?: string;
        }>};
        decisions: Array<{ref: string; action: 'ADD' | 'UPDATE' | 'NOOP' | 'INVALIDATE'}>;
        records: Array<{
            ref: string;
            action: 'ADD' | 'UPDATE' | 'NOOP' | 'INVALIDATE';
            outcome: string;
        }>;
        publishedEntryCount: number | null;
        errorCode: string | null;
        errorMessage?: string | null;
    };

export async function getEvalFormationJob(
    baseUrl: string,
    sourceRunId: number,
    timeoutMs: number,
): Promise<EvalFormationJobResponse> {
    return requestJson(`${baseUrl}/eval/formation/${sourceRunId}`, {method: 'GET'}, timeoutMs);
}

export type EvalMemoryQueryRequest = {
    principal: EvalPrincipalRequest & {teamId: string};
    agentName: string;
    entities?: string[];
    limit?: number;
    includeHistorical?: boolean;
    includeEnded?: boolean;
    complete?: boolean;
    includeRelations?: boolean;
};

export type EvalMemoryQueryEntry = {
    entity: string;
    id: string;
    system: Record<string, unknown>;
    data: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
};

export type EvalMemoryQueryResponse = {
    entries: EvalMemoryQueryEntry[];
    entryCount: number;
    truncated: boolean;
    historicalValidAt?: string;
    temporalMode?: 'includeEnded';
    relations?: Array<{from: {entity: string; id: string}; to: {entity: string; id: string};
        relation: string; data?: Record<string, unknown>; evidenceStatus?: 'current' | 'historical' | 'unbound'}>;
    relationsTruncated?: boolean;
};

/**
 * Reads a principal's readable memory. It provides a graph-level assertion surface
 * independent of the tool-call trace.
 */
export async function postEvalMemoryQuery(
    baseUrl: string,
    body: EvalMemoryQueryRequest,
    timeoutMs: number,
): Promise<EvalMemoryQueryResponse> {
    return requestJson(`${baseUrl}/eval/memory/query`, {
        method: 'POST',
        body: {
            principal: body.principal,
            agentName: body.agentName,
            ...(body.entities === undefined ? {} : {entities: body.entities}),
            ...(body.limit === undefined ? {} : {limit: body.limit}),
            ...(body.complete === undefined ? {} : {complete: body.complete}),
            ...(body.includeRelations === undefined ? {} : {includeRelations: body.includeRelations}),
            ...(body.includeHistorical === undefined ? {} : {includeHistorical: body.includeHistorical}),
            ...(body.includeEnded === undefined ? {} : {includeEnded: body.includeEnded}),
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalWorkflow(
    baseUrl: string,
    body: EvalWorkflowRunRequest,
    timeoutMs: number,
): Promise<EvalWorkflowRunResponse> {
    return requestJson(`${baseUrl}/eval/workflow`, {
        method: 'POST',
        body: {
            userId: body.userId,
            teamId: body.teamId,
            runId: body.runId,
            workflowName: body.workflowName,
            inputs: body.inputs,
            ...evalCredentialReference(body),
            approvals: body.approvals,
            agentOutputs: body.agentOutputs,
            initialAgentOutputs: body.initialAgentOutputs,
            retainWorkflowStorages: body.retainWorkflowStorages,
            checkpoint: body.checkpoint,
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function getEvalWorkflowDiagnostics(
    baseUrl: string,
    body: EvalWorkflowDiagnosticsRequest,
    timeoutMs: number,
): Promise<EvalWorkflowDiagnostics> {
    const response = await requestJson<unknown>(`${baseUrl}/eval/workflow-diagnostics`, {
        method: 'POST',
        body: EvalWorkflowDiagnosticsRequestSchema.parse(body),
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
    const diagnostics = EvalWorkflowDiagnosticsSchema.parse(response);
    if (diagnostics.rootRunId !== body.runId) throw new Error('Workflow diagnostics root differs from the requested run.');
    return diagnostics;
}

function evalCredentialReference(value: EvalCredentialReference): EvalCredentialReference {
    return EvalCredentialReferenceSchema.parse({
        provider: value.provider,
        runtimeMode: value.runtimeMode,
        credentialKind: value.credentialKind,
    });
}

export type EvalFixtureStorageRequest = {
    fixture: string;
    teamId?: string;
    patch?: string;
    storageName: string;
    workflowRunId: string;
};

export type EvalFixtureStorageResponse = {
    storageId: string;
    storageName: string;
    userId: string;
    baseSha: string;
    headSha: string;
};

export type EvalGitLabRepositorySnapshot = {
    sourceBranch: string;
    targetBranch: string;
    sourceSha: string;
    targetSha: string;
    files: Array<{
        path: string;
        status: 'added' | 'modified' | 'deleted' | 'type_changed';
        content: string | null;
        contentTruncated: boolean;
        binary: boolean;
    }>;
    totalFiles: number;
    filesTruncated: boolean;
};

export type EvalGitLabRepositorySnapshotError = {
    sourceBranch: string;
    targetBranch: string;
    missingRef: 'source' | 'target';
    message: string;
};

export type EvalGitLabStubState = {
    repositorySnapshot?: EvalGitLabRepositorySnapshot;
    repositorySnapshotError?: EvalGitLabRepositorySnapshotError;
    pushEvents?: Array<{branch: string; sha: string}>;
    mergeRequests?: Array<{
        iid: number;
        sourceBranch: string;
        targetBranch: string;
        origin: 'scenario' | 'created' | 'updated';
    }>;
    publishedNotes?: Array<{id: number; body: string; discussionId: string | null}>;
    resolvedDiscussionIds?: string[];
};

export type EvalJiraStubMutation = {
    kind: 'description_upsert' | 'comment' | 'link' | 'property' | 'transition';
    issueKey: string;
    method: string;
    path: string;
};

export type EvalJiraStubState = {
    externalEdits?: Array<{issueKey: string; readOrdinal: number; previousDescription: string; description: string}>;
    issues: Array<{
        key: string;
        summary: string;
        /** Plain text flattened from the ADF document the stub currently serves. */
        description: string;
        /** The status after every transition the run performed. */
        status: string;
        reporter: string;
        remoteLinks: Array<{title: string; url: string; relationship: string | null}>;
        comments: Array<{author: string; body: string}>;
        /** Issue entity properties as the stub currently holds them. */
        properties: Record<string, unknown>;
        /** The declared transition chain, independent of what is available now. */
        transitions: Array<{id: string; name: string; to: string}>;
    }>;
    mutations: EvalJiraStubMutation[];
    requests: Array<{method: string; path: string}>;
};

export type EvalConfluenceStubState = {
    pages: Array<{id: string; title: string; url: string}>;
    requests: Array<{method: string; path: string}>;
};

export type EvalAtlassianStubState = {
    jira: EvalJiraStubState | null;
    confluence: EvalConfluenceStubState | null;
};

export type EvalAtlassianStubResponse = {
    baseUrl: string;
    jira: {projectKey: string; issueKeys: string[]} | null;
    confluence: {spaceKey: string; pageIds: string[]; pageUrls: string[]} | null;
    connectionRefs: Record<string, string>;
};

export type EvalAtlassianStubRequest = {
    userId: string;
    teamId?: string;
    jira?: {
        project?: string;
        connectionAlias?: string;
        issues: Array<{
            key: string;
            summary: string;
            description?: string;
            editOnRead?: {ordinal: number; description: string};
            status?: string;
            reporter?: string;
            remoteLinks?: Array<{title: string; url: string; relationship?: string}>;
            comments?: Array<{author?: string; body: string}>;
            properties?: Record<string, unknown>;
            transitions?: Array<{id: string; name: string; to: string}>;
        }>;
    };
    confluence?: {
        spaceKey?: string;
        connectionAlias?: string;
        pages: Array<{
            id: string;
            title: string;
            body?: string;
            bodyFormat?: 'storage' | 'plain';
        }>;
    };
};

export async function postEvalAtlassianStub(
    baseUrl: string,
    body: EvalAtlassianStubRequest,
    timeoutMs: number,
): Promise<EvalAtlassianStubResponse> {
    return requestJson(`${baseUrl}/eval/atlassian-stub`, {
        method: 'POST',
        body,
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function getEvalAtlassianStubState(
    baseUrl: string,
    userId: string,
    timeoutMs: number,
): Promise<{state: EvalAtlassianStubState | null}> {
    return requestJson(`${baseUrl}/eval/atlassian-stub/state`, {
        method: 'POST',
        body: {userId},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function releaseEvalAtlassianStub(
    baseUrl: string,
    userId: string,
    timeoutMs: number,
): Promise<void> {
    await requestJson(`${baseUrl}/eval/atlassian-stub/release`, {
        method: 'POST',
        body: {userId},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalFixtureStorage(
    baseUrl: string,
    body: EvalFixtureStorageRequest,
    timeoutMs: number,
): Promise<EvalFixtureStorageResponse> {
    return requestJson(`${baseUrl}/eval/fixture-storage`, {
        method: 'POST',
        body,
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export type EvalApprovalScript = {
    default: 'approve' | 'deny';
    sequence?: ('approve' | 'deny' | {comment: string})[];
};

export type EvalGitLabStubResponse = {
    baseUrl: string;
    projectPath: string;
    mergeRequestIid: number | null;
    baseSha: string;
    previousHeadSha: string;
    headSha: string;
    connectionRef: string;
};

export async function postEvalGitLabStub(
    baseUrl: string,
    body: {
        fixture: string;
        patch?: string;
        patches?: string[];
        userId: string;
        scenario: Record<string, unknown>;
        teamId?: string;
    },
    timeoutMs: number,
): Promise<EvalGitLabStubResponse> {
    return requestJson(`${baseUrl}/eval/gitlab-stub`, {
        method: 'POST',
        body,
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalGitLabDiscussions(
    baseUrl: string, body: EvalGitLabDiscussionsRequest, timeoutMs: number,
): Promise<EvalGitLabDiscussionsReceipt> {
    const response = await requestJson<unknown>(`${baseUrl}/eval/gitlab-stub/discussions`, {
        method: 'POST', body: EvalGitLabDiscussionsRequestSchema.parse(body),
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
    return EvalGitLabDiscussionsReceiptSchema.parse(response);
}

export async function getEvalGitLabStubState(
    baseUrl: string,
    userId: string,
    repositorySnapshot: {
        sourceBranch: string;
        targetBranch: string;
    } | undefined,
    timeoutMs: number,
): Promise<{state: EvalGitLabStubState | null}> {
    return requestJson(`${baseUrl}/eval/gitlab-stub/state`, {
        method: 'POST',
        body: {
            userId,
            ...(repositorySnapshot === undefined ? {} : {repositorySnapshot}),
        },
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function getEvalWorkflowStepOutputs(
    baseUrl: string,
    runId: string,
    workflowName: string,
    stepIds: string[],
    timeoutMs: number,
): Promise<{steps: EvalWorkflowStepOutput[]}> {
    return requestJson(`${baseUrl}/eval/workflow-steps`, {
        method: 'POST',
        body: {runId, workflowName, stepIds},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function postEvalWorkflowMemoryFixture(
    baseUrl: string,
    body: EvalWorkflowMemoryFixtureRequest,
    timeoutMs: number,
): Promise<EvalWorkflowMemoryFixtureResponse> {
    const response = await requestJson<unknown>(`${baseUrl}/eval/workflow-memory-fixture`, {
        method: 'POST', body: EvalWorkflowMemoryFixtureRequestSchema.parse(body),
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
    return EvalWorkflowMemoryFixtureResponseSchema.parse(response);
}

export async function getEvalWorkflowEvidence(
    baseUrl: string,
    body: EvalWorkflowEvidenceRequest,
    timeoutMs: number,
): Promise<EvalWorkflowEvidenceResponse> {
    const response = await requestJson<unknown>(`${baseUrl}/eval/workflow-evidence`, {
        method: 'POST',
        body: EvalWorkflowEvidenceRequestSchema.parse(body),
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
    return EvalWorkflowEvidenceResponseSchema.parse(response);
}

export async function releaseEvalGitLabStub(
    baseUrl: string,
    userId: string,
    timeoutMs: number,
): Promise<void> {
    await requestJson(`${baseUrl}/eval/gitlab-stub/release`, {
        method: 'POST',
        body: {userId},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function releaseEvalFixtureStorage(
    baseUrl: string,
    storageName: string,
    workflowRunId: string,
    timeoutMs: number,
): Promise<void> {
    await requestJson(`${baseUrl}/eval/fixture-storage/release`, {
        method: 'POST',
        body: {storageName, workflowRunId},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function releaseEvalWorkflowStorages(
    baseUrl: string,
    userId: string,
    workflowRunId: string,
    timeoutMs: number,
): Promise<void> {
    await requestJson(`${baseUrl}/eval/workflow-storage/release`, {
        method: 'POST',
        body: {userId, workflowRunId},
        headers: {[EVAL_REQUEST_TIMEOUT_HEADER]: String(timeoutMs)},
    }, timeoutMs);
}

export async function getEvalTrace(
    baseUrl: string,
    runId: number,
    timeoutMs: number,
): Promise<EvalTrace> {
    return requestJson(`${baseUrl}/eval/trace/${runId}`, {method: 'GET'}, timeoutMs);
}

export async function getEvalTransportCursor(baseUrl: string, timeoutMs: number): Promise<{eventId: number}> {
    const response: unknown = await requestJson(`${baseUrl}/eval/transport-diagnostics/cursor`, {method: 'GET'}, timeoutMs);
    return TransportCursorSchema.parse(response);
}

export async function getEvalTransportSnapshot(
    baseUrl: string, afterEventId: number, timeoutMs: number,
): Promise<TransportSnapshot> {
    TransportCursorSchema.parse({eventId: afterEventId});
    const response: unknown = await requestJson(
        `${baseUrl}/eval/transport-diagnostics/after/${afterEventId}`, {method: 'GET'}, timeoutMs,
    );
    return TransportSnapshotSchema.parse(response);
}

async function requestJson<T>(
    url: string,
    options: EvalHttpRequestOptions,
    timeoutMs: number,
): Promise<T> {
    const text = await requestText(url, options, timeoutMs);
    return JSON.parse(text) as T;
}

type EvalHttpRequestOptions = {
    method: 'GET' | 'POST';
    body?: unknown;
    headers?: Record<string, string>;
};

async function requestText(
    url: string,
    options: EvalHttpRequestOptions,
    timeoutMs: number,
): Promise<string> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`HTTP request timeout must be a positive safe integer, got ${timeoutMs}`);
    }
    const controller = new AbortController();
    const timeoutError = new Error(`${options.method} ${url} timed out after ${timeoutMs}ms`);
    let rejectTimeout: ((reason: Error) => void) | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
        rejectTimeout = reject;
    });
    const timer = setTimeout(() => {
        rejectTimeout?.(timeoutError);
        controller.abort(timeoutError);
    }, timeoutMs);
    try {
        const response = (async (): Promise<string> => {
            const res = await request(url, {
                method: options.method,
                headers: {
                    ...options.headers,
                    ...(options.body !== undefined ? {'content-type': 'application/json'} : {}),
                },
                body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
                bodyTimeout: timeoutMs,
                headersTimeout: timeoutMs,
                signal: controller.signal,
            });
            const text = await res.body.text();
            if (res.statusCode < 200 || res.statusCode >= 300) {
                throw new Error(`${options.method} ${url} -> ${res.statusCode}: ${text}`);
            }
            return text;
        })();
        return await Promise.race([response, timeout]);
    } catch (error) {
        if (controller.signal.aborted) throw timeoutError;
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
