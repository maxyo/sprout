import {test, expect, type Page} from '../../web/node_modules/@playwright/test';
import {
    addWorkflowStep,
    newWorkflowYaml,
    readWorkflowDocument,
    setWorkflowDependency,
    updateWorkflowStep,
    workflowStepYaml,
    removeWorkflowStep,
} from '../../web/src/editor/workflow-document';

const usage = {
    records: 2,
    calls: 2,
    inputTokens: 1000,
    cachedInputTokens: 200,
    outputTokens: 400,
    totalTokens: 1400,
    estimatedCostUsd: 0.004,
    completeRecords: 2,
    unknownRecords: 0,
    unpricedRecords: 0,
    unattributedRecords: 0,
    pendingRecords: 0,
};
const coverage = {
    retainedDays: 365,
    earliestRecordAt: '2026-09-01T00:00:00.000Z',
    generatedAt: '2026-09-06T12:00:00.000Z',
    historicalEmbeddingUsageAvailable: false,
    costBasis: 'estimated_api_equivalent',
    warnings: [],
};
const session = {
    user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'},
    channel: 'slack',
    authMethod: 'magic_link',
    csrfToken: 'test-csrf',
    expiresAt: '2099-01-01T00:00:00.000Z',
};
async function mockPanel(page: Page): Promise<void> {
    await page.route('**/api/panel/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        let body: unknown = {items: [], total: 0};
        if (path.endsWith('/auth/session') || path.endsWith('/auth/exchange')) body = session;
        else if (path.endsWith('/analytics/summary'))
            body = {
                usage,
                workflows: {
                    total: 3,
                    completed: 2,
                    failed: 1,
                    cancelled: 0,
                    active: 0,
                    waiting: 0,
                    recoveryRequired: 0,
                    durationP50Ms: 1800,
                    durationP95Ms: 3000,
                },
                coverage,
            };
        else if (path.endsWith('/analytics/timeseries'))
            body = {items: [{bucket: '2026-09-06T00:00:00.000Z', usage}], timezone: 'UTC', coverage};
        else if (path.endsWith('/analytics/breakdown'))
            body = {dimension: 'workflow', items: [{key: 'daily-review', usage}], total: 1, coverage};
        else if (path.endsWith('/analytics/usage')) body = {items: [], total: 0, coverage};
        else if (path.endsWith('/teams')) body = {items: [{teamId: 'core', name: 'Core team', settings: {}, revision: 1, updatedAt: '2026-09-01T00:00:00.000Z'}], total: 1};
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
}

test('YAML graph edits preserve comments and unknown fields, reject cycles, and retain CEL', () => {
    const original =
        '# team process\n' +
        newWorkflowYaml
            .replace('  result:', '  # keep this comment\n  result:')
            .replace('entrypoint: true', 'entrypoint: true\nx-extension: keep');
    const withStep = addWorkflowStep(original, 'publish', 'value');
    const connected = setWorkflowDependency(withStep, 'result', 'publish');
    expect(connected).toContain('# team process');
    expect(connected).toContain('# keep this comment');
    expect(connected).toContain('x-extension: keep');
    expect(connected).toContain('${steps.result.output.status}');
    expect(readWorkflowDocument(connected).steps.find((step) => step.id === 'publish')?.dependencies).toEqual([
        'result',
    ]);
    expect(() => setWorkflowDependency(connected, 'publish', 'result')).toThrow('цикл');
    const updated = updateWorkflowStep(connected, 'publish', 'value:\n  result: changed\nafter: [result]\n');
    expect(workflowStepYaml(updated, 'publish')).toContain('changed');
    expect(
        readWorkflowDocument(setWorkflowDependency(updated, 'result', 'publish', true)).steps.find(
            (step) => step.id === 'publish',
        )?.dependencies,
    ).toEqual([]);
    expect(() => addWorkflowStep(updated, 'result', 'value')).toThrow('существует');
    const removed = readWorkflowDocument(removeWorkflowStep(updated, 'result'));
    expect(removed.steps).toEqual([{id: 'publish', kind: 'value', dependencies: []}]);
});

test('unauthenticated panel presents bot login and never loads protected pages', async ({page}) => {
    await page.route('**/api/panel/**', (route) =>
        route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({code: 'unauthorized', message: 'Login required'}),
        }),
    );
    await page.goto('/panel/');
    await expect(page.getByRole('heading', {name: /Добро пожаловать/})).toBeVisible();
    await expect(page.getByText('$panel', {exact: true})).toBeVisible();
    await expect(page.getByText('/panel', {exact: true})).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
});

