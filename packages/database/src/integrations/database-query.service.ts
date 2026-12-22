import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError, z} from '@sprout/sdk/package';
import type {DataSource} from 'typeorm';
import {
    DatabaseQueryInputSchema,
    DatabaseQueryOutputSchema,
    type DatabaseIntegrationConfig,
    type DatabaseJsonValue,
} from '../contracts';
import {normalizeDatabaseValue} from './database-read.service';
import {isReadOnlyPostgresQuery} from './database-query-approval';

interface PostgresConnection {
    query(input: {text: string; values: readonly unknown[]; queryMode: 'extended'}): Promise<unknown>;
}

const PostgresConnectionSchema = z.custom<PostgresConnection>((value: unknown) =>
    typeof value === 'object' && value !== null && 'query' in value && typeof value.query === 'function',
);

const ResultSchema = z.object({
    command: z.string(),
    rowCount: z.number().int().nonnegative().nullable(),
    rows: z.array(z.record(z.string(), z.unknown())),
});

@Injectable()
export class DatabaseQueryService {
    async query(source: DataSource, config: DatabaseIntegrationConfig, rawInput: unknown, signal: AbortSignal) {
        const input = DatabaseQueryInputSchema.parse(rawInput);
        if (config.driver !== 'postgres') {
            throw failure('database.query_driver_unsupported', 'Arbitrary SQL currently requires a PostgreSQL connection.', false);
        }
        if (signal.aborted) throw failure('database.query_cancelled', 'Database query was cancelled before dispatch.', false);
        const runner = source.createQueryRunner('master');
        let dispatched = false;
        let readTransaction = false;
        try {
            const rawConnection: unknown = await runner.connect();
            const connection = PostgresConnectionSchema.parse(rawConnection);
            if (config.approvesMode === 'normal' && await isReadOnlyPostgresQuery(input.sql)) {
                await connection.query({text: 'BEGIN READ ONLY', values: [], queryMode: 'extended'});
                readTransaction = true;
            }
            if (signal.aborted) throw failure('database.query_cancelled', 'Database query was cancelled before dispatch.', false);
            dispatched = true;
            const result = ResultSchema.parse(await connection.query({
                text: input.sql,
                values: input.parameters,
                queryMode: 'extended',
            }));
            const limit = Math.min(input.limit ?? config.maxRows, config.maxRows);
            const rows: Record<string, DatabaseJsonValue>[] = [];
            let truncated = result.rows.length > limit;
            for (const row of result.rows.slice(0, limit)) {
                const normalized: Record<string, DatabaseJsonValue> = {};
                for (const [key, value] of Object.entries(row)) {
                    const cell = normalizeDatabaseValue(value, config.maxCellBytes);
                    Object.defineProperty(normalized, key, {value: cell.value, enumerable: true});
                    truncated ||= cell.truncated;
                }
                if (Buffer.byteLength(JSON.stringify([...rows, normalized]), 'utf8') > config.maxResultBytes) {
                    truncated = true;
                    break;
                }
                rows.push(normalized);
            }
            return DatabaseQueryOutputSchema.parse({
                driver: config.driver, command: result.command, rowCount: result.rowCount, rows, truncated,
            });
        } catch (error) {
            if (error instanceof SproutWorkflowFailureError) throw error;
            const code = z.object({code: z.string().regex(/^[0-9A-Z]{5}$/u)}).safeParse(error);
            throw failure(
                code.success ? `database.sql_${code.data.code}` : 'database.query_outcome_unknown',
                code.success
                    ? `PostgreSQL rejected the statement (SQLSTATE ${code.data.code}). Check the SQL and permissions before trying again.`
                    : 'Database query failed; its outcome may be unknown. Verify database state before repeating the operation.',
                dispatched,
            );
        } finally {
            if (readTransaction) await runner.query('ROLLBACK').catch(() => undefined);
            await runner.release().catch(() => undefined);
        }
    }
}

function failure(code: string, message: string, dispatched: boolean): SproutWorkflowFailureError {
    return new SproutWorkflowFailureError(message, {
        kind: dispatched ? 'unsafe_side_effect' : 'input_validation',
        code,
        retryable: false,
        sideEffectState: dispatched ? 'ambiguous' : 'none',
    });
}
