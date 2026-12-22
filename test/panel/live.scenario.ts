import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test, expect, type APIResponse, type Page} from '../../web/node_modules/@playwright/test';
import {z} from 'zod';
import {
    PanelPasswordLogin200, GetPanelAnalyticsSummary200, PanelListUsers200, PanelGetProfile200,
    CreateWorkflowDraft200, UpdateWorkflowDraft200, ValidateWorkflowDraft200, PublishManagedWorkflow200,
    GetWorkflowDraft200, ListManagedWorkflowVersions200, PanelListWorkflows200,
    ListPanelMemory200, MutatePanelMemory200, GetPanelMemoryDetail200, GetPanelMemoryAudit200,
    PanelLaunchWorkflow200, PanelGetRun200, PanelGetRunStep200, PanelGetSession200,
} from '../../web/src/api/generated/models';

const CredentialsSchema = z.object({username: z.string().min(1), password: z.string().min(1)});
const MemoryResultSchema = z.object({entries: z.array(z.object({id: z.string(), version: z.number().int()})).min(1)});
const CorrectResultSchema = z.object({entry: z.object({id: z.string(), version: z.number().int()})});
type Session = ReturnType<typeof PanelPasswordLogin200.parse>;
type JsonResponse = Pick<APIResponse, 'status' | 'json'>;

function credentials(): z.infer<typeof CredentialsSchema> {
    const filename = process.env.PANEL_LIVE_CREDENTIALS_FILE;
    if (!filename) throw new Error('PANEL_LIVE_CREDENTIALS_FILE is required.');
    try {
        return CredentialsSchema.parse(JSON.parse(readFileSync(filename, 'utf8')) as unknown);
    } catch {
        throw new Error('Cannot read the live credentials JSON file; expected username and password strings.');
    }
}
function origin(): string {
    const configured = process.env.PANEL_LIVE_URL;
    if (!configured) throw new Error('PANEL_LIVE_URL is required.');
    return new URL(configured).origin;
}
async function json<T>(response: JsonResponse, schema: {parse(input: unknown): T}): Promise<T> {
    expect(response.status(), 'Live API request must succeed').toBe(200);
    try {
        return schema.parse(await response.json() as unknown);
    } catch {
        throw new Error('Live response does not match the generated contract.');
    }
}
async function passwordLoginRequest(page: Page, value: z.infer<typeof CredentialsSchema>): Promise<APIResponse> {
    try {
        return await page.request.post('/api/panel/auth/password/login', {headers: {Origin: origin()}, data: value});
    } catch {
        throw new Error('Live password authentication request failed.');
    }
}
async function login(page: Page): Promise<Session> {
    const session = await json(await passwordLoginRequest(page, credentials()), PanelPasswordLogin200);
    expect(session.authMethod).toBe('password');
    expect(session.user.role).toBe('admin');
    return session;
}
function mutationHeaders(session: Session): Record<string, string> {return {Origin: origin(), 'x-panel-csrf': session.csrfToken};}
async function logout(page: Page, session: Session): Promise<void> {
    const response = await page.request.post('/api/panel/auth/logout', {headers: mutationHeaders(session)});
    expect(response.status()).toBe(200);
}
async function fillProtectedField(page: Page, label: string, value: string): Promise<void> {
    try {
        await page.getByLabel(label, {exact: true}).fill(value, {timeout: 10_000});
    } catch {
        throw new Error('Cannot fill the protected live form field.');
    }
}
async function uiLogin(page: Page, value: z.infer<typeof CredentialsSchema>): Promise<Session> {
    await page.goto('/panel/');
    await fillProtectedField(page, 'Логин', value.username);
    await fillProtectedField(page, 'Пароль', value.password);
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/panel/auth/password/login' && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Войти в панель', exact: true}).click({timeout: 10_000});
    const session = await json(await pending, PanelPasswordLogin200);
    await expect(page.getByRole('heading', {name: 'Всё под контролем'})).toBeVisible();
    return session;
}
async function changePasswordInUi(page: Page, current: string, replacement: string): Promise<JsonResponse> {
    await fillProtectedField(page, 'Текущий пароль', current);
    await fillProtectedField(page, 'Новый пароль', replacement);
    await fillProtectedField(page, 'Повторите новый пароль', replacement);
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/panel/auth/password' && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Обновить пароль', exact: true}).click({timeout: 10_000});
    return pending;
}
async function restoreOriginalPassword(page: Page, original: z.infer<typeof CredentialsSchema>, replacement: string): Promise<void> {
    try {
        let response = await page.request.get('/api/panel/auth/session');
        if (response.status() !== 200) {
            response = await page.request.post('/api/panel/auth/password/login', {headers: {Origin: origin()}, data: {username: original.username, password: replacement}});
        }
        if (response.status() === 200) {
            const session = await json(response, PanelGetSession200);
            await page.request.post('/api/panel/auth/password', {headers: mutationHeaders(session), data: {...original, currentPassword: replacement}});
        }
        const confirmed = await login(page);
        await logout(page, confirmed);
    } catch {
        throw new Error('Could not verify restoration of the original isolated runtime password.');
    }
}
const prefix = (): string => `panel-live-${Date.now()}-${randomUUID().slice(0, 8)}`;
function workflowYaml(name: string, status: string): string {
    return `dslVersion: 3\nname: ${name}\nentrypoint: true\nagents: {}\ninputSchema:\n  type: object\n  additionalProperties: false\n  properties: {}\noutputSchema:\n  type: object\n  additionalProperties: false\n  properties:\n    status: {type: string}\n  required: [status]\nsteps:\n  result:\n    value:\n      status: ${status}\nreturns:\n  status: \${steps.result.output.status}\n`;
}

