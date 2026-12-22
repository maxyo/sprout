import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Request} from 'express';
import {DataSource} from 'typeorm';
import {ConflictException, ForbiddenException, HttpException, UnauthorizedException} from '@nestjs/common';
import {PanelAuthService, PANEL_SESSION_COOKIE} from '../../../src/features/panel/auth/panel-auth.service';
import {PanelLoginTokenEntity, PanelSessionEntity, PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelVerifiedBotContextEntity} from '../../../src/features/panel/auth/panel-auth.entities';
import {PanelPasswordService} from '../../../src/features/panel/auth/panel-password.service';
import {PanelPasswordHasher} from '../../../src/features/panel/auth/panel-password-hasher';
import {AddPanelSessions1789000000000} from '../../../src/platform/persistence/migrations/1789000000000-add-panel-sessions';
import {AddPanelPasswords1789000400000} from '../../../src/platform/persistence/migrations/1789000400000-add-panel-passwords';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {UserService} from '../../../src/features/identity/users/user.service';
import {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {serializeSqliteTransactions} from '../../../src/platform/persistence/sqlite-transaction-serializer';
import {createAppConfig} from '../../helpers/config.helper';
import type {ChatContext} from '../../../src/features/channels/core/contracts/chat.types';

const ORIGIN = 'http://localhost:3100';
const CHAT: ChatContext = {channel: 'slack', channelId: 'D123', threadId: null, externalUserId: 'U123', userId: 'U123', tenantId: 'T123', isDirectMessage: true};

async function fixture(overrides: Parameters<typeof createAppConfig>[0] = {}) {
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [UserEntity, TeamEntity, UserIdentityEntity, PanelLoginTokenEntity, PanelSessionEntity, PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelVerifiedBotContextEntity], synchronize: true}).initialize();
    serializeSqliteTransactions(database);
    await database.getRepository(TeamEntity).save({teamId: 'core', name: 'Core'});
    await database.getRepository(UserEntity).save({userId: 'U123', teamId: 'core', name: 'Operator', role: 'admin'});
    await database.getRepository(UserIdentityEntity).save({userId: 'U123', channel: 'slack', externalId: 'U123'});
    const config = createAppConfig({panelEnabled: true, panelPublicUrl: ORIGIN, ...overrides});
    const users = new UserService(database.getRepository(UserEntity), config, new UserIdentityService(database.getRepository(UserIdentityEntity)));
    const hasher = new PanelPasswordHasher();
    const passwords = new PanelPasswordService(database, hasher);
    return {database, passwords, hasher, auth: new PanelAuthService(config, database, users, passwords)};
}

function request(token: string, extra: Record<string, string> = {}, method = 'GET'): Request {
    const headers: Record<string, string> = {cookie: `${PANEL_SESSION_COOKIE}=${token}`, ...extra};
    return {method, get: (name: string) => headers[name.toLowerCase()]} as Request;
}

async function login(auth: PanelAuthService) {
    const url = new URL(await auth.issueLoginLink(CHAT));
    assert.equal(url.pathname, '/panel/login');
    assert.equal(url.search, '');
    const token = new URLSearchParams(url.hash.slice(1)).get('token');
    assert.ok(token);
    return {token, session: await auth.exchange(token)};
}

void test('bot login binds canonical identity and consumes a hashed one-time token', async (t) => {
    const {database, auth} = await fixture();
    t.after(() => database.destroy());
    const {token, session} = await login(auth);
    const stored = await database.getRepository(PanelLoginTokenEntity).findOneByOrFail({userId: CHAT.userId});
    assert.notEqual(stored.tokenHash, token);
    assert.ok(stored.consumedAt);
    const browser = await database.getRepository(PanelSessionEntity).findOneByOrFail({id: session.principal.sessionId});
    assert.notEqual(browser.tokenHash, session.token);
    assert.equal(browser.expiresAt.getTime() - browser.createdAt.getTime(), 12 * 60 * 60_000);
    const principal = await auth.authenticate(request(session.token));
    assert.equal(principal.userId, CHAT.userId);
    assert.deepEqual(principal.destination?.context, CHAT);
    await assert.rejects(auth.exchange(token), UnauthorizedException);
});

