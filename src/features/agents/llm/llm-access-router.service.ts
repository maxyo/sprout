import {Injectable} from '@nestjs/common';
import {toLlmProvider, toLlmAccessProvider} from '../../identity/auth/auth-provider.utils';
import {CredentialManagerService, type ResolvedCredential} from '../../identity/auth/credential-manager.service';
import type {LlmAccessProvider} from '../../identity/auth/llm-access-provider';
import {getLlmUsageLimitResetAt} from './user-facing-errors';
import {
    WorkflowLlmExecutionDecisionSchema,
    type WorkflowLlmAdmissionCandidate,
    type WorkflowLlmExecutionDecision,
} from './contracts/workflow-llm-decision';

const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

export type LlmAccessCandidate = {
    provider: LlmAccessProvider;
    model: string;
    reasoningEffort?: string;
};

export type ResolvedLlmAccessCandidate = LlmAccessCandidate & {
    credential: ResolvedCredential;
};

@Injectable()
export class LlmAccessRouterService {
    private readonly unavailableUntil = new Map<string, number>();

    constructor(private readonly credentialManager: CredentialManagerService) {}

    async selectAvailable(args: {
        candidates: readonly LlmAccessCandidate[];
        userId: string;
        excludedProviders?: ReadonlySet<LlmAccessProvider>;
    }): Promise<ResolvedLlmAccessCandidate | null> {
        for (const candidate of args.candidates) {
            if (args.excludedProviders?.has(candidate.provider)) continue;
            const credential = await this.credentialManager.getCredentialForUser(
                toLlmProvider(candidate.provider),
                args.userId,
            );
            if (!credential || this.isUnavailable(args.userId, candidate.provider, credential.ownerUserId)) continue;
            return {...candidate, credential};
        }
        return null;
    }

    async admitWorkflowCandidate(args: {
        candidates: readonly WorkflowLlmAdmissionCandidate[];
        userId: string;
        workflowName?: string;
        stepId?: string;
        agentName?: string;
    }): Promise<WorkflowLlmExecutionDecision | null> {
        for (const candidate of args.candidates) {
            const credential = await this.credentialManager.getCredentialForUser(
                candidate.provider,
                args.userId,
            );
            if (!credential || this.isUnavailable(
                args.userId,
                toLlmAccessProvider(candidate.provider),
                credential.ownerUserId,
            )) {
                continue;
            }
            return WorkflowLlmExecutionDecisionSchema.parse({
                ...(args.workflowName ? {workflowName: args.workflowName} : {}),
                ...(args.stepId ? {stepId: args.stepId} : {}),
                ...(args.agentName ? {agentName: args.agentName} : {}),
                provider: candidate.provider,
                model: candidate.model,
                reasoningEffort: candidate.reasoningEffort ?? null,
                parameters: candidate.parameters ?? null,
                independenceGroupId: candidate.independenceGroupId ?? null,
                credential: {
                    ownerUserId: credential.ownerUserId,
                    source: credential.source,
                },
            });
        }
        return null;
    }

    async resolveWorkflowDecisionCredential(args: {
        decision: WorkflowLlmExecutionDecision;
        userId: string;
    }): Promise<ResolvedCredential | null> {
        const decision = WorkflowLlmExecutionDecisionSchema.parse(args.decision);
        return this.credentialManager.getCredentialForBinding(
            decision.provider,
            args.userId,
            {
                ownerUserId: decision.credential.ownerUserId,
                source: decision.credential.source,
            },
        );
    }

    markUsageLimitReached(args: {
        userId: string;
        provider: LlmAccessProvider;
        credentialOwnerUserId: string;
        error: unknown;
    }): void {
        const resetAt = getLlmUsageLimitResetAt(args.error);
        const unavailableUntil = resetAt?.getTime() ?? Date.now() + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
        this.unavailableUntil.set(this.key(args.userId, args.provider, args.credentialOwnerUserId), unavailableUntil);
    }

    private isUnavailable(userId: string, provider: LlmAccessProvider, ownerUserId: string): boolean {
        const key = this.key(userId, provider, ownerUserId);
        const unavailableUntil = this.unavailableUntil.get(key);
        if (unavailableUntil === undefined) return false;
        if (unavailableUntil > Date.now()) return true;
        this.unavailableUntil.delete(key);
        return false;
    }

    private key(userId: string, provider: LlmAccessProvider, ownerUserId: string): string {
        return `${userId}:${provider}:${ownerUserId}`;
    }
}
