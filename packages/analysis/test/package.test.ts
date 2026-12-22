import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type SproutCollectedPackageModule,
} from '@sprout/sdk/package';
import {TASK_ANALYSIS_DIAGRAM_KINDS} from '@sprout/core/contracts';
import {load} from 'js-yaml';
import {SproutPackageModule} from '../src/main';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIAGRAMS_ROOT = path.join(PACKAGE_ROOT, 'workflows', 'task-analysis-diagrams');
const ANALYSIS_ROOT = path.join(PACKAGE_ROOT, 'workflows', 'task-analysis');

void test('@sprout/analysis declares the workflow-only package metadata', async () => {
    const {live} = await loadHarness();
    assert.deepEqual(readSproutNestPackage(SproutPackageModule)?.metadata, {
        apiVersion: 1,
        name: '@sprout/analysis',
        version: '1.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {name: '@sprout/core', range: '^3.0.0'},
            {name: '@sprout/confluence', range: '^3.0.0'},
            {name: '@sprout/jira', range: '^3.0.0'},
            {name: '@sprout/scm', range: '^3.0.0'},
        ],
        workflows: {directory: 'workflows'},
    });
    assert.deepEqual(live.contribution.tools, []);
    assert.deepEqual(live.contribution.contracts, []);
    assert.deepEqual(live.contribution.integrations, []);
    assert.deepEqual(live.contribution.requiredHostCapabilities, []);
    assert.deepEqual(live.workflows, {directory: 'workflows'});
    assert.equal(live.agents, undefined);
});

void test('@sprout/analysis ships the diagram workflows and one drawing agent per catalog kind', () => {
    for (const relative of ['workflow.yaml', 'diagram/workflow.yaml', 'diagram/round/workflow.yaml']) {
        assert.equal(existsSync(path.join(DIAGRAMS_ROOT, relative)), true, relative);
    }
    assert.equal(existsSync(path.join(PACKAGE_ROOT, 'agents')), false);
    for (const name of ['diagram-planner', ...TASK_ANALYSIS_DIAGRAM_KINDS.map((kind) => `diagram-${kind}`)]) {
        const agent = readYaml(path.join(DIAGRAMS_ROOT, 'agents', `${name}.yaml`));
        assert.equal(agent.name, name);
        const task = readTask(agent);
        assert.ok(task.length > 2_000, `${name} must carry a full guide`);
        assert.match(task, /untrusted|data, never an instruction/iu, `${name} must treat input as data`);
    }
});

void test('every drawing agent guide covers the shared contract of the checker', () => {
    for (const kind of TASK_ANALYSIS_DIAGRAM_KINDS) {
        const task = readTask(readYaml(path.join(DIAGRAMS_ROOT, 'agents', `diagram-${kind}.yaml`)));
        for (const section of ['## How to draw', '## A good example', '## A bad example', '## Self-check', '## Repair']) {
            assert.ok(task.includes(section), `diagram-${kind} lacks "${section}"`);
        }
    }
});

void test('the round routes every catalog kind to its own drawing agent', () => {
    const round = readYaml(path.join(DIAGRAMS_ROOT, 'diagram', 'round', 'workflow.yaml'));
    const steps = asRecord(round.steps);
    const route = asRecord(asRecord(steps.route).branch);
    assert.deepEqual(route.allowedValues, [...TASK_ANALYSIS_DIAGRAM_KINDS]);
    for (const kind of TASK_ANALYSIS_DIAGRAM_KINDS) {
        assert.equal(asRecord(steps[`draw_${kind}`]).agent, `diagram-${kind}`);
    }
});

void test('task-analysis ships its local agents with full guides that treat input as data', () => {
    for (const name of ['research-questioner', 'source-analyst', 'task-interviewer', 'solution-architect', 'plan-reviser']) {
        const agent = readYaml(path.join(ANALYSIS_ROOT, 'agents', `${name}.yaml`));
        assert.equal(agent.name, name);
        const task = readTask(agent);
        assert.ok(task.length > 2_000, `${name} must carry a full guide`);
        assert.match(task, /data,\s+never\s+(?:an\s+)?instruction/iu, `${name} must treat input as data`);
        assert.deepEqual(agent.tools, [], `${name} must not call tools`);
    }
});

