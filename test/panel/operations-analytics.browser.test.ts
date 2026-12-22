import {test, expect, type Page, type Route} from '../../web/node_modules/@playwright/test';

const usage = {records: 2, calls: 2, inputTokens: 80, cachedInputTokens: 20, outputTokens: 20, totalTokens: 100, estimatedCostUsd: .001, completeRecords: 2, unknownRecords: 0, unpricedRecords: 0, unattributedRecords: 0, pendingRecords: 0};
const coverage = {retainedDays: 365, earliestRecordAt: '2026-09-01T00:00:00.000Z', generatedAt: '2026-09-06T12:00:00.000Z', historicalEmbeddingUsageAvailable: false, costBasis: 'estimated_api_equivalent', warnings: []};
const session = {user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'}, channel: 'slack', authMethod: 'magic_link', csrfToken: 'test-csrf', expiresAt: '2099-01-01T00:00:00.000Z'};
const schedule = {id: 'schedule-original', name: 'Review', workflowName: 'review', scope: 'team', status: 'active', scheduleKind: 'workflow_event', cronExpression: '', timezone: 'UTC', intervalSeconds: null, nextRunAt: null, lastRunAt: null, createdAt: '2026-09-01T00:00:00.000Z', failureCount: 0, disabledReason: null};
async function fulfill(route: Route, body: unknown, status = 200): Promise<void> {
    await route.fulfill({status, contentType: 'application/json', body: JSON.stringify(body)});
}
async function mockPanel(page: Page): Promise<void> {
    await page.route('**/api/panel/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/auth/session')) await fulfill(route, session);
        else if (path.endsWith('/analytics/summary')) await fulfill(route, {usage, workflows: {total: 1, completed: 1, failed: 0, cancelled: 0, active: 0, waiting: 0, recoveryRequired: 0, durationP50Ms: 100, durationP95Ms: 100}, coverage});
        else if (path.endsWith('/analytics/timeseries')) await fulfill(route, {items: [], timezone: 'UTC', coverage});
        else if (path.endsWith('/analytics/breakdown')) await fulfill(route, {dimension: new URL(route.request().url()).searchParams.get('dimension') ?? 'workflow', items: [], total: 0, coverage});
        else if (path.endsWith('/analytics/usage')) await fulfill(route, {items: [], total: 65, coverage});
        else if (path.endsWith('/workflows')) await fulfill(route, {items: [], total: 0});
        else await fulfill(route, {items: [], total: 0});
    });
}

test('analytics retains dimensions, timezone, custom range and server page offsets in its URL', async ({page}) => {
    await mockPanel(page);
    const requests: URL[] = [];
    page.on('request', request => {if (request.url().includes('/analytics/usage?')) requests.push(new URL(request.url()));});
    const filters = new URLSearchParams({userId: 'initiator', teamId: 'core', payerId: 'payer', workflowName: 'review', workflowRunId: 'run-1', definitionDigest: 'sha256:version', stepId: 'inspect', agent: 'reviewer', provider: 'codex', model: 'model-v1', sessionId: 'session-1', conversationId: 'slack:thread', kind: 'formation', timezone: 'Asia/Nicosia', from: '2026-09-01T00:00:00.000Z', to: '2026-09-06T00:00:00.000Z', tab: 'ledger', usagePage: '2'});
    await page.goto(`/panel/analytics/tokens?${filters.toString()}`);
    await expect(page.getByRole('heading', {name: 'Токены и стоимость'})).toBeVisible();
    await expect.poll(() => requests.at(-1)?.searchParams.get('offset')).toBe('30');
    for (const key of ['userId', 'teamId', 'payerId', 'workflowName', 'workflowRunId', 'definitionDigest', 'stepId', 'agent', 'provider', 'model', 'sessionId', 'conversationId', 'kind', 'from', 'to']) expect(requests.at(-1)?.searchParams.get(key)).toBe(filters.get(key));
    await page.getByTitle('3', {exact: true}).click();
    await expect.poll(() => requests.at(-1)?.searchParams.get('offset')).toBe('60');
    expect(new URL(page.url()).searchParams.get('usagePage')).toBe('3');
    await page.reload();
    await expect.poll(() => requests.at(-1)?.searchParams.get('offset')).toBe('60');
    await page.getByText('Фильтры и интервал', {exact: false}).click();
    await expect(page.getByRole('textbox', {name: 'Плательщик', exact: true})).toHaveValue('payer');
    await expect(page.getByRole('textbox', {name: 'Часовой пояс графика и интервала'})).toHaveValue('Asia/Nicosia');
});

test('analytics rejects an invalid interval without querying a misleading default', async ({page}) => {
    await mockPanel(page);
    const usageRequests: string[] = [];
    page.on('request', request => {if (request.url().includes('/api/panel/analytics/')) usageRequests.push(request.url());});
    await page.goto('/panel/analytics/tokens?from=2026-09-06T00%3A00%3A00.000Z&to=2026-09-01T00%3A00%3A00.000Z');
    await expect(page.getByText('Проверьте фильтры', {exact: true})).toBeVisible();
    expect(usageRequests).toHaveLength(0);
    await expect(page.locator('.metric-value')).toHaveCount(0);
});

