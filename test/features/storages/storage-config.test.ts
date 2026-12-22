import assert from 'node:assert/strict';
import {test} from 'node:test';

import {DockerStorageBackendService} from '../../../src/features/storages/docker-storage-backend.service';
import {parseDockerStorageConfig} from '../../../src/features/storages/storage.config';
import type {ProcessRunnerService} from '../../../src/platform/process-runner/process-runner.service';
import {createAppConfig} from '../../helpers/config.helper';

void test('Docker storage config accepts trusted driver-specific capacity options', () => {
    assert.deepEqual(
        parseDockerStorageConfig({
            driver: 'quota/plugin:1.0',
            driverOptions: {
                size: '20GiB',
                tier: 'fast',
            },
        }),
        {
            driver: 'quota/plugin:1.0',
            driverOptions: {
                size: '20GiB',
                tier: 'fast',
            },
        },
    );
});

void test('Docker storage config rejects option-like driver names', () => {
    assert.throws(
        () => parseDockerStorageConfig({
            driver: '--host',
            driverOptions: {},
        }),
        /driver/u,
    );
});

void test('Docker storage backend consumes the typed config value directly', () => {
    const config = createAppConfig({
        storagesDocker: {
            driver: 'quota/plugin:1.0',
            driverOptions: {size: '20GiB'},
        },
    });
    const backend = new DockerStorageBackendService(
        config,
        {} as ProcessRunnerService,
    );

    assert.strictEqual(backend.getConfig(), config.storagesDocker);
});
