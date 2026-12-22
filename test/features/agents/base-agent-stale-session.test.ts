import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  AgentRunLifecycle,
  type AgentLifecycleExecuteParams,
} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import {StaleSessionError} from '../../../src/features/agents/llm/contracts/executor.errors';
import {ContinuationSourceUnavailableError} from '../../../src/features/agents/llm/continuations/continuation-coordinator';
import type {LlmRunContext, LlmRunResult} from '../../../src/features/agents/llm/contracts/executor.types';
import type {SessionRunStatus} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {Issue, RunTokenUsage} from '../../../src/shared/contracts/app.types';
import type {MemoryHistoryService} from '../../../src/features/memory/history/memory-history.service';
import {createHarness} from '../memory/memory-harness';
import {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {LlmSessionService} from '../../../src/features/agents/llm/llm-session.service';
import type {TeamPromptsService} from '../../../src/features/agents/prompts/team-prompts.service';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';

const READY_AT = new Date('2100-01-01T00:00:00.000Z');
const STATE_DIGEST = `sha256:${'a'.repeat(64)}`;

class FakeLlm {
  calls: Array<{prompt: string; sessionId: string | null | undefined}> = [];
  errors: Array<Error | null> = [];
  result: LlmRunResult = {
    output: 'ok',
    sessionId: 'fresh-session',
    continuation: {kind: 'fresh', continuationId: 'fresh-session'},
    continuationSnapshot: {
      id: 'fresh-session',
      stateDigest: STATE_DIGEST,
      usage: 'interactive',
      expiresAt: READY_AT,
      access: {teamId: null},
    },
  };

  async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
    this.calls.push({prompt, sessionId: context.sessionId});
    const error = this.errors.shift();
    if (error) throw error;
    await context.onMemoryContextDelivery?.();
    return this.result;
  }
}

class FakeSessions {
  remembered: Array<string | null> = [];
  finished: Array<{runId: number | null; status: SessionRunStatus}> = [];
  started = 0;
  private nextRunId = 1;

  async findSessionId(): Promise<string | null> {
    return null;
  }
  async startRun(): Promise<number | null> {
    this.started += 1;
    return this.nextRunId++;
  }
  async finishRun(runId: number | null, status: SessionRunStatus, _sid: string | null, _t?: RunTokenUsage | null): Promise<boolean> {
    void _sid;
    void _t;
    this.finished.push({runId, status});
    return true;
  }
  rememberSession(_ctx: unknown, sessionId: string | null): void {
    void _ctx;
    this.remembered.push(sessionId);
  }
}

const ISSUE: Issue = {
  key: 'ABC-1',
  summary: 's',
  status: 'open',
  project: 'ABC',
  repository: 'group/repo',
  comments: [],
};

void test('startAgentRun rebuilds the full initial prompt only when prefer source is unavailable before dispatch', async () => {
  const llm = new FakeLlm();
  llm.errors = [new ContinuationSourceUnavailableError('Continuation source is unavailable.', 'old-session')];
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);
  const promptBuilds: boolean[] = [];
  const promptSignals: Array<AbortSignal | undefined> = [];
  const controller = new AbortController();

  const result = await agent.startAgentRun({
    agentName: 'developer',
    sessionId: 'old-session',
    issueKey: ISSUE.key,
    mode: 'agent',
    signal: controller.signal,
    buildPrompt: ({continuation, signal}) => {
      promptBuilds.push(continuation ?? false);
      promptSignals.push(signal);
      return Promise.resolve(continuation ? 'continuation prompt' : 'full initial prompt');
    },
  });

  assert.equal(result.status, 'started');
  if (result.status !== 'started') assert.fail('Expected the run to start.');
  assert.equal(result.output, 'ok');
  assert.equal(result.prompt, 'full initial prompt');
  assert.equal(result.sessionId, 'fresh-session');
  assert.deepEqual(result.continuation, {kind: 'fresh', continuationId: 'fresh-session'});
  assert.equal(llm.calls.length, 2);
  assert.deepEqual(llm.calls.map((call) => call.prompt), ['continuation prompt', 'full initial prompt']);
  assert.equal(llm.calls[0].sessionId, 'old-session');
  assert.equal(llm.calls[1].sessionId, undefined);
  assert.deepEqual(promptBuilds, [true, false]);
  assert.deepEqual(promptSignals, [controller.signal, controller.signal]);
  assert.deepEqual(sessions.remembered, []);
  assert.equal(sessions.finished[0]?.status, 'failed');
  assert.equal(sessions.finished[1]?.status, 'completed');
});

