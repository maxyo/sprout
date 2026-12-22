import type {MigrationInterface, QueryRunner} from 'typeorm';

const DISABLED_POLICY = '{"version":1,"enabled":false,"entities":[],"maxImportance":0}';

export class SnapshotMemoryFormationPolicy1786487000000 implements MigrationInterface {
    name = 'SnapshotMemoryFormationPolicy1786487000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (await queryRunner.hasColumn('memory_formation_jobs', 'formationPolicyJson')) return;
        await queryRunner.query(
            'ALTER TABLE "memory_formation_jobs" ADD COLUMN '
            + `"formationPolicyJson" text NOT NULL DEFAULT '${DISABLED_POLICY}'`,
        );
        await queryRunner.query(`
            UPDATE "memory_formation_jobs"
            SET "status" = 'failed',
                "leaseOwnerId" = NULL,
                "leaseToken" = NULL,
                "leaseExpiresAt" = NULL,
                "errorCode" = 'memory_formation_policy_snapshot_unavailable',
                "errorMessage" = 'Formation job predates immutable source-agent policy snapshots.',
                "errorAt" = datetime('now'),
                "finishedAt" = datetime('now'),
                "expiresAt" = datetime('now', '+7 days')
            WHERE "status" IN ('queued', 'deferred', 'running')
        `);
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('SnapshotMemoryFormationPolicy1786487000000 is irreversible.'),
        );
    }
}
