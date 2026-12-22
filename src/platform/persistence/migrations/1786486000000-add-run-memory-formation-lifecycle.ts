import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddRunMemoryFormationLifecycle1786486000000 implements MigrationInterface {
    name = 'AddRunMemoryFormationLifecycle1786486000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await addColumnIfMissing(queryRunner, 'memoryFormationAdmissionStatus', 'varchar');
        await addColumnIfMissing(queryRunner, 'memoryFormationAdmissionReason', 'varchar');
        await addColumnIfMissing(queryRunner, 'memoryFormationAdmissionRecordedAt', 'datetime');
        await addColumnIfMissing(queryRunner, 'memoryFormationAdmissionAvailableAt', 'datetime');
    }

    down(): Promise<void> {
        return Promise.reject(new Error(
            'AddRunMemoryFormationLifecycle1786486000000 is irreversible.',
        ));
    }
}

async function addColumnIfMissing(
    queryRunner: QueryRunner,
    name: string,
    type: 'varchar' | 'datetime',
): Promise<void> {
    if (await queryRunner.hasColumn('runs', name)) return;
    await queryRunner.query(`ALTER TABLE "runs" ADD COLUMN "${name}" ${type}`);
}
