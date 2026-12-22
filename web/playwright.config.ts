import {defineConfig} from '@playwright/test';

export default defineConfig({
    testDir: '../test/panel',
    fullyParallel: true,
    timeout: 30_000,
    retries: process.env.CI ? 1 : 0,
    reporter: [['list']],
    outputDir: '../test-results/panel',
    use: {
        channel: 'chromium',
        baseURL: 'http://127.0.0.1:4173',
        viewport: {width: 1440, height: 1000},
        trace: 'retain-on-failure',
    },
    webServer: {
        command: 'npm run build && npm exec -- vite preview --host 127.0.0.1 --port 4173',
        url: 'http://127.0.0.1:4173/panel/',
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
    },
});
