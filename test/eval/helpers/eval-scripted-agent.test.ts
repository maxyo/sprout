import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {TechnicalPlanDraftSchema} from '../../../packages/core/src/contracts/technical-plan';
import {parseEvalCase} from '../runner/case-schema';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const SERVICE_PATH = path.join(OVERLAY_ROOT, 'eval-scripted-agent.service.ts');
type ResolveFilename = (request: string, parent: NodeModule | undefined, isMain: boolean,
    options?: {paths?: string[]}) => string;
type Outputs = Record<string, unknown>;
type Registry = {
    register(userId: string, outputs: Outputs, initialOutputs?: Outputs): void;
    consume(userId: string | null, agent: string): {output: unknown} | undefined;
    uses(userId: string): Record<string, number>;
    release(userId: string): void;
};
type AgentInput = {userId: string | null; agentName: string; stepId: string; runId: string};
type AgentResult = {output: unknown; continuation: {kind: 'none'}};
let Registry: new () => Registry;
let Adapter: new (...args: unknown[]) => {onModuleInit(): void};
let restoreResolveFilename: ResolveFilename;

before(() => {
    const modules = Module as typeof Module & {_resolveFilename: ResolveFilename};
    restoreResolveFilename = modules._resolveFilename;
    modules._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(OVERLAY_ROOT + path.sep)) {
            for (const [prefix, target] of [['../features/', 'src/features'],
                ['../platform/', 'src/platform'], ['../shared/', 'src/shared']]) {
                if (prefix !== undefined && target !== undefined && request.startsWith(prefix)) {
                    return restoreResolveFilename(path.join(REPOSITORY_ROOT, target,
                        request.slice(prefix.length)), parent, isMain, options);
                }
            }
        }
        return restoreResolveFilename(request, parent, isMain, options);
    };
    const service = require(SERVICE_PATH) as {EvalScriptedAgentRegistry: typeof Registry;
        EvalScriptedAgentAdapter: typeof Adapter};
    Registry = service.EvalScriptedAgentRegistry;
    Adapter = service.EvalScriptedAgentAdapter;
});
after(() => {
    delete require.cache[SERVICE_PATH];
    (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename = restoreResolveFilename;
});

void test('initial output replaces only the first invocation of its own principal and releases cleanly', async () => {
    const registry = new Registry();
    const live: AgentInput[] = [];
    const adapter = {execute: async (input: AgentInput): Promise<AgentResult> => {
        live.push(input);
        return {output: {summary: 'Live repair'}, continuation: {kind: 'none'}};
    }};
    new Adapter({get: () => adapter}, registry).onModuleInit();
    registry.register('eval:one', {'permanent-agent': {status: 'fixture'}},
        {'technical-planner': {summary: 'Incomplete'}});
    registry.register('eval:two', {}, {'technical-planner': {summary: 'Other fixture'}});
    const input = {userId: 'eval:one', agentName: 'technical-planner', stepId: 'draft-full', runId: 'child-0'};
    assert.deepEqual((await adapter.execute(input)).output, {summary: 'Incomplete'});
    assert.deepEqual((await adapter.execute({...input, runId: 'child-1'})).output, {summary: 'Live repair'});
    assert.equal(live.length, 1);
    assert.deepEqual((await adapter.execute({...input, userId: 'eval:two'})).output, {summary: 'Other fixture'});
    await adapter.execute({...input, userId: 'eval:unrelated'});
    await adapter.execute({...input, userId: null});
    assert.equal(live.length, 3);
    assert.deepEqual(registry.uses('eval:one'), {'permanent-agent': 0, 'technical-planner': 1});
    assert.deepEqual(registry.consume('eval:one', 'permanent-agent'), {output: {status: 'fixture'}});
    assert.deepEqual(registry.consume('eval:one', 'permanent-agent'), {output: {status: 'fixture'}});
    assert.equal(registry.uses('eval:one')['permanent-agent'], 2);
    registry.release('eval:one');
    assert.equal(registry.consume('eval:one', 'technical-planner'), undefined);
    assert.deepEqual(registry.uses('eval:one'), {});
    registry.register('eval:one', {}, {'technical-planner': {summary: 'Fresh trial'}});
    assert.deepEqual(registry.consume('eval:one', 'technical-planner'), {output: {summary: 'Fresh trial'}});
});

void test('script registry refuses overlapping policies and active-principal replacement', () => {
    const registry = new Registry();
    assert.throws(() => registry.register('eval:one', {planner: {}}, {planner: {}}), /must not overlap/u);
    registry.register('eval:one', {}, {planner: {}});
    assert.throws(() => registry.register('eval:one', {}, {planner: {}}), /already registered/u);
    assert.throws(() => registry.register('eval:bad', {}, {'unsafe agent': {}}));
});

void test('revision fixture satisfies the planner output contract but leaves the rejection-reason criterion uncovered', () => {
    const caseRoot = path.join(REPOSITORY_ROOT, 'packages/scm/workflows/plan/evals');
    const read = (name: string): unknown => loadYaml(fs.readFileSync(path.join(caseRoot, name), 'utf8'));
    const evalCase = parseEvalCase(read('plan-revises-until-review-accepts.case.yaml'), {
        workflowOwnerName: 'plan-task', loadCaseFile: read,
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') return;
    const draft = TechnicalPlanDraftSchema.parse(evalCase.initialAgentOutputs?.['technical-planner']);
    const omitted = '7b40e2a1-5c68-4f39-9ad5-3e81c07b4d92';
    assert.ok(draft.steps.every((step) => !step.acceptanceCriterionIds.includes(omitted)));
    assert.ok(draft.testCases.every((testCase) => !testCase.acceptanceCriterionIds.includes(omitted)));
    assert.match(draft.approach, /insufficient_stock/u);
    assert.ok(draft.steps.some((step) => step.affectedPaths.includes('src/application/reserve-inventory.ts')));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_step_output_number_range'
        && check.stepId === 'plan-loop' && check.field === 'accumulator.attempt'
        && check.min === 2 && check.max === 3));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_evidence_transition'
        && check.stepId === 'verdict' && check.ordinalStart === 1));
    assert.equal(Object.keys(evalCase.agentOutputs).length, 0);
});
