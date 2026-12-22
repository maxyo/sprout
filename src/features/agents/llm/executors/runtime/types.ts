import type {McpSocketHandler} from '../../../../mcp/contracts/mcp-tool.types';
import type {ResponseSchemaType} from '../../../../../shared/schemas/response-schema';
import type {RunTokenUsage, WorkerRuntimeConfig} from '../../../../../shared/contracts/app.types';
import type {ResolvedExternalMcpServer} from '../../../../../shared/contracts/app.types';
import type {LlmExecutionEvent} from '../cli/stream-events';
import type {LlmProvider} from '../../contracts/provider';
export type Invocation = {
    command: string;
    args: string[];
    outputMode: string;
    env?: Record<string, string>;
    unsetEnv?: string[];
    cleanup?: () => Promise<void>;
    dockerContainerName?: string;
    sessionArtifactDir?: string;
    sessionArtifactCwd?: string;
    sessionArtifactOwner?: FilesystemOwner;
};
export type FilesystemOwner = {
    uid: number;
    gid: number;
};
export type ProcessResult = {
    code: number | null;
    signal?: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    events?: LlmExecutionEvent[];
};
export type DockerContext = {
    provider: LlmProvider;
    runId: string;
    issueKey: string | null;
    dockerImage: string;
    agentName: string;
    cwd: string;
    mcplsEnabled: boolean;
    mounts: DockerStorageMount[];
    accessToken: string | null;
    prompt: string | null;
    systemPrompt: string | null;
    model: string | null;
    reasoningEffort: string | null;
    sessionId: string | null;
    sessionMode?: 'disabled' | 'fresh' | 'branch';
    responseSchemaType: ResponseSchemaType;
    responseSchema: Record<string, unknown> | null;
    responseContract: string | null;
    restrictNativeTools?: boolean;
    mcpToolNames: string[] | null;
    externalMcpServers: ResolvedExternalMcpServer[];
    slackChannelId: string | null;
    slackThreadTs: string | null;
    slackUserId: string | null;
    slackTeamId: string | null;
    parentRunId: number | null;
    mcpSocketHandler: McpSocketHandler | null;
};
export type DockerStorageMount = {
    storageId: string;
    backendRef: string;
    target: string;
    access: 'readOnly' | 'readWrite';
};
export type HostMcpBridge = {
    hostDir: string;
    close: () => Promise<void>;
};
export type HostLlmProxy = {
    hostDir: string;
    close: () => Promise<void>;
};
export type DockerHomeMount = {
    hostDir: string;
    containerPath: string;
    cleanupRoot: string;
    artifactNonce: string;
    owner?: FilesystemOwner;
};
export type DockerHomeMountTarget = {
    providerName: 'codex' | 'claude';
    subdir: string;
    containerPath: string;
};
export type ParsedInvocationOutput = {
    output: string;
    sessionId: string | null;
    tokenUsage: RunTokenUsage | null;
    events?: LlmExecutionEvent[];
};
export type CliExecutorAdapter = {
    name: string;
    provider: LlmProvider;
    sessionIdPattern?: RegExp;
    parseOutput: (outputMode: string, stdout: string) => ParsedInvocationOutput;
    getDockerHomeMountTarget: (runtime: WorkerRuntimeConfig, context: DockerContext) => DockerHomeMountTarget;
};
