import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowReportTransportMode1786471000000 implements MigrationInterface {
    name = 'AddWorkflowReportTransportMode1786471000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasColumn('workflow_run_reports', 'transportMode')) return;
        await queryRunner.query(`
            ALTER TABLE "workflow_run_reports"
            ADD COLUMN "transportMode" varchar NOT NULL DEFAULT ('legacy_message')
            CHECK ("transportMode" IN ('legacy_message', 'slack_stream'))
        `);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The workflow report transport migration cannot be reverted.'));
    }
}
