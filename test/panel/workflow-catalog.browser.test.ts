import {test, expect} from '../../web/node_modules/@playwright/test';

for (const role of ['owner', 'user'] as const) {
    test(`${role} opens an encoded package workflow while another entrypoint is unavailable`, async ({page}) => {
        const available = {name: 'scm/review', displayName: null, managedRef: null, description: 'Review package changes', goal: null, packageName: '@sprout/scm', packageVersion: '1.0.0', graphDigest: 'sha256:fixture', inputSchema: {type: 'object'}, outputSchema: {type: 'object'}, canRun: true, unavailableReason: null};
        const unavailable = {...available, name: 'jira/jira-develop', canRun: false, unavailableReason: 'admission_failed'};
        const requests: string[] = [];
        await page.route('**/api/panel/**', async route => {
            const path = new URL(route.request().url()).pathname;
            let body: unknown = {items: [], total: 0};
            if (path.endsWith('/auth/session')) body = {user: {userId: `core-${role}`, name: role, teamId: 'core', role}, channel: null, authMethod: 'password', csrfToken: 'test-csrf', expiresAt: '2099-01-01T00:00:00.000Z'};
            else if (path === '/api/panel/workflows') body = {items: [available, unavailable], total: 2};
            else if (path === '/api/panel/workflows/scm%2Freview') {
                requests.push(path);
                body = {...available, steps: [{id: 'review', kind: 'value', dependencies: [], effectKinds: []}]};
            }
            await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
        });
        await page.goto('/panel/workflows');
        await expect(page.getByText('admission_failed', {exact: true})).toBeVisible();
        await page.getByRole('link', {name: /scm\/review/u}).click();
        await expect(page.getByRole('heading', {name: 'scm/review', exact: true})).toBeVisible();
        await expect(page.getByRole('button', {name: /Запустить$/u})).toBeEnabled();
        await expect(page).toHaveURL(/\/panel\/workflows\/catalog\/scm%2Freview$/u);
        expect(requests).toEqual(['/api/panel/workflows/scm%2Freview']);
        await page.reload();
        await expect(page.getByRole('heading', {name: 'scm/review', exact: true})).toBeVisible();
        expect(requests).toHaveLength(2);
    });
}
