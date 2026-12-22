import {test, expect} from '../../web/node_modules/@playwright/test';

test('large tool content is loaded on demand and navigates byte pages with the original digest', async ({page}) => {
    const requests: URL[] = [];
    const digest = `sha256:${'a'.repeat(64)}`;
    await page.route('**/api/panel/**', async route => {
        const url = new URL(route.request().url());
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'}, channel: 'slack', authMethod: 'magic_link', csrfToken: 'test', expiresAt: '2099-01-01T00:00:00Z'};
        if (url.pathname.endsWith('/runs/run-large')) body = {run: {id: 'run-large', workflowName: 'review', displayName: null, description: null, status: 'completed', scope: 'personal', teamId: null, createdByUserId: 'admin', source: 'catalog', channel: 'slack', createdAt: '2026-09-01T00:00:00Z', startedAt: '2026-09-01T00:00:00Z', finishedAt: '2026-09-01T00:01:00Z', durationMs: 60_000, error: null}, graph: null, report: null, outputJson: null};
        if (url.pathname.endsWith('/tool-calls')) body = {items: [{id: 1, agentRunId: null, workflowRunId: 'run-large', agentName: 'worker', toolName: 'read-file', executionPhase: 'source', rootWorkflowName: null, executingWorkflowName: null, status: 'success', paramsJson: null, responseJson: null, paramsBytes: null, responseBytes: 20_000, paramsOmitted: false, responseOmitted: true, errorType: null, errorCode: null, errorMessage: null, durationMs: 20, createdAt: '2026-09-01T00:00:00Z'}], total: 1};
        if (url.pathname.endsWith('/tool-calls/1/payload')) {
            requests.push(url);
            const offset = Number(url.searchParams.get('offset') ?? 0);
            body = {encoding: 'utf-8', pointer: '', text: offset === 0 ? 'first section' : 'last section', offset, nextOffset: offset === 0 ? 8_000 : null, totalBytes: 10_000, digest, complete: false};
        }
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/workflows/runs/run-large');
    await page.getByRole('tab', {name: 'Инструменты', exact: true}).click();
    await page.getByRole('button', {name: 'read-file', exact: true}).click();
    expect(requests).toHaveLength(0);
    await page.getByRole('button', {name: 'Открыть содержимое'}).click();
    await expect(page.getByText('first section', {exact: true})).toBeVisible();
    await page.getByRole('button', {name: 'Следующая часть'}).click();
    await expect(page.getByText('last section', {exact: true})).toBeVisible();
    expect(requests.at(-1)?.searchParams.get('offset')).toBe('8000');
    expect(requests.at(-1)?.searchParams.get('digest')).toBe(digest);
    await expect(page.getByRole('button', {name: 'Следующая часть'})).toBeDisabled();
    await page.getByRole('button', {name: 'Предыдущая часть'}).click();
    await expect(page.getByText('first section', {exact: true})).toBeVisible();
});

test('recovery cancellation warns about unknown external outcomes and sends an explicit operator reason', async ({page}) => {
    const writes: unknown[] = [];
    let cancelled = false;
    await page.route('**/api/panel/**', async route => {
        const url = new URL(route.request().url());
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'}, channel: 'slack', authMethod: 'magic_link', csrfToken: 'test', expiresAt: '2099-01-01T00:00:00Z'};
        if (url.pathname.endsWith('/cancel')) {writes.push(route.request().postDataJSON() as unknown); cancelled = true; body = {ok: true};}
        if (url.pathname.endsWith('/runs/recovery')) body = {run: {id: 'recovery', workflowName: 'review', displayName: null, description: null, status: cancelled ? 'cancelled' : 'recovery_required', scope: 'personal', teamId: null, createdByUserId: 'admin', source: 'catalog', channel: 'slack', createdAt: '2026-09-01T00:00:00Z', startedAt: '2026-09-01T00:00:00Z', finishedAt: '2026-09-01T00:01:00Z', durationMs: 60_000, error: 'Unknown publication result'}, graph: null, report: null, outputJson: null};
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/workflows/runs/recovery');
    await page.getByRole('button', {name: 'Отменить', exact: true}).click();
    await expect(page.getByText(/Исход внешних действий останется неизвестным/u)).toBeVisible();
    await page.getByRole('button', {name: /^(Да|OK|Yes)$/u}).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({recoveryResolution: {reason: 'Администратор остановил восстановление с сохранением неизвестного исхода внешних действий.', evidence: []}});
    await expect(page.getByRole('button', {name: 'Отменить', exact: true})).toBeDisabled();
});
