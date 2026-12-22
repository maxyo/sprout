import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {normalizeJiraTask} from '../../../packages/jira/src/tools/jira-planning-tools.service';
import {extractAdfText} from '../../../packages/jira/src/domain/jira-value.utils';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {fixtureIssue} from './jira-stored-plan-fixture';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const SERVICE_SOURCE = path.join(
    REPOSITORY_ROOT,
    'test/eval/overlay/src/eval/eval-atlassian-stub.service.ts',
);

type JiraStubStateIssue = {
    key: string;
    description: string;
    status: string;
    properties: Record<string, unknown>;
    transitions: {id: string; name: string; to: string}[];
    comments: {author: string; body: string}[];
};

type JiraStubState = {
    externalEdits: Array<{issueKey: string; readOrdinal: number; previousDescription: string; description: string}>;
    issues: JiraStubStateIssue[];
    mutations: {kind: string; issueKey: string; method: string; path: string}[];
    requests: {method: string; path: string}[];
};

type AtlassianStub = {
    provision(request: unknown): Promise<{baseUrl: string}>;
    state(userId: string): {jira: JiraStubState | null} | null;
    release(userId: string): Promise<void>;
};

type AtlassianStubModule = {
    EvalAtlassianStubService: new (connections: unknown, registry: unknown) => AtlassianStub;
};

// The overlay resolves its production imports only after Docker copies it under
// `src/`, so the focused test mirrors that layout in an isolated directory.
let overlayModuleRoot: string | null = null;
let EvalAtlassianStubService: AtlassianStubModule['EvalAtlassianStubService'];

before(() => {
    overlayModuleRoot = mkdtempSync(path.join(os.tmpdir(), 'eval-atlassian-module-'));
    const evalDirectory = path.join(overlayModuleRoot, 'src/eval');
    mkdirSync(evalDirectory, {recursive: true});
    const serviceCopy = path.join(evalDirectory, path.basename(SERVICE_SOURCE));
    copyFileSync(SERVICE_SOURCE, serviceCopy);
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'src/features'),
        path.join(overlayModuleRoot, 'src/features'),
        'dir',
    );
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'node_modules'),
        path.join(overlayModuleRoot, 'node_modules'),
        'dir',
    );
    ({EvalAtlassianStubService} = require(serviceCopy) as AtlassianStubModule);
});

after(() => {
    if (overlayModuleRoot === null) return;
    rmSync(overlayModuleRoot, {recursive: true, force: true});
});

const CONNECTIONS = {
    create: async () => ({reference: {connectionRef: 'integration-connection:v1:eval'}}),
};
const REGISTRY = {get: () => ({packageBinding: {packageName: '@sprout/eval'}})};
const USER_ID = 'eval:workflow:atlassian-test';

type Fixture = {
    readonly stub: AtlassianStub;
    readonly origin: string;
    readonly state: () => JiraStubState;
};

async function withStub(
    jira: unknown,
    run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
    const stub = new EvalAtlassianStubService(CONNECTIONS, REGISTRY);
    const provisioned = await stub.provision({userId: USER_ID, jira});
    // The advertised host is the Docker bridge gateway, which this test cannot
    // reach; only the bound port is addressable from here.
    const port = new URL(provisioned.baseUrl).port;
    try {
        await run({
            stub,
            origin: `http://127.0.0.1:${port}`,
            state: () => {
                const captured = stub.state(USER_ID)?.jira ?? null;
                assert.ok(captured !== null, 'expected captured Jira stub state');
                return captured;
            },
        });
    } finally {
        await stub.release(USER_ID);
    }
}

async function request(
    origin: string,
    method: string,
    pathname: string,
    body?: unknown,
): Promise<{status: number; payload: unknown}> {
    const response = await fetch(`${origin}${pathname}`, {
        method,
        ...(body === undefined
            ? {}
            : {body: JSON.stringify(body), headers: {'content-type': 'application/json'}}),
    });
    const text = await response.text();
    return {
        status: response.status,
        payload: text.length === 0 ? null : (JSON.parse(text) as unknown),
    };
}

function issueStatus(payload: unknown): unknown {
    const fields = (payload as {fields?: {status?: {name?: unknown}}}).fields;
    return fields?.status?.name;
}

const DEFAULT_CHAIN_ISSUE = {
    key: 'EVAL-101',
    summary: 'Add a retry to the ingest worker',
    description: 'The worker gives up on the first 5xx.',
};

