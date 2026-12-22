import 'reflect-metadata';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {DatabaseCredentialSchema, DatabaseIntegrationConfigSchema} from '../src/contracts';
import {createDatabaseDataSourceOptions} from '../src/integrations/database-data-source.factory';
import {DatabaseReadService} from '../src/integrations/database-read.service';

const credential = DatabaseCredentialSchema.parse({
    authType: 'username_password', username: 'postgres', password: 'sprout-test-password',
});

void test('the application can load its PostgreSQL runtime driver', () => {
    const config = DatabaseIntegrationConfigSchema.parse({driver: 'postgres', host: '127.0.0.1', database: 'sprout_test'});
    const source = new DataSource(createDatabaseDataSourceOptions(config, credential));
    assert.equal(source.options.synchronize, false);
    assert.equal(source.options.migrationsRun, false);
});

void test('PostgreSQL adapter pings, inspects schema and bounds parameterized reads', {
    skip: process.env.SPROUT_TEST_POSTGRES_PORT === undefined,
}, async () => {
    const config = DatabaseIntegrationConfigSchema.parse({
        driver: 'postgres', host: '127.0.0.1', port: Number(process.env.SPROUT_TEST_POSTGRES_PORT),
        database: 'sprout_test', schema: 'public', maxRows: 2,
    });
    const source = new DataSource(createDatabaseDataSourceOptions(config, credential));
    const table = `sprout_probe_${randomUUID().replace(/-/gu, '')}`;
    const reader = new DatabaseReadService();
    const signal = AbortSignal.timeout(30_000);
    await source.initialize();
    try {
        await source.query(`CREATE TABLE "${table}" (id integer PRIMARY KEY, label text NOT NULL)`);
        const literal = "x' OR 1=1 --";
        await source.query(`INSERT INTO "${table}" VALUES (1, $1), (2, 'second'), (3, 'third')`, [literal]);
        assert.equal((await reader.ping(source, config, signal)).status, 'connected');
        const schema = await reader.inspectSchema(source, config, {tables: [table]}, signal);
        assert.equal(schema.tables.length, 1);
        assert.ok(schema.tables[0].columns.some(column => column.name === 'id' && column.primary));
        const bounded = await reader.select(source, config, {table, columns: ['id', 'label'], orderBy: [{column: 'id'}], limit: 50}, signal);
        assert.deepEqual(bounded.rows.map(row => row.id), [1, 2]);
        assert.equal(bounded.truncated, true);
        const filtered = await reader.select(source, config, {table, columns: ['id'], filters: [{column: 'label', operator: 'eq', value: literal}]}, signal);
        assert.deepEqual(filtered.rows, [{id: 1}]);
        assert.equal(filtered.truncated, false);
    } finally {
        await source.query(`DROP TABLE IF EXISTS "${table}"`);
        await source.destroy();
    }
});

void test('arbitrary PostgreSQL statements support DDL, parameters, writes and bounded results', {
    skip: process.env.SPROUT_TEST_POSTGRES_PORT === undefined,
}, async () => {
    const {DatabaseQueryService} = await import('../src/integrations/database-query.service');
    const config = DatabaseIntegrationConfigSchema.parse({
        driver: 'postgres', host: '127.0.0.1', port: Number(process.env.SPROUT_TEST_POSTGRES_PORT),
        database: 'sprout_test', maxRows: 2, queryTimeoutMs: 1_000,
    });
    const source = await new DataSource(createDatabaseDataSourceOptions(config, credential)).initialize();
    const service = new DatabaseQueryService();
    const table = `sprout_query_${randomUUID().replace(/-/gu, '')}`;
    const query = (sql: string, parameters: (string | number | null)[] = []) =>
        service.query(source, config, {sql, parameters}, new AbortController().signal);
    try {
        assert.equal((await query(`CREATE TABLE "${table}" (id int PRIMARY KEY, label text)`)).command, 'CREATE');
        const literal = "x'; DROP TABLE users; --";
        const inserted = await query(`INSERT INTO "${table}" VALUES (1, $1), (2, 'b'), (3, 'c') RETURNING id`, [literal]);
        assert.equal(inserted.rowCount, 3);
        assert.deepEqual(inserted.rows, [{id: 1}, {id: 2}]);
        assert.equal(inserted.truncated, true);
        assert.deepEqual((await query(`SELECT id FROM "${table}" WHERE label = $1`, [literal])).rows, [{id: 1}]);
        assert.equal((await query(`UPDATE "${table}" SET label = $1 WHERE id = $2`, ['updated', 2])).rowCount, 1);
        assert.equal((await query(`DELETE FROM "${table}" WHERE id = $1`, [3])).rowCount, 1);
        assert.ok((await query('SELECT table_name FROM information_schema.tables WHERE table_name = $1', [table])).rows.length);
        await assert.rejects(query(`INSERT INTO "${table}" VALUES (4, 'x'); INSERT INTO "${table}" VALUES (5, 'y')`), /SQLSTATE 42601/u);
        assert.deepEqual((await query(`SELECT count(*)::int AS count FROM "${table}"`)).rows, [{count: 2}]);
        await assert.rejects(query(`INSERT INTO "${table}" VALUES (1, 'duplicate')`), /SQLSTATE 23505/u);
        const cancelled = new AbortController();
        cancelled.abort();
        await assert.rejects(service.query(source, config, {sql: `DELETE FROM "${table}"`}, cancelled.signal), /before dispatch/u);
        await assert.rejects(query('SELECT pg_sleep(3)'), /SQLSTATE 57014|outcome may be unknown/u);
        assert.deepEqual((await query(`SELECT count(*)::int AS count FROM "${table}"`)).rows, [{count: 2}]);
    } finally {
        await source.query(`DROP TABLE IF EXISTS "${table}"`);
        await source.destroy();
    }
});

