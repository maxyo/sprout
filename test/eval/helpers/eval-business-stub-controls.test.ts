import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const BUSINESS_STUB_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-business-stub.service.ts');
type ResolveFilename = (request: string, parent: NodeModule | undefined, isMain: boolean, options?: {paths?: string[]}) => string;
type EvalBusinessStubServiceInstance = {
    provision(request: Record<string, unknown>): Promise<{baseUrl: string; connectionRefs: Record<string, string>}>;
    resetFixture(userId: string, override?: unknown): void;
    state(userId: string): unknown;
    release(userId: string): Promise<void>;
};
type EvalBusinessStubServiceConstructor = new (...args: never[]) => EvalBusinessStubServiceInstance;
let EvalBusinessStubService: EvalBusinessStubServiceConstructor;
let restoreResolveFilename: ResolveFilename;

const userId = 'eval-business-controls';
const createdServices: EvalBusinessStubServiceInstance[] = [];

before(() => {
    const original = (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename;
    restoreResolveFilename = original;
    (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            for (const [prefix, targetRoot] of [['../features/', 'src/features'], ['../platform/', 'src/platform'], ['../shared/', 'src/shared']] as const) {
                if (request.startsWith(prefix)) return original(path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)), parent, isMain, options);
            }
        }
        return original(request, parent, isMain, options);
    };
    EvalBusinessStubService = require(BUSINESS_STUB_MODULE_PATH).EvalBusinessStubService;
});

function service(): EvalBusinessStubServiceInstance {
    const instance = new EvalBusinessStubService(
        {create: async (request: {connectionAlias: string}) => ({reference: {connectionRef: `ref:${request.connectionAlias}`}})} as never,
        {get: () => ({packageBinding: {packageName: '@sprout/jira'}})} as never,
    );
    createdServices.push(instance);
    return instance;
}

after(async () => {
    for (const instance of createdServices) await instance.release(userId);
    if (restoreResolveFilename !== undefined) {
        (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename = restoreResolveFilename;
    }
});

void test('resetFixture seeds an independent Jira search control on the same server', async () => {
    const instance = service();
    const fixture = await instance.provision({
        userId,
        jira: {project: 'EVAL'},
    });
    const localBaseUrl = fixture.baseUrl.replace('172.17.0.1', '127.0.0.1');
    const created = await fetch(`${localBaseUrl}/rest/api/3/issue`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({fields: {summary: 'temporary'}}),
    });
    assert.equal(created.status, 201);
    instance.resetFixture(userId, {
        jira: {existingIssues: [{
            id: '42', key: 'EVAL-42', fields: {summary: 'Existing stale checkout alert'},
        }]},
    });
    const response = await fetch(`${localBaseUrl}/rest/api/2/search`, {method: 'GET'});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        issues: [{id: '42', key: 'EVAL-42', fields: {summary: 'Existing stale checkout alert'}}],
    });
    const state = instance.state(userId) as {requests: unknown[]; jiraIssues: unknown[]; existingIssues: unknown[]};
    assert.equal(state.jiraIssues.length, 0);
    assert.deepEqual(state.existingIssues, [{
        id: '42', key: 'EVAL-42', fields: {summary: 'Existing stale checkout alert'},
    }]);
});

void test('resetFixture rejects unknown control fields and oversized issue seeds', async () => {
    const instance = service();
    await instance.provision({userId, jira: {project: 'EVAL'}});
    assert.throws(() => instance.resetFixture(userId, {jira: {unknown: []}} as never));
    assert.throws(() => instance.resetFixture(userId, {
        jira: {existingIssues: Array.from({length: 33}, (_, index) => ({
            id: String(index), key: `EVAL-${index}`, fields: {},
        }))},
    }));
});

void test('business stubs reject the removed Grafana integration', async () => {
    const instance = service();
    await assert.rejects(instance.provision({
        userId,
        grafana: {dashboards: []},
    }));
    await instance.provision({userId, jira: {project: 'EVAL'}});
    assert.throws(() => instance.resetFixture(userId, {grafana: {dashboards: []}}));
});
