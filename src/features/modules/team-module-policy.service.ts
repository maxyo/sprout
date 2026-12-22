import {Inject, Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {RAW_CONFIG} from '../../platform/config/app-config.module';
import {rejectLegacyTeamConfig, resolveAppName, type RawConfig} from '../../platform/config/config-loader';
import {TeamService} from '../identity/users/team.service';
import {ModuleAuditService} from './module-audit.service';
import {
    ModuleApprovalPermissionSchema,
    TeamModuleConfigSchema,
    type EffectiveModulePermission,
    type ModuleAccessDecision,
    type ModuleAccessRequest,
    type ModuleRegistrationRef,
    type ModulePermission,
    type ModulePolicy,
    type TeamModuleConfig,
} from './module-management.types';

const EMPTY_CREDENTIAL_PERMISSIONS = {
    allowedSources: [],
    deniedSources: [],
    allowedAliases: [],
    deniedAliases: [],
    allowedScopes: [],
    deniedScopes: [],
} as const;
const EMPTY_RESOURCE_PERMISSIONS = {
    allowPrivateNetwork: undefined,
    allowedResources: [],
    deniedResources: [],
} as const;
const EMPTY_APPROVAL_PERMISSIONS: ModulePermission['approvals'] = {};
type EffectiveModulePolicy = Omit<ModulePolicy, 'kind' | 'permissions'> & {
    permissions: EffectiveModulePermission;
};

@Injectable()
export class TeamModulePolicyService implements OnModuleInit {
    private readonly logger = new Logger(TeamModulePolicyService.name);
    private defaults = new Map<string, ModulePolicy>();


    constructor(
        @Optional() @Inject(RAW_CONFIG) private readonly raw?: RawConfig,
        @Optional() private readonly audit?: ModuleAuditService,
        @Optional() private readonly teamService?: TeamService,
    ) {}

    onModuleInit(): void {
        this.reload(this.raw ?? {});
    }

    reload(raw: RawConfig): void {
        const parsed = parseTeamModuleConfig(raw, process.env);
        this.defaults = buildPolicyMap(parsed.defaults);
        this.recordConfiguredPolicyState(parsed);
        this.audit?.record({
            action: 'load',
            moduleId: 'team-module-policy',
            status: 'ok',
            details: {
                defaultModules: [...this.defaults.keys()],
                teams: this.teamService?.cachedTeams().map((team) => team.id) ?? [],
            },
        });
        this.logger.log(`Loaded module policies: defaults=${this.defaults.size}`);
    }

    register(ref: ModuleRegistrationRef & {details?: unknown}): void {
        const defaultPolicy = this.defaults.get(normalizeId(ref.moduleId));
        const enabled = defaultPolicy?.enabled !== false;
        this.audit?.record({
            action: 'registration',
            moduleId: ref.moduleId,
            kind: ref.kind,
            ...(ref.capability ? {capability: ref.capability} : {}),
            status: enabled ? 'ok' : 'denied',
            ...(enabled ? {} : {message: 'Module is disabled by default policy.'}),
            details: ref.details,
        });
    }

    checkAccess(request: ModuleAccessRequest): ModuleAccessDecision {
        const effective = this.effectivePolicy(request.moduleId, request.teamId);
        if (!effective.enabled) {
            return this.deny(request, 'module_disabled', `Module "${request.moduleId}" is disabled for this team.`);
        }
        if (
            request.capability
            && request.capability in effective.capabilities
            && !effective.capabilities[request.capability]
        ) {
            return this.deny(
                request,
                'capability_disabled',
                `Capability "${request.capability}" is disabled for module "${request.moduleId}".`,
            );
        }
        const credentialDecision = checkCredentialPermission(request, effective.permissions);
        if (!credentialDecision.ok) return this.deny(request, 'credential_denied', credentialDecision.message);
        const resourceDecision = checkResourcePermission(request, effective.permissions);
        if (!resourceDecision.ok) return this.deny(request, 'resource_denied', resourceDecision.message);
        const approvalDecision = checkApprovalPermission(request, effective.permissions);
        if (!approvalDecision.ok) return this.deny(request, 'approval_denied', approvalDecision.message);
        return {ok: true};
    }

    assertAccess(request: ModuleAccessRequest): void {
        const decision = this.checkAccess(request);
        if (!decision.ok) throw new Error(decision.message);
    }

    isEnabled(request: Pick<ModuleAccessRequest, 'moduleId' | 'teamId' | 'capability'>): boolean {
        return this.checkAccess({
            moduleId: request.moduleId,
            kind: 'tool',
            ...(request.teamId ? {teamId: request.teamId} : {}),
            ...(request.capability ? {capability: request.capability} : {}),
        }).ok;
    }

    private deny(
        request: ModuleAccessRequest,
        code: Exclude<ModuleAccessDecision, {ok: true}>['code'],
        message: string,
    ): ModuleAccessDecision {
        this.audit?.record({
            action: 'error',
            moduleId: request.moduleId,
            kind: request.kind,
            teamId: request.teamId ?? null,
            ...(request.capability ? {capability: request.capability} : {}),
            status: 'denied',
            message,
            details: request,
        });
        return {ok: false, code, message};
    }

    private effectivePolicy(moduleId: string, teamId?: string | null): EffectiveModulePolicy {
        const key = normalizeId(moduleId);
        const base = this.defaults.get(key);
        const team = teamId ? this.teamService?.getSettings(teamId)?.modulePolicies.find((policy) => normalizeId(policy.id) === key) : undefined;
        return {
            id: moduleId,
            enabled: team?.enabled ?? base?.enabled ?? true,
            capabilities: {...(base?.capabilities ?? {}), ...(team?.capabilities ?? {})},
            permissions: resolveEffectivePermissions(base?.permissions, team?.permissions),
        };
    }

    private recordConfiguredPolicyState(config: TeamModuleConfig): void {
        for (const policy of config.defaults) {
            this.recordPolicyState(policy);
        }
        for (const [teamId, policies] of Object.entries(config.teams)) {
            for (const policy of policies) {
                this.recordPolicyState(policy, teamId);
            }
        }
    }

    private recordPolicyState(policy: ModulePolicy, teamId?: string): void {
        const enabled = policy.enabled ?? true;
        this.audit?.record({
            action: enabled ? 'enable' : 'disable',
            moduleId: policy.id,
            ...(teamId ? {teamId} : {}),
            status: enabled ? 'ok' : 'denied',
            details: {capabilities: policy.capabilities},
        });
        for (const [capability, enabled] of Object.entries(policy.capabilities)) {
            this.audit?.record({
                action: enabled ? 'enable' : 'disable',
                moduleId: policy.id,
                ...(teamId ? {teamId} : {}),
                capability,
                status: enabled ? 'ok' : 'denied',
            });
        }
    }
}

export function parseTeamModuleConfig(raw: RawConfig, env: NodeJS.ProcessEnv): TeamModuleConfig {
    rejectLegacyTeamConfig(raw, env);
    const appName = resolveAppName(raw, env);
    const rawValue = env.MODULES_CONFIG
        ?? readRaw(raw, `${appName}/modules`)
        ?? {};
    let parsedRoot: unknown = rawValue;
    if (typeof rawValue === 'string') {
        try { parsedRoot = JSON.parse(rawValue) as unknown; }
        catch { throw new Error('Module configuration must be valid JSON.'); }
    }
    const parsed = TeamModuleConfigSchema.parse(parsedRoot);
    if (Object.keys(parsed.teams).length > 0) throw new Error('legacy_team_config: modules.teams must be imported into the teams database and removed from server configuration.');
    return parsed;
}

function readRaw(raw: RawConfig, key: string): unknown {
    return Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;
}

function mergePermissions(base: ModulePermission | undefined, team: ModulePermission | undefined): ModulePermission {
    const baseCredentials = base?.credentials ?? EMPTY_CREDENTIAL_PERMISSIONS;
    const teamCredentials = team?.credentials ?? EMPTY_CREDENTIAL_PERMISSIONS;
    const baseResources = base?.resources ?? EMPTY_RESOURCE_PERMISSIONS;
    const teamResources = team?.resources ?? EMPTY_RESOURCE_PERMISSIONS;
    const baseApprovals = base?.approvals ?? EMPTY_APPROVAL_PERMISSIONS;
    const teamApprovals = team?.approvals ?? EMPTY_APPROVAL_PERMISSIONS;
    const allowApprovalBypass = teamApprovals.allowApprovalBypass ?? baseApprovals.allowApprovalBypass;
    return {
        credentials: {
            allowedSources: teamCredentials.allowedSources.length > 0 ? [...teamCredentials.allowedSources] : [...baseCredentials.allowedSources],
            deniedSources: [...baseCredentials.deniedSources, ...teamCredentials.deniedSources],
            allowedAliases: teamCredentials.allowedAliases.length > 0 ? [...teamCredentials.allowedAliases] : [...baseCredentials.allowedAliases],
            deniedAliases: [...baseCredentials.deniedAliases, ...teamCredentials.deniedAliases],
            allowedScopes: teamCredentials.allowedScopes.length > 0 ? [...teamCredentials.allowedScopes] : [...baseCredentials.allowedScopes],
            deniedScopes: [...baseCredentials.deniedScopes, ...teamCredentials.deniedScopes],
        },
        resources: {
            allowPrivateNetwork: teamResources.allowPrivateNetwork ?? baseResources.allowPrivateNetwork,
            allowedResources: teamResources.allowedResources.length > 0 ? [...teamResources.allowedResources] : [...baseResources.allowedResources],
            deniedResources: [...baseResources.deniedResources, ...teamResources.deniedResources],
        },
        approvals: {
            ...(allowApprovalBypass === undefined ? {} : {allowApprovalBypass}),
        },
    };
}

function resolveEffectivePermissions(
    base: ModulePermission | undefined,
    team: ModulePermission | undefined,
): EffectiveModulePermission {
    const configured = mergePermissions(base, team);
    return {
        ...configured,
        approvals: ModuleApprovalPermissionSchema.parse(configured.approvals),
    };
}

function buildPolicyMap<T extends ModulePolicy>(entries: readonly T[]): Map<string, T> {
    const out = new Map<string, T>();
    for (const entry of entries) {
        const key = normalizeId(entry.id);
        if (out.has(key)) {
            throw new Error(`Duplicate module policy id "${entry.id}".`);
        }
        out.set(key, entry);
    }
    return out;
}

function checkCredentialPermission(
    request: ModuleAccessRequest,
    permissions: ModulePermission,
): {ok: true} | {ok: false; message: string} {
    const credential = request.credential;
    if (!credential) return {ok: true};
    const policy = permissions.credentials;
    if (policy.deniedSources.includes(credential.source)) {
        return {ok: false, message: `Credential source "${credential.source}" is denied for module "${request.moduleId}".`};
    }
    if (policy.allowedSources.length > 0 && !policy.allowedSources.includes(credential.source)) {
        return {ok: false, message: `Credential source "${credential.source}" is not allowed for module "${request.moduleId}".`};
    }
    if (credential.alias && policy.deniedAliases.includes(credential.alias)) {
        return {ok: false, message: `Credential alias "${credential.alias}" is denied for module "${request.moduleId}".`};
    }
    if (policy.allowedAliases.length > 0) {
        if (!credential.alias) {
            return {ok: false, message: `Credential alias is required for module "${request.moduleId}".`};
        }
        if (!policy.allowedAliases.includes(credential.alias)) {
            return {ok: false, message: `Credential alias "${credential.alias}" is not allowed for module "${request.moduleId}".`};
        }
    }
    if (credential.scope && policy.deniedScopes.includes(credential.scope)) {
        return {ok: false, message: `Credential scope "${credential.scope}" is denied for module "${request.moduleId}".`};
    }
    if (policy.allowedScopes.length > 0) {
        if (!credential.scope) {
            return {ok: false, message: `Credential scope is required for module "${request.moduleId}".`};
        }
        if (!policy.allowedScopes.includes(credential.scope)) {
            return {ok: false, message: `Credential scope "${credential.scope}" is not allowed for module "${request.moduleId}".`};
        }
    }
    return {ok: true};
}

function checkResourcePermission(
    request: ModuleAccessRequest,
    permissions: ModulePermission,
): {ok: true} | {ok: false; message: string} {
    const resource = request.resource;
    if (!resource) return {ok: true};
    const policy = permissions.resources;
    if (resource.privateNetwork === true && policy.allowPrivateNetwork !== true) {
        return {ok: false, message: `Private network resources are not allowed for module "${request.moduleId}".`};
    }
    if (resource.resource && policy.deniedResources.includes(resource.resource)) {
        return {ok: false, message: `Resource "${resource.resource}" is denied for module "${request.moduleId}".`};
    }
    if (resource.resource && policy.allowedResources.length > 0 && !policy.allowedResources.includes(resource.resource)) {
        return {ok: false, message: `Resource "${resource.resource}" is not allowed for module "${request.moduleId}".`};
    }
    return {ok: true};
}

function checkApprovalPermission(
    request: ModuleAccessRequest,
    permissions: EffectiveModulePermission,
): {ok: true} | {ok: false; message: string} {
    if (request.approval?.bypass !== true) return {ok: true};
    if (permissions.approvals.allowApprovalBypass) return {ok: true};
    return {ok: false, message: `Approval bypass is not allowed for module "${request.moduleId}".`};
}

function normalizeId(value: string): string {
    return value.toLowerCase();
}
