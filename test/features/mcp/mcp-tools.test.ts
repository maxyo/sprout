import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ZodError} from 'zod';
import type {AgentService, AgentRunParams, AgentRunResult} from '../../../src/features/agents/runtime/agent.service';
import type {
  ChildRunRow,
  RunLifecycleService,
} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {AgentConfig} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import type {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import type {
  IntegrationCredentialService,
  ResolvedIntegrationCredentialBinding,
} from '../../../src/features/identity/auth/integration-credential.service';
import type {McpApprovalService, ApprovalDecision} from '../../../src/features/mcp/approvals/mcp-approval.service';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import type {AgentRunStatus, WorkerResult} from '../../../src/shared/contracts/app.types';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {SubagentToolGroup, DelegateRunInputSchema} from '../../../src/features/mcp/tools/groups/subagent-tools.group';
import {TOOL_METADATA_KEY, type ToolMetadata} from '../../../src/features/mcp/tools/tool-group';
import {WorkflowSuspendedError} from '../../../src/features/workflows/runtime/workflow-recovery-required.error';
import type {
  AgentConversationRunContext,
  AgentConversationSessionKey,
  AgentConversationSessionService,
} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import {AGENT_CONVERSATION_SESSION_TTL_MS} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';

const SLACK_CONTEXT: McpToolContext = {
  agentName: 'assistant',
  userId: 'U1',
  teamId: 'core',
  channelId: 'C1',
  threadTs: '171.000',
  parentRunId: 42,
  chat: {
    channel: 'slack',
    channelId: 'C1',
    threadId: '171.000',
    externalUserId: 'U1',
    tenantId: 'T1',
    isDirectMessage: false,
  },
};

const SPECIALIST_CONTEXT: McpToolContext = {...SLACK_CONTEXT, agentName: 'workflow-master'};

const TELEGRAM_CONTEXT: McpToolContext = {
  agentName: 'assistant',
  userId: 'telegram:42',
  parentRunId: 42,
  chat: {
    channel: 'telegram',
    channelId: '100',
    threadId: null,
    externalUserId: '42',
    tenantId: null,
    isDirectMessage: true,
  },
};

type DelegateOutput = {
  agent?: string;
  sessionId?: string | null;
  success?: boolean;
  error?: string;
  denied?: boolean;
  availableAgents?: Array<{name: string; description: string}>;
  missingIntegrations?: IntegrationProvider[];
  unexpectedIntegrations?: IntegrationProvider[];
  unavailableIntegrationConnections?: IntegrationProvider[];
  result?: {
    status: AgentRunStatus;
    result?: string;
    nextStatus?: string;
    suggestedPrompts?: Array<{title: string; message: string}> | null;
  };
};

function agentConfig(partial: Partial<AgentConfig> & {name: string}): AgentConfig {
  return {
    schemaVersion: 2,
    name: partial.name,
    identity: partial.identity ?? {description: `${partial.name} agent`, task: 'do things'},
    inputs: {},
    outputs: {},
    llm: partial.llm ?? {profile: 'balanced'},
    runtime: partial.runtime ?? {mode: 'direct'},
    tools: [],
    requiredIntegrations: partial.requiredIntegrations ?? [],
    approvalOverrides: {},
    delegation: partial.delegation ?? {delegable: true, dedupePerParentRun: false},
    sharedFields: [],
  } as AgentConfig;
}

const DEFAULT_AGENTS: AgentConfig[] = [
  agentConfig({name: 'assistant', delegation: {delegable: false, dedupePerParentRun: false}}),
  agentConfig({
    name: 'workflow-master',
    delegation: {delegable: true, dedupePerParentRun: true},
  }),
  agentConfig({name: '@sprout/jira/jira-master', requiredIntegrations: ['jira']}),
  agentConfig({name: '@sprout/scm/scm-master', requiredIntegrations: ['gitlab']}),
  agentConfig({
    name: 'direct-mutator',
    delegation: {delegable: true, approval: 'critical', dedupePerParentRun: true},
  }),
  agentConfig({
    name: '@sprout/scm/code-researcher',
    runtime: {mode: 'agent', cwd: '/workspace', mcplsEnabled: false, mounts: []},
    requiredIntegrations: ['gitlab'],
  }),
  agentConfig({
    name: '@sprout/scm/developer',
    runtime: {mode: 'agent', cwd: '/workspace', mcplsEnabled: false, mounts: []},
    requiredIntegrations: ['gitlab'],
    delegation: {delegable: true, approval: 'critical', dedupePerParentRun: true},
  }),
];

type Fixture = {
  group: SubagentToolGroup;
  calls: AgentRunParams[];
  approvals: Array<{toolName: string; level: string}>;
  approvalArgs: unknown[];
  managedKeys: AgentConversationSessionKey[];
  exactConnectionCalls: Array<{userId: string; provider: string; connectionRef: string}>;
};

type FakeRunObservation = Readonly<{
  failure?: unknown;
  toolCallStarted?: boolean;
}>;

type FakeAgentRunResult = WorkerResult & Readonly<{
  status: AgentRunStatus;
  sessionId: string | null;
  runId?: number | null;
  failureKind?: AgentRunResult['failureKind'];
}>;

function createFixture(options: {
  result?: FakeAgentRunResult;
  results?: FakeAgentRunResult[];
  agents?: AgentConfig[];
  connected?: IntegrationProvider[];
  available?: IntegrationProvider[];
  approval?: ApprovalDecision;
  approvalHandler?: () => Promise<ApprovalDecision>;
  validConnectionRefs?: Partial<Record<IntegrationProvider, readonly string[]>>;
  childRuns?: ChildRunRow[];
  runObservations?: FakeRunObservation[];
} = {}): Fixture {
  const calls: AgentRunParams[] = [];
  const approvals: Array<{toolName: string; level: string}> = [];
  const approvalArgs: unknown[] = [];
  const runResult = options.result ?? {status: 'completed' as const, result: 'done', sessionId: 'session-1'};
  const agent = {
    async run(params: AgentRunParams) {
      const callIndex = calls.length;
      calls.push(params);
      const selected = options.results?.[callIndex] ?? runResult;
      const observation = options.runObservations?.[callIndex];
      const progressScope = {
        agentName: params.agentName,
        agentRunId: selected.runId ?? callIndex + 1,
      };
      if (observation?.toolCallStarted) {
        await params.progress?.onEvent?.({
          ...progressScope,
          event: {
            kind: 'tool_call_started',
            provider: 'codex',
            timestamp: null,
            raw: {},
            toolKind: 'tool_use',
            toolName: 'create_jira_issue',
            toolId: 'tool-1',
            input: {},
          },
        });
      }
      if (observation && Object.prototype.hasOwnProperty.call(observation, 'failure')) {
        await params.progress?.onFailed?.({...progressScope, error: observation.failure});
      }
      return {
        ...selected,
        continuation: continuationForFakeRun(params, selected.sessionId),
        runId: selected.runId ?? null,
      } satisfies AgentRunResult;
    },
  } as unknown as AgentService;
  const runs = {
    async findChildRuns() {
      return options.childRuns ?? [];
    },
  } as unknown as RunLifecycleService;
  const agents = options.agents ?? DEFAULT_AGENTS;
  const agentConfigs = {
    byName: (name: string) => agents.find((a) => a.name === name),
    listAll: () => agents,
  } as unknown as AgentConfigService;
  const connections = {
    async listConnectedProvidersForUser() {
      return options.connected ?? [];
    },
  } as unknown as IntegrationConnectionService;
  const exactConnectionCalls: Fixture['exactConnectionCalls'] = [];
  const integrationCredentials = {
    async resolveCredentialBindingByRef(userId: string, provider: string, connectionRef: string) {
      exactConnectionCalls.push({userId, provider, connectionRef});
      const validConnectionRefs = options.validConnectionRefs?.[provider]
        ?? [connectionRefFor(provider)];
      if (!(options.connected ?? []).includes(provider) || !validConnectionRefs.includes(connectionRef)) {
        return null;
      }
      return resolvedIntegrationCredential(userId, provider, connectionRef);
    },
  } as unknown as IntegrationCredentialService;
  const available = new Set(options.available ?? ['gitlab', 'jira']);
  const integrations = {
    isKnownProvider(provider: string) {
      return available.has(provider);
    },
  } as unknown as IntegrationRegistryService;
  const approvalsService = {
    async requestApproval(params: {toolName: string; level: string; args: unknown}) {
      approvals.push({toolName: params.toolName, level: params.level});
      approvalArgs.push(params.args);
      return options.approvalHandler ? options.approvalHandler() : options.approval ?? {action: 'approved'};
    },
  } as unknown as McpApprovalService;
  const managedKeys: AgentConversationSessionKey[] = [];
  let managedHead: string | null = null;
  const agentConversations = {
    async run<T extends {status: AgentRunStatus; sessionId: string | null}>(
      key: AgentConversationSessionKey,
      execute: (context: AgentConversationRunContext) => Promise<T>,
    ): Promise<T> {
      managedKeys.push(key);
      const result = await execute({
        binding: {id: '62ac596e-42ec-4773-947d-66ff03b5306a', revision: managedKeys.length - 1, expiresAt: new Date('2030-01-01T00:00:00.000Z')},
        headContinuationId: managedHead,
        scopeId: 'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a',
        expiryPolicy: {mode: 'sliding', ttlMs: AGENT_CONVERSATION_SESSION_TTL_MS},
      });
      if (result.status === 'completed' && result.sessionId !== null) managedHead = result.sessionId;
      return result;
    },
  } as unknown as AgentConversationSessionService;
  const group = new SubagentToolGroup(
    agent,
    runs,
    agentConfigs,
    connections,
    integrationCredentials,
    integrations,
    approvalsService,
    agentConversations,
  );
  return {group, calls, approvals, approvalArgs, managedKeys, exactConnectionCalls};
}

function connectionRefFor(provider: string): string {
  return `${provider}-connection-ref`;
}

function integrationConnections(provider: string): Record<string, string> {
  return {[provider]: connectionRefFor(provider)};
}

function resolvedIntegrationCredential(
  userId: string,
  provider: string,
  connectionRef: string,
): ResolvedIntegrationCredentialBinding {
  return {
    provider,
    authType: 'pat_bearer',
    accessToken: 'integration-secret-token',
    scopes: null,
    isUserOwned: true,
    accountId: 'account-1',
    integrationConfig: {},
    audit: {source: 'user', provider, fallback: 'none'},
    connectionId: `connection-${provider}`,
    connectionReference: {
      provider,
      scope: {kind: 'user', id: userId},
      connectionRef,
    },
    packageBinding: {
      packageName: `@sprout/${provider}`,
      packageVersion: '1.0.0',
      credentialSchemaVersion: 1,
      configRevision: 'v1',
    },
    credentialOwnerUserId: userId,
    credentialRevision: '2026-08-13T00:00:00.000Z',
    credentialDigest: `sha256:${'a'.repeat(64)}`,
  };
}

function continuationForFakeRun(
  params: AgentRunParams,
  sessionId: string | null,
): AgentRunResult['continuation'] {
  if (sessionId === null) return {kind: 'none'};
  if (params.continuation?.kind === 'branch') {
    return {
      kind: 'branched',
      sourceContinuationId: params.continuation.sourceContinuationId,
      continuationId: sessionId,
    };
  }
  return {kind: 'fresh', continuationId: sessionId};
}

function output(value: unknown): DelegateOutput {
  return value as DelegateOutput;
}

function subagentToolMetadata(
  methodName: 'delegateRun' | 'listAgents' | 'listSubagentRuns',
): ToolMetadata {
  const metadata = Reflect.getMetadata(
    TOOL_METADATA_KEY,
    SubagentToolGroup.prototype,
    methodName,
  ) as ToolMetadata | undefined;
  if (!metadata) throw new Error(`Missing @Tool metadata for ${methodName}.`);
  return metadata;
}

void test('subagent tools redact session handles from durable MCP payloads', () => {
  const delegate = subagentToolMetadata('delegateRun');
  assert.deepEqual(delegate.redaction?.input, ['sessionId']);

});

void test('subagent handlers satisfy their exact declared output contracts', async () => {
  const {group} = createFixture({
    result: {status: 'completed', result: 'done', sessionId: 'session-1'},
    childRuns: [{
      id: 7,
      agent: '@sprout/scm/scm-master',
      sessionId: 'session-1',
      status: 'completed',
      llmCredentialOwnerUserId: 'U1',
      llmCredentialSource: 'personal',
      prompt: 'inspect the repository',
      response: 'done',
      createdAt: new Date('2026-08-13T00:00:00.000Z'),
    } as unknown as ChildRunRow],
  });
  const outputs: Array<['delegateRun' | 'listAgents' | 'listSubagentRuns', unknown]> = [
    ['delegateRun', await group.delegateRun({
      agent: 'workflow-master',
      prompt: 'describe the workflow',
    }, SPECIALIST_CONTEXT)],
    ['listAgents', await group.listAgents({}, SLACK_CONTEXT)],
    ['listSubagentRuns', await group.listSubagentRuns({limit: 20}, SLACK_CONTEXT)],
  ];
  for (const [methodName, value] of outputs) {
    subagentToolMetadata(methodName).output?.parse(value);
  }
  assert.throws(() => subagentToolMetadata('listSubagentRuns').output?.parse({
    runs: [{
      runId: 7,
      agent: 'agent',
      sessionId: null,
      status: 'unknown',
      llmCredentialOwnerUserId: null,
      llmCredentialSource: null,
      prompt: null,
      response: null,
      createdAt: '2026-08-13T00:00:00.000Z',
    }],
  }));
});

void test('delegate_run dispatches to the named agent and returns its result', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'open MRs listed', sessionId: 'scm-1'},
    connected: ['gitlab'],
  });

  const parsed = DelegateRunInputSchema.parse({
    agent: '@sprout/scm/scm-master',
    prompt: 'list open MRs in core',
    integrationConnections: integrationConnections('gitlab'),
  });
  const out = output(await group.delegateRun(parsed, SLACK_CONTEXT));

  assert.equal(out.agent, '@sprout/scm/scm-master');
  assert.equal(out.sessionId, 'scm-1');
  assert.equal(out.result?.status, 'completed');
  assert.equal(out.result?.result, 'open MRs listed');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.agentName, '@sprout/scm/scm-master');
  assert.equal(call.scopeSource, 'mcp');
  assert.equal(call.parentRunId, 42);
  assert.equal(call.userId, 'U1');
  assert.deepEqual([...call.boundIntegrationCredentials?.keys() ?? []], ['gitlab']);
  assert.equal(call.integrationCredentials, undefined);
  assert.equal(call.teamId, 'core');
  assert.deepEqual(call.chat, {
    channel: 'slack',
    channelId: 'C1',
    threadTs: '171.000',
    userId: 'U1',
    teamId: 'T1',
    externalUserId: 'U1',
    isDirectMessage: false,
  });
});

