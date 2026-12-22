import {type MigrationInterface, type QueryRunner} from 'typeorm';

/**
 * Disconnecting an integration used to retain the row as a permanent tombstone.
 * The alias uniqueness index spans every row rather than only live ones, so a
 * tombstone kept its owner's alias reserved forever: reconnecting under the same
 * name was impossible, and the setup flow silently fell back to a suffixed alias
 * like `main-be776651-80d`. The stale row was invisible in the connection list,
 * which only shows enabled connections, yet still blocked connecting -- leaving
 * no way forward from the UI.
 *
 * Disconnect now deletes. The retained row bought provenance (`tombstonedBy`)
 * and a distinct "revoked" answer for a `connectionRef` that no longer resolves;
 * both are given up deliberately. A webhook aimed at a deleted connection is now
 * rejected as unknown rather than as revoked, which changes the wording of a
 * refusal but not the refusal itself.
 */
export class RemoveIntegrationConnectionTombstones1786475000000 implements MigrationInterface {
    name = 'RemoveIntegrationConnectionTombstones1786475000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('integration_connections')) return;
        if (!await queryRunner.hasColumn('integration_connections', 'tombstonedAt')) return;

        // Both guards enforce the retention this migration removes: one keeps a
        // tombstone permanent, the other refuses deletion outright. The delete
        // below aborts on the second one unless it goes first.
        await queryRunner.query(
            'DROP TRIGGER IF EXISTS "TRG_integration_connections_tombstone_permanent"',
        );
        await queryRunner.query(
            'DROP TRIGGER IF EXISTS "TRG_integration_connections_no_hard_delete"',
        );

        // These rows exist only to reserve an identity nothing may reuse. That
        // reservation is exactly what is being removed, so they go with it and
        // release the aliases they were holding.
        await queryRunner.query(`DELETE FROM "integration_connections" WHERE "state" = 'tombstoned'`);

        await queryRunner.query('DROP INDEX IF EXISTS "UQ_integration_connections_ref"');
        await queryRunner.query('DROP INDEX IF EXISTS "UQ_integration_connections_scope_alias"');
        await queryRunner.query('DROP INDEX IF EXISTS "UQ_integration_connections_scope_idempotency"');
        await queryRunner.query('DROP INDEX IF EXISTS "IDX_integration_connections_active_scope_provider"');

        // Rebuilt rather than altered: the two CHECK constraints name the
        // dropped column and the removed state, and SQLite cannot edit a CHECK
        // in place.
        await queryRunner.query('ALTER TABLE "integration_connections" RENAME TO "integration_connections_old"');
        await queryRunner.query(CONNECTIONS_TABLE_DDL);
        await queryRunner.query(
            `INSERT INTO "integration_connections" (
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
            FROM "integration_connections_old"`,
        );
        await queryRunner.query('DROP TABLE "integration_connections_old"');

        for (const statement of CONNECTIONS_INDEX_DDL) {
            await queryRunner.query(statement);
        }
        // Dropping the old table took every trigger with it, including the two
        // that have nothing to do with tombstones. Losing them would silently
        // give up immutability of the connection ref and of the package binding.
        for (const statement of CONNECTIONS_TRIGGER_DDL) {
            await queryRunner.query(statement);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('RemoveIntegrationConnectionTombstones1786475000000 is irreversible.'),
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
    "configCiphertext" text NOT NULL,
    "idempotencyKey" varchar NOT NULL, "requestFingerprint" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("ownerKind" IN ('user', 'team')),
    CHECK ("state" IN ('enabled', 'disabled', 'stale', 'unavailable'))
)`;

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
