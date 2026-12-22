import type {MigrationInterface, QueryRunner} from 'typeorm';

export class MemoryRelationHistory1789606000000 implements MigrationInterface {
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE memory_history_events_next (
            eventId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL, occurredAt TEXT NOT NULL,
            operation TEXT NOT NULL CHECK(operation IN ('created','changed','used','deleted','relation_added','relation_changed','relation_removed')),
            source TEXT NOT NULL, stage TEXT NOT NULL, entity TEXT NOT NULL, recordId TEXT NOT NULL,
            snapshotId TEXT, snapshotStatus TEXT NOT NULL CHECK(snapshotStatus IN ('available','unavailable')),
            originInvocationId TEXT, attributionsJson TEXT NOT NULL CHECK(json_valid(attributionsJson)),
            expiresAt TEXT NOT NULL
        )`);
        await queryRunner.query(`INSERT INTO memory_history_events_next
            SELECT eventId,teamId,occurredAt,operation,source,stage,entity,recordId,snapshotId,snapshotStatus,originInvocationId,attributionsJson,expiresAt
            FROM memory_history_events`);
        await queryRunner.query('DROP TABLE memory_history_events');
        await queryRunner.query('ALTER TABLE memory_history_events_next RENAME TO memory_history_events');
        await queryRunner.query('CREATE INDEX IDX_memory_history_team_time ON memory_history_events(teamId, occurredAt, eventId)');
        await queryRunner.query('CREATE INDEX IDX_memory_history_expiry ON memory_history_events(expiresAt)');
    }

    down(): Promise<void> {
        return Promise.reject(new Error('MemoryRelationHistory1789606000000 preserves relation history and is irreversible.'));
    }
}
