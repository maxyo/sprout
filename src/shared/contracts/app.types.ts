import type {
  ManagedRuntimeNetwork,
} from '../../features/agents/llm/executors/runtime/egress/egress-policy.schema';
import type {
  ProviderEgressEndpointOverrides,
} from '../../features/agents/llm/executors/runtime/egress/provider-endpoints';

export type {ManagedRuntimeNetwork, ProviderEgressEndpointOverrides};

export type IssueStatus = string;

export type RunScopeSource = 'jira' | 'slack' | 'telegram' | 'mcp' | 'manual' | 'workflow' | 'schedule';
export type RunMode = 'direct' | 'agent';
export type LlmCredentialSource = 'personal' | 'team';

export type RunScope = {
  source: RunScopeSource;
  id: string;
};

export interface Issue {
  key: string;
  summary: string;
  status: IssueStatus;
  scope?: RunScope;

  project: string | null;
  repository: string | null;

  comments: {
    createdAt: string;
    text: string;
    author: string;
  }[];
}

export interface UserGitContext {
  token: string;
  authUser: string;
  authorName: string;
  authorEmail: string;
}

export interface WorkerRuntimeConfig {
  mode?: 'local' | 'docker';
  dockerImage?: string;
  proxyUrl: string;
  sessionsDir: string;
  mcpBridgeEnabled: boolean;
  mcpToolNames: string[];
  noProxyHosts: string[];
  mcpServers: ExternalMcpServerConfig[];
  policy: ManagedRuntimePolicy;
  codexApiBaseUrl?: string;
  egressProviderEndpoints?: ProviderEgressEndpointOverrides;
  egressMaxConnections?: number;
  mcplsEnabled?: boolean;
  workspaceInspectionEnabled?: boolean;
  npmrcContent?: string;
  npmRegistryRewriteFrom?: string;
  npmRegistryRewriteTo?: string;
}

export type ManagedRuntimePolicy = {
  resources: {
    memoryBytes: number;
    mcplsMemoryBytes: number;
    shmBytes?: number;
    pidsLimit: number;
  };
  network: ManagedRuntimeNetwork;
};
export type RunIsolationMode = 'local' | 'docker';
export type RunExecutionMode = 'api' | 'cli';

export type ExternalMcpServerAuthorizationConfig =
  | {type: 'none'}
  | {
      type: 'oauth';
      provider: string;
      credentials?: {
        source?: 'user' | 'team';
        alias?: string;
        scope?: string;
        fallback?: 'none' | 'user';
      };
    };

export type ExternalMcpServerConfig = {
  name: string;
  url: string;
  transport: 'http';
  authorization: ExternalMcpServerAuthorizationConfig;
};

export type ResolvedExternalMcpServer = {
  name: string;
  url: string;
  transport: 'http';
  bearerTokenEnvVar?: string;
  bearerToken?: string;
};

export interface RetryPolicyConfig {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
  jitterRatio: number;
}

export type RunTokenUsage = {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens?: number | null;
  cachedInputStatus?: 'unavailable' | 'unsupported' | 'zero' | 'actual';
  cachedInputSource?: string | null;
  rawUsage?: Record<string, unknown> | null;
};

export type SuggestedPrompt = {
  title: string;
  message: string;
};

export type AgentRunStatus = 'completed' | 'blocked' | 'failed';

export type WorkerResult = {
  result?: string;
  nextStatus?: string;
  pullRequest?: PullRequestPayload;
  suggestedPrompts?: SuggestedPrompt[] | null;
  threadTitle?: string;
  tokenUsage?: RunTokenUsage | null;
};

export type PullRequestPayload = {
  repository?: string;
  title: string;
  description?: string;
  sourceBranch: string;
  targetBranch: string;
  draft?: boolean;
  squash?: boolean;
  removeSourceBranch?: boolean;
  labels?: string[];
};

export interface ChatMessage {
  role: 'system' | 'worker' | 'user';
  content: string;
  at: Date;
}
