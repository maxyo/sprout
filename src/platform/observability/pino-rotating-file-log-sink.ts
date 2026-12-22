import {createRequire} from 'node:module';
import {
    chmodSync,
    closeSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    unlinkSync,
} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {ecsFormat} from '@elastic/ecs-pino-format';
import pino, {type Logger as PinoLogger} from 'pino';
import type ThreadStream from 'thread-stream';
import {z} from 'zod';
import type {ApplicationFileLogStatusService} from './application-file-log-status.service';
import type {ApplicationLogEvent} from './application-log.contracts';
import {APPLICATION_LOG_FILE_PREFIX} from './application-log-paths';

const LogSizeSchema = z.union([
    z.number().positive(),
    z.string().trim().regex(/^\d+(?:\.\d+)?(?:[kmg])?$/iu),
]);

const LogFrequencySchema = z.union([
    z.enum(['daily', 'hourly']),
    z.number().int().positive(),
]);

export const RotatingFileLogSinkOptionsSchema = z.object({
    directory: z.string().trim().min(1),
    filePrefix: z.string().trim().regex(/^[a-zA-Z0-9_-]+$/u).default(APPLICATION_LOG_FILE_PREFIX),
    level: z.string().trim().min(1),
    serviceName: z.string().trim().min(1),
    maxSize: LogSizeSchema.default('20m'),
    frequency: LogFrequencySchema.default('daily'),
    retainedFiles: z.number().int().min(0).max(365).default(7),
}).strict();

export type RotatingFileLogSinkOptions = z.input<typeof RotatingFileLogSinkOptionsSchema>;

interface PinoRollOptions {
    file: string;
    size: string | number;
    frequency: 'daily' | 'hourly' | number;
    mkdir: true;
    mode: number;
    limit: {
        count: number;
        removeOtherLogFiles: true;
    };
    dateFormat?: string;
}

interface ManagedThreadStream extends ThreadStream {
    readonly closed: boolean;
    readonly destroyed: boolean;
    unref(): void;
}

export interface ApplicationFileLogSink {
    write(event: ApplicationLogEvent): void;
    close(): Promise<void>;
}

export function createPinoRotatingFileLogSink(
    rawOptions: RotatingFileLogSinkOptions,
    status: ApplicationFileLogStatusService,
): ApplicationFileLogSink {
    const options = RotatingFileLogSinkOptionsSchema.parse(rawOptions);
    try {
        assertDirectoryWritable(options.directory);
        pruneApplicationLogFilesAtStartup(options);
        return new PinoRotatingFileLogSink(options, status);
    } catch {
        status.markFailure('initialization_failed');
        return new NoopApplicationFileLogSink();
    }
}

export function createDisabledApplicationFileLogSink(
    status: ApplicationFileLogStatusService,
): ApplicationFileLogSink {
    status.markDisabled();
    return new NoopApplicationFileLogSink();
}

class PinoRotatingFileLogSink implements ApplicationFileLogSink {
    private readonly logger: PinoLogger;
    private readonly transport: ManagedThreadStream;
    private closed = false;
    private ready = false;
    private failed = false;
    private closing = false;
    private endRequested = false;
    private pendingWriteAt: Date | null = null;