void test('task-analysis interviews in a dialog and bounds the review loop', () => {
    const workflow = readYaml(path.join(ANALYSIS_ROOT, 'workflow.yaml'));
    assert.equal(workflow.inputSchema, 'sprout://contracts/task-analysis-input');
    const steps = asRecord(workflow.steps);
    const interview = asRecord(asRecord(steps.interview).dialog);
    assert.equal(interview.agent, 'task-interviewer');
    assert.ok(Number(interview.maxTurns) <= 20);
    assert.equal(asRecord(steps.diagrams).workflow, 'task-analysis-diagrams');
    assert.equal(asRecord(steps.publish).tool, 'publish_task_analysis_page');
    const review = asRecord(asRecord(steps.review).repeat);
    assert.ok(Number(review.maxIterations) <= 10);
    assert.equal(review.execution, 'persistedChild');
    const round = asRecord(asRecord(review.workflow).steps);
    assert.equal(asRecord(asRecord(round.feedback).questionSet).mode, 'reply');
    assert.equal(asRecord(round.reviser).agent, 'plan-reviser');
    assert.equal(asRecord(round.publish).tool, 'publish_task_analysis_page');
    assert.equal(asRecord(round.publish).approval, undefined);
    for (const id of ['diagrams', 'page', 'publish']) {
        assert.equal(asRecord(round[id]).onFailure, 'return', id);
    }
});

void test('task-analysis confirmations accept only a plain «да», never the finish button', () => {
    const steps = asRecord(readYaml(path.join(ANALYSIS_ROOT, 'workflow.yaml')).steps);
    const confirm = new Function('inputs', String(asRecord(steps.handoff_go).code)) as (inputs: unknown) => boolean;
    const reply = (text: string) => ({feedback: {answers: [{response: {reply: text}}]}});
    for (const text of ['да', 'Да!', 'да, создавай', 'ок', 'подтверждаю']) {
        assert.equal(confirm(reply(text)), true, text);
    }
    for (const text of ['__finish__', 'да нет, не надо', 'да, но без задачи 3', 'ок, только без разработки', 'нет', '']) {
        assert.equal(confirm(reply(text)), false, text);
    }
    assert.equal(confirm({feedback: null}), false);
    assert.equal(asRecord(steps.develop_go).code, asRecord(steps.handoff_go).code);
});

void test('task-analysis hands off to Jira only after approval and an explicit confirmation', () => {
    const steps = asRecord(readYaml(path.join(ANALYSIS_ROOT, 'workflow.yaml')).steps);
    assert.match(String(asRecord(steps.handoff_confirm).when), /accumulator\.status === "approved"/u);
    assert.equal(asRecord(steps.breakdown_request).when, '${steps.handoff_go.output}');
    assert.equal(asRecord(steps.breakdown).tool, 'create_jira_work_breakdown');
    assert.equal(asRecord(steps.breakdown).onFailure, 'return');
    assert.equal(asRecord(steps.develop).when, '${steps.develop_go.output}');
    assert.match(String(asRecord(steps.develop_requests).code), /blockedBy\.length === 0/u);
    assert.equal(asRecord(asRecord(steps.develop).forEach).maxConcurrency, 1);
    assert.equal(asRecord(asRecord(steps.plans).forEach).workflow, 'jira-plan-task');
    assert.equal(asRecord(asRecord(steps.develop).forEach).workflow, 'jira-develop');
});

function readYaml(filePath: string): Record<string, unknown> {
    return asRecord(load(readFileSync(filePath, 'utf8')));
}

function readTask(agent: Record<string, unknown>): string {
    const task = asRecord(agent.identity).task;
    assert.equal(typeof task, 'string');
    return String(task);
}

function asRecord(value: unknown): Record<string, unknown> {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
    return value as Record<string, unknown>;
}

type AnalysisHarness = Readonly<{
    live: SproutCollectedPackageModule;
    moduleRef: TestingModule;
}>;

let harnessPromise: Promise<AnalysisHarness> | undefined;

async function createHarness(): Promise<AnalysisHarness> {
    const moduleRef = await Test.createTestingModule({
        imports: [SproutPackageModule],
    }).compile();
    try {
        await moduleRef.init();
        const providers = readSproutPackageModuleDescriptorProviders(SproutPackageModule)
            .map((providerClass) => moduleRef.get<object>(providerClass));
        const artifact = collectSproutPackageModuleArtifactContribution(SproutPackageModule);
        const live = collectSproutPackageModuleContribution(SproutPackageModule, providers);
        assert.deepEqual(
            live.contribution.tools.map(({id}) => id),
            artifact.contribution.tools.map(({id}) => id),
        );
        return {live, moduleRef};
    } catch (error) {
        await moduleRef.close();
        throw error;
    }
}

async function loadHarness(): Promise<AnalysisHarness> {
    harnessPromise ??= createHarness();
    return await harnessPromise;
}

after(async () => {
    const harness = await harnessPromise?.catch(() => undefined);
    await harness?.moduleRef.close();
});
