import {inspect} from 'node:util';
import type {
    INestApplication,
    LoggerService,
    LogLevel,
    OnApplicationShutdown,
} from '@nestjs/common';
import {AppConfig} from '../config/app.config';
import {ApplicationFileLogStatusService} from './application-file-log-status.service';
import {resolveApplicationLogDirectory} from './application-log-paths';
import type {ApplicationLogEvent, FileLogSinkStatus} from './application-log.contracts';
import {
    APPLICATION_LOG_LEVEL_PRIORITY,
    resolveApplicationLogLevel,
    type ApplicationLogSeverity,
} from './log-level';
import {redactStructuredLogValue} from './log-redaction';
import {
    createDisabledApplicationFileLogSink,
    createPinoRotatingFileLogSink,
    type ApplicationFileLogSink,
} from './pino-rotating-file-log-sink';

export function applyAppLogger(app: INestApplication): CompositeApplicationLogger {
    const config = app.get(AppConfig);
    const serviceName = process.env.APP_NAME ?? 'sprout';
    const consoleLogger = new ApplicationJsonLogger({
        level: config.logLevel,
        serviceName,
    });
    const status = app.get(ApplicationFileLogStatusService);
    const fileSink = config.logFileEnabled
        ? createPinoRotatingFileLogSink({
            directory: resolveApplicationLogDirectory(config.logFileDirectory, config.storagePath),
            level: resolveApplicationLogLevel(config.logLevel),
            serviceName,
            maxSize: config.logFileMaxSize,
            frequency: config.logFileFrequency,
            retainedFiles: config.logFileRetainedFiles,
        }, status)
        : createDisabledApplicationFileLogSink(status);
    const logger = new CompositeApplicationLogger(consoleLogger, fileSink, status);
    status.registerShutdownHandler(() => logger.close());
    app.useLogger(logger);
    return logger;
}

type LogWriter = (line: string) => void;
type ApplicationJsonLoggerOptions = {
    level: string;
    serviceName: string;
    stdout?: LogWriter;
    stderr?: LogWriter;
};
type NestLogMethod = 'log' | 'error' | 'warn' | 'debug' | 'verbose' | 'fatal';
const METHOD_SEVERITY: Record<NestLogMethod, ApplicationLogSeverity> = {
    log: 'info',
    error: 'error',
    warn: 'warn',
    debug: 'debug',
    verbose: 'trace',
    fatal: 'fatal',
};

export class ApplicationJsonLogger implements LoggerService {
    private readonly minPriority: number;
    private readonly serviceName: string;
    private readonly stdout: LogWriter;
    private readonly stderr: LogWriter;

    constructor(options: ApplicationJsonLoggerOptions) {
        this.minPriority = APPLICATION_LOG_LEVEL_PRIORITY[resolveApplicationLogLevel(options.level)];
        this.serviceName = options.serviceName;
        this.stdout = options.stdout ?? ((line) => process.stdout.write(`${line}\n`));
        this.stderr = options.stderr ?? ((line) => process.stderr.write(`${line}\n`));
    }

    log(message: unknown, ...optionalParams: unknown[]): void {
        this.write('log', message, optionalParams);
    }

    error(message: unknown, ...optionalParams: unknown[]): void {
        this.write('error', message, optionalParams);
    }

    warn(message: unknown, ...optionalParams: unknown[]): void {
        this.write('warn', message, optionalParams);
    }

    debug(message: unknown, ...optionalParams: unknown[]): void {
        this.write('debug', message, optionalParams);
    }

    verbose(message: unknown, ...optionalParams: unknown[]): void {
        this.write('verbose', message, optionalParams);
    }

    fatal(message: unknown, ...optionalParams: unknown[]): void {
        this.write('fatal', message, optionalParams);
    }

