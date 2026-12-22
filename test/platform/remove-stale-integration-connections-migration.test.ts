import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {FreshBaseline1786300000000} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {
    RemoveIntegrationConnectionTombstones1786475000000,
} from '../../src/platform/persistence/migrations/1786475000000-remove-integration-connection-tombstones';
import {
    RemoveStaleIntegrationConnections1786476000000,
} from '../../src/platform/persistence/migrations/1786476000000-remove-stale-integration-connections';

const NameRowSchema = z.object({name: z.string()}).passthrough();
const ConnectionRowSchema = z.object({id: z.string(), state: z.string()}).strict();

void test('stale connection migration deletes stale rows and removes the lifecycle state', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [
            FreshBaseline1786300000000,
            RemoveIntegrationConnectionTombstones1786475000000,
        ],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    try {
        await insertConnection(dataSource, 'enabled', 'enabled-ref', 'enabled-alias', 'enabled-request');
        await insertConnection(
            dataSource,
            'stale',
            'stale-ref',
            'stale-alias',
            'stale-request',
            'stale',
        );

        const migration = new RemoveStaleIntegrationConnections1786476000000();
        const queryRunner = dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            await migration.up(queryRunner);
            await migration.up(queryRunner);
        } finally {
            await queryRunner.release();
        }

        assert.deepEqual(
            z.array(ConnectionRowSchema).parse(await dataSource.query(
                'SELECT "id", "state" FROM "integration_connections" ORDER BY "id"',
            )),
            [{id: 'enabled', state: 'enabled'}],
        );
        await assert.rejects(
            insertConnection(dataSource, 'rejected', 'rejected-ref', 'rejected-alias', 'rejected-request', 'stale'),
            /CHECK constraint failed/u,
        );

        await insertConnection(dataSource, 'replacement', 'replacement-ref', 'stale-alias', 'replacement-request');
        await assert.rejects(
            dataSource.query(
                `UPDATE "integration_connections" SET "packageVersion" = '2.0.0' WHERE "id" = 'enabled'`,
            ),
            /integration connection package binding is immutable/u,
        );
        await dataSource.query(`DELETE FROM "integration_connections" WHERE "id" = 'replacement'`);

        assert.deepEqual(await sqliteNames(dataSource, 'index'), [
            'IDX_integration_connections_active_scope_provider',
            'UQ_integration_connections_ref',
            'UQ_integration_connections_scope_alias',
            'UQ_integration_connections_scope_idempotency',
        ]);
        assert.deepEqual(await sqliteNames(dataSource, 'trigger'), [
            'TRG_integration_connections_immutable_package_binding',
            'TRG_integration_connections_immutable_ref',
        ]);
    } finally {
        await dataSource.destroy();
    }
});

async function insertConnection(
    dataSource: DataSource,
    id: string,
    connectionRef: string,
    alias: string,
    idempotencyKey: string,
    state = 'enabled',
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "integration_connections" (
            "id", "connectionRef", "provider", "packageName", "packageVersion",
            "credentialSchemaVersion", "configRevision", "ownerKind", "ownerId",
            "normalizedAlias", "state", "stateChangedAt", "capabilitiesJson", "grantsJson",
            "credentialCiphertext", "configCiphertext", "idempotencyKey", "requestFingerprint"
        ) VALUES (?, ?, 'gitlab', '@sprout/scm', '1.0.0', 1, 'v1', 'user', 'user-1', ?, ?,
            CURRENT_TIMESTAMP, '[]', '{}', 'credential', 'config', ?, ?)
    `, [id, connectionRef, alias, state, idempotencyKey, `${id}-fingerprint`]);
}

async function sqliteNames(dataSource: DataSource, type: 'index' | 'trigger'): Promise<string[]> {
    return z.array(NameRowSchema).parse(await dataSource.query(
        `SELECT "name" FROM "sqlite_master"
         WHERE "type" = ? AND "tbl_name" = 'integration_connections'
            AND "name" NOT LIKE 'sqlite_autoindex_%'
         ORDER BY "name"`,
        [type],
    )).map(({name}) => name);
}
