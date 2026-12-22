import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {ReviewFindingMemoryInputSchema, ReviewFindingMemoryPreviousSchema, reviewFindingMemoryIdentity} from '../../../packages/scm/src/contracts/schema-review-memory';
import {ReviewFindingSchema} from '../../../packages/core/src/entities/development-entities';
import {DEVELOPMENT_ENTITIES} from '../../../packages/core/src/entities/development-entities';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {MemoryRecallInputSchema, MemoryRememberInputSchema, MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {createHarness} from '../memory/memory-harness';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {parseWorkflowZodContractValue} from '../../../src/features/workflows/engine/runtime/workflow-zod-runtime-registry.service';

const ROOT = path.resolve(__dirname, '../../..');
const load = (relative: string): unknown => loadYaml(readFileSync(path.join(ROOT, relative), 'utf8'), {schema: JSON_SCHEMA});
const helper = z.object({steps: z.object({previous: z.object({value: z.string()}), remember: z.object({when: z.string(),
    with: z.object({candidates: z.array(z.object({data: z.string()}))})})})}).parse(
    load('packages/scm/workflows/review/remember-finding/attempt/workflow.yaml'));
const review = z.object({steps: z.object({
    'remember-resolutions': z.object({forEach: z.object({items: z.string()})}),
    'remember-findings': z.object({forEach: z.object({items: z.string()})}),
})}).parse(
    load('packages/scm/workflows/review/workflow.yaml'));
const firstSeenAt = '2026-09-15T10:00:00.000Z';
const reviewedAt = '2026-09-15T12:00:00.000Z';
const oldHead = 'a'.repeat(40);
const newHead = 'b'.repeat(40);
const change = {provider: 'gitlab', repository: 'team/project', changeNumber: 8};
const finding = {id: '11111111-1111-4111-8111-111111111111', identity: `sha256:${'f'.repeat(64)}`,
    domainRef: {kind: 'standard', name: 'tests'}, confidence: 'high', title: 'Missing Result arm test',
    description: 'The returned customer_blocked arm needs a focused test.', severity: 'high', requiresAction: true,
    disposition: 'confirmed', evidenceIds: ['22222222-2222-4222-8222-222222222222'],
    path: 'test/reserve-inventory.test.ts', line: 12};
const fingerprint = reviewFindingMemoryIdentity({...finding, domainRef: {kind: 'standard', name: 'tests'}}).substring(7);
const prior = {...change, fingerprint, headSha: oldHead, domain: 'tests', severity: 'high', disposition: 'raised',
    title: finding.title, summary: finding.description, path: finding.path, occurrences: 3, firstSeenAt, lastSeenAt: firstSeenAt};

function run(input: {disposition?: 'raised' | 'resolved'; headSha?: string; previous?: unknown;
    previousHeadSha?: string; recall?: unknown; currentTime?: string} = {}) {
    const disposition = input.disposition ?? 'raised';
    const scope = {inputs: ReviewFindingMemoryInputSchema.parse({change, headSha: input.headSha ?? newHead, reviewedAt: input.currentTime ?? reviewedAt,
        fingerprint, disposition, finding: disposition === 'raised' ? finding : null,
        previousHeadSha: input.previousHeadSha ?? oldHead}),
    steps: {recall: {output: input.recall === undefined ? {hits: []} : input.recall},
        previous: {output: ReviewFindingMemoryPreviousSchema.parse(input.previous === undefined ? prior : input.previous)}}};
    const eligible = evaluateWorkflowExpression(helper.steps.remember.when, scope);
    const data = eligible ? ReviewFindingSchema.parse(evaluateWorkflowExpression(helper.steps.remember.with.candidates[0]!.data, scope)) : null;
    return {eligible, data};
}

void test('finding memory preserves first sighting and counts raised heads without inventing resolution sightings', () => {
    const first = run({previous: null});
    assert.equal(first.eligible, true);
    assert.deepEqual(first.data, {...prior, headSha: newHead, occurrences: 1, firstSeenAt: reviewedAt, lastSeenAt: reviewedAt});
    assert.deepEqual(run().data, {...prior, headSha: newHead, occurrences: 4, lastSeenAt: reviewedAt});
    assert.deepEqual(run({headSha: oldHead}).data, {...prior, lastSeenAt: reviewedAt});
    assert.deepEqual(run({disposition: 'resolved'}).data, {...prior, headSha: newHead, disposition: 'resolved', lastSeenAt: reviewedAt});
});

void test('finding chronology compares ISO instants across equivalent and different UTC offsets', () => {
    assert.equal(run({previous: {...prior, lastSeenAt: '2026-09-15T15:00:00+03:00'}}).eligible, true);
    assert.equal(run({previous: {...prior, lastSeenAt: '2026-09-15T10:00:00-03:00'}}).eligible, false);
    assert.equal(run({previous: {...prior, lastSeenAt: '2026-09-15T12:00:00Z'},
        currentTime: '2026-09-15T15:00:00+03:00'}).eligible, true);
    assert.equal(run({previous: {...prior, lastSeenAt: '2026-09-15T12:00:00Z'},
        currentTime: '2026-09-15T10:00:00-01:00'}).eligible, false);
});

void test('exact workflow Zod parsing normalizes observation timestamps without changing recalled evidence or first sighting', () => {
    const registry = new ZodContractRegistry();
    const previousIdentity = {contractId: 'sprout://contracts/scm-review-finding-memory-previous', schemaDigest: `sha256:${'1'.repeat(64)}`};
    const inputIdentity = {contractId: 'sprout://contracts/scm-review-finding-memory-input', schemaDigest: `sha256:${'2'.repeat(64)}`};
    registry.register(previousIdentity, ReviewFindingMemoryPreviousSchema);
    registry.register(inputIdentity, ReviewFindingMemoryInputSchema);
    const raw = {...prior, firstSeenAt: '2026-09-15T11:00:00+02:00', lastSeenAt: '2026-09-15T15:00:00+03:00'};
    const normalized = ReviewFindingMemoryPreviousSchema.parse(parseWorkflowZodContractValue(registry, previousIdentity, raw, 'previous'));
    assert.equal(normalized?.lastSeenAt, '2026-09-15T12:00:00.000Z');
    assert.equal(normalized?.firstSeenAt, raw.firstSeenAt);
    assert.equal(raw.lastSeenAt, '2026-09-15T15:00:00+03:00');
    const input = ReviewFindingMemoryInputSchema.parse(parseWorkflowZodContractValue(registry, inputIdentity, {
        change, headSha: newHead, fingerprint, disposition: 'raised', finding, previousHeadSha: null,
        reviewedAt: '2026-09-15T15:00:00+03:00',
    }, 'inputs'));
    assert.equal(input.reviewedAt, '2026-09-15T12:00:00.000Z');
    assert.throws(() => parseWorkflowZodContractValue(registry, previousIdentity, {...raw, lastSeenAt: 'not-a-time'}, 'previous'),
        /valid observation timestamp/);
});

void test('finding memory refuses incomplete recall, stale observations and unrelated resolution markers', () => {
    for (const input of [
        {recall: null}, {recall: {hits: [], omitted: {hits: 1}}},
        {currentTime: '2026-09-15T09:00:00.000Z'},
        {disposition: 'resolved' as const, previous: null},
        {disposition: 'resolved' as const, previousHeadSha: 'c'.repeat(40)},
        {disposition: 'resolved' as const, previous: {...prior, changeNumber: 99}},
        {disposition: 'resolved' as const, previous: {...prior, disposition: 'resolved'}},
    ]) assert.equal(run(input).eligible, false);
    assert.throws(() => ReviewFindingMemoryInputSchema.parse({change, headSha: newHead, reviewedAt,
        fingerprint: 'e'.repeat(64), disposition: 'raised', finding, previousHeadSha: null}), /matching confirmed/);
    assert.throws(() => ReviewFindingMemoryInputSchema.parse({change, headSha: newHead, reviewedAt,
        fingerprint: 'not-a-fingerprint', disposition: 'resolved', finding: null, previousHeadSha: oldHead}), /64 lowercase hexadecimal/);
    assert.throws(() => ReviewFindingMemoryInputSchema.parse({change, headSha: newHead, reviewedAt,
        fingerprint, disposition: 'resolved', finding: null, previousHeadSha: 'not-a-head'}), /valid commit SHA/);
});

void test('memory fingerprint is stable across line and explanation changes while public audit identities remain distinct', () => {
    const moved = {...finding, line: 90, description: 'A revised explanation.', identity: `sha256:${'a'.repeat(64)}`};
    const selected = z.array(z.object({identity: z.string(), finding: z.unknown()})).parse(evaluateWorkflowExpression(
        review.steps['remember-findings'].forEach.items,
        {inputs: {actions: 'apply'}, steps: {reviewResult: {output: {review: {audit: {findings: [finding, moved]}}}}}},
    ));
    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.identity, `sha256:${fingerprint}`);
    const stable = {domainRef: {kind: 'standard' as const, name: 'tests' as const}, path: finding.path, title: finding.title};
    assert.equal(reviewFindingMemoryIdentity({...stable, title: ` ${finding.title.toUpperCase()} `}), `sha256:${fingerprint}`);
    assert.notEqual(reviewFindingMemoryIdentity({...stable, path: 'test/other.ts'}), `sha256:${fingerprint}`);
    assert.notEqual(reviewFindingMemoryIdentity({...stable, title: 'A different finding'}), `sha256:${fingerprint}`);
});

