import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {TeamAccessService} from '../../../src/features/identity/users/team-access.service';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {TeamAuditEntity} from '../../../src/features/identity/users/team-audit.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {UserService} from '../../../src/features/identity/users/user.service';
import {TeamSettingsSchema} from '../../../src/features/identity/users/team-settings';
import {TeamModulePolicyService} from '../../../src/features/modules/team-module-policy.service';
import {TeamCredentialService} from '../../../src/features/identity/auth/team-credential.service';
import {PanelTeamsService} from '../../../src/features/panel/teams/panel-teams.service';
import {PanelLoginTokenEntity, PanelSessionEntity} from '../../../src/features/panel/auth/panel-auth.entities';
import {rejectLegacyTeamConfig} from '../../../src/platform/config/config-loader';
import {createAppConfig, secret} from '../../helpers/config.helper';

async function fixture() {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: true, entities: [TeamEntity, TeamAuditEntity, UserEntity, UserIdentityEntity, PanelSessionEntity, PanelLoginTokenEntity]});
    await db.initialize();
    await db.getRepository(TeamEntity).insert([{teamId: 'alpha', name: 'Alpha'}, {teamId: 'beta', name: 'Beta'}]);
    await db.getRepository(UserEntity).insert([
        {userId: 'admin', teamId: 'alpha', role: 'admin'},
        {userId: 'owner-a', teamId: 'alpha', role: 'owner'},
        {userId: 'owner-b', teamId: 'beta', role: 'owner'},
        {userId: 'user-a', teamId: 'alpha', role: 'user'},
        {userId: 'user-b', teamId: 'beta', role: 'user'},
    ]);
    const teams = new TeamService(db.getRepository(TeamEntity));
    await teams.onModuleInit();
    const access = new TeamAccessService(db);
    const panel = new PanelTeamsService(db, teams, access);
    const users = new UserService(db.getRepository(UserEntity), createAppConfig({adminSlackUserIds: secret(['owner-a', 'user-a'])}), new UserIdentityService(db.getRepository(UserIdentityEntity)), teams);
    users.onModuleInit();
    return {db, teams, access, panel, users};
}

void test('three-role two-team matrix validates reads, settings management and current revocation', async (t) => {
    const {db, access, panel} = await fixture(); t.after(() => db.destroy());
    for (const actor of ['admin', 'owner-a', 'owner-b', 'user-a', 'user-b']) {
        const ownTeam = actor.endsWith('-b') ? 'beta' : 'alpha';
        for (const team of ['alpha', 'beta']) {
            if (actor === 'admin' || team === ownTeam) await access.requireTeam(actor, team);
            else await assert.rejects(access.requireTeam(actor, team), /not permitted/u);
            if (actor === 'admin' || (actor.startsWith('owner') && team === ownTeam)) await access.requireTeam(actor, team, 'manage');
            else await assert.rejects(access.requireTeam(actor, team, 'manage'), /not permitted/u);
        }
        assert.deepEqual((await panel.list(actor)).items.map((row) => row.teamId), actor === 'admin' ? ['alpha', 'beta'] : [ownTeam]);
    }
    await assert.rejects(access.requireTeam('admin', 'missing-team', 'manage'), /Team not found/u);
    await panel.updateMember('owner-a', 'alpha', 'user-a', {expectedRevision: 1, role: 'user', active: false});
    await assert.rejects(access.requireTeam('user-a', 'alpha'), /membership/u);
    const retained = await db.getRepository(UserEntity).findOneByOrFail({userId: 'user-a'});
    assert.equal(retained.teamId, 'alpha'); assert.equal(retained.active, false);
    await assert.rejects(panel.updateMember('owner-a', 'beta', 'user-b', {expectedRevision: 1, role: 'user', active: false}));
});

void test('owners manage ordinary members only; admin reassigns with CAS and actor audit', async (t) => {
    const {db, panel} = await fixture(); t.after(() => db.destroy());
    const added = await panel.updateMember('owner-a', 'alpha', 'new-user', {expectedRevision: 0, role: 'user', active: true});
    assert.equal(added.revision, 1);
    await assert.rejects(panel.updateMember('owner-a', 'alpha', 'owner-a', {expectedRevision: 1, role: 'user', active: false}), /ordinary/u);
    await assert.rejects(panel.updateMember('owner-a', 'alpha', 'user-a', {expectedRevision: 1, role: 'owner', active: true}), /ordinary/u);
    await assert.rejects(panel.updateMember('owner-a', 'alpha', 'user-b', {expectedRevision: 1, role: 'user', active: true}), /ordinary/u);
    const moved = await panel.updateMember('admin', 'alpha', 'user-b', {expectedRevision: 1, role: 'owner', active: true});
    assert.equal(moved.teamId, 'alpha'); assert.equal(moved.role, 'owner'); assert.equal(moved.revision, 2);
    await assert.rejects(panel.updateMember('admin', 'alpha', 'user-b', {expectedRevision: 1, role: 'user', active: true}), /changed/u);
    const audit = await db.getRepository(TeamAuditEntity).find({where: {actorUserId: 'admin'}});
    assert.deepEqual(audit.map((event) => event.operation).sort(), ['member.transfer_out', 'member.update']);
    assert.deepEqual(audit.map((event) => event.teamId).sort(), ['alpha', 'beta']);
});

