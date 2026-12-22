import {decodeStoredPlan} from '../src/domain/jira-stored-plan-codec';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {JIRA_STORED_PLAN_PROPERTY} from '../src/contracts/planning.schemas';
import type {JiraClientService} from '../src/integrations/jira-client.service';
import type {JiraMutationTools} from '../src/tools/jira-mutation-tools.service';
import {
    JiraWorkflowTools,
    type JiraWorkflowQueryService,
} from '../src/tools/jira-workflow-tools.service';

/**
 * The plan and the machine-readable property are two answers to two questions,
 * and these tests are about the second one. The block is prose a person reads;
 * the property is the exact value the next `jira-develop` run reuses, so what
 * matters here is that it is written when it differs, left alone when it does
 * not, and skipped rather than truncated when it cannot fit.
 */

const PROPERTY_LIMIT = 32_768;

function task(): Record<string, unknown> {
    return {
        key: 'jira:PAY-42',
        title: 'Wrap the publish call in a bounded retry.',
        description: 'Current ticket description.',
        target: null,
        acceptanceCriteria: [],
        requirements: [],
        constraints: [],
        decisions: [],
        dependencies: [],
        references: [],
        artifacts: [],
        openQuestions: [],
    };
}

function taskHash(): string {
    return calculateCanonicalTaskHash(task()).digest;
}

function baseDescriptionDocument(): Record<string, unknown> {
    return {
        version: 1,
        type: 'doc',
        content: [{
            type: 'paragraph',
            content: [{type: 'text', text: 'Current ticket description.'}],
        }],
    };
}

type PropertyWrite = Readonly<{propertyKey: string; propertyValue: unknown}>;

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        summary: 'Wrap the publish call in a bounded retry.',
        approach: 'Add a retry with backoff around the publisher boundary.',
        complexity: {level: 'low'},
        taskKey: 'jira:PAY-42',
        taskSnapshotHash: {
            algorithm: 'sha256',
            canonicalization: 'rfc8785',
            digest: taskHash(),
            valueType: 'object',
            normalization: 'contract_normalized',
            effectiveSchemaId: 'sprout://contracts/task',
        },
        steps: [{title: 'Wrap publish', description: 'Add retry with backoff.'}],
        risks: [],
        testing: {strategy: 'Unit test the retry boundary.', cases: []},
        questions: [],
        approval: {
            status: 'exempt',
            review: null,
            profile: {kind: 'bug', scope: 'local', criticality: 'low', confidence: 'high'},
        },
        ...overrides,
    };
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        issueKey: 'PAY-42',
        task: task(),
        sourceHash: taskHash(),
        repository: 'team/publisher',
        baseRef: 'main',
        plan: plan(),
        ...overrides,
    };
}

function harness(options: Readonly<{
    description?: unknown;
    property?: unknown;
}> = {}): {
    tools: JiraWorkflowTools;
    edits: unknown[];
    propertyWrites: PropertyWrite[];
    propertyReads: string[];
} {
    const edits: unknown[] = [];
    const propertyWrites: PropertyWrite[] = [];
    const propertyReads: string[] = [];
    const client = {
        getIssue: () => Promise.resolve({
            key: 'PAY-42',
            summary: 'Wrap the publish call in a bounded retry.',
            description: 'Current ticket description.',
            issuelinks: [],
            descriptionDocument: options.description ?? baseDescriptionDocument(),
        }),
        getRemoteLinks: () => Promise.resolve([]),
        sdk: () => Promise.resolve({
            issues: {
                editIssue: (parameters: unknown) => {
                    edits.push(parameters);
                    return Promise.resolve({});
                },
            },
        }),
        getIssueProperty: (_context: unknown, _issueKey: string, propertyKey: string) => {
            propertyReads.push(propertyKey);
            return Promise.resolve(
                propertyKey === JIRA_STORED_PLAN_PROPERTY ? options.property ?? null : null,
            );
        },
        setIssueProperty: (
            _context: unknown,
            _issueKey: string,
            propertyKey: string,
            propertyValue: unknown,
        ) => {
            propertyWrites.push({propertyKey, propertyValue});
            return Promise.resolve();
        },
    } as unknown as JiraClientService;
    return {
        tools: new JiraWorkflowTools(
            client,
            {} as unknown as JiraMutationTools,
            {} as unknown as JiraWorkflowQueryService,
        ),
        edits,
        propertyWrites,
        propertyReads,
    };
}

