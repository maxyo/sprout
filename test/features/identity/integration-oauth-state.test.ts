import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import type {Repository} from 'typeorm';
import {IntegrationOAuthStateEntity} from '../../../src/features/identity/auth/entities/integration-oauth-state.entity';
import {
    IntegrationOAuthStateRepository,
    type ConsumedOAuthState,
} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import {createAppConfig} from '../../helpers/config.helper';

void test('IntegrationOAuthStateRepository consumes a state only once across concurrent callbacks', async () => {
    await withStateRepository(async (stateStore) => {
        await stateStore.create('state-1', 'telegram:42', 'gitlab', {baseUrl: 'https://gitlab.test'});

        const results = await Promise.all([
            stateStore.consume('state-1'),
            stateStore.consume('state-1'),
        ]);

        const consumed = results.filter((result): result is ConsumedOAuthState => result !== null);
        assert.equal(consumed.length, 1);
        assert.deepEqual(consumed[0], {
            userId: 'telegram:42',
            provider: 'gitlab',
            integrationConfig: {baseUrl: 'https://gitlab.test'},
            target: null,
        });
    });
});

void test('IntegrationOAuthStateRepository ignores expired states', async () => {
    await withStateRepository(async (stateStore, rawRepo) => {
        await stateStore.create('expired-state', 'telegram:42', 'jira', {});
        const before = await rawRepo.findOneBy({state: 'expired-state'});
        assert.ok(before);
        await rawRepo.update({state: 'expired-state'}, {expiresAt: new Date(Date.now() - 1000)});

        const consumed = await stateStore.consume('expired-state');

        assert.equal(consumed, null);
    });
});

void test('IntegrationOAuthStateRepository rejects states with invalid HMAC signature', async () => {
    await withStateRepository(async (stateStore, rawRepo) => {
        await stateStore.create('tampered-state', 'telegram:42', 'google', {});
        const before = await rawRepo.findOneBy({state: 'tampered-state'});
        assert.ok(before);
        await rawRepo.update({state: 'tampered-state'}, {signature: '00bad-signature'});

        const consumed = await stateStore.consume('tampered-state');

        assert.equal(consumed, null);
    });
});

async function withStateRepository(
    run: (stateStore: IntegrationOAuthStateRepository, rawRepo: Repository<IntegrationOAuthStateEntity>) => Promise<void>,
): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-oauth-state-'));
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: path.join(tmpDir, 'state.sqlite'),
        entities: [IntegrationOAuthStateEntity],
        synchronize: true,
        migrationsRun: false,
    });
    await dataSource.initialize();

    try {
        const rawRepo = dataSource.getRepository(IntegrationOAuthStateEntity);
        await run(
            new IntegrationOAuthStateRepository(
                rawRepo,
                createAppConfig(),
            ),
            rawRepo,
        );
    } finally {
        await dataSource.destroy();
        fs.rmSync(tmpDir, {recursive: true, force: true});
    }
}

void test('OAuth state encrypts config and binds actor, target team and rotation version against tampering', async () => {
    await withStateRepository(async (stateStore, rawRepo) => {
        const target = {teamId: 'target-team', connectionAlias: 'primary', capabilities: [], grants: {allowedUserIds: ['runtime-user'], allowedWorkflowNames: []}};
        await stateStore.create('team-state', 'actual-admin', 'gitlab', {oauth: {clientSecret: 'client-secret-value'}}, target);
        const row = await rawRepo.findOneByOrFail({state: 'team-state'});
        assert.match(row.configJson, /^enc:v1:/u);
        assert.equal(row.configJson.includes('client-secret-value'), false);
        assert.equal((await stateStore.consume('team-state'))?.target?.teamId, 'target-team');
        await stateStore.create('tampered-target', 'actual-admin', 'gitlab', {}, target);
        await rawRepo.update({state: 'tampered-target'}, {targetJson: JSON.stringify({...target, teamId: 'another-team'})});
        assert.equal(await stateStore.consume('tampered-target'), null);
    });
});