void test('mutating requests require the exact origin and the session CSRF token', async (t) => {
    const {database, auth} = await fixture();
    t.after(() => database.destroy());
    const {session} = await login(auth);
    await assert.rejects(auth.authenticate(request(session.token, {}, 'POST')), ForbiddenException);
    await assert.rejects(auth.authenticate(request(session.token, {origin: ORIGIN}, 'POST')), ForbiddenException);
    await assert.rejects(auth.authenticate(request(session.token, {origin: 'https://attacker.example', 'x-panel-csrf': session.principal.csrfToken}, 'POST')), ForbiddenException);
    const principal = await auth.authenticate(request(session.token, {origin: ORIGIN, 'x-panel-csrf': session.principal.csrfToken}, 'POST'));
    assert.equal(principal.sessionId, session.principal.sessionId);
});

void test('revocation, expiry and removed membership invalidate browser sessions', async (t) => {
    const {database, auth} = await fixture();
    t.after(() => database.destroy());
    const first = await login(auth);
    await auth.revoke(first.session.principal, first.session.principal.sessionId);
    await assert.rejects(auth.authenticate(request(first.session.token)), UnauthorizedException);
    const second = await login(auth);
    await database.getRepository(PanelSessionEntity).update({id: second.session.principal.sessionId}, {expiresAt: new Date(0)});
    await assert.rejects(auth.authenticate(request(second.session.token)), UnauthorizedException);
    const third = await login(auth);
    await database.getRepository(UserEntity).update({userId: CHAT.userId}, {active: false});
    await assert.rejects(auth.authenticate(request(third.session.token)), ForbiddenException);
});

void test('public chat and inactive identities cannot issue panel links', async (t) => {
    const {database, auth} = await fixture();
    t.after(() => database.destroy());
    await assert.rejects(auth.issueLoginLink({...CHAT, isDirectMessage: false, channelId: 'C123'}), ForbiddenException);
    await assert.rejects(auth.issueLoginLink({...CHAT, userId: 'victim'}), ForbiddenException);
    await database.getRepository(UserEntity).update({userId: CHAT.userId}, {active: false});
    await assert.rejects(auth.issueLoginLink(CHAT), ForbiddenException);
    assert.equal(await database.getRepository(PanelLoginTokenEntity).count(), 0);
});

void test('expired login links cannot create a browser session', async (t) => {
    const {database, auth} = await fixture();
    t.after(() => database.destroy());
    const link = new URL(await auth.issueLoginLink(CHAT));
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.ok(token);
    await database.getRepository(PanelLoginTokenEntity).update({userId: CHAT.userId}, {expiresAt: new Date(0)});
    await assert.rejects(auth.exchange(token), UnauthorizedException);
    assert.equal(await database.getRepository(PanelSessionEntity).count(), 0);
});

const PASSWORD = 'a-test-password-with-entropy';
const CHANGED_PASSWORD = 'a-different-test-password';

void test('magic links and normalized password login authenticate the same canonical administrator', async (t) => {
    const {database, auth, passwords, hasher} = await fixture();
    t.after(() => database.destroy());
    const magic = await login(auth);
    assert.deepEqual(await passwords.settings(magic.session.principal), {username: null, configured: false, canInitialize: true});
    await passwords.setOwn(magic.session.principal, {username: ' Main.User ', password: PASSWORD});
    const stored = await database.getRepository(PanelPasswordCredentialEntity).findOneByOrFail({userId: CHAT.userId});
    assert.equal(stored.username, 'main.user');
    assert.match(stored.passwordHash, /^scrypt\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{128}$/u);
    assert.equal(stored.passwordHash.includes(PASSWORD), false);
    assert.notEqual(await hasher.hash(PASSWORD), stored.passwordHash);
    const password = await auth.passwordLogin('  MAIN.USER ', PASSWORD, '127.0.0.1');
    assert.equal(password.principal.userId, magic.session.principal.userId);
    assert.equal(password.principal.authMethod, 'password');
    assert.deepEqual(password.principal.destination?.context, CHAT);
    assert.equal((await auth.authenticate(request(password.token))).userId, CHAT.userId);
    assert.equal((await login(auth)).session.principal.userId, CHAT.userId);
    assert.equal(await database.getRepository(UserEntity).count(), 1);
});

void test('wrong and unknown passwords do equal password-hash work and return the same generic failure', async (t) => {
    const {database, auth, passwords, hasher} = await fixture();
    t.after(() => database.destroy());
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: PASSWORD});
    const verify = hasher.verify.bind(hasher);
    const work: Array<string | null> = [];
    t.mock.method(hasher, 'verify', (password: string, hash: string | null) => {work.push(hash); return verify(password, hash);});
    const responses: unknown[] = [];
    for (const username of ['operator', 'missing']) {
        await assert.rejects(auth.passwordLogin(username, 'incorrect', '127.0.0.1'), (error: unknown) => {
            assert.ok(error instanceof UnauthorizedException); responses.push(error.getResponse()); return true;
        });
    }
    assert.equal(work.length, 2); assert.ok(work[0]); assert.equal(work[1], null);
    assert.deepEqual(responses[0], responses[1]);
    assert.equal(await database.getRepository(PanelSessionEntity).count(), 0);
});