test('magic link is consumed once and removed from URL; analytics and navigation render', async ({page}) => {
    await mockPanel(page);
    let exchanges = 0;
    await page.route('**/api/panel/auth/exchange', async (route) => {
        exchanges++;
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(session)});
    });
    await page.goto('/panel/login#token=' + 'a'.repeat(64));
    await expect(page.getByRole('heading', {name: 'Всё под контролем'})).toBeVisible();
    expect(exchanges).toBe(1);
    expect(page.url()).not.toContain('token');
    await expect(page.getByText('1\u00a0400', {exact: true}).first()).toBeVisible();
    await page.screenshot({path: '../test-results/panel/overview.png', fullPage: true});
    await page.getByRole('button', {name: 'Сменить тему'}).click();
    await expect(page.locator('.panel-shell')).toHaveAttribute('data-scheme', 'dark');
    await page.getByRole('link', {name: 'Каталог', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Процессы вашей команды'})).toBeVisible();
    await page.getByRole('link', {name: 'Черновики и версии', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Черновики и публикации'})).toBeVisible();
});

test('invalid server payload is shown as an error rather than a misleading zero', async ({page}) => {
    await mockPanel(page);
    await page.route('**/api/panel/analytics/summary?**', (route) =>
        route.fulfill({status: 200, contentType: 'application/json', body: '{"usage":{"totalTokens":"wrong"}}'}),
    );
    await page.goto('/panel/');
    await expect(page.getByText('Не удалось загрузить данные')).toBeVisible();
    await expect(page.locator('.metric-value')).toHaveCount(0);
});

test('draft saving sends exact revision with CSRF and preserves a conflict in the editor', async ({page}) => {
    const browserErrors: string[] = [];
    page.on('pageerror', (error) => browserErrors.push(error.message));
    await mockPanel(page);
    const id = '11111111-1111-4111-8111-111111111111';
    const draft = {
        id,
        teamId: 'core',
        name: 'new-workflow',
        yaml: newWorkflowYaml,
        origin: {type: 'managed'},
        revision: 7,
        publishedVersion: null,
        createdBy: 'admin',
        updatedAt: '2026-09-06T00:00:00.000Z',
    };
    await page.route(`**/api/panel/editor/drafts/${id}`, async (route) => {
        if (route.request().method() === 'PATCH') {
            expect(route.request().headers()['x-panel-csrf']).toBe('test-csrf');
            expect(route.request().postDataJSON()).toMatchObject({expectedRevision: 7, name: 'changed-name'});
            await route.fulfill({
                status: 409,
                contentType: 'application/json',
                body: JSON.stringify({code: 'conflict', message: 'Draft changed; reload before saving.'}),
            });
        } else await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(draft)});
    });
    await page.goto(`/panel/workflows/drafts/${id}`);
    await page.getByRole('textbox', {name: 'Название workflow'}).fill('changed-name');
    await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
    await expect(page.getByText('Draft changed; reload before saving.')).toBeVisible();
    await expect(page.getByRole('textbox', {name: 'Название workflow'})).toHaveValue('changed-name');
    await expect(page.getByText(/есть несохранённые изменения/)).toBeVisible();
    await expect(page.locator('.react-flow__node')).toHaveCount(1);
    await page.getByRole('tab', {name: 'YAML', exact: true}).click();
    await expect(page.locator('.monaco-editor').first()).toBeVisible();
    await page.screenshot({path: '../test-results/panel/editor.png', fullPage: true});
    expect(browserErrors).toEqual([]);
    await page.getByRole('link', {name: 'Каталог', exact: true}).click();
    await expect(page.getByRole('dialog', {name: 'Есть несохранённые изменения'})).toBeVisible();
    await page.getByRole('button', {name: 'Остаться', exact: true}).click();
    await expect(page.getByRole('textbox', {name: 'Название workflow'})).toHaveValue('changed-name');
});

test('workflow input form supports draft 2020-12 and retries with the same launch key', async ({page}) => {
    await mockPanel(page);
    await page.route('**/api/panel/workflows/daily-review', (route) =>
        route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                name: 'daily-review',
                displayName: null,
                managedRef: null,
                description: 'Team daily review',
                goal: null,
                packageName: '@sprout/core',
                packageVersion: '1.0.0',
                graphDigest: 'sha256:abc',
                inputSchema: {
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    type: 'object',
                    properties: {message: {type: 'string', title: 'Сообщение', minLength: 1}},
                    required: ['message'],
                    additionalProperties: false,
                },
                outputSchema: {type: 'object'},
                canRun: true,
                unavailableReason: null,
                steps: [{id: 'review', kind: 'agent', dependencies: [], effectKinds: []}],
            }),
        }),
    );
    const requestKeys: unknown[] = [];
    await page.route('**/api/panel/runs', async (route) => {
        const payload: unknown = route.request().postDataJSON();
        expect(payload).toMatchObject({workflowName: 'daily-review', inputs: {message: 'Review the week'}});
        expect(route.request().headers()['x-panel-csrf']).toBe('test-csrf');
        requestKeys.push(
            typeof payload === 'object' && payload !== null && 'idempotencyKey' in payload
                ? payload.idempotencyKey
                : null,
        );
        if (requestKeys.length === 1)
            await route.fulfill({
                status: 503,
                contentType: 'application/json',
                body: JSON.stringify({code: 'unavailable', message: 'Повторите запуск'}),
            });
        else
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({runId: 'run-123', status: 'queued'}),
            });
    });
    await page.goto('/panel/workflows/catalog/daily-review');
    await page.getByRole('button', {name: /Запустить/, exact: false}).click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('textbox', {name: /Сообщение/}).fill('Review the week');
    await modal.getByRole('button', {name: 'Запустить workflow'}).click();
    await expect(modal.getByText('Повторите запуск')).toBeVisible();
    await modal.getByRole('button', {name: 'Запустить workflow'}).click();
    await expect(page).toHaveURL(/\/panel\/workflows\/runs\/run-123$/u);
    expect(requestKeys).toHaveLength(2);
    expect(requestKeys[0]).toBe(requestKeys[1]);
    expect(typeof requestKeys[0]).toBe('string');
});
