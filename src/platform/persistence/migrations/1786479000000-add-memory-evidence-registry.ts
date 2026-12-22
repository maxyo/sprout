import {type MigrationInterface, type QueryRunner} from 'typeorm';

export class AddMemoryEvidenceRegistry1786479000000 implements MigrationInterface {
    name = 'AddMemoryEvidenceRegistry1786479000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (await queryRunner.hasColumn('memory_formation_jobs', 'evidenceRegistryJson')) return;
        await queryRunner.query(`
            ALTER TABLE "memory_formation_jobs"
            ADD COLUMN "evidenceRegistryJson" text NOT NULL
            DEFAULT ('{"version":1,"entries":[]}')
            CHECK (json_valid("evidenceRegistryJson"))
        `);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('AddMemoryEvidenceRegistry1786479000000 is irreversible.'));
    }
}
