import type {MigrationInterface, QueryRunner} from 'typeorm';

export class MemoryHistory1789603000000 implements MigrationInterface {
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE memory_history_coverage (
            teamId TEXT PRIMARY KEY NOT NULL, startedAt TEXT NOT NULL
        )`);
        await queryRunner.query(`CREATE TABLE memory_history_snapshots (
            snapshotId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL,
            ciphertext TEXT NOT NULL, expiresAt TEXT NOT NULL
        )`);
        await queryRunner.query(`CREATE TABLE memory_history_events (
            eventId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL, occurredAt TEXT NOT NULL,
            operation TEXT NOT NULL CHECK(operation IN ('created','changed','used','deleted')),
            source TEXT NOT NULL, stage TEXT NOT NULL, entity TEXT NOT NULL, recordId TEXT NOT NULL,
            snapshotId TEXT, snapshotStatus TEXT NOT NULL CHECK(snapshotStatus IN ('available','unavailable')),
            originInvocationId TEXT, attributionsJson TEXT NOT NULL CHECK(json_valid(attributionsJson)),
            expiresAt TEXT NOT NULL
        )`);
        await queryRunner.query('CREATE INDEX IDX_memory_history_team_time ON memory_history_events(teamId, occurredAt, eventId)');
        await queryRunner.query('CREATE INDEX IDX_memory_history_expiry ON memory_history_events(expiresAt)');
        await queryRunner.query('CREATE INDEX IDX_memory_history_snapshot_expiry ON memory_history_snapshots(expiresAt)');
        await queryRunner.query(`INSERT INTO memory_history_coverage(teamId, startedAt) SELECT teamId, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM teams`);
        await queryRunner.query(`CREATE TABLE memory_history_formation (
            jobId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL, jobKind TEXT NOT NULL, status TEXT NOT NULL,
            sourceRunId INTEGER NOT NULL, sourceRunIdsJson TEXT NOT NULL, conversationKey TEXT, agentId TEXT NOT NULL,
            workflowRunId TEXT, workflowStepId TEXT, phaseTelemetryJson TEXT, receiptVersion INTEGER, receiptHistoryStatus TEXT,
            createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, finishedAt TEXT
        )`);
        await queryRunner.query('CREATE INDEX IDX_memory_history_formation_team ON memory_history_formation(teamId, createdAt)');
        if (await queryRunner.hasTable('memory_formation_jobs')) {
            for (const operation of ['INSERT', 'UPDATE']) await queryRunner.query(`CREATE TRIGGER memory_history_formation_${operation.toLowerCase()}
                AFTER ${operation} ON memory_formation_jobs BEGIN
                INSERT INTO memory_history_formation VALUES (
                    NEW.id, NEW.teamId, NEW.jobKind, NEW.status, NEW.sourceRunId,
                    COALESCE((SELECT json_group_array(sourceRunId) FROM memory_formation_jobs
                        WHERE teamId = NEW.teamId AND id IN (SELECT value FROM json_each(NEW.sourceTurnJobIdsJson))), '[]'),
                    COALESCE((SELECT conversationId FROM panel_conversation_turns WHERE agentRunId=NEW.sourceRunId AND teamId=NEW.teamId LIMIT 1),
                        (SELECT conversationTraceId FROM runs WHERE id=NEW.sourceRunId AND teamId=NEW.teamId), NEW.conversationKey),
                    NEW.sourceAgentName, NEW.sourceWorkflowRunId, NEW.sourceWorkflowNodeId,
                    NEW.phaseTelemetryJson, json_extract(NEW.publicationReceiptJson, '$.version'), json_extract(NEW.publicationReceiptJson, '$.historyStatus'),
                    NEW.createdAt, NEW.updatedAt, NEW.finishedAt
                ) ON CONFLICT(jobId) DO UPDATE SET status=excluded.status,
                    sourceRunIdsJson=CASE WHEN json_array_length(excluded.sourceRunIdsJson)>0 THEN excluded.sourceRunIdsJson ELSE sourceRunIdsJson END,
                    phaseTelemetryJson=excluded.phaseTelemetryJson, receiptVersion=excluded.receiptVersion, receiptHistoryStatus=excluded.receiptHistoryStatus,
                    updatedAt=excluded.updatedAt, finishedAt=excluded.finishedAt;
                END`);
            await queryRunner.query(`INSERT OR IGNORE INTO memory_history_formation
                SELECT j.id,j.teamId,j.jobKind,j.status,j.sourceRunId,
                    COALESCE((SELECT json_group_array(sourceRunId) FROM memory_formation_jobs s WHERE s.teamId=j.teamId
                        AND s.id IN (SELECT value FROM json_each(j.sourceTurnJobIdsJson))), '[]'),
                    COALESCE((SELECT conversationId FROM panel_conversation_turns WHERE agentRunId=j.sourceRunId AND teamId=j.teamId LIMIT 1),
                        (SELECT conversationTraceId FROM runs WHERE id=j.sourceRunId AND teamId=j.teamId), j.conversationKey),
                    j.sourceAgentName,j.sourceWorkflowRunId,j.sourceWorkflowNodeId,j.phaseTelemetryJson,
                    json_extract(j.publicationReceiptJson, '$.version'),json_extract(j.publicationReceiptJson, '$.historyStatus'),j.createdAt,j.updatedAt,j.finishedAt
                FROM memory_formation_jobs j`);
        }
    }
    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP TRIGGER IF EXISTS memory_history_formation_insert');
        await queryRunner.query('DROP TRIGGER IF EXISTS memory_history_formation_update');
        await queryRunner.query('DROP TABLE memory_history_formation');
        await queryRunner.query('DROP TABLE memory_history_events');
        await queryRunner.query('DROP TABLE memory_history_snapshots');
        await queryRunner.query('DROP TABLE memory_history_coverage');
    }
}
