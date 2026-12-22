import 'reflect-metadata';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {TechnicalPlan} from '@sprout/core/contracts';
import {isSproutWorkflowFailureError} from '@sprout/sdk';
import {buildSproutExpandNode} from '../src/domain/jira-adf-document';
import {encodeStoredPlan} from '../src/domain/jira-stored-plan-codec';
import {renderPlanBlocks} from '../src/domain/jira-plan-block';
import {JIRA_STORED_PLAN_PROPERTY} from '../src/contracts/planning.schemas';
import {__testing, JiraPlanningTools} from '../src/tools/jira-planning-tools.service';
import type {JiraClientService} from '../src/integrations/jira-client.service';

const TECHNICAL_PLAN = JSON.parse(readFileSync(
    path.join(__dirname, 'fixtures', 'technical-plan.json'),
    'utf8',
)) as Record<string, unknown>;

function storedPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        version: 1,
        repository: 'sprout/fulfillment',
        baseRef: 'main',
        plan: TECHNICAL_PLAN,
        ...overrides,
    };
}

const RUN_ID = '11111111-2222-4333-8444-555555555555';
const STARTED_AT = '2026-05-01T10:00:00.000Z';

type IssueOverrides = Record<string, unknown>;

function issue(overrides: IssueOverrides = {}): Record<string, unknown> {
    return {
        key: 'PROJ-7',
        webUrl: 'https://jira.example.com/browse/PROJ-7',
        summary: 'Retry the publish call',
        description: 'The publisher gives up after one failure.',
        created: '2026-04-01T09:00:00.000Z',
        updated: '2026-04-20T12:30:00.000Z',
        reporter: {accountId: 'acc-1'},
        issuelinks: [],
        ...overrides,
    };
}

function service(
    overrides: IssueOverrides = {},
    remoteLinks: unknown[] = [],
    failure?: unknown,
    property: unknown = null,
): JiraPlanningTools {
    const client = {
        getIssue: () => {
            if (failure !== undefined) return Promise.reject(failure);
            return Promise.resolve(issue(overrides));
        },
        getRemoteLinks: () => Promise.resolve(remoteLinks),
        getIssueProperty: (
            _context: unknown,
            _issueKey: string,
            propertyKey: string,
        ) => Promise.resolve(propertyKey === JIRA_STORED_PLAN_PROPERTY ? property : null),
    } as unknown as JiraClientService;
    return new JiraPlanningTools(client);
}

function context(): Parameters<JiraPlanningTools['observeIssue']>[1] {
    return {
        origin: {
            kind: 'workflow',
            runId: RUN_ID,
            stepId: 'observe',
            workflow: {
                name: 'jira-plan-task',
                catalogSnapshotId: 'snapshot',
                stepAttemptId: '1',
                runStartedAt: STARTED_AT,
            },
        },
    } as unknown as Parameters<JiraPlanningTools['observeIssue']>[1];
}

void test('observeIssue reports only what the issue states', async () => {
    const result = await service().observeIssue({issueKey: 'PROJ-7'}, context());

    assert.equal(result.task.key, 'jira:PROJ-7');
    assert.equal(result.task.title, 'Retry the publish call');
    assert.equal(result.task.description, 'The publisher gives up after one failure.');
    assert.deepEqual(result.task.acceptanceCriteria, []);
    assert.deepEqual(result.task.requirements, []);
    assert.deepEqual(result.task.decisions, []);
    assert.equal(result.task.target, null);

    // Jira has no acceptance-criteria field, so this gap is always declared
    // rather than filled in from prose.
    assert.ok(result.gaps.includes('no_acceptance_criteria'));
    assert.equal(result.gaps.includes('no_description'), false);
    assert.equal(result.guard.taskSnapshotHash.algorithm, 'sha256');
    assert.equal(result.guard.taskSnapshotHash.normalization, 'contract_normalized');
    assert.equal(result.guard.sourceSnapshotHash.algorithm, 'sha256');
    assert.equal(result.guard.sourceSnapshotHash.normalization, 'raw_json');
    assert.deepEqual(result.guard.expectedVersion, {
        kind: 'content_hash',
        value: result.guard.sourceSnapshotHash,
    });
});

void test('observeIssue produces a task without provenance metadata', async () => {
    const result = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal('provenance' in result.task, false);
});

