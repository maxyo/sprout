import 'reflect-metadata';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {
    collectSproutPackageModuleContribution,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type DefinedSproutPackage,
    type SproutMutationToolContext,
} from '@sprout/sdk';
import {DataSource} from 'typeorm';
import {
    DatabaseCredentialSchema,
    DatabaseDriverSchema,
    DatabaseIntegrationConfigSchema,
    DatabaseSelectInputSchema,
    type DatabaseIntegrationConfig,
} from '../src/contracts';
import type {
    DatabaseDataSourceFactory} from '../src/integrations/database-data-source.factory';
import {
    createDatabaseDataSourceOptions
} from '../src/integrations/database-data-source.factory';
import {DatabaseDataSourceRegistry} from '../src/integrations/database-data-source.registry';
import {DatabaseReadService} from '../src/integrations/database-read.service';
import {SproutPackageModule} from '../src/main';

const PACKAGE_ROOT = path.resolve(__dirname, '..');

void test('database package exposes one integration and bounded read-only tools', async () => {
    const definition = await loadDefinition();
    assert.deepEqual(readSproutNestPackage(SproutPackageModule)?.metadata, {
        apiVersion: 1,
        name: '@sprout/database',
        version: '2.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        agents: {directory: 'agents'},
    });
    assert.deepEqual(
        readSproutPackageModuleDescriptorProviders(SproutPackageModule)
            .map(({name}) => name),
        [
            'DatabaseIntegrationProvider',
            'DatabaseToolGroup',
        ],
    );
    assert.deepEqual(definition.integrations.map(({id}) => id), ['database']);
    assert.deepEqual(definition.tools.map(({id}) => id), [
        'database_ping',
        'database_inspect_schema',
        'database_query',
    ]);
    assert.deepEqual(definition.requiredHostCapabilities, []);
    for (const descriptor of definition.tools) {
        assert.deepEqual(descriptor.integrationIds, ['database']);
        assert.equal(descriptor.effect, descriptor.id === 'database_query' ? 'mutation' : 'read');
        assert.equal(descriptor.idempotent, descriptor.id !== 'database_query');
        if (descriptor.id === 'database_query') {
            assert.equal(descriptor.approvalFloor, 'none');
            assert.equal(typeof descriptor.resolveApproval, 'function');
        }
        else assert.equal(descriptor.approvalFloor, undefined);
        assert.deepEqual(descriptor.surfaces, ['agent', 'workflow']);
    }
    const integration = definition.integrations[0];
    assert.ok(integration);
    assert.deepEqual({
        id: integration.id,
        label: integration.label,
        capabilities: integration.capabilities,
        configSecretFields: integration.configSecretFields,
        credentialSecretFields: integration.credentialSecretFields,
    }, {
        id: 'database',
        label: 'Database',
        capabilities: {usernamePassword: true},
        configSecretFields: ['host', 'port', 'database', 'schema'],
        credentialSecretFields: ['username', 'password'],
    });
});

void test('database connection config selects every supported server TypeORM driver', () => {
    assert.deepEqual(DatabaseDriverSchema.options, [
        'postgres',
        'cockroachdb',
        'mysql',
        'mariadb',
        'mssql',
        'oracle',
        'sap',
    ]);
    for (const driver of DatabaseDriverSchema.options) {
        const parsed = DatabaseIntegrationConfigSchema.parse({
            driver,
            host: 'db.internal.test',
            database: 'application',
        });
        assert.equal(parsed.driver, driver);
        assert.equal(parsed.poolSize, 5);
        assert.equal(parsed.maxRows, 100);
        assert.equal(parsed.queryTimeoutMs, 15_000);
    }
    assert.equal(DatabaseIntegrationConfigSchema.safeParse({
        driver: 'sqlite',
        host: 'db.internal.test',
        database: 'application',
    }).success, false);
    assert.equal(DatabaseIntegrationConfigSchema.safeParse({
        driver: 'postgres',
        host: 'postgres://user:password@db.internal.test',
        database: 'application',
    }).success, false);
    assert.equal(DatabaseSelectInputSchema.safeParse({
        table: 'users; DROP TABLE users',
    }).success, false);
});

void test('TypeORM options are isolated from Sprout persistence and never enable schema changes', () => {
    const credential = DatabaseCredentialSchema.parse({
        authType: 'username_password',
        username: 'sprout_reader',
        password: 'secret',
    });
    for (const driver of DatabaseDriverSchema.options) {
        const config = databaseConfig(driver);
        const options = createDatabaseDataSourceOptions(config, credential);
        assert.equal(options.type, driver);
        assert.equal(options.synchronize, false);
        assert.equal(options.dropSchema, false);
        assert.equal(options.migrationsRun, false);
        assert.deepEqual(options.entities, []);
        assert.deepEqual(options.migrations, []);
    }
    const mysql = createDatabaseDataSourceOptions(databaseConfig('mysql'), credential);
    assert.equal(mysql.type, 'mysql');
    assert.equal(mysql.multipleStatements, false);
    assert.equal(mysql.connectorPackage, 'mysql2');
    const cockroach = createDatabaseDataSourceOptions(
        databaseConfig('cockroachdb'),
        credential,
    );
    assert.equal(cockroach.type, 'cockroachdb');
    assert.equal(cockroach.timeTravelQueries, false);
});