void test('assistant workflow-master delegation ignores model sessionId and uses the durable managed head', async () => {
  const {group, calls, managedKeys} = createFixture({
    results: [
      {status: 'completed', result: 'draft one', sessionId: 'managed-head-1'},
      {status: 'completed', result: 'draft two', sessionId: 'managed-head-2'},
    ],
  });

  await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'start a workflow draft',
    sessionId: 'model-controlled-session',
  }, {
    ...SLACK_CONTEXT,
    credentials: {jira: {source: 'user', alias: 'business-jira'}},
  });
  await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'refine the workflow draft',
    sessionId: 'another-model-controlled-session',
  }, {...SLACK_CONTEXT, parentRunId: 43});

  assert.equal(calls.length, 2);
  assert.equal(calls[0].sessionId, undefined);
  assert.equal(calls[0].cwd, undefined);
  assert.equal(calls[0].mounts, undefined);
  assert.deepEqual(calls[0].continuation, {kind: 'fresh', policy: 'required'});
  assert.equal(calls[0].scopeId, 'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a');
  assert.equal(calls[0].integrationCredentials, undefined);
  assert.equal(calls[0].externalMcpServerPolicy, 'none');
  assert.deepEqual(calls[0].continuationExpiryPolicy, {
    mode: 'sliding',
    ttlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
  });
  assert.equal(calls[1].sessionId, undefined);
  assert.deepEqual(calls[1].continuation, {
    kind: 'branch',
    sourceContinuationId: 'managed-head-1',
    policy: 'required',
  });
  assert.deepEqual(managedKeys, [
    {
      callerAgent: 'assistant',
      principalUserId: 'U1',
      teamId: 'core',
      targetAgent: 'workflow-master',
    },
    {
      callerAgent: 'assistant',
      principalUserId: 'U1',
      teamId: 'core',
      targetAgent: 'workflow-master',
    },
  ]);
});

