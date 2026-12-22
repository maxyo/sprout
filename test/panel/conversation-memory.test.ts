import {test, expect} from '../../web/node_modules/@playwright/test';

test('conversation memory retains historical payload, source message and asynchronous formation state', async ({page}) => {
    const now = new Date().toISOString();
    const usage = {records: 0, calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
        estimatedCostUsd: null, completeRecords: 0, unknownRecords: 0, unpricedRecords: 0, unattributedRecords: 0, pendingRecords: 0};
    const attribution = {runId: 7, conversationKey: 'conversation-demo', messageId: 'message-demo', userId: 'reader',
        agentId: 'assistant', workflowRunId: null, workflowStepId: null, channel: 'slack', threadId: 'demo-thread', formationJobId: null};
    let formationComplete = false;
    const event = {eventId: 'event-used', teamId: 'demo', occurredAt: now, operation: 'used', source: 'tool_delivery',
        stage: 'tool_delivery', entity: 'Note', recordId: 'old-record', snapshotId: 'snapshot-original', snapshotStatus: 'available',
        originInvocationId: 'call-original', attributions: [attribution]};
    const requests: URL[] = [];
    await page.route('**/api/panel/**', async route => {
        const url = new URL(route.request().url()); requests.push(url);
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'reader', name: 'Участник', teamId: 'demo', role: 'user'},
            channel: null, authMethod: 'password', csrfToken: 'synthetic-token', expiresAt: '2099-01-01T00:00:00.000Z'};
        if (url.pathname.endsWith('/analytics/threads/conversation-demo')) body = {thread: {id: 'conversation-demo', teamIds: ['demo'],
            channel: 'slack', channelId: 'demo-channel', threadId: 'demo-thread', tenantId: null,
            firstSeenAt: now, lastSeenAt: now, turns: 1, users: 1, failures: 0}, messages: [{id: 'message-demo', role: 'user',
            text: 'Подготовь план выпуска и учти наши договорённости.', createdAt: now, userId: 'reader', agentRunId: 7,
            status: 'completed', errorCode: null, errorMessage: null, truncated: false}], usage, total: 1};
        if (url.pathname.endsWith('/memory/history')) {
            expect(url.searchParams.get('teamId')).toBe('demo');
            expect(url.searchParams.get('conversationKey')).toBe('conversation-demo');
            body = {items: [event], total: 1, coverage: {startedAt: now, retentionDays: 365}};
        }
        if (url.pathname.endsWith('/memory/formation-history')) body = {items: [{jobId: 'job-demo', jobKind: 'formation',
            status: formationComplete ? 'completed' : 'pending', sourceRunIds: [7, 8], conversationKey: 'conversation-demo',
            agentId: 'memory-consolidator', workflowRunId: null, workflowStepId: null, createdAt: now, updatedAt: now,
            finishedAt: formationComplete ? now : null, historyStatus: 'available', phases: [{phase: 'publication', status: formationComplete ? 'completed' : 'pending'}]}], total: 1};
        if (url.pathname.endsWith('/memory/snapshots/snapshot-original')) body = {status: 'available',
            payload: {hits: [{entity: 'Note', id: 'old-record', data: {title: 'Согласованный план', body: 'Историческое время выпуска — 11:00.'}}]},
            expiresAt: '2099-01-01T00:00:00.000Z'};
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/conversations/conversation-demo');
    await page.getByRole('tab', {name: 'Память', exact: true}).click();
    await expect(page.getByText('Передана агенту · Note', {exact: true})).toBeVisible();
    await expect(page.getByText('Выполняется', {exact: true})).toBeVisible();
    formationComplete = true;
    await expect(page.getByText('Завершена', {exact: true})).toBeVisible({timeout: 8000});
    await expect(page.locator('a[href="#message-message-demo"]')).toBeVisible();
    await page.screenshot({path: '../test-results/panel/conversation-memory.png', fullPage: true});
    await page.getByRole('button', {name: 'Исторический снимок', exact: true}).click();
    await expect(page.getByRole('dialog').getByText(/Историческое время выпуска/)).toBeVisible();
    expect(requests.some(url => url.pathname.endsWith('/memory/detail'))).toBe(false);
});

