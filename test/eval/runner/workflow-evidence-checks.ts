import {isDeepStrictEqual} from 'node:util';
import {
    EvalWorkflowEvidenceResponseSchema,
    type EvalWorkflowEvidenceResponse,
} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import type {EvalCheck} from './case-schema';
import type {CheckResult, JudgeWorkspace} from './checks';

type Evidence = EvalWorkflowEvidenceResponse | null | undefined;
type ModelSelectionCheck = Extract<EvalCheck, {kind: 'workflow_model_selection'}>;
type Principal = Pick<JudgeWorkspace, 'userId' | 'teamId' | 'workflowRunId' | 'workflowName'> | null;

export function checkWorkflowEvidenceComplete(evidence: Evidence): CheckResult {
    const error = evidenceError(evidence);
    return {kind: 'workflow_evidence_complete', ok: error === null, detail: error};
}

export function checkWorkflowAgentCallCount(
    check: Extract<EvalCheck, {kind: 'workflow_agent_call_count'}>, evidence: Evidence,
): CheckResult {
    const kind = check.kind;
    const error = evidenceError(evidence);
    if (error !== null || evidence == null) return {kind, ok: false, detail: error};
    const count = evidence.agents.filter(agent => (check.agent === undefined || agentNameMatches(agent.agent, check.agent))
        && (check.workflowName === undefined || agent.workflowName === check.workflowName)
        && (check.stepId === undefined || agent.stepId === check.stepId)).length;
    const ok = count >= check.minTimes && count <= check.maxTimes;
    return {kind, ok, detail: ok ? null : `Captured ${count} agent calls; expected ${check.minTimes}–${check.maxTimes}.`};
}

export function checkWorkflowEvidenceTransition(
    check: Extract<EvalCheck, {kind: 'workflow_evidence_transition'}>,
    evidence: Evidence,
): CheckResult {
    const kind = check.kind;
    const error = evidenceError(evidence);
    if (error !== null || evidence == null) return {kind, ok: false, detail: error};
    const steps = evidence.steps.filter(step => step.workflowName === check.workflowName && step.stepId === check.stepId)
        .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt) || left.stepAttemptId - right.stepAttemptId);
    if (steps.length < check.minSteps || steps.length > check.maxSteps) {
        return {kind, ok: false, detail: `Expected ${check.minSteps}–${check.maxSteps} transition steps, captured ${steps.length}.`};
    }
    for (const [index, step] of steps.entries()) {
        const expectedOrdinal = (check.ordinalStart ?? 0) + index;
        if (step.status !== 'completed' || step.outcome === 'skipped'
            || readEvidenceField(step.output, check.ordinalField) !== expectedOrdinal
            || !isDeepStrictEqual(readEvidenceField(step.output, check.field), index === steps.length - 1 ? check.to : check.from)) {
            return {kind, ok: false, detail: `Step ${step.stepAttemptId} does not prove the declared ordered transition at position ${index}.`};
        }
    }
    return {kind, ok: true, detail: null};
}

function readEvidenceField(value: unknown, field: string): unknown {
    let selected = value;
    for (const key of field.split('.')) {
        if (selected === null || typeof selected !== 'object' || Array.isArray(selected)
            || ['__proto__', 'prototype', 'constructor'].includes(key) || !Object.prototype.hasOwnProperty.call(selected, key)) return undefined;
        selected = (selected as Record<string, unknown>)[key];
    }
    return selected;
}

