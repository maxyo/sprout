import {EvalWorkflowCheckpointResultSchema} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import {randomUUID} from 'node:crypto';
import {
    getEvalAtlassianStubState,
    getEvalGitLabStubState,
    getEvalFormationJob,
    getEvalWorkflowStepOutputs,
    getEvalWorkflowEvidence,
    getEvalWorkflowDiagnostics,
    getEvalTrace,
    postEvalDynamicWorkflow,
    postEvalConversationReplay,
    postEvalRun,
    postEvalMemoryQuery,
    postEvalAtlassianStub,
    postEvalFixtureStorage,
    postEvalGitLabStub,
    postEvalGitLabDiscussions,
    postEvalWorkflow,
    postEvalWorkflowMemoryFixture,
    releaseEvalAtlassianStub,
    releaseEvalFixtureStorage,
    releaseEvalGitLabStub,
    releaseEvalWorkflowStorages,
    type EvalRunResponse,
    type EvalFormationJobResponse,
    type EvalGitLabStubState,
    type EvalJiraStubState,
    type EvalRuntimeMode,
    type EvalTerminalWorkflowResultEnvelope,
    type EvalTraceContinuation,
    type EvalTraceToolCall,
    type EvalWorkflowStepOutput,
} from '../helpers/eval-client';
import type {LlmCredential} from '../helpers/fixture';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';
import {ContinuationIdSchema} from '../../../src/features/agents/llm/continuations/continuation.contracts';
import {GitLabStubScenarioSchema} from '../../../packages/scm/src/integrations/gitlab/stub/scenario';
import {EvalTimeoutBudget} from '../helpers/timeout-budget';
import type {
    AgentEvalCase,
    DynamicWorkflowEvalCase,
    EvalCheck,
    EvalProvider,
    WorkflowEvalCase,
} from './case-schema';
import {
    evaluateCheck,
    redactValue,
    type CheckContext,
    type CheckResult,
    type EvalMemoryPrincipalState,
    type EvalMemoryState,
    type JudgeClient,
} from './checks';
import {buildTrialVars, renderTemplate} from './template';
import type {EvalTrialResult, EvalTrialTokens, EvalWorkflowOutcome} from './report';
import {captureMemoryFailureDiagnostics, type MemoryFailureDiagnostics} from './memory-failure-diagnostics';
import {captureAgentStepEvidence, type AgentStepEvidence} from './agent-step-evidence';
import {EvalWorkflowEvidenceResponseSchema, type EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import {EvalWorkflowDiagnosticsSchema, type EvalWorkflowDiagnostics} from '../overlay/src/eval/eval-workflow-diagnostics.schemas';
import {runWorkflowPrelude, type EvalWorkflowPreludeResult} from './workflow-prelude';
import {EvalGitLabDiscussionsRequestSchema, type EvalGitLabDiscussionsReceipt} from '../overlay/src/eval/eval-gitlab-discussions.schemas';
import {EvalWorkflowMemorySeedSchema, EvalWorkflowMemoryFixtureResponseSchema,
    type EvalWorkflowMemoryFixtureResponse} from '../overlay/src/eval/eval-workflow-memory-fixture.schemas';

const MEMORY_STATE_CHECK_KINDS: ReadonlySet<EvalCheck['kind']> = new Set([
    'memory_written',
    'memory_absent',
    'memory_no_leak',
    'memory_converged',
    'memory_relation',
]);

export type TrialCredentials = LlmCredential;

export type TrialRunnerDeps = {
    baseUrl: string;
    timeoutMs: number;
    credentials: TrialCredentials;
    runtimeMode: EvalRuntimeMode;
    judge: JudgeClient | null;
    postEvalRun?: typeof postEvalRun;
    postEvalConversationReplay?: typeof postEvalConversationReplay;
    getEvalFormationJob?: typeof getEvalFormationJob;
    getEvalTrace?: typeof getEvalTrace;
    postEvalMemoryQuery?: typeof postEvalMemoryQuery;
    postEvalWorkflowMemoryFixture?: typeof postEvalWorkflowMemoryFixture;
    claimRuntimeFailure?: () => string | null;
};

export async function runAgentTrial(
    evalCase: AgentEvalCase,
    agentName: string,
    provider: EvalProvider,
    trialIndex: number,
    deps: TrialRunnerDeps,
): Promise<EvalTrialResult> {
    const vars = buildTrialVars(evalCase.vars, {
        caseId: evalCase.id,
        subject: agentName,
        provider,
        trialIndex,
    });
    const secrets = collectSecrets(deps.credentials);
    const startedAt = Date.now();
    const runIds: number[] = [];
    let agentStepEvidence: AgentStepEvidence | undefined;
    const checks: EvalTrialResult['checks'] = [];
    const tokens: EvalTrialTokens[] = [];
    const executionInput: Extract<
        EvalTrialResult['executionInput'],
        {kind: 'agent'}
    > = {
        kind: 'agent',
        agentName,
        requestedRuntimeMode: deps.runtimeMode,
        steps: [],
    };
    const budget = new EvalTimeoutBudget(evalCase.timeoutMs ?? deps.timeoutMs, 'eval agent trial');
    const DEFAULT_PRINCIPAL = '__default__';
    // Concrete ids are minted per trial from `vars.unique`, which already embeds the
    // case, subject, provider and trial index. Trials inside one cell share the same
    // container and therefore the same memory database; a stable id would couple them.
    const principals = new Map<string, {userId: string; teamId: string}>();
    for (const declared of evalCase.principals) {
        principals.set(declared.id, {
            userId: `eval:agent:${vars.unique}:${declared.id}`,
            teamId: `eval:team:${vars.unique}:${declared.team ?? declared.id}`,
        });
    }
    // One continuation chain and one session counter per principal: switching principals
    // must never branch the other principal's conversation.
    const continuationByPrincipal = new Map<string, string | null>();
    const sessionIndexByPrincipal = new Map<string, number>();
    // The trial result reports one continuation; with per-principal chains that is the
    // last one used, which is what a single-principal case has always reported.
    let lastContinuationId: string | null = null;
    let output: unknown = null;
    let memoryDiagnostics: MemoryFailureDiagnostics | undefined;
    let memorySeedReceipt: EvalWorkflowMemoryFixtureResponse | undefined;
    const memoryGraphEvidence: NonNullable<EvalTrialResult['memoryGraphEvidence']> = [];
    try {
        if (evalCase.memorySeed !== undefined) {
            const principal = [...principals.values()][0];
            if (principal === undefined || principals.size !== 1) throw new Error('Agent memory seed requires one principal.');
            const runId = randomUUID();
            memorySeedReceipt = await (deps.postEvalWorkflowMemoryFixture ?? postEvalWorkflowMemoryFixture)(deps.baseUrl, {
                runId, ...principal,
                seed: EvalWorkflowMemorySeedSchema.parse(renderWorkflowInputs(evalCase.memorySeed, vars, 'memorySeed')),
            }, budget.remaining('eval agent memory fixture'));
            if (memorySeedReceipt.runId !== runId || memorySeedReceipt.userId !== principal.userId
                || memorySeedReceipt.teamId !== principal.teamId) throw new Error('Agent memory seed receipt principal mismatch.');
        }
        for (const [stepIndex, step] of evalCase.steps.entries()) {
            const principalId = step.principal ?? DEFAULT_PRINCIPAL;
            const principal = principals.get(principalId);
            if (step.session === 'new' || !sessionIndexByPrincipal.has(principalId)) {
                sessionIndexByPrincipal.set(
                    principalId,
                    (sessionIndexByPrincipal.get(principalId) ?? -1) + 1,
                );
                if (step.session === 'new') continuationByPrincipal.set(principalId, null);
            }
            const sessionKey = `s${sessionIndexByPrincipal.get(principalId) ?? 0}`;
            const continuationId = continuationByPrincipal.get(principalId) ?? null;
            const replay = 'replay' in step ? step.replay : null;
            const prompt = 'replay' in step
                ? step.replay.messages.map((message) => (
                    `${message.role}: ${renderTemplate(
                        message.content,
                        vars,
                        `steps[${stepIndex}].replay.messages`,
                    )}`
                )).join('\n')
                : renderTemplate(step.prompt, vars, `steps[${stepIndex}].prompt`);
            const observedAt = replay === null ? new Date().toISOString() : undefined;
            const executionStep: (typeof executionInput.steps)[number] = {
                prompt,
                ...(observedAt === undefined ? {} : {observedAt}),
                approvals: step.approvals ?? null,
                actualRuntimeMode: null,
            };
            executionInput.steps.push(executionStep);
            const response: EvalRunResponse = replay === null
                ? await (deps.postEvalRun ?? postEvalRun)(deps.baseUrl, {
                    agentName,
                    prompt,
                    observedAt,
                    provider,
                    runtimeMode: deps.runtimeMode,
                    credentialKind: deps.credentials.credentialKind,
                    sourceContinuationId: continuationId ?? undefined,
                    ...(principal === undefined ? {} : {principal}),
                    ...(evalCase.principals.length === 0 && step.session !== 'new'
                        ? {}
                        : {sessionKey}),
                    approvals: step.approvals,
                }, budget.remaining(`agent step ${stepIndex} run`))
                : await runReplayStep({
                    baseUrl: deps.baseUrl,
                    agentName,
                    provider,
                    runtimeMode: deps.runtimeMode,
                    credentialKind: deps.credentials.credentialKind,
                    continuationId,
                    principal,
                    sessionKey,
                    replay,
                    vars,
                    stepIndex,
                    timeoutMs: budget.remaining(`agent step ${stepIndex} replay`),
                    post: deps.postEvalConversationReplay ?? postEvalConversationReplay,
                });
            if (response.requestedRuntimeMode !== deps.runtimeMode) {
                throw new Error(
                    `Eval agent response reported requestedRuntimeMode=${response.requestedRuntimeMode}; `
                    + `expected ${deps.runtimeMode}.`,
                );
            }
            executionStep.actualRuntimeMode = response.actualRuntimeMode;
            const sourceContinuationId: string | null = continuationId;
            const nextContinuationId = validateContinuationId(response.continuationId);
            if (
                sourceContinuationId !== null
                && nextContinuationId === sourceContinuationId
            ) {
                throw new Error('Eval continuation branch reused its source instead of creating a child.');
            }
            continuationByPrincipal.set(principalId, nextContinuationId);
            lastContinuationId = nextContinuationId;
            output = {success: response.success, result: response.result};
            const responseTokens = response.tokenUsage
                ? {
                    input: response.tokenUsage.inputTokens,
                    cachedInput: response.tokenUsage.cachedInputTokens,
                    output: response.tokenUsage.outputTokens,
                }
                : null;
            if (responseTokens) tokens.push(responseTokens);
            let toolCalls: EvalTraceToolCall[] = [];
            let continuation: EvalTraceContinuation | null = null;
            let traceCaptured = false;
            let runtimeDiagnostics: unknown;
            try {
                if (response.runId !== null) {
                    runIds.push(response.runId);
                    const trace = await (deps.getEvalTrace ?? getEvalTrace)(
                        deps.baseUrl,
                        response.runId,
                        budget.remaining(`agent step ${stepIndex} trace`),
                    );
                    toolCalls = trace.toolCalls;
                    continuation = trace.continuation;
                    runtimeDiagnostics = trace.runtimeDiagnostics;
                    traceCaptured = true;
                    if (!responseTokens) {
                        tokens.push({
                            input: trace.run.inputTokens,
                            cachedInput: trace.run.cachedInputTokens,
                            output: trace.run.outputTokens,
                        });
                    }
                }
            } finally {
                agentStepEvidence = captureAgentStepEvidence(agentStepEvidence, {
                    step: stepIndex, response, traceCaptured, toolCalls, continuation, runtimeDiagnostics,
                }, secrets);
            }
            const formation = replay === null || response.runId === null
                ? null
                : await waitForFormationJob({
                    baseUrl: deps.baseUrl,
                    sourceRunId: response.runId,
                    budget,
                    stepIndex,
                    get: deps.getEvalFormationJob ?? getEvalFormationJob,
                });
            let memoryState: EvalMemoryState | null = null;
            if (step.checks.some((check) => MEMORY_STATE_CHECK_KINDS.has(check.kind))) {
                // Every declared principal is read, not just this step's: memory_no_leak
                // asserts a canary did NOT reach the others.
                const byPrincipal: Record<string, EvalMemoryPrincipalState> = {};
                const query = deps.postEvalMemoryQuery ?? postEvalMemoryQuery;
                const graph = step.checks.some((check) => check.kind === 'memory_relation');
                const persistedWriteEvidence = step.checks.some((check) => check.kind === 'memory_written'
                    && (check.includeHistorical === true || check.includeEnded === true));
                for (const [id, minted] of principals.entries()) {
                    const state = await query(deps.baseUrl, {
                        principal: minted,
                        agentName,
                        ...(graph ? {complete: true, includeRelations: true} : {}),
                    }, budget.remaining(`agent step ${stepIndex} memory`));
                    const writeViews: Pick<EvalMemoryPrincipalState, 'historical' | 'ended'> = {};
                    for (const view of ['historical', 'ended'] as const) {
                        const flag = view === 'historical' ? 'includeHistorical' : 'includeEnded';
                        if (!step.checks.some((check) => check.kind === 'memory_written'
                            && check[flag] === true && (check.principal ?? principalId) === id)) continue;
                        const evidence = await query(deps.baseUrl, {
                            principal: minted, agentName, [flag]: true,
                        }, budget.remaining(`agent step ${stepIndex} ${view} memory`));
                        if (view === 'historical') {
                            if (evidence.historicalValidAt === undefined) {
                                throw new Error('Historical memory response omitted its valid-time snapshot coordinate.');
                            }
                            writeViews.historical = {entries: evidence.entries, truncated: evidence.truncated,
                                validAt: evidence.historicalValidAt};
                        } else {
                            if (evidence.temporalMode !== 'includeEnded') {
                                throw new Error('Ended memory response omitted its includeEnded temporal mode.');
                            }
                            writeViews.ended = {entries: evidence.entries, truncated: evidence.truncated};
                        }
                    }
                    byPrincipal[id] = {
                        ...writeViews,
                        userId: minted.userId,
                        teamId: minted.teamId,
                        entries: state.entries,
                        truncated: state.truncated,
                        ...(state.relations === undefined ? {} : {relations: state.relations}),
                        ...(state.relationsTruncated === undefined ? {} : {relationsTruncated: state.relationsTruncated}),
                    };
                }
                memoryState = {stepPrincipal: principalId, byPrincipal};
                if (graph || persistedWriteEvidence) {
                    const evidence = redactValue(memoryState, secrets);
                    const truncated = Buffer.byteLength(JSON.stringify(evidence), 'utf8') > 512 * 1024;
                    memoryGraphEvidence.push({step: stepIndex, memory: truncated
                        ? {error: 'memory_graph_report_budget_exceeded'} : evidence, truncated});
                }
            }
            const ctx: CheckContext = {
                response,
                formation,
                memory: memoryState,
                gitlabStubState: null,
                workflowSteps: [],
                agentRuns: [],
                agentRunsTruncated: false,
                agentMcpCalls: [],
                agentMcpCallsTruncated: false,
                trialIndex,
                continuation,
                toolCalls,
                vars,
                secrets,
                provider,
                judge: deps.judge,
                judgePrincipal: null,
            };
            const stepResults: CheckResult[] = [];
            try {
                for (const check of step.checks) {
                    const result = await evaluateCheck(check, {
                        ...ctx,
                        requestTimeoutMs: budget.remaining(`agent step ${stepIndex} check ${check.kind}`),
                    });
                    checks.push({step: stepIndex, ...result});
                    stepResults.push(result);
                    addJudgeTelemetry(result, runIds, tokens);
                }
            } finally {
                memoryDiagnostics = captureMemoryFailureDiagnostics(
                    memoryDiagnostics, stepIndex, step.checks, stepResults, ctx,
                );
            }
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const runtimeFailure = shouldAnnotateEvalServiceFailure(message)
            ? deps.claimRuntimeFailure?.()
            : null;
        return {
            ok: false,
            ...(agentStepEvidence === undefined ? {} : {agentStepEvidence}),
            ...(memoryDiagnostics === undefined ? {} : {memoryDiagnostics}),
            ...(memorySeedReceipt === undefined ? {} : {memorySeedReceipt}),
            ...(memoryGraphEvidence.length === 0 ? {} : {memoryGraphEvidence}),
            latencyMs: Date.now() - startedAt,
            executionInput,
            runIds,
            workflowRunId: null,
            continuationId: lastContinuationId,
            tokens: sumTokens(tokens),
            checks,
            output,
            workflowOutcome: null,
            agentRuns: [],
            agentRunsTruncated: false,
            workflow: null,
            error: appendEvalServiceFailure(message, runtimeFailure),
        };
    }
    return {
        ok: checks.every((check) => check.ok),
        ...(agentStepEvidence === undefined ? {} : {agentStepEvidence}),
        ...(memoryDiagnostics === undefined ? {} : {memoryDiagnostics}),
        ...(memorySeedReceipt === undefined ? {} : {memorySeedReceipt}),
        ...(memoryGraphEvidence.length === 0 ? {} : {memoryGraphEvidence}),
        latencyMs: Date.now() - startedAt,
        executionInput,
        runIds,
        workflowRunId: null,
        continuationId: lastContinuationId,
        tokens: sumTokens(tokens),
        checks,
        output,
        workflowOutcome: null,
        agentRuns: [],
        agentRunsTruncated: false,
        workflow: null,
        error: null,
    };
}

async function runReplayStep(input: Readonly<{
    baseUrl: string;
    agentName: string;
    provider: EvalProvider;
    runtimeMode: EvalRuntimeMode;
    credentialKind: TrialCredentials['credentialKind'];
    continuationId: string | null;
    principal: {userId: string; teamId?: string} | undefined;
    sessionKey: string;
    replay: Readonly<{
        sourceSessionId: string;
        turnId: string;
        messages: readonly Readonly<{
            messageId: string;
            role: 'user' | 'assistant';
            content: string;
            observedAt: string;
            sessionNumber: number;
            messageNumber: number;
        }>[];
    }>;
    vars: Readonly<Record<string, string>>;
    stepIndex: number;
    timeoutMs: number;
    post: typeof postEvalConversationReplay;
}>): Promise<EvalRunResponse> {
    if (input.principal === undefined) {
        throw new Error('Conversation replay requires a declared principal.');
    }
    const replayObservedAt = new Date().toISOString();
    const replay = await input.post(input.baseUrl, {
        agentName: input.agentName,
        provider: input.provider,
        runtimeMode: input.runtimeMode,
        credentialKind: input.credentialKind,
        principal: input.principal,
        sessionKey: input.sessionKey,
        sourceSessionId: renderTemplate(
            input.replay.sourceSessionId,
            input.vars,
            `steps[${input.stepIndex}].replay.sourceSessionId`,
        ),
        turnId: renderTemplate(
            input.replay.turnId,
            input.vars,
            `steps[${input.stepIndex}].replay.turnId`,
        ),
        completion: {mode: 'importedAssistant'},
        sourceContinuationId: input.continuationId ?? undefined,
        messages: input.replay.messages.map((message, messageIndex) => ({
            messageId: renderTemplate(
                message.messageId,
                input.vars,
                `steps[${input.stepIndex}].replay.messages[${messageIndex}].messageId`,
            ),
            role: message.role,
            content: renderTemplate(
                message.content,
                input.vars,
                `steps[${input.stepIndex}].replay.messages[${messageIndex}].content`,
            ),
            observedAt: message.observedAt === 'now' ? replayObservedAt : message.observedAt,
            sessionNumber: message.sessionNumber,
            messageNumber: message.messageNumber,
        })),
    }, input.timeoutMs);
    return {
        success: true,
        result: replay.result,
        continuationId: replay.continuationId,
        runId: replay.runId,
        tokenUsage: replay.tokenUsage,
        requestedRuntimeMode: replay.requestedRuntimeMode,
        actualRuntimeMode: replay.actualRuntimeMode,
    };
}

async function waitForFormationJob(input: Readonly<{
    baseUrl: string;
    sourceRunId: number;
    budget: EvalTimeoutBudget;
    stepIndex: number;
    get: typeof getEvalFormationJob;
}>): Promise<EvalFormationJobResponse> {
    for (;;) {
        const formation = await input.get(
            input.baseUrl,
            input.sourceRunId,
            input.budget.remaining(`agent step ${input.stepIndex} formation`),
        );
        if (
            formation.status === 'missing'
            || formation.status === 'completed'
            || formation.status === 'failed'
        ) return formation;
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
}

export async function runWorkflowTrial(
    evalCase: WorkflowEvalCase,
    provider: EvalProvider,
    trialIndex: number,
    deps: TrialRunnerDeps,
): Promise<EvalTrialResult> {
    const vars = buildTrialVars(evalCase.vars, {
        caseId: evalCase.id,
        subject: evalCase.workflow.name,
        provider,
        trialIndex,
    });
    const secrets = collectSecrets(deps.credentials, evalCase);
    const startedAt = Date.now();
    const runIds: number[] = [];
    const checks: EvalTrialResult['checks'] = [];
    const tokens: EvalTrialTokens[] = [];
    const executionInput: Extract<
        EvalTrialResult['executionInput'],
        {kind: 'workflow'}
    > = {
        kind: 'workflow',
        workflowName: evalCase.workflow.name,
        requestedRuntimeMode: deps.runtimeMode,
        inputs: {},
    };
    const budget = new EvalTimeoutBudget(evalCase.timeoutMs ?? deps.timeoutMs, 'eval workflow trial');
    let workflowRunId: string | null = null;
    let output: unknown = null;
    let workflowOutcome: EvalWorkflowOutcome | null = null;
    let workflowCheckpoint: EvalTrialResult['workflowCheckpoint'];
    let agentRuns: EvalTrialResult['agentRuns'] = [];
    let agentRunsTruncated = false;
    let workflow: EvalTrialResult['workflow'] = null;
    let fixtureStorageName: string | null = null;
    let fixtureUserId: string | undefined;
    let gitlabStubUserId: string | null = null;
    let gitlabStubState: EvalGitLabStubState | null = null;
    let atlassianStubUserId: string | null = null;
    let jiraStubState: EvalJiraStubState | null = null;
    let workflowSteps: EvalWorkflowStepOutput[] = [];
    let workflowEvidence: EvalWorkflowEvidenceResponse | null = null;
    let workflowDiagnostics: EvalWorkflowDiagnostics | undefined;
    let memorySeedReceipt: EvalWorkflowMemoryFixtureResponse | null = null;
    let workflowPrelude: EvalWorkflowPreludeResult | null = null;
    let gitlabDiscussionsReceipt: EvalGitLabDiscussionsReceipt | undefined;
    const requestedStepIds = requestedWorkflowStepIds(evalCase);
    const retainWorkflowStorages = evalCase.checks.some((check) => check.kind === 'llm_judge');
    // Storage mounts resolve against the root run id, so the run id is minted
    // here: the fixture storage is created owned by it before the launch uses it.
    const presetRunId = randomUUID();
    const teamId = evalCase.evidence === undefined ? 'eval' : `eval:team:${presetRunId}`;
    const isolatedTeam = evalCase.evidence === undefined ? {} : {teamId};
    const captureWorkflowDiagnostics = async (): Promise<void> => {
        if (workflowRunId === null || fixtureUserId === undefined || workflowDiagnostics !== undefined) return;
        try {
            const captured = await getEvalWorkflowDiagnostics(deps.baseUrl, {
                runId: presetRunId, userId: fixtureUserId,
            }, 10_000);
            workflowDiagnostics = EvalWorkflowDiagnosticsSchema.parse(redactValue(captured, secrets));
        } catch {
            workflowDiagnostics = EvalWorkflowDiagnosticsSchema.parse({
                rootRunId: presetRunId, capturedAt: new Date().toISOString(), phase: 'requested',
                complete: false, truncated: false, missing: ['diagnostics_unavailable'], runs: [], steps: [],
            });
        }
    };
    try {
        if (evalCase.repository !== undefined) {
            const fixture = await postEvalFixtureStorage(deps.baseUrl, {
                fixture: evalCase.repository.fixture,
                ...(evalCase.repository.patch === undefined
                    ? {}
                    : {patch: evalCase.repository.patch}),
                storageName: evalCase.repository.storageName,
                workflowRunId: presetRunId,
                ...isolatedTeam,
            }, budget.remaining('eval fixture storage'));
            fixtureStorageName = fixture.storageName;
            fixtureUserId = fixture.userId;
            vars.storageId = fixture.storageId;
            vars.storageName = fixture.storageName;
            vars.storageOwnerId = presetRunId;
            vars.baseSha = fixture.baseSha;
            vars.headSha = fixture.headSha;
        }
        if (evalCase.gitlab !== undefined) {
            // The stub is per trial, so the eval user is too: its connection carries
            // the stub's own address and must not outlive or leak into another case.
            fixtureUserId ??= `eval:workflow:gitlab-${presetRunId}`;
            const stub = await postEvalGitLabStub(deps.baseUrl, {
                fixture: evalCase.gitlab.fixture,
                ...(evalCase.gitlab.patch === undefined
                    ? {}
                    : {patch: evalCase.gitlab.patch}),
                ...(evalCase.gitlab.patches === undefined
                    ? {}
                    : {patches: evalCase.gitlab.patches}),
                userId: fixtureUserId,
                scenario: evalCase.gitlab.scenario,
                ...isolatedTeam,
            }, budget.remaining('eval gitlab stub'));
            gitlabStubUserId = fixtureUserId;
            vars.projectPath = stub.projectPath;
            // A develop case starts without a merge request, so the variable is
            // only offered when the scenario actually seeded one.
            if (stub.mergeRequestIid !== null) {
                vars.mergeRequestIid = String(stub.mergeRequestIid);
            }
            vars.baseSha = stub.baseSha;
            vars.previousHeadSha = stub.previousHeadSha;
            vars.headSha = stub.headSha;
            vars.gitlabBaseUrl = stub.baseUrl;
        }
        if (evalCase.jira !== undefined || evalCase.confluence !== undefined) {
            // Jira and Confluence share one stub process per trial, so the eval user
            // and its connections are per trial too and never outlive the case.
            fixtureUserId ??= `eval:workflow:atlassian-${presetRunId}`;
            const stub = await postEvalAtlassianStub(deps.baseUrl, {
                userId: fixtureUserId,
                ...isolatedTeam,
                ...(evalCase.jira === undefined ? {} : {jira: evalCase.jira}),
                ...(evalCase.confluence === undefined ? {} : {confluence: evalCase.confluence}),
            }, budget.remaining('eval atlassian stub'));
            atlassianStubUserId = fixtureUserId;
            if (stub.jira !== null) {
                vars.jiraBaseUrl = stub.baseUrl;
                vars.jiraProjectKey = stub.jira.projectKey;
                const firstIssueKey = stub.jira.issueKeys[0];
                if (firstIssueKey !== undefined) vars.issueKey = firstIssueKey;
            }
            if (stub.confluence !== null) {
                vars.confluenceBaseUrl = stub.baseUrl;
                vars.confluenceSpaceKey = stub.confluence.spaceKey;
                const firstPageId = stub.confluence.pageIds[0];
                if (firstPageId !== undefined) vars.confluencePageId = firstPageId;
                const firstPageUrl = stub.confluence.pageUrls[0];
                if (firstPageUrl !== undefined) vars.confluencePageUrl = firstPageUrl;
            }
        }
        if (retainWorkflowStorages || evalCase.evidence !== undefined) {
            fixtureUserId ??= `eval:workflow:judge-${presetRunId}`;
        }
        if (evalCase.memorySeed !== undefined) {
            if (fixtureUserId === undefined || teamId === 'eval') {
                throw new Error('Workflow memory fixture requires an isolated evidence principal.');
            }
            memorySeedReceipt = await postEvalWorkflowMemoryFixture(deps.baseUrl, {
                runId: presetRunId, userId: fixtureUserId, teamId,
                seed: EvalWorkflowMemorySeedSchema.parse(renderWorkflowInputs(evalCase.memorySeed, vars, 'memorySeed')),
            }, budget.remaining('eval workflow memory fixture'));
            if (memorySeedReceipt.runId !== presetRunId || memorySeedReceipt.userId !== fixtureUserId
                || memorySeedReceipt.teamId !== teamId) {
                throw new Error('Workflow memory fixture receipt does not match the trial principal and run.');
            }
        }
        executionInput.inputs = renderWorkflowInputs(evalCase.inputs, vars);
        // A scripted agent answer is rendered exactly like an input, so a case can
        // template a fixture value into the answer it hands the workflow.
        const agentOutputs = renderWorkflowInputs(
            evalCase.agentOutputs,
            vars,
            'agentOutputs',
        );
        const initialAgentOutputs = renderWorkflowInputs(
            evalCase.initialAgentOutputs ?? {},
            vars,
            'initialAgentOutputs',
        );
        if (evalCase.prelude !== undefined) {
            if (fixtureUserId === undefined) throw new Error('Prelude requires an isolated fixture principal.');
            workflowPrelude = await runWorkflowPrelude({
                baseUrl: deps.baseUrl,
                request: {workflowName: evalCase.workflow.name, userId: fixtureUserId, teamId,
                    provider, runtimeMode: deps.runtimeMode, credentialKind: deps.credentials.credentialKind,
                    approvals: evalCase.approvals},
                prelude: evalCase.prelude,
                inputs: renderWorkflowInputs(evalCase.prelude.inputs, vars, 'prelude.inputs'),
                budget, vars, secrets, trialIndex,
            });
            runIds.push(...workflowPrelude.runIds);
            tokens.push(workflowPrelude.tokens);
            checks.push(...workflowPrelude.checks.map((check) => ({...check, step: 0, label: `prelude:${check.kind}`})));
            if (!workflowPrelude.ok) throw new Error('Prelude did not pass; the main workflow was not launched. See workflowPrelude evidence.');
        }
        if (evalCase.gitlab?.afterPreludeDiscussions !== undefined) {
            if (workflowPrelude?.ok !== true || gitlabStubUserId === null) {
                throw new Error('Discussion fixture append requires a successful prelude and an existing GitLab stub.');
            }
            const request = EvalGitLabDiscussionsRequestSchema.parse({
                userId: gitlabStubUserId, mergeRequestIid: Number(vars.mergeRequestIid), expectedHeadSha: vars.headSha,
                discussions: renderWorkflowInputs({discussions: evalCase.gitlab.afterPreludeDiscussions}, vars,
                    'gitlab.afterPreludeDiscussions').discussions,
            });
            gitlabDiscussionsReceipt = await postEvalGitLabDiscussions(deps.baseUrl, request,
                budget.remaining('append prelude GitLab discussions'));
            if (gitlabDiscussionsReceipt.userId !== request.userId
                || gitlabDiscussionsReceipt.mergeRequestIid !== request.mergeRequestIid
                || gitlabDiscussionsReceipt.headSha !== request.expectedHeadSha
                || JSON.stringify(gitlabDiscussionsReceipt.discussionIds) !== JSON.stringify(request.discussions.map(({id}) => id))) {
                throw new Error('Discussion fixture receipt does not match the requested principal, revision or discussions.');
            }
        }
        fixtureUserId ??= `eval:workflow:${presetRunId}`;
        const workflowTimeoutMs = budget.remaining(`workflow ${evalCase.workflow.name}`);
        workflowRunId = presetRunId;
        const response = await postEvalWorkflow(deps.baseUrl, {
            workflowName: evalCase.workflow.name,
            inputs: executionInput.inputs,
            ...(evalCase.checkpoint === undefined ? {} : {checkpoint: evalCase.checkpoint}),
            userId: fixtureUserId,
            runId: presetRunId,
            ...(evalCase.approvals === undefined ? {} : {approvals: evalCase.approvals}),
            ...(Object.keys(agentOutputs).length === 0 ? {} : {agentOutputs}),
            ...(Object.keys(initialAgentOutputs).length === 0 ? {} : {initialAgentOutputs}),
            provider,
            runtimeMode: deps.runtimeMode,
            credentialKind: deps.credentials.credentialKind,
            ...(retainWorkflowStorages ? {retainWorkflowStorages: true} : {}),
            ...isolatedTeam,
        }, workflowTimeoutMs);
        if (response.requestedRuntimeMode !== deps.runtimeMode) {
            throw new Error(
                `Eval workflow response reported requestedRuntimeMode=${response.requestedRuntimeMode}; `
                + `expected ${deps.runtimeMode}.`,
            );
        }
        if (response.workflowName !== evalCase.workflow.name) {
            throw new Error(
                `workflow reference resolved to "${response.workflowName}" `
                + `instead of "${evalCase.workflow.name}"`,
            );
        }
        agentRuns = response.agentRuns;
        agentRunsTruncated = response.agentRunsTruncated;
        runIds.push(...agentRuns.map((run) => run.runId));
        tokens.push(...agentRuns.map((run) => ({
            input: run.inputTokens,
            cachedInput: run.cachedInputTokens,
            output: run.outputTokens,
        })));
        if (response.kind === 'launch_error') {
            workflowRunId = null;
            workflowOutcome = {
                status: 'launch_failed',
                error: {
                    code: response.error.code,
                    category: null,
                    message: response.error.message,
                },
            };
        } else {
            workflowRunId = response.envelope.runId;
            output = response.envelope.output;
            if (response.kind === 'checkpoint') {
                workflowCheckpoint = EvalWorkflowCheckpointResultSchema.parse(response.checkpoint);
                if (evalCase.checkpoint === undefined || workflowCheckpoint.observation.rootRunId !== workflowRunId
                    || response.envelope.status !== 'waiting'
                    || workflowCheckpoint.observation.pending.workflowName !== evalCase.checkpoint.workflowName
                    || workflowCheckpoint.observation.pending.stepId !== evalCase.checkpoint.stepId
                    || evalCase.checkpoint.captures.some((selector) => {
                        const captured = workflowCheckpoint?.observation.captures[selector.name];
                        return captured?.workflowName !== selector.workflowName || captured.stepId !== selector.stepId;
                    })) throw new Error('Unexpected or mismatched workflow checkpoint response.');
                workflowOutcome = {status: 'waiting_checkpoint', error: null};
                checks.push({step: 0, kind: 'workflow_checkpoint_cleanup', ok: workflowCheckpoint.cleanup.ok,
                    detail: workflowCheckpoint.cleanup.error});
            } else {
                workflowOutcome = terminalWorkflowOutcome(response.envelope);
            }
            workflow = {
                name: response.workflowName,
                configId: response.workflowConfigId,
                catalogSnapshotId: response.catalogSnapshotId,
                catalogSnapshotHash: response.catalogSnapshotHash,
                workflowGraphHash: response.workflowGraphHash,
            };
            if (response.kind === 'terminal' && response.envelope.status !== 'completed') {
                await captureWorkflowDiagnostics();
            }
        }
        if (workflowRunId !== null && requestedStepIds.length > 0) {
            workflowSteps = (await getEvalWorkflowStepOutputs(
                deps.baseUrl,
                workflowRunId,
                evalCase.workflow.name,
                requestedStepIds,
                budget.remaining('eval workflow step outputs'),
            )).steps;
        }
        if (gitlabStubUserId !== null) {
            const repositorySnapshot = requestedGitLabRepositorySnapshot(evalCase, vars);
            gitlabStubState = (await getEvalGitLabStubState(
                deps.baseUrl,
                gitlabStubUserId,
                repositorySnapshot,
                budget.remaining('eval gitlab stub state'),
            )).state;
        }
        if (atlassianStubUserId !== null) {
            jiraStubState = (await getEvalAtlassianStubState(
                deps.baseUrl,
                atlassianStubUserId,
                budget.remaining('eval atlassian stub state'),
            )).state?.jira ?? null;
        }
        if (workflowRunId !== null && fixtureUserId !== undefined && evalCase.evidence !== undefined) {
            workflowEvidence = await getEvalWorkflowEvidence(deps.baseUrl, {
                ...evalCase.evidence,
                runId: workflowRunId,
                userId: fixtureUserId,
                teamId,
            }, budget.remaining('eval workflow evidence'));
            const capturedRunIds = new Set(runIds);
            for (const agent of workflowEvidence.agents) {
                if (capturedRunIds.has(agent.runId)) continue;
                capturedRunIds.add(agent.runId);
                runIds.push(agent.runId);
                tokens.push({
                    input: agent.inputTokens,
                    cachedInput: agent.cachedInputTokens,
                    output: agent.outputTokens,
                });
            }
        }
        // Asserted after the outcome, output and stub state are captured, so a
        // trial that failed this way still reports what the run actually did.
        assertScriptedAgentsAnswered(evalCase, response.scriptedAgentUses);
        const ctx: CheckContext = {
            response: null,
            output,
            workflowOutcome,
            workflowCheckpoint,
            gitlabStubState,
            jiraStubState,
            workflowSteps,
            workflowEvidence,
            workflowPrelude,
            agentRuns,
            agentRunsTruncated,
            agentMcpCalls: [],
            agentMcpCallsTruncated: false,
            continuation: null,
            toolCalls: [],
            trialIndex,
            vars,
            secrets,
            provider,
            judge: deps.judge,
            judgePrincipal: fixtureUserId === undefined || workflowRunId === null
                ? null
                : {
                    userId: fixtureUserId,
                    teamId,
                    workflowRunId,
                    workflowName: evalCase.workflow.name,
                },
        };
        for (const check of evalCase.checks) {
            const result = await evaluateCheck(check, {
                ...ctx,
                requestTimeoutMs: budget.remaining(`workflow check ${check.kind}`),
            });
            checks.push({step: 0, ...result});
            addJudgeTelemetry(result, runIds, tokens);
        }
        if (checks.some((check) => !check.ok)) await captureWorkflowDiagnostics();
    } catch (error) {
        await captureWorkflowDiagnostics();
        const message = error instanceof Error ? error.message : String(error);
        const runtimeFailure = shouldAnnotateEvalServiceFailure(message)
            ? deps.claimRuntimeFailure?.()
            : null;
        return {
            ok: false,
            latencyMs: Date.now() - startedAt,
            executionInput,
            runIds,
            workflowRunId,
            continuationId: null,
            tokens: sumTokens(tokens),
            checks,
            output,
            workflowOutcome,
            ...(workflowCheckpoint === undefined ? {} : {workflowCheckpoint: EvalWorkflowCheckpointResultSchema.parse(redactValue(workflowCheckpoint, secrets))}),
            agentRuns,
            agentRunsTruncated,
            workflow,
            ...(jiraStubState === null ? {} : {jiraStubState: redactValue(jiraStubState, secrets)}),
            ...(gitlabStubState === null ? {} : {gitlabStubState: redactValue(gitlabStubState, secrets)}),
            ...(workflowEvidence === null ? {} : {workflowEvidence: EvalWorkflowEvidenceResponseSchema.parse(redactValue(workflowEvidence, secrets))}),
            ...(workflowDiagnostics === undefined ? {} : {workflowDiagnostics}),
            ...(memorySeedReceipt === null ? {} : {memorySeedReceipt: EvalWorkflowMemoryFixtureResponseSchema.parse(redactValue(memorySeedReceipt, secrets))}),
            ...(workflowPrelude === null ? {} : {workflowPrelude: redactValue(workflowPrelude, secrets)}),
            ...(gitlabDiscussionsReceipt === undefined ? {} : {gitlabDiscussionsReceipt: redactValue(gitlabDiscussionsReceipt, secrets)}),
            error: appendEvalServiceFailure(message, runtimeFailure),
        };
    } finally {
        if (retainWorkflowStorages && fixtureUserId !== undefined) {
            try {
                await releaseEvalWorkflowStorages(
                    deps.baseUrl,
                    fixtureUserId,
                    presetRunId,
                    30_000,
                );
            } catch {
                // A retained eval storage must not mask the trial result.
            }
        }
        if (fixtureStorageName !== null) {
            try {
                await releaseEvalFixtureStorage(
                    deps.baseUrl,
                    fixtureStorageName,
                    presetRunId,
                    budget.remaining('eval fixture storage release'),
                );
            } catch {
                // A leaked eval fixture storage must not mask the trial result.
            }
        }
        if (gitlabStubUserId !== null) {
            try {
                await releaseEvalGitLabStub(
                    deps.baseUrl,
                    gitlabStubUserId,
                    budget.remaining('eval gitlab stub release'),
                );
            } catch {
                // A leaked stub must not mask the trial result either.
            }
        }
        if (atlassianStubUserId !== null) {
            try {
                await releaseEvalAtlassianStub(
                    deps.baseUrl,
                    atlassianStubUserId,
                    budget.remaining('eval atlassian stub release'),
                );
            } catch {
                // A leaked stub must not mask the trial result either.
            }
        }
    }
    return {
        ok: checks.every((check) => check.ok),
        latencyMs: Date.now() - startedAt,
        executionInput,
        runIds,
        workflowRunId,
        continuationId: null,
        tokens: sumTokens(tokens),
        checks,
        output,
        workflowOutcome,
        ...(workflowCheckpoint === undefined ? {} : {workflowCheckpoint: EvalWorkflowCheckpointResultSchema.parse(redactValue(workflowCheckpoint, secrets))}),
        agentRuns,
        agentRunsTruncated,
        workflow,
        ...(jiraStubState === null ? {} : {jiraStubState: redactValue(jiraStubState, secrets)}),
        ...(gitlabStubState === null ? {} : {gitlabStubState: redactValue(gitlabStubState, secrets)}),
        ...(workflowEvidence === null ? {} : {workflowEvidence: EvalWorkflowEvidenceResponseSchema.parse(redactValue(workflowEvidence, secrets))}),
        ...(workflowDiagnostics === undefined ? {} : {workflowDiagnostics}),
        ...(memorySeedReceipt === null ? {} : {memorySeedReceipt: EvalWorkflowMemoryFixtureResponseSchema.parse(redactValue(memorySeedReceipt, secrets))}),
        ...(workflowPrelude === null ? {} : {workflowPrelude: redactValue(workflowPrelude, secrets)}),
        ...(gitlabDiscussionsReceipt === undefined ? {} : {gitlabDiscussionsReceipt: redactValue(gitlabDiscussionsReceipt, secrets)}),
        error: null,
    };
}

export async function runDynamicWorkflowTrial(
    evalCase: DynamicWorkflowEvalCase,
    provider: EvalProvider,
    trialIndex: number,
    deps: TrialRunnerDeps,
): Promise<EvalTrialResult> {
    const vars = buildTrialVars(evalCase.vars, {
        caseId: evalCase.id,
        subject: 'assistant',
        provider,
        trialIndex,
    });
    const prompt = renderTemplate(evalCase.prompt, vars, 'prompt');
    const startedAt = Date.now();
    const checks: EvalTrialResult['checks'] = [];
    const runIds: number[] = [];
    const tokens: EvalTrialTokens[] = [];
    const budget = new EvalTimeoutBudget(evalCase.timeoutMs ?? deps.timeoutMs, 'dynamic workflow eval');
    const executionInput: Extract<EvalTrialResult['executionInput'], {kind: 'dynamic_workflow'}> = {
        kind: 'dynamic_workflow',
        prompt,
        requestedRuntimeMode: deps.runtimeMode,
        approvals: evalCase.approvals ?? null,
        actualRuntimeMode: null,
    };
    let workflowRunId: string | null = null;
    let continuationId: string | null = null;
    let output: unknown = null;
    let workflowOutcome: EvalWorkflowOutcome | null = null;
    let dynamicOrchestration: EvalTrialResult['dynamicOrchestration'] = null;
    let dynamicControls: NonNullable<EvalTrialResult['dynamicControls']> = [];
    try {
        const response = await postEvalDynamicWorkflow(deps.baseUrl, {
            prompt,
            provider,
            runtimeMode: deps.runtimeMode,
            credentialKind: deps.credentials.credentialKind,
            approvals: evalCase.approvals,
            gitlab: evalCase.gitlab,
            business: evalCase.business,
            controls: evalCase.controls?.map(({id, inputs, business}) => ({
                id,
                ...(inputs === undefined ? {} : {inputs: renderWorkflowInputs(inputs, vars, `controls.${id}.inputs`)}),
                ...(business === undefined ? {} : {business}),
            })),
        }, budget.remaining('dynamic workflow execution'));
        if (response.requestedRuntimeMode !== deps.runtimeMode) {
            throw new Error(
                `Dynamic workflow response reported requestedRuntimeMode=${response.requestedRuntimeMode}; `
                + `expected ${deps.runtimeMode}.`,
            );
        }
        executionInput.actualRuntimeMode = response.assistant.actualRuntimeMode;
        continuationId = response.assistant.continuationId;
        dynamicOrchestration = {
            runTree: response.runTree.map((run) => ({
                runId: run.runId,
                parentRunId: run.parentRunId,
                agent: run.agent,
                toolCalls: run.toolCalls.map(({toolName, status, params, response, errorType}) => ({
                    toolName,
                    status,
                    params,
                    response,
                    errorType,
                })),
            })),
            approvalSubjects: response.approvalSubjects,
            businessState: response.businessState,
            agentMcpCalls: response.agentMcpCalls ?? [],
            agentMcpCallsTruncated: response.agentMcpCallsTruncated ?? false,
        };
        dynamicControls = (response.controls ?? []).map((control) => ({...control, checks: []}));
        const toolCalls = response.runTree.flatMap(({toolCalls}) => toolCalls);
        const allExecutionRuns = [
            ...response.runTree,
            ...dynamicControls.flatMap(({runTree}) => runTree),
        ];
        for (const run of allExecutionRuns) {
            if (runIds.includes(run.runId)) continue;
            runIds.push(run.runId);
            const trace = await getEvalTrace(
                deps.baseUrl,
                run.runId,
                budget.remaining(`dynamic run ${run.runId} trace`),
            );
            tokens.push({
                input: trace.run.inputTokens,
                cachedInput: trace.run.cachedInputTokens,
                output: trace.run.outputTokens,
            });
        }
        if (response.kind === 'orchestration_failed') {
            throw new Error(response.error);
        }
        workflowRunId = response.workflowRunId;
        output = response.workflow.output;
        if (!['completed', 'failed', 'cancelled', 'recovery_required'].includes(response.workflow.status)) {
            throw new Error(`Dynamic workflow returned nonterminal status ${response.workflow.status}.`);
        }
        workflowOutcome = terminalWorkflowOutcome(
            response.workflow as EvalTerminalWorkflowResultEnvelope,
        );
        const ctx: CheckContext = {
            response: {
                success: true,
                result: response.assistant.result,
                continuationId: response.assistant.continuationId,
                runId: response.assistant.runId,
                tokenUsage: null,
                requestedRuntimeMode: response.requestedRuntimeMode,
                actualRuntimeMode: response.assistant.actualRuntimeMode,
            },
            output,
            workflowOutcome,
            gitlabStubState: null,
            businessState: response.businessState,
            approvalSubjects: response.approvalSubjects,
            workflowSteps: [],
            agentRuns: [],
            agentRunsTruncated: false,
            agentMcpCalls: response.agentMcpCalls ?? [],
            agentMcpCallsTruncated: response.agentMcpCallsTruncated ?? false,
            trialIndex,
            continuation: null,
            toolCalls,
            vars,
            secrets: collectSecrets(deps.credentials, evalCase),
            provider,
            judge: deps.judge,
            judgePrincipal: null,
        };
        for (const check of evalCase.checks) {
            const result = await evaluateCheck(check, {
                ...ctx,
                requestTimeoutMs: budget.remaining(`dynamic check ${check.kind}`),
            });
            checks.push({step: 0, ...result});
            addJudgeTelemetry(result, runIds, tokens);
        }
        const expectedControlIds = evalCase.controls?.map(({id}) => id) ?? [];
        if (dynamicControls.length !== expectedControlIds.length
            || dynamicControls.some(({id}, index) => id !== expectedControlIds[index])) {
            checks.push({step: 0, kind: 'dynamic_controls_complete', ok: false,
                detail: 'Control executions did not match the requested ordered control ids.'});
        }
        for (const [controlIndex, controlCase] of (evalCase.controls ?? []).entries()) {
            const control = dynamicControls.find(({id}) => id === controlCase.id);
            const step = controlIndex + 1;
            if (control === undefined) {
                checks.push({step, controlId: controlCase.id, kind: 'dynamic_control_execution',
                    ok: false, detail: 'Requested control execution is missing.'});
                continue;
            }
            const record = (result: CheckResult): void => {
                const checkResult = {step, controlId: control.id, ...result};
                checks.push(checkResult);
                control.checks.push(checkResult);
                addJudgeTelemetry(result, runIds, tokens);
            };
            if (control.error !== null || control.workflow === null
                || !['completed', 'failed', 'cancelled', 'recovery_required'].includes(control.workflow.status)) {
                record({kind: 'dynamic_control_execution', ok: false,
                    detail: control.error ?? 'Control returned no terminal workflow result.'});
                continue;
            }
            const controlOutput = control.workflow.output;
            const controlContext: CheckContext = {
                ...ctx,
                response: {
                    tokenUsage: null,
                    requestedRuntimeMode: response.requestedRuntimeMode,
                    actualRuntimeMode: response.assistant.actualRuntimeMode,
                    success: control.workflow.status === 'completed',
                    result: JSON.stringify(controlOutput ?? null),
                    runId: control.runTree[0]?.runId ?? null,
                    continuationId: null,
                },
                output: controlOutput,
                workflowOutcome: terminalWorkflowOutcome(control.workflow as EvalTerminalWorkflowResultEnvelope),
                toolCalls: control.runTree.flatMap(({toolCalls}) => toolCalls),
                businessState: control.businessState,
                approvalSubjects: control.approvalSubjects,
                agentMcpCalls: control.agentMcpCalls,
                agentMcpCallsTruncated: control.agentMcpCallsTruncated,
            };
            for (const check of controlCase.checks) {
                const result = await evaluateCheck(check, {
                    ...controlContext,
                    requestTimeoutMs: budget.remaining(`dynamic control ${control.id} check ${check.kind}`),
                });
                record(result);
            }
        }
    } catch (error) {
        return {
            ok: false,
            latencyMs: Date.now() - startedAt,
            executionInput,
            runIds,
            workflowRunId,
            continuationId,
            tokens: sumTokens(tokens),
            checks,
            output,
            workflowOutcome,
            agentRuns: [],
            agentRunsTruncated: false,
            workflow: null,
            dynamicOrchestration,
            dynamicControls,
            error: error instanceof Error ? error.message : String(error),
        };
    }
    return {
        ok: checks.every(({ok}) => ok),
        latencyMs: Date.now() - startedAt,
        executionInput,
        runIds,
        workflowRunId,
        continuationId,
        tokens: sumTokens(tokens),
        checks,
        output,
        workflowOutcome,
        agentRuns: [],
        agentRunsTruncated: false,
        workflow: null,
        dynamicOrchestration,
        dynamicControls,
        error: null,
    };
}

function requestedWorkflowStepIds(evalCase: WorkflowEvalCase): string[] {
    return [...new Set(evalCase.checks.flatMap((check) =>
        check.kind === 'workflow_step_output_equals'
        || check.kind === 'workflow_step_output_number_range'
        || check.kind === 'workflow_step_output_collection_contains'
            ? [check.stepId]
            : check.kind === 'llm_judge' && check.workspaceStepId !== undefined
                ? [check.workspaceStepId]
            : []
    ))];
}

function requestedGitLabRepositorySnapshot(
    evalCase: WorkflowEvalCase,
    vars: Record<string, string>,
): {sourceBranch: string; targetBranch: string} | undefined {
    const check = evalCase.checks.find(({kind}) => kind === 'gitlab_stub_branch_snapshot');
    const requested = evalCase.gitlab?.repositorySnapshot
        ?? (check?.kind === 'gitlab_stub_branch_snapshot' ? check : undefined);
    if (requested === undefined) return undefined;
    return {
        sourceBranch: renderTemplate(
            requested.sourceBranch,
            vars,
            'check.gitlab_stub_branch_snapshot.sourceBranch',
        ),
        targetBranch: renderTemplate(
            requested.targetBranch,
            vars,
            'check.gitlab_stub_branch_snapshot.targetBranch',
        ),
    };
}

function validateContinuationId(value: unknown): string {
    return ContinuationIdSchema.parse(value);
}

function terminalWorkflowOutcome(
    envelope: EvalTerminalWorkflowResultEnvelope,
): EvalWorkflowOutcome {
    if (envelope.status === 'completed') {
        return {status: 'completed', error: null};
    }
    if (envelope.status === 'recovery_required') {
        return {
            status: envelope.status,
            error: {
                code: envelope.error.code,
                category: envelope.error.category,
                message: envelope.error.message,
            },
            recovery: envelope.recovery,
        };
    }
    return {
        status: envelope.status,
        error: {
            code: envelope.error.code,
            category: envelope.error.category,
            message: envelope.error.message,
        },
    };
}

function shouldAnnotateEvalServiceFailure(message: string): boolean {
    return /other side closed|ECONNREFUSED|ECONNRESET|socket hang up|fetch failed/u.test(message);
}

function appendEvalServiceFailure(message: string, runtimeFailure: string | null | undefined): string {
    if (!runtimeFailure || message.includes(runtimeFailure)) return message;
    return `${message}\n--- eval service failure ---\n${runtimeFailure}`;
}

function addJudgeTelemetry(result: CheckResult, runIds: number[], tokens: EvalTrialTokens[]): void {
    if (result.judgeRunId !== undefined && result.judgeRunId !== null) runIds.push(result.judgeRunId);
    if (result.judgeTokens) tokens.push(result.judgeTokens);
}

export function collectSecrets(
    credentials: TrialCredentials,
    evalCase?: WorkflowEvalCase | DynamicWorkflowEvalCase,
): string[] {
    const secrets = [credentials.accessToken];
    if (evalCase?.gitlab !== undefined) {
        collectScenarioSecrets(GitLabStubScenarioSchema.parse(evalCase.gitlab.scenario), secrets);
    }
    return [...new Set(secrets.filter((value) => value.length > 0))];
}

function collectScenarioSecrets(value: unknown, secrets: string[]): void {
    if (Array.isArray(value)) {
        for (const item of value) collectScenarioSecrets(item, secrets);
        return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
        if (
            /^(?:accessToken|refreshToken|idToken|clientSecret|apiKey|password|token)$/u.test(key)
            && typeof nested === 'string'
            && nested.length > 0
        ) {
            secrets.push(nested);
        }
        collectScenarioSecrets(nested, secrets);
    }
}

/**
 * A scripted agent that never answered means the case named an agent this
 * workflow does not run, or a step the run never reached. Either way the run
 * proved something other than what the case claims, so the trial fails here
 * instead of passing on checks that never saw the scripted decision.
 */
function assertScriptedAgentsAnswered(
    evalCase: WorkflowEvalCase,
    uses: Record<string, number> | undefined,
): void {
    const initial = Object.keys(evalCase.initialAgentOutputs ?? {});
    const declared = [...Object.keys(evalCase.agentOutputs), ...initial];
    if (declared.length === 0) return;
    const unused = declared.filter((agentName) => (uses?.[agentName] ?? 0) === 0);
    if (unused.length > 0) {
        throw new Error(
            `Scripted agent output was never used for: ${unused.join(', ')}. `
            + `Reported uses: ${JSON.stringify(uses ?? null)}.`,
        );
    }
    const repeated = initial.filter((agentName) => uses?.[agentName] !== 1);
    if (repeated.length > 0) {
        throw new Error(`Initial scripted agent output must be used exactly once for: ${repeated.join(', ')}.`);
    }
}

function renderWorkflowInputs(
    inputs: Record<string, WorkflowValue>,
    vars: Record<string, string>,
    field = 'inputs',
): Record<string, WorkflowValue> {
    return Object.fromEntries(Object.entries(inputs).map(([name, value]) => [
        name,
        renderWorkflowInputValue(value, vars, `${field}.${name}`),
    ]));
}

function renderWorkflowInputValue(
    value: WorkflowValue,
    vars: Record<string, string>,
    valuePath: string,
): WorkflowValue {
    if (typeof value === 'string') return renderTemplate(value, vars, valuePath);
    if (Array.isArray(value)) {
        return value.map((item, index) =>
            renderWorkflowInputValue(item, vars, `${valuePath}[${index}]`)
        );
    }
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
            key,
            renderWorkflowInputValue(nested, vars, `${valuePath}.${key}`),
        ]));
    }
    return value;
}

function sumTokens(tokens: EvalTrialTokens[]): EvalTrialTokens {
    const sumOrNull = (values: Array<number | null>): number | null => {
        const known = values.filter((value): value is number => value !== null);
        return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
    };
    return {
        input: sumOrNull(tokens.map((token) => token.input)),
        cachedInput: sumOrNull(tokens.map((token) => token.cachedInput)),
        output: sumOrNull(tokens.map((token) => token.output)),
    };
}
