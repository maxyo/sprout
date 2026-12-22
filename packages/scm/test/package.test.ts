import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {TechnicalPlanSchema} from '@sprout/core/contracts';
import {stableSha256} from '@sprout/core/domain';
import type {DefinedSproutPackage} from '@sprout/sdk';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type SproutCollectedPackageModule,
    type z,
} from '@sprout/sdk/package';
import {load as loadYaml} from 'js-yaml';
import {SproutPackageModule} from '../src/main';
import {PublicationPlanOutputSchema, ReviewInputSchema} from '../src/contracts/review-contracts';
import {DevelopInputSchema} from '../src/contracts/schema-develop';
import {PlanTaskInputSchema} from '../src/contracts/schema-planning';
import {RESEARCH_WORKSPACE_NAME} from '../src/contracts/schema-research';
import {SCM_WORKSPACE_NAME} from '../src/contracts/schema-workspace';

const PACKAGE_ROOT = path.resolve(__dirname, '..');

void test('publication plan accepts the finding identity emitted for review comments', () => {
    const payload = {
        publish: true,
        request: {
            repository: 'sprout/review-risk-full-actual-diff-escalation',
            pullRequestNumber: 8,
            expectedHeadSha: 'a'.repeat(64),
            comments: [{
                body: 'CI configuration changes require review.',
                severity: 'high',
                category: 'operations',
                findingIdentity: `sha256:${'b'.repeat(64)}`,
            }],
        },
    };
    assert.deepEqual(PublicationPlanOutputSchema.parse(payload), payload);
});

const READ_TOOL_IDS = [
    'search_repositories',
    'get_repository_info',
    'search_pull_requests',
    'get_commit_merge_requests',
    'get_commit_notes',
    'get_commit_diff_notes',
    'search_project_activity',
    'search_project_notes',
    'get_pull_request',
    'wait_for_pull_request_checks',
    'get_pull_request_approval_state',
    'get_pull_request_diff',
    'get_pull_request_comments',
    'list_branches',
    'list_commits',
    'list_pipelines',
    'get_pipeline',
    'get_job_log',
    'list_project_members',
    'list_labels',
    'list_environments',
    'list_releases',
    'list_tags',
    'list_deployments',
    'get_file_content',
    'lint_ci_yaml',
    'get_current_user',
    'search_users',
] as const;

const MUTATION_TOOL_IDS = [
    'upsert_pull_request',
    'merge_pull_request',
    'resolve_pull_request_thread',
    'reply_pull_request_discussion',
    'post_pull_request_comment',
    'post_pull_request_review_comments',
    'edit_pull_request',
    'close_pull_request',
    'approve_merge_request',
    'create_branch',
    'delete_branch',
    'create_tag',
    'trigger_pipeline',
    'retry_pipeline',
    'cancel_pipeline',
    'play_job',
] as const;

const TOOL_IDS = [
    'observe_development_target',
    'observe_repository_revision',
    ...READ_TOOL_IDS,
    ...MUTATION_TOOL_IDS,
] as const;

void test('@sprout/scm exposes only integration-backed SCM tools', async () => {
    const definition = await loadDefinition();
    assert.deepEqual(readSproutNestPackage(SproutPackageModule)?.metadata, {
        apiVersion: 1,
        name: '@sprout/scm',
        version: '3.0.0',
        engineRange: '^5.1.0',
        sdkRange: '^1.0.0',
        dependencies: [{name: '@sprout/core', range: '^3.0.0'}],
        workflows: {directory: 'workflows'},
        agents: {directory: 'agents'},
    });
    assert.deepEqual(definition.requiredHostCapabilities, ['integration.http']);
    assert.deepEqual(
        definition.tools.map(({id}) => id).sort(),
        [...TOOL_IDS].sort(),
    );
    assert.equal(definition.tools.length, TOOL_IDS.length);
    assert.equal(existsSync(path.join(PACKAGE_ROOT, 'src', 'tools')), false);

    for (const tool of definition.tools) {
        assert.ok(tool.input, `${tool.id} input`);
        assert.ok(tool.output, `${tool.id} output`);
        assert.equal(tool.output.safeParse(undefined).success, false, tool.id);
    }
    for (const id of READ_TOOL_IDS) {
        const tool = definition.tools.find((candidate) => candidate.id === id);
        assert.equal(tool?.effect, 'read', id);
    }
    for (const id of MUTATION_TOOL_IDS) {
        const tool = definition.tools.find((candidate) => candidate.id === id);
        assert.equal(tool?.effect, 'mutation', id);
        assert.ok(tool?.approvalFloor, id);
    }
});

