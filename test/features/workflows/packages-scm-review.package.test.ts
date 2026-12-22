import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {BuiltWorkflowCatalog} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import type {PackageModuleRegistries} from '../../../src/features/workflows/catalog/package-module-loader';
import {loadWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {validateWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const BASE_PACKAGES_ROOT = path.resolve(__dirname, '..', '..', '..', 'packages');
const SCM_PACKAGE_ROOT = path.join(BASE_PACKAGES_ROOT, 'scm');

type ValidatedCatalog = Readonly<{
    catalog: BuiltWorkflowCatalog;
    packageRegistries: PackageModuleRegistries;
}>;

let loadedValidation: ValidatedCatalog | undefined;
let catalogRoot: string | undefined;

void test('SCM catalog exposes review without workflow-only tools or approval wrapper', () => {
    const validated = loadValidation();
    const names = validated.catalog.workflows.map(({name}) => name).sort();
    assert.deepEqual(names, [
        'apply-review-discussion-batch',
        'audit',
        'audit/inline/audits-foreach',
        'audit/inline/compact-audits-foreach',
        'classify-task',
        'debate',
        'develop',
        'implement-change',
        'patch',
        'plan-attempt',
        'plan-task',
        'plan-task/inline/primary-checkout',
        'plan-task/inline/probes-foreach',
        'plan-task/inline/related-checkouts-foreach',
        'plan-task/inline/remember-decisions-foreach',
        'prepare-scm-workspace',
        'remember-review-finding',
        'remember-review-finding-attempt',
        'research-repository',
        'review',
        'review-change-round',
        'review-plan',
        'review/inline/discussion-triage-foreach',
        'validate-scm-change',
        'verify-change-ci',
        'verify-change-ci/inline/logs-foreach',
        'wait-change-ci-window',
        'wait-change-ci-window/inline/poll-repeat',
    ]);

    const scmPackage = validated.catalog.packages.find(({name}) =>
        name === '@sprout/scm'
    );
    assert.ok(scmPackage);
    assert.equal(scmPackage.version, '3.0.0');
    assert.deepEqual(scmPackage.dependencies, ['@sprout/core']);

    const review = validated.catalog.workflows.find(({name}) => name === 'review');
    assert.ok(review);
    assert.equal(review.packageName, '@sprout/scm');
    assert.deepEqual(review.graph.integrations, {source: 'gitlab'});
    assert.deepEqual(review.graph.literalChildWorkflowNames, [
        'apply-review-discussion-batch',
        'audit',
        'prepare-scm-workspace',
        'remember-review-finding',
        'review/inline/discussion-triage-foreach',
    ]);
    assert.deepEqual(review.childWorkflowBindings, [
        {workflowName: 'apply-review-discussion-batch', ownerPackageName: '@sprout/scm'},
        {workflowName: 'audit', ownerPackageName: '@sprout/scm'},
        {workflowName: 'prepare-scm-workspace', ownerPackageName: '@sprout/scm'},
        {workflowName: 'remember-review-finding', ownerPackageName: '@sprout/scm'},
        {
            workflowName: 'review/inline/discussion-triage-foreach',
            ownerPackageName: '@sprout/scm',
        },
    ]);
    assert.equal(
        review.graph.nodes.some(({definition}) => 'repeat' in definition),
        false,
    );

    const expectedTools = new Map([
        ['observe', 'get_pull_request'],
        ['publication', 'post_pull_request_review_comments'],
        ['final-state', 'get_pull_request'],
        ['approval', 'approve_merge_request'],
    ]);
    for (const [stepId, toolId] of expectedTools) {
        const node: (typeof review.graph.nodes)[number] | undefined =
            review.graph.nodes.find(({id}) => id === stepId);
        assert.ok(node && 'tool' in node.definition, stepId);
        assert.equal(node.toolDescriptor?.toolId, toolId, stepId);
    }
    const approval = review.graph.nodes.find(({id}) => id === 'approval');
    assert.ok(approval && 'tool' in approval.definition);
    assert.equal(approval.definition.mutation?.executionApproval, 'critical');
    const publication = review.graph.nodes.find(({id}) => id === 'publication');
    assert.ok(publication && 'tool' in publication.definition);
    assert.equal(publication.definition.mutation?.onFailure, 'fail');

    // Every open discussion is triaged in batches; nothing above a batch size
    // is skipped, so the step carries no size ceiling of its own.
    const discussionTriage = review.graph.nodes.find(({id}) => id === 'discussion-triage');
    assert.ok(discussionTriage && 'forEach' in discussionTriage.definition);
    assert.equal(discussionTriage.definition.when, undefined);
    assert.equal(
        review.graph.edges.some(({from, kind, to}) =>
            from === 'checkout-ready' && kind === 'sequence' && to === 'discussion-triage'
        ),
        true,
    );
    assert.match(JSON.stringify(discussionTriage.definition), /mergeShallow.*checkout-ready.*storage/u);

    const reviewRecord = review.graph.nodes.find(({id}) => id === 'review-record');
    assert.ok(reviewRecord && 'tool' in reviewRecord.definition);
    assert.equal(reviewRecord.toolDescriptor?.toolId, 'memory_remember');
    assert.equal(reviewRecord.definition.mutation?.onFailure, 'return');

    const internalSteps = review.graph.nodes
        .filter(({definition}) => definition.report === 'internal')
        .map(({id}) => id);
    assert.deepEqual(internalSteps, [
        'review-baseline',
        'review-route',
        'reviewResult',
        'publication-plan',
        'discussion-batches',
        'discussion-decisions',
        'assessment',
        'publication-report',
        'resolution-report',
        'replies-report',
        'approval-plan',
        'approval-report',
        'outcome',
    ]);
});

void test('audit resolves automatic domains inside the workflow', () => {
    const audit = loadValidation().catalog.workflows.find(({name}) => name === 'audit');
    assert.ok(audit);
    assert.equal(audit.graph.inputSchema, 'sprout://contracts/audit-request');
    assert.equal(audit.graph.runtimePolicy.limits.agentCalls, 0);

    const selection = audit.graph.nodes.find(({id}) => id === 'resolved-selection');
    assert.ok(selection && 'select' in selection.definition);
    assert.equal(
        selection.definition.outputSchema,
        'sprout://contracts/audit-resolved-selection',
    );
    assert.equal(selection.toolDescriptor, undefined);
    assert.equal(selection.definition.assert, undefined);

    const warmup = audit.graph.nodes.find(({id}) => id === 'warmup');
    assert.ok(warmup && 'agent' in warmup.definition);
    assert.equal(warmup.definition.agent, 'review-scout');
    assert.deepEqual(warmup.definition.session, {
        bindTo: '${inputs.scope}',
        policy: 'required',
        strategy: 'fresh',
    });
    assert.match(JSON.stringify(warmup.definition), /mergeShallow\(inputs\.storage/u);

    const audits = audit.graph.nodes.find(node => node.id === 'audits');
    assert.ok(audits && 'forEach' in audits.definition);
    assert.equal(audits.definition.forEach.maxItems, 12);
    assert.equal(audits.definition.forEach.maxConcurrency, 3);
    assert.match(JSON.stringify(audits.definition.forEach), /mergeShallow\(inputs\.storage/u);
    const body = loadValidation().catalog.workflows.find(({name}) => name === 'audit/inline/audits-foreach');
    assert.ok(body);
    const domains = ['correctness', 'tests', 'security', 'performance', 'reliability',
        'maintainability', 'architecture', 'observability', 'dependencies',
        'documentation', 'operations', 'accessibility'].sort();
    assert.deepEqual(body.graph.nodes.filter(node => node.kind === 'agent')
        .map(node => 'agent' in node.definition ? node.definition.agent : null).sort(),
    domains.map(domain => `${domain}-auditor`).sort());
    for (const node of body.graph.nodes) {
        assert.ok('agent' in node.definition);
        const session = node.definition.session;
        assert.ok(session && 'strategy' in session && session.strategy === 'fork');
        assert.equal(session.policy, 'required');
        assert.match(session.from, /inputs\.sessionRef/u);
        assert.equal(node.definition.with, '${inputs.arguments}');
    }
    assert.match(JSON.stringify(audits.definition.forEach.with), /workflowEqual\(context\.domain, item\)/u);

    const target = audit.graph.nodes.find(({id}) => id === 'target');
    assert.ok(target && 'select' in target.definition);
    assert.equal(target.definition.select.length, 2);
    assert.doesNotMatch(JSON.stringify(target.definition), /00000000|0000000000000000/u);

    const authority = audit.graph.nodes.find(({id}) => id === 'authority');
    assert.ok(authority && 'select' in authority.definition);
    assert.equal(audit.graph.nodes.some(({id}) => id === 'stated-task'), false);

    const reports = audit.graph.nodes.find(({id}) => id === 'domain-reports');
    assert.ok(reports && 'code' in reports.definition);
    assert.equal(reports.definition.assert, undefined);
});

void test('planning and research use the shared SCM checkout directly', () => {
    const catalog = loadValidation().catalog;
    const helper = catalog.workflows.find(({name}) =>
        name === 'prepare-scm-workspace'
    );
    assert.ok(helper);
    assert.deepEqual(helper.graph.literalChildWorkflowNames, []);

    const research = catalog.workflows.find(({name}) =>
        name === 'research-repository'
    );
    assert.ok(research);
    assert.deepEqual(research.graph.literalChildWorkflowNames, ['prepare-scm-workspace']);
    assert.equal(
        research.graph.nodes.find(({id}) => id === 'observe')?.toolDescriptor?.toolId,
        'observe_repository_revision',
    );
    for (const stepId of ['scout', 'answers']) {
        const step = research.graph.nodes.find(({id}) => id === stepId);
        assert.ok(step && 'agent' in step.definition, stepId);
        assert.match(JSON.stringify(step.definition), /mergeShallow.*checkout-ready.*storage/u, stepId);
    }

    const plan = catalog.workflows.find(({name}) => name === 'plan-task');
    assert.ok(plan);
    for (const workflow of [research, plan]) {
        const recall = workflow.graph.nodes.find(({id}) => id === 'memory-context');
        assert.ok(recall && 'tool' in recall.definition);
        assert.deepEqual(recall.definition.with, {query: '${inputs.repository}', entities: ['ScmRepository', 'CodebaseKnowledge'],
            filter: {provider: 'gitlab', repository: '${inputs.repository}'}, limit: 5, includeRelations: false});
    }
    const relatedCheckouts = plan.graph.nodes.find(({id}) => id === 'related-checkouts');
    assert.ok(relatedCheckouts && 'forEach' in relatedCheckouts.definition);
    assert.equal(relatedCheckouts.definition.forEach.execution, 'nested');
    assert.equal(relatedCheckouts.definition.forEach.maxConcurrency, 1);
    const planLoop = plan.graph.nodes.find(({id}) => id === 'plan-loop');
    assert.ok(planLoop && 'repeat' in planLoop.definition);
    assert.equal(planLoop.definition.repeat.execution, 'persistedChild');
    const remember = plan.graph.nodes.find(({id}) => id === 'remember-orientation');
    assert.ok(remember && 'tool' in remember.definition);
    assert.equal(remember.definition.tool, 'memory_remember');
    assert.deepEqual(Object.keys(remember.definition.with ?? {}), ['candidates']);
});

void test('plan review deterministically publishes uncovered acceptance criteria as a finding', () => {
    const reviewPlan = loadValidation().catalog.workflows.find(({name}) =>
        name === 'review-plan'
    );
    assert.ok(reviewPlan);
    const coverage = reviewPlan.graph.nodes.find(({id}) => id === 'coverage');
    assert.ok(coverage && 'value' in coverage.definition);
    assert.match(
        JSON.stringify(coverage.definition.value),
        /uncoveredAcceptanceCriterionIds/u,
    );

    const review = reviewPlan.graph.nodes.find(({id}) => id === 'verdict');
    assert.ok(review && 'value' in review.definition);
    const reviewValue = review.definition.value;
    assert.ok(isRecord(reviewValue) && 'findings' in reviewValue);
    const findingsExpression = reviewValue.findings;
    assert.ok(typeof findingsExpression === 'string');
    const value = JSON.stringify(reviewValue);
    assert.match(value, /steps\.coverage\.output\.uncoveredAcceptanceCriterionIds/u);
    assert.match(value, /does not cover every acceptance criterion/u);
    // The verdict is produced on the draft, so it carries no identifier of its
    // own and addresses steps by draft index; the caller maps both once the
    // settled draft becomes a plan.
    assert.equal('id' in reviewValue, false);
    assert.match(value, /stepIndices/u);
    assert.doesNotMatch(value, /stepIds/u);

    const modelFindings = Array.from({length: 64}, (_, index) => ({
        category: index === 0 ? 'testing' : 'approach',
        severity: index === 0 ? 'blocking' : 'minor',
        summary: `Model finding ${index}`,
        detail: `Model finding detail ${index}`,
        remediation: `Model finding remediation ${index}`,
        stepIndices: [],
    }));
    const evaluateFindings = (uncoveredAcceptanceCriterionIds: string[]): unknown =>
        evaluateWorkflowExpression(findingsExpression, {
            inputs: {
                draft: {steps: []},
            },
            steps: {
                draft: {output: {findings: modelFindings}},
                coverage: {
                    output: {uncoveredAcceptanceCriterionIds},
                },
            },
            context: {},
        });
    const findings = evaluateFindings([
        'c8df468f-c28b-413f-9464-a974ee6ffd77',
    ]);
    assert.ok(Array.isArray(findings));
    assert.equal(findings.length, 64);
    assert.equal(
        findings.filter((finding) =>
            isRecord(finding)
            && finding.summary === 'The plan does not cover every acceptance criterion.'
        ).length,
        1,
    );
    assert.equal(
        findings.some((finding) =>
            isRecord(finding) && finding.summary === 'Model finding 0'
        ),
        true,
    );
    assert.equal(
        findings.some((finding) =>
            isRecord(finding) && finding.summary === 'Model finding 63'
        ),
        false,
    );

    const findingsWithoutUncoveredCriteria = evaluateFindings([]);
    assert.ok(Array.isArray(findingsWithoutUncoveredCriteria));
    assert.equal(findingsWithoutUncoveredCriteria.length, 64);
    assert.equal(
        findingsWithoutUncoveredCriteria.some((finding) =>
            isRecord(finding) && finding.summary === 'Model finding 63'
        ),
        true,
    );
});

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadValidation(): ValidatedCatalog {
    loadedValidation ??= (() => {
        const validated = validateWorkflowPackageCatalog(getCatalogRoot());
        return {
            catalog: validated.catalog,
            packageRegistries: validated.packageRegistries,
        };
    })();
    return loadedValidation;
}

function getCatalogRoot(): string {
    if (catalogRoot !== undefined) return catalogRoot;
    catalogRoot = mkdtempSync(path.join(tmpdir(), 'sprout-package-catalog-'));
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
                throw new Error(`Unsupported package dependency "${dependency}".`);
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