void test('password failure throttling persists across service restart and expires after its window', async (t) => {
    const {database, auth, passwords, hasher} = await fixture();
    t.after(() => database.destroy());
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: PASSWORD});
    for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(auth.passwordLogin('operator', 'incorrect', 'address'), UnauthorizedException);
    const restarted = new PanelPasswordService(database, hasher);
    await assert.rejects(restarted.login('operator', PASSWORD, 'address'), (error: unknown) => error instanceof HttpException && error.getStatus() === 429);
    assert.equal(await database.getRepository(PanelSessionEntity).count(), 0);
    await database.getRepository(PanelPasswordThrottleEntity).createQueryBuilder().update().set({expiresAt: new Date(0)}).execute();
    assert.equal((await restarted.login('operator', PASSWORD, 'address')).userId, CHAT.userId);
    for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(restarted.login('operator', 'incorrect', 'address'), UnauthorizedException);
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: CHANGED_PASSWORD});
    assert.equal((await restarted.login('operator', CHANGED_PASSWORD, 'address')).userId, CHAT.userId);
});

void test('successful logins reset account failures while the address limit remains durable', async (t) => {
    const {database, passwords, hasher} = await fixture();
    t.after(() => database.destroy());
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: PASSWORD});
    for (let attempt = 0; attempt < 7; attempt++) assert.equal((await passwords.login('operator', PASSWORD, 'address')).userId, CHAT.userId);
    const rows = await database.getRepository(PanelPasswordThrottleEntity).find();
    assert.equal(rows.length, 1); assert.equal(rows[0].attempts, 7);
    await database.getRepository(PanelPasswordThrottleEntity).update({keyHash: rows[0].keyHash}, {attempts: 30});
    await assert.rejects(new PanelPasswordService(database, hasher).login('operator', PASSWORD, 'address'), (error: unknown) => error instanceof HttpException && error.getStatus() === 429);
});

void test('password setup requires fresh magic authentication, and changes verify current password and revoke other sessions', async (t) => {
    const {database, auth, passwords} = await fixture();
    t.after(() => database.destroy());
    const magic = await login(auth);
    await assert.rejects(passwords.setOwn({...magic.session.principal, sessionCreatedAt: new Date(Date.now() - 6 * 60_000)}, {username: 'operator', password: PASSWORD}), ConflictException);
    await assert.rejects(passwords.setOwn({...magic.session.principal, authMethod: 'password'}, {username: 'operator', password: PASSWORD}), ConflictException);
    await passwords.setOwn(magic.session.principal, {username: 'operator', password: PASSWORD});
    const first = await auth.passwordLogin('operator', PASSWORD, 'address');
    const second = await auth.passwordLogin('operator', PASSWORD, 'address');
    await assert.rejects(passwords.setOwn(first.principal, {username: 'renamed', password: CHANGED_PASSWORD, currentPassword: 'wrong'}), UnauthorizedException);
    assert.equal((await auth.authenticate(request(second.token))).userId, CHAT.userId);
    await passwords.setOwn(first.principal, {username: 'renamed', password: CHANGED_PASSWORD, currentPassword: PASSWORD});
    await assert.rejects(auth.authenticate(request(second.token)), UnauthorizedException);
    await assert.rejects(auth.authenticate(request(magic.session.token)), UnauthorizedException);
    assert.equal((await auth.authenticate(request(first.token))).authMethod, 'password');
    await assert.rejects(auth.passwordLogin('operator', PASSWORD, 'address'), UnauthorizedException);
    assert.equal((await auth.passwordLogin('RENAMED', CHANGED_PASSWORD, 'address')).principal.userId, CHAT.userId);
});

void test('operator bootstrap requires an existing admin, enforces unique usernames and preserves independent magic links', async (t) => {
    const {database, auth, passwords} = await fixture();
    t.after(() => database.destroy());
    await assert.rejects(passwords.bootstrap({userId: 'absent', username: 'operator', password: PASSWORD}), ForbiddenException);
    await database.getRepository(UserEntity).save({userId: 'other', teamId: 'core', name: 'Other', role: 'admin'});
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: PASSWORD});
    await assert.rejects(passwords.bootstrap({userId: 'other', username: 'OPERATOR', password: PASSWORD}), ConflictException);
    const password = await auth.passwordLogin('operator', PASSWORD, 'address');
    assert.equal(password.principal.channel, null); assert.equal(password.principal.externalUserId, null); assert.equal(password.principal.destination, null);
    const link = new URL(await auth.issueLoginLink(CHAT));
    const token = new URLSearchParams(link.hash.slice(1)).get('token'); assert.ok(token);
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: CHANGED_PASSWORD});
    await assert.rejects(auth.authenticate(request(password.token)), UnauthorizedException);
    assert.equal((await auth.exchange(token)).principal.userId, CHAT.userId);
});

