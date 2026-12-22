import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    DeclaredIntegrationConnectionsService,
} from '../../../src/features/integrations/core/declared-integration-connections.service';
import {
    declaredConnectionRef,
    isDeclaredConnectionRef,
    parseDeclaredIntegrationConnections,
} from '../../../src/features/integrations/core/declared-integration-connections.schema';

const GITLAB = {
    provider: 'gitlab',
    alias: 'Primary',
    scope: {kind: 'team' as const, id: 'team-1'},
    config: {baseUrl: 'https://gitlab.example.test'},
    credential: {authType: 'pat_bearer', accessToken: 'declared-token'},
};

void test('config-declared connections are no longer served at runtime', () => {
    const declared = new DeclaredIntegrationConnectionsService();
    const ref = declaredConnectionRef(GITLAB);

    assert.equal(isDeclaredConnectionRef(ref), true);
    assert.equal(declared.findByRef(ref), null);
    assert.deepEqual(declared.listActive(GITLAB.scope, 'gitlab'), []);
    assert.deepEqual(declared.listActiveForOwner(GITLAB.scope), []);
});

void test('a parsed legacy declared connection carries the credential alongside its config', () => {
    const [entry] = parseDeclaredIntegrationConnections(JSON.stringify([GITLAB]));

    assert.equal(entry?.config.baseUrl, 'https://gitlab.example.test');
    assert.equal(entry?.credential.accessToken, 'declared-token');
    assert.deepEqual(entry?.capabilities, []);
    assert.deepEqual(entry?.grants, {allowedUserIds: [], allowedWorkflowNames: []});
});

void test('declared connection refs are case-insensitive on the alias and unique per scope', () => {
    assert.equal(
        declaredConnectionRef({...GITLAB, alias: 'PRIMARY'}),
        declaredConnectionRef({...GITLAB, alias: 'primary'}),
    );
    assert.throws(
        () => parseDeclaredIntegrationConnections(JSON.stringify([
            GITLAB,
            {...GITLAB, alias: 'primary'},
        ])),
        /is not unique/u,
    );
});

void test('declared connections reject malformed configuration instead of loading partially', () => {
    assert.throws(
        () => parseDeclaredIntegrationConnections('not json'),
        /must be valid JSON/u,
    );
    assert.throws(
        () => parseDeclaredIntegrationConnections(JSON.stringify([
            {...GITLAB, scope: {kind: 'group', id: 'x'}},
        ])),
        /is invalid/u,
    );
});
