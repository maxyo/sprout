import {z} from 'zod';

export const APPLICATION_LOG_LEVELS = [
    'trace',
    'debug',
    'info',
    'warn',
    'error',
    'fatal',
] as const;

export const ApplicationLogLevelSchema = z.enum(APPLICATION_LOG_LEVELS);
export type ApplicationLogLevel = z.infer<typeof ApplicationLogLevelSchema>;

export const ApplicationLogQuerySchema = z.object({
    since: z.iso.datetime().optional(),
    levels: z.array(ApplicationLogLevelSchema).max(APPLICATION_LOG_LEVELS.length).optional(),
    contains: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(500).default(200),
}).strict();

export type ApplicationLogQuery = z.infer<typeof ApplicationLogQuerySchema>;
export type ApplicationLogQueryInput = z.input<typeof ApplicationLogQuerySchema>;

export const ApplicationLogEntrySchema = z.object({
    timestamp: z.iso.datetime().nullable(),
    level: ApplicationLogLevelSchema.nullable(),
    logger: z.string().optional(),
    message: z.string(),
    malformed: z.boolean(),
    truncated: z.boolean(),
    record: z.record(z.string(), z.unknown()).nullable(),
}).strict();

export type ApplicationLogEntry = z.infer<typeof ApplicationLogEntrySchema>;

export const ApplicationLogQueryResultSchema = z.object({
    entries: z.array(ApplicationLogEntrySchema).max(500),
    scannedFiles: z.number().int().nonnegative(),
    scannedBytes: z.number().int().nonnegative(),
    resultBytes: z.number().int().nonnegative().max(256 * 1024),
    truncated: z.boolean(),
}).strict();

export type ApplicationLogQueryResult = z.infer<typeof ApplicationLogQueryResultSchema>;

export const FileLogSinkStatusSchema = z.object({
    status: z.enum(['disabled', 'up', 'degraded']),
    lastWriteAt: z.iso.datetime().optional(),
    lastErrorAt: z.iso.datetime().optional(),
    errorCode: z.enum([
        'initialization_failed',
        'write_failed',
        'flush_failed',
        'close_failed',
    ]).optional(),
}).strict();

export type FileLogSinkStatus = z.infer<typeof FileLogSinkStatusSchema>;

export interface ApplicationLogEvent {
    level: ApplicationLogLevel;
    message: string;
    logger?: string;
    error?: {
        message: string;
        type?: string;
        stack_trace?: string;
    };
}
