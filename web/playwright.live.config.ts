import {defineConfig} from '@playwright/test';

const input = process.env.PANEL_LIVE_URL;
if (!input || !process.env.PANEL_LIVE_CREDENTIALS_FILE) {
    throw new Error('Set PANEL_LIVE_URL and PANEL_LIVE_CREDENTIALS_FILE for the opt-in live panel suite.');
}
const url = new URL(input);
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('PANEL_LIVE_URL must be an HTTP(S) origin without credentials, query or fragment.');
}

export default defineConfig({
    testDir: '../test/panel',
    testMatch: 'live.scenario.ts',
    fullyParallel: false,
    workers: 1,
    timeout: 90_000,
    retries: 0,
    reporter: [['list']],
    outputDir: '../test-results/panel-live',
    use: {
        baseURL: url.origin,
        channel: 'chromium',
        viewport: {width: 1440, height: 1000},
        trace: 'off',
        video: 'off',
        screenshot: 'off',
    },
});