void test('Jira fixture edit changes only the configured issue on its exact GET ordinal', async () => {
    await withStub({issues: [
        {...DEFAULT_CHAIN_ISSUE, editOnRead: {ordinal: 2, description: 'The task changed before publication.'}},
        {...DEFAULT_CHAIN_ISSUE, key: 'EVAL-102'},
    ]}, async ({origin, state}) => {
        const initial = await request(origin, 'GET', '/rest/api/3/issue/EVAL-101');
        assert.ok(JSON.stringify(initial.payload).includes(DEFAULT_CHAIN_ISSUE.description));
        await request(origin, 'GET', '/rest/api/3/issue/EVAL-101/transitions');
        await request(origin, 'GET', '/rest/api/3/issue/EVAL-101/properties/example');
        await request(origin, 'GET', '/rest/api/3/issue/EVAL-102');
        assert.deepEqual(state().externalEdits, []);
        const changed = await request(origin, 'GET', '/rest/api/2/issue/EVAL-101');
        assert.ok(JSON.stringify(changed.payload).includes('The task changed before publication.'));
        const payloadSchema = z.object({key: z.string(), fields: z.object({summary: z.string(), description: z.unknown()})});
        const taskHash = (payload: unknown) => {
            const parsed = payloadSchema.parse(payload);
            const issue = {...fixtureIssue(parsed.key, extractAdfText(parsed.fields.description), parsed.fields.description), summary: parsed.fields.summary};
            return calculateCanonicalTaskHash(normalizeJiraTask(issue, [], parsed.key).task);
        };
        const beforeHash = taskHash(initial.payload);
        const afterHash = taskHash(changed.payload);
        assert.notEqual(beforeHash.digest, afterHash.digest);
        const workflow = z.object({steps: z.object({guard: z.object({value: z.string()})})})
            .parse(loadYaml(readFileSync(path.join(REPOSITORY_ROOT, 'packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
        assert.equal(evaluateWorkflowExpression(workflow.steps.guard.value, {
            inputs: {}, context: {}, steps: {
                observe: {output: {guard: {taskSnapshotHash: beforeHash}}},
                're-observe': {output: {guard: {taskSnapshotHash: afterHash}}},
            },
        }), false, 'the actual Jira planning publication guard must reject the changed source');
        await request(origin, 'GET', '/rest/api/3/issue/EVAL-101');
        assert.deepEqual(state().externalEdits, [{
            issueKey: 'EVAL-101', readOrdinal: 2,
            previousDescription: DEFAULT_CHAIN_ISSUE.description,
            description: 'The task changed before publication.',
        }]);
        assert.equal(state().issues.find(({key}) => key === 'EVAL-102')?.description, DEFAULT_CHAIN_ISSUE.description);
        assert.deepEqual(state().mutations, [], 'a simulated reporter edit is not a workflow write');
    });
});

void test('Jira fixture edit rejects invalid ordinals and arbitrary mutation fields', async () => {
    for (const editOnRead of [
        {ordinal: 0, description: 'changed'},
        {ordinal: 1, description: 'changed'},
        {ordinal: 101, description: 'changed'},
        {ordinal: 2, description: ''},
        {ordinal: 2, description: 'changed', script: 'not executable'},
    ]) {
        const stub = new EvalAtlassianStubService(CONNECTIONS, REGISTRY);
        await assert.rejects(stub.provision({userId: USER_ID, jira: {issues: [{...DEFAULT_CHAIN_ISSUE, editOnRead}]}}));
    }
});

void test('the Jira stub offers only the transition available from the current status', async () => {
    await withStub({issues: [DEFAULT_CHAIN_ISSUE]}, async ({origin, state}) => {
        const fromTodo = await request(origin, 'GET', '/rest/api/3/issue/EVAL-101/transitions');
        assert.equal(fromTodo.status, 200);
        assert.deepEqual(fromTodo.payload, {
            expand: 'transitions',
            transitions: [{id: '21', name: 'In Progress', to: {name: 'In Progress'}}],
        });

        // A transition that is not reachable from "To Do" is refused, not applied.
        const skipped = await request(
            origin,
            'POST',
            '/rest/api/3/issue/EVAL-101/transitions',
            {transition: {id: '41'}},
        );
        assert.equal(skipped.status, 400);
        assert.equal(state().issues[0]?.status, 'To Do');

        const unknownId = await request(
            origin,
            'POST',
            '/rest/api/3/issue/EVAL-101/transitions',
            {transition: {id: '99'}},
        );
        assert.equal(unknownId.status, 400);

        const applied = await request(
            origin,
            'POST',
            '/rest/api/3/issue/EVAL-101/transitions',
            {transition: {id: '21'}},
        );
        assert.equal(applied.status, 204);
        const issue = await request(origin, 'GET', '/rest/api/3/issue/EVAL-101');
        assert.equal(issueStatus(issue.payload), 'In Progress');
        assert.equal(state().issues[0]?.status, 'In Progress');

        const fromInProgress = await request(
            origin,
            'GET',
            '/rest/api/2/issue/EVAL-101/transitions',
        );
        assert.deepEqual(fromInProgress.payload, {
            expand: 'transitions',
            transitions: [{id: '31', name: 'In Review', to: {name: 'In Review'}}],
        });

        assert.deepEqual(state().mutations.map(({kind, method}) => ({kind, method})), [
            {kind: 'transition', method: 'POST'},
        ]);
        assert.equal(state().issues[0]?.transitions.length, 4);
    });
});

void test('a declared transition chain replaces the default one', async () => {
    await withStub({
        issues: [{
            ...DEFAULT_CHAIN_ISSUE,
            status: 'Triage',
            transitions: [
                {id: '5', name: 'Triage', to: 'Triage'},
                {id: '7', name: 'Ship it', to: 'Shipped'},
            ],
        }],
    }, async ({origin, state}) => {
        const available = await request(origin, 'GET', '/rest/api/3/issue/EVAL-101/transitions');
        assert.deepEqual(available.payload, {
            expand: 'transitions',
            transitions: [{id: '7', name: 'Ship it', to: {name: 'Shipped'}}],
        });
        const applied = await request(
            origin,
            'POST',
            '/rest/api/3/issue/EVAL-101/transitions',
            {transition: {id: '7'}},
        );
        assert.equal(applied.status, 204);
        assert.equal(state().issues[0]?.status, 'Shipped');
        // The chain has no successor for its last status.
        const exhausted = await request(origin, 'GET', '/rest/api/3/issue/EVAL-101/transitions');
        assert.deepEqual(exhausted.payload, {expand: 'transitions', transitions: []});
    });
});

void test('the Jira stub serves, replaces and deletes issue entity properties', async () => {
    await withStub({
        issues: [{
            ...DEFAULT_CHAIN_ISSUE,
            properties: {'sprout.technical-plan': {version: 1}},
        }],
    }, async ({origin, state}) => {
        const seeded = await request(
            origin,
            'GET',
            '/rest/api/3/issue/EVAL-101/properties/sprout.technical-plan',
        );
        assert.equal(seeded.status, 200);
        assert.deepEqual(seeded.payload, {
            key: 'sprout.technical-plan',
            value: {version: 1},
        });

        const missing = await request(
            origin,
            'GET',
            '/rest/api/3/issue/EVAL-101/properties/sprout.absent',
        );
        assert.equal(missing.status, 404);

        const created = await request(
            origin,
            'PUT',
            '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
            {state: 'pending'},
        );
        assert.equal(created.status, 201);
        const replaced = await request(
            origin,
            'PUT',
            '/rest/api/2/issue/EVAL-101/properties/sprout.review-state',
            {state: 'done'},
        );
        assert.equal(replaced.status, 200);
        assert.deepEqual(
            (await request(
                origin,
                'GET',
                '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
            )).payload,
            {key: 'sprout.review-state', value: {state: 'done'}},
        );

        // A property write never reaches the description the checks read.
        assert.equal(
            state().issues[0]?.description,
            'The worker gives up on the first 5xx.',
        );
        assert.deepEqual(state().issues[0]?.properties, {
            'sprout.technical-plan': {version: 1},
            'sprout.review-state': {state: 'done'},
        });
        assert.deepEqual(state().mutations.map(({kind}) => kind), ['property', 'property']);

        const deleted = await request(
            origin,
            'DELETE',
            '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
        );
        assert.equal(deleted.status, 204);
        assert.equal(
            (await request(
                origin,
                'GET',
                '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
            )).status,
            404,
        );
        assert.equal(
            (await request(
                origin,
                'DELETE',
                '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
            )).status,
            404,
        );
        assert.deepEqual(state().mutations.map(({kind}) => kind), [
            'property',
            'property',
            'property',
        ]);
    });
});

void test('the Jira stub rejects property and transition writes it cannot honour', async () => {
    await withStub({issues: [DEFAULT_CHAIN_ISSUE]}, async ({origin, state}) => {
        assert.equal(
            (await request(
                origin,
                'PUT',
                '/rest/api/3/issue/EVAL-101/properties/sprout.review-state',
            )).status,
            400,
        );
        assert.equal(
            (await request(
                origin,
                'GET',
                '/rest/api/3/issue/EVAL-404/properties/sprout.review-state',
            )).status,
            404,
        );
        assert.equal(
            (await request(origin, 'GET', '/rest/api/3/issue/EVAL-404/transitions')).status,
            404,
        );
        assert.equal(
            (await request(origin, 'POST', '/rest/api/3/issue/EVAL-101/transitions', {})).status,
            400,
        );
        assert.deepEqual(state().mutations, []);
    });
});