void test('startAgentRun does not fresh-retry a required branch when its source is unavailable', async () => {
  const llm = new FakeLlm();
  llm.errors = [new ContinuationSourceUnavailableError('Continuation source is unavailable.', 'old-session')];
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);

  await assert.rejects(
    agent.startAgentRun({
      agentName: 'developer',
      sessionId: 'old-session',
      continuation: {
        kind: 'branch',
        sourceContinuationId: 'old-session',
        policy: 'required',
      },
      issueKey: ISSUE.key,
      mode: 'agent',
      buildPrompt: () => Promise.resolve('continuation prompt'),
    }),
    ContinuationSourceUnavailableError,
  );
  assert.equal(llm.calls.length, 1);
});

void test('startAgentRun does not fresh-retry an unclassified stale error after dispatch', async () => {
  const llm = new FakeLlm();
  llm.errors = [new StaleSessionError('provider dispatch failed', 'old-session')];
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);

  await assert.rejects(
    agent.startAgentRun({
      agentName: 'developer',
      sessionId: 'old-session',
      issueKey: ISSUE.key,
      mode: 'agent',
      buildPrompt: () => Promise.resolve('continuation prompt'),
    }),
    StaleSessionError,
  );
  assert.equal(llm.calls.length, 1);
});

void test('executePrompt does not stale-retry a plain error', async () => {
  const llm = new FakeLlm();
  llm.errors = [new Error('Codex exited with code 1\nstderr: no rollout found')];
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);

  await assert.rejects(
    execute(agent, {agentName: 'developer', prompt: 'do work', sessionId: 'old-session', issueKey: ISSUE.key}),
    /no rollout found/,
  );
  assert.equal(llm.calls.length, 1);
});

void test('executePrompt does not stale-retry when there was no session to resume', async () => {
  const llm = new FakeLlm();
  llm.errors = [new StaleSessionError('no rollout found', null)];
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);

  await assert.rejects(
    execute(agent, {agentName: 'developer', prompt: 'do work', sessionId: null, issueKey: ISSUE.key}),
    /no rollout found/,
  );
  assert.equal(llm.calls.length, 1);
});

void test('active workflow continuation without a subject binding fails before run creation or dispatch', async () => {
  const llm = new FakeLlm();
  const sessions = new FakeSessions();
  const agent = createLifecycle(llm, sessions);

  await assert.rejects(
    execute(agent, {
      agentName: 'developer',
      prompt: 'do work',
      sessionId: null,
      mcpWorkflowRun: {id: 'wf-1', workflowName: 'workflow'},
    }),
    /requires an exact binding digest/,
  );
  assert.equal(sessions.started, 0);
  assert.equal(llm.calls.length, 0);
});

void test('continuation logs expose lineage mode but no capability handle fragments', async () => {
  const sourceContinuationId = 'parent-capability-secret-123456789';
  const continuationId = 'child-capability-secret-987654321';
  const llm = new FakeLlm();
  llm.result = {
    output: 'ok',
    sessionId: continuationId,
    continuation: {
      kind: 'branched',
      sourceContinuationId,
      continuationId,
    },
    continuationSnapshot: {
      id: continuationId,
      stateDigest: STATE_DIGEST,
      usage: 'interactive',
      expiresAt: READY_AT,
      access: {teamId: null},
    },
  };
  const agent = createLifecycle(llm, new FakeSessions());
  const logs: string[] = [];
  (agent as unknown as {logger: {log(message: string): void; warn(message: string): void}}).logger = {
    log(message) { logs.push(message); },
    warn(message) { logs.push(message); },
  };

  await agent.startAgentRun({
    agentName: 'developer',
    sessionId: sourceContinuationId,
    issueKey: ISSUE.key,
    mode: 'agent',
    buildPrompt: () => Promise.resolve('continuation prompt'),
  });

  const rendered = logs.join('\n');
  assert.doesNotMatch(rendered, /parent-capability|child-capability/);
  assert.match(rendered, /continuation=branch/);
  assert.match(rendered, /continuation=branched changed=true/);
});