test('analytics shows unknown cost instead of a zero bill when every usage record is unpriced', async ({page}) => {
    await mockPanel(page);
    await page.route('**/api/panel/analytics/summary?**', route => fulfill(route, {
        usage: {...usage, estimatedCostUsd: null, unpricedRecords: 2},
        workflows: {total: 0, completed: 0, failed: 0, cancelled: 0, active: 0, waiting: 0, recoveryRequired: 0, durationP50Ms: null, durationP95Ms: null},
        coverage,
    }));
    await page.goto('/panel/analytics/tokens');
    await expect(page.getByText('Неизвестна', {exact: true})).toBeVisible();
    await expect(page.getByText('2 записей без цены', {exact: true})).toBeVisible();
    await expect(page.locator('.metric-value').filter({hasText: '$0.00'})).toHaveCount(0);
});

test('copying an event schedule preserves inputs, filtering and mapping in the submitted generated contract', async ({page}) => {
    await mockPanel(page);
    const definition = {name: 'Review', workflowName: 'review', scope: 'team', scheduleKind: 'workflow_event', timezone: 'UTC', inputs: {project: 'sprout'}, trigger: {provider: 'workflow', type: 'workflow.run.failed', filters: [{path: 'payload.workflowName', op: 'equals', value: 'daily-review'}], inputMapping: {failedRun: {path: 'payload.runId'}}, dryRun: true, retryPolicy: {maxAttempts: 3, backoffMs: 200, retryOn: ['workflow_error']}}};
    let submitted: unknown;
    await page.route('**/api/panel/schedules?**', route => fulfill(route, {items: [schedule], total: 1}));
    await page.route('**/api/panel/schedules/schedule-original', route => fulfill(route, {schedule, definition, copyUnavailableReason: null}));
    await page.route('**/api/panel/schedules', async route => {
        submitted = route.request().postDataJSON() as unknown;
        expect(route.request().headers()['x-panel-csrf']).toBe('test-csrf');
        await fulfill(route, {...schedule, id: 'schedule-copy'});
    });
    await page.goto('/panel/workflows/schedules?workflowName=review');
    await page.getByRole('button', {name: 'Создать на основе расписания'}).click();
    await expect(page.getByRole('textbox', {name: 'Входные данные workflow (JSON)'})).toHaveValue(JSON.stringify(definition.inputs, null, 2));
    await page.getByRole('dialog').getByRole('button', {name: 'Создать расписание', exact: true}).click();
    await expect.poll(() => submitted).toMatchObject({...definition, name: 'Review — копия'});
    await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('provider setup clears a submitted secret after a failed connection and when reopened', async ({page}) => {
    await mockPanel(page);
    const preparationId = '11111111-1111-4111-8111-111111111111';
    const bootstrap = {provider: 'gitlab', label: 'GitLab', stage: 'bootstrap', instructions: null, fields: [{path: 'url', label: 'Адрес GitLab', type: 'string', required: true, secret: false, description: null, options: [], defaultValue: 'https://gitlab.example'}]};
    const prepared = {...bootstrap, stage: 'prepared', preparationId, fields: [{path: 'credential.accessToken', label: 'Токен доступа', type: 'string', required: true, secret: true, description: null, options: [], defaultValue: null}]};
    const secret = 'test-only-secret-123';
    let connects = 0;
    await page.route('**/api/panel/connection-providers', route => fulfill(route, {items: [{provider: 'gitlab', label: 'GitLab'}], total: 1}));
    await page.route('**/api/panel/connection-providers/gitlab', route => fulfill(route, bootstrap));
    await page.route('**/api/panel/connection-providers/gitlab/prepare', route => fulfill(route, prepared));
    await page.route('**/api/panel/connection-providers/gitlab/connect', async route => {
        connects++;
        expect(route.request().postDataJSON() as unknown).toEqual({values: {'credential.accessToken': secret}, preparationId});
        await fulfill(route, {code: 'provider_failed', message: 'Provider rejected this credential.'}, 422);
    });
    await page.goto('/panel/connections/personal');
    await page.getByRole('button', {name: 'Подключить сервис', exact: true}).click();
    await page.getByRole('button', {name: 'GitLab', exact: true}).click();
    await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
    await page.getByLabel('Токен доступа', {exact: true}).fill(secret);
    await page.getByRole('button', {name: 'Подключить', exact: true}).click();
    await expect(page.getByText('Provider rejected this credential.')).toBeVisible();
    await expect(page.getByLabel('Токен доступа', {exact: true})).toHaveValue('');
    expect(connects).toBe(1);
    expect(await page.evaluate(() => JSON.stringify({...localStorage}) + JSON.stringify({...sessionStorage}))).not.toContain(secret);
    expect(page.url()).not.toContain(secret);
    await page.getByRole('dialog').getByRole('button', {name: 'Отмена', exact: true}).click();
    await page.getByRole('button', {name: 'Подключить сервис', exact: true}).click();
    await page.getByRole('button', {name: 'GitLab', exact: true}).click();
    await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
    await expect(page.getByLabel('Токен доступа', {exact: true})).toHaveValue('');
});