    constructor(
        options: z.output<typeof RotatingFileLogSinkOptionsSchema>,
        private readonly status: ApplicationFileLogStatusService,
    ) {
        const transportOptions: PinoRollOptions = {
            file: path.join(path.resolve(options.directory), options.filePrefix),
            size: options.maxSize,
            frequency: options.frequency,
            mkdir: true,
            mode: 0o600,
            limit: {
                count: pinoRollFileLimitForRetainedArchives(options.retainedFiles),
                removeOtherLogFiles: true,
            },
            ...(options.frequency === 'daily' ? {dateFormat: 'yyyy-MM-dd'} : {}),
            ...(options.frequency === 'hourly' ? {dateFormat: 'yyyy-MM-dd-HH'} : {}),
        };
        const requireFromHere = createRequire(__filename);
        this.transport = pino.transport<PinoRollOptions>({
            target: requireFromHere.resolve('pino-roll'),
            options: transportOptions,
        }) as ManagedThreadStream;
        this.transport.once('ready', () => {
            if (this.failed) return;
            this.ready = true;
            this.status.markStarted();
            if (this.pendingWriteAt) this.status.markWrite(this.pendingWriteAt);
            this.pendingWriteAt = null;
        });
        this.transport.on('error', () => {
            this.handleTransportFailure();
        });
        this.logger = pino({
            ...ecsFormat({
                serviceName: options.serviceName,
                apmIntegration: false,
            }),
            level: normalizePinoLevel(options.level),
        }, this.transport);
    }

    write(event: ApplicationLogEvent): void {
        if (this.closed || this.failed || !this.logger.isLevelEnabled(event.level)) return;
        try {
            const fields = {
                ...(event.logger ? {'log.logger': event.logger} : {}),
                ...(event.error?.message ? {'error.message': event.error.message} : {}),
                ...(event.error?.type ? {'error.type': event.error.type} : {}),
                ...(event.error?.stack_trace ? {'error.stack_trace': event.error.stack_trace} : {}),
            };
            this.logger[event.level](fields, event.message);
            const writtenAt = new Date();
            if (this.ready) {
                this.status.markWrite(writtenAt);
            } else {
                this.pendingWriteAt = writtenAt;
            }
        } catch {
            this.handleTransportFailure();
        }
    }

    close(): Promise<void> {
        if (this.closed) return Promise.resolve();
        this.closed = true;
        this.closing = true;
        if (!this.failed && !this.transport.closed && !this.transport.destroyed) {
            try {
                this.transport.flushSync();
            } catch {
                this.failed = true;
                this.status.markFailure('flush_failed');
            }
        }
        if (this.transport.closed || this.transport.destroyed) return Promise.resolve();
        return new Promise((resolve) => {
            let settled = false;
            const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                this.transport.off('close', finish);
                this.transport.off('error', finish);
                resolve();
            };
            const timeout = setTimeout(() => {
                this.status.markFailure('close_failed');
                this.transport.unref();
                finish();
            }, 5_000);
            this.transport.once('close', finish);
            this.transport.once('error', finish);
            if (!this.requestTransportEnd()) {
                finish();
            }
        });
    }

    private handleTransportFailure(): void {
        if (this.failed) return;
        this.failed = true;
        this.pendingWriteAt = null;
        this.status.markFailure(this.closing ? 'close_failed' : this.ready ? 'write_failed' : 'initialization_failed');
        this.requestTransportEnd();
        this.transport.unref();
    }

    private requestTransportEnd(): boolean {
        if (this.endRequested) return true;
        this.endRequested = true;
        try {
            this.transport.end();
            return true;
        } catch {
            this.status.markFailure('close_failed');
            this.transport.unref();
            return false;
        }
    }
}

class NoopApplicationFileLogSink implements ApplicationFileLogSink {
    write(): void {}

    close(): Promise<void> {
        return Promise.resolve();
    }
}

function normalizePinoLevel(value: string): string {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'verbose') return 'trace';
    if (normalized === 'log') return 'info';
    if (normalized === 'warning') return 'warn';
    if (['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'].includes(normalized)) {
        return normalized;
    }
    return 'info';
}

export function pinoRollFileLimitForRetainedArchives(retainedArchives: number): number {
    return retainedArchives + 1;
}

