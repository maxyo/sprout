import 'reflect-metadata';
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {
    collectSproutPackageModuleContribution,
    readSproutPackageModuleDescriptorProviders,
} from '@sprout/sdk/package';
import type {z} from '@sprout/sdk/package';
type ZodType = z.ZodType;
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    compileZodScriptType,
    type ZodScriptObjectMetadata,
} from '../../../src/features/workflows/engine/zod-script-bridge';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {SproutPackageModule} from '../src/main';

// `z.record(z.string(), z.unknown())` is invisible to the workflow expression
// layer: the Zod->JavaScript bridge has no JavaScript type for `unknown`, so every tool whose
// output wraps a raw Jira record used to be unusable from `${steps.*.output}`.
// The generic record value is `z.json()` now, which the bridge lowers to a dynamic JSON type.
const GENERIC_RECORD_OUTPUT_TOOLS = [
    {toolId: 'jql_search', field: 'issues'},
    {toolId: 'list_project_versions', field: 'versions'},
    {toolId: 'list_jira_remote_links', field: 'remoteLinks'},
] as const;

let moduleRefPromise: Promise<TestingModule> | undefined;

async function createModuleRef(): Promise<TestingModule> {
    const moduleRef = await Test.createTestingModule({
        imports: [SproutPackageModule],
    }).compile();
    try {
        await moduleRef.init();
        return moduleRef;
    } catch (error) {
        await moduleRef.close();
        throw error;
    }
}

async function loadToolOutputs(): Promise<Map<string, ZodType>> {
    moduleRefPromise ??= createModuleRef();
    const moduleRef = await moduleRefPromise;
    const providerClasses = readSproutPackageModuleDescriptorProviders(SproutPackageModule);
    assert.ok(providerClasses.length > 0);
    const contribution = collectSproutPackageModuleContribution(
        SproutPackageModule,
        providerClasses.map((providerClass) => moduleRef.get<object>(providerClass)),
    ).contribution;
    return new Map(contribution.tools.map(({id, output}) => [id, output as ZodType]));
}

after(async () => {
    const promise = moduleRefPromise;
    if (promise === undefined) return;
    const moduleRef = await promise.catch(() => undefined);
    await moduleRef?.close();
});

function compileOutput(toolId: string, schema: ZodType) {
    const contractId = `sprout://contracts/test/jira-js-output/${toolId}`;
    return compileZodScriptType(schema, {
        registry: new ZodContractRegistry(),
        contractId,
        schemaDigest: stableSha256({contract: contractId}),
    });
}

function requireObject(
    compilation: ReturnType<typeof compileOutput> | ReturnType<typeof compileOutput>['metadata'],
): ZodScriptObjectMetadata {
    const metadata = 'metadata' in compilation ? compilation.metadata : compilation;
    assert.equal(metadata.kind, 'object');
    return metadata;
}

function jiraIssueSummary(): Record<string, unknown> {
    return {
        key: 'SPR-42',
        id: '10042',
        self: 'https://jira.example.com/rest/api/3/issue/10042',
        webUrl: 'https://jira.example.com/browse/SPR-42',
        summary: 'Expose Jira read outputs to workflow expressions',
        status: 'In Progress',
        project: 'Sprout',
        issuetype: 'Task',
        priority: 'High',
        assignee: {accountId: 'acc-1', name: null, displayName: 'Max'},
        reporter: {accountId: null, name: null, displayName: null},
        creator: {accountId: 'acc-2', name: null, displayName: 'Bot'},
        labels: ['workflow', 'js'],
        components: ['engine'],
        fixVersions: [],
        resolution: null,
        created: '2026-09-01T10:00:00.000+0000',
        updated: '2026-09-02T11:30:00.000+0000',
        duedate: null,
        description: 'Nested ADF flattened to text.',
        parent: {key: 'SPR-1'},
        subtasks: [{key: 'SPR-43', summary: 'Add regression test'}],
        issuelinks: [
            {
                id: '20001',
                type: {name: 'Blocks', inward: 'is blocked by', outward: 'blocks'},
                outwardIssue: {key: 'SPR-44', fields: {status: {name: 'To Do'}}},
            },
        ],
        attachments: [],
        watches: {watchCount: 3, isWatching: true},
        votes: {votes: 0, hasVoted: false},
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [
                {
                    type: 'paragraph',
                    content: [{type: 'text', text: 'Nested ADF flattened to text.'}],
                },
            ],
        },
    };
}

void test('Jira generic record outputs stay visible to the workflow JavaScript bridge', async () => {
    const outputs = await loadToolOutputs();

    for (const {toolId, field} of GENERIC_RECORD_OUTPUT_TOOLS) {
        const schema = outputs.get(toolId);
        assert.ok(schema, toolId);
        const compilation = compileOutput(toolId, schema);
        const root = requireObject(compilation.metadata);
        const wrapped = root.fields[field];
        assert.ok(wrapped, `${toolId}.${field}`);
        assert.equal(
            wrapped.type.scriptType,
            'Array<Record<string, string | number | boolean | null | Array<unknown> | Record<string, unknown>>>',
            toolId,
        );
        assert.ok(
            compilation.namedTypes.some(({name}) => name === compilation.scriptType),
            toolId,
        );
    }
});

