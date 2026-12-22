import {Injectable} from '@nestjs/common';
import {inspectPostgresSchema} from './database-schema-reader';
import type {DataSource, SelectQueryBuilder} from 'typeorm';
import {
    DatabaseInspectSchemaInputSchema,
    DatabaseInspectSchemaOutputSchema,
    DatabasePingOutputSchema,
    DatabaseSelectInputSchema,
    DatabaseSelectOutputSchema,
    type DatabaseFilter,
    type DatabaseIntegrationConfig,
    type DatabaseJsonValue,
    type DatabaseSelectInput,
} from '../contracts';
import {DatabaseOperationError, databaseOperationError} from './database-errors';

type NormalizedValue = Readonly<{
    value: DatabaseJsonValue;
    truncated: boolean;
}>;

@Injectable()
export class DatabaseReadService {
    async ping(
        source: DataSource,
        config: DatabaseIntegrationConfig,
        signal: AbortSignal,
    ) {
        await withDeadline(
            source.createQueryBuilder().select('1', 'ok').fromDummy().getRawOne(),
            config.queryTimeoutMs,
            signal,
        ).catch((error) => {
            throw databaseOperationError('query', error);
        });
        return DatabasePingOutputSchema.parse({
            driver: config.driver,
            status: 'connected',
        });
    }

    async inspectSchema(
        source: DataSource,
        config: DatabaseIntegrationConfig,
        rawInput: unknown,
        signal: AbortSignal,
    ) {
        const input = DatabaseInspectSchemaInputSchema.parse(rawInput);
        if (config.driver === 'postgres' && source.options.type === 'postgres') {
            return await withDeadline(inspectPostgresSchema(source, config, input), config.queryTimeoutMs, signal)
                .catch((error: unknown) => { throw databaseOperationError('inspect', error); });
        }
        const runner = source.createQueryRunner('slave');
        try {
            await withDeadline(runner.connect(), config.queryTimeoutMs, signal);
            const tableNames = input.tables.map((table) =>
                source.driver.buildTableName(table, input.schema ?? config.schema, undefined)
            );
            const loaded = await withDeadline(
                runner.getTables(tableNames.length === 0 ? undefined : tableNames),
                config.queryTimeoutMs,
                signal,
            );
            const sorted = [...loaded].sort((left, right) =>
                tableIdentity(left).localeCompare(tableIdentity(right))
            );
            const selected = sorted.slice(input.offset, input.offset + config.maxSchemaTables);
            return DatabaseInspectSchemaOutputSchema.parse({
                driver: config.driver,
                tables: selected.map((table) => {
                    const columns = table.columns.slice(input.columnOffset, input.columnOffset + config.maxSchemaColumnsPerTable);
                    return {
                        name: table.name,
                        database: table.database ?? null,
                        schema: table.schema ?? null,
                        columns: columns.map((column) => ({
                            name: column.name,
                            type: column.type,
                            nullable: column.isNullable,
                            primary: column.isPrimary,
                            unique: column.isUnique,
                            generated: column.isGenerated,
                        })),
                        columnsTruncated: table.columns.length > input.columnOffset + columns.length,
                    };
                }),
                truncated: sorted.length > input.offset + selected.length,
            });
        } catch (error) {
            throw databaseOperationError('inspect', error);
        } finally {
            await runner.release().catch(() => undefined);
        }
    }

    async select(
        source: DataSource,
        config: DatabaseIntegrationConfig,
        rawInput: unknown,
        signal: AbortSignal,
    ) {
        const input = DatabaseSelectInputSchema.parse(rawInput);
        const requestedLimit = Math.min(input.limit ?? config.maxRows, config.maxRows);
        try {
            const query = buildSelectQuery(source, config, input, requestedLimit + 1);
            const rawRows: unknown = await withDeadline(
                query.getRawMany(),
                config.queryTimeoutMs,
                signal,
            );
            if (!Array.isArray(rawRows)) throw new DatabaseOperationError('query');
            const selectedRows = rawRows.slice(0, requestedLimit);
            let truncated = rawRows.length > selectedRows.length;
            const rows: Record<string, DatabaseJsonValue>[] = [];
            for (const rawRow of selectedRows) {
                if (!isRecord(rawRow)) throw new DatabaseOperationError('query');
                const normalizedRow: Record<string, DatabaseJsonValue> = {};
                for (const [key, value] of Object.entries(rawRow)) {
                    const normalized = normalizeDatabaseValue(value, config.maxCellBytes);
                    normalizedRow[key] = normalized.value;
                    truncated ||= normalized.truncated;
                }
                const candidate = [...rows, normalizedRow];
                if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > config.maxResultBytes) {
                    truncated = true;
                    break;
                }
                rows.push(normalizedRow);
            }
            return DatabaseSelectOutputSchema.parse({
                driver: config.driver,
                rows,
                truncated,
            });
        } catch (error) {
            throw databaseOperationError('query', error);
        }
    }
}

