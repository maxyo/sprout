import {z} from '@sprout/sdk/package';

export const DatabaseDriverSchema = z.enum([
    'postgres',
    'cockroachdb',
    'mysql',
    'mariadb',
    'mssql',
    'oracle',
    'sap',
]);

const DatabaseHostSchema = z.string()
    .trim()
    .min(1)
    .max(253)
    .refine(
        (value) => !/[\s/@]/u.test(value) && !value.includes('://'),
        'Expected a hostname or IP address without a protocol, path, or credentials.',
    );

const DatabaseNameSchema = z.string().trim().min(1).max(256);

export const DatabaseIntegrationConfigSchema = z.object({
    driver: DatabaseDriverSchema.describe('TypeORM database driver used by this connection.'),
    approvesMode: z.enum(['critical', 'normal']).default('critical').describe(
        'SQL approval mode: critical requires critical approval for every statement; normal allows read-only statements without approval and requires normal approval for other statements.',
    ),
    host: DatabaseHostSchema.describe('Database hostname or IP address.'),
    port: z.number().int().min(1).max(65_535).optional()
        .describe('Database TCP port. Leave empty to use the driver default.'),
    database: DatabaseNameSchema.describe(
        'Database name; for Oracle this is the service name.',
    ),
    schema: z.string().trim().min(1).max(128).optional()
        .describe('Default schema used to qualify model-visible table names.'),
    ssl: z.boolean().default(false).describe('Enable transport encryption.'),
    trustServerCertificate: z.boolean().default(false).describe(
        'Accept a server certificate that is not trusted by the host certificate store.',
    ),
    poolSize: z.number().int().min(1).max(20).default(5)
        .describe('Maximum TypeORM connection-pool size.'),
    connectionTimeoutMs: z.number().int().min(1_000).max(120_000).default(10_000)
        .describe('Maximum time allowed for establishing a database connection.'),
    queryTimeoutMs: z.number().int().min(1_000).max(120_000).default(15_000)
        .describe('Maximum time allowed for one database statement.'),
    maxRows: z.number().int().min(1).max(500).default(100)
        .describe('Maximum rows returned by one SQL query.'),
    maxSchemaTables: z.number().int().min(1).max(500).default(100)
        .describe('Maximum tables returned by schema inspection.'),
    maxSchemaColumnsPerTable: z.number().int().min(1).max(500).default(100)
        .describe('Maximum columns returned for one inspected table.'),
    maxResultBytes: z.number().int().min(1_024).max(4_194_304).default(524_288)
        .describe('Maximum JSON row bytes returned by one SQL query.'),
    maxCellBytes: z.number().int().min(256).max(1_048_576).default(65_536)
        .describe('Maximum UTF-8 bytes retained from one database cell.'),
}).strict();

export const DatabaseCredentialSchema = z.object({
    authType: z.literal('username_password'),
    username: z.string().trim().min(1).max(256),
    password: z.string().min(1).max(16_384),
}).strict();

export type DatabaseDriver = z.infer<typeof DatabaseDriverSchema>;
export type DatabaseIntegrationConfig = z.output<typeof DatabaseIntegrationConfigSchema>;
export type DatabaseCredential = z.output<typeof DatabaseCredentialSchema>;
