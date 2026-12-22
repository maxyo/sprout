import fs from 'node:fs';
import path from 'node:path';
import {Injectable} from '@nestjs/common';
import Database from 'better-sqlite3';
import {AppConfig} from '../../platform/config/app.config';

export type MemoryDatabaseHandle = Database.Database;

/**
 * The seam is the raw SQLite handle, not the TypeGraph store: the graph is
 * assembled at runtime from package entity descriptors, so a substitute
 * provider can make the database itself unavailable (or slow, or failing) while
 * graph assembly, migration and store opening stay exactly as they are in
 * production.
 */
export interface MemoryDatabaseProvider {
    open(): MemoryDatabaseHandle;
}

export const MEMORY_DATABASE_PROVIDER = Symbol('MEMORY_DATABASE_PROVIDER');

@Injectable()
export class SqliteMemoryDatabaseProvider implements MemoryDatabaseProvider {
    constructor(private readonly config: AppConfig) {}

    open(): MemoryDatabaseHandle {
        const resolved = path.resolve(this.config.memoryStoragePath);
        fs.mkdirSync(path.dirname(resolved), {recursive: true});
        const database = new Database(resolved);
        database.pragma('journal_mode = WAL');
        database.pragma('synchronous = NORMAL');
        database.pragma('busy_timeout = 5000');
        database.pragma('foreign_keys = ON');
        return database;
    }
}
