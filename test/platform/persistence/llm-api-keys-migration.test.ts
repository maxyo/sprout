import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {LlmCredentialEntity} from '../../../src/features/identity/auth/entities/llm-credential.entity';
import {LlmCredentialRepository} from '../../../src/features/identity/auth/llm-credential.repository';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {FreshBaseline1786300000000} from '../../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {LlmApiKeys1789608000000} from '../../../src/platform/persistence/migrations/1789608000000-llm-api-keys';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {createAppConfig} from '../../helpers/config.helper';

const ColumnsSchema = z.array(z.looseObject({name: z.string()}));

void test('upgrade removes stored login tokens and resets the sharing consent', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [FreshBaseline1786300000000],
        migrationsRun: true,
        synchronize: false,
    }).initialize();
    t.after(() => dataSource.destroy());
    await dataSource.query(`INSERT INTO "teams" ("teamId", "name") VALUES ('core', 'Core')`);
    await dataSource.query(
        `INSERT INTO "users" ("userId", "teamId", "shareLlmSubscription", "useTeamLlmQuota")
         VALUES ('sharer', 'core', 1, 0), ('consumer', 'core', 0, 1)`,
    );
    await dataSource.query(
        `INSERT INTO "oauth_credentials" ("provider", "userId", "accessToken", "refreshToken", "expiresAt")
         VALUES ('anthropic', 'sharer', 'enc:v1:access', 'enc:v1:refresh', '2030-01-01 00:00:00.000')`,
    );

    const runner = dataSource.createQueryRunner();
    t.after(() => runner.release());
    await new LlmApiKeys1789608000000().up(runner);

    assert.deepEqual(await runner.query('SELECT * FROM "oauth_credentials"'), []);
    assert.deepEqual(await columns(dataSource, 'oauth_credentials'), [
        'provider', 'userId', 'accessToken', 'createdAt', 'updatedAt',
    ]);
    assert.deepEqual(
        await runner.query('SELECT "userId", "shareLlmApiKey", "useTeamLlmQuota" FROM "users" ORDER BY "userId"'),
        [
            {userId: 'consumer', shareLlmApiKey: 0, useTeamLlmQuota: 1},
            {userId: 'sharer', shareLlmApiKey: 0, useTeamLlmQuota: 0},
        ],
    );

    await new LlmApiKeys1789608000000().down(runner);
    assert.deepEqual(new Set(await columns(dataSource, 'oauth_credentials')), new Set([
        'provider', 'userId', 'accessToken', 'refreshToken', 'idToken', 'expiresAt', 'createdAt', 'updatedAt',
    ]));
    assert.ok((await columns(dataSource, 'users')).includes('shareLlmSubscription'));
});

void test('the fully migrated schema stores and replaces an encrypted API key', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()],
        migrationsRun: true,
        synchronize: false,
    }).initialize();
    t.after(() => dataSource.destroy());
    const credentials = new LlmCredentialRepository(
        dataSource.getRepository(LlmCredentialEntity),
        new TokenCipherService(createAppConfig()),
    );

    await credentials.saveCredential('openai', 'sk-first', 'user-1');
    await credentials.saveCredential('openai', 'sk-second', 'user-1');

    assert.equal((await credentials.findCredential('openai', 'user-1'))?.accessToken, 'sk-second');
    const [row] = await dataSource.query('SELECT "accessToken" FROM "oauth_credentials"');
    assert.match(row.accessToken, /^enc:v1:/u);
});

async function columns(dataSource: DataSource, table: string): Promise<string[]> {
    return ColumnsSchema.parse(await dataSource.query(`PRAGMA table_info("${table}")`)).map(({name}) => name);
}