void test('assistant workflow-master managed conversation requires canonical user context', async () => {
  const {group, calls, managedKeys} = createFixture();
  const out = output(await group.delegateRun(
    {agent: 'workflow-master', prompt: 'start a workflow draft'},
    {...SLACK_CONTEXT, userId: undefined},
  ));

  assert.equal(out.success, false);
  assert.match(out.error ?? '', /canonical user identity/u);
  assert.equal(calls.length, 0);
  assert.equal(managedKeys.length, 0);
});

void test('managed session semantics do not change assistant delegation to other targets', async () => {
  const {group, calls, managedKeys} = createFixture({connected: ['gitlab']});
  await group.delegateRun({
    agent: '@sprout/scm/scm-master',
    prompt: 'legacy assistant delegation',
    sessionId: 'assistant-legacy-session',
    integrationConnections: integrationConnections('gitlab'),
  }, SLACK_CONTEXT);

  assert.equal(managedKeys.length, 0);
  assert.equal(calls[0]?.sessionId, 'assistant-legacy-session');
});

void test('workflow-master is hidden from and unavailable to every non-assistant caller', async () => {
  const {group, calls, managedKeys} = createFixture();
  for (const callerAgent of ['default', '@sprout/scm/scm-master']) {
    const context = {...SLACK_CONTEXT, agentName: callerAgent};
    const delegated = output(await group.delegateRun({
      agent: 'workflow-master',
      prompt: 'bypass the managed boundary',
    }, context));
    assert.equal(delegated.success, false);
    assert.ok(!delegated.availableAgents?.some((agent) => agent.name === 'workflow-master'));

    const listed = await group.listAgents({}, context) as {
      agents: Array<{name: string}>;
    };
    assert.ok(!listed.agents.some((agent) => agent.name === 'workflow-master'));
  }
  assert.equal(calls.length, 0);
  assert.equal(managedKeys.length, 0);
});