export function checkWorkflowModelSelection(check: ModelSelectionCheck, evidence: Evidence): CheckResult {
    const kind = 'workflow_model_selection';
    const error = evidenceError(evidence);
    if (error !== null || evidence == null) return {kind, ok: false, detail: error};
    if (evidence.agents.length === 0) return {kind, ok: false, detail: 'No executed agent model evidence.'};
    const failures: string[] = [];
    for (const agent of evidence.agents) {
        const matchingSteps = evidence.steps.filter((step) => step.workflowRunId === agent.workflowRunId
            && step.stepAttemptId === agent.stepAttemptId && step.stepId === agent.stepId
            && step.workflowName === agent.workflowName && step.stateScope === agent.stateScope);
        if (matchingSteps.length !== 1) failures.push(`Agent ${agent.runId} has no unique executed step.`);
        const decisions = evidence.modelDecisions.filter((decision) => decision.workflowRunId === agent.workflowRunId
            && decision.workflowName === agent.workflowName && decision.stepId === agent.stepId);
        const decision = decisions[0];
        if (decisions.length !== 1 || decision === undefined) {
            failures.push(`Agent ${agent.runId} has no unique immutable model decision.`);
            continue;
        }
        if (!agentNameMatches(agent.agent, decision.agent) && !agentNameMatches(decision.agent, agent.agent)) {
            failures.push(`Agent ${agent.runId} identity differs from immutable decision.`);
        }
        if (canonicalProvider(agent.provider) !== canonicalProvider(decision.provider)) failures.push(`Agent ${agent.runId} provider differs from immutable decision.`);
        for (const field of ['model', 'reasoningEffort', 'runtimeMode'] as const) {
            if (agent[field] !== decision[field]) failures.push(`Agent ${agent.runId} ${field} differs from immutable decision.`);
        }
        if (requiresAbsentEffort(decision)
            && (agent.reasoningEffort !== null || decision.reasoningEffort !== null)) {
            failures.push(`Agent ${agent.runId} uses reasoning effort unsupported by the Anthropic runtime.`);
        }
    }
    for (const required of check.requiredAgents) {
        if (!evidence.agents.some(({agent}) => agentNameMatches(agent, required))) failures.push(`Required agent ${required} did not execute.`);
    }
    for (const rule of check.rules) {
        const agents = evidence.agents.filter(({agent}) => agentNameMatches(agent, rule.agent));
        if (agents.length === 0) continue;
        for (const agent of agents) {
            if (rule.when !== undefined) {
                const condition = modelRuleCondition(rule.when, agent, evidence);
                if (condition.error !== undefined) {
                    failures.push(`Model rule for ${rule.agent}: ${condition.error}`);
                    continue;
                }
                if (!condition.applies) continue;
            }
            const decision = evidence.modelDecisions.find((item) => item.workflowRunId === agent.workflowRunId
                && item.workflowName === agent.workflowName && item.stepId === agent.stepId);
            if (decision === undefined) continue;
            if (decision.profile === null || !rule.profiles.includes(decision.profile)) {
                failures.push(`Agent ${agent.runId} profile ${String(decision.profile)} is outside the policy for ${rule.agent}.`);
            }
            const unsupportedEffortAbsent = requiresAbsentEffort(decision)
                && decision.reasoningEffort === null && agent.reasoningEffort === null;
            if (rule.reasoningEfforts !== undefined && !unsupportedEffortAbsent
                && (agent.reasoningEffort === null || !rule.reasoningEfforts.includes(agent.reasoningEffort))) {
                failures.push(`Agent ${agent.runId} reasoning effort is outside the policy for ${rule.agent}.`);
            }
        }
    }
    return {kind, ok: failures.length === 0, detail: failures.length === 0 ? null : failures.slice(0, 16).join(' ')};
}

export function resolveEvidenceJudgeWorkspace(evidence: Evidence, principal: Principal): JudgeWorkspace | {error: string} {
    const error = evidenceError(evidence);
    if (error !== null || evidence == null) return {error: error ?? 'Workflow evidence unavailable.'};
    if (principal === null || principal.workflowRunId !== evidence.rootRunId
        || !principal.userId.startsWith('eval:') || !principal.teamId.startsWith('eval:')) {
        return {error: 'Evidence workspace has no matching isolated root principal.'};
    }
    if (evidence.workspaces.length === 0) return {error: 'Evidence has no completed workspace checkout.'};
    const ordered = [...evidence.workspaces].sort((left, right) =>
        Date.parse(right.startedAt) - Date.parse(left.startedAt)
        || Date.parse(right.finishedAt ?? right.startedAt) - Date.parse(left.finishedAt ?? left.startedAt));
    const latest = ordered[0];
    if (latest === undefined) return {error: 'Evidence has no completed workspace checkout.'};
    const next = ordered[1];
    if (next !== undefined && next.startedAt === latest.startedAt && next.finishedAt === latest.finishedAt) {
        return {error: 'Latest workspace checkout is ambiguous; final repository head must be inspected.'};
    }
    const run = evidence.runs.find(({runId}) => runId === latest.workflowRunId);
    const step = evidence.steps.find((item) => item.workflowRunId === latest.workflowRunId
        && item.stepAttemptId === latest.stepAttemptId && item.stepId === latest.stepId
        && item.stateScope === latest.stateScope && item.status === 'completed');
    if (run === undefined || step === undefined || latest.finishedAt === null
        || latest.storage.owner.id !== latest.workflowRunId) {
        return {error: 'Latest workspace lacks a completed owned descendant checkout.'};
    }
    return {
        ...principal, workflowRunId: run.runId, workflowName: run.workflowName,
        storage: latest.storage, path: latest.path,
    };
}

