import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TeamSettingsSchema} from '../../../src/features/identity/users/team-settings';
import type {TeamService} from '../../../src/features/identity/users/team.service';
import {
    ModuleApprovalPermissionSchema,
    ModuleAuditService,
    TeamModulePolicyService,
    parseTeamModuleConfig,
    redactAuditString,
    redactModuleAudit,
    type ModuleAccessDecision,
    type ModuleAccessDenialCode,
} from '../../../src/features/modules';

void test('TeamModulePolicyService applies one namespaced modules policy with scoped overrides', () => {
    const settings = TeamSettingsSchema.parse({modulePolicies: [{id: '@sprout/scm', capabilities: {publish: false}, permissions: {credentials: {allowedAliases: ['scm-primary']}, approvals: {allowApprovalBypass: false}}}]});
    const service = new TeamModulePolicyService(undefined, undefined, {getSettings: (teamId: string) => teamId === 'alpha' ? settings : null, cachedTeams: () => [{id: 'alpha', name: 'Alpha'}]} as TeamService);
    service.reload({
        'sprout/modules': {
            defaults: [{
                id: '@sprout/scm',
                enabled: true,
                capabilities: {publish: true, approve: false},
                permissions: {
                    credentials: {allowedSources: ['team']},
                    resources: {allowPrivateNetwork: false},
                    approvals: {allowApprovalBypass: true},
                },
            }],
        },
    });

    assert.equal(service.checkAccess({
        moduleId: '@sprout/scm',
        kind: 'integration',
        teamId: 'beta',
        capability: 'publish',
        credential: {source: 'team'},
    }).ok, true);
    assert.equal(denialCode(service.checkAccess({
        moduleId: '@sprout/scm',
        kind: 'integration',
        teamId: 'alpha',
        capability: 'publish',
        credential: {source: 'team', alias: 'scm-primary'},
    })), 'capability_disabled');
    assert.equal(denialCode(service.checkAccess({
        moduleId: '@sprout/scm',
        kind: 'integration',
        teamId: 'alpha',
        credential: {source: 'user', alias: 'scm-primary'},
    })), 'credential_denied');
    assert.equal(denialCode(service.checkAccess({
        moduleId: '@sprout/scm',
        kind: 'integration',
        teamId: 'beta',
        resource: {privateNetwork: true},
    })), 'resource_denied');
    assert.equal(denialCode(service.checkAccess({
        moduleId: '@sprout/scm',
        kind: 'integration',
        teamId: 'alpha',
        approval: {bypass: true},
    })), 'approval_denied');
});

void test('TeamModulePolicyService rejects duplicate IDs instead of merging them', () => {
    const service = new TeamModulePolicyService();
    assert.throws(
        () => service.reload({
            'sprout/modules': {
                defaults: [
                    {id: '@sprout/scm', enabled: true},
                    {id: '@SPROUT/SCM', enabled: false},
                ],
            },
        }),
        /Duplicate module policy id "@SPROUT\/SCM"/u,
    );
    assert.throws(
        () => service.reload({
            'sprout/modules': {
                teams: {
                    alpha: [
                        {id: '@sprout/scm', enabled: true},
                        {id: '@sprout/scm', enabled: false},
                    ],
                },
            },
        }),
        /legacy_team_config/u,
    );
});

void test('parseTeamModuleConfig has no legacy team or integrations policy authority', () => {
    const env = {} as NodeJS.ProcessEnv;
    assert.deepEqual(parseTeamModuleConfig({
        modules: {defaults: [{id: '@sprout/scm', enabled: false}]},
        'sprout/integrations.packages': [{
            module: '@sprout/calendar',
            modulePolicy: {enabled: false},
        }],
    }, env), {defaults: [], teams: {}});
    assert.throws(() => parseTeamModuleConfig({'sprout/team.alpha.modules': []}, env), /legacy_team_config/u);
    assert.throws(() => parseTeamModuleConfig({
        'sprout/modules': {teams: {alpha: [{id: '@sprout/scm', enabled: false}]}},
    }, env), /legacy_team_config/u);
});

void test('TeamModulePolicyService keeps an unconfigured module enabled but denies explicit policy restrictions', () => {
    const service = new TeamModulePolicyService();
    service.reload({'sprout/modules': {}});
    assert.equal(service.checkAccess({moduleId: '@sprout/core', kind: 'tool'}).ok, true);

    service.reload({
        'sprout/modules': {
            defaults: [{id: '@sprout/core', enabled: false}],
        },
    });
    assert.equal(denialCode(service.checkAccess({
        moduleId: '@sprout/core',
        kind: 'tool',
    })), 'module_disabled');
});

void test('module audit redacts data before emitting and retains no in-memory history', () => {
    const audit = new ModuleAuditService();
    const redacted = redactModuleAudit({
        Authorization: 'Bearer raw-token-123456789',
        nested: {apiKey: 'key-123', safe: 'visible'},
    });
    assert.deepEqual(redacted, {
        Authorization: '[REDACTED]',
        nested: {apiKey: '[REDACTED]', safe: 'visible'},
    });
    assert.doesNotMatch(
        redactAuditString('Authorization: Bearer raw-token-123456789 token=abc123secret'),
        /raw-token-123456789|abc123secret/u,
    );
    audit.record({
        action: 'error',
        moduleId: '@sprout/scm',
        kind: 'integration',
        status: 'error',
        details: {token: 'secret'},
    });
    assert.equal('list' in audit, false);
});

void test('ModuleApprovalPermissionSchema keeps approval bypass opt-in policy semantics', () => {
    assert.deepEqual(ModuleApprovalPermissionSchema.parse({}), {allowApprovalBypass: true});
});

function denialCode(decision: ModuleAccessDecision): ModuleAccessDenialCode {
    assert.equal(decision.ok, false);
    return decision.code;
}