void test('delegate_run preserves Telegram chat identity for delegated agent approvals', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'issues listed', sessionId: 'jira-1'},
    connected: ['jira'],
  });

  const parsed = DelegateRunInputSchema.parse({
    agent: '@sprout/jira/jira-master',
    prompt: 'list my issues',
    integrationConnections: integrationConnections('jira'),
  });
  const out = output(await group.delegateRun(parsed, TELEGRAM_CONTEXT));

  assert.equal(out.agent, '@sprout/jira/jira-master');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].teamId, null);
  assert.deepEqual(calls[0].chat, {
    channel: 'telegram',
    channelId: '100',
    threadTs: null,
    userId: 'telegram:42',
    teamId: null,
    externalUserId: '42',
    isDirectMessage: true,
  });
});

void test('delegate_run preserves root workflow scope and uses the explicitly selected connection', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'issues listed', sessionId: 'jira-recovery'},
    connected: ['jira'],
  });
  const workflowContext: McpToolContext = {
    ...SLACK_CONTEXT,
    actionInstanceId: 'delegate-call-0',
    workflowName: 'deliver-jira-work-items',
    workflowRun: {
      id: 'nested-workflow-run', rootWorkflowRunId: 'root-workflow-run', workflowName: 'delivery-child',
      rootWorkflowName: 'deliver-jira-work-items', executingWorkflowName: 'delivery-child',
      executionPhase: 'recovery_replay', executionEpoch: 4, stepPath: ['parallel[0]', 'agent'],
    },
    credentials: {jira: {source: 'team', alias: 'delivery-jira'}},
  };

  await group.delegateRun(DelegateRunInputSchema.parse({
    agent: '@sprout/jira/jira-master',
    prompt: 'list my issues',
    integrationConnections: integrationConnections('jira'),
  }), workflowContext);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].workflowName, 'deliver-jira-work-items');
  assert.equal(calls[0].workflowRun?.rootWorkflowRunId, 'root-workflow-run');
  assert.deepEqual(calls[0].workflowRun?.stepPath, ['parallel[0]', 'agent', 'delegate:@sprout/jira/jira-master:delegate-call-0']);
  assert.equal(calls[0].integrationCredentials, undefined);
  assert.deepEqual([...calls[0].boundIntegrationCredentials?.keys() ?? []], ['jira']);
  assert.equal(calls[0].providerBudget, undefined);
});

