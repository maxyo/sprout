import {Injectable, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import type {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {LlmContinuationRepository} from '../../../platform/persistence/repositories/llm-continuation.repository';
import {RunRepository} from '../../../platform/persistence/repositories/run.repository';
import type {LlmCredentialSource, RunScopeSource} from '../../../shared/contracts/app.types';
import type {LlmContinuationAccess} from './sessions/llm-continuation.types';

type SessionTargetScope = {
    agent: string;
    issueKey?: string;
    scopeId?: string;
    scopeSource?: RunScopeSource;
};

export const LLM_SESSION_CLEARED_EVENT = 'llm.session.cleared' as const;

export type LlmSessionClearedEvent = Readonly<{
    agentName: string;
    scopeId: string;
    scopeSource: RunScopeSource | null;
    teamId: string | null;
}>;

export type SessionScope = SessionTargetScope & {
    provider?: string | null;
    principalUserId?: string | null;
    llmCredentialOwnerUserId?: string | null;
    llmCredentialSource?: LlmCredentialSource | null;
    teamId?: string | null;
};

export type SessionLookupScope = SessionTargetScope & {
    continuationAccess: LlmContinuationAccess;
};
@Injectable()
export class LlmSessionService {
    constructor(
        private readonly sessions: LlmContinuationRepository,
        private readonly runs: RunRepository,
        @Optional() private readonly events?: EventEmitter2,
    ) {}
    async findSessionId(context: SessionLookupScope): Promise<string | null> {
        const agentName = normalize(context.agent);
        if (!agentName) return null;
        const row = await this.sessions.findLatest({
            agentName,
            scopeId: resolveScopeId(context),
            usage: 'interactive',
            access: context.continuationAccess,
        });
        return row?.id ?? null;
    }
    findLatestRunContext(
        agentName: string,
        issueKey?: string,
        scopeId?: string,
        scopeSource?: RunScopeSource,
    ): Promise<RunEntity | null> {
        return this.runs.findLatestByAgent(agentName, issueKey, scopeId, scopeSource);
    }
    async clearSession(context: SessionScope): Promise<void> {
        const agentName = normalize(context.agent);
        if (!agentName) return;
        const scopeId = resolveScopeId(context);
        await this.sessions.transaction(async (manager) => {
            await this.sessions.revokeScope({
                agentName,
                scopeId,
                provider: normalizeOptional(context.provider),
                usage: 'interactive',
                principalUserId: normalize(context.principalUserId),
                credentialOwnerUserId: normalizeOptional(context.llmCredentialOwnerUserId),
                teamId: normalizeOptional(context.teamId),
                credentialSource: normalizeOptional(context.llmCredentialSource),
            }, manager);
        });
        if (scopeId !== null) {
            this.events?.emit(LLM_SESSION_CLEARED_EVENT, {
                agentName,
                scopeId,
                scopeSource: context.scopeSource ?? (context.issueKey ? 'jira' : null),
                teamId: normalize(context.teamId),
            } satisfies LlmSessionClearedEvent);
        }
    }
}
function normalize(value: string | null | undefined): string | null {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
}

function normalizeOptional(value: string | null | undefined): string | null | undefined {
    return value === undefined ? undefined : normalize(value);
}
function resolveScopeId(context: SessionTargetScope): string | null {
    const issueKey = normalize(context.issueKey);
    return normalize(context.scopeId) ?? (issueKey ? `jira:${issueKey}` : null);
}
