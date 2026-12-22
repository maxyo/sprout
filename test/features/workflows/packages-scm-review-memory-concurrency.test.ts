import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {DEVELOPMENT_ENTITIES} from '../../../packages/core/src/entities/development-entities';
import {ReviewFindingMemoryAttemptSchema, ReviewFindingMemoryInputSchema, ReviewFindingMemoryOutputSchema,
    ReviewFindingMemoryPreviousSchema, reviewFindingMemoryIdentity} from '../../../packages/scm/src/contracts/schema-review-memory';
import {MemoryRecallInputSchema, MemoryRememberInputSchema, MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
import {createHarness} from '../memory/memory-harness';

const directory = path.resolve(__dirname, '../../../packages/scm/workflows/review/remember-finding');
const read = (file: string): unknown => load(readFileSync(path.join(directory, file), 'utf8'));
const attempt = z.object({steps: z.object({
    recall: z.object({with: z.object({query: z.string(), entities: z.array(z.string()), filter: z.record(z.string(), z.string()),
        limit: z.number(), includeRelations: z.boolean()})}),
    previous: z.object({value: z.string()}),
    remember: z.object({when: z.string(), with: z.object({preconditions: z.string(),
        candidates: z.array(z.object({ref: z.string(), entity: z.string(), data: z.string()})),
        intent: z.object({trustTier: z.string(), volatility: z.string(), observedAt: z.string()})})}),
}), returns: z.record(z.string(), z.string())}).parse(read('attempt/workflow.yaml'));
const wrapper = z.object({steps: z.object({attempts: z.object({repeat: z.object({initial: ReviewFindingMemoryAttemptSchema,
    until: z.string(), maxIterations: z.number(), workflow: z.literal('remember-review-finding-attempt')})})}),
returns: z.record(z.string(), z.string())}).parse(read('workflow.yaml'));

const finding = {id: '11111111-1111-4111-8111-111111111111', identity: `sha256:${'f'.repeat(64)}`,
    domainRef: {kind: 'standard' as const, name: 'tests' as const}, confidence: 'high', title: 'Missing Result arm test',
    description: 'The returned customer_blocked arm needs a focused test.', severity: 'high', requiresAction: true,
    disposition: 'confirmed', evidenceIds: ['22222222-2222-4222-8222-222222222222'], path: 'test/result.test.ts', line: 12};
const change = {provider: 'gitlab', repository: 'team/project', changeNumber: 8};
const fingerprint = reviewFindingMemoryIdentity(finding).substring(7);
const inputsFor = (head: string, minute: number) => ReviewFindingMemoryInputSchema.parse({change,
    headSha: head.repeat(40), reviewedAt: `2026-09-15T10:${String(minute).padStart(2, '0')}:00.000Z`,
    fingerprint, disposition: 'raised', finding, previousHeadSha: null});
const writer = (id: string) => ({teamId: 'T1', userId: 'eval:review-memory', idempotencyKey: id,
    origin: {kind: 'workflow' as const, workflowName: 'remember-review-finding-attempt', runId: id, stepId: 'remember'}});
type Inputs = z.infer<typeof ReviewFindingMemoryInputSchema>;
type Attempt = z.infer<typeof ReviewFindingMemoryAttemptSchema>;
type Harness = Awaited<ReturnType<typeof createHarness>>;

function deferred() {
    let complete: () => void = () => { throw new Error('Deferred was not initialized.'); };
    const promise = new Promise<void>((resolve) => { complete = resolve; });
    return {promise, complete};
}

function driver(harness: Harness) {
    const tools = new MemoryToolGroup(harness.memory, harness.config);
    const prepare = async (inputs: Inputs, id: string) => {
        const call = attempt.steps.recall.with;
        const recalled = await tools.recall(MemoryRecallInputSchema.parse({...call,
            query: evaluate(call.query, {inputs}),
            filter: Object.fromEntries(Object.entries(call.filter).map(([key, value]) => [key, evaluate(value, {inputs})])),
        }), writer(`read-${id}`));
        const previous = ReviewFindingMemoryPreviousSchema.parse(evaluate(attempt.steps.previous.value,
            {inputs, steps: {recall: {output: recalled}}}));
        return {inputs, steps: {recall: {output: recalled}, previous: {output: previous}}};
    };
    const run = async (inputs: Inputs, id: string, beforeWrite?: (iteration: number) => Promise<void>) => {
        const loop = wrapper.steps.attempts.repeat;
        const attempts: Attempt[] = [];
        let accumulator = loop.initial;
        for (let iteration = 0; iteration < loop.maxIterations && !evaluate(loop.until, {accumulator}); iteration += 1) {
            const scope = await prepare(inputs, `${id}-${iteration}`);
            await beforeWrite?.(iteration);
            const call = attempt.steps.remember.with;
            const result = evaluate(attempt.steps.remember.when, scope)
                ? await tools.remember(MemoryRememberInputSchema.parse({
                    candidates: call.candidates.map((candidate) => ({...candidate, data: evaluate(candidate.data, scope)})),
                    preconditions: evaluate(call.preconditions, scope),
                    intent: {...call.intent, observedAt: evaluate(call.intent.observedAt, scope)},
                }), writer(`${id}-${iteration}`)) : null;
            const returned = {inputs, steps: {...scope.steps, remember: {output: result, execution: result === null ? null : {state: 'applied'}}}};
            accumulator = ReviewFindingMemoryAttemptSchema.parse(Object.fromEntries(Object.entries(attempt.returns)
                .map(([key, expression]) => [key, evaluate(expression, returned)])));
            attempts.push(accumulator);
        }
        const output = ReviewFindingMemoryOutputSchema.parse(Object.fromEntries(Object.entries(wrapper.returns)
            .map(([key, expression]) => [key, evaluate(expression, {steps: {attempts: {output: {accumulator}}}})])));
        return {output, attempts};
    };
    return {run, prepare, tools};
}

void test('the wrapper maps every attempt outcome to a valid final reason without exposing retry state', () => {
    for (const reason of ['saved', 'conflict', 'stale', 'not_applicable', 'unavailable'] as const) {
        const accumulator = ReviewFindingMemoryAttemptSchema.parse({remembered: reason === 'saved',
            entryId: reason === 'saved' ? 'stored-entry' : null, conflict: reason === 'conflict', reason});
        const output = ReviewFindingMemoryOutputSchema.parse(Object.fromEntries(Object.entries(wrapper.returns)
            .map(([key, expression]) => [key, evaluate(expression, {steps: {attempts: {output: {accumulator}}}})])));
        assert.equal(output.reason, reason === 'conflict' ? 'conflict_exhausted' : reason);
        assert.equal(output.remembered, reason === 'saved');
    }
});

void test('concurrent finding updates preserve accepted chronology in both commit orders with fresh retry', async () => {
    for (const winner of ['older', 'newer'] as const) {
        const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
        try {
            const runner = driver(harness);
            await runner.run(inputsFor('a', 0), 'seed');
            await runner.prepare(inputsFor('a', 0), 'warm-access-stamp');
            const ready = deferred();
            const firstDone = deferred();
            let arrivals = 0;
            const beforeWrite = (name: 'older' | 'newer') => async (iteration: number) => {
                if (iteration !== 0) return;
                arrivals += 1;
                if (arrivals === 2) ready.complete();
                await ready.promise;
                if (name !== winner) await firstDone.promise;
            };
            const start = (name: 'older' | 'newer', inputs: Inputs) => runner.run(inputs, name, beforeWrite(name))
                .finally(() => { if (name === winner) firstDone.complete(); });
            const [older, newer] = await Promise.all([start('older', inputsFor('b', 1)), start('newer', inputsFor('c', 2))]);
            assert.equal(newer.output.remembered, true);
            assert.equal(older.output.reason, winner === 'older' ? 'saved' : 'stale');
            assert.equal(older.output.remembered, winner === 'older');
            const loser = winner === 'older' ? newer : older;
            assert.equal(loser.attempts[0].conflict, true);
            assert.equal(loser.attempts[0].remembered, false);
            assert.equal(loser.attempts.length, 2);
            const entries = await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, writer('final'));
            assert.equal(entries.length, 1);
            assert.equal(entries[0].data.headSha, 'c'.repeat(40));
            assert.equal(entries[0].data.occurrences, winner === 'older' ? 3 : 2);
            assert.equal(entries[0].data.firstSeenAt, inputsFor('a', 0).reviewedAt);
            assert.equal(entries[0].data.lastSeenAt, inputsFor('c', 2).reviewedAt);
            assert.equal(entries[0].system.trustTier, 'observed');
        } finally { harness.close(); }
    }
});