test('live password login rejects invalid credentials, authenticates, navigates and revokes the session', async ({page}) => {
    const errors: string[] = [];
    page.on('pageerror', error => {errors.push(error.name);});
    const invalid = await page.request.post('/api/panel/auth/password/login', {headers: {Origin: origin()}, data: {username: `missing-${randomUUID().slice(0, 8)}`, password: 'invalid-live-smoke-password'}});
    expect(invalid.status()).toBe(401);
    expect((await page.request.get('/api/panel/auth/session')).status()).toBe(401);
    const session = await login(page);
    await page.goto('/panel/');
    await expect(page.getByRole('heading', {name: 'Всё под контролем'})).toBeVisible();
    await page.getByRole('link', {name: 'Токены и стоимость', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Токены и стоимость'})).toBeVisible();
    await json(await page.request.get('/api/panel/analytics/summary'), GetPanelAnalyticsSummary200);
    await page.getByRole('link', {name: 'Пользователи и команды', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Команды', exact: true})).toBeVisible();
    const users = await json(await page.request.get('/api/panel/users'), PanelListUsers200);
    expect(users.items.some(user => user.userId === session.user.userId)).toBe(true);
    await page.getByRole('link', {name: 'Настройки', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Настройки'})).toBeVisible();
    await json(await page.request.get('/api/panel/profile'), PanelGetProfile200);
    await logout(page, session);
    expect((await page.request.get('/api/panel/auth/session')).status()).toBe(401);
    await page.reload();
    await expect(page.getByRole('heading', {name: /Добро пожаловать/})).toBeVisible();
    expect(errors).toEqual([]);
});

test('live managed workflow draft saves, validates, publishes and completes a value-only run with retained steps', async ({page}) => {
    const session = await login(page);
    const headers = mutationHeaders(session);
    const name = prefix();
    const draft = await json(await page.request.post('/api/panel/editor/drafts', {headers, data: {teamId: session.user.teamId, name, yaml: workflowYaml(name, 'initial'), origin: {type: 'managed'}}}), CreateWorkflowDraft200);
    const editedYaml = workflowYaml(name, 'checked');
    const edited = await json(await page.request.patch(`/api/panel/editor/drafts/${draft.id}`, {headers, data: {name, yaml: editedYaml, expectedRevision: draft.revision}}), UpdateWorkflowDraft200);
    expect(edited.revision).toBe(draft.revision + 1);
    const stale = await page.request.patch(`/api/panel/editor/drafts/${draft.id}`, {headers, data: {name, yaml: workflowYaml(name, 'stale'), expectedRevision: draft.revision}});
    expect(stale.status()).toBe(409);
    const validation = await json(await page.request.post(`/api/panel/editor/drafts/${draft.id}/validate`, {headers}), ValidateWorkflowDraft200);
    expect(validation.valid, 'Value-only workflow must compile against the installed runtime').toBe(true);
    const published = await json(await page.request.post(`/api/panel/editor/drafts/${draft.id}/publish`, {headers, data: {expectedRevision: edited.revision}}), PublishManagedWorkflow200);
    expect(published.available).toBe(true);
    expect(published.active).toBe(true);
    const retained = await json(await page.request.get(`/api/panel/editor/drafts/${draft.id}`), GetWorkflowDraft200);
    expect(retained.yaml).toBe(editedYaml);
    const versions = await json(await page.request.get(`/api/panel/editor/drafts/${draft.id}/versions`), ListManagedWorkflowVersions200);
    expect(versions.items.some(item => item.executionName === published.executionName && item.active)).toBe(true);
    const catalog = await json(await page.request.get('/api/panel/workflows', {params: {search: published.executionName, limit: 100}}), PanelListWorkflows200);
    expect(catalog.items.some(item => item.name === published.executionName && item.canRun)).toBe(true);
    await page.goto(`/panel/workflows/drafts/${draft.id}`);
    await expect(page.getByRole('textbox', {name: 'Название workflow'})).toHaveValue(name);
    await expect(page.locator('.react-flow__node')).toHaveCount(1);
    const launched = await json(await page.request.post('/api/panel/runs', {headers, data: {workflowName: published.executionName, inputs: {}, idempotencyKey: randomUUID()}}), PanelLaunchWorkflow200);
    await expect.poll(async () => {
        const detail = await json(await page.request.get(`/api/panel/runs/${launched.runId}`), PanelGetRun200);
        return detail.run.status;
    }, {timeout: 45_000, intervals: [200, 500, 1000], message: 'The value-only workflow must complete without LLM or channel credentials'}).toBe('completed');
    const run = await json(await page.request.get(`/api/panel/runs/${launched.runId}`), PanelGetRun200);
    expect(run.run.finishedAt).not.toBeNull();
    expect(run.run.error).toBeNull();
    expect(run.outputJson === null ? null : JSON.parse(run.outputJson) as unknown).toEqual({status: 'checked'});
    const resultStep = run.report?.steps.find(step => step.stepId === 'result');
    if (!resultStep) throw new Error('Completed workflow report does not contain its result step.');
    expect(resultStep.status).toBe('completed');
    const step = await json(await page.request.get(`/api/panel/runs/${launched.runId}/steps/result`, {params: {stateScope: resultStep.stateScope}}), PanelGetRunStep200);
    expect(step.status).toBe('completed');
    expect(step.outputJson === null ? null : JSON.parse(step.outputJson) as unknown).toEqual({status: 'checked'});
    await page.goto(`/panel/workflows/runs/${launched.runId}`);
    await expect(page.getByRole('heading', {name, exact: true})).toBeVisible();
    await page.getByRole('tab', {name: 'Шаги', exact: true}).click();
    await page.getByRole('button', {name: 'result', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Результат', exact: true})).toBeVisible();
    await logout(page, session);
});

test('live memory creates and corrects a unique team Note using the installed entity contract', async ({page}) => {
    test.skip(process.env.PANEL_LIVE_MEMORY !== '1', 'Set PANEL_LIVE_MEMORY=1 to exercise memory writes in the isolated runtime.');
    const session = await login(page);
    const headers = mutationHeaders(session);
    const teamId = session.user.teamId;
    const title = prefix();
    const listed = await json(await page.request.get('/api/panel/memory', {params: {teamId, entity: 'Note', limit: 50, includeCatalog: 'true'}}), ListPanelMemory200);
    const catalog = z.object({entities: z.array(z.object({entity: z.string()}))}).parse(listed.catalog);
    expect(catalog.entities.some(entity => entity.entity === 'Note'), 'Installed memory catalogue must include the Note entity').toBe(true);
    const created = await json(await page.request.post('/api/panel/memory', {headers, data: {operation: 'remember', teamId, input: {candidates: [{ref: 'smoke-note', entity: 'Note', data: {title, body: 'Isolated panel live smoke test.', category: 'fact', tags: ['panel-live-smoke']}, attribute: title, subject: {kind: 'team'}, relations: []}]}}}), MutatePanelMemory200);
    const entry = MemoryResultSchema.parse(created.result).entries[0];
    const corrected = await json(await page.request.post('/api/panel/memory', {headers, data: {operation: 'correct', teamId, input: {entity: 'Note', id: entry.id, expectedVersion: entry.version, data: {body: 'Corrected by the isolated panel live smoke test.'}, reason: 'changed', relations: []}}}), MutatePanelMemory200);
    const current = CorrectResultSchema.parse(corrected.result).entry;
    const detail = await json(await page.request.get('/api/panel/memory/detail', {params: {teamId, entity: 'Note', id: current.id}}), GetPanelMemoryDetail200);
    expect(detail.node?.data.body).toBe('Corrected by the isolated panel live smoke test.');
    const audit = await json(await page.request.get('/api/panel/memory/audit', {params: {teamId}}), GetPanelMemoryAudit200);
    expect(audit.items.some(item => item.id === corrected.auditId && item.status === 'completed')).toBe(true);
    await page.goto(`/panel/memory?team=${encodeURIComponent(teamId)}`);
    await expect(page.getByRole('heading', {name: 'Знания компании'})).toBeVisible();
    await expect(page.getByRole('button', {name: title, exact: true}).first()).toBeVisible();
    await logout(page, session);
});

test('live UI password change rejects the wrong current password, revokes other sessions and restores the original', async ({page, browser}) => {
    test.skip(process.env.PANEL_LIVE_PASSWORD_MUTATION !== '1', 'Set PANEL_LIVE_PASSWORD_MUTATION=1 for password mutation in the disposable local runtime.');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin()).hostname)) throw new Error('Password mutation smoke is restricted to a disposable loopback runtime.');
    test.setTimeout(120_000);
    const original = credentials();
    const replacement = `Panel-live-${randomUUID()}-${randomUUID()}`;
    const otherBrowser = await browser.newContext({baseURL: origin()});
    const otherPage = await otherBrowser.newPage();
    let mutationAttempted = false;
    try {
        await login(otherPage);
        const session = await uiLogin(page, original);
        await page.getByRole('link', {name: 'Настройки', exact: true}).click();
        await page.getByRole('tab', {name: 'Пароль и вход', exact: true}).click();
        mutationAttempted = true;
        const rejected = await changePasswordInUi(page, `incorrect-${randomUUID()}`, replacement);
        expect(rejected.status()).toBe(401);
        await expect(page.getByText('Invalid username or password.', {exact: true})).toBeVisible();
        for (const label of ['Текущий пароль', 'Новый пароль', 'Повторите новый пароль']) {
            await expect.poll(async () => (await page.getByLabel(label, {exact: true}).inputValue()) === '', {message: 'Submitted password fields must be cleared'}).toBe(true);
        }
        expect((await page.request.get('/api/panel/auth/session')).status()).toBe(200);
        expect((await otherPage.request.get('/api/panel/auth/session')).status()).toBe(200);
        const accepted = await changePasswordInUi(page, original.password, replacement);
        expect(accepted.status()).toBe(200);
        await expect(page.getByRole('status')).toHaveText('Пароль сохранён');
        const retained = await json(await page.request.get('/api/panel/auth/session'), PanelGetSession200);
        expect(retained.csrfToken === session.csrfToken, 'The current browser session must remain usable').toBe(true);
        expect((await otherPage.request.get('/api/panel/auth/session')).status()).toBe(401);
        const oldLogin = await passwordLoginRequest(otherPage, original);
        expect(oldLogin.status()).toBe(401);
        await page.getByRole('button', {name: 'Выйти', exact: true}).click();
        await expect(page.getByRole('heading', {name: /Добро пожаловать/})).toBeVisible();
        const replacedSession = await uiLogin(page, {username: original.username, password: replacement});
        expect(replacedSession.user.userId).toBe(session.user.userId);
    } finally {
        try {
            if (mutationAttempted) await restoreOriginalPassword(page, original, replacement);
        } finally {
            await page.locator('input[type="password"]').evaluateAll(inputs => {
                for (const input of inputs) if (input instanceof HTMLInputElement) input.value = '';
            }).catch(() => undefined);
            await otherBrowser.close();
        }
    }
});