void test('structured selects parameterize filters, enforce bounds, and inspect schema', async () => {
    const source = await sqliteSource();
    try {
        await source.query(
            'CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, active INTEGER)',
        );
        await source.query(
            'INSERT INTO people(name, active) VALUES (?, ?), (?, ?), (?, ?)',
            ['Alice', 1, 'Bob', 0, 'Alicia', 1],
        );
        const reader = new DatabaseReadService();
        const config = DatabaseIntegrationConfigSchema.parse({
            ...databaseConfig('postgres'),
            maxRows: 1,
            maxResultBytes: 32_768,
            maxCellBytes: 1_024,
        });
        const selected = await reader.select(source, config, {
            table: 'people',
            columns: ['id', 'name'],
            filters: [{column: 'name', operator: 'like', value: 'Ali%'}],
            orderBy: [{column: 'id', direction: 'asc'}],
        }, new AbortController().signal);
        assert.deepEqual(selected, {
            driver: 'postgres',
            rows: [{id: 1, name: 'Alice'}],
            truncated: true,
        });

        const schema = await reader.inspectSchema(
            source,
            config,
            {tables: ['people']},
            new AbortController().signal,
        );
        assert.equal(schema.tables.length, 1);
        assert.equal(schema.tables[0]?.name, 'people');
        assert.deepEqual(
            schema.tables[0]?.columns.map(({name}) => name),
            ['id', 'name', 'active'],
        );
        assert.equal(await source.query('SELECT COUNT(*) AS count FROM people')
            .then((rows: unknown) => readCount(rows)), 3);
    } finally {
        await source.destroy();
    }
});

void test('connection registry reuses an exact connection and rotates on secret changes', async () => {
    let created = 0;
    const sources: DataSource[] = [];
    const factory = {
        create: async () => {
            created += 1;
            const source = new DataSource({
                type: 'better-sqlite3',
                database: ':memory:',
                entities: [],
                synchronize: false,
            });
            sources.push(source);
            return source;
        },
    } as DatabaseDataSourceFactory;
    const registry = new DatabaseDataSourceRegistry(factory);
    const first = databaseContext('secret-one');
    const one = await registry.resolve(first);
    const same = await registry.resolve(first);
    const rotated = await registry.resolve(databaseContext('secret-two'));
    assert.equal(one.source, same.source);
    assert.notEqual(one.source, rotated.source);
    assert.equal(created, 2);
    await registry.onModuleDestroy();
    assert.equal(sources.every((source) => !source.isInitialized), true);
});

void test('database package declares TypeORM and optional server drivers as peers', () => {
    const packageJson = JSON.parse(
        readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as Record<string, unknown>;
    const peers = packageJson.peerDependencies as Record<string, unknown>;
    assert.equal(peers.typeorm, '^0.3.28');
    assert.deepEqual(
        ['@sap/hana-client', 'mssql', 'mysql2', 'oracledb', 'pg']
            .filter((name) => typeof peers[name] === 'string'),
        ['@sap/hana-client', 'mssql', 'mysql2', 'oracledb', 'pg'],
    );
});

let packageModule: TestingModule | undefined;
let packageDefinition: DefinedSproutPackage | undefined;

async function loadDefinition(): Promise<DefinedSproutPackage> {
    if (packageDefinition !== undefined) return packageDefinition;
    packageModule = await Test.createTestingModule({imports: [SproutPackageModule]}).compile();
    await packageModule.init();
    const activeModule = packageModule;
    const providers = readSproutPackageModuleDescriptorProviders(SproutPackageModule)
        .map((provider) => activeModule.get<object>(provider, {strict: false}));
    packageDefinition = collectSproutPackageModuleContribution(
        SproutPackageModule,
        providers,
    ).contribution;
    return packageDefinition;
}

after(async () => {
    await packageModule?.close();
});

function databaseConfig(
    driver: DatabaseIntegrationConfig['driver'],
): DatabaseIntegrationConfig {
    return DatabaseIntegrationConfigSchema.parse({
        driver,
        host: 'db.internal.test',
        database: 'application',
        schema: 'public',
        ssl: true,
    });
}

async function sqliteSource(): Promise<DataSource> {
    const source = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [],
        synchronize: false,
    });
    return await source.initialize();
}

function databaseContext(password: string): SproutMutationToolContext {
    const config = databaseConfig('postgres');
    const integration = {
        provider: 'database',
        config,
        credential: {
            authType: 'username_password' as const,
            username: 'sprout_reader',
            password,
        },
        connection: {
            ref: 'database-main',
            packageName: '@sprout/database',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'test',
        },
    };
    return {
        signal: new AbortController().signal,
        host: {invoke: async () => undefined},
        package: {
            name: '@sprout/database',
            version: '1.0.0',
            configRevision: 'test',
        },
        integration,
        origin: {
            kind: 'workflow',
            runId: '11111111-1111-4111-8111-111111111111',
            stepId: 'database-select',
            workflow: {
                name: 'database-read',
                catalogSnapshotId: '22222222-2222-4222-8222-222222222222',
                stepAttemptId: '1',
                runStartedAt: '2026-08-10T00:00:00.000Z',
            },
        },
        caller: {},
        integrations: new Map([
            ['database', {id: 'database', invocation: integration}],
        ]),
        packageSnapshot: {
            name: '@sprout/database',
            version: '1.0.0',
            artifactDigest: `sha256:${'0'.repeat(64)}`,
            configRevision: 'test',
        },
        action: {
            idempotencyKey: 'test-idempotency-key',
            actionSetId: 'test-action-set',
            actionId: 'database_select',
            approvalLevel: 'none',
        },
    };
}

function readCount(value: unknown): number {
    assert.ok(Array.isArray(value));
    const first: unknown = value[0];
    assert.ok(typeof first === 'object' && first !== null && !Array.isArray(first));
    const count = (first as Record<string, unknown>).count;
    if (typeof count !== 'number') throw new TypeError('Expected numeric row count.');
    return count;
}