function assertDirectoryWritable(directory: string): void {
    const resolved = path.resolve(directory);
    mkdirSync(resolved, {recursive: true});
    chmodSync(resolved, 0o700);
    const probe = path.join(resolved, `.sprout-write-probe-${process.pid}-${randomUUID()}`);
    let descriptor: number | null = null;
    let cleanupError: Error | null = null;
    try {
        descriptor = openSync(probe, 'wx', 0o600);
    } finally {
        if (descriptor !== null) closeSync(descriptor);
        try {
            unlinkSync(probe);
        } catch (error: unknown) {
            if (descriptor !== null) {
                cleanupError = error instanceof Error
                    ? error
                    : new Error('Failed to remove the log directory write probe.');
            }
        }
    }
    if (cleanupError !== null) throw cleanupError;
}

interface StartupLogFile {
    name: string;
    path: string;
    period: string | null;
    number: number;
    birthtimeMs: number;
    modifiedAt: number;
}

function pruneApplicationLogFilesAtStartup(
    options: z.output<typeof RotatingFileLogSinkOptionsSchema>,
    now: Date = new Date(),
): void {
    const directory = path.resolve(options.directory);
    const pattern = applicationLogFilePattern(options.filePrefix, options.frequency);
    const files: StartupLogFile[] = [];
    for (const name of readdirSync(directory)) {
        const match = pattern.exec(name);
        if (!match) continue;
        const filePath = path.join(directory, name);
        const metadata = lstatSync(filePath);
        if (!metadata.isFile() || metadata.nlink !== 1) continue;
        chmodSync(filePath, 0o600);
        const numberValue = options.frequency === 'daily' || options.frequency === 'hourly'
            ? match[2]
            : match[1];
        const number = Number(numberValue);
        if (!Number.isSafeInteger(number) || number < 1) continue;
        files.push({
            name,
            path: filePath,
            period: options.frequency === 'daily' || options.frequency === 'hourly'
                ? match[1]
                : null,
            number,
            birthtimeMs: metadata.birthtimeMs,
            modifiedAt: metadata.mtimeMs,
        });
    }
    files.sort(compareStartupLogFiles);
    const reusableActiveExists = files.some((file) => isReusableActiveFile(file, options.frequency, now));
    const keepCount = options.retainedFiles + (reusableActiveExists ? 1 : 0);
    for (const file of files.slice(0, Math.max(0, files.length - keepCount))) {
        unlinkSync(file.path);
    }
}

function applicationLogFilePattern(
    prefix: string,
    frequency: 'daily' | 'hourly' | number,
): RegExp {
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (frequency === 'daily') {
        return new RegExp(`^${escapedPrefix}\\.(\\d{4}-\\d{2}-\\d{2})\\.(\\d+)\\.log$`, 'u');
    }
    if (frequency === 'hourly') {
        return new RegExp(`^${escapedPrefix}\\.(\\d{4}-\\d{2}-\\d{2}-\\d{2})\\.(\\d+)\\.log$`, 'u');
    }
    return new RegExp(`^${escapedPrefix}\\.(\\d+)\\.log$`, 'u');
}

function compareStartupLogFiles(left: StartupLogFile, right: StartupLogFile): number {
    const periodOrder = (left.period ?? '').localeCompare(right.period ?? '');
    if (periodOrder !== 0) return periodOrder;
    if (left.number !== right.number) return left.number - right.number;
    if (left.modifiedAt !== right.modifiedAt) return left.modifiedAt - right.modifiedAt;
    return left.name.localeCompare(right.name);
}

function isReusableActiveFile(
    file: StartupLogFile,
    frequency: 'daily' | 'hourly' | number,
    now: Date,
): boolean {
    if (frequency === 'daily') return file.period === formatLocalPeriod(now, false);
    if (frequency === 'hourly') return file.period === formatLocalPeriod(now, true);
    const intervalStart = now.getTime() - now.getTime() % frequency;
    return file.birthtimeMs >= intervalStart;
}

function formatLocalPeriod(value: Date, includeHour: boolean): string {
    const date = [
        value.getFullYear(),
        String(value.getMonth() + 1).padStart(2, '0'),
        String(value.getDate()).padStart(2, '0'),
    ].join('-');
    return includeHour ? `${date}-${String(value.getHours()).padStart(2, '0')}` : date;
}