void test('observeIssue fails closed when the issue is unreadable', async () => {
    const notFound = Object.assign(new Error('not found'), {status: 404});
    await assert.rejects(
        () => service({}, [], notFound).observeIssue({issueKey: 'PROJ-7'}, context()),
        (error: unknown) =>
            isSproutWorkflowFailureError(error)
            && error.workflowFailure.code === 'jira_issue_not_accessible',
    );
});

void test('observeIssue does not require Jira timestamps for the task contract', async () => {
    const result = await service({created: null, updated: null})
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(result.task.key, 'jira:PROJ-7');
    assert.equal('provenance' in result.task, false);
});

void test('observeIssue classifies linked sources by the link, not by guesswork', async () => {
    const result = await service({}, [
        {object: {url: 'https://wiki.example.com/wiki/spaces/ENG/pages/123', title: 'Design'}},
        {object: {url: 'https://git.example.com/team/api/-/blob/main/README.md', title: 'API'}},
        {object: {url: 'https://status.example.com/incident/9', title: 'Incident'}},
    ]).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(
        result.relatedSources.map(({kind}) => kind),
        ['confluence', 'repository', 'web'],
    );
});

void test('observeIssue picks up URLs the description mentions', async () => {
    const result = await service({
        description: 'See https://wiki.example.com/wiki/pages/42 for the contract.',
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(
        result.relatedSources.map(({url}) => url),
        ['https://wiki.example.com/wiki/pages/42'],
    );
});

void test('observeIssue maps only the blocks link type to a direction', async () => {
    const result = await service({
        issuelinks: [
            {type: {name: 'Blocks'}, outwardIssue: {key: 'PROJ-8'}},
            {type: {name: 'Blocks'}, inwardIssue: {key: 'PROJ-9'}},
            {type: {name: 'Duplicate'}, outwardIssue: {key: 'PROJ-10'}},
        ],
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(result.task.dependencies, [
        {taskKey: 'jira:PROJ-8', relation: 'blocks'},
        {taskKey: 'jira:PROJ-9', relation: 'blocked_by'},
        {taskKey: 'jira:PROJ-10', relation: 'relates_to'},
    ]);
});

void test('observeIssue does not read back the plan Sprout published', async () => {
    const human = 'The publisher gives up after one failure.';
    const published = buildSproutExpandNode([
        {kind: 'heading', level: 2, text: 'Approach'},
        {kind: 'paragraph', runs: [{text: 'See https://wiki.example.com/wiki/pages/99 first.'}]},
    ]);

    const result = await service({
        description: `${human}\nApproach\nSee https://wiki.example.com/wiki/pages/99 first.`,
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [{type: 'paragraph', content: [{type: 'text', text: human}]}, published],
        },
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.equal(result.task.description, human);
    // The URL the previous plan mentioned must not come back as a document the
    // ticket links, or every run would compound on the last one's output.
    assert.deepEqual(result.relatedSources, []);
    assert.deepEqual(result.task.references, []);
});

void test('observeIssue keeps a description that carries no Sprout block', async () => {
    const text = 'The publisher gives up after one failure.';
    const result = await service({
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [{type: 'paragraph', content: [{type: 'text', text}]}],
        },
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.equal(result.task.description, text);
    assert.deepEqual(result.gaps, ['no_acceptance_criteria']);
});

void test('observeIssue reports no_description when only the Sprout block remains', async () => {
    const result = await service({
        description: 'Approach',
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Approach'}]}])],
        },
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.ok(result.gaps.includes('no_description'));
});

void test('observeIssue is deterministic for the same issue and run', async () => {
    const first = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    const second = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    assert.deepEqual(first, second);
});

void test('observeIssue returns the stored plan the issue carries', async () => {
    const result = await service({}, [], undefined, storedPlan())
        .observeIssue({issueKey: 'PROJ-7'}, context());

    assert.ok(result.storedPlan);
    assert.equal(result.storedPlan.version, 1);
    assert.equal(result.storedPlan.repository, 'sprout/fulfillment');
    assert.equal(result.storedPlan.baseRef, 'main');
    assert.equal(result.storedPlan.plan.taskKey, 'jira:PROJ-7');
});

void test('observeIssue validates decompressed plans and rejects a different task', async () => {
    const large = storedPlan({plan: {...TECHNICAL_PLAN, riskAssessment: 'Ж'.repeat(7_000), approach: 'Я'.repeat(7_000)}});
    const encoded = encodeStoredPlan(JSON.stringify(large), 32_768);
    assert.notEqual(encoded, null);
    const result = await service({}, [], undefined, encoded)
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.ok(result.storedPlan);
    assert.deepEqual(result.storedPlan.plan, large.plan);
    const wrong = encodeStoredPlan(JSON.stringify({...large, plan: {
        ...TECHNICAL_PLAN, taskKey: 'jira:PROJ-8', riskAssessment: 'Ж'.repeat(7_000), approach: 'Я'.repeat(7_000),
    }}), 32_768);
    const rejected = await service({}, [], undefined, wrong)
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(rejected.storedPlan, null);
});

void test('observeIssue reports no stored plan when the issue carries none', async () => {
    const result = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(result.storedPlan, null);
});

// Three separate ways the property can be unusable, and all three have to read
// as "there is no stored plan" rather than as a failed observation: the property
// is hand-editable, it outlives the package version that wrote it, and it
// outlives the task it was written for.
void test('observeIssue rejects a stored plan it cannot trust', async () => {
    const envelopeBroken = await service({}, [], undefined, {version: 2, plan: TECHNICAL_PLAN})
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(envelopeBroken.storedPlan, null);

    const planBroken = await service({}, [], undefined, storedPlan({plan: {summary: 'nope'}}))
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(planBroken.storedPlan, null);

    // A plan written for another ticket is syntactically perfect and completely
    // wrong, which is exactly why the task key is checked and not assumed.
    const otherTask = await service({}, [], undefined, storedPlan({
        plan: {...TECHNICAL_PLAN, taskKey: 'jira:PROJ-8'},
    })).observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(otherTask.storedPlan, null);
});

const HUMAN_DESCRIPTION = 'The publisher gives up after one failure.';

function mapAdfText(node: unknown, map: (text: string) => string): unknown {
    if (Array.isArray(node)) return node.map((item) => mapAdfText(item, map));
    if (node === null || typeof node !== 'object') return node;
    const record = {...node as Record<string, unknown>};
    if (record.type === 'text' && typeof record.text === 'string') {
        return {...record, text: map(record.text)};
    }
    if (record.content !== undefined) record.content = mapAdfText(record.content, map);
    return record;
}

/**
 * An issue whose description carries the published block for the fixture plan,
 * with `map` standing in for whatever a person typed into it. The block is
 * built by the real renderer rather than declared, so a rendering change cannot
 * make the "nobody touched it" case pass by accident.
 */
function issueWithPublishedPlan(
    map: (text: string) => string = (text) => text,
): IssueOverrides {
    const block = buildSproutExpandNode(
        renderPlanBlocks(TECHNICAL_PLAN as unknown as TechnicalPlan),
    );
    return {
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [
                {type: 'paragraph', content: [{type: 'text', text: HUMAN_DESCRIPTION}]},
                mapAdfText(block, map),
            ],
        },
    };
}

void test('a published plan block nobody touched reports no edits', async () => {
    const result = await service(issueWithPublishedPlan(), [], undefined, storedPlan())
        .observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(result.storedPlanEdits, {edited: false, diff: ''});
});

void test('a rewritten plan block is reported as an edit with the changed lines', async () => {
    const summary = 'Add a blocked-customer result before stock access.';
    const result = await service(
        issueWithPublishedPlan((text) =>
            text === summary ? 'Reject blocked customers, and log the rejection.' : text),
        [],
        undefined,
        storedPlan(),
    ).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.equal(result.storedPlanEdits.edited, true);
    assert.ok(result.storedPlanEdits.diff.includes(`-${summary}`));
    assert.ok(result.storedPlanEdits.diff.includes(
        '+Reject blocked customers, and log the rejection.',
    ));
});

// The Jira editor reflows and re-indents on its own, and a person hitting
// return changes a document without changing a plan. Either one reading as an
// edit would replan the ticket for nothing.
void test('whitespace-only differences in the block are not edits', async () => {
    const result = await service(
        issueWithPublishedPlan((text) => `  ${text.replace(/ /gu, '   ')}\t`),
        [],
        undefined,
        storedPlan(),
    ).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(result.storedPlanEdits, {edited: false, diff: ''});
});

// Three shapes of "there is nothing to compare", and none of them may read as
// an edit. A description with no block is the pointed one: reporting a deleted
// block as "every step was removed" would turn a tidied ticket into a request
// to drop the plan.
void test('nothing to compare against is never reported as an edit', async () => {
    const noStoredPlan = await service(issueWithPublishedPlan())
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.deepEqual(noStoredPlan.storedPlanEdits, {edited: false, diff: ''});

    const noBlock = await service({
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [
                {type: 'paragraph', content: [{type: 'text', text: HUMAN_DESCRIPTION}]},
            ],
        },
    }, [], undefined, storedPlan()).observeIssue({issueKey: 'PROJ-7'}, context());
    assert.deepEqual(noBlock.storedPlanEdits, {edited: false, diff: ''});

    // Jira may hand back only the flattened description text, which cannot be
    // matched to a block at all.
    const noDocument = await service({}, [], undefined, storedPlan())
        .observeIssue({issueKey: 'PROJ-7'}, context());
    assert.deepEqual(noDocument.storedPlanEdits, {edited: false, diff: ''});
});

// The property is Sprout's own output. Folding it into either hash would make
// every publication invalidate the plan it had just published, and would make
// the freshness guard of `jira-plan-task` fire on Sprout's own write.
void test('the stored plan property changes neither snapshot hash', async () => {
    const without = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    const withProperty = await service({}, [], undefined, storedPlan())
        .observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(withProperty.guard.sourceSnapshotHash, without.guard.sourceSnapshotHash);
    assert.deepEqual(withProperty.guard.taskSnapshotHash, without.guard.taskSnapshotHash);
    assert.equal(withProperty.guard.id, without.guard.id);
});

// This is the gate `jira-develop` reuses a stored plan on, so it has to be
// stable across the one edit Sprout itself makes to the ticket: publishing the
// plan block. `stripSproutExpands` removes the block before the task is derived,
// so the hash is taken over what the ticket states, not over Sprout's own prose.
void test('the published plan block does not change the task snapshot hash', async () => {
    const human = 'The publisher gives up after one failure.';
    const published = buildSproutExpandNode([
        {kind: 'heading', level: 2, text: 'Approach'},
        {kind: 'paragraph', runs: [{text: 'Retry twice with backoff.'}]},
    ]);

    const plain = await service({
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [{type: 'paragraph', content: [{type: 'text', text: human}]}],
        },
    }).observeIssue({issueKey: 'PROJ-7'}, context());
    const withBlock = await service({
        description: `${human}\nApproach\nRetry twice with backoff.`,
        descriptionDocument: {
            type: 'doc',
            version: 1,
            content: [{type: 'paragraph', content: [{type: 'text', text: human}]}, published],
        },
    }).observeIssue({issueKey: 'PROJ-7'}, context());

    assert.deepEqual(withBlock.guard.taskSnapshotHash, plain.guard.taskSnapshotHash);
    assert.equal(withBlock.task.description, plain.task.description);
});

void test('the issue slug is a git-safe branch segment', async () => {
    const {issueSlug} = __testing;

    assert.equal(issueSlug('Retry the publish call', 'PROJ-7'), 'retry-the-publish-call');
    // Punctuation collapses instead of leaking into a ref name, and no dash is
    // left dangling at either end.
    assert.equal(issueSlug('  Fix: the "publish" call!  ', 'PROJ-7'), 'fix-the-publish-call');
    assert.equal(issueSlug('Café déjà vu', 'PROJ-7'), 'cafe-deja-vu');
    // Truncation happens before the trailing dash is stripped, so a cut that
    // lands on a word boundary cannot produce "...-".
    const long = issueSlug('a'.repeat(40) + ' ' + 'b'.repeat(40), 'PROJ-7');
    assert.equal(long, 'a'.repeat(40) + '-' + 'b'.repeat(7));
    assert.equal(long.length, 48);
    assert.match(long, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    // A summary with nothing to slug falls back to the key, which is stable and
    // still readable as a branch name.
    assert.equal(issueSlug('Повторить публикацию', 'PROJ-7'), 'proj-7');
    assert.equal(issueSlug('', 'PROJ-7'), 'proj-7');
});

void test('observeIssue publishes the slug it derived', async () => {
    const result = await service().observeIssue({issueKey: 'PROJ-7'}, context());
    assert.equal(result.slug, 'retry-the-publish-call');
});