void test('password sessions reuse only verified bot identity and remain usable without an unlinked destination', async (t) => {
    const {database, auth, passwords} = await fixture();
    t.after(() => database.destroy());
    await passwords.bootstrap({userId: CHAT.userId, username: 'operator', password: PASSWORD});
    const password = await auth.passwordLogin('operator', PASSWORD, 'address');
    assert.equal(password.principal.destination, null);
    await auth.issueLoginLink(CHAT);
    assert.deepEqual((await auth.authenticate(request(password.token))).destination?.context, CHAT);
    await database.getRepository(UserIdentityEntity).delete({userId: CHAT.userId});
    assert.equal((await auth.authenticate(request(password.token))).destination, null);
    await database.getRepository(UserEntity).update({userId: CHAT.userId}, {active: false});
    await assert.rejects(auth.authenticate(request(password.token)), ForbiddenException);
    await assert.rejects(auth.passwordLogin('operator', PASSWORD, 'address'), UnauthorizedException);
});

void test('password migration upgrades existing magic sessions without changing their identity or destination', async (t) => {
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [PanelSessionEntity, PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelVerifiedBotContextEntity], synchronize: false}).initialize();
    t.after(() => database.destroy());
    const runner = database.createQueryRunner();
    await new AddPanelSessions1789000000000().up(runner);
    await runner.query('INSERT INTO panel_sessions (id, tokenHash, userId, destinationJson, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)', ['existing', 'hash', CHAT.userId, JSON.stringify(CHAT), '2026-01-01', '2026-12-01']);
    await new AddPanelPasswords1789000400000().up(runner);
    await new AddPanelPasswords1789000400000().up(runner);
    const row = await database.getRepository(PanelSessionEntity).findOneByOrFail({id: 'existing'});
    assert.equal(row.authMethod, 'magic_link'); assert.equal(row.passwordRevision, null); assert.equal(row.userId, CHAT.userId); assert.equal(row.destinationJson, JSON.stringify(CHAT));
});

void test('remote HTTP requires explicit opt-in and still enforces the exact origin', async (t) => {
    const url = 'http://sprout.example.local:3100/panel';
    const disabled = await fixture({panelPublicUrl: url});
    t.after(() => disabled.database.destroy());
    assert.throws(() => disabled.auth.publicUrl(), /requires HTTPS/u);
    const enabled = await fixture({panelPublicUrl: url, panelAllowHttp: true});
    t.after(() => enabled.database.destroy());
    assert.equal(enabled.auth.publicUrl().origin, 'http://sprout.example.local:3100');
    enabled.auth.assertSameOrigin(request('', {origin: 'http://sprout.example.local:3100'}));
    for (const origin of ['http://127.0.0.1:13100', 'http://sprout.example.local', 'https://sprout.example.local:3100', 'null']) {
        assert.throws(() => enabled.auth.assertSameOrigin(request('', {origin})), ForbiddenException);
    }
    assert.throws(() => enabled.auth.assertSameOrigin(request('')), ForbiddenException);
});

void test('all three active roles sign in and session authorization follows current DB role and team', async (t) => {
    const {database, auth, passwords} = await fixture();
    t.after(() => database.destroy());
    await database.getRepository(TeamEntity).insert({teamId: 'second', name: 'Second'});
    for (const role of ['admin', 'owner', 'user'] as const) {
        await database.getRepository(UserEntity).update({userId: CHAT.userId}, {role});
        const {session} = await login(auth);
        assert.equal(auth.sessionView(session.principal).user.role, role);
        await passwords.setOwn(session.principal, {username: 'member', password: PASSWORD, ...(role === 'admin' ? {} : {currentPassword: PASSWORD})});
        const passwordSession = await auth.passwordLogin('member', PASSWORD, 'local');
        assert.equal(passwordSession.principal.user.role, role);
        await database.getRepository(UserEntity).update({userId: CHAT.userId}, {teamId: 'second'});
        assert.equal((await auth.authenticate(request(session.token))).teamId, 'second');
    }
});