void test('simultaneous first findings preserve first sighting and survive the default recall access-stamp conflict', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const runner = driver(harness);
        const ready = deferred();
        const firstDone = deferred();
        let arrivals = 0;
        const before = (first: boolean) => async (iteration: number) => {
            if (iteration !== 0) return;
            arrivals += 1;
            if (arrivals === 2) ready.complete();
            await ready.promise;
            if (!first) await firstDone.promise;
        };
        const [first, second] = await Promise.all([
            runner.run(inputsFor('a', 0), 'first', before(true)).finally(firstDone.complete),
            runner.run(inputsFor('b', 1), 'second', before(false)),
        ]);
        assert.equal(first.output.reason, 'saved');
        assert.equal(second.output.reason, 'saved');
        assert.deepEqual(second.attempts.map(({reason}) => reason), ['conflict', 'conflict', 'saved']);
        const entries = await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, writer('final'));
        assert.equal(entries.length, 1);
        assert.equal(entries[0].data.occurrences, 2);
        assert.equal(entries[0].data.headSha, 'b'.repeat(40));
        assert.equal(entries[0].data.firstSeenAt, inputsFor('a', 0).reviewedAt);
    } finally { harness.close(); }
});

void test('real intervening writes exhaust the bounded retry without claiming the finding was remembered', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const runner = driver(harness);
        await runner.run(inputsFor('a', 0), 'seed');
        const inputs = inputsFor('b', 1);
        const result = await runner.run(inputs, 'contended', async (iteration) => {
            const current = (await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, writer(`competing-read-${iteration}`)))[0];
            const competing = await runner.tools.remember(MemoryRememberInputSchema.parse({
                candidates: [{ref: 'finding', entity: 'ReviewFinding', data: {...current.data, lastSeenAt: inputs.reviewedAt}}],
                preconditions: [{ref: 'finding', expected: {id: current.id, version: current.version}}],
                intent: {trustTier: 'observed', volatility: 'stable', observedAt: inputs.reviewedAt},
            }), writer(`competing-${iteration}`));
            assert.equal(competing.conflict, undefined);
        });
        assert.equal(result.attempts.length, 3);
        assert.deepEqual(result.output, {remembered: false, entryId: null, reason: 'conflict_exhausted'});
        assert.ok(result.attempts.every(({conflict, remembered}) => conflict && !remembered));
        const entries = await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, writer('final'));
        assert.equal(entries[0].data.headSha, 'a'.repeat(40));
        assert.equal(entries[0].data.occurrences, 1);
    } finally { harness.close(); }
});