void test('delegate_run hands read_only mode to the child as a nested, non-durable run', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'issues listed', sessionId: 'jira-read'},
    connected: ['jira'],
  });
  const readOnlyWorkflowContext: McpToolContext = {
    ...SLACK_CONTEXT,
    agentName: '@sprout/scm/scm-master',
    toolMode: 'read_only',
    workflowName: 'jira-report',
    workflowRun: {
      id: 'workflow-run',
      workflowName: 'jira-report',
      rootWorkflowSource: 'catalog-v1',
    },
  };

  await group.delegateRun(DelegateRunInputSchema.parse({
    agent: '@sprout/jira/jira-master',
    prompt: 'list my issues',
    integrationConnections: integrationConnections('jira'),
  }), readOnlyWorkflowContext);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolMode, 'read_only');
  assert.equal(calls[0].workflowRun, undefined);
  assert.equal(calls[0].workflowName, 'jira-report');
});

void test('delegate_run keeps a full-mode child durable and unrestricted', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'issues listed', sessionId: 'jira-full'},
    connected: ['jira'],
  });

  await group.delegateRun(DelegateRunInputSchema.parse({
    agent: '@sprout/jira/jira-master',
    prompt: 'list my issues',
    integrationConnections: integrationConnections('jira'),
  }), SLACK_CONTEXT);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolMode, undefined);
  assert.equal(calls[0].delegates, undefined);
});

void test('a run delegate allowlist restricts delegate_run targets and the agent listing', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'MRs listed', sessionId: 'scm-1'},
    connected: ['gitlab', 'jira'],
  });
  const restrictedContext: McpToolContext = {
    ...SLACK_CONTEXT,
    delegates: ['@sprout/scm/scm-master'],
  };

  const blocked = output(await group.delegateRun(DelegateRunInputSchema.parse({
    agent: '@sprout/jira/jira-master',
    prompt: 'list my issues',
    integrationConnections: integrationConnections('jira'),
  }), restrictedContext));

  assert.equal(blocked.success, false);
  assert.match(blocked.error ?? '', /not available for delegation/u);
  assert.deepEqual(
    blocked.availableAgents?.map(({name}) => name),
    ['@sprout/scm/scm-master'],
  );
  assert.equal(calls.length, 0);

  const allowed = output(await group.delegateRun(DelegateRunInputSchema.parse({
    agent: '@sprout/scm/scm-master',
    prompt: 'list open MRs',
    integrationConnections: integrationConnections('gitlab'),
  }), restrictedContext));

  assert.equal(allowed.agent, '@sprout/scm/scm-master');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].delegates, ['@sprout/scm/scm-master']);

  const listed = await group.listAgents({}, restrictedContext);
  assert.deepEqual(
    (listed as {agents: Array<{name: string}>}).agents.map(({name}) => name),
    ['@sprout/scm/scm-master'],
  );
});

void test('delegate_run allows identical repeated calls for agents without dedupePerParentRun', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'open MRs listed', sessionId: 'scm-1'},
    connected: ['gitlab'],
  });
  const input = DelegateRunInputSchema.parse({
    agent: '@sprout/scm/scm-master',
    prompt: 'list open MRs in core',
    integrationConnections: integrationConnections('gitlab'),
  });

  await group.delegateRun(input, SLACK_CONTEXT);
  await group.delegateRun(input, SLACK_CONTEXT);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].parentRunId, 42);
  assert.equal(calls[1].parentRunId, 42);
});

void test('delegate_run does not poison duplicate protection when direct target approval suspends and resumes', async () => {
  let approvals = 0;
  const suspension = new WorkflowSuspendedError('delegate-wait');
  const {group, calls} = createFixture({
    connected: ['gitlab'],
    approvalHandler: async () => {
      approvals += 1;
      if (approvals === 1) throw suspension;
      return {action: 'approved'};
    },
  });
  const input = DelegateRunInputSchema.parse({agent: 'direct-mutator', prompt: 'perform approved action'});
  const context: McpToolContext = {
    ...SPECIALIST_CONTEXT,
    workflowRun: {id: 'workflow-run', workflowName: 'delivery', executionPhase: 'source', stepPath: ['delegate']},
    actionInstanceId: 'delegate-occurrence',
  };

  await assert.rejects(() => group.delegateRun(input, context), (error: unknown) => error === suspension);
  const resumed = output(await group.delegateRun(input, context));

  assert.equal(resumed.agent, 'direct-mutator');
  assert.equal(approvals, 2);
  assert.equal(calls.length, 1);
});

void test('delegate_run preserves explicit sessionId for a direct agent continuation', async () => {
  const {group, calls} = createFixture({
    result: {status: 'completed', result: 'continued', sessionId: 'research-session'},
    connected: ['gitlab'],
  });

  await group.delegateRun(
    {
      agent: 'direct-mutator',
      prompt: 'continue previous research',
      sessionId: 'research-session',
    },
    SPECIALIST_CONTEXT,
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'research-session');
});

