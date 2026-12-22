import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {AppConfig} from '../../../src/platform/config/app.config';
import {StorageMaintenanceService} from '../../../src/features/storages/storage-maintenance.service';
import type {StorageService} from '../../../src/features/storages/storage.service';

void test('storage history cleanup drains every expired tombstone page in one scheduled cleanup', async () => {
    const cleanupCalls: Array<{cutoff: Date; limit: number}> = [];
    const pageSizes = [500, 500, 17];
    const storages = {
        releaseExpiredPins: () => Promise.resolve(0),
        retryPendingCreates: () => Promise.resolve(0),
        reconcileTerminalWorkflowStorages: () => Promise.resolve(0),
        retryPendingDeletes: () => Promise.resolve(0),
        purgeDeletedHistory: (cutoff: Date, limit: number) => {
            cleanupCalls.push({cutoff, limit});
            return Promise.resolve(pageSizes.shift() ?? 0);
        },
    } as unknown as StorageService;
    const config = {
        historyCleanupEnabled: true,
        historyCleanupTtlMs: 60_000,
        historyCleanupIntervalMs: 3_600_000,
    } as AppConfig;
    const maintenance = new StorageMaintenanceService(config, storages);
    const now = new Date('2026-07-25T12:00:00.000Z');

    await maintenance.tick(now);
    await maintenance.tick(new Date(now.getTime() + 30_000));

    assert.equal(cleanupCalls.length, 3);
    assert.deepEqual(
        cleanupCalls.map((call) => call.limit),
        [500, 500, 500],
    );
    assert.deepEqual(
        cleanupCalls.map((call) => call.cutoff.toISOString()),
        Array.from({length: 3}, () => '2026-07-25T11:59:00.000Z'),
    );
});
