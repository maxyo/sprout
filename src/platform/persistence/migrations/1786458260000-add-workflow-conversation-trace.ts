import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowConversationTrace1786458260000 implements MigrationInterface {
    name = 'AddWorkflowConversationTrace1786458260000';

    async up(queryRunner: QueryRunner): Promise<void> {
        const columns = await queryRunner.query(
            'PRAGMA table_info("workflow_runs")',
        ) as Array<{name: string}>;
        if (!columns.some((column) => column.name === 'conversationTraceId')) {
            await queryRunner.query(
                'ALTER TABLE "workflow_runs" ADD COLUMN "conversationTraceId" varchar',
            );
        }

        const indexes = await queryRunner.query(
            'PRAGMA index_list("workflow_runs")',
        ) as Array<{name: string}>;
        if (!indexes.some((index) => index.name === 'IDX_workflow_runs_conversation_trace')) {
            await queryRunner.query(
                'CREATE INDEX "IDX_workflow_runs_conversation_trace" '
                + 'ON "workflow_runs" ("conversationTraceId", "createdAt")',
            );
        }
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The workflow conversation trace migration cannot be reverted.'));
    }
}