void test('DB roles survive Slack login; revoked identity cannot silently re-register', async (t) => {
    const {db, users, panel} = await fixture(); t.after(() => db.destroy());
    assert.equal((await users.getOrCreate('owner-a')).role, 'owner');
    assert.equal((await users.getOrCreate('admin')).role, 'admin');
    assert.equal((await users.getOrCreate('user-a')).role, 'user');
    await panel.updateMember('owner-a', 'alpha', 'user-a', {expectedRevision: 1, role: 'user', active: false});
    assert.equal(await users.findByUserId('user-a'), null);
    await assert.rejects(users.getOrCreate('user-a'), /revoked/u);
    await assert.rejects(users.getOrCreateCanonical('user-a'), /revoked/u);
});

void test('settings mutation is atomic, updates runtime policies and aliases, audits no values', async (t) => {
    const {db, panel, teams, users} = await fixture(); t.after(() => db.destroy());
    const policies = new TeamModulePolicyService({}, undefined, teams);
    policies.onModuleInit();
    const credentials = new TeamCredentialService(teams, users);
    const settings = TeamSettingsSchema.parse({prompt: 'private prompt detail', language: 'Russian', modulePolicies: [{id: 'sample', enabled: false}], credentialAliases: [{alias: 'primary', provider: 'gitlab', ownerUserId: 'user-a', allowedUsers: ['user-a']}]});
    await assert.rejects(panel.update('user-a', 'alpha', {expectedRevision: 1, name: 'Changed', settings}));
    await panel.update('owner-a', 'alpha', {expectedRevision: 1, name: 'Changed', settings});
    assert.equal(teams.getSettings('alpha')?.prompt, 'private prompt detail');
    assert.equal(policies.isEnabled({moduleId: 'sample', teamId: 'alpha'}), false);
    assert.equal((await credentials.resolveTeamCredential({userId: 'user-a', provider: 'gitlab', selection: {gitlab: {source: 'team', alias: 'primary'}}}))?.ok, true);
    await assert.rejects(panel.update('owner-a', 'alpha', {expectedRevision: 1, name: 'Stale', settings}), /changed/u);
    assert.equal((await panel.get('owner-a', 'alpha')).name, 'Changed');
    const audit = JSON.stringify(await db.getRepository(TeamAuditEntity).find());
    assert.equal(audit.includes('private prompt detail'), false);
    assert.equal(audit.includes('primary'), false);
});

void test('legacy file and environment team settings fail explicitly without exposing values', () => {
    for (const [raw, env] of [
        [{'sprout/team.alpha.prompt': 'sensitive'}, {}],
        [{'sprout/integrations.connections': [{token: 'sensitive'}]}, {}],
        [{'sprout/modules': {teams: {}}}, {}],
        [{}, {TEAM_ALPHA_CREDENTIALS: 'sensitive'}],
        [{}, {MODULES_CONFIG: '{"teams":{"alpha":[]}}'}],
    ] as const) {
        assert.throws(() => rejectLegacyTeamConfig(raw, env), (error: unknown) => error instanceof Error && error.message.includes('legacy_team_config') && !error.message.includes('sensitive'));
    }
    assert.doesNotThrow(() => rejectLegacyTeamConfig({'sprout/modules': {defaults: []}}, {}));
});

void test('unprovisioned channel identities cannot self-enrol even when choosing a valid team', async (t) => {
    const {db, users, panel} = await fixture(); t.after(() => db.destroy());
    await assert.rejects(users.getOrCreateForChannel('slack', 'new-slack', undefined, 'alpha'), /owner or administrator/u);
    await assert.rejects(users.getOrCreateForChannel('telegram', '123', undefined, 'alpha'), /owner or administrator/u);
    await assert.rejects(users.getOrCreateCanonical('unknown'), /provisioned/u);
    await panel.updateMember('owner-a', 'alpha', 'new-slack', {expectedRevision: 0, role: 'user', active: true});
    assert.equal((await users.getOrCreateForChannel('slack', 'new-slack')).teamId, 'alpha');
});

void test('revocation invalidates old browser sessions and login links across restoration', async (t) => {
    const {db, panel} = await fixture(); t.after(() => db.destroy());
    const now = new Date();
    await db.getRepository(PanelSessionEntity).insert({id: 'old-session', tokenHash: 'old-session-hash', userId: 'user-a', destinationJson: '{}', createdAt: now, expiresAt: new Date(now.getTime() + 60_000)});
    await db.getRepository(PanelLoginTokenEntity).insert({tokenHash: 'old-link', userId: 'user-a', destinationJson: '{}', createdAt: now, expiresAt: new Date(now.getTime() + 60_000)});
    await panel.updateMember('owner-a', 'alpha', 'user-a', {expectedRevision: 1, role: 'user', active: false});
    await panel.updateMember('owner-a', 'alpha', 'user-a', {expectedRevision: 2, role: 'user', active: true});
    assert.equal(await db.getRepository(PanelSessionEntity).countBy({userId: 'user-a'}), 0);
    assert.equal(await db.getRepository(PanelLoginTokenEntity).countBy({userId: 'user-a'}), 0);
});