void test('delegate_run reuses a successful result only for agents configured with dedupePerParentRun', async () => {
  const {group, calls, approvals} = createFixture({
    connected: ['gitlab'],
    result: {status: 'completed', result: 'changed', sessionId: 'dev-1'},
    approval: {action: 'approved'},
  });
  const input = DelegateRunInputSchema.parse({
    agent: 'direct-mutator',
    prompt: 'fix the bug',
  });

  const first = await group.delegateRun(input, SPECIALIST_CONTEXT);
  const duplicate = await group.delegateRun(input, SPECIALIST_CONTEXT);
  await group.delegateRun(input, {...SPECIALIST_CONTEXT, parentRunId: 43});

  assert.deepEqual(duplicate, first);
  assert.equal(calls.length, 2);
  assert.equal(approvals.length, 2);
  assert.equal(calls[0].parentRunId, 42);
  assert.equal(calls[1].parentRunId, 43);
});

void test('delegate_run dedupe treats different exact integration connections as different calls', async () => {
  const agent = agentConfig({
    name: 'integration-dedupe-agent',
    requiredIntegrations: ['gitlab'],
    delegation: {delegable: true, dedupePerParentRun: true},
  });
  const {group, calls} = createFixture({
    agents: [...DEFAULT_AGENTS, agent],
    connected: ['gitlab'],
    validConnectionRefs: {
      gitlab: ['gitlab-connection-ref-a', 'gitlab-connection-ref-b'],
    },
  });
  const base = {
    agent: agent.name,
    prompt: 'inspect merge requests',
  };

  await group.delegateRun({
    ...base,
    integrationConnections: {gitlab: 'gitlab-connection-ref-a'},
  }, SPECIALIST_CONTEXT);
  await group.delegateRun({
    ...base,
    integrationConnections: {gitlab: 'gitlab-connection-ref-b'},
  }, SPECIALIST_CONTEXT);

  assert.equal(calls.length, 2);
});

void test('delegate_run allows an identical retry after a deduplicated agent returns failure', async () => {
  const {group, calls} = createFixture({
    results: [
      {status: 'failed', result: 'temporary failure', sessionId: null},
      {status: 'completed', result: 'created', sessionId: 'workflow-master-retry'},
    ],
  });
  const input = DelegateRunInputSchema.parse({
    agent: 'workflow-master',
    prompt: 'create a read-only workflow',
  });

  const failed = output(await group.delegateRun(input, SLACK_CONTEXT));
  const retried = output(await group.delegateRun(input, SLACK_CONTEXT));

  assert.equal(failed.result?.status, 'failed');
  assert.equal(retried.result?.status, 'completed');
  assert.equal(calls.length, 2);
});