function createLifecycle(llm: FakeLlm, sessions: FakeSessions, memoryHistory?: MemoryHistoryService): AgentRunLifecycle {
  return new AgentRunLifecycle(
    llm as never,
    sessions as never,
    sessions as never,
    {emit() {}} as never,
    {recordLlmRequest() {}, recordLlmTokenUsage() {}} as never,
    {recordLlmEvents: async () => undefined} as never,
    undefined,
    memoryHistory,
  );
}

function execute(
  lifecycle: AgentRunLifecycle,
  params: Omit<AgentLifecycleExecuteParams, 'mode'>,
) {
  return lifecycle.executePrompt({...params, mode: 'agent'});
}

void test('fresh continuation fallback delivers the rebuilt memory artifact only to the dispatched run', async (t) => {
  const harness = await createHarness(); t.after(harness.close);
  const llm = new FakeLlm();
  llm.errors = [new ContinuationSourceUnavailableError('Unavailable before dispatch','old-session')];
  const agent = createLifecycle(llm,new FakeSessions(),harness.history);
  await agent.startAgentRun({agentName:'developer',sessionId:'old-session',issueKey:ISSUE.key,mode:'agent',teamId:'T1',userId:'U1',
    buildPrompt: ({continuation,onMemoryPrepared}) => {
      const text = continuation ? 'Memory prepared for an unavailable continuation' : 'Fresh memory actually delivered';
      onMemoryPrepared?.({text,references:[{entity:'Note',id:continuation ? 'discarded' : 'fresh'}]});
      return Promise.resolve(text);
    }});
  const events = await harness.history.listEvents({teamId:'T1',operation:'used'});
  assert.equal(events.total,1);
  assert.equal(events.items[0].recordId,'fresh');
  assert.equal(events.items[0].attributions[0].runId,2);
});

void test('real prompt shaping artifacts reach the dispatched lifecycle and exact encrypted history snapshot', async (t) => {
  const harness = await createHarness(); t.after(harness.close);
  const stored = await harness.memory.remember({candidates:[{ref:'a',entity:'Note',data:{title:'Deployment window',body:'Deploy at eleven.'},relations:[]}]},
    {agentName:'assistant',teamId:'T1',userId:'U1'});
  const builder = new PromptsBuilderService(harness.config,
    {findLatestRunContext: () => Promise.resolve(null)} as unknown as LlmSessionService,
    {getDirections: () => [],getDirectionPrompt: () => null,getDirectionLanguage: () => null} as unknown as TeamPromptsService,
    harness.memory, {byName: () => ({memory:{read:true,write:true,forget:true,entities:['Note'],preparation:{
      query:{source:'currentMessage'},standing:{detail:'summary',limit:5,maxBytes:100},topical:{detail:'summary',limit:5,maxBytes:1200}}}})} as unknown as AgentConfigService);
  const llm = new FakeLlm();
  const lifecycle = createLifecycle(llm,new FakeSessions(),harness.history);
  await lifecycle.startAgentRun({agentName:'assistant',mode:'agent',teamId:'T1',userId:'U1',
    buildPrompt: async ({onMemoryPrepared}) => 'System instructions\n' + await builder.buildMemoryContext('assistant',
      {messages:[],currentMessage:{role:'user',content:'Deployment window'}}, {principal:{teamId:'T1',userId:'U1'},onMemoryPrepared})});
  const events = await harness.history.listEvents({teamId:'T1',operation:'used'});
  assert.equal(events.total,1);
  assert.equal(events.items[0].recordId,stored.entries[0].id);
  const snapshot = await harness.history.getSnapshot('T1',events.items[0].snapshotId ?? '');
  assert.equal(snapshot.status,'available');
  if (snapshot.status === 'available') {
    assert.equal(typeof snapshot.payload,'string');
    assert.equal(llm.calls[0].prompt,'System instructions\n' + String(snapshot.payload));
  }
});
