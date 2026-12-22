import type {MigrationInterface, QueryRunner} from 'typeorm';

export class WorkflowRunTeamAttribution1789604000000 implements MigrationInterface {
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('ALTER TABLE workflow_runs ADD COLUMN attributionTeamId varchar NULL');
        await queryRunner.query(`UPDATE workflow_runs SET attributionTeamId = COALESCE(direction,
            CASE WHEN json_type(CASE WHEN json_valid(callerContextJson) THEN callerContextJson ELSE '{}' END, '$.teamId') = 'text'
                THEN NULLIF(json_extract(callerContextJson, '$.teamId'), '') END,
            (SELECT MIN(agent.teamId) FROM runs agent WHERE agent.workflowRunId = workflow_runs.id
                HAVING COUNT(DISTINCT agent.teamId) = 1))`);
        await queryRunner.query('CREATE INDEX IDX_workflow_runs_attribution_team_created ON workflow_runs(attributionTeamId, createdAt)');
        await queryRunner.query(`CREATE TRIGGER workflow_run_preserve_team BEFORE UPDATE OF attributionTeamId ON workflow_runs
            WHEN NEW.attributionTeamId IS NOT OLD.attributionTeamId
            BEGIN SELECT RAISE(ABORT, 'Workflow historical team is immutable'); END`);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP TRIGGER workflow_run_preserve_team');
        await queryRunner.query('DROP INDEX IDX_workflow_runs_attribution_team_created');
        await queryRunner.query('ALTER TABLE workflow_runs DROP COLUMN attributionTeamId');
    }
}
