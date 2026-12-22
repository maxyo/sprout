import {open, readdir, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {
    ApplicationLogLevelSchema,
    ApplicationLogQueryResultSchema,
    ApplicationLogQuerySchema,
    type ApplicationLogEntry,
    type ApplicationLogLevel,
    type ApplicationLogQueryResult,
} from './application-log.contracts';
import {redactStructuredLogRecord} from './log-redaction';
import {APPLICATION_LOG_FILE_PREFIX} from './application-log-paths';

const DEFAULT_RESULT_BYTES = 256 * 1024;
const DEFAULT_SCAN_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_BUFFERED_LINES = 10_000;
const TRUNCATION_MARKER = '…[truncated]';

export interface ApplicationLogReaderOptions {
    directory: string;
    filePrefix?: string;
    maxResultBytes?: number;
    maxScanBytes?: number;
}

interface LogFile {
    path: string;
    modifiedAt: number;
    name: string;
}

interface FileTailResult {
    lines: string[];
    bytesRead: number;
    truncated: boolean;
}

export class ApplicationLogReader {
    private readonly directory: string;
    private readonly filePrefix: string;
    private readonly maxResultBytes: number;
    private readonly maxScanBytes: number;

    constructor(options: ApplicationLogReaderOptions) {
        this.directory = path.resolve(options.directory);
        this.filePrefix = options.filePrefix ?? APPLICATION_LOG_FILE_PREFIX;
        this.maxResultBytes = options.maxResultBytes ?? DEFAULT_RESULT_BYTES;
        this.maxScanBytes = options.maxScanBytes ?? DEFAULT_SCAN_BYTES;
        if (this.filePrefix.length === 0 || path.basename(this.filePrefix) !== this.filePrefix) {
            throw new Error('Application log file prefix must be a non-empty basename.');
        }
        if (!Number.isSafeInteger(this.maxResultBytes) || this.maxResultBytes < 1024
            || this.maxResultBytes > DEFAULT_RESULT_BYTES) {
            throw new Error(`Application log result byte limit must be between 1024 and ${DEFAULT_RESULT_BYTES}.`);
        }
        if (!Number.isSafeInteger(this.maxScanBytes) || this.maxScanBytes < READ_CHUNK_BYTES) {
            throw new Error(`Application log scan byte limit must be at least ${READ_CHUNK_BYTES}.`);
        }
    }

    async read(input: unknown): Promise<ApplicationLogQueryResult> {
        const query = ApplicationLogQuerySchema.parse(input);
        const files = await this.listLogFiles();
        const entries: ApplicationLogEntry[] = [];
        const sinceMs = query.since ? Date.parse(query.since) : null;
        const contains = query.contains?.toLowerCase();
        const levels = query.levels ? new Set<ApplicationLogLevel>(query.levels) : null;
        let scannedFiles = 0;
        let scannedBytes = 0;
        let resultBytes = 0;
        let truncated = false;

        fileLoop:
        for (const file of files) {
            const remainingScanBytes = this.maxScanBytes - scannedBytes;
            if (remainingScanBytes <= 0) {
                truncated = true;
                break;
            }
            let tail: FileTailResult;
            try {
                tail = await readFileTail(file.path, remainingScanBytes);
            } catch (error: unknown) {
                if (isNodeError(error) && error.code === 'ENOENT') continue;
                throw error;
            }
            scannedFiles += 1;
            scannedBytes += tail.bytesRead;
            truncated ||= tail.truncated;

            for (const line of tail.lines) {
                const entry = parseLogEntry(line);
                if (sinceMs !== null) {
                    if (entry.timestamp === null || Date.parse(entry.timestamp) < sinceMs) continue;
                }
                if (levels !== null && (entry.level === null || !levels.has(entry.level))) continue;
                if (contains !== undefined && !entryMatches(entry, contains)) continue;

                const remainingResultBytes = this.maxResultBytes - resultBytes;
                const fitted = fitEntry(entry, remainingResultBytes);
                if (!fitted) {
                    truncated = true;
                    break fileLoop;
                }
                entries.push(fitted.entry);
                resultBytes += fitted.bytes;
                truncated ||= fitted.entry.truncated;
                if (entries.length >= query.limit) {
                    truncated = true;
                    break fileLoop;
                }
            }
        }

        return ApplicationLogQueryResultSchema.parse({
            entries,
            scannedFiles,
            scannedBytes,
            resultBytes,
            truncated,
        });
    }

    private async listLogFiles(): Promise<LogFile[]> {
        let entries;
        try {
            entries = await readdir(this.directory, {withFileTypes: true});
        } catch (error: unknown) {
            if (isNodeError(error) && error.code === 'ENOENT') return [];
            throw error;
        }
        const root = await realpath(this.directory);
        const candidates = entries.filter((entry) => (
            entry.isFile() && isLogFileName(entry.name, this.filePrefix)
        ));
        const files = await Promise.all(candidates.map(async (entry): Promise<LogFile | null> => {
            try {
                const candidatePath = path.join(this.directory, entry.name);
                const resolved = await realpath(candidatePath);
                if (!isWithinDirectory(root, resolved)) return null;
                const metadata = await stat(resolved);
                if (!metadata.isFile()) return null;
                return {path: resolved, modifiedAt: metadata.mtimeMs, name: entry.name};
            } catch (error: unknown) {
                if (isNodeError(error) && error.code === 'ENOENT') return null;
                throw error;
            }
        }));
        return files
            .filter((file): file is LogFile => file !== null)
            .sort((left, right) => right.modifiedAt - left.modifiedAt || right.name.localeCompare(left.name));
    }
}

async function readFileTail(filePath: string, maxBytes: number): Promise<FileTailResult> {
    const handle = await open(filePath, 'r');
    try {
        const metadata = await handle.stat();
        let position = metadata.size;
        let bytesRead = 0;
        let carry = Buffer.alloc(0);
        const lines: string[] = [];
        let lineLimitReached = false;

        while (position > 0 && bytesRead < maxBytes && lines.length < MAX_BUFFERED_LINES) {
            const length = Math.min(READ_CHUNK_BYTES, position, maxBytes - bytesRead);
            const start = position - length;
            const chunk = Buffer.allocUnsafe(length);
            const read = await handle.read(chunk, 0, length, start);
            if (read.bytesRead === 0) break;
            position = start;
            bytesRead += read.bytesRead;
            const combined = Buffer.concat([chunk.subarray(0, read.bytesRead), carry]);
            let lineEnd = combined.length;
            for (let index = combined.length - 1; index >= 0; index -= 1) {
                if (combined[index] !== 0x0a) continue;
                if (lineEnd > index + 1) {
                    lines.push(decodeLine(combined.subarray(index + 1, lineEnd)));
                    if (lines.length >= MAX_BUFFERED_LINES) {
                        lineLimitReached = true;
                        break;
                    }
                }
                lineEnd = index;
            }
            carry = combined.subarray(0, lineEnd);
        }
        if (position === 0 && carry.length > 0 && lines.length < MAX_BUFFERED_LINES) {
            lines.push(decodeLine(carry));
        }
        return {
            lines,
            bytesRead,
            truncated: position > 0 || lineLimitReached,
        };
    } finally {
        await handle.close();
    }
}

function parseLogEntry(line: string): ApplicationLogEntry {
    const parsed = parseRecord(line);
    if (!parsed) {
        return {
            timestamp: null,
            level: null,
            message: line,
            malformed: true,
            truncated: false,
            record: null,
        };
    }
    const record = redactStructuredLogRecord(parsed);
    const logger = readLogger(record);
    return {
        timestamp: readTimestamp(record),
        level: readLevel(record),
        ...(logger ? {logger} : {}),
        message: readMessage(record),
        malformed: false,
        truncated: false,
        record,
    };
}

function fitEntry(
    entry: ApplicationLogEntry,
    availableBytes: number,
): {entry: ApplicationLogEntry; bytes: number} | null {
    if (availableBytes <= 0) return null;
    const fullBytes = serializedBytes(entry);
    if (fullBytes <= availableBytes) return {entry, bytes: fullBytes};
    const withoutRecord: ApplicationLogEntry = {
        ...entry,
        message: TRUNCATION_MARKER,
        record: null,
        truncated: true,
    };
    if (serializedBytes(withoutRecord) > availableBytes) return null;
    let low = 0;
    let high = entry.message.length;
    let fitted = withoutRecord;
    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate: ApplicationLogEntry = {
            ...withoutRecord,
            message: safeStringPrefix(entry.message, middle) + TRUNCATION_MARKER,
        };
        if (serializedBytes(candidate) <= availableBytes) {
            fitted = candidate;
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }
    return {entry: fitted, bytes: serializedBytes(fitted)};
}

function parseRecord(line: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(line);
        return isRecord(value) ? value : null;
    } catch {
        return null;
    }
}

