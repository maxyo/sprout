import {type MigrationInterface, type QueryRunner} from 'typeorm';

export class RemoveStaleIntegrationConnections1786476000000 implements MigrationInterface {
    name = 'RemoveStaleIntegrationConnections1786476000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        const rows = await queryRunner.query(
            `SELECT "sql" FROM "sqlite_master"
             WHERE "type" = 'table' AND "name" = 'integration_connections'`,
        ) as Array<{sql: string | null}>;
        if (!rows[0]?.sql?.includes("'stale'")) return;

        await queryRunner.query('DROP TRIGGER IF EXISTS "TRG_integration_connections_immutable_ref"');
        await queryRunner.query(
            'DROP TRIGGER IF EXISTS "TRG_integration_connections_immutable_package_binding"',
        );
        await queryRunner.query(`DELETE FROM "integration_connections" WHERE "state" = 'stale'`);

        for (const name of CONNECTION_INDEXES) {
            await queryRunner.query(`DROP INDEX IF EXISTS "${name}"`);
        }
        await queryRunner.query('ALTER TABLE "integration_connections" RENAME TO "integration_connections_old"');
        await queryRunner.query(CONNECTIONS_TABLE_DDL);
        await queryRunner.query(`
            INSERT INTO "integration_connections" (
                "id", "connectionRef", "provider", "packageName", "packageVersion",
                "credentialSchemaVersion", "configRevision", "ownerKind", "ownerId",
                "normalizedAlias", "state", "stateChangedAt", "capabilitiesJson", "grantsJson",
                "credentialCiphertext", "configCiphertext", "idempotencyKey", "requestFingerprint",
                "createdAt", "updatedAt"
            ) SELECT
                "id", "connectionRef", "provider", "packageName", "packageVersion",
                "credentialSchemaVersion", "configRevision", "ownerKind", "ownerId",
                "normalizedAlias", "state", "stateChangedAt", "capabilitiesJson", "grantsJson",
                "credentialCiphertext", "configCiphertext", "idempotencyKey", "requestFingerprint",
                "createdAt", "updatedAt"
            FROM "integration_connections_old"
        `);
        await queryRunner.query('DROP TABLE "integration_connections_old"');

        for (const statement of CONNECTIONS_INDEX_DDL) await queryRunner.query(statement);
        for (const statement of CONNECTIONS_TRIGGER_DDL) await queryRunner.query(statement);
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('RemoveStaleIntegrationConnections1786476000000 is irreversible.'),
        );
    }
}

const CONNECTIONS_TABLE_DDL = `CREATE TABLE "integration_connections" (
    "id" varchar PRIMARY KEY NOT NULL, "connectionRef" varchar NOT NULL, "provider" varchar NOT NULL,
    "packageName" varchar NOT NULL, "packageVersion" varchar NOT NULL,
    "credentialSchemaVersion" integer NOT NULL, "configRevision" varchar NOT NULL,
    "ownerKind" varchar NOT NULL, "ownerId" varchar NOT NULL, "normalizedAlias" varchar NOT NULL,
    "state" varchar NOT NULL, "stateChangedAt" datetime NOT NULL,
    "capabilitiesJson" text NOT NULL, "grantsJson" text NOT NULL, "credentialCiphertext" text NOT NULL,
    "configCiphertext" text NOT NULL, "idempotencyKey" varchar NOT NULL, "requestFingerprint" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("ownerKind" IN ('user', 'team')),
    CHECK ("state" IN ('enabled', 'disabled', 'unavailable'))
)`;

const CONNECTION_INDEXES = [
    'UQ_integration_connections_ref',
    'UQ_integration_connections_scope_alias',
    'UQ_integration_connections_scope_idempotency',
    'IDX_integration_connections_active_scope_provider',
] as const;

const CONNECTIONS_INDEX_DDL = [
    'CREATE UNIQUE INDEX "UQ_integration_connections_ref" '
    + 'ON "integration_connections" ("connectionRef")',
    'CREATE UNIQUE INDEX "UQ_integration_connections_scope_alias" '
    + 'ON "integration_connections" ("ownerKind", "ownerId", "provider", "normalizedAlias")',
    'CREATE UNIQUE INDEX "UQ_integration_connections_scope_idempotency" '
    + 'ON "integration_connections" ("ownerKind", "ownerId", "provider", "idempotencyKey")',
    'CREATE INDEX "IDX_integration_connections_active_scope_provider" '
    + 'ON "integration_connections" ("ownerKind", "ownerId", "provider")',
] as const;

const CONNECTIONS_TRIGGER_DDL = [
    `CREATE TRIGGER "TRG_integration_connections_immutable_ref"
BEFORE UPDATE OF "connectionRef" ON "integration_connections"
WHEN NEW."connectionRef" <> OLD."connectionRef"
BEGIN SELECT RAISE(ABORT, 'integration connection ref is immutable'); END`,
    `CREATE TRIGGER "TRG_integration_connections_immutable_package_binding"
BEFORE UPDATE OF "packageName", "packageVersion", "credentialSchemaVersion", "configRevision"
ON "integration_connections"
WHEN NEW."packageName" <> OLD."packageName" OR NEW."packageVersion" <> OLD."packageVersion"
    OR NEW."credentialSchemaVersion" <> OLD."credentialSchemaVersion"
    OR NEW."configRevision" <> OLD."configRevision"
BEGIN SELECT RAISE(ABORT, 'integration connection package binding is immutable'); END`,
] as const;