    private write(method: NestLogMethod, message: unknown, optionalParams: unknown[]): void {
        const severity = METHOD_SEVERITY[method];
        if (APPLICATION_LOG_LEVEL_PRIORITY[severity] < this.minPriority) return;
        const error = toErrorObject(method, message, optionalParams);
        const record = {
            '@timestamp': new Date().toISOString(),
            ecs: {version: '8.11.0'},
            service: {name: this.serviceName},
            log: {
                level: severity,
                logger: resolveContext(optionalParams),
            },
            process: {
                pid: process.pid,
            },
            message: formatLogMessage(message),
            ...(error ? {error} : {}),
        };
        const line = JSON.stringify(record);
        if (severity === 'error' || severity === 'fatal') {
            this.stderr(line);
            return;
        }
        this.stdout(line);
    }
}

type BootstrapLoggerOptions = {
    serviceName?: string;
    stdout?: LogWriter;
    stderr?: LogWriter;
};

export function createBootstrapLogger(
    options: BootstrapLoggerOptions = {},
): ApplicationJsonLogger {
    return new ApplicationJsonLogger({
        level: 'info',
        serviceName: options.serviceName ?? process.env.APP_NAME ?? 'sprout',
        ...(options.stdout ? {stdout: options.stdout} : {}),
        ...(options.stderr ? {stderr: options.stderr} : {}),
    });
}

export class CompositeApplicationLogger implements LoggerService, OnApplicationShutdown {
    constructor(
        private readonly consoleLogger: LoggerService,
        private readonly fileSink: ApplicationFileLogSink,
        private readonly fileStatus: ApplicationFileLogStatusService,
    ) {}

    log(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.log(message, ...optionalParams);
        this.writeFile('log', message, optionalParams);
    }

    error(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.error(message, ...optionalParams);
        this.writeFile('error', message, optionalParams);
    }

    warn(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.warn(message, ...optionalParams);
        this.writeFile('warn', message, optionalParams);
    }

    debug(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.debug?.(message, ...optionalParams);
        this.writeFile('debug', message, optionalParams);
    }

    verbose(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.verbose?.(message, ...optionalParams);
        this.writeFile('verbose', message, optionalParams);
    }

    fatal(message: unknown, ...optionalParams: unknown[]): void {
        this.consoleLogger.fatal?.(message, ...optionalParams);
        this.writeFile('fatal', message, optionalParams);
    }

    setLogLevels(levels: LogLevel[]): void {
        this.consoleLogger.setLogLevels?.(levels);
    }

    getFileSinkStatus(): FileLogSinkStatus {
        return this.fileStatus.getStatus();
    }

    onApplicationShutdown(): Promise<void> {
        return this.close();
    }

    close(): Promise<void> {
        return this.fileSink.close();
    }

    private writeFile(method: NestLogMethod, message: unknown, optionalParams: readonly unknown[]): void {
        try {
            const logger = resolveContext(optionalParams);
            const error = toErrorObject(method, message, optionalParams);
            const event: ApplicationLogEvent = {
                level: METHOD_SEVERITY[method],
                message: formatLogMessage(redactStructuredLogValue(message)),
                ...(logger ? {logger} : {}),
                ...(error ? {error} : {}),
            };
            this.fileSink.write(event);
        } catch {
            this.fileStatus.markFailure('write_failed');
        }
    }
}

function formatLogMessage(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.message;
    if (typeof value === 'bigint') return value.toString();
    if (value === undefined) return '';
    try {
        return JSON.stringify(value);
    } catch {
        return inspect(value, {depth: 3, breakLength: Infinity});
    }
}

function resolveContext(optionalParams: readonly unknown[]): string | undefined {
    const last = optionalParams.at(-1);
    return typeof last === 'string' && last.trim().length > 0 ? last : undefined;
}

function toErrorObject(
    method: NestLogMethod,
    message: unknown,
    optionalParams: readonly unknown[],
): {message: string; type?: string; stack_trace?: string} | null {
    if (message instanceof Error) {
        return {
            message: message.message,
            type: message.name,
            ...(message.stack ? {stack_trace: message.stack} : {}),
        };
    }
    if (method !== 'error' && method !== 'fatal') return null;
    const stack = optionalParams.find((entry) => typeof entry === 'string' && entry.includes('\n'));
    return {
        message: formatLogMessage(message),
        ...(typeof stack === 'string' ? {stack_trace: stack} : {}),
    };
}