export function buildSelectQuery(
    source: DataSource,
    config: Pick<DatabaseIntegrationConfig, 'schema'>,
    input: DatabaseSelectInput,
    fetchLimit: number,
): SelectQueryBuilder<Record<string, unknown>> {
    const alias = 'sprout_row';
    const escapedAlias = source.driver.escape(alias);
    const tablePath = source.driver.buildTableName(input.table, config.schema, undefined);
    const query = source.createQueryBuilder()
        .from<Record<string, unknown>>(tablePath, alias)
        .take(fetchLimit)
        .skip(input.offset)
        .distinct(input.distinct);

    if (input.columns === undefined) {
        query.select(`${escapedAlias}.*`);
    } else {
        query.select(input.columns.map((column) =>
            `${escapedAlias}.${source.driver.escape(column)}`
        ));
    }

    input.filters.forEach((filter, index) => {
        const predicate = filterPredicate(source, alias, filter, index);
        const add = index === 0
            ? query.where.bind(query)
            : input.match === 'all'
                ? query.andWhere.bind(query)
                : query.orWhere.bind(query);
        add(predicate.sql, predicate.parameters);
    });

    for (const order of input.orderBy) {
        query.addOrderBy(
            `${escapedAlias}.${source.driver.escape(order.column)}`,
            order.direction.toUpperCase() as 'ASC' | 'DESC',
        );
    }
    return query;
}

function filterPredicate(
    source: DataSource,
    alias: string,
    filter: DatabaseFilter,
    index: number,
): Readonly<{sql: string; parameters: Record<string, unknown>}> {
    const column = `${source.driver.escape(alias)}.${source.driver.escape(filter.column)}`;
    const parameter = `database_filter_${index}`;
    switch (filter.operator) {
        case 'eq':
            return filter.value === null
                ? {sql: `${column} IS NULL`, parameters: {}}
                : {sql: `${column} = :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'ne':
            return filter.value === null
                ? {sql: `${column} IS NOT NULL`, parameters: {}}
                : {sql: `${column} <> :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'gt':
            return {sql: `${column} > :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'gte':
            return {sql: `${column} >= :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'lt':
            return {sql: `${column} < :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'lte':
            return {sql: `${column} <= :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'like':
            return {sql: `${column} LIKE :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'notLike':
            return {sql: `${column} NOT LIKE :${parameter}`, parameters: {[parameter]: filter.value}};
        case 'in':
            return {sql: `${column} IN (:...${parameter})`, parameters: {[parameter]: filter.values}};
        case 'notIn':
            return {sql: `${column} NOT IN (:...${parameter})`, parameters: {[parameter]: filter.values}};
        case 'isNull':
            return {sql: `${column} IS NULL`, parameters: {}};
        case 'isNotNull':
            return {sql: `${column} IS NOT NULL`, parameters: {}};
        case 'between':
            return {
                sql: `${column} BETWEEN :${parameter}_lower AND :${parameter}_upper`,
                parameters: {
                    [`${parameter}_lower`]: filter.lower,
                    [`${parameter}_upper`]: filter.upper,
                },
            };
    }
}

export function normalizeDatabaseValue(value: unknown, maxBytes: number): NormalizedValue {
    return normalizeValue(value, maxBytes, new Set<object>(), 0);
}

function normalizeValue(
    value: unknown,
    maxBytes: number,
    ancestors: Set<object>,
    depth: number,
): NormalizedValue {
    if (value === null || typeof value === 'boolean') return {value, truncated: false};
    if (typeof value === 'string') return truncateString(value, maxBytes);
    if (typeof value === 'number') {
        return Number.isFinite(value)
            ? {value, truncated: false}
            : {value: String(value), truncated: true};
    }
    if (typeof value === 'bigint') return truncateString(value.toString(), maxBytes);
    if (value instanceof Date) return {value: value.toISOString(), truncated: false};
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        const encoded = Buffer.from(value).toString('base64');
        const normalized = truncateString(encoded, maxBytes);
        return {
            value: {$binaryBase64: normalized.value},
            truncated: normalized.truncated,
        };
    }
    if (typeof value !== 'object' || value === undefined) {
        return {value: null, truncated: true};
    }
    if (depth >= 16 || ancestors.has(value)) return {value: null, truncated: true};
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            let truncated = false;
            const items = value.slice(0, 256).map((item) => {
                const normalized = normalizeValue(item, maxBytes, ancestors, depth + 1);
                truncated ||= normalized.truncated;
                return normalized.value;
            });
            return {value: items, truncated: truncated || value.length > items.length};
        }
        const objectValue: Record<string, DatabaseJsonValue> = {};
        let truncated = false;
        const entries = Object.entries(value).slice(0, 256);
        for (const [key, child] of entries) {
            const normalized = normalizeValue(child, maxBytes, ancestors, depth + 1);
            objectValue[key] = normalized.value;
            truncated ||= normalized.truncated;
        }
        return {
            value: objectValue,
            truncated: truncated || Object.keys(value).length > entries.length,
        };
    } finally {
        ancestors.delete(value);
    }
}

function truncateString(value: string, maxBytes: number): NormalizedValue {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return {value, truncated: false};
    let low = 0;
    let high = value.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maxBytes) low = middle;
        else high = middle - 1;
    }
    return {value: value.slice(0, low), truncated: true};
}

async function withDeadline<T>(
    operation: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal,
): Promise<T> {
    if (signal.aborted) throw new DatabaseOperationError('timeout');
    return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (result: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            result();
        };
        const abort = () => finish(() => reject(new DatabaseOperationError('timeout')));
        const timer = setTimeout(abort, timeoutMs);
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) abort();
        void operation.then(
            (value) => finish(() => resolve(value)),
            (error: unknown) => finish(() => reject(
                error instanceof Error
                    ? error
                    : new Error('Database operation rejected without an Error.'),
            )),
        );
    });
}

function tableIdentity(table: {database?: string; schema?: string; name: string}): string {
    return `${table.database ?? ''}\u0000${table.schema ?? ''}\u0000${table.name}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
