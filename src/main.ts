import 'reflect-metadata';
import type {LoggerService} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import type {NestExpressApplication} from '@nestjs/platform-express';
import {AppModule} from './app/app.module';
import {AppConfig} from './platform/config/app.config';
import {startRuntimeHeartbeat} from './platform/process-supervisor/runtime-heartbeat';
import {applyPanelStaticAssets} from './features/panel/panel-static';
import {
    applyAppLogger,
    createBootstrapLogger,
} from './platform/observability/logger';

const SHUTDOWN_GRACE_MS = 10_000;
let bootstrapLogger: LoggerService = createBootstrapLogger();

function setupRejectionsHandling(getLogger: () => LoggerService): void {
    process.on('unhandledRejection', (reason) => {
        const detail = reason instanceof Error
            ? `${reason.message}\n${reason.stack ?? ''}`
            : String(reason);
        getLogger().error(`UNHANDLED REJECTION — ${detail}`, 'Bootstrap');
    });
    process.on('uncaughtException', (error) => {
        getLogger().error(
            `UNCAUGHT EXCEPTION — ${error.message}\n${error.stack ?? ''}`,
            'Bootstrap',
        );
    });
    process.on('warning', (warning) => {
        // Node emits PromiseRejectionHandledWarning and others here. Surface
        // them so we know if a deferred rejection got handled too late.
        getLogger().warn(
            `Node warning [${warning.name}]: ${warning.message}\n${warning.stack ?? ''}`,
            'Bootstrap',
        );
    });
}

async function main(): Promise<void> {
    setupRejectionsHandling(() => bootstrapLogger);

    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
        rawBody: true,
        bufferLogs: true,
        bodyParser: false,
    });
    app.enableShutdownHooks();
    bootstrapLogger = applyAppLogger(app);

    try {
        const configService = app.get<AppConfig>(AppConfig);
        applyPanelStaticAssets(app, configService);
        const port = configService.appHttpPort;
        app.useBodyParser('json', {limit: configService.appHttpBodyLimitBytes});
        app.useBodyParser('urlencoded', {
            limit: configService.appHttpBodyLimitBytes,
            extended: true,
        });
        await app.listen(port);
        startRuntimeHeartbeat();

        bootstrapLogger.log(`Sprout is listening on port ${port}`, 'Bootstrap');

        const installForceExit = (signal: NodeJS.Signals): void => {
            process.once(signal, () => {
                bootstrapLogger.warn(
                    `Received ${signal} — initiating graceful shutdown.`,
                    'Bootstrap',
                );
                const timer = setTimeout(() => {
                    bootstrapLogger.warn(
                        `Forcing process.exit after ${SHUTDOWN_GRACE_MS}ms — graceful shutdown still in progress.`,
                        'Bootstrap',
                    );
                    process.exit(0);
                }, SHUTDOWN_GRACE_MS);
                if (typeof timer.unref === 'function') timer.unref();
            });
        };
        installForceExit('SIGTERM');
        installForceExit('SIGINT');
    } catch (error: unknown) {
        try {
            await app.close();
        } catch {}
        bootstrapLogger = createBootstrapLogger();
        throw error;
    }
}

void main().catch((error: unknown) => {
    if (bootstrapLogger.fatal) {
        bootstrapLogger.fatal(error, 'Bootstrap');
    } else {
        bootstrapLogger.error(error, 'Bootstrap');
    }
    process.exit(1);
});