function evidenceError(evidence: Evidence): string | null {
    if (evidence == null) return 'Workflow evidence unavailable.';
    if (!EvalWorkflowEvidenceResponseSchema.safeParse(evidence).success) return 'Workflow evidence does not satisfy its bounded schema.';
    if (!evidence.complete || evidence.truncated || evidence.memory.truncated || evidence.missing.length > 0) {
        return `Workflow evidence incomplete: ${evidence.missing.slice(0, 8).join(', ') || 'truncated or incomplete capture'}.`;
    }
    const runs = new Map(evidence.runs.map((run) => [run.runId, run]));
    const root = runs.get(evidence.rootRunId);
    if (runs.size !== evidence.runs.length || root === undefined || root.parentRunId !== null) return 'Workflow evidence root or run identities are invalid.';
    for (const run of evidence.runs) {
        if (!['completed', 'failed', 'cancelled', 'recovery_required'].includes(run.status)) return 'Workflow evidence contains an active run.';
        const visited = new Set<string>();
        let current: typeof run | undefined = run;
        while (current !== undefined && current.parentRunId !== null) {
            if (visited.has(current.runId)) return 'Workflow evidence run tree contains a cycle.';
            visited.add(current.runId);
            current = runs.get(current.parentRunId);
        }
        if (current?.runId !== evidence.rootRunId) return 'Workflow evidence contains an unrelated run.';
    }
    if (evidence.agents.some(({workflowRunId}) => !runs.has(workflowRunId))
        || evidence.steps.some(({workflowRunId}) => !runs.has(workflowRunId))
        || evidence.modelDecisions.some(({workflowRunId}) => !runs.has(workflowRunId))
        || evidence.workspaces.some(({workflowRunId}) => !runs.has(workflowRunId))) return 'Workflow evidence contains records outside the run tree.';
    return null;
}

function agentNameMatches(actual: string, requested: string): boolean {
    return actual === requested || ['/', ':', '.'].some((separator) => actual.endsWith(`${separator}${requested}`));
}

function projectedValue(value: Record<string, unknown> | null, field: string): unknown {
    if (value === null) return undefined;
    if (Object.prototype.hasOwnProperty.call(value, field)) return value[field];
    let current: unknown = value;
    for (const segment of field.split('.')) {
        if (['__proto__', 'constructor', 'prototype'].includes(segment)
            || current === null || typeof current !== 'object'
            || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
        current = (current as Record<string, unknown>)[segment];
    }
    return current;
}

function canonicalProvider(provider: string | null): string | null {
    if (provider === 'codex') return 'openai';
    if (provider === 'claude') return 'anthropic';
    return provider;
}

function requiresAbsentEffort(decision: EvalWorkflowEvidenceResponse['modelDecisions'][number]): boolean {
    return canonicalProvider(decision.provider) === 'anthropic'
        && (decision.runtimeMode === 'agent' || decision.runtimeMode === 'direct');
}

function modelRuleCondition(
    condition: NonNullable<ModelSelectionCheck['rules'][number]['when']>,
    agent: EvalWorkflowEvidenceResponse['agents'][number],
    evidence: EvalWorkflowEvidenceResponse,
): {applies: boolean; error?: string} {
    const step = evidence.steps.find(({stepAttemptId}) => stepAttemptId === agent.stepAttemptId);
    if (step === undefined) return {applies: false, error: 'agent attempt unavailable.'};
    const chain: string[] = [];
    let run = evidence.runs.find(({runId}) => runId === agent.workflowRunId);
    while (run !== undefined) {
        chain.push(run.runId);
        run = evidence.runs.find(({runId}) => runId === run?.parentRunId);
    }
    for (const runId of chain) {
        const states = evidence.steps.filter((state) => state.workflowRunId === runId
            && state.workflowName === condition.workflowName && state.stepId === condition.stepId
            && state.status === 'completed' && state.finishedAt !== null
            && Date.parse(state.finishedAt) <= Date.parse(step.startedAt))
            .sort((left, right) => Date.parse(right.finishedAt ?? right.startedAt) - Date.parse(left.finishedAt ?? left.startedAt));
        if (states.length === 0) continue;
        const latest = states[0];
        if (latest === undefined) continue;
        const value = projectedValue(latest.output, condition.outputField);
        if (value === undefined) return {applies: false, error: 'condition evidence unavailable.'};
        if (states.some((state) => state.finishedAt === latest.finishedAt
            && !isDeepStrictEqual(projectedValue(state.output, condition.outputField), value))) {
            return {applies: false, error: 'condition evidence is ambiguous across iterations.'};
        }
        return {applies: isDeepStrictEqual(value, condition.value)};
    }
    return {applies: false, error: 'condition evidence unavailable in the agent ancestry.'};
}
