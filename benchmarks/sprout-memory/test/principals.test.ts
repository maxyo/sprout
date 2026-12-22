import assert from 'node:assert/strict';
import test from 'node:test';
import {mintPrincipal, mintPrincipals, normalizePrincipalSegment} from '../src/principals';

void test('minted principals follow the eval-prefixed naming contract', () => {
    const minted = mintPrincipal({
        runId: 'smoke-2026-09-02',
        caseId: 11,
        trial: 1,
        principal: {id: 'alice', team: 'team-alpha'},
    });
    assert.equal(minted.userId, 'eval:bench:smoke-2026-09-02:11:1:alice');
    assert.equal(minted.teamId, 'eval:team:bench:smoke-2026-09-02:11:1:team-alpha');
    assert.match(minted.userId, /^eval:/u);
    assert.match(minted.teamId, /^eval:/u);
});

void test('unsafe characters are folded to hyphens and case is normalized', () => {
    assert.equal(normalizePrincipalSegment('Team Alpha/Beta'), 'team-alpha-beta');
    const minted = mintPrincipal({
        runId: 'Smoke Run #3',
        caseId: 'case/One',
        trial: 2,
        principal: {id: 'Irina Petrova', team: 'Team Alpha'},
    });
    assert.equal(minted.userId, 'eval:bench:smoke-run-3:case-one:2:irina-petrova');
    assert.equal(minted.teamId, 'eval:team:bench:smoke-run-3:case-one:2:team-alpha');
});

void test('a fixture-declared userId replaces only the trailing user segment', () => {
    const minted = mintPrincipal({
        runId: 'run',
        caseId: 42,
        trial: 1,
        principal: {id: 'alice', team: 'team-alpha', userId: 'alice-external'},
    });
    assert.equal(minted.userId, 'eval:bench:run:42:1:alice-external');
    assert.equal(minted.teamId, 'eval:team:bench:run:42:1:team-alpha');
});

void test('minting preserves eval-only profile metadata and external identities', () => {
    const minted = mintPrincipal({
        runId: 'run',
        caseId: 42,
        trial: 1,
        principal: {
            id: 'alice',
            team: 'team-alpha',
            displayName: 'Alice Example',
            timezone: 'Europe/Nicosia',
            admin: true,
            identities: [{provider: 'slack', externalId: 'U012345'}],
        },
    });
    assert.equal(minted.displayName, 'Alice Example');
    assert.equal(minted.timezone, 'Europe/Nicosia');
    assert.equal(minted.admin, true);
    assert.deepEqual(minted.identities, [{provider: 'slack', externalId: 'U012345'}]);
});

void test('two trials of one case never share a team id', () => {
    const principals = [{id: 'alice', team: 'team-alpha'}, {id: 'bob', team: 'team-beta'}];
    const first = mintPrincipals({runId: 'run', caseId: 11, trial: 1, principals});
    const second = mintPrincipals({runId: 'run', caseId: 11, trial: 2, principals});
    const teams = new Set([
        ...[...first.values()].map((principal) => principal.teamId),
        ...[...second.values()].map((principal) => principal.teamId),
    ]);
    assert.equal(teams.size, 4);
    const users = new Set([
        ...[...first.values()].map((principal) => principal.userId),
        ...[...second.values()].map((principal) => principal.userId),
    ]);
    assert.equal(users.size, 4);
    assert.notEqual(first.get('alice')?.teamId, second.get('alice')?.teamId);
});

void test('a segment that normalizes to nothing is rejected', () => {
    assert.throws(() => normalizePrincipalSegment('   '), /normalizes to nothing/u);
    assert.throws(() => normalizePrincipalSegment('///'), /normalizes to nothing/u);
});
