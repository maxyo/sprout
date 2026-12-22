import fs from 'node:fs';
import path from 'node:path';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {getCommittedSchemaVersion, migrateSchema} from '@nicia-ai/typegraph/schema';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {buildMemoryGraphConfig} from './memory-graph-definitions';
import {memoryTeamGraphId} from './memory-graph.service';
import {loadMemoryCliContext} from './memory-cli-context';

/**
 * Commits a pending memory-graph schema migration explicitly.
 *
 * The runtime heals one specific failure on its own (see `memory-schema-migration.ts`),
 * but a forgotten migration means memory silently degrades to unavailable: graph
 * initialization is deliberately fail-open. Running this before starting the app turns
 * that into a visible, reviewable step.
 */
async function main(): Promise<number> {
    const dryRun = process.argv.includes('--dry-run');
    const requestedTeam = argumentValue(process.argv.slice(2), '--team');
    const {config, definitions} = loadMemoryCliContext();
    if (definitions.entities.size === 0) {
        process.stdout.write('No package declares a memory entity; nothing to migrate.\n');
        return 0;
    }

    const resolved = path.resolve(config.memoryStoragePath);
    if (!fs.existsSync(resolved)) {
        process.stdout.write(`No memory database at ${resolved}; it will be created on boot.\n`);
        return 0;
    }

    const database = new Database(resolved);
    try {
        database.pragma('journal_mode = WAL');
        database.pragma('foreign_keys = ON');
        const backend = createSqliteBackend(drizzle(database));
        const teamIds = loadTeamIds(config.storagePath, requestedTeam);
        let migrated = 0;
        for (const teamId of teamIds) {
            const graphId = memoryTeamGraphId(teamId);
            const graph = defineGraph({
                id: graphId,
                ...buildMemoryGraphConfig(definitions),
            });
            const version = await getCommittedSchemaVersion(backend, graphId);
            if (version === undefined) {
                process.stdout.write(`Team ${teamId}: no committed memory schema yet.\n`);
                continue;
            }
            if (dryRun) {
                process.stdout.write(
                    `Team ${teamId}: committed memory schema version is ${version}.\n`,
                );
                continue;
            }
            const result = await migrateSchema(backend, graph, version);
            migrated += 1;
            process.stdout.write(
                `Team ${teamId}: memory schema migrated from version ${version}; `
                + `result ${JSON.stringify(result)}.\n`,
            );
        }
        process.stdout.write(
            `${dryRun ? 'Inspected' : 'Migrated'} ${String(dryRun ? teamIds.length : migrated)} `
            + `team graph(s) (${definitions.entities.size} entities, `
            + `${definitions.relations.size} relations).\n`,
        );
        return 0;
    } finally {
        database.close();
    }
}

function argumentValue(argv: readonly string[], flag: string): string | null {
    const index = argv.indexOf(flag);
    return index >= 0 && index + 1 < argv.length ? argv[index + 1] ?? null : null;
}

function loadTeamIds(storagePath: string, requested: string | null): readonly string[] {
    const database = new Database(path.resolve(storagePath), {
        readonly: true,
        fileMustExist: true,
    });
    try {
        const rows = database.prepare('SELECT teamId FROM teams ORDER BY teamId ASC').all() as Array<{
            teamId: unknown;
        }>;
        const teamIds = rows.flatMap(({teamId}) => (
            typeof teamId === 'string' && teamId.trim() ? [teamId.trim()] : []
        ));
        if (requested === null) return Object.freeze(teamIds);
        const normalized = requested.trim();
        if (!teamIds.includes(normalized)) throw new Error(`Unknown team "${requested}".`);
        return Object.freeze([normalized]);
    } finally {
        database.close();
    }
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Memory schema migration failed: ${message}\n`);
        process.exitCode = 1;
    });
