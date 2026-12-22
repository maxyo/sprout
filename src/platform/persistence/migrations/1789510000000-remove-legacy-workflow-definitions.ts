import type {MigrationInterface, QueryRunner} from 'typeorm';

export class RemoveLegacyWorkflowDefinitions1789510000000 implements MigrationInterface {
    name = 'RemoveLegacyWorkflowDefinitions1789510000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasColumn('dynamic_workflow_definitions', 'sourceJson')) return;
        await queryRunner.query(`DELETE FROM "dynamic_workflow_definitions"
            WHERE CASE WHEN json_valid("sourceJson")
                THEN json_type("sourceJson", '$.dslVersion') = 'integer'
                    AND json_extract("sourceJson", '$.dslVersion') IN (1, 2)
                ELSE 0 END`);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('Deleted legacy workflow definitions cannot be restored.'));
    }
}
