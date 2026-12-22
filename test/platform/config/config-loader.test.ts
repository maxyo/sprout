import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {ConfigValue, Secret, getConfigFields} from '../../../src/platform/config/config-value';
import {
    APP_CONFIG_NAMESPACE,
    configKeyToEnvName,
    loadConfigFile,
    populateConfig,
    resolveAppName,
} from '../../../src/platform/config/config-loader';

function trimmed(def: string, extra: Record<string, unknown> = {}) {
    return {default: def, transformer: (v: string) => (v.trim() || undefined), ...extra};
}

class SampleConfig {
    @ConfigValue('app.httpPort', {default: 3100, type: 'integer'})
    readonly httpPort!: number;

    @ConfigValue('feature.mode', {default: 'standard'})
    readonly mode!: string;

    @ConfigValue('storage.path', trimmed('data/x.sqlite'))
    readonly storagePath!: string;

    @ConfigValue('feature.secret', trimmed('', {secret: true}))
    readonly password!: Secret<string>;

    @ConfigValue('flag.enabled', {default: false, type: Boolean})
    readonly flag!: boolean;

    @ConfigValue('feature.entries', {default: [], transformer: (v: string) => JSON.parse(v)})
    readonly entries!: unknown[];
}

void test('populateConfig applies defaults when key missing', () => {
    const c = populateConfig(new SampleConfig(), {}, {});
    assert.equal(c.httpPort, 3100);
    assert.equal(c.mode, 'standard');
    assert.equal(c.storagePath, 'data/x.sqlite');
    assert.ok(c.password instanceof Secret);
    assert.equal(c.password.reveal(), '');
    assert.equal(c.flag, false);
    assert.deepEqual(c.entries, []);
});

void test('populateConfig reads only the sprout namespace and coerces types', () => {
    const c = populateConfig(new SampleConfig(), {
        'sprout/app.httpPort': '8080',
        'sprout/feature.mode': 'extended',
        'sprout/flag.enabled': 'true',
    }, {});
    assert.equal(c.httpPort, 8080);
    assert.equal(c.mode, 'extended');
    assert.equal(c.flag, true);
});

void test('populateConfig ignores legacy bare keys', () => {
    const c = populateConfig(new SampleConfig(), {
        'app.httpPort': '8080',
        'feature.mode': 'extended',
    }, {});
    assert.equal(c.httpPort, 3100);
    assert.equal(c.mode, 'standard');
});

void test('populateConfig ignores unsupported app namespaces', () => {
    const c = populateConfig(new SampleConfig(), {
        'agent-system/app.httpPort': '8081',
        'agent-system/feature.mode': 'legacy',
    }, {});
    assert.equal(c.httpPort, 3100);
    assert.equal(c.mode, 'standard');
});

void test('populateConfig: env override beats file', () => {
    const c = populateConfig(new SampleConfig(), {'sprout/feature.mode': 'standard'}, {FEATURE_MODE: 'extended'});
    assert.equal(c.mode, 'extended');
});

void test('populateConfig wraps secrets and reveals real value', () => {
    const c = populateConfig(new SampleConfig(), {'sprout/feature.secret': 's3cret'}, {});
    assert.ok(c.password instanceof Secret);
    assert.equal(c.password.reveal(), 's3cret');
    assert.equal(String(c.password), '[REDACTED]');
});

void test('populateConfig accepts native array for transformer fields', () => {
    const c = populateConfig(new SampleConfig(), {'sprout/feature.entries': [{name: 'x'}]}, {});
    assert.deepEqual(c.entries, [{name: 'x'}]);
});

void test('configKeyToEnvName converts dotted camelCase to SCREAMING_SNAKE', () => {
    assert.equal(configKeyToEnvName('app.httpPort'), 'APP_HTTP_PORT');
    assert.equal(configKeyToEnvName('feature.mode'), 'FEATURE_MODE');
    assert.equal(configKeyToEnvName('feature.someValue'), 'FEATURE_SOME_VALUE');
});

void test('resolveAppName is fixed to the sprout namespace', () => {
    assert.equal(resolveAppName({}, {APP_NAME: 'from-env'}), APP_CONFIG_NAMESPACE);
    assert.equal(resolveAppName({APP_NAME: 'from-file'}, {}), APP_CONFIG_NAMESPACE);
    assert.equal(resolveAppName({}, {}), APP_CONFIG_NAMESPACE);
});

void test('numeric coercion consumes the whole config value', () => {
    assert.throws(
        () => populateConfig(new SampleConfig(), {'sprout/app.httpPort': '3100oops'}, {}),
        /app\.httpPort must be a finite number/u,
    );
    assert.throws(
        () => populateConfig(new SampleConfig(), {'sprout/app.httpPort': '2.5'}, {}),
        /app\.httpPort must be an integer/u,
    );
});

void test('loadConfigFile returns empty config for a missing file', () => {
    const missing = path.join(os.tmpdir(), `sprout-no-such-config-${process.pid}.json`);
    assert.deepEqual(loadConfigFile(missing), {});
});

void test('loadConfigFile throws on malformed and non-object JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-config-loader-'));
    try {
        const malformed = path.join(dir, 'broken.json');
        fs.writeFileSync(malformed, '{not valid json');
        assert.throws(() => loadConfigFile(malformed), /Failed to read config file/);

        const arrayConfig = path.join(dir, 'array.json');
        fs.writeFileSync(arrayConfig, '[1,2,3]');
        assert.throws(() => loadConfigFile(arrayConfig), /must contain a JSON object/);

        const nullConfig = path.join(dir, 'null.json');
        fs.writeFileSync(nullConfig, 'null');
        assert.throws(() => loadConfigFile(nullConfig), /must contain a JSON object/);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

void test('loadConfigFile parses a valid JSON object', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-config-loader-'));
    try {
        const valid = path.join(dir, 'config.json');
        fs.writeFileSync(valid, '{"feature.mode":"extended"}');
        assert.deepEqual(loadConfigFile(valid), {'feature.mode': 'extended'});
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

void test('getConfigFields exposes declared field metadata', () => {
    const fields = getConfigFields(SampleConfig);
    const keys = fields.map((f) => f.key);
    assert.ok(keys.includes('app.httpPort'));
    assert.ok(keys.includes('feature.secret'));
});
