import {test, expect} from '../../web/node_modules/@playwright/test';

type GraphContainer = HTMLElement & {_cyreg: {cy: {
    zoom(): number;
    pan(): {x: number; y: number};
    nodes(): {length: number};
    elements(): {renderedBoundingBox(): {x1: number; y1: number; x2: number; y2: number}};
}}};

test('memory graph fits its first asynchronous neighborhood and preserves the explored viewport', async ({page}) => {
    const node = (id: string, title: string) => ({entity: 'Note', id, version: 1, data: {title, body: title},
        system: {sourceKind: 'human_explicit', trustTier: null, confidence: null, importance: null, observedAt: null,
            contentUpdatedAt: null, volatility: null, claimTitle: null, claimAttribute: null, normalizedScalar: null,
            lifecycleState: 'active', reviewState: null, retractionReason: null, supersededBy: null, validFrom: null,
            validTo: null, lastAccessedAt: null, accessCount: null},
        createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z'});
    const preview = node('preview', 'Initial preview');
    const center = node('center', 'Rollback order');
    const left = node('left', 'Release checklist');
    const right = node('right', 'Release owner');
    const extra = node('extra', 'Rollback verification');
    const catalog = {entities: [{entity: 'Note', description: 'Knowledge note', identity: [], schema: {type: 'object'}}], relations: [], access: {read: true, write: true, forget: true}};
    let releaseInitial: () => void = () => {};
    let releaseExpansion: () => void = () => {};
    const initialResponse = new Promise<void>(resolve => {releaseInitial = resolve;});
    const expandedResponse = new Promise<void>(resolve => {releaseExpansion = resolve;});
    let initialRequested = false;
    let expansionRequested = false;
    await page.route('**/api/panel/**', async route => {
        const url = new URL(route.request().url());
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'}, channel: 'slack', authMethod: 'magic_link', csrfToken: 'test-csrf', expiresAt: '2099-01-01T00:00:00.000Z'};
        if (url.pathname.endsWith('/teams')) body = {items: ['core', 'delivery'].map(teamId => ({teamId, name: `${teamId} team`, settings: {}, revision: 1, updatedAt: '2026-09-01T00:00:00.000Z'})), total: 2};
        if (url.pathname.endsWith('/memory')) body = {items: [preview, center, left, right], catalog};
        if (url.pathname.endsWith('/memory/detail')) {
            const expanding = url.searchParams.get('id') === left.id;
            if (url.searchParams.get('teamId') === 'delivery') {
                if (expanding) {expansionRequested = true; await expandedResponse;}
                else {initialRequested = true; await initialResponse;}
            }
            body = {node: expanding ? left : center, neighbors: (expanding ? [extra] : [left, right]).map(neighbor => ({relation: 'relatesTo', direction: 'out', node: neighbor}))};
        }
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/memory?team=delivery&entity=Note&tab=graph');
    const graph = page.getByRole('img', {name: /Граф записей памяти/});
    await expect(graph).toBeVisible();
    const readGraph = () => graph.evaluate(element => {
        const cy = (element as GraphContainer)._cyreg.cy;
        return {count: cy.nodes().length, zoom: cy.zoom(), pan: cy.pan(), bounds: cy.elements().renderedBoundingBox(), width: element.clientWidth, height: element.clientHeight};
    });
    await expect.poll(async () => (await readGraph()).count).toBe(1);
    expect((await readGraph()).zoom).toBeLessThanOrEqual(1);
    await page.getByRole('combobox', {name: 'Центр графа памяти'}).click();
    await page.locator('.ant-select-dropdown:visible').getByText('Note · Rollback order', {exact: true}).click();
    await expect.poll(() => initialRequested).toBe(true);
    expect((await readGraph()).count).toBe(1);
    releaseInitial();
    await expect.poll(async () => (await readGraph()).count).toBe(3);
    await expect(page.locator('.ant-select-dropdown:visible')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const fitted = await readGraph();
    expect(fitted.zoom).toBeLessThanOrEqual(1);
    expect(fitted.bounds.x1).toBeGreaterThanOrEqual(0);
    expect(fitted.bounds.y1).toBeGreaterThanOrEqual(0);
    expect(fitted.bounds.x2).toBeLessThanOrEqual(fitted.width);
    expect(fitted.bounds.y2).toBeLessThanOrEqual(fitted.height);
    await graph.screenshot({path: '../test-results/panel/memory-neighborhood.png', animations: 'disabled'});
    await page.getByRole('button', {name: 'Увеличить граф'}).click();
    await graph.scrollIntoViewIfNeeded();
    const box = await graph.boundingBox();
    if (!box) throw new Error('Graph has no rendered viewport');
    await page.mouse.move(box.x + 25, box.y + 25);
    await page.mouse.down();
    await page.mouse.move(box.x + 75, box.y + 60, {steps: 5});
    await page.mouse.up();
    const explored = await readGraph();
    expect(explored.zoom).toBeGreaterThan(fitted.zoom);
    expect(explored.pan).not.toEqual(fitted.pan);
    await page.getByRole('button', {name: 'Release checklist', exact: true}).click();
    await expect.poll(() => expansionRequested).toBe(true);
    releaseExpansion();
    await expect.poll(async () => (await readGraph()).count).toBe(4);
    const expanded = await readGraph();
    expect(expanded.zoom).toBe(explored.zoom);
    expect(expanded.pan).toEqual(explored.pan);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('combobox', {name: 'Команда памяти'}).click();
    await page.locator('.ant-select-dropdown:visible').getByText('core team', {exact: true}).click();
    await expect.poll(async () => (await readGraph()).count).toBe(1);
    await page.getByRole('combobox', {name: 'Центр графа памяти'}).click();
    await page.locator('.ant-select-dropdown:visible').getByText('Note · Rollback order', {exact: true}).click();
    await expect.poll(async () => (await readGraph()).count).toBe(3);
    const reset = await readGraph();
    expect(reset.zoom).toBeLessThanOrEqual(1);
    expect(reset.bounds.x1).toBeGreaterThanOrEqual(0);
    expect(reset.bounds.x2).toBeLessThanOrEqual(reset.width);
});

test('memory editor scopes a real graph to the selected team and preserves a stale correction', async ({page}) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const system = {sourceKind: 'human_explicit', trustTier: null, confidence: null, importance: null, observedAt: null,
        contentUpdatedAt: null, volatility: null, claimTitle: null, claimAttribute: null, normalizedScalar: null,
        lifecycleState: 'active', reviewState: null, retractionReason: null, supersededBy: null, validFrom: null,
        validTo: null, lastAccessedAt: null, accessCount: null, administratorAction: {actorUserId: 'admin', auditId: 'audit-1'}};
    const node = {entity: 'Note', id: 'note-1', version: 4, system, data: {title: 'Release checklist', body: 'Run smoke tests'}, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z'};
    const neighbor = {...node, id: 'note-2', data: {title: 'Release owner', body: 'Check with the release lead'}};
    const catalog = {entities: [{entity: 'Note', description: 'Knowledge note', package: '@sprout/test', searchable: ['title', 'body'], identity: [], schema: {$schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
        properties: {title: {type: 'string', title: 'Заголовок'}, body: {type: 'string', title: 'Содержание'}}, required: ['title', 'body']}}],
        relations: [{relation: 'relatesTo', description: 'Related note', package: '@sprout/test', from: ['Note'], to: ['Note']}], access: {read: true, write: true, forget: true}};
    const writes: unknown[] = [];
    await page.route('**/api/panel/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        let body: unknown = {items: [], total: 0};
        if (url.pathname.endsWith('/auth/session')) body = {user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'}, channel: 'slack', authMethod: 'magic_link', csrfToken: 'test-csrf', expiresAt: '2099-01-01T00:00:00.000Z'};
        if (url.pathname.endsWith('/teams')) body = {items: [{teamId: 'core', name: 'Core team', settings: {}, revision: 1, updatedAt: '2026-09-01T00:00:00.000Z'}, {teamId: 'delivery', name: 'Delivery team', settings: {}, revision: 1, updatedAt: '2026-09-01T00:00:00.000Z'}], total: 2};
        if (url.pathname.endsWith('/memory') && request.method() === 'GET') {
            expect(url.searchParams.get('teamId')).toBe('delivery');
            body = {items: [node], catalog};
        }
        if (url.pathname.endsWith('/memory/detail')) {
            expect(url.searchParams.get('teamId')).toBe('delivery');
            body = {node, neighbors: [{relation: 'relatesTo', direction: 'out', node: neighbor},
                {relation: 'evidencedBy', direction: 'out', node: {...neighbor, id: 'historical-source'}, evidenceStatus: 'historical', data: {contentDigest: 'previous-content'}},
                {relation: 'evidencedBy', direction: 'out', node: {...neighbor, id: 'current-source'}, evidenceStatus: 'current', data: {contentDigest: 'current-content'}},
                {relation: 'evidencedBy', direction: 'out', node: {...neighbor, id: 'legacy-source'}}]};
        }
        if (url.pathname.endsWith('/memory/audit')) body = {items: []};
        if (url.pathname.endsWith('/memory') && request.method() === 'POST') {
            writes.push(request.postDataJSON() as unknown);
            expect(request.headers()['x-panel-csrf']).toBe('test-csrf');
            await route.fulfill({status: 409, contentType: 'application/json', body: JSON.stringify({code: 'conflict', message: 'Memory version changed; reload before saving.'})});
            return;
        }
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto('/panel/memory?team=delivery');
    await expect(page.getByRole('heading', {name: 'Знания компании'})).toBeVisible();
    await expect(page.getByText('Delivery team', {exact: true})).toBeVisible();
    await page.getByRole('button', {name: 'Release checklist', exact: true}).click();
    await page.getByRole('tab', {name: 'Связи (4)', exact: true}).click();
    await expect(page.getByRole('img', {name: /Граф записей памяти/})).toBeVisible();
    await expect(page.getByText('Исторический источник', {exact: true})).toBeVisible();
    await expect(page.getByText('Источник текущей версии', {exact: true})).toBeVisible();
    await expect(page.getByText('Связь с версией не установлена', {exact: true})).toBeVisible();
    await page.getByRole('button', {name: 'Исправить', exact: true}).click();
    const modal = page.getByRole('dialog', {name: 'Исправить Note'});
    await expect(modal.getByRole('textbox', {name: /Заголовок/})).toHaveValue('Release checklist');
    await modal.getByRole('textbox', {name: /Заголовок/}).fill('Updated release checklist');
    await modal.getByRole('button', {name: 'Сохранить исправление'}).click();
    await expect(modal.getByText('Memory version changed; reload before saving.')).toBeVisible();
    await expect(modal.getByRole('textbox', {name: /Заголовок/})).toHaveValue('Updated release checklist');
    expect(writes).toEqual([{operation: 'correct', teamId: 'delivery', input: {entity: 'Note', id: 'note-1', expectedVersion: 4,
        data: {title: 'Updated release checklist', body: 'Run smoke tests'}, reason: 'changed', relations: []}}]);
    expect(errors).toEqual([]);
    await page.screenshot({path: '../test-results/panel/memory.png', fullPage: true});
});
