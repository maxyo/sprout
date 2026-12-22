import {randomUUID} from 'node:crypto';

/**
 * The scope id becomes `McpToolContext.scopeId` and identifies the runtime conversation.
 * It is stable per (agent, principal) on purpose — a continuation branch must stay inside
 * the same runtime session. Memory partitioning is selected independently by `teamId`.
 *
 * `sessionKey` is the deliberate exception: a case that declares a step as starting a
 * new session passes a fresh key, so the runtime session genuinely changes. Without it a
 * "new session" step reuses the same `scopeId`, every assertion still passes, and the
 * multi-session scenario proves nothing about continuation boundaries.
 */
export function buildEvalScopeId(params: {
    agentName: string;
    evalUserId: string;
    workspaceWorkflowRunId?: string;
    sessionKey?: string;
    nonce?: string;
}): string {
    const base = `eval:${params.agentName}:${params.evalUserId}`;
    if (params.workspaceWorkflowRunId !== undefined) {
        return `${base}:${params.workspaceWorkflowRunId}:${params.nonce ?? randomUUID()}`;
    }
    return params.sessionKey === undefined ? base : `${base}:${params.sessionKey}`;
}
