import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {AppConfig} from '../../../src/platform/config/app.config';
import {AppConfigModule, RAW_CONFIG} from '../../../src/platform/config/app-config.module';

const REQUIRED_CONFIG = {
    'sprout/integration.encryptionKey': Buffer.alloc(32, 7).toString('base64'),
    'sprout/llm.runtimeDockerImage': 'registry.example.com/sprout-worker:test',
};

void test('AppConfig provider validates populated values before they are injected', async () => {
    const module = await Test.createTestingModule({imports: [AppConfigModule]})
        .overrideProvider(RAW_CONFIG)
        .useValue(REQUIRED_CONFIG)
        .compile();
    try {
        assert.equal(module.get(AppConfig).appHttpPort, 3100);
    } finally {
        await module.close();
    }
});

void test('AppConfig defaults storage processor containers to the host network', async () => {
    const module = await Test.createTestingModule({imports: [AppConfigModule]})
        .overrideProvider(RAW_CONFIG)
        .useValue(REQUIRED_CONFIG)
        .compile();
    try {
        assert.equal(module.get(AppConfig).storagesProcessorNetworkMode, 'host');
    } finally {
        await module.close();
    }
});

void test('AppConfig rejects an unsupported storages.processorNetworkMode', async () => {
    await assert.rejects(
        () => Test.createTestingModule({imports: [AppConfigModule]})
            .overrideProvider(RAW_CONFIG)
            .useValue({...REQUIRED_CONFIG, 'sprout/storages.processorNetworkMode': 'overlay'})
            .compile(),
        /storages\.processorNetworkMode must be one of: host, bridge, none\./u,
    );
});

void test('AppConfig defaults the shared npm cache to the sprout-npm-cache volume', async () => {
    const module = await Test.createTestingModule({imports: [AppConfigModule]})
        .overrideProvider(RAW_CONFIG)
        .useValue(REQUIRED_CONFIG)
        .compile();
    try {
        assert.equal(module.get(AppConfig).storagesNpmCacheVolume, 'sprout-npm-cache');
    } finally {
        await module.close();
    }
});

void test('AppConfig accepts an empty storages.npmCacheVolume as a global cache opt-out', async () => {
    const module = await Test.createTestingModule({imports: [AppConfigModule]})
        .overrideProvider(RAW_CONFIG)
        .useValue({...REQUIRED_CONFIG, 'sprout/storages.npmCacheVolume': '  '})
        .compile();
    try {
        assert.equal(module.get(AppConfig).storagesNpmCacheVolume, '');
    } finally {
        await module.close();
    }
});

void test('AppConfig rejects a storages.npmCacheVolume that could inject Docker mount options', async () => {
    for (const value of ['sprout-npm-cache,target=/etc', '-rf', '/host/path', 'a'.repeat(256)]) {
        await assert.rejects(
            () => Test.createTestingModule({imports: [AppConfigModule]})
                .overrideProvider(RAW_CONFIG)
                .useValue({...REQUIRED_CONFIG, 'sprout/storages.npmCacheVolume': value})
                .compile(),
            /storages\.npmCacheVolume must be a Docker volume name/u,
            `storages.npmCacheVolume unexpectedly accepted ${value}`,
        );
    }
});

void test('AppConfig provider rejects invalid configuration during module construction', async () => {
    await assert.rejects(
        () => Test.createTestingModule({imports: [AppConfigModule]})
            .overrideProvider(RAW_CONFIG)
            .useValue({...REQUIRED_CONFIG, 'sprout/app.httpPort': '3100oops'})
            .compile(),
        /app\.httpPort must be a finite number/u,
    );
});
