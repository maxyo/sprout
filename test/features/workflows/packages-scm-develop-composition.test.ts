import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {BuiltWorkflowCatalog} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {loadWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {validateWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {WorkflowAgentRuntimeMountsSchema} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {MemoryRecallInputSchema} from '../../../src/features/memory/memory-tool-contracts';

const BASE_PACKAGES_ROOT = path.resolve(__dirname, '..', '..', '..', 'packages');
const SCM_PACKAGE_ROOT = path.join(BASE_PACKAGES_ROOT, 'scm');

let catalog: BuiltWorkflowCatalog | undefined;
let catalogRoot: string | undefined;

void test('develop composes one approved implementation pass', () => {
    const develop = requireWorkflow('develop');
    assert.deepEqual(develop.graph.literalChildWorkflowNames, [
        'implement-change',
        'prepare-scm-workspace',
    ]);
    assert.equal(develop.graph.nodes.some(({kind}) => kind === 'forEach'), false);
    assert.equal(develop.graph.nodes.some(({definition}) => 'repeat' in definition), false);

    const children = develop.graph.nodes
        .filter(({definition}) => 'workflow' in definition)
        .map(({id, definition}) => ({
            id,
            workflow: 'workflow' in definition ? definition.workflow : null,
            execution: 'workflow' in definition ? definition.execution : null,
            when: 'workflow' in definition ? definition.when : null,
        }));
    assert.deepEqual(children, [
        {id: 'workspace', workflow: 'prepare-scm-workspace', execution: 'nested', when: undefined},
        {id: 'implement', workflow: 'implement-change', execution: 'persistedChild', when: "${(!inputs.resumePublishedChange)}"},
    ]);

    const observe = develop.graph.nodes.find(({id}) => id === 'observe');
    assert.equal(observe?.toolDescriptor?.toolId, 'observe_development_target');
    for (const id of [
        'source-binding',
        'checkout-ready',
    ]) {
        const node = develop.graph.nodes.find((candidate) => candidate.id === id);
        assert.ok(node, id);
        assert.equal(node.toolDescriptor, undefined, id);
        assert.equal(node.definition.report, 'internal', id);
    }
});

void test('implementation has one minimal commit gate before publication', () => {
    const workflow = requireWorkflow('implement-change');
    const gate = workflow.graph.nodes.find(({id}) => id === 'commit-gate');
    assert.ok(gate && 'workflow' in gate.definition);
    assert.equal(gate.definition.workflow, 'validate-scm-change');
    assert.equal(gate.toolDescriptor, undefined);
    const validation = requireWorkflow('validate-scm-change');
    assert.ok(validation.graph.nodes.some(node => node.toolDescriptor?.toolId === 'storage_run_project_check'));
    const diff = validation.graph.nodes.find(node => node.id === 'diff');
    assert.ok(diff?.dependencies.includes('checks'));

    const commit = workflow.graph.nodes.find(({id}) => id === 'commit');
    assert.ok(commit && 'tool' in commit.definition);
    assert.equal(commit.toolDescriptor?.toolId, 'storage_commit_and_push_repository');
    assert.equal(commit.definition.when, '${steps["commit-gate"].output.gate.commit}');
    assert.equal(commit.definition.mutation?.onFailure, 'return');

    assert.equal(workflow.graph.nodes.some(({id}) => id === 'inspect'), false);
});

void test('development author agents use the canonical writable workspace', () => {
    const workflow = requireWorkflow('implement-change');
    assert.deepEqual(workflow.agentBindings.map(({stepId, agentName}) => ({
        stepId,
        agentName,
    })), [{stepId: 'author', agentName: 'change-author'}]);
    const agent = workflow.agents.find(({name}) => name === 'change-author');
    assert.ok(agent);
    assert.equal(agent.runtime.mode, 'agent');
    if (agent.runtime.mode !== 'agent') assert.fail('managed runtime required');
    assert.equal(agent.runtime.cwd, '/workspace');
    assert.deepEqual(agent.runtime.mounts, [{name: 'scm-workspace', target: '/workspace', access: 'readWrite'}]);

    const author = workflow.graph.nodes.find(({id}) => id === 'author');
    assert.ok(author && 'agent' in author.definition);
    const storage = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'scm-workspace',
        owner: {kind: 'workflow', id: 'nested-develop-run'},
    };
    assert.equal(typeof author.definition.mounts, 'string');
    const mounts = evaluateWorkflowExpression(String(author.definition.mounts), {
        inputs: {checkout: {storage}},
    });
    assert.deepEqual(
        WorkflowAgentRuntimeMountsSchema.parse(mounts),
        [{...storage, target: '/workspace', access: 'readWrite'}],
    );
});

void test('develop and patch deliver only repository-scoped recalled memory, with a nonblocking unavailable fallback', () => {
    for (const name of ['implement-change', 'patch']) {
        const workflow = requireWorkflow(name);
        const memory = workflow.graph.nodes.find(({id}) => id === 'memory-context');
        const author = workflow.graph.nodes.find(({id}) => id === 'author');
        assert.ok(memory && 'tool' in memory.definition);
        assert.ok(author && 'agent' in author.definition);
        assert.equal(memory.toolDescriptor?.toolId, 'memory_recall');
        assert.equal(memory.definition.onFailure, 'return');
        assert.ok(author.dependencies.includes('memory-context'));
        const raw = MemoryRecallInputSchema.parse(memory.definition.with);
        const scope = {inputs: {
            checkout: {meta: {observation: {repository: '123', repositoryPath: 'team/project'}}},
            change: {provider: 'gitlab', repository: 'team/project'},
        }};
        const resolved = MemoryRecallInputSchema.parse({...raw,
            query: evaluateWorkflowExpression(String(raw.query), scope),
            filter: Object.fromEntries(Object.entries(raw.filter ?? {}).map(([key, value]) => [key,
                typeof value === 'string' && value.startsWith('${')
                    ? evaluateWorkflowExpression(value, scope) : value])),
        });
        assert.equal(resolved.query, 'team/project');
        assert.deepEqual(resolved.filter, {provider: 'gitlab', repository: 'team/project'});
        assert.deepEqual(resolved.entities, ['ScmRepository', 'CodebaseKnowledge', 'ProjectRule', 'ReviewFinding']);
        assert.equal(resolved.includeRelations, false);
        const withInput = author.definition.with;
        assert.ok(withInput && typeof withInput === 'object' && !Array.isArray(withInput) && 'memoryContext' in withInput);
        const context = String(withInput.memoryContext);
        assert.equal(evaluateWorkflowExpression(context, {steps: {'memory-context': {output: {contextJson: 'recalled rule'}}}}), 'recalled rule');
        assert.equal(evaluateWorkflowExpression(context, {steps: {'memory-context': {output: null}}}), '');
    }
});

function requireWorkflow(name: string) {
    const workflow = loadCatalog().workflows.find((candidate) => candidate.name === name);
    assert.ok(workflow, name);
    return workflow;
}

function loadCatalog(): BuiltWorkflowCatalog {
    catalog ??= validateWorkflowPackageCatalog(getCatalogRoot()).catalog;
    return catalog;
}

function getCatalogRoot(): string {
    if (catalogRoot !== undefined) return catalogRoot;
    catalogRoot = mkdtempSync(path.join(tmpdir(), 'sprout-develop-catalog-'));
    mkdirSync(catalogRoot, {recursive: true});
    for (const packageRoot of collectDependencyClosure(SCM_PACKAGE_ROOT)) {
        cpSync(packageRoot, path.join(catalogRoot, path.basename(packageRoot)), {
            recursive: true,
        });
    }
    process.once('exit', () => {
        if (catalogRoot !== undefined) rmSync(catalogRoot, {recursive: true, force: true});
    });
    return catalogRoot;
}

function collectDependencyClosure(entryPackageRoot: string): string[] {
    const open = [path.resolve(entryPackageRoot)];
    const closed = new Set<string>();
    while (open.length > 0) {
        const packageRoot = path.resolve(open.shift() ?? '');
        if (closed.has(packageRoot)) continue;
        const discovered = loadWorkflowPackage(packageRoot);
        closed.add(packageRoot);
        for (const dependency of discovered.manifest.dependencies) {
            if (!dependency.startsWith('@sprout/')) {
                throw new Error(`Unsupported dependency "${dependency}".`);
            }
            const dependencyRoot = path.join(
                BASE_PACKAGES_ROOT,
                dependency.slice('@sprout/'.length),
            );
            if (!closed.has(dependencyRoot)) open.push(dependencyRoot);
        }
    }
    return [...closed];
}