void test('review defaults to automatic domain selection and accepts manual domains', async () => {
    const definition = await loadDefinition();
    const contract = definition.contracts.find(({id}) =>
        id === 'sprout://contracts/review-input'
    );
    assert.ok(contract);
    const change = {
        provider: 'gitlab',
        repository: 'group/repository',
        changeNumber: 7,
    };
    const automatic = contract.schema.safeParse({change});
    assert.equal(automatic.success, true);
    assert.equal(ReviewInputSchema.parse(automatic.data).plan.domains, 'auto');
    assert.equal(contract.schema.safeParse({
        change,
        plan: {domains: ['correctness', 'tests']},
    }).success, true);
    assert.equal(contract.schema.safeParse({
        change,
        plan: {domains: 'auto', domainDepths: {security: 'deep'}},
    }).success, false);
});

function developEvalInputs(): Array<{file: string; input: z.infer<typeof DevelopInputSchema>}> {
    const evalsRoot = path.join(PACKAGE_ROOT, 'workflows', 'develop', 'evals');
    return readdirSync(evalsRoot)
        .filter((file) => file.endsWith('.inputs.yaml'))
        .sort()
        .map((file) => ({
            file,
            input: DevelopInputSchema.parse(
                loadYaml(readFileSync(path.join(evalsRoot, file), 'utf8')),
            ),
        }));
}

void test('every develop eval plan is admitted and binds its exact task snapshot', () => {
    const inputs = developEvalInputs();
    assert.ok(inputs.length >= 4);

    for (const {file, input} of inputs) {
        assert.ok(['approved', 'exempt'].includes(input.plan.approval.status), file);
        assert.equal(
            input.plan.taskSnapshotHash.digest,
            stableSha256(input.task),
            file,
        );
        assert.equal(
            input.plan.approval.review === null,
            input.plan.approval.status === 'exempt',
            file,
        );
    }
});

function developFullCyclePlan(): z.infer<typeof TechnicalPlanSchema> {
    const raw = loadYaml(readFileSync(path.join(
        PACKAGE_ROOT,
        'workflows',
        'develop',
        'evals',
        'develop-full-cycle.inputs.yaml',
    ), 'utf8')) as {plan: unknown};
    return TechnicalPlanSchema.parse(raw.plan);
}

void test('a plan refuses a decision inconsistent with the verdict it embeds', () => {
    const plan = developFullCyclePlan();
    const approval = plan.approval;

    // An approved verdict cannot be reported as an exemption, and an exemption
    // cannot carry the verdict it claims not to have needed.
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {...approval, status: 'exempt'},
    }).success, false);
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {...approval, review: null},
    }).success, false);
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {
            ...approval,
            review: {
                ...approval.review,
                status: 'changes_requested',
                reasonCode: 'plan_changes_required',
                nextAction: 'revise_plan',
            },
        },
    }).success, false);
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {
            ...approval,
            profile: {...approval.profile, taskKey: 'eval:other-task'},
        },
    }).success, false);
    // A finding may only name a step of the plan it is part of.
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {
            ...approval,
            status: 'changes_requested',
            review: {
                ...approval.review,
                status: 'changes_requested',
                reasonCode: 'plan_changes_required',
                nextAction: 'revise_plan',
                findings: [{
                    id: '00000000-0000-4000-8000-000000000001',
                    category: 'steps',
                    severity: 'blocking',
                    summary: 'A finding about a step that is not in this plan.',
                    detail: 'The step id below belongs to no step of this plan.',
                    remediation: 'Address a real step.',
                    stepIds: ['00000000-0000-4000-8000-0000000000ff'],
                }],
            },
        },
    }).success, false);
    assert.equal(TechnicalPlanSchema.safeParse({
        ...plan,
        approval: {...approval, status: 'exempt', review: null},
    }).success, true);
});

