import {z} from '@sprout/sdk/package';
import {DatabaseDriverSchema} from './integration';

export const DatabaseIdentifierSchema = z.string()
    .min(1)
    .max(128)
    .regex(
        /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/u,
        'Expected a simple SQL identifier.',
    );

export const DatabaseScalarSchema = z.union([
    z.string().max(16_384),
    z.number().finite(),
    z.boolean(),
    z.null(),
]);

const ComparableDatabaseScalarSchema = z.union([
    z.string().max(16_384),
    z.number().finite(),
    z.boolean(),
]);

const DatabaseFilterSchema = z.discriminatedUnion('operator', [
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('eq'),
        value: DatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('ne'),
        value: DatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('gt'),
        value: ComparableDatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('gte'),
        value: ComparableDatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('lt'),
        value: ComparableDatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('lte'),
        value: ComparableDatabaseScalarSchema,
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('like'),
        value: z.string().max(16_384),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('notLike'),
        value: z.string().max(16_384),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('in'),
        values: z.array(DatabaseScalarSchema).min(1).max(100),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('notIn'),
        values: z.array(DatabaseScalarSchema).min(1).max(100),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('isNull'),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('isNotNull'),
    }).strict(),
    z.object({
        column: DatabaseIdentifierSchema,
        operator: z.literal('between'),
        lower: ComparableDatabaseScalarSchema,
        upper: ComparableDatabaseScalarSchema,
    }).strict(),
]);

export const DatabasePingInputSchema = z.object({}).strict();

export const DatabasePingOutputSchema = z.object({
    driver: DatabaseDriverSchema,
    status: z.literal('connected'),
}).strict();

export const DatabaseInspectSchemaInputSchema = z.object({
    offset: z.number().int().min(0).max(1_000_000).default(0).describe('Tables to skip for pagination when truncated is true.'),
    columnOffset: z.number().int().min(0).max(1_000_000).default(0).describe('Columns to skip in each selected table when columnsTruncated is true.'),
    schema: DatabaseIdentifierSchema.optional().describe('Schema to inspect, for example acme. Omit to use the configured schema or discover accessible application schemas.'),
    tables: z.array(DatabaseIdentifierSchema).max(32).default([]).describe(
        'Specific tables to inspect. An empty list inspects the current database/schema.',
    ),
}).strict();

export const DatabaseColumnSchema = z.object({
    name: z.string().min(1).max(512),
    type: z.string().min(1).max(512),
    nullable: z.boolean(),
    primary: z.boolean(),
    unique: z.boolean(),
    generated: z.boolean(),
}).strict();

export const DatabaseTableSchema = z.object({
    name: z.string().min(1).max(512),
    database: z.string().max(512).nullable(),
    schema: z.string().max(512).nullable(),
    columns: z.array(DatabaseColumnSchema).max(500),
    columnsTruncated: z.boolean(),
}).strict();

export const DatabaseInspectSchemaOutputSchema = z.object({
    driver: DatabaseDriverSchema,
    tables: z.array(DatabaseTableSchema).max(500),
    truncated: z.boolean(),
}).strict();

export const DatabaseSelectInputSchema = z.object({
    table: DatabaseIdentifierSchema.describe(
        'Table name inside the database/schema fixed by the integration connection.',
    ),
    columns: z.array(DatabaseIdentifierSchema).min(1).max(64).optional().describe(
        'Columns to return. Omit to return every column.',
    ),
    filters: z.array(DatabaseFilterSchema).max(32).default([]),
    match: z.enum(['all', 'any']).default('all'),
    orderBy: z.array(z.object({
        column: DatabaseIdentifierSchema,
        direction: z.enum(['asc', 'desc']).default('asc'),
    }).strict()).max(8).default([]),
    distinct: z.boolean().default(false),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).max(1_000_000).default(0),
}).strict();

export const DatabaseJsonValueSchema = z.json();

export const DatabaseSelectOutputSchema = z.object({
    driver: DatabaseDriverSchema,
    rows: z.array(z.record(z.string(), DatabaseJsonValueSchema)).max(500),
    truncated: z.boolean(),
}).strict();

export type DatabaseScalar = z.infer<typeof DatabaseScalarSchema>;
export type DatabaseFilter = z.infer<typeof DatabaseFilterSchema>;
export type DatabaseInspectSchemaInput = z.output<typeof DatabaseInspectSchemaInputSchema>;
export type DatabaseInspectSchemaOutput = z.output<typeof DatabaseInspectSchemaOutputSchema>;
export type DatabaseSelectInput = z.output<typeof DatabaseSelectInputSchema>;
export type DatabaseSelectOutput = z.output<typeof DatabaseSelectOutputSchema>;
export type DatabaseJsonValue = z.infer<typeof DatabaseJsonValueSchema>;

export const DatabaseQueryInputSchema = z.object({
    sql: z.string().trim().min(1).max(100_000).describe(
        'One PostgreSQL statement: SELECT, catalog queries, DML or DDL. Use $1, $2 placeholders for values. Each call has its own connection; transactions cannot span calls.',
    ),
    parameters: z.array(DatabaseScalarSchema).max(256).default([]).describe(
        'Values bound to PostgreSQL positional placeholders; never interpolate user values into SQL.',
    ),
    limit: z.number().int().min(1).max(500).optional().describe(
        'Maximum rows returned to the caller. Does not limit affected rows; add SQL WHERE/LIMIT as needed.',
    ),
}).strict();

export const DatabaseQueryOutputSchema = DatabaseSelectOutputSchema.extend({
    command: z.string().max(128),
    rowCount: z.number().int().nonnegative().nullable().describe(
        'Database-reported affected or selected row count, before output truncation.',
    ),
}).strict();
