import type {MigrationInterface, QueryRunner} from 'typeorm';

export class WorkflowMemoryOrigin1789605000000 implements MigrationInterface {
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('ALTER TABLE workflow_runs ADD COLUMN sourceAgentRunId integer NULL');
        await queryRunner.query(`CREATE TRIGGER workflow_run_preserve_memory_origin BEFORE UPDATE OF sourceAgentRunId ON workflow_runs
            WHEN NEW.sourceAgentRunId IS NOT OLD.sourceAgentRunId
            BEGIN SELECT RAISE(ABORT, 'Workflow memory origin is immutable'); END`);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP TRIGGER workflow_run_preserve_memory_origin');
        await queryRunner.query('ALTER TABLE workflow_runs DROP COLUMN sourceAgentRunId');
    }
}
