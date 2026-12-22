import type {InvocationConnectionSnapshot} from './integration-invocation.service';
import {AsyncLocalStorage} from 'node:async_hooks';
import type {McpToolContext} from '@sprout/sdk';
import {z} from 'zod';

const nullableId = z.string().min(1).max(512).nullable().default(null);
export const InvocationAttributionSchema = z.object({
    actorUserId: nullableId, teamId: nullableId, channel: nullableId,
    threadId: nullableId, conversationKey: nullableId, sessionId: nullableId,
    agentName: nullableId, agentRunId: nullableId, workflowRunId: nullableId,
    rootWorkflowRunId: nullableId, workflowName: nullableId, stepId: nullableId,
    actionSetId: nullableId,
    approvalMode: z.enum(['human', 'policy', 'inherited', 'not_required', 'unavailable']).default('not_required'),
    approvalGrantId: nullableId,
}).strict();
export type InvocationAttribution = z.input<typeof InvocationAttributionSchema>;
const storage = new AsyncLocalStorage<InvocationAttribution>();
export const integrationInvocationContext = {
    run<T>(context: InvocationAttribution, operation: () => Promise<T>): Promise<T> {
        return storage.run({...storage.getStore(), ...context}, operation);
    },
    get(): InvocationAttribution { return storage.getStore() ?? {}; },
};

export function mcpInvocationAttribution(context: McpToolContext): InvocationAttribution {
    return {
        actorUserId: context.userId ?? null, teamId: context.teamId ?? null,
        channel: context.chat?.channel ?? null, threadId: context.chat?.threadId ?? null,
        conversationKey: context.scopeId ?? null, sessionId: null,
        agentName: context.agentName ?? null,
        agentRunId: context.parentRunId === undefined || context.parentRunId === null ? null : String(context.parentRunId),
        workflowRunId: context.workflowRun?.id ?? null,
        rootWorkflowRunId: context.workflowRun?.rootWorkflowRunId ?? context.workflowRun?.id ?? null,
        workflowName: context.workflowRun?.workflowName ?? context.workflowName ?? null,
        stepId: context.workflowRun?.nodeId ?? null,
    };
}

export type CredentialInvocationEvidence = {
    connections: InvocationConnectionSnapshot[];
    attribution: InvocationAttribution;
};
const credentialEvidence = new WeakMap<object, CredentialInvocationEvidence>();
export function retainCredentialInvocationEvidence(credential: object, evidence: CredentialInvocationEvidence): void {
    credentialEvidence.set(credential, evidence);
}
export function readCredentialInvocationEvidence(credential: object | undefined): CredentialInvocationEvidence | undefined {
    return credential === undefined ? undefined : credentialEvidence.get(credential);
}
