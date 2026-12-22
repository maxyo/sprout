import {Injectable, type OnApplicationShutdown} from '@nestjs/common';
import {
    FileLogSinkStatusSchema,
    type FileLogSinkStatus,
} from './application-log.contracts';

@Injectable()
export class ApplicationFileLogStatusService implements OnApplicationShutdown {
    private value: FileLogSinkStatus = {status: 'disabled'};
    private shutdownHandler: (() => Promise<void>) | null = null;

    getStatus(): FileLogSinkStatus {
        return FileLogSinkStatusSchema.parse({...this.value});
    }

    markStarted(): void {
        this.value = {status: 'up'};
    }

    markWrite(at: Date = new Date()): void {
        if (this.value.status === 'degraded') {
            this.value = {
                ...this.value,
                lastWriteAt: at.toISOString(),
            };
            return;
        }
        this.value = {
            status: 'up',
            lastWriteAt: at.toISOString(),
        };
    }

    markFailure(
        errorCode: Exclude<FileLogSinkStatus['errorCode'], undefined>,
        at: Date = new Date(),
    ): void {
        this.value = {
            status: 'degraded',
            ...(this.value.lastWriteAt ? {lastWriteAt: this.value.lastWriteAt} : {}),
            lastErrorAt: at.toISOString(),
            errorCode,
        };
    }

    markDisabled(): void {
        this.value = {status: 'disabled'};
    }

    registerShutdownHandler(handler: () => Promise<void>): void {
        this.shutdownHandler = handler;
    }

    onApplicationShutdown(): Promise<void> {
        return this.shutdownHandler?.() ?? Promise.resolve();
    }
}
