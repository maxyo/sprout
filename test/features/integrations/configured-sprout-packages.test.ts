import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {configuredPackageNames, loadConfiguredSproutPackageImports} from '../../../src/features/integrations/packages/configured-sprout-packages';
import {INSTALLED_SPROUT_PACKAGE_IMPORTS, InstalledSproutPackageRegistry} from '../../../src/features/integrations/packages/installed-sprout-package-registry.service';

void test('package config overrides installed defaults and supports environment override and an empty set', () => {
    const deps = {'@sprout/core': '1.0.0', '@sprout/rabbitmq': '1.0.0', '@sprout/sdk': '1.0.0', zod: '4'};
    assert.deepEqual(configuredPackageNames({}, {}, deps), ['@sprout/core', '@sprout/rabbitmq']);
    assert.deepEqual(configuredPackageNames({'sprout/packages.enabled': ['@custom/integration']}, {}, deps), ['@custom/integration']);
    assert.deepEqual(configuredPackageNames({'sprout/packages.enabled': ['@sprout/core']}, {PACKAGES_ENABLED: '["@sprout/rabbitmq"]'}, deps), ['@sprout/rabbitmq']);
    assert.deepEqual(configuredPackageNames({'sprout/packages.enabled': []}, {}, deps), []);
});

void test('package config rejects duplicates, paths, URLs and malformed values before loading code', () => {
    for (const enabled of [['@sprout/core', '@sprout/core'], ['../package'], ['https://example.com/p'], ['@sprout/core@1'], ['node:fs'], {}, null]) {
        assert.throws(() => configuredPackageNames({'sprout/packages.enabled': enabled}, {}, {}));
    }
    assert.throws(() => configuredPackageNames({}, {PACKAGES_ENABLED: 'not-json'}, {}));
    assert.throws(() => loadConfiguredSproutPackageImports({'sprout/packages.enabled': ['missing-sprout-package']}, {}), /Cannot load configured Sprout package/u);
    assert.throws(() => loadConfiguredSproutPackageImports({'sprout/packages.enabled': ['zod']}, {}), /Cannot load configured Sprout package/u);
});

void test('a config-only RabbitMQ selection registers its Nest providers and excludes unselected packages', async () => {
    const imports = loadConfiguredSproutPackageImports({'sprout/packages.enabled': ['@sprout/rabbitmq']}, {});
    const moduleRef = await Test.createTestingModule({
        imports: imports.map((entry) => entry.moduleType),
        providers: [{provide: INSTALLED_SPROUT_PACKAGE_IMPORTS, useValue: imports}, InstalledSproutPackageRegistry],
    }).compile();
    try {
        await moduleRef.init();
        const installed = moduleRef.get(InstalledSproutPackageRegistry).getSnapshot();
        assert.deepEqual(installed.map((entry) => entry.metadata.name), ['@sprout/rabbitmq']);
        assert.equal(installed[0]?.metadata.agents?.directory, 'agents');
    } finally { await moduleRef.close(); }
});
