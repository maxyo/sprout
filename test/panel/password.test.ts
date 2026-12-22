import {test, expect, type Page} from '../../web/node_modules/@playwright/test';
import type {PanelGetSession200, PanelGetPasswordSettings200, PanelGetProfile200} from '../../web/src/api/generated/models';

const session: PanelGetSession200 = {
    user: {userId: 'admin', name: 'Мария', teamId: 'core', role: 'admin'},
    channel: 'slack',
    authMethod: 'magic_link',
    csrfToken: 'password-test-csrf',
    expiresAt: '2099-01-01T00:00:00.000Z',
};
const profile: PanelGetProfile200 = {
    userId: 'admin', teamId: 'core', name: 'Мария', timezone: null,
    customPrompt: null, shareLlmApiKey: false, useTeamLlmQuota: false,
};
async function mockSettings(page: Page, settings: () => PanelGetPasswordSettings200): Promise<void> {
    await page.route('**/api/panel/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const body: unknown = path.endsWith('/auth/session') ? session
            : path.endsWith('/auth/password') ? settings()
                : path.endsWith('/profile') ? profile : {items: [], total: 0};
        await route.fulfill({json: body});
    });
}
async function openPasswordSettings(page: Page): Promise<void> {
    await page.goto('/panel/settings');
    await page.getByRole('tab', {name: 'Пароль и вход'}).click();
}
async function expectNoStoredPassword(page: Page, secret: string): Promise<void> {
    const stored = await page.evaluate(() => JSON.stringify({local: {...localStorage}, session: {...sessionStorage}}));
    expect(stored).not.toContain(secret);
}

test('password login clears failed credentials and opens the same canonical user without a bot context', async ({page}) => {
    await mockSettings(page, () => ({username: 'maria', configured: true, canInitialize: false}));
    await page.route('**/api/panel/auth/session', route => route.fulfill({status: 401, json: {code: 'unauthorized', message: 'Login required'}}));
    const requests: unknown[] = [];
    await page.route('**/api/panel/auth/password/login', async route => {
        requests.push(route.request().postDataJSON() as unknown);
        expect(route.request().headers().origin).toBe(new URL(page.url()).origin);
        if (requests.length === 1) await route.fulfill({status: 401, json: {code: 'unauthorized', message: 'Invalid username or password.'}});
        else await route.fulfill({json: {...session, authMethod: 'password', channel: null}});
    });
    await page.goto('/panel/settings');
    await expect(page.getByText('$panel', {exact: true})).toBeVisible();
    await expect(page.getByText('/panel', {exact: true})).toBeVisible();
    await expect(page.getByLabel('Логин', {exact: true})).toHaveAttribute('autocomplete', 'username');
    await expect(page.getByLabel('Пароль', {exact: true})).toHaveAttribute('autocomplete', 'current-password');
    await page.getByLabel('Логин', {exact: true}).fill('  MARIA  ');
    await page.getByLabel('Пароль', {exact: true}).fill('incorrect-password');
    await page.getByRole('button', {name: 'Войти в панель', exact: true}).click();
    await expect(page.getByText('Invalid username or password.')).toBeVisible();
    await expect(page.getByLabel('Пароль', {exact: true})).toHaveValue('');
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expectNoStoredPassword(page, 'incorrect-password');
    await page.screenshot({path: '../test-results/panel/password-login.png', fullPage: true});
    await page.getByLabel('Пароль', {exact: true}).fill('correct-password');
    await page.getByRole('button', {name: 'Войти в панель', exact: true}).click();
    await expect(page.getByRole('navigation', {name: 'Основная навигация'})).toBeVisible();
    await expect(page.locator('.profile-name')).toHaveText('Мария');
    await page.getByRole('tab', {name: 'Пароль и вход'}).click();
    await expect(page.getByText('Включён', {exact: true})).toBeVisible();
    expect(requests).toEqual([{username: 'maria', password: 'incorrect-password'}, {username: 'maria', password: 'correct-password'}]);
    await expectNoStoredPassword(page, 'correct-password');
});

