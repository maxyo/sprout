import type {DataSource} from 'typeorm';
import {z} from '@sprout/sdk/package';
import {DatabaseInspectSchemaOutputSchema, type DatabaseInspectSchemaInput, type DatabaseIntegrationConfig} from '../contracts';

const TablesSchema = z.array(z.object({schema: z.string(), name: z.string()}));
const ColumnsSchema = z.array(z.object({
    schema: z.string(), table: z.string(), name: z.string(), type: z.string(),
    nullable: z.boolean(), primary: z.boolean(), unique: z.boolean(), generated: z.boolean(),
}));

export async function inspectPostgresSchema(source: DataSource, config: DatabaseIntegrationConfig, input: DatabaseInspectSchemaInput) {
    const rawTables: unknown = await source.query(`
        SELECT table_schema AS schema, table_name AS name
        FROM information_schema.tables
        WHERE ($1::text IS NULL OR table_schema = $1)
          AND ($1::text IS NOT NULL OR (table_schema <> 'information_schema' AND table_schema NOT LIKE 'pg\\_%' ESCAPE '\\'))
          AND (cardinality($2::text[]) = 0 OR table_name = ANY($2::text[]))
        ORDER BY table_schema, table_name LIMIT $3 OFFSET $4
    `, [input.schema ?? config.schema ?? null, input.tables, config.maxSchemaTables + 1, input.offset]);
    const tables = TablesSchema.parse(rawTables);
    const selected = tables.slice(0, config.maxSchemaTables);
    if (selected.length === 0) return DatabaseInspectSchemaOutputSchema.parse({driver: config.driver, tables: [], truncated: false});
    const rawColumns: unknown = await source.query(`
        SELECT c.table_schema AS schema, c.table_name AS "table", c.column_name AS name,
               c.data_type AS type, (c.is_nullable = 'YES') AS nullable,
               EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                 JOIN information_schema.key_column_usage k
                   ON k.constraint_catalog = tc.constraint_catalog AND k.constraint_schema = tc.constraint_schema
                  AND k.constraint_name = tc.constraint_name AND k.table_schema = tc.table_schema AND k.table_name = tc.table_name
                 WHERE tc.constraint_type = 'PRIMARY KEY' AND k.table_schema = c.table_schema
                   AND k.table_name = c.table_name AND k.column_name = c.column_name) AS primary,
               EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                 JOIN information_schema.key_column_usage k
                   ON k.constraint_catalog = tc.constraint_catalog AND k.constraint_schema = tc.constraint_schema
                  AND k.constraint_name = tc.constraint_name AND k.table_schema = tc.table_schema AND k.table_name = tc.table_name
                 WHERE tc.constraint_type = 'UNIQUE' AND k.table_schema = c.table_schema
                   AND k.table_name = c.table_name AND k.column_name = c.column_name
                   AND NOT EXISTS (SELECT 1 FROM information_schema.key_column_usage other
                     WHERE other.constraint_catalog = k.constraint_catalog AND other.constraint_schema = k.constraint_schema
                       AND other.constraint_name = k.constraint_name AND other.table_schema = k.table_schema
                       AND other.table_name = k.table_name AND other.ordinal_position > 1)) AS unique,
               (c.is_identity = 'YES' OR c.is_generated <> 'NEVER' OR COALESCE(c.column_default LIKE 'nextval(%', false)) AS generated
        FROM jsonb_to_recordset($1::jsonb) AS selected(schema text, name text)
        CROSS JOIN LATERAL (
            SELECT * FROM information_schema.columns ic
            WHERE ic.table_schema = selected.schema AND ic.table_name = selected.name
            ORDER BY ic.ordinal_position LIMIT $2 OFFSET $3
        ) c
        ORDER BY c.table_schema, c.table_name, c.ordinal_position
    `, [JSON.stringify(selected), config.maxSchemaColumnsPerTable + 1, input.columnOffset]);
    const columns = ColumnsSchema.parse(rawColumns);
    return DatabaseInspectSchemaOutputSchema.parse({
        driver: config.driver,
        tables: selected.map(table => {
            const found = columns.filter(column => column.schema === table.schema && column.table === table.name);
            return {
                name: table.name, schema: table.schema, database: config.database,
                columns: found.slice(0, config.maxSchemaColumnsPerTable).map(column => ({name: column.name, type: column.type, nullable: column.nullable, primary: column.primary, unique: column.unique, generated: column.generated})),
                columnsTruncated: found.length > config.maxSchemaColumnsPerTable,
            };
        }),
        truncated: tables.length > selected.length,
    });
}