void test('the helper writes and resolves the same actual memory entry without losing its occurrence history', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const ids: string[] = [];
        const observations = [
            {headSha: oldHead, disposition: 'raised'},
            {headSha: oldHead, disposition: 'raised'},
            {headSha: newHead, disposition: 'raised'},
            {headSha: 'c'.repeat(40), disposition: 'resolved'},
            {headSha: 'c'.repeat(40), disposition: 'raised'},
            {headSha: 'c'.repeat(40), disposition: 'raised'},
            {headSha: 'd'.repeat(40), disposition: 'resolved'},
        ] as const;
        for (const [index, observation] of observations.entries()) {
            const time = `2026-09-15T12:0${index}:00.000Z`;
            const context = {teamId: 'T1', userId: 'eval:review-memory', idempotencyKey: `finding-${index}`,
                origin: {kind: 'workflow' as const, workflowName: 'remember-review-finding', runId: `run-${index}`, stepId: 'remember'}};
            const recalled = await tools.recall(MemoryRecallInputSchema.parse({query: change.repository,
                entities: ['ReviewFinding'], filter: {provider: change.provider, repository: change.repository, fingerprint},
                includeRelations: false, limit: 1}), context);
            const inputs = ReviewFindingMemoryInputSchema.parse({change, ...observation,
                reviewedAt: time, fingerprint, finding: observation.disposition === 'raised' ? finding : null,
                previousHeadSha: observation.disposition === 'resolved' ? observations[index - 1]!.headSha : null});
            const previous = ReviewFindingMemoryPreviousSchema.parse(evaluateWorkflowExpression(
                helper.steps.previous.value, {inputs, steps: {recall: {output: recalled}}}));
            const scope = {inputs, steps: {recall: {output: recalled}, previous: {output: previous}}};
            assert.equal(evaluateWorkflowExpression(helper.steps.remember.when, scope), true);
            const data = evaluateWorkflowExpression(helper.steps.remember.with.candidates[0]!.data, scope);
            const saved = await tools.remember(MemoryRememberInputSchema.parse({
                candidates: [{ref: 'finding', entity: 'ReviewFinding', data}],
                intent: {trustTier: 'observed', volatility: 'stable', observedAt: time},
            }), context);
            ids.push(saved.entries[0]!.id);
        }
        assert.equal(new Set(ids).size, 1);
        const final = await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, {
            teamId: 'T1', userId: 'eval:review-memory', origin: {kind: 'workflow', workflowName: 'review', runId: 'final', stepId: 'read'},
        });
        assert.equal(final.length, 1);
        assert.equal(final[0]?.id, ids[0]);
        assert.equal(final[0]?.data.disposition, 'resolved');
        assert.equal(final[0]?.data.occurrences, 3);
        assert.equal(final[0]?.data.firstSeenAt, '2026-09-15T12:00:00.000Z');
        assert.equal(final[0]?.data.lastSeenAt, '2026-09-15T12:06:00.000Z');
        assert.equal(final[0]?.system.trustTier, 'observed');
    } finally { harness.close(); }
});

