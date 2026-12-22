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
import {JIRA_PROJECT_ENTITY} from '../../../packages/jira/src/entities/jira-project.entity';
import {JIRA_MEMORY_RELATIONS} from '../../../packages/jira/src/entities/jira-relations';
import {SCM_MEMORY_RELATIONS, SCM_REPOSITORY_ENTITY} from '../../../packages/scm/src/entities';
import {CODEBASE_KNOWLEDGE_ENTITY} from '../../../packages/scm/src/entities/codebase-knowledge.entity';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MemoryRecallInputSchema, MemoryRememberInputSchema, MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
import {parseEvalCase} from '../../eval/runner/case-schema';
import {evaluateCheck, type CheckContext} from '../../eval/runner/checks';
import {EvalWorkflowEvidenceResponseSchema} from '../../eval/overlay/src/eval/eval-workflow-evidence.schemas';
import {createHarness} from './memory-harness';

const ROOT = path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task');
const read = (file: string): unknown => load(readFileSync(path.join(ROOT, file), 'utf8'));
const workflow = z.object({steps: z.object({
    intake: z.object({when: z.string()}),
    'source-stable': z.object({value: z.string()}),
    plannable: z.object({value: z.string()}),
    'memory-context': z.object({with: z.object({query: z.string(), entities: z.array(z.string()), limit: z.number(), includeRelations: z.boolean()})}),
    remember: z.object({when: z.string(), with: z.object({candidates: z.string(), intent: z.object({
        trustTier: z.literal('observed'), volatility: z.literal('stable'), observedAt: z.string(),
    })})}),
})}).parse(read('workflow.yaml')).steps;
const parsedCase = parseEvalCase(read('evals/memory-jira-plan-publication.case.yaml'), {
    workflowOwnerName: 'jira-plan-task', loadCaseFile: (file) => read('evals/' + file),
});
assert.equal(parsedCase.type, 'workflow');
if (parsedCase.type !== 'workflow') throw new Error('workflow case required');
const evalCase = parsedCase;
const issue = evalCase.jira?.issues[0];
assert.ok(issue);
const repository = 'sprout/fulfillment-memory-jira';
const task = TaskSchema.parse({key: 'jira:' + issue.key, title: issue.summary, description: issue.description,
    target: null, acceptanceCriteria: [], requirements: [], constraints: [], decisions: [],
    dependencies: [], references: [], artifacts: [], openQuestions: []});
const taskDescriptor = CORE_ENTITIES.find(({name}) => name === 'Task');
assert.ok(taskDescriptor);
const taskEntity = defineEntity({id: taskDescriptor.id, name: taskDescriptor.name, description: taskDescriptor.description,
    schema: TaskSchema, identity: ['key'], searchable: ['title', 'description']});
const decisionEntity = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Decision');
assert.ok(decisionEntity);
const entities = [taskEntity, JIRA_PROJECT_ENTITY, SCM_REPOSITORY_ENTITY, CODEBASE_KNOWLEDGE_ENTITY, decisionEntity];
const relations = [...JIRA_MEMORY_RELATIONS, ...SCM_MEMORY_RELATIONS.filter(({name}) => name === 'taskRepository')];
const NOW = new Date().toISOString();
const FIRST = 'c5fc8831-8620-49a5-9115-3b334a0e99c1';
const SECOND = 'adbc6e0d-d12a-47b0-bb30-aa91a12a3d49';

function context(runId: string, stepId: string): McpToolContext {
    return {origin: {kind: 'workflow', workflowName: 'jira-plan-task', runId, stepId},
        userId: 'U1', teamId: 'T1', workflowName: 'jira-plan-task',
        workflowRun: {id: runId, workflowName: 'jira-plan-task'}, idempotencyKey: runId + ':' + stepId};
}
function scope(targetRepository: string | null, intakeRepository: string | null = null) {
    return {inputs: {issueKey: issue!.key, repository: targetRepository, requireAcceptanceCriteria: true},
        steps: {observe: {output: {task}}, task: {output: task}, 'source-stable': {output: true},
            'intake-final': {output: intakeRepository === null ? null : {primaryRepository: {repository: intakeRepository}}}}};
}
function rememberRequest(current: ReturnType<typeof scope>) {
    return MemoryRememberInputSchema.parse({candidates: evaluate(workflow.remember.with.candidates, current),
        intent: {...workflow.remember.with.intent,
            observedAt: evaluate(workflow.remember.with.intent.observedAt, {run: {startedAt: NOW}})}});
}

