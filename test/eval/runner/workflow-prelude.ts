import {randomUUID} from 'node:crypto';
import {
    postEvalWorkflow, getEvalWorkflowEvidence, getEvalWorkflowStepOutputs, getEvalGitLabStubState,
    type EvalWorkflowAgentRunTelemetry, type EvalWorkflowRunRequest,
} from '../helpers/eval-client';
import type {EvalTimeoutBudget} from '../helpers/timeout-budget';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import type {WorkflowEvalCase} from './case-schema';
import type {EvalWorkflowOutcome, EvalTrialResult, EvalTrialTokens} from './report';
import {evaluateCheck, redactValue, type CheckContext, type CheckResult} from './checks';

export type EvalWorkflowPreludeResult = {
    runId: string;
    ok: boolean;
    inputs: Record<string, WorkflowValue>;
    output: unknown;
    outcome: EvalWorkflowOutcome | null;
    workflow: EvalTrialResult['workflow'];
    evidence: EvalWorkflowEvidenceResponse | null;
    gitlabStubState?: unknown;
    checks: CheckResult[];
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    runIds: number[];
    tokens: EvalTrialTokens;
    error: string | null;
};

export async function runWorkflowPrelude(params: {
    baseUrl: string;
    request: Omit<EvalWorkflowRunRequest, 'runId' | 'inputs' | 'agentOutputs' | 'initialAgentOutputs'> & {userId: string; teamId: string};
    prelude: NonNullable<WorkflowEvalCase['prelude']>;
    inputs: Record<string, WorkflowValue>;
    budget: EvalTimeoutBudget;
    vars: Record<string, string>;
    secrets: string[];
    trialIndex: number;
}, deps: {postEvalWorkflow: typeof postEvalWorkflow; getEvalWorkflowEvidence: typeof getEvalWorkflowEvidence;
    getEvalWorkflowStepOutputs: typeof getEvalWorkflowStepOutputs; getEvalGitLabStubState?: typeof getEvalGitLabStubState}
    = {postEvalWorkflow, getEvalWorkflowEvidence, getEvalWorkflowStepOutputs, getEvalGitLabStubState}): Promise<EvalWorkflowPreludeResult> {
    const runId = randomUUID();
    const result: EvalWorkflowPreludeResult = {
        runId, ok: false, inputs: params.inputs, output: null, outcome: null, workflow: null,
        evidence: null, checks: [], agentRuns: [], agentRunsTruncated: false, runIds: [],
        tokens: {input: null, cachedInput: null, output: null}, error: null,
    };
    try {
        const response = await deps.postEvalWorkflow(params.baseUrl, {
            ...params.request, runId, inputs: params.inputs,
            approvals: params.prelude.approvals ?? params.request.approvals,
            retainWorkflowStorages: false,
        }, params.budget.remaining('prelude workflow'));
        result.agentRuns = response.agentRuns;
        result.agentRunsTruncated = response.agentRunsTruncated;
        if (response.workflowName !== params.request.workflowName || response.requestedRuntimeMode !== params.request.runtimeMode) {
            throw new Error('Prelude returned a different workflow or runtime mode.');
        }
        if (response.kind === 'launch_error') {
            result.outcome = {status: 'launch_failed', error: {...response.error, category: null}};
            throw new Error(`Prelude did not launch: ${response.error.code}`);
        }
        if (response.kind === 'checkpoint') throw new Error('Prelude requires a terminal workflow result.');
        if (response.envelope.runId !== runId) throw new Error('Prelude returned an unrelated workflow run.');
        result.output = response.envelope.output;
        const envelope = response.envelope;
        result.outcome = envelope.status === 'completed' ? {status: 'completed', error: null}
            : envelope.status === 'recovery_required'
                ? {status: 'recovery_required', error: envelope.error, recovery: envelope.recovery}
                : {status: envelope.status, error: envelope.error};
        result.workflow = {name: response.workflowName, configId: response.workflowConfigId,
            catalogSnapshotId: response.catalogSnapshotId, catalogSnapshotHash: response.catalogSnapshotHash,
            workflowGraphHash: response.workflowGraphHash};
        result.evidence = await deps.getEvalWorkflowEvidence(params.baseUrl, {
            ...params.prelude.evidence, runId, userId: params.request.userId, teamId: params.request.teamId,
        }, params.budget.remaining('prelude evidence'));
        if (result.evidence.rootRunId !== runId) throw new Error('Prelude evidence belongs to another workflow run.');
        const stepIds = [...new Set(params.prelude.checks.flatMap((check) =>
            'stepId' in check && typeof check.stepId === 'string' ? [check.stepId] : []))];
        const steps = stepIds.length === 0 ? [] : (await deps.getEvalWorkflowStepOutputs(params.baseUrl,
            runId, params.request.workflowName, stepIds, params.budget.remaining('prelude step outputs'))).steps;
        const stubState = params.prelude.checks.some(({kind}) => kind.startsWith('gitlab_stub_'))
            ? (await (deps.getEvalGitLabStubState ?? getEvalGitLabStubState)(params.baseUrl, params.request.userId,
                undefined, params.budget.remaining('prelude GitLab state'))).state : null;
        if (stubState !== null) result.gitlabStubState = stubState;
        const context: CheckContext = {
            response: null, output: result.output, workflowOutcome: result.outcome, workflowEvidence: result.evidence,
            workflowSteps: steps, agentRuns: result.agentRuns, agentRunsTruncated: result.agentRunsTruncated,
            agentMcpCalls: [], agentMcpCallsTruncated: false, continuation: null, toolCalls: [],
            gitlabStubState: stubState, judge: null, judgePrincipal: null, trialIndex: params.trialIndex,
            vars: params.vars, secrets: params.secrets, provider: params.request.provider,
        };
        for (const check of [{kind: 'workflow_evidence_complete'} as const, ...params.prelude.checks]) {
            result.checks.push(await evaluateCheck(check, context));
        }
        result.ok = result.outcome.status === 'completed' && !result.agentRunsTruncated && result.checks.every(({ok}) => ok);
    } catch (error) {
        result.error = String(redactValue(error instanceof Error ? error.message : String(error), params.secrets));
    }
    const tokensByRun = new Map(result.agentRuns.map((run) => [run.runId, {
        input: run.inputTokens, cachedInput: run.cachedInputTokens, output: run.outputTokens,
    }]));
    for (const run of result.evidence?.agents ?? []) {
        if (!tokensByRun.has(run.runId)) tokensByRun.set(run.runId, {
            input: run.inputTokens, cachedInput: run.cachedInputTokens, output: run.outputTokens,
        });
    }
    result.runIds = [...tokensByRun.keys()];
    const allTokens = [...tokensByRun.values()];
    for (const field of ['input', 'cachedInput', 'output'] as const) {
        const values = allTokens.map((tokens) => tokens[field]);
        result.tokens[field] = values.length === 0 || values.some((value) => value === null)
            ? null : values.reduce<number>((total, value) => total + (value ?? 0), 0);
    }
    return result;
}
