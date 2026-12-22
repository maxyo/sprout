import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddCatalogLaunchApproval1786466000000 implements MigrationInterface {
    name = 'AddCatalogLaunchApproval1786466000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        const columns = await queryRunner.query(
            'PRAGMA table_info("workflow_runs")',
        ) as Array<{name: string}>;
        if (columns.some(({name}) => name === 'catalogLaunchApprovalAttestationJson')) return;
        await queryRunner.query(
            'ALTER TABLE "workflow_runs" '
            + 'ADD COLUMN "catalogLaunchApprovalAttestationJson" text',
        );
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('The catalog launch approval migration cannot be reverted.'),
        );
    }
}