void test('delegate_run retries one transient pre-tool runtime failure inside the same call', async () => {
  const {group, calls, managedKeys} = createFixture({
    results: [
      {status: 'failed', result: 'Agent execution failed: network fetch error', sessionId: null},
      {status: 'completed', result: 'workflow created', sessionId: 'workflow-master-retry'},
    ],
    runObservations: [
      {failure: new Error('network fetch error')},
      {},
    ],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'completed');
  assert.equal(delegated.result?.result, 'workflow created');
  assert.equal(calls.length, 2);
  assert.equal(managedKeys.length, 2);
  assert.deepEqual(calls.map(({continuation}) => continuation), [
    {kind: 'fresh', policy: 'required'},
    {kind: 'fresh', policy: 'required'},
  ]);
});

void test('delegate_run does not retry a transient failure after any tool call started', async () => {
  const {group, calls} = createFixture({
    result: {
      status: 'failed',
      result: 'Agent execution failed: network fetch error',
      sessionId: null,
    },
    runObservations: [{
      failure: new Error('network fetch error'),
      toolCallStarted: true,
    }],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'failed');
  assert.equal(calls.length, 1);
});

void test('delegate_run does not retry semantic failures without tool calls', async () => {
  const {group, calls} = createFixture({
    result: {
      status: 'failed',
      result: 'Dynamic workflow definition is invalid.',
      sessionId: null,
    },
    runObservations: [{failure: new Error('Dynamic workflow definition is invalid.')}],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'failed');
  assert.equal(calls.length, 1);
});

void test('delegate_run does not retry typed agent output failures', async () => {
  const {group, calls} = createFixture({
    result: {
      status: 'failed',
      result: 'Agent returned a malformed structured response.',
      sessionId: null,
      failureKind: 'structured_output',
    },
    runObservations: [{failure: new Error('temporary malformed output')}],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'failed');
  assert.equal(calls.length, 1);
});

void test('delegate_run recognizes status-only transient provider failures', async () => {
  const providerFailure = Object.assign(new Error('LLM API request failed'), {status: 503});
  const {group, calls} = createFixture({
    results: [
      {status: 'failed', result: 'Agent execution failed.', sessionId: null},
      {status: 'completed', result: 'workflow created', sessionId: 'workflow-master-retry'},
    ],
    runObservations: [{failure: providerFailure}, {}],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'completed');
  assert.equal(calls.length, 2);
});

void test('delegate_run bounds repeated transient pre-tool failures to two attempts', async () => {
  const failureResult = {
    status: 'failed' as const,
    result: 'Agent execution failed: network fetch error',
    sessionId: null,
  };
  const {group, calls} = createFixture({
    results: [failureResult, failureResult],
    runObservations: [
      {failure: new Error('network fetch error')},
      {failure: new Error('network fetch error')},
    ],
  });

  const delegated = output(await group.delegateRun({
    agent: 'workflow-master',
    prompt: 'create the workflow',
  }, SLACK_CONTEXT));

  assert.equal(delegated.result?.status, 'failed');
  assert.equal(calls.length, 2);
});

void test('delegate_run shares one in-flight execution between identical calls', async () => {
  const {group, calls} = createFixture();
  const input = DelegateRunInputSchema.parse({
    agent: 'workflow-master',
    prompt: 'create a shared workflow',
  });

  const [first, duplicate] = await Promise.all([
    group.delegateRun(input, SLACK_CONTEXT),
    group.delegateRun(input, SLACK_CONTEXT),
  ]);

  assert.deepEqual(duplicate, first);
  assert.equal(calls.length, 1);
});

void test('delegate_run rejects unknown agents and lists the available ones', async () => {
  const {group, calls} = createFixture();
  const out = output(await group.delegateRun({agent: 'nope', prompt: 'do something'}, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.equal(calls.length, 0);
  assert.ok(out.availableAgents);
  const names = out.availableAgents.map((a) => a.name);
  assert.ok(names.includes('@sprout/jira/jira-master'));
  assert.ok(!names.includes('assistant'), 'non-delegable agent is not offered');
  assert.ok(!names.includes('@sprout/scm/developer'), 'developer is not offered to assistant');
});

void test('delegate_run refuses to delegate to the calling agent itself', async () => {
  const {group, calls} = createFixture();
  const out = output(await group.delegateRun({agent: 'assistant', prompt: 'loop'}, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.equal(calls.length, 0);
});

void test('delegate_run does not expose developer to assistant', async () => {
  const {group, calls} = createFixture();
  const out = output(await group.delegateRun({agent: '@sprout/scm/developer', prompt: 'change code'}, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.equal(calls.length, 0);
  assert.ok(!out.availableAgents?.some((agent) => agent.name === '@sprout/scm/developer'));
});

void test('delegate_run requires exact integration selections even when a connection exists', async () => {
  const {group, calls, exactConnectionCalls} = createFixture({connected: ['jira']});
  const out = output(await group.delegateRun({agent: '@sprout/jira/jira-master', prompt: 'my issues'}, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.deepEqual(out.missingIntegrations, ['jira']);
  assert.equal(calls.length, 0);
  assert.equal(exactConnectionCalls.length, 0);
});

void test('delegate_run rejects unavailable exact integration selections before approval or agent run', async () => {
  const {group, calls, approvals, exactConnectionCalls} = createFixture({connected: ['jira']});
  const out = output(await group.delegateRun({
    agent: '@sprout/jira/jira-master',
    prompt: 'my issues',
    integrationConnections: {jira: 'stale-jira-connection'},
  }, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.deepEqual(out.unavailableIntegrationConnections, ['jira']);
  assert.equal(calls.length, 0);
  assert.equal(approvals.length, 0);
  assert.deepEqual(exactConnectionCalls, [{
    userId: 'U1',
    provider: 'jira',
    connectionRef: 'stale-jira-connection',
  }]);
});

void test('delegate_run rejects integration providers the selected agent does not require', async () => {
  const {group, calls, exactConnectionCalls} = createFixture({connected: ['jira', 'gitlab']});
  const out = output(await group.delegateRun({
    agent: '@sprout/jira/jira-master',
    prompt: 'my issues',
    integrationConnections: {
      jira: connectionRefFor('jira'),
      gitlab: connectionRefFor('gitlab'),
    },
  }, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.deepEqual(out.unexpectedIntegrations, ['gitlab']);
  assert.equal(calls.length, 0);
  assert.equal(exactConnectionCalls.length, 0);
});

void test('delegate_run requires every integration declared by a multi-provider agent', async () => {
  const agent = agentConfig({
    name: 'multi-integration-agent',
    requiredIntegrations: ['jira', 'gitlab'],
  });
  const {group, calls, exactConnectionCalls} = createFixture({
    agents: [...DEFAULT_AGENTS, agent],
    connected: ['jira', 'gitlab'],
  });
  const out = output(await group.delegateRun({
    agent: agent.name,
    prompt: 'compare linked work',
    integrationConnections: integrationConnections('jira'),
  }, SPECIALIST_CONTEXT));

  assert.equal(out.success, false);
  assert.deepEqual(out.missingIntegrations, ['gitlab']);
  assert.equal(calls.length, 0);
  assert.equal(exactConnectionCalls.length, 0);
});

void test('delegate_run rejects stale connections for an unavailable package integration', async () => {
  const {group, calls} = createFixture({
    connected: ['gitlab'],
    available: ['jira'],
  });
  const out = output(await group.delegateRun({
    agent: '@sprout/scm/scm-master',
    prompt: 'list merge requests',
  }, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.match(out.error ?? '', /not available for delegation/u);
  assert.equal(calls.length, 0);
  assert.ok(!out.availableAgents?.some((agent) => agent.name === '@sprout/scm/scm-master'));
});

void test('delegate_run requests approval for mutating direct agents and runs on approval', async () => {
  const {group, calls, approvals} = createFixture({
    connected: ['gitlab'],
    result: {status: 'completed', result: 'changed', sessionId: 'dev-1'},
    approval: {action: 'approved'},
  });
  const out = output(await group.delegateRun(
    {
      agent: 'direct-mutator',
      prompt: 'fix the bug',
    },
    SPECIALIST_CONTEXT,
  ));

  assert.deepEqual(approvals, [{toolName: 'delegate_run', level: 'critical'}]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, undefined);
  assert.equal(calls[0].mounts, undefined);
  assert.equal(calls[0].prompt, 'fix the bug');
  assert.equal(out.result?.status, 'completed');
});

void test('delegate_run aborts when the user denies approval', async () => {
  const {group, calls} = createFixture({
    connected: ['gitlab'],
    approval: {action: 'denied'},
  });
  const out = output(await group.delegateRun(
    {agent: 'direct-mutator', prompt: 'fix the bug'},
    SPECIALIST_CONTEXT,
  ));

  assert.equal(out.success, false);
  assert.equal(out.denied, true);
  assert.equal(calls.length, 0);
});

void test('delegate_run does not expose or run agent-mode targets', async () => {
  const {group, calls} = createFixture({connected: ['gitlab']});
  const out = output(await group.delegateRun({
    agent: '@sprout/scm/code-researcher',
    prompt: 'check backlog tasks against code docs tests',
  }, SLACK_CONTEXT));

  assert.equal(out.success, false);
  assert.match(out.error ?? '', /not available for delegation/u);
  assert.ok(!out.availableAgents?.some((agent) => agent.name === '@sprout/scm/code-researcher'));
  assert.equal(calls.length, 0);
});

void test('delegate_run input schema trims and validates required fields', () => {
  const parsed = DelegateRunInputSchema.parse({
    agent: '  @sprout/jira/jira-master  ',
    prompt: '  my issues  ',
    sessionId: '  previous-session  ',
    integrationConnections: integrationConnections('jira'),
  });
  assert.equal(parsed.agent, '@sprout/jira/jira-master');
  assert.equal(parsed.prompt, 'my issues');
  assert.equal(parsed.sessionId, 'previous-session');
  assert.deepEqual(parsed.integrationConnections, integrationConnections('jira'));

  assert.throws(() => DelegateRunInputSchema.parse({agent: '@sprout/jira/jira-master', prompt: '   '}), (e: unknown) => e instanceof ZodError);
  assert.throws(() => DelegateRunInputSchema.parse({prompt: 'x'}), (e: unknown) => e instanceof ZodError);
  assert.throws(
    () => DelegateRunInputSchema.parse({
      agent: '@sprout/scm/developer',
      prompt: 'resume',
      sessionId: 'x'.repeat(257),
    }),
    (e: unknown) => e instanceof ZodError,
  );
});

void test('delegate_run input schema rejects legacy repository and non-direct runtime fields', () => {
  assert.throws(
    () => DelegateRunInputSchema.parse({
      agent: '@sprout/scm/scm-master',
      prompt: 'check backlog',
      repository: 'acme/sprout',
    }),
    (e: unknown) => e instanceof ZodError,
  );
  assert.throws(
    () => DelegateRunInputSchema.parse({
      agent: '@sprout/scm/scm-master',
      prompt: 'check backlog',
      cwd: '/workspace/repo',
    }),
    (e: unknown) => e instanceof ZodError,
  );
  assert.throws(
    () => DelegateRunInputSchema.parse({
      agent: '@sprout/scm/scm-master',
      prompt: 'check backlog',
      mounts: [{name: 'workspace', target: '/etc', access: 'readOnly'}],
    }),
    (e: unknown) => e instanceof ZodError,
  );
});

void test('delegate_run input schema can be exported to JSON Schema', () => {
  const schema = DelegateRunInputSchema.toJSONSchema();

  assert.equal(schema.type, 'object');
  assert.ok(schema.properties);
  assert.equal('integrationConnections' in schema.properties, true);
  assert.equal('cwd' in schema.properties, false);
  assert.equal('mounts' in schema.properties, false);
  assert.equal('repository' in schema.properties, false);
});

void test('list_agents returns delegable agents with connection status for the user', async () => {
  const {group} = createFixture({connected: ['gitlab']});
  const out = (await group.listAgents({}, SLACK_CONTEXT)) as {
    agents: Array<{name: string; connected: boolean | null; requiresApproval: boolean; missingIntegrations: IntegrationProvider[]}>;
  };

  const names = out.agents.map((a) => a.name);
  assert.ok(!names.includes('assistant'), 'non-delegable agent hidden');
  assert.ok(!names.includes('@sprout/scm/developer'), 'developer hidden from assistant');
  assert.ok(!names.includes('@sprout/scm/code-researcher'), 'agent-mode target hidden');
  assert.ok(names.includes('workflow-master'), 'workflow-master remains available to assistant');
  const jira = out.agents.find((a) => a.name === '@sprout/jira/jira-master');
  assert.equal(jira?.connected, false);
  assert.deepEqual(jira?.missingIntegrations, ['jira']);
});