void test('schema inspection discovers application schemas, respects bounds and supports explicit schema without approval', {
    skip: process.env.SPROUT_TEST_POSTGRES_PORT === undefined,
}, async () => {
    const config = DatabaseIntegrationConfigSchema.parse({driver: 'postgres', host: '127.0.0.1', port: Number(process.env.SPROUT_TEST_POSTGRES_PORT), database: 'sprout_test'});
    const source = await new DataSource(createDatabaseDataSourceOptions(config, credential)).initialize();
    const schema = `sprout_schema_${randomUUID().replace(/-/gu, '')}`;
    const reader = new DatabaseReadService();
    const signal = AbortSignal.timeout(30_000);
    try {
        await source.query(`CREATE SCHEMA "${schema}"`);
        await source.query(`CREATE TABLE "${schema}".sample (id serial PRIMARY KEY, email text UNIQUE, a int, b int, UNIQUE(a, b))`);
        await source.query(`CREATE TABLE "${schema}".second (id int)`);
        const discovered = await reader.inspectSchema(source, config, {}, signal);
        assert.ok(discovered.tables.some(table => table.schema === schema));
        assert.ok(discovered.tables.every(table => table.schema !== 'information_schema' && table.schema !== 'pg_catalog'));
        const exact = await reader.inspectSchema(source, config, {schema, tables: ['sample']}, signal);
        assert.equal(exact.tables.length, 1);
        assert.ok(exact.tables[0].columns.find(column => column.name === 'id')?.generated);
        assert.ok(exact.tables[0].columns.find(column => column.name === 'email')?.unique);
        assert.equal(exact.tables[0].columns.find(column => column.name === 'a')?.unique, false);
        const bounded = await reader.inspectSchema(source, {...config, maxSchemaTables: 1, maxSchemaColumnsPerTable: 1}, {schema}, signal);
        assert.equal(bounded.tables.length, 1);
        assert.equal(bounded.truncated, true);
        assert.equal(bounded.tables[0].columns.length, 1);
        assert.equal(bounded.tables[0].columnsTruncated, true);
        const next = await reader.inspectSchema(source, {...config, maxSchemaTables: 1}, {schema, offset: 1}, signal);
        assert.equal(next.tables[0].name, 'second');
        assert.equal(next.truncated, false);
        const nextColumn = await reader.inspectSchema(source, {...config, maxSchemaColumnsPerTable: 1}, {schema, tables: ['sample'], columnOffset: 1}, signal);
        assert.equal(nextColumn.tables[0].columns[0].name, 'email');
    } finally {
        await source.query(`DROP SCHEMA "${schema}" CASCADE`);
        await source.destroy();
    }
});

void test('normal reads run in an isolated read-only transaction and cannot write through a view', {
    skip: process.env.SPROUT_TEST_POSTGRES_PORT === undefined,
}, async () => {
    const {DatabaseQueryService} = await import('../src/integrations/database-query.service');
    const config = DatabaseIntegrationConfigSchema.parse({
        driver: 'postgres', host: '127.0.0.1', port: Number(process.env.SPROUT_TEST_POSTGRES_PORT),
        database: 'sprout_test', approvesMode: 'normal', poolSize: 1,
    });
    const source = await new DataSource(createDatabaseDataSourceOptions(config, credential)).initialize();
    const service = new DatabaseQueryService();
    const suffix = randomUUID().replace(/-/gu, '');
    const table = `sprout_read_${suffix}`;
    const func = `sprout_write_${suffix}`;
    const view = `sprout_view_${suffix}`;
    const query = (sql: string) => service.query(source, config, {sql}, AbortSignal.timeout(15_000));
    try {
        await source.query(`CREATE TABLE "${table}" (id int)`);
        await source.query(`CREATE FUNCTION "${func}"() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN INSERT INTO "${table}" VALUES (1); RETURN 1; END $$`);
        await source.query(`CREATE VIEW "${view}" AS SELECT "${func}"() AS value`);
        assert.deepEqual((await query("SELECT current_setting('transaction_read_only') AS value")).rows, [{value: 'on'}]);
        await assert.rejects(query(`SELECT * FROM "${view}"`), /SQLSTATE 25006/u);
        assert.deepEqual((await query(`SELECT count(*)::int AS count FROM "${table}"`)).rows, [{count: 0}]);
        assert.equal((await query(`INSERT INTO "${table}" VALUES (2)`)).rowCount, 1);
        assert.deepEqual((await query(`WITH x AS (SELECT id FROM "${table}") SELECT * FROM x`)).rows, [{id: 2}]);
        assert.deepEqual(await source.query("SELECT current_setting('transaction_read_only') AS value"), [{value: 'off'}]);
        const critical = await service.query(source, {...config, approvesMode: 'critical'}, {sql: `SELECT "${func}"()`}, AbortSignal.timeout(15_000));
        assert.equal(critical.rowCount, 1);
        assert.deepEqual((await query(`SELECT count(*)::int AS count FROM "${table}"`)).rows, [{count: 2}]);
        for (let index = 0; index < 12; index++) await query('SELECT 1');
        assert.deepEqual(await source.query('SELECT count(*)::int AS count FROM pg_prepared_statements'), [{count: 0}]);
    } finally {
        await source.query(`DROP VIEW IF EXISTS "${view}"`);
        await source.query(`DROP FUNCTION IF EXISTS "${func}"()`);
        await source.query(`DROP TABLE IF EXISTS "${table}"`);
        await source.destroy();
    }
});
