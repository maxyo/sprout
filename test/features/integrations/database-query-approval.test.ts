import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutToolContext} from '@sprout/sdk/package';
import {DatabaseIntegrationConfigSchema} from '../../../packages/database/src/contracts';
import {
    isReadOnlyPostgresQuery,
    resolveDatabaseQueryApproval,
} from '../../../packages/database/src/integrations/database-query-approval';

const reads = [
    'SELECT id FROM accounts WHERE id = $1',
    "/* DELETE FROM x; */ SELECT 'UPDATE accounts SET x = 1; SELECT 2' AS sql",
    'SELECT $$DELETE FROM x;$$, "update" FROM accounts',
    'WITH x AS (SELECT 1 AS id), y AS (SELECT id FROM x) SELECT * FROM y',
    'WITH RECURSIVE x AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM x WHERE n < 3) SELECT * FROM x',
    'VALUES (1), (2)',
    'TABLE accounts',
    'SELECT 1 UNION ALL SELECT 2',
    'SELECT count(*), max(id) FROM accounts',
    'SELECT pg_catalog.count(*), coalesce(max(id), 0) FROM accounts',
    "SELECT date_trunc('day', created_at), jsonb_agg(id) FROM accounts GROUP BY 1",
    'SELECT row_number() OVER (ORDER BY id), lower(label) FROM accounts',
    'SELECT current_setting(\'transaction_read_only\')',
    'SHOW search_path',
    'EXPLAIN SELECT * FROM accounts',
    'EXPLAIN (ANALYZE false) DELETE FROM accounts',
    'EXPLAIN ANALYZE SELECT count(*) FROM accounts',
];
const mutations = [
    'INSERT INTO accounts VALUES (1)',
    'UPDATE accounts SET id = 2 RETURNING id',
    'DELETE FROM accounts',
    'CREATE TABLE accounts (id int)',
    'TRUNCATE accounts',
    'WITH changed AS (DELETE FROM accounts RETURNING *) SELECT * FROM changed',
    'WITH changed AS (INSERT INTO accounts VALUES (1) RETURNING *) SELECT * FROM changed',
    'SELECT * INTO archived FROM accounts',
    'SELECT * FROM accounts FOR UPDATE',
    'WITH locked AS (SELECT * FROM accounts FOR SHARE) SELECT * FROM locked',
    'EXPLAIN ANALYZE DELETE FROM accounts',
    'EXPLAIN (ANALYZE true) WITH x AS (DELETE FROM accounts RETURNING *) SELECT * FROM x',
    'SELECT nextval(\'seq\')',
    'SELECT pg_catalog.setval(\'seq\', 2)',
    'SELECT set_config(\'transaction_read_only\', \'off\', false)',
    'SELECT pg_advisory_lock(1)',
    "SELECT dblink_exec('remote', 'DELETE FROM accounts')",
    "SELECT * FROM dblink('remote', 'DELETE FROM accounts RETURNING id') AS x(id int)",
    "EXPLAIN ANALYZE SELECT * FROM dblink('remote', 'INSERT INTO accounts VALUES (1) RETURNING id') AS x(id int)",
    "SELECT pg_file_write('/tmp/file', 'value', false)",
    'SELECT custom_side_effect()',
    'SELECT public.custom_side_effect()',
    'SELECT public.count(*) FROM accounts',
    "SELECT pg_notify('channel', 'value')",
    'SELECT 1; DELETE FROM accounts',
    'SELECT 1; SELECT 2',
    'BEGIN',
    'COMMIT',
    'SET transaction_read_only = off',
    'CALL update_accounts()',
    'COPY accounts TO PROGRAM \'anything\'',
    'not valid SQL',
    '',
];

void test('database SQL approval uses PostgreSQL structure, including CTE writes and locking reads', async () => {
    for (const sql of reads) assert.equal(await isReadOnlyPostgresQuery(sql), true, sql);
    for (const sql of mutations) assert.equal(await isReadOnlyPostgresQuery(sql), false, sql);
});

void test('database approval defaults to critical and normal distinguishes read-only SQL from other statements', async () => {
    assert.equal(DatabaseIntegrationConfigSchema.parse({driver: 'postgres', host: 'db', database: 'test'}).approvesMode, 'critical');
    assert.equal(DatabaseIntegrationConfigSchema.safeParse({driver: 'postgres', host: 'db', database: 'test', approvesMode: 'none'}).success, false);
    for (const sql of [...reads, ...mutations.filter(sql => sql.length > 0)]) {
        assert.equal(await resolveDatabaseQueryApproval({sql}, context()), 'critical', sql);
        assert.equal(await resolveDatabaseQueryApproval({sql}, context('critical')), 'critical', sql);
    }
    for (const sql of reads) assert.equal(await resolveDatabaseQueryApproval({sql}, context('normal')), 'none', sql);
    for (const sql of mutations.filter(sql => sql.length > 0)) {
        assert.equal(await resolveDatabaseQueryApproval({sql}, context('normal')), 'normal', sql);
    }
    await assert.rejects(resolveDatabaseQueryApproval({sql: 'SELECT 1', approvesMode: 'normal'}, context()));
    await assert.rejects(resolveDatabaseQueryApproval({sql: 'SELECT 1'}, {...context(), integration: undefined}));
});

function context(approvesMode?: 'critical' | 'normal'): SproutToolContext {
    const integration = {
        provider: 'database',
        config: {driver: 'postgres', host: 'db', database: 'test', ...(approvesMode === undefined ? {} : {approvesMode})},
        credential: {authType: 'username_password', username: 'test', password: 'fixture'},
        connection: {ref: 'database-test', packageName: '@sprout/database', packageVersion: '2.0.0', credentialSchemaVersion: 1, configRevision: 'test'},
    };
    return {
        signal: new AbortController().signal,
        host: {invoke: async () => undefined},
        package: {name: '@sprout/database', version: '2.0.0', configRevision: 'test'},
        integration,
        integrations: new Map([['database', {id: 'database', invocation: integration}]]),
        caller: {},
        origin: {kind: 'agent', agentName: 'database-master'},
        packageSnapshot: {name: '@sprout/database', version: '2.0.0', artifactDigest: `sha256:${'0'.repeat(64)}`, configRevision: 'test'},
    };
}