void test('a resolution retried after a newer raised head cannot close that different observation', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const runner = driver(harness);
        await runner.run(inputsFor('a', 0), 'seed');
        await runner.prepare(inputsFor('a', 0), 'warm-access-stamp');
        const prepared = deferred();
        const raised = deferred();
        const resolution = ReviewFindingMemoryInputSchema.parse({...inputsFor('c', 2), disposition: 'resolved',
            finding: null, previousHeadSha: 'a'.repeat(40)});
        const pending = runner.run(resolution, 'resolve', async (iteration) => {
            if (iteration !== 0) return;
            prepared.complete();
            await raised.promise;
        });
        await prepared.promise;
        await runner.run(inputsFor('b', 1), 'raise').finally(raised.complete);
        const result = await pending;
        assert.deepEqual(result.attempts.map(({reason}) => reason), ['conflict', 'not_applicable']);
        assert.deepEqual(result.output, {remembered: false, entryId: null, reason: 'not_applicable'});
        const entries = await harness.memory.listForWorkflow({entities: ['ReviewFinding']}, writer('final'));
        assert.equal(entries[0].data.headSha, 'b'.repeat(40));
        assert.equal(entries[0].data.disposition, 'raised');
        assert.equal(entries[0].data.occurrences, 2);
    } finally { harness.close(); }
});