function readTimestamp(record: Readonly<Record<string, unknown>>): string | null {
    const value = record['@timestamp'];
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
    return new Date(value).toISOString();
}

function readLevel(record: Readonly<Record<string, unknown>>): ApplicationLogLevel | null {
    const dotted = record['log.level'];
    const nestedLog = isRecord(record.log) ? record.log.level : undefined;
    const parsed = ApplicationLogLevelSchema.safeParse(dotted ?? nestedLog);
    return parsed.success ? parsed.data : null;
}

function readLogger(record: Readonly<Record<string, unknown>>): string | undefined {
    const nestedLog = isRecord(record.log) ? record.log.logger : undefined;
    for (const value of [record['log.logger'], nestedLog, record.logger, record.module]) {
        if (typeof value === 'string' && value.length > 0) return value;
    }
    return undefined;
}

function readMessage(record: Readonly<Record<string, unknown>>): string {
    if (typeof record.message === 'string') return record.message;
    return JSON.stringify(record);
}

function entryMatches(entry: ApplicationLogEntry, contains: string): boolean {
    return JSON.stringify(entry).toLowerCase().includes(contains);
}

function safeStringPrefix(value: string, length: number): string {
    const prefix = value.slice(0, length);
    const finalCodeUnit = prefix.charCodeAt(prefix.length - 1);
    return finalCodeUnit >= 0xD800 && finalCodeUnit <= 0xDBFF
        ? prefix.slice(0, -1)
        : prefix;
}

function serializedBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value));
}

function decodeLine(buffer: Buffer): string {
    const end = buffer.at(-1) === 0x0d ? buffer.length - 1 : buffer.length;
    return buffer.subarray(0, end).toString('utf8');
}

function isLogFileName(name: string, prefix: string): boolean {
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(
        `^${escapedPrefix}\\.(?:\\d+|\\d{4}-\\d{2}-\\d{2}(?:-\\d{2})?\\.\\d+)\\.log$`,
        'u',
    ).test(name);
}

function isWithinDirectory(directory: string, candidate: string): boolean {
    const relative = path.relative(directory, candidate);
    return relative.length > 0 && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
    return value instanceof Error && 'code' in value;
}
