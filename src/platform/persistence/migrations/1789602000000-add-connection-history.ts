import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddConnectionHistory1789602000000 implements MigrationInterface {
    name = 'AddConnectionHistory1789602000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE integration_invocations (
            id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, startedAt TEXT NOT NULL,
            endedAt TEXT, durationMs INTEGER, status TEXT NOT NULL,
            operation TEXT NOT NULL, source TEXT NOT NULL, actorUserId TEXT,
            teamId TEXT, channel TEXT, threadId TEXT, conversationKey TEXT,
            sessionId TEXT, agentName TEXT, agentRunId TEXT, workflowRunId TEXT,
            rootWorkflowRunId TEXT, workflowName TEXT, stepId TEXT,
            actionSetId TEXT, approvalMode TEXT NOT NULL, approvalGrantId TEXT,
            approvalDecisionEventId TEXT, approverUserId TEXT, failureCode TEXT
        )`);
        await queryRunner.query(`CREATE INDEX IDX_integration_invocations_team_time ON integration_invocations(teamId, startedAt)`);
        await queryRunner.query(`CREATE INDEX IDX_integration_invocations_run ON integration_invocations(workflowRunId, agentRunId)`);
        await queryRunner.query(`CREATE TABLE integration_invocation_connections (
            invocationId TEXT NOT NULL, connectionRef TEXT NOT NULL, provider TEXT NOT NULL,
            ownerKind TEXT NOT NULL, ownerId TEXT NOT NULL, packageBindingJson TEXT NOT NULL,
            PRIMARY KEY (invocationId, connectionRef),
            FOREIGN KEY (invocationId) REFERENCES integration_invocations(id) ON DELETE CASCADE
        )`);
        await queryRunner.query(`CREATE INDEX IDX_invocation_connection_ref ON integration_invocation_connections(connectionRef, invocationId)`);
        await queryRunner.query(`CREATE TABLE integration_connection_changes (
            id TEXT PRIMARY KEY, createdAt TEXT NOT NULL, actorUserId TEXT NOT NULL,
            teamId TEXT, connectionRef TEXT NOT NULL, provider TEXT NOT NULL,
            operation TEXT NOT NULL, changedFieldsJson TEXT NOT NULL, version TEXT
        )`);
        await queryRunner.query(`CREATE INDEX IDX_connection_changes_ref_time ON integration_connection_changes(connectionRef, createdAt)`);
        if (!await queryRunner.hasColumn('integration_oauth_states', 'targetJson')) {
            await queryRunner.query(`ALTER TABLE integration_oauth_states ADD COLUMN targetJson TEXT`);
        }
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP TABLE integration_invocation_connections');
        await queryRunner.query('DROP TABLE integration_invocations');
        await queryRunner.query('DROP TABLE integration_connection_changes');
        await queryRunner.query('ALTER TABLE integration_oauth_states DROP COLUMN targetJson');
    }
}
