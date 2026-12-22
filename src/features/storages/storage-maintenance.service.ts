import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {StorageService} from './storage.service';

const STORAGE_OPERATION_RECONCILIATION_INTERVAL_MS = 30_000;
const STORAGE_HISTORY_CLEANUP_PAGE_SIZE = 500;
const STORAGE_HISTORY_CLEANUP_MAX_PAGES_PER_TICK = 10_000;

@Injectable()
export class StorageMaintenanceService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(StorageMaintenanceService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private lastHistoryCleanupAt: Date | null = null;

    constructor(
        private readonly config: AppConfig,
        private readonly storages: StorageService,
    ) {}

    onApplicationBootstrap(): void {
        void this.tick();
        this.timer = setInterval(
            () => void this.tick(),
            STORAGE_OPERATION_RECONCILIATION_INTERVAL_MS,
        );
        this.timer.unref();
    }

    onApplicationShutdown(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    async tick(now = new Date()): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.storages.releaseExpiredPins(now);
            await this.storages.retryPendingCreates();
            await this.storages.reconcileTerminalWorkflowStorages();
            await this.storages.retryPendingDeletes();
            if (this.config.historyCleanupEnabled && this.shouldCleanupHistory(now)) {
                const cutoff = new Date(now.getTime() - this.config.historyCleanupTtlMs);
                if (await this.drainDeletedHistory(cutoff)) {
                    this.lastHistoryCleanupAt = now;
                }
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Storage maintenance failed: ${message}`);
        } finally {
            this.running = false;
        }
    }

    private shouldCleanupHistory(now: Date): boolean {
        if (!this.lastHistoryCleanupAt) return true;
        const intervalMs = this.config.historyCleanupIntervalMs;
        return now.getTime() - this.lastHistoryCleanupAt.getTime() >= intervalMs;
    }

    private async drainDeletedHistory(cutoff: Date): Promise<boolean> {
        for (let page = 0; page < STORAGE_HISTORY_CLEANUP_MAX_PAGES_PER_TICK; page += 1) {
            const processed = await this.storages.purgeDeletedHistory(
                cutoff,
                STORAGE_HISTORY_CLEANUP_PAGE_SIZE,
            );
            if (!Number.isInteger(processed)
                || processed < 0
                || processed > STORAGE_HISTORY_CLEANUP_PAGE_SIZE) {
                throw new Error(`Storage history cleanup returned an invalid page size: ${processed}.`);
            }
            if (processed < STORAGE_HISTORY_CLEANUP_PAGE_SIZE) return true;
        }
        this.logger.warn(
            `Storage history cleanup reached ${STORAGE_HISTORY_CLEANUP_MAX_PAGES_PER_TICK} pages; `
            + 'remaining expired tombstones will be retried on the next maintenance tick.',
        );
        return false;
    }
}
