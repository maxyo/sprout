import {Injectable} from '@nestjs/common';
import {TeamService} from '../users/team.service';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {UserService} from '../users/user.service';
import {
    type CredentialAuditRef,
    type TeamCredentialAliasConfig,
    type WorkflowCredentialSelection,
    type WorkflowCredentialSelector,
} from './team-credential.types';

export type TeamCredentialResolution =
    | {ok: true; ownerUserId: string; audit: CredentialAuditRef}
    | {ok: false; fallbackToUser: true; audit: CredentialAuditRef}
    | {ok: false; fallbackToUser: false; error: string; audit: CredentialAuditRef};

@Injectable()
export class TeamCredentialService {
    constructor(private readonly teams: TeamService, private readonly users: UserService) {}

    async connectionAccess(userId: string, workflowName: string | null = null) {
        const user = await this.users.findByUserId(userId);
        return {callerUserId: userId, callerTeamId: user?.teamId ?? null, callerRole: user?.role, isGlobalAdmin: user?.role === 'admin', workflowName};
    }

    safeAuditSelection(
        provider: IntegrationProvider,
        selection: WorkflowCredentialSelection | undefined,
    ): CredentialAuditRef | null {
        const selector = selection?.[provider];
        if (!selector) return null;
        return {
            source: selector.source ?? (selector.alias || selector.scope ? 'team' : 'user'),
            provider,
            ...(selector.alias ? {alias: selector.alias} : {}),
            ...(selector.scope ? {scope: selector.scope} : {}),
            ...(selector.fallback ? {fallback: selector.fallback} : {}),
        };
    }

    async resolveTeamCredential(args: {
        userId: string;
        provider: IntegrationProvider;
        selection: WorkflowCredentialSelection | undefined;
        workflowName?: string | null;
    }): Promise<TeamCredentialResolution | null> {
        const selector = args.selection?.[args.provider];
        if (!selector) return null;
        const source = selector.source ?? (selector.alias || selector.scope ? 'team' : 'user');
        if (source === 'user') {
            return {
                ok: false,
                fallbackToUser: true,
                audit: {
                    source: 'user',
                    provider: args.provider,
                    ...(selector.fallback ? {fallback: selector.fallback} : {}),
                },
            };
        }

        const user = await this.users.findByUserId(args.userId);
        const teamId = user?.teamId ?? null;
        const auditBase: CredentialAuditRef = {
            source: 'team',
            provider: args.provider,
            ...(selector.alias ? {alias: selector.alias} : {}),
            ...(selector.scope ? {scope: selector.scope} : {}),
            ...(teamId ? {teamId} : {}),
            ...(selector.fallback ? {fallback: selector.fallback} : {}),
        };
        if (!teamId) {
            return this.failOrFallback(selector.fallback ?? 'none', auditBase, 'Team credential selection requires user direction.');
        }

        const entry = this.findAlias(teamId, args.provider, selector);
        if (!entry) {
            return this.failOrFallback(selector.fallback ?? 'none', auditBase, 'Team credential alias or scope is not configured.');
        }

        const owner = await this.users.findByUserId(entry.ownerUserId);
        if (owner === null || owner.teamId !== teamId) {
            return {ok: false, fallbackToUser: false, error: 'The team credential owner is no longer an active member of this team.', audit: auditBase};
        }

        const effectiveFallback = selector.fallback ?? entry.fallback;
        const audit = {...auditBase, alias: entry.alias, ownerUserId: entry.ownerUserId, fallback: effectiveFallback};
        if (!isAllowed(args.userId, entry.allowedUsers)) {
            return {ok: false, fallbackToUser: false, error: 'User is not allowed to use selected team credentials.', audit};
        }
        if (!isAllowed(args.workflowName ?? null, entry.allowedWorkflows)) {
            return {ok: false, fallbackToUser: false, error: 'Workflow is not allowed to use selected team credentials.', audit};
        }
        return {ok: true, ownerUserId: entry.ownerUserId, audit};
    }

    private failOrFallback(
        fallback: 'none' | 'user',
        audit: CredentialAuditRef,
        error: string,
    ): TeamCredentialResolution {
        const fallbackToUser = fallback === 'user';
        const effectiveAudit = {...audit, fallback};
        return fallbackToUser
            ? {ok: false, fallbackToUser: true, audit: effectiveAudit}
            : {ok: false, fallbackToUser: false, error, audit: effectiveAudit};
    }

    private findAlias(
        teamId: string,
        provider: IntegrationProvider,
        selector: WorkflowCredentialSelector,
    ): TeamCredentialAliasConfig | null {
        const entries = this.teams.getSettings(teamId)?.credentialAliases ?? [];
        return entries.find((entry) =>
            entry.provider === provider
            && (selector.alias ? entry.alias === selector.alias : true)
            && (selector.scope ? entry.scopes.includes(selector.scope) : true),
        ) ?? null;
    }

}

function isAllowed(value: string | null, allowList: readonly string[]): boolean {
    if (allowList.length === 0) return true;
    if (!value) return false;
    return allowList.includes(value);
}