void test('unplannable Jira observations persist and the next run recalls the real Task and project/repository edges', async () => {
    const harness = await createHarness(undefined, {entities, relations});
    try {
        assert.equal(evalCase.status, 'active');
        assert.ok(evalCase.prelude);
        assert.deepEqual(evalCase.prelude.inputs, evalCase.inputs);
        assert.equal(evalCase.checks.some(({kind}) => kind === 'llm_judge'), false);
        assert.equal(task.description, '');
        const current = scope(repository);
        assert.equal(evaluate(workflow.intake.when, current), false);
        assert.equal(evaluate(workflow.plannable.value, current), false);
        assert.equal(evaluate(workflow.remember.when, current), true);
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const recallInput = MemoryRecallInputSchema.parse({...workflow['memory-context'].with,
            query: evaluate(workflow['memory-context'].with.query, current)});
        const request = rememberRequest(current);
        const before = await tools.recall(recallInput, context(FIRST, 'memory-context'));
        assert.equal(before.hitCount, 0);
        const first = await tools.remember(request, context(FIRST, 'remember'));
        const recalled = await tools.recall(recallInput, context(SECOND, 'memory-context'));
        const second = await tools.remember(request, context(SECOND, 'remember'));
        assert.deepEqual(second.entries.map(({id}) => id), first.entries.map(({id}) => id));
        const rows = await harness.memory.listForWorkflow({entities: evalCase.evidence!.memoryEntities}, context(SECOND, 'readback'));
        assert.equal(rows.length, 3);
        const savedTask = rows.find(({entity}) => entity === 'Task');
        assert.ok(savedTask);
        assert.equal(recalled.hits.find(({entity}) => entity === 'Task')?.id, savedTask.id);
        for (const [relation, entity] of [['taskInJiraProject', 'JiraProject'], ['taskRepository', 'ScmRepository']]) {
            const target = rows.find((row) => row.entity === entity);
            assert.ok(target);
            const edges = await harness.store.edges[relation].findFrom({kind: 'Task', id: savedTask.id});
            assert.ok(edges.length > 0);
            assert.deepEqual(new Set(edges.map(({toId}) => toId)), new Set([target.id]));
        }
        assert.deepEqual(recalled.relations, [], 'these descriptors deliberately do not permit recall expansion');
        assert.ok(rows.every(({system}) => system.trustTier === 'observed' && system.volatility === 'stable'));
        assert.ok(recalled.contextJson.includes(savedTask.id));
        const evidence = EvalWorkflowEvidenceResponseSchema.parse({rootRunId: SECOND, complete: true, truncated: false, missing: [],
            runs: [{runId: SECOND, parentRunId: null, workflowName: 'jira-plan-task', status: 'completed', startedAt: NOW, finishedAt: NOW}],
            agents: [], modelDecisions: [], steps: [], workspaces: [], memory: {
                entries: rows.map(({entity, id, data, system, createdAt, updatedAt}) => ({entity, id, data, system, createdAt, updatedAt})),
                truncated: false,
            }});
        const checksContext: CheckContext = {response: null, gitlabStubState: null,
            workflowSteps: [{stepId: 'memory-context', status: 'completed', output: recalled},
                {stepId: 'remember', status: 'completed', output: second}], workflowEvidence: evidence,
            agentRuns: [], agentRunsTruncated: false, agentMcpCalls: [], agentMcpCallsTruncated: false,
            trialIndex: 0, continuation: null, toolCalls: [], vars: {projectPath: repository}, secrets: [], provider: 'claude',
            judge: null, judgePrincipal: null};
        for (const check of evalCase.checks.filter(({kind}) =>
            ['workflow_memory_contains', 'workflow_step_output_collection_contains', 'workflow_evidence_complete'].includes(kind))) {
            const result = await evaluateCheck(check, checksContext);
            assert.equal(result.ok, true, JSON.stringify({check, detail: result.detail}));
        }
        assert.equal((await tools.recall(recallInput, {...context(SECOND, 'foreign'), teamId: 'T2'})).hitCount, 0);
    } finally { harness.close(); }
});

void test('unresolved repositories never suppress Task/project memory or create dangling repository edges', async () => {
    for (const intakeRepository of [null, repository]) {
        const harness = await createHarness(undefined, {entities, relations});
        try {
            const current = scope(null, intakeRepository);
            const request = rememberRequest(current);
            assert.equal(request.candidates.length, intakeRepository === null ? 2 : 3);
            const saved = await new MemoryToolGroup(harness.memory, harness.config).remember(request, context(FIRST, 'remember'));
            assert.equal(saved.entries.length, intakeRepository === null ? 2 : 3);
            assert.equal(saved.relations.some(({relation}) => relation === 'taskInJiraProject'), true);
            assert.equal(saved.relations.some(({relation}) => relation === 'taskRepository'), intakeRepository !== null);
            assert.deepEqual(saved.entries.find(({entity}) => entity === 'Task')?.data, task);
        } finally { harness.close(); }
    }
});

void test('changed Jira source after clarification fails the memory gate and preserves the earlier stored observation', async () => {
    const harness = await createHarness(undefined, {entities, relations});
    try {
        const tools = new MemoryToolGroup(harness.memory, harness.config);
        const current = scope(repository);
        const first = await tools.remember(rememberRequest(current), context(FIRST, 'remember'));
        const stable = evaluate(workflow['source-stable'].value, {steps: {
            clarification: {output: {answers: [{response: {requirements: 'New requirements'}}]}},
            observe: {output: {guard: {taskSnapshotHash: {digest: 'original'}}}},
            'refresh-after-clarification': {output: {guard: {taskSnapshotHash: {digest: 'changed'}}}},
        }});
        assert.equal(stable, false);
        current.steps['source-stable'].output = false;
        current.steps.task.output = {...task, title: 'Stale clarified observation'};
        assert.equal(evaluate(workflow.remember.when, current), false);
        if (evaluate(workflow.remember.when, current) === true) {
            await tools.remember(rememberRequest(current), context(SECOND, 'remember'));
        }
        const rows = await harness.memory.listForWorkflow({entities: ['Task']}, context(SECOND, 'readback'));
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.id, first.entries.find(({entity}) => entity === 'Task')?.id);
        assert.deepEqual(rows[0]?.data, task);
    } finally { harness.close(); }
});
