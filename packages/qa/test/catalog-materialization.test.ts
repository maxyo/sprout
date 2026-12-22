import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {buildWorkflowCatalog} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {
    materializePackageModuleRegistries,
    materializePackageModules,
    resolvePackageToolCompilationDescriptor,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {materializePackageZodSchema} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {loadWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {CallResultSchema} from '../src/contracts/http-call';
import {OpenApiRequestInputSchema} from '../src/contracts/openapi';

const QA_PACKAGE_CLOSURE = ['core', 'scm', 'qa'] as const;

void test('QA HTTP tool descriptor schemas materialize as Draft 2020-12', () => {
    const input = materializePackageZodSchema(
        OpenApiRequestInputSchema,
        'sprout://contracts/qa-openapi-request-input',
        'input',
    );
    const output = materializePackageZodSchema(
        CallResultSchema,
        'sprout://contracts/qa-openapi-request-result',
        'output',
    );

    assert.match(String(input.jsonSchema.$id), /^sprout:\/\/contracts\/qa-/u);
    assert.match(String(output.jsonSchema.$id), /^sprout:\/\/contracts\/qa-/u);
    assert.equal(
        (input.jsonSchema.properties as Record<string, unknown>).query !== undefined,
        true,
    );
});

void test('OpenAPI mutation tool materializes with durable no-approval dispatch', () => {
    const packages = QA_PACKAGE_CLOSURE.map((name) =>
        loadWorkflowPackage(path.resolve(__dirname, '..', '..', name))
    );
    const registries = materializePackageModuleRegistries(packages);
    const tool = registries.tools.get('openapi_request')?.descriptor;
    assert.ok(tool);
    assert.equal(tool.effect, 'mutation');
    assert.equal(tool.idempotent, false);
    assert.equal(tool.approvalFloor, 'none');
    assert.deepEqual(tool.surfaces, ['agent', 'workflow']);
});

void test('QA workflow capabilities publish as canonical tools', () => {
    const packages = QA_PACKAGE_CLOSURE.map((name) =>
        loadWorkflowPackage(path.resolve(__dirname, '..', '..', name))
    );
    const registries = materializePackageModuleRegistries(packages);
    for (const name of [
        'qa_plan_session',
        'qa_collect_journal',
        'qa_build_postman_collection',
        'qa_finalize_report',
    ]) {
        assert.ok(registries.tools.has(name), name);
    }
    const journal = registries.tools.get('qa_collect_journal')?.descriptor;
    assert.ok(journal);
    assert.equal(journal.effect, 'read');
    assert.equal(journal.idempotent, false);
    assert.deepEqual(journal.surfaces, ['workflow']);
    assert.deepEqual(journal.visibility?.allowedWorkflows, ['manual-test']);
});

void test('manual test reports the checked-out head revision', () => {
    const packages = QA_PACKAGE_CLOSURE.map((name) =>
        loadWorkflowPackage(path.resolve(__dirname, '..', '..', name))
    );
    const materialization = materializePackageModules(packages);
    const catalog = buildWorkflowCatalog(materialization.packages, {
        resolveAgentConfig: () => undefined,
        resolveToolDescriptor: (request) =>
            resolvePackageToolCompilationDescriptor(materialization, request),
        zodContracts: materialization.registries.zodContracts,
        contractSynthesisFailures: materialization.synthesisFailures,
    });
    const workflow = catalog.workflows.find(({name}) => name === 'manual-test-checkout');
    assert.ok(workflow);
    const result = workflow.graph.nodes.find(({id}) => id === 'result');
    assert.ok(result && 'value' in result.definition);
    assert.deepEqual(result.definition.value, {
        checkedOut: true,
        repository: '${steps.checkout.output.repository.path}',
        headSha: '${steps.checkout.output.head.sha}',
    });

});
