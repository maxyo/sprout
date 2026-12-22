import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AppConfig, validateAppConfig} from '../../src/platform/config/app.config';
import {populateConfig} from '../../src/platform/config/config-loader';

void test('AppConfig populates from a JSON config object with defaults applied', () => {
    const raw = {
        APP_NAME: 'sprout',
        'sprout/log.level': 'debug',
        'sprout/llm.runtimeDockerImage': 'sprout-worker:latest',
        'sprout/integration.encryptionKey': Buffer.alloc(32, 7).toString('base64'),
    };
    const config = populateConfig(new AppConfig(), raw, {});

    assert.equal(config.logLevel, 'debug');
    assert.equal(config.integrationEncryptionKey.reveal(), Buffer.alloc(32, 7).toString('base64'));
    // Inline defaults applied when keys are absent:
    assert.equal(config.codexApiBaseUrl, 'https://api.openai.com/v1');
    assert.ok(config.llmRuntimeSessionsDir.length > 0);

    assert.doesNotThrow(() => validateAppConfig(config));
});

void test('AppConfig honours env override over file values', () => {
    const raw = {'sprout/log.level': 'info'};
    const config = populateConfig(new AppConfig(), raw, {LOG_LEVEL: 'warn'} as NodeJS.ProcessEnv);
    assert.equal(config.logLevel, 'warn');
});
