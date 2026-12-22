import type Database from 'better-sqlite3';

export function initializeMemoryHistoryDatabase(database: Database.Database): void {
    database.exec(`CREATE TABLE IF NOT EXISTS sprout_memory_history_outbox (
        eventId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
        occurredAt TEXT NOT NULL, projected INTEGER NOT NULL DEFAULT 0 CHECK(projected IN (0,1))
    ); CREATE INDEX IF NOT EXISTS IDX_sprout_memory_history_pending ON sprout_memory_history_outbox(projected, occurredAt);
    CREATE TABLE IF NOT EXISTS sprout_memory_history_coverage (teamId TEXT PRIMARY KEY NOT NULL, startedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sprout_memory_history_replays (receiptId TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL, ciphertext TEXT NOT NULL, expiresAt TEXT NOT NULL);`);
}