void test('resolution memory needs current-head code evidence plus observed GitLab closure and no conflicting actionable audit finding', () => {
    const discussion = {id: 'discussion-1', resolvable: true, resolved: true,
        bodies: [`<!-- sprout-review-finding:${oldHead}:sha256:${fingerprint} -->\nMissing focused test.`]};
    const decision = {discussionId: discussion.id, decision: 'resolve', evidence: [{path: finding.path, statement: 'Focused test now asserts returned result.'}]};
    const select = (options: {head?: string; resolved?: boolean; decisions?: unknown[]; findings?: unknown[]; initiallyOpen?: string[]} = {}) =>
        z.array(z.object({previousHeadSha: z.string(), fingerprint: z.string()})).parse(evaluateWorkflowExpression(review.steps['remember-resolutions'].forEach.items, {
            inputs: {actions: 'apply'},
            steps: {
                assessment: {output: {complete: true, headSha: newHead, decisions: options.decisions ?? [decision]}},
                'final-state': {output: {observation: {headSha: options.head ?? newHead, discussions: [{...discussion, resolved: options.resolved ?? true}]}}},
                observe: {output: {reviewState: {unresolvedResolvableDiscussionIds: options.initiallyOpen ?? [discussion.id]}}},
                reviewResult: {output: {review: {audit: {findings: options.findings ?? []}}}},
            },
        }));
    assert.deepEqual(select(), [{previousHeadSha: oldHead, fingerprint}]);
    for (const options of [{head: oldHead}, {resolved: false}, {decisions: []}, {initiallyOpen: []},
        {decisions: [{...decision, decision: 'keep'}]}, {decisions: [{...decision, evidence: []}]}, {findings: [finding]}]) {
        assert.deepEqual(select(options), []);
    }
});
