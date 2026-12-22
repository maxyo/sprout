import type {MigrationInterface, QueryRunner} from 'typeorm';

const RETIRED_ADMISSION_INDEXES = [
    'IDX_memory_formation_jobs_admission_user',
    'IDX_memory_formation_jobs_admission_team',
] as const;

export class RemoveMemoryFormationAdmissionQuotas1786483000000 implements MigrationInterface {
    name = 'RemoveMemoryFormationAdmissionQuotas1786483000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        for (const index of RETIRED_ADMISSION_INDEXES) {
            await queryRunner.query(`DROP INDEX IF EXISTS "${index}"`);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('RemoveMemoryFormationAdmissionQuotas1786483000000 is irreversible.'),
        );
    }
}
