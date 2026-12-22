import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {validateWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';

const CATALOG_ROOT = path.resolve('packages/core');
const WORKFLOW_PATH = path.join(CATALOG_ROOT, 'workflows', 'debate', 'workflow.yaml');

void test('core debate compiles a bounded parallel two-sided deliberation', () => {
    const validated = validateWorkflowPackageCatalog(CATALOG_ROOT, {
        resolveAgentConfig: () => undefined,
    });
    const workflow = validated.catalog.workflows.find(({name}) => name === 'debate');
    assert.ok(workflow);
    assert.equal(workflow.entrypoint, true);
    assert.equal(workflow.graph.inputSchema, 'sprout://contracts/debate-input');
    assert.equal(workflow.graph.outputSchema, 'sprout://contracts/debate-output');
    assert.deepEqual(workflow.graph.nodes.map((node) => [node.id, node.kind]), [
        ['pragmatic-position', 'agent'],
        ['challenger-position', 'agent'],
        ['judge', 'agent'],
    ]);
    const maximumToolBearingModelTurns = 36;
    const terminalAndSchemaTurnsPerAgent = 3;
    const physicalModelTurnBudget = maximumToolBearingModelTurns
        + (workflow.graph.nodes.length * terminalAndSchemaTurnsPerAgent);
    assert.equal(workflow.graph.runtimePolicy.limits.agentCalls, physicalModelTurnBudget);
    assert.equal(workflow.graph.runtimePolicy.limits.toolCalls, 36);
    assert.equal(workflow.graph.runtimePolicy.limits.parallelSteps, 3);
    assert.equal(workflow.graph.returns, '${steps.judge.output}');

    const discovered = validated.discoveredPackages
        .flatMap(({workflows}) => workflows)
        .find(({name}) => name === 'debate');
    assert.ok(discovered);
    assert.deepEqual(
        discovered.agents.map(({name}) => name).sort(),
        ['challenger-advocate', 'debate-judge', 'pragmatic-advocate'],
    );
    for (const agent of discovered.agents) {
        assert.deepEqual(agent.config.tools, []);
        assert.deepEqual(agent.config.requiredIntegrations, []);
        assert.equal(agent.config.delegation?.delegable, false);
        assert.deepEqual(agent.defaults?.session, {policy: 'disabled'});
    }

    const document = loadYaml(readFileSync(WORKFLOW_PATH, 'utf8'), {schema: JSON_SCHEMA});
    assert.ok(isRecord(document));
    assert.ok(isRecord(document.steps));
    assert.deepEqual(
        document.defaults,
        {agent: {llm: {profile: 'smart', reasoningEffort: 'medium'}}},
        'the shared advocate routing is declared once as a root default',
    );
    const pragmatic = document.steps['pragmatic-position'];
    const challenger = document.steps['challenger-position'];
    const judge = document.steps.judge;
    assert.ok(isRecord(pragmatic) && isRecord(challenger) && isRecord(judge));
    assert.equal(pragmatic.llm, undefined);
    assert.equal(challenger.llm, undefined);
    assert.deepEqual(judge.llm, {profile: 'smart', reasoningEffort: 'high'});
    assert.deepEqual(pragmatic.rooms, ['debate']);
    assert.deepEqual(challenger.rooms, ['debate']);
    assert.deepEqual(judge.rooms, ['debate']);
    assert.equal(pragmatic.with, '${inputs}');
    assert.equal(challenger.with, '${inputs}');
    assert.equal(judge.with, '${inputs}');

    const compiledLlm = new Map(workflow.graph.nodes.map((node) =>
        [node.id, (node.definition as Record<string, unknown>).llm]
    ));
    assert.deepEqual(
        compiledLlm.get('pragmatic-position'),
        {profile: 'smart', reasoningEffort: 'medium'},
        'the root default reaches the compiled step definition',
    );
    assert.deepEqual(
        compiledLlm.get('challenger-position'),
        {profile: 'smart', reasoningEffort: 'medium'},
    );
    assert.deepEqual(
        compiledLlm.get('judge'),
        {profile: 'smart', reasoningEffort: 'high'},
        'an explicit step selection wins over the root default',
    );
});

void test('debate contracts are registered by exact public ids', () => {
    const validated = validateWorkflowPackageCatalog(CATALOG_ROOT, {
        resolveAgentConfig: () => undefined,
    });
    const ids = new Set(validated.catalog.contracts.map(({contractId}) => contractId));
    for (const id of [
        'sprout://contracts/debate-input',
        'sprout://contracts/debate-position',
        'sprout://contracts/debate-output',
    ]) {
        assert.equal(ids.has(id), true, id);
    }
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
