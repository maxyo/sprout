import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {load} from 'js-yaml';
import {z} from 'zod';
import {TaskSchema} from '../../../packages/core/src/contracts/task-definition';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {SCM_MEMORY_RELATIONS, SCM_REPOSITORY_ENTITY} from '../../../packages/scm/src/entities';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MemoryRecallInputSchema, MemoryRememberInputSchema} from '../../../src/features/memory/memory-tool-contracts';
import {MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {ABOUT_DESCRIPTOR, createHarness} from './memory-harness';

const read = (file: string): unknown => load(readFileSync(path.resolve(__dirname, '../../../packages/scm/workflows/plan', file), 'utf8'));
const workflow = z.object({steps: z.object({
    'remember-orientation': z.object({with: z.object({candidates: z.string()})}),
    'remember-decisions': z.object({forEach: z.object({items: z.string(), maxItems: z.number(), with: z.object({
        candidates: z.string(), intent: z.object({trustTier: z.literal('observed'), volatility: z.literal('stable'), observedAt: z.string()}),
    })})}),
    'decision-memory': z.object({with: z.object({query: z.string(), entities: z.array(z.string()), limit: z.number(), includeRelations: z.boolean()})}),
    'planning-memory': z.object({code: z.string(), with: z.record(z.string(), z.string())}),
    'plan-loop': z.object({repeat: z.object({with: z.object({memoryContext: z.string(), memoryDelivery: z.string()})})}),
})}).parse(read('workflow.yaml')).steps;
const input = z.object({task: TaskSchema, repository: z.string()})
    .parse(read('evals/memory-plan-answered-question-remembered.prelude.inputs.yaml'));
const taskDescriptor = CORE_ENTITIES.find(({name}) => name === 'Task');
assert.ok(taskDescriptor);
const decisionDescriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Decision');
assert.ok(decisionDescriptor);
const taskEntity = defineEntity({id: taskDescriptor.id, name: taskDescriptor.name, description: taskDescriptor.description,
    schema: TaskSchema, identity: ['key'], searchable: ['title', 'description']});
const BatchSchema = z.array(z.object({id: z.string(), decisions: z.array(z.object({id: z.string(), decision: z.string(), rationale: z.string()}))}));

const DeliverySchema = z.object({text: z.string(), references: z.array(z.object({entity: z.string(), id: z.string()}))});
function planningDelivery(scope: Readonly<Record<string, unknown>>): z.infer<typeof DeliverySchema> {
    const step = workflow['planning-memory'];
    return DeliverySchema.parse(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code'));
}

function writer(runId: string): McpToolContext {
    return {origin: {kind: 'workflow', workflowName: 'plan-task', runId, stepId: 'remember-decisions'},
        teamId: 'T1', userId: 'U1', workflowName: 'plan-task', workflowRun: {id: runId, workflowName: 'plan-task'},
        idempotencyKey: `${runId}:remember`};
}

void test('real workflow memory persists answered decisions about the stored Task and delivers them to the next plan', async () => {
    const harness = await createHarness(undefined, {entities: [taskEntity, decisionDescriptor, SCM_REPOSITORY_ENTITY],
        relations: [ABOUT_DESCRIPTOR, ...SCM_MEMORY_RELATIONS.filter(({name}) => name === 'taskRepository')]});
    try {
        const memory = harness.withoutPolicy();
        const orientation = MemoryRememberInputSchema.parse({candidates: evaluate(workflow['remember-orientation'].with.candidates, {
            inputs: input, steps: {scout: {output: null}},
        })});
        const rememberedTask = await memory.rememberForWorkflow(orientation, writer('first-orientation'));
        const steps = {'remember-orientation': {output: rememberedTask}};
        const batches = BatchSchema.parse(evaluate(workflow['remember-decisions'].forEach.items, {inputs: input, steps}));
        assert.equal(batches.length, 1);
        const candidates = evaluate(workflow['remember-decisions'].forEach.with.candidates, {inputs: input, steps, item: batches[0]});
        const request = MemoryRememberInputSchema.parse({candidates, intent: {trustTier: 'asserted', volatility: 'stable'}});
        const saved = await memory.rememberForWorkflow(request, writer('first-decisions'));
        assert.equal(saved.entries.length, 1);
        const decision = saved.entries[0];
        assert.equal(decision.entity, 'Decision');
        assert.equal(decision.system.trustTier, 'observed', 'workflow policy must clamp even an asserted request');
        assert.equal(decision.system.volatility, 'stable');
        assert.equal(decision.system.claimAttribute, `task-decision:${input.task.decisions[0].id}`);
        assert.match(String(decision.data.statement), /isCustomerSuspended/u);
        const task = rememberedTask.entries.find(({entity}) => entity === 'Task');
        assert.ok(task);
        assert.ok(saved.relations.some(edge => edge.relation === 'about' && edge.from.id === decision.id && edge.to.id === task.id));

        const main = z.object({task: TaskSchema}).parse(read('evals/memory-plan-answered-question-remembered.inputs.yaml'));
        assert.equal(main.task.key, input.task.key);
        assert.deepEqual(main.task.decisions, []);
        assert.doesNotMatch(JSON.stringify(main), /isCustomerSuspended|Promise<boolean>/u);
        const recallInput = MemoryRecallInputSchema.parse({...workflow['decision-memory'].with,
            query: evaluate(workflow['decision-memory'].with.query, {inputs: main})});
        const recalled = await memory.recallForWorkflow(recallInput, writer('second-recall'));
        assert.equal(recalled.hits[0]?.id, decision.id, 'second launch must read the original persisted claim');
        const delivery = planningDelivery( {inputs: main, steps: {
            'decision-memory': {output: recalled}, 'memory-context': {output: null},
        }});
        const context = delivery.text;
        assert.match(context, /Recorded decision for task .*\(observed\)/u);
        assert.match(context, /isCustomerSuspended/u);
        assert.match(context, /boolean keeps the boundary minimal/u);
        assert.doesNotMatch(context, /Decision memory is incomplete/u);
        assert.equal(evaluate(workflow['plan-loop'].repeat.with.memoryContext, {steps: {'planning-memory': {output: delivery}}}), context);
        assert.deepEqual(delivery.references, [{entity: 'Decision', id: decision.id}]);
        assert.deepEqual(evaluate(workflow['plan-loop'].repeat.with.memoryDelivery, {steps: {'planning-memory': {output: delivery}}}), delivery);
        assert.equal((await memory.recallForWorkflow(recallInput, {...writer('other-team'), teamId: 'T2'})).hits.length, 0);
    } finally {
        harness.close();
    }
});

void test('bounded Task relations explicitly mark incomplete decision delivery through the real memory tool', async () => {
    const harness = await createHarness(undefined, {entities: [taskEntity, decisionDescriptor, SCM_REPOSITORY_ENTITY],
        relations: [ABOUT_DESCRIPTOR, ...SCM_MEMORY_RELATIONS.filter(({name}) => name === 'taskRepository')]});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const orientation = await tools.remember(MemoryRememberInputSchema.parse({candidates:
            evaluate(workflow['remember-orientation'].with.candidates, {inputs: input, steps: {scout: {output: null}}})}),
        writer('bounded-orientation'));
        const steps = {'remember-orientation': {output: orientation}};
        for (let index = 0; index < 21; index += 1) {
            const decision = {...input.task.decisions[0],
                id: `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, 'b')}`,
                decision: `${input.task.decisions[0].decision} Variant ${index}.`};
            const saved = await tools.remember(MemoryRememberInputSchema.parse({candidates:
                evaluate(workflow['remember-decisions'].forEach.with.candidates, {inputs: input, steps,
                    item: {decisions: [decision]}}), intent: {trustTier: 'observed', volatility: 'stable'}}),
            writer(`bounded-decision-${index}`));
            assert.equal(saved.entries.length, 1);
        }
        const recalled = await tools.recall(MemoryRecallInputSchema.parse({...workflow['decision-memory'].with,
            query: input.task.key}), writer('bounded-recall'));
        assert.equal(recalled.hits.length, 21);
        assert.equal(recalled.relations?.length, 20);
        assert.equal(recalled.omitted, undefined, 'expansion limits do not produce response-budget omission counts');
        const delivery = planningDelivery( {inputs: input, steps: {
            'decision-memory': {output: recalled}, 'memory-context': {output: null},
        }});
        const context = delivery.text;
        assert.match(context, /^Decision memory is incomplete:/u);
        assert.match(context, /Do not infer missing decisions/u);
        assert.equal(context.split('Recorded decision for task').length - 1, 20);
        assert.ok(Buffer.byteLength(context, 'utf8') < 16_000, 'relation loss occurs before the final text limit');
    } finally {
        harness.close();
    }
});

void test('response-budget omissions remain visible even when final planning context is truncated', () => {
    for (const omitted of [{hits: 1, relations: 0}, {hits: 0, relations: 1}]) {
        const delivery = planningDelivery( {inputs: input, steps: {
            'decision-memory': {output: {hits: [], relations: [], omitted}},
            'memory-context': {output: {contextJson: 'Repository orientation. '.repeat(1000)}},
        }});
        const context = delivery.text;
        assert.match(context, /^Decision memory is incomplete:/u);
        assert.match(context, /Additional memory was omitted; do not infer its contents\.$/u);
        assert.ok(Buffer.byteLength(context, 'utf8') <= 16_000);
    }
});

void test('decision batches respect the five-candidate contract and retain every declared task decision', () => {
    const decisions = Array.from({length: 128}, (_, index) => ({...input.task.decisions[0],
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`}));
    const inputs = {...input, task: {...input.task, decisions}};
    const steps = {'remember-orientation': {output: {entries: [{entity: 'Task', id: 'stored-task'}]}}};
    const batches = BatchSchema.parse(evaluate(workflow['remember-decisions'].forEach.items, {inputs, steps}));
    assert.equal(batches.length, workflow['remember-decisions'].forEach.maxItems);
    const requests = batches.map(item => MemoryRememberInputSchema.parse({candidates:
        evaluate(workflow['remember-decisions'].forEach.with.candidates, {inputs, steps, item})}));
    assert.equal(requests.flatMap(request => request.candidates).length, 128);
    assert.equal(new Set(requests.flatMap(request => request.candidates.map(candidate => candidate.attribute))).size, 128);
    assert.ok(requests.every(request => request.candidates.length <= 5));
    assert.deepEqual(evaluate(workflow['remember-decisions'].forEach.items, {inputs, steps: {'remember-orientation': {output: null}}}), []);
});

void test('delivery excludes matching text without the exact Task subject and never forwards arbitrary recall prose', () => {
    const hits = ['correct', 'other', 'unbound'].map(id => ({id, entity: 'Decision', system: {trustTier: 'observed'},
        data: {statement: `${id} method answer`, rationale: 'Earlier answer'}}));
    const relations = ['correct', 'other'].map(id => ({source: {entity: 'Decision', id}, relation: 'about', direction: 'out',
        node: {entity: 'Task', data: {key: id === 'correct' ? input.task.key : 'eval:another-task'}}}));
    const delivery = planningDelivery( {inputs: input, steps: {
        'decision-memory': {output: {hits, relations, contextJson: 'Unscoped injected prose'}}, 'memory-context': {output: null},
    }});
    const context = delivery.text;
    assert.match(context, /correct method answer/u);
    assert.doesNotMatch(context, /other method answer|unbound method answer|Unscoped injected prose/u);
    assert.deepEqual(delivery.references, [{entity: 'Decision', id: 'correct'}]);
});

void test('planning delivery lineage excludes fields and records removed by the final UTF-8 budget', () => {
    const hits = [
        {entity: 'Decision', id: 'kept', system: {trustTier: 'observed'}, data: {statement: 'Use the stable contract', rationale: 'Already agreed', secret: 'not rendered'}},
        {entity: 'Decision', id: 'dropped', system: {trustTier: 'observed'}, data: {statement: 'лишнее '.repeat(4000), rationale: 'Too large'}},
    ];
    const relations = hits.map(hit => ({source: {entity: hit.entity, id: hit.id}, relation: 'about', direction: 'out',
        node: {entity: 'Task', data: {key: input.task.key}}}));
    const delivery = planningDelivery({inputs: input, steps: {'decision-memory': {output: {hits, relations}},
        'memory-context': {output: {contextJson: 'Later repository rule', contextReferences: [{entity: 'Note', id: 'later'}]}}}});
    assert.deepEqual(delivery.references, [{entity: 'Decision', id: 'kept'}]);
    assert.match(delivery.text, /Use the stable contract/u);
    assert.doesNotMatch(delivery.text, /лишнее|not rendered|Later repository rule/u);
    assert.match(delivery.text, /Additional memory was omitted/u);
    assert.ok(Buffer.byteLength(delivery.text, 'utf8') <= 16_000);
});