void test('planning input defaults the review gate request without a caller choice', () => {
    const evalsRoot = path.join(PACKAGE_ROOT, 'workflows', 'develop', 'evals');
    const {task} = loadYaml(readFileSync(
        path.join(evalsRoot, 'develop-full-cycle.inputs.yaml'),
        'utf8',
    )) as {task: unknown};
    const withoutReview = PlanTaskInputSchema.parse({
        task,
        repository: 'group/repository',
        baseRef: null,
        documents: [],
        notes: '',
        repositoryContext: {related: [], gaps: []},
        researchDepth: 'auto',
    });

    assert.equal(withoutReview.review, 'auto');
    assert.equal(
        PlanTaskInputSchema.safeParse({...withoutReview, review: 'sometimes'}).success,
        false,
    );
});

void test('develop evals cover both ways one plan can be admitted', () => {
    const statuses = developEvalInputs().map(({input}) => input.plan.approval.status);

    assert.ok(statuses.includes('approved'));
    assert.ok(statuses.includes('exempt'));
});

void test('planning agents do not reopen task decisions because lower-priority context conflicts', () => {
    const agentsRoot = path.join(PACKAGE_ROOT, 'workflows', 'plan', 'agents');
    const scout = readFileSync(path.join(agentsRoot, 'repository-scout.yaml'), 'utf8');
    const planner = readFileSync(path.join(agentsRoot, 'technical-planner.yaml'), 'utf8');

    assert.match(scout, /documents and notes are lower-priority context/u);
    assert.match(scout, /Do not reopen a choice already settled by the\s+task/u);
    assert.match(planner, /conflict between the task and a lower-priority document/u);
    assert.match(planner, /continue without a blocking question/u);
    assert.match(planner, /Preserve the task's own unresolved/u);
});

void test('planning agents bind required automation to an implementation step and test path', () => {
    const agentsRoot = path.join(PACKAGE_ROOT, 'workflows', 'plan', 'agents');
    const planner = readFileSync(path.join(agentsRoot, 'technical-planner.yaml'), 'utf8');
    const reviewer = readFileSync(path.join(agentsRoot, 'plan-reviewer.yaml'), 'utf8');

    assert.match(planner, /every case with `automation: "required"`/u);
    assert.match(planner, /affectedPaths.*exact repository-relative test/u);
    assert.match(planner, /separate test step with its dependency/u);
    assert.match(planner, /assertions prove that criterion/u);
    assert.match(planner, /Never downgrade a case to `preferred`/u);
    assert.match(reviewer, /For every `required` automated case/u);
    assert.match(reviewer, /automatically checkable acceptance criterion needs a `required` case/u);
    assert.match(reviewer, /source-only step with\s+the test mentioned only in\s+prose/u);
    assert.match(reviewer, /blocking\s+finding/u);
});

void test('author agents report unavailable checks without waiving test implementation', () => {
    const agentsRoot = path.join(PACKAGE_ROOT, 'workflows');
    const author = readFileSync(path.join(agentsRoot, 'develop', 'agents', 'change-author.yaml'), 'utf8').replace(/\s+/gu, ' ');
    const patch = readFileSync(path.join(agentsRoot, 'patch', 'agents', 'patch-author.yaml'), 'utf8').replace(/\s+/gu, ' ');
    assert.match(author, /Verification is best effort in the existing runtime/u);
    assert.match(author, /Required test code must still be implemented/u);
    assert.match(author, /Never describe an unrun check as passed/u);
    assert.match(patch, /Missing required test code and confirmed code defects/u);
    assert.match(patch, /never call an unrun check successful/u);
    for (const prompt of [author, patch]) assert.match(prompt, /verificationNotes/u);
});

void test('patch reports no action reference when its push step is skipped', () => {
    const source = readFileSync(path.join(
        PACKAGE_ROOT,
        'workflows',
        'patch',
        'workflow.yaml',
    ), 'utf8');

    assert.match(source, /execution\?\.actionRef \?\? null/u);
    assert.doesNotMatch(source, /execution\.actionRef == null/u);
});

void test('SCM workflows implement orchestration in JavaScript without workflow-only tools', () => {
    const source = workflowYamlFiles().map((file) => readFileSync(file, 'utf8')).join('\n');
    for (const removed of [
        'resolve_audit_plan',
        'finalize_code_review',
        'finalize_development_outcome',
        'finalize_plan_review',
        'validate_development_change',
        'validate_patch',
        'verify_development_source_binding',
        'review.attestation',
        'gitlab-review-approval',
    ]) {
        assert.equal(source.includes(removed), false, removed);
    }
    assert.match(source, /canonicalSha256\(/u);
    assert.match(source, /deterministicUuid\(/u);
    assert.match(source, /report: internal/u);
});

void test('GitLab implementation stays behind the package integration boundary', () => {
    const contractsRoot = path.join(PACKAGE_ROOT, 'src', 'contracts');
    const contracts = readdirSync(contractsRoot);
    assert.deepEqual(
        contracts.filter((file) => file.toLowerCase().includes('gitlab')),
        [],
    );
    assert.equal(
        existsSync(path.join(PACKAGE_ROOT, 'src', 'integrations', 'gitlab', 'review.ts')),
        false,
    );
    for (const file of contracts) {
        const source = readFileSync(path.join(contractsRoot, file), 'utf8');
        assert.equal(source.includes('/integrations/'), false, file);
    }
});

void test('every SCM agent mounts a workspace created by this package', () => {
    const files = workflowYamlFiles();
    const creatable = new Set([SCM_WORKSPACE_NAME, RESEARCH_WORKSPACE_NAME]);
    const declared = files
        .filter((file) => path.basename(file) === 'workflow.yaml')
        .flatMap((file) => [
            ...readFileSync(file, 'utf8').matchAll(/^\s*name:\s*(scm-[a-z0-9-]+)\s*$/gmu),
        ].map(([, name]) => name));
    for (const name of new Set(declared)) assert.ok(creatable.has(name), name);

    const mounted = files
        .filter((file) => file.includes(`${path.sep}agents${path.sep}`))
        .flatMap((file) => [
            ...readFileSync(file, 'utf8').matchAll(/^\s*-\s*name:\s*(\S+)\s*$/gmu),
        ].map(([, name]) => name));
    assert.notEqual(mounted.length, 0);
    assert.deepEqual([...new Set(mounted)].sort(), [...creatable].sort());
});

type ScmHarness = Readonly<{
    live: SproutCollectedPackageModule;
    moduleRef: TestingModule;
}>;

let harnessPromise: Promise<ScmHarness> | undefined;

async function createScmHarness(): Promise<ScmHarness> {
    const moduleRef = await Test.createTestingModule({
        imports: [SproutPackageModule],
    }).compile();
    try {
        await moduleRef.init();
        const providerClasses = readSproutPackageModuleDescriptorProviders(
            SproutPackageModule,
        );
        const providers = providerClasses.map((providerClass) =>
            moduleRef.get<object>(providerClass)
        );
        const artifact = collectSproutPackageModuleArtifactContribution(
            SproutPackageModule,
        );
        const live = collectSproutPackageModuleContribution(
            SproutPackageModule,
            providers,
        );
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

async function loadDefinition(): Promise<DefinedSproutPackage> {
    harnessPromise ??= createScmHarness();
    return (await harnessPromise).live.contribution;
}

function workflowYamlFiles(): string[] {
    const visit = (directory: string): string[] =>
        readdirSync(directory, {withFileTypes: true}).flatMap((entry) => {
            const absolute = path.join(directory, entry.name);
            if (entry.isDirectory()) return visit(absolute);
            return entry.name.endsWith('.yaml') ? [absolute] : [];
        });
    return visit(path.join(PACKAGE_ROOT, 'workflows'));
}

after(async () => {
    const harness = await harnessPromise?.catch(() => undefined);
    await harness?.moduleRef.close();
});