function context(): Parameters<JiraWorkflowTools['upsertDescriptionBlock']>[1] {
    return {
        action: {idempotencyKey: 'jira-block-idempotency'},
    } as unknown as Parameters<JiraWorkflowTools['upsertDescriptionBlock']>[1];
}

void test('publishing the block stores the machine-readable plan beside it', async () => {
    const {tools, edits, propertyWrites} = harness();

    const result = await tools.upsertDescriptionBlock(request(), context());

    assert.equal(result.action, 'created');
    assert.equal(result.storedPlan, 'written');
    assert.equal(edits.length, 1);
    assert.deepEqual(propertyWrites.map(({propertyKey}) => propertyKey), [
        JIRA_STORED_PLAN_PROPERTY,
    ]);
    // The source travels with the plan: a plan is only implementable against
    // the repository and base it was written for, and the block states neither.
    assert.deepEqual(propertyWrites[0]?.propertyValue, {
        version: 2,
        normalizationVersion: 1,
        task: task(),
        sourceHash: taskHash(),
        repository: 'team/publisher',
        baseRef: 'main',
        plan: plan(),
    });
});

void test('a property equal to the one already stored is not rewritten', async () => {
    const {tools, propertyWrites, propertyReads} = harness({
        // Key order deliberately differs from the order the Tool assembles: the
        // comparison is over canonical JSON, because nothing promises Jira
        // hands an object back in the order it was given.
        property: {
            plan: plan(),
            baseRef: 'main',
            repository: 'team/publisher',
            sourceHash: taskHash(),
            task: task(),
            normalizationVersion: 1,
            version: 2,
        },
    });

    const result = await tools.upsertDescriptionBlock(request(), context());

    assert.equal(result.storedPlan, 'unchanged');
    assert.deepEqual(propertyReads, [JIRA_STORED_PLAN_PROPERTY]);
    assert.deepEqual(propertyWrites, []);
});

void test('a large plan is compressed and round-trips without truncation', async () => {
    // Large in a field the block renderer never reads, so the description stays
    // well inside its own limit and this test isolates the property limit.
    const oversized = plan({riskAssessment: 'r'.repeat(PROPERTY_LIMIT)});
    const {tools, edits, propertyWrites, propertyReads} = harness();

    const result = await tools.upsertDescriptionBlock(
        request({plan: oversized}),
        context(),
    );

    assert.equal(result.action, 'created');
    assert.equal(result.storedPlan, 'written');
    assert.equal(edits.length, 1);
    const value = propertyWrites[0]?.propertyValue;
    assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') <= PROPERTY_LIMIT);
    assert.deepEqual(decodeStoredPlan(value), {
        version: 2, normalizationVersion: 1, task: task(), sourceHash: taskHash(),
        repository: 'team/publisher', baseRef: 'main', plan: oversized,
    });
    assert.deepEqual(propertyReads, [JIRA_STORED_PLAN_PROPERTY]);
});

void test('an already current block still gets its property written', async () => {
    // The property was added after the block existed, so an issue can carry a
    // current block and no property at all. Treating "block unchanged" as
    // "nothing to do" would leave those issues permanently unreusable.
    const first = harness();
    await first.tools.upsertDescriptionBlock(request(), context());
    const published = (first.edits[0] as {fields: {description: unknown}}).fields.description;

    const second = harness({description: published});
    const result = await second.tools.upsertDescriptionBlock(request(), context());

    assert.equal(result.action, 'existing');
    assert.equal(result.storedPlan, 'written');
    assert.equal(second.edits.length, 0);
    assert.deepEqual(second.propertyWrites.map(({propertyKey}) => propertyKey), [
        JIRA_STORED_PLAN_PROPERTY,
    ]);
});