void test('Jira generic record outputs parse realistic Jira payloads', async () => {
    const outputs = await loadToolOutputs();

    const jqlSearchOutput = outputs.get('jql_search');
    assert.ok(jqlSearchOutput);
    const issues = [jiraIssueSummary()];
    assert.deepEqual(jqlSearchOutput.parse({issues}), {issues});

    const versionsOutput = outputs.get('list_project_versions');
    assert.ok(versionsOutput);
    const versions = [
        {
            id: '10100',
            name: '3.0.0',
            archived: false,
            released: true,
            releaseDate: '2026-08-20',
            description: null,
            issuesStatusForFixVersion: {unmapped: 0, toDo: 1, inProgress: 2, done: 7},
        },
    ];
    assert.deepEqual(versionsOutput.parse({versions}), {versions});

    const remoteLinksOutput = outputs.get('list_jira_remote_links');
    assert.ok(remoteLinksOutput);
    const remoteLinks = [
        {
            id: 30001,
            globalId: 'sprout=abc',
            application: {type: null, name: 'Sprout'},
            relationship: 'links to',
            object: {
                url: 'https://example.com/pr/1',
                title: 'PR 1',
                icon: {url16x16: null, title: null},
                status: {resolved: false, icon: null},
            },
        },
    ];
    assert.deepEqual(
        remoteLinksOutput.parse({remoteLinks, warning: 'no_remote_links'}),
        {remoteLinks, warning: 'no_remote_links'},
    );

    // `z.json()` rejects `undefined` record values, so every Jira normalizer has
    // to null-coalesce instead of leaving an absent field on the record.
    assert.equal(
        jqlSearchOutput.safeParse({issues: [{key: 'SPR-42', summary: undefined}]}).success,
        false,
    );
});

// The two Tools `jira-develop` reads from carry the whole mechanism of plan
// reuse. The observation's own contract is asserted here rather than through the
// JavaScript bridge because it is composed of cross-contract references, which only
// resolve inside a real catalog compilation — `jira-catalog.test.ts` covers that
// side.
void test('the Jira observation constrains the slug and admits no stored plan', async () => {
    const outputs = await loadToolOutputs();

    const schema = outputs.get('observe_jira_issue');
    assert.ok(schema);
    const observation = (storedPlan: unknown, slug: string): unknown => ({
        task: {key: 'jira:PAY-42'},
        guard: {taskKey: 'jira:PAY-42'},
        relatedSources: [],
        gaps: [],
        issueUrl: '',
        slug,
        storedPlan,
        storedPlanEdits: {edited: false, diff: ''},
    });

    // "The issue carries no usable plan" is the ordinary case, so null is a
    // value of the contract rather than an omission.
    assert.equal(schema.safeParse(observation(null, 'retry-publish')).success, true);
    // The edit report is not optional: a consumer branches on it, and an absent
    // field would read as "not edited" without anything having looked.
    const withoutEdits = observation(null, 'retry-publish') as Record<string, unknown>;
    delete withoutEdits.storedPlanEdits;
    assert.equal(schema.safeParse(withoutEdits).success, false);
    // The diff is model input, so its size is part of the contract rather than
    // a property of whichever plan happened to be published.
    assert.equal(
        schema.safeParse({
            ...observation(null, 'retry-publish') as Record<string, unknown>,
            storedPlanEdits: {edited: true, diff: 'x'.repeat(12_289)},
        }).success,
        false,
    );
    // The slug goes straight into a git ref name, so the contract refuses
    // everything a ref name refuses rather than trusting the producer.
    for (const rejected of ['Retry Publish', 'retry_publish', '-retry', 'retry-', '']) {
        assert.equal(
            schema.safeParse(observation(null, rejected)).success,
            false,
            rejected,
        );
    }
});

void test('the description block reports what happened to the stored plan', async () => {
    const outputs = await loadToolOutputs();

    const schema = outputs.get('upsert_jira_description_block');
    assert.ok(schema);
    const root = requireObject(compileOutput('upsert_jira_description_block', schema));

    assert.equal(
        root.fields.storedPlan?.type.scriptType,
        '"written" | "unchanged" | "skipped_too_large"',
    );
    // A plan too large to store is a distinct outcome from a plan that was
    // written, and both are distinct from one that was already current.
    assert.deepEqual(
        schema.parse({ok: true, action: 'created', storedPlan: 'skipped_too_large'}),
        {ok: true, action: 'created', storedPlan: 'skipped_too_large'},
    );
    assert.equal(
        schema.safeParse({ok: true, action: 'created', storedPlan: 'truncated'}).success,
        false,
    );
});