test('conversation snapshots compare committed versions, show creation and deletion, and identify one-sided legacy history', async ({page}) => {
    const now = new Date().toISOString();
    const system = {sourceKind: null, trustTier: null, confidence: null, importance: null, observedAt: null,
        contentUpdatedAt: null, volatility: null, claimTitle: null, claimAttribute: null, normalizedScalar: null,
        lifecycleState: 'active', reviewState: null, retractionReason: null, supersededBy: null, validFrom: null,
        validTo: null, lastAccessedAt: null, accessCount: null};
    const before = {entity: 'Note', id: 'original-record', version: 3, system,
        data: {title: 'План выпуска', body: 'Проверка в 11:00.'}, createdAt: now, updatedAt: now};
    const after = {...before, id: 'successor-record', version: 1, data: {...before.data, body: 'Проверка в 12:00.'}};
    const payloads: Record<string, unknown> = {
        correction: {version: 2, kind: 'memory_change', before, after},
        creation: {version: 2, kind: 'memory_change', before: null, after: before},
        deletion: {version: 2, kind: 'memory_change', before: after, after: null},
        legacy: before,
    };
    const edge = {id: 'edge-original', relation: 'repositoryForService', from: {entity: 'ScmRepository', id: 'repository-original'},
        to: {entity: 'Service', id: 'service-original'}, data: {reason: 'Подтверждено исследованием'}, revision: `sha256:${'a'.repeat(64)}`,
        createdAt: now, updatedAt: now, validFrom: now, validTo: null, deletedAt: null};
    payloads.relation = {version: 3, kind: 'memory_relation_change', before: edge, after: {...edge,
        data: {reason: 'Уточнено по исходному коду'}, revision: `sha256:${'b'.repeat(64)}`}};
    payloads.relationRemoved = {version: 3, kind: 'memory_relation_change', before: edge, after: null};
    const operations = {correction: 'changed', creation: 'created', deletion: 'deleted', legacy: 'changed',
        relation: 'relation_changed', relationRemoved: 'relation_removed'};
    const events = Object.entries(operations).map(([id, operation]) => ({eventId: id, teamId: 'demo', occurredAt: now,
        operation, source: 'human_explicit', stage: 'human', entity: 'Note', recordId: id, snapshotId: id,
        snapshotStatus: 'available', originInvocationId: null, attributions: []}));
    const requests: URL[] = [];
    await page.route('**/api/panel/**', async route => {
        const url = new URL(route.request().url()); requests.push(url);
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'reader', name: 'Участник', teamId: 'demo', role: 'user'},
            channel: null, authMethod: 'password', csrfToken: 'synthetic-token', expiresAt: '2099-01-01T00:00:00.000Z'};
        if (url.pathname.endsWith('/analytics/threads/conversation-demo')) body = {thread: {id: 'conversation-demo', teamIds: ['demo'],
            channel: 'slack', channelId: 'demo-channel', threadId: 'demo-thread', tenantId: null,
            firstSeenAt: now, lastSeenAt: now, turns: 0, users: 1, failures: 0}, messages: [], total: 0,
            usage: {records: 0, calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
                estimatedCostUsd: null, completeRecords: 0, unknownRecords: 0, unpricedRecords: 0, unattributedRecords: 0, pendingRecords: 0}};
        if (url.pathname.endsWith('/memory/history')) body = {items: events, total: events.length, coverage: {startedAt: now, retentionDays: 365}};
        const snapshotId = url.pathname.split('/memory/snapshots/')[1];
        if (snapshotId) body = {status: 'available', payload: payloads[snapshotId], expiresAt: '2099-01-01T00:00:00.000Z'};
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/conversations/conversation-demo');
    await page.getByRole('tab', {name: 'Память', exact: true}).click();
    const snapshots = page.getByRole('button', {name: 'Исторический снимок', exact: true});
    const dialog = page.getByRole('dialog');
    await snapshots.nth(0).click();
    await expect(dialog.getByRole('region', {name: 'До изменения'})).toContainText('Проверка в 11:00.');
    await expect(dialog.getByRole('region', {name: 'До изменения'})).toContainText('original-record');
    await expect(dialog.getByRole('region', {name: 'После изменения'})).toContainText('Проверка в 12:00.');
    await expect(dialog.getByRole('region', {name: 'После изменения'})).toContainText('successor-record');
    await page.keyboard.press('Escape');
    await snapshots.nth(1).click();
    await expect(dialog.getByRole('region', {name: 'До изменения'})).toContainText('Запись ещё не существовала.');
    await page.keyboard.press('Escape');
    await snapshots.nth(2).click();
    await expect(dialog.getByRole('region', {name: 'До изменения'})).toContainText('Проверка в 12:00.');
    await expect(dialog.getByRole('region', {name: 'После изменения'})).toContainText('Запись удалена.');
    await page.keyboard.press('Escape');
    await snapshots.nth(3).click();
    await expect(dialog.getByText('Старый односторонний снимок', {exact: true})).toBeVisible();
    await expect(dialog.getByRole('region', {name: 'До изменения'})).toContainText('Версия не сохранена в старом формате.');
    await expect(dialog.getByRole('region', {name: 'После изменения'})).toContainText('Проверка в 11:00.');
    await page.keyboard.press('Escape');
    await snapshots.nth(4).click();
    await expect(dialog.getByRole('region', {name: 'Связь до изменения'})).toContainText('Подтверждено исследованием');
    await expect(dialog.getByRole('region', {name: 'Связь после изменения'})).toContainText('Уточнено по исходному коду');
    await expect(dialog.getByRole('region', {name: 'Связь после изменения'})).toContainText('repositoryForService');
    await expect(dialog.getByRole('region', {name: 'Связь после изменения'})).toContainText('service-original');
    await page.keyboard.press('Escape');
    await snapshots.nth(5).click();
    await expect(dialog.getByRole('region', {name: 'Связь после изменения'})).toContainText('Связь удалена.');
    expect(requests.some(url => url.pathname.endsWith('/memory/detail'))).toBe(false);
});