test('fresh magic session sets an initial password with CSRF and clears all password fields', async ({page}) => {
    let configured = false;
    await mockSettings(page, () => ({username: configured ? 'maria' : null, configured, canInitialize: !configured}));
    const requests: unknown[] = [];
    await page.route('**/api/panel/auth/password', async route => {
        if (route.request().method() === 'GET') {await route.fallback(); return;}
        expect(route.request().headers()['x-panel-csrf']).toBe(session.csrfToken);
        requests.push(route.request().postDataJSON() as unknown);
        configured = true;
        await route.fulfill({json: {ok: true}});
    });
    await openPasswordSettings(page);
    await expect(page.getByLabel('Текущий пароль', {exact: true})).toHaveCount(0);
    await page.getByLabel('Логин для входа', {exact: true}).fill('MARIA');
    await expect(page.getByLabel('Новый пароль', {exact: true})).toHaveAttribute('autocomplete', 'new-password');
    await page.getByLabel('Новый пароль', {exact: true}).fill('initial-password');
    await page.getByLabel('Повторите новый пароль', {exact: true}).fill('initial-password');
    await page.getByRole('button', {name: 'Настроить пароль', exact: true}).click();
    await expect(page.getByRole('status')).toHaveText('Пароль сохранён');
    await expect(page.getByText('Включён', {exact: true})).toBeVisible();
    await expect(page.getByLabel('Новый пароль', {exact: true})).toHaveValue('');
    await expect(page.getByLabel('Повторите новый пароль', {exact: true})).toHaveValue('');
    await expect(page.getByLabel('Текущий пароль', {exact: true})).toHaveValue('');
    expect(requests).toEqual([{username: 'maria', password: 'initial-password'}]);
    await expectNoStoredPassword(page, 'initial-password');
    await page.screenshot({path: '../test-results/panel/password-settings.png', fullPage: true});
});

test('changing password requires the current password and keeps the session on a failed check', async ({page}) => {
    await mockSettings(page, () => ({username: 'maria', configured: true, canInitialize: false}));
    const requests: unknown[] = [];
    await page.route('**/api/panel/auth/password', async route => {
        if (route.request().method() === 'GET') {await route.fallback(); return;}
        expect(route.request().headers()['x-panel-csrf']).toBe(session.csrfToken);
        requests.push(route.request().postDataJSON() as unknown);
        if (requests.length === 1) await route.fulfill({status: 401, json: {code: 'unauthorized', message: 'Invalid username or password.'}});
        else await route.fulfill({json: {ok: true}});
    });
    await openPasswordSettings(page);
    await expect(page.getByLabel('Текущий пароль', {exact: true})).toHaveAttribute('autocomplete', 'current-password');
    await page.getByLabel('Новый пароль', {exact: true}).fill('replacement-password');
    await page.getByLabel('Повторите новый пароль', {exact: true}).fill('replacement-password');
    await page.getByRole('button', {name: 'Обновить пароль', exact: true}).click();
    await expect(page.getByText('Введите текущий пароль.', {exact: true})).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByLabel('Текущий пароль', {exact: true}).fill('wrong-current');
    await page.getByRole('button', {name: 'Обновить пароль', exact: true}).click();
    await expect(page.getByText('Invalid username or password.')).toBeVisible();
    await expect(page.getByRole('navigation', {name: 'Основная навигация'})).toBeVisible();
    for (const label of ['Текущий пароль', 'Новый пароль', 'Повторите новый пароль']) await expect(page.getByLabel(label, {exact: true})).toHaveValue('');
    await expect(page.getByLabel('Логин для входа', {exact: true})).toHaveValue('maria');
    await page.getByLabel('Текущий пароль', {exact: true}).fill('correct-current');
    await page.getByLabel('Новый пароль', {exact: true}).fill('replacement-password');
    await page.getByLabel('Повторите новый пароль', {exact: true}).fill('replacement-password');
    await page.getByRole('button', {name: 'Обновить пароль', exact: true}).click();
    await expect(page.getByRole('status')).toHaveText('Пароль сохранён');
    expect(requests).toEqual([
        {username: 'maria', password: 'replacement-password', currentPassword: 'wrong-current'},
        {username: 'maria', password: 'replacement-password', currentPassword: 'correct-current'},
    ]);
    await expectNoStoredPassword(page, 'replacement-password');
    await expectNoStoredPassword(page, 'correct-current');
});

test('initial setup outside a fresh magic session asks for a new link and offers no password mutation', async ({page}) => {
    await mockSettings(page, () => ({username: null, configured: false, canInitialize: false}));
    await openPasswordSettings(page);
    await expect(page.getByText('Для первого пароля войдите по новой ссылке')).toBeVisible();
    await expect(page.getByText('$panel', {exact: true})).toBeVisible();
    await expect(page.getByText('/panel', {exact: true})).toBeVisible();
    await expect(page.getByLabel('Новый пароль', {exact: true})).toHaveCount(0);
    await expect(page.getByRole('button', {name: 'Настроить пароль', exact: true})).toHaveCount(0);
});
