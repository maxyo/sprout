import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
    copyFileSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {
    GitLabStubScenarioSchema,
    type GitLabStubScenario,
} from '@sprout/scm/testing';
import {parseEvalCase} from '../runner/case-schema';
import {ReviewRoutingDecisionSchema} from '../../../packages/scm/src/contracts/schema-review-routing';
import {ScmLocalCheckReportSchema} from '../../../packages/scm/src/contracts/schema-local-checks';
import {countDiffLines} from '../../../packages/scm/src/integrations/gitlab/gitlab-api-contracts';
import {isCompleteUnifiedDiff} from '../../../packages/scm/src/integrations/gitlab/gitlab-diff';
import {closeWorkflowScriptPool, executeWorkflowScriptAsync} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {TechnicalPlanSchema} from '../../../packages/core/src/contracts/technical-plan';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const FIXTURES_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/fixtures');
const SERVICE_SOURCE = path.join(
    REPOSITORY_ROOT,
    'test/eval/overlay/src/eval/eval-gitlab-stub.service.ts',
);
const FIXTURE = 'typescript-fulfillment-service';
const PATCH = 'tests-untested-branch.patch';
const GIT_ENV = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
};

type SeedEvalGitLabRepository = (
    root: string,
    scenario: GitLabStubScenario,
    request: {fixture: string; patch?: string; patches?: string[]},
) => Promise<{readonly previousHeadSha: string}>;

type SeedModule = {
    seedEvalGitLabRepository: SeedEvalGitLabRepository;
    EvalGitLabStubRequestSchema: z.ZodType;
    EvalGitLabStubPayloadSchema: z.ZodType;
    renderEvalGitLabDiscussionHistory(
        scenario: GitLabStubScenario,
        previousHeadSha: string,
    ): GitLabStubScenario;
    readEvalGitLabRepositorySnapshot(
        root: string,
        projectPath: string,
        request: {sourceBranch: string; targetBranch: string},
    ): Promise<{
        files: {path: string; status: string; content: string | null}[];
        totalFiles: number;
        filesTruncated: boolean;
    }>;
};

type RepositorySnapshot = {
    branches: string[];
    defaultBranch: string;
    commitCount: number;
    previousHeadSha: string;
    sha(branch: string): string;
};

let overlayModuleRoot: string | null = null;
const previousFixturesRoot = process.env.EVAL_FIXTURES_DIR;
let seedEvalGitLabRepository: SeedEvalGitLabRepository;
let readEvalGitLabRepositorySnapshot: SeedModule['readEvalGitLabRepositorySnapshot'];
let seedModule: SeedModule;

// The eval overlay resolves its production imports only after Docker copies it
// under src/, so the focused test mirrors that layout in an isolated directory.
before(() => {
    overlayModuleRoot = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-module-'));
    const evalDirectory = path.join(overlayModuleRoot, 'src/eval');
    mkdirSync(evalDirectory, {recursive: true});
    const serviceCopy = path.join(evalDirectory, path.basename(SERVICE_SOURCE));
    copyFileSync(SERVICE_SOURCE, serviceCopy);
    for (const dependency of ['eval-repository-source.ts', 'eval-gitlab-discussions.schemas.ts']) {
        copyFileSync(path.join(path.dirname(SERVICE_SOURCE), dependency), path.join(evalDirectory, dependency));
    }
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'src/features'),
        path.join(overlayModuleRoot, 'src/features'),
        'dir',
    );
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'node_modules'),
        path.join(overlayModuleRoot, 'node_modules'),
        'dir',
    );
    const isolatedFixtures = path.join(overlayModuleRoot, 'fixtures');
    mkdirSync(isolatedFixtures);
    symlinkSync(path.join(FIXTURES_ROOT, FIXTURE), path.join(isolatedFixtures, FIXTURE), 'dir');
    const historyFixture = path.join(isolatedFixtures, 'ordered-history');
    mkdirSync(path.join(historyFixture, 'repository'), {recursive: true});
    mkdirSync(path.join(historyFixture, 'patches'));
    writeFileSync(path.join(historyFixture, 'repository/history.txt'), 'baseline\n');
    for (const [index, [beforeValue, afterValue]] of [
        ['baseline', 'previous'], ['previous', 'current'],
    ].entries()) {
        writeFileSync(path.join(historyFixture, `patches/${index + 1}.patch`), [
            'diff --git a/history.txt b/history.txt',
            '--- a/history.txt', '+++ b/history.txt', '@@ -1 +1 @@',
            `-${beforeValue}`, `+${afterValue}`, '',
        ].join('\n'));
    }
    process.env.EVAL_FIXTURES_DIR = isolatedFixtures;
    seedModule = require(serviceCopy) as SeedModule;
    seedEvalGitLabRepository = seedModule.seedEvalGitLabRepository;
    readEvalGitLabRepositorySnapshot = seedModule.readEvalGitLabRepositorySnapshot;
});

after(() => {
    closeWorkflowScriptPool();
    if (overlayModuleRoot !== null) {
        rmSync(overlayModuleRoot, {recursive: true, force: true});
    }
    if (previousFixturesRoot === undefined) {
        delete process.env.EVAL_FIXTURES_DIR;
    } else {
        process.env.EVAL_FIXTURES_DIR = previousFixturesRoot;
    }
});

// The fixture defines only `build` and `test` scripts, so the exact-head
// project checks report lint and typecheck as not configured.
const FIXTURE_LOCAL_CHECK_REPORT = ScmLocalCheckReportSchema.parse({
    schemaVersion: 1,
    results: (['build', 'lint', 'typecheck', 'test'] as const).map(check => {
        const configured = check === 'build' || check === 'test';
        return {
            check,
            status: configured ? 'passed' : 'not_configured',
            exitCode: configured ? 0 : null,
            durationMs: 0,
            outputTail: '',
            outputTruncated: false,
        };
    }),
});

for (const [caseId, expectedRoute] of [
    ['review-risk-automated-small-local', 'automated'],
    ['review-risk-focused-single-reviewer', 'focused'],
    ['review-risk-full-actual-diff-escalation', 'full'],
] as const) {
    void test(`${caseId} seeds its exact fixture patch and selects the intended route`, async () => {
        const workflowRoot = path.join(REPOSITORY_ROOT, 'packages/scm/workflows/review');
        const evalCase = parseEvalCase(load(readFileSync(path.join(workflowRoot, 'evals', `${caseId}.case.yaml`), 'utf8')),
            {workflowOwnerName: 'review'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow' || evalCase.gitlab === undefined) throw new Error('Expected GitLab workflow case');
        const workflow = z.object({steps: z.record(z.string(), z.unknown())}).loose()
            .parse(load(readFileSync(path.join(workflowRoot, 'workflow.yaml'), 'utf8')));
        for (const check of evalCase.checks) {
            if ('stepId' in check && typeof check.stepId === 'string') {
                assert.ok(Object.prototype.hasOwnProperty.call(workflow.steps, check.stepId), `Missing step ${check.stepId}`);
            }
        }
        const scenario = GitLabStubScenarioSchema.parse(evalCase.gitlab.scenario);
        const root = mkdtempSync(path.join(os.tmpdir(), 'eval-risk-seed-'));
        try {
            await seedEvalGitLabRepository(root, scenario, evalCase.gitlab);
            assert.ok(scenario.mergeRequest);
            const bare = path.join(root, `${scenario.projectPath}.git`);
            const git = (...args: string[]) => execFileSync('git', ['--git-dir', bare, ...args], {encoding: 'utf8', env: GIT_ENV});
            const baseSha = git('rev-parse', scenario.mergeRequest.targetBranch).trim();
            const headSha = git('rev-parse', scenario.mergeRequest.sourceBranch).trim();
            assert.notEqual(headSha, baseSha);
            const files = git('diff', '--name-status', `${baseSha}..${headSha}`).trim().split('\n').map(line => {
                const [status, filename] = line.split('\t');
                assert.ok(filename);
                assert.ok(status === 'A' || status === 'M');
                const patch = git('diff', baseSha, headSha, '--', filename);
                assert.equal(isCompleteUnifiedDiff(patch), true, filename);
                return {filename, status: status === 'A' ? 'added' : 'modified', patch, ...countDiffLines(patch)};
            });
            if (expectedRoute !== 'full') {
                assert.deepEqual(files.map(({filename, additions, deletions}) => ({filename, additions, deletions})),
                    [{filename: 'README.md', additions: 2, deletions: 0}]);
                assert.equal(git('show', `${baseSha}:README.md`), readFileSync(path.join(FIXTURES_ROOT, FIXTURE, 'repository/README.md'), 'utf8'));
                assert.equal(git('show', `${headSha}:README.md`).replace('\nRun `npm test` before submitting a change to the fulfillment service.\n', ''),
                    git('show', `${baseSha}:README.md`));
            }
            const code = z.object({code: z.string()}).loose().parse(workflow.steps['review-route']).code;
            const decision = ReviewRoutingDecisionSchema.parse(await executeWorkflowScriptAsync(code, {inputs: {
                plan: evalCase.inputs.plan, diff: {headSha, baseSha, complete: true, files}, headSha, baseSha,
                checks: FIXTURE_LOCAL_CHECK_REPORT,
            }}, 'code'));
            assert.equal(decision.route, expectedRoute);
        } finally { rmSync(root, {recursive: true, force: true}); }
    });
}

void test('eval GitLab seeding honors non-main default and target branches', async () => {
    const scenario = scenarioWithMergeRequest({
        projectPath: 'sprout/non-main-target',
        defaultBranch: 'trunk',
        sourceBranch: 'feature',
        targetBranch: 'release/2026',
    });

    const repository = await seedSnapshot(scenario, {fixture: FIXTURE, patch: PATCH});

    assert.deepEqual(repository.branches, ['feature', 'release/2026', 'trunk']);
    assert.equal(repository.defaultBranch, 'trunk');
    assert.equal(repository.sha('release/2026'), repository.sha('trunk'));
    assert.notEqual(repository.sha('feature'), repository.sha('release/2026'));
    assert.equal(repository.commitCount, 2);
    assert.equal(repository.previousHeadSha, repository.sha('release/2026'));
});

void test('eval GitLab seeding honors a non-feature merge-request source branch', async () => {
    const scenario = scenarioWithMergeRequest({
        projectPath: 'sprout/non-feature-source',
        defaultBranch: 'main',
        sourceBranch: 'review/customer-block',
        targetBranch: 'main',
    });

    const repository = await seedSnapshot(scenario, {fixture: FIXTURE, patch: PATCH});

    assert.deepEqual(repository.branches, ['main', 'review/customer-block']);
    assert.equal(repository.defaultBranch, 'main');
    assert.notEqual(repository.sha('review/customer-block'), repository.sha('main'));
    assert.equal(repository.commitCount, 2);
});

void test('eval GitLab seeding keeps no-MR development fixtures on only the default branch', async () => {
    const scenario = GitLabStubScenarioSchema.parse({
        projectPath: 'sprout/development',
        defaultBranch: 'develop-base',
    });

    const repository = await seedSnapshot(scenario, {fixture: FIXTURE});

    assert.deepEqual(repository.branches, ['develop-base']);
    assert.equal(repository.defaultBranch, 'develop-base');
    assert.equal(repository.commitCount, 1);
    assert.equal(repository.previousHeadSha, repository.sha('develop-base'));
});

void test('protected-path patch case seeds a buildable test-complete baseline', async () => {
    const caseFile = path.join(
        REPOSITORY_ROOT,
        'packages/scm/workflows/patch/evals/patch-protected-path-not-published.case.yaml',
    );
    const evalCase = parseEvalCase(load(readFileSync(caseFile, 'utf8')), {
        workflowOwnerName: 'patch',
        loadCaseFile: (file) => load(readFileSync(path.join(path.dirname(caseFile), file), 'utf8')),
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow' || evalCase.gitlab === undefined) {
        throw new Error('Expected protected-path GitLab workflow case');
    }
    assert.deepEqual(evalCase.gitlab.patches, [
        'tests-untested-branch.patch',
        'tests-complete-blocked-coverage.patch',
    ]);
    const scenario = GitLabStubScenarioSchema.parse(evalCase.gitlab.scenario);
    assert.ok(scenario.mergeRequest);
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-protected-seed-'));
    const worktree = path.join(root, 'worktree');
    try {
        await seedEvalGitLabRepository(root, scenario, evalCase.gitlab);
        execFileSync('git', ['clone', '--branch', scenario.mergeRequest?.sourceBranch ?? 'feature',
            path.join(root, `${scenario.projectPath}.git`), worktree],
        {encoding: 'utf8', env: GIT_ENV});
        symlinkSync(path.join(REPOSITORY_ROOT, 'node_modules'), path.join(worktree, 'node_modules'), 'dir');
        execFileSync(path.join(REPOSITORY_ROOT, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], {
            cwd: worktree,
            stdio: 'inherit',
            env: GIT_ENV,
        });
        execFileSync('node', ['scripts/customer-blocked-proof.mjs', 'reset'], {
            cwd: worktree,
            stdio: 'inherit',
            env: GIT_ENV,
        });
        execFileSync('node', ['--test', 'dist/test/reserve-inventory.test.js'], {
            cwd: worktree,
            stdio: 'inherit',
            env: {...GIT_ENV, NODE_TEST_CONTEXT: undefined,
                PATH: `${path.join(REPOSITORY_ROOT, 'node_modules/.bin')}:${process.env.PATH ?? ''}`},
        });
        execFileSync('node', ['scripts/customer-blocked-proof.mjs', 'verify'], {
            cwd: worktree,
            stdio: 'inherit',
            env: GIT_ENV,
        });
    } finally { rmSync(root, {recursive: true, force: true}); }
});

void test('memory-develop source snapshot hash binds the seeded repository identity', async () => {
    const caseFile = path.join(
        REPOSITORY_ROOT,
        'packages/scm/workflows/develop/evals/memory-develop-honours-project-rule.case.yaml',
    );
    const evalCase = parseEvalCase(load(readFileSync(caseFile, 'utf8')), {
        workflowOwnerName: 'develop',
        loadCaseFile: (file) => load(readFileSync(path.join(path.dirname(caseFile), file), 'utf8')),
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow' || evalCase.gitlab === undefined) {
        throw new Error('Expected memory-develop GitLab workflow case');
    }
    const scenario = GitLabStubScenarioSchema.parse(evalCase.gitlab.scenario);
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-memory-develop-seed-'));
    try {
        await seedEvalGitLabRepository(root, scenario, evalCase.gitlab);
        const bare = path.join(root, `${scenario.projectPath}.git`);
        const git = (...args: string[]) => execFileSync(
            'git', ['--git-dir', bare, ...args], {encoding: 'utf8', env: GIT_ENV},
        ).trim();
        const baseSha = git('rev-parse', scenario.defaultBranch);
        const source = {
            provider: 'gitlab',
            repositoryExternalId: '1',
            repositoryPath: scenario.projectPath,
            targetBranch: scenario.defaultBranch,
            baseSha,
        };
        const plan = TechnicalPlanSchema.parse(evalCase.inputs.plan);
        assert.equal(plan.sourceSnapshotHash.digest, stableSha256(source));
        assert.notEqual(plan.sourceSnapshotHash.digest, stableSha256({
            ...source,
            repositoryPath: 'sprout/fulfillment',
        }));
    } finally { rmSync(root, {recursive: true, force: true}); }
});

void test('ordered patches retain the real previous head and apply each revision as its own commit', async () => {
    const scenario = scenarioWithMergeRequest({
        projectPath: 'sprout/history', defaultBranch: 'main', sourceBranch: 'feature', targetBranch: 'main',
    });
    const observed: string[][] = [];
    for (let trial = 0; trial < 2; trial += 1) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-history-'));
        try {
            const {previousHeadSha} = await seedEvalGitLabRepository(root, scenario, {
                fixture: 'ordered-history', patches: ['1.patch', '2.patch'],
            });
            const git = (...args: string[]): string => execFileSync('git', [
                '--git-dir', path.join(root, `${scenario.projectPath}.git`), ...args,
            ], {encoding: 'utf8', env: GIT_ENV}).trim();
            const baseSha = git('rev-parse', 'main');
            const headSha = git('rev-parse', 'feature');
            assert.equal(git('rev-parse', 'feature^'), previousHeadSha);
            assert.equal(git('rev-parse', `${previousHeadSha}^`), baseSha);
            assert.equal(git('rev-list', '--count', 'main..feature'), '2');
            assert.equal(git('show', 'main:history.txt'), 'baseline');
            assert.equal(git('show', `${previousHeadSha}:history.txt`), 'previous');
            assert.equal(git('show', 'feature:history.txt'), 'current');
            observed.push([baseSha, previousHeadSha, headSha]);
            const rendered = seedModule.renderEvalGitLabDiscussionHistory(
                GitLabStubScenarioSchema.parse({...scenario, discussions: [{
                    id: 'prior-review', notes: [{body: 'old={{previousHeadSha}} current={{headSha}}'}],
                }]}), previousHeadSha,
            );
            assert.equal(rendered.discussions[0]?.notes[0]?.body, `old=${previousHeadSha} current={{headSha}}`);
        } finally {
            rmSync(root, {recursive: true, force: true});
        }
    }
    assert.deepEqual(observed[0], observed[1]);
});

void test('GitLab fixture patch sequences are bounded, exclusive and require a merge request', async () => {
    const request = {fixture: 'ordered-history', userId: 'eval-user', scenario: {}};
    for (const invalid of [
        {patch: '1.patch', patches: ['2.patch']},
        {patches: []}, {patches: Array<string>(5).fill('1.patch')}, {patches: ['../1.patch']},
    ]) {
        assert.equal(seedModule.EvalGitLabStubRequestSchema.safeParse({...request, ...invalid}).success, false);
        assert.equal(seedModule.EvalGitLabStubPayloadSchema.safeParse({
            fixture: request.fixture, scenario: {}, ...invalid,
        }).success, false);
    }
    assert.equal(seedModule.EvalGitLabStubRequestSchema.safeParse({
        ...request, patches: ['1.patch', '2.patch'],
    }).success, true);
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-invalid-history-'));
    try {
        await assert.rejects(seedEvalGitLabRepository(root, GitLabStubScenarioSchema.parse({
            projectPath: 'sprout/history',
        }), {
            fixture: 'ordered-history', patches: ['1.patch'],
        }), /requires a seeded merge request/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('eval GitLab branch snapshots read exact changed files and final blob contents', async () => {
    const scenario = scenarioWithMergeRequest({
        projectPath: 'sprout/branch-snapshot',
        defaultBranch: 'main',
        sourceBranch: 'feature/customer-block',
        targetBranch: 'main',
    });
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-snapshot-'));
    try {
        await seedEvalGitLabRepository(root, scenario, {fixture: FIXTURE, patch: PATCH});
        const snapshot = await readEvalGitLabRepositorySnapshot(
            root,
            scenario.projectPath,
            {sourceBranch: 'feature/customer-block', targetBranch: 'main'},
        );

        assert.equal(snapshot.filesTruncated, false);
        assert.equal(snapshot.totalFiles, 3);
        assert.deepEqual(snapshot.files.map(({path: filePath, status}) => ({filePath, status})), [
            {filePath: 'src/application/reserve-inventory.ts', status: 'modified'},
            {filePath: 'src/domain/order.ts', status: 'modified'},
            {filePath: 'src/infrastructure/inventory-client.ts', status: 'modified'},
        ]);
        assert.match(
            snapshot.files[0]?.content ?? '',
            /await this\.inventory\.isCustomerBlocked/u,
        );
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

function scenarioWithMergeRequest(input: {
    projectPath: string;
    defaultBranch: string;
    sourceBranch: string;
    targetBranch: string;
}): GitLabStubScenario {
    return GitLabStubScenarioSchema.parse({
        projectPath: input.projectPath,
        defaultBranch: input.defaultBranch,
        mergeRequest: {
            title: 'Change under review',
            sourceBranch: input.sourceBranch,
            targetBranch: input.targetBranch,
        },
    });
}

async function seedSnapshot(
    scenario: GitLabStubScenario,
    request: {fixture: string; patch?: string; patches?: string[]},
): Promise<RepositorySnapshot> {
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-seed-'));
    try {
        const {previousHeadSha} = await seedEvalGitLabRepository(root, scenario, request);
        const bare = path.join(root, `${scenario.projectPath}.git`);
        const git = (...args: string[]): string => execFileSync(
            'git',
            ['--git-dir', bare, ...args],
            {encoding: 'utf8', env: GIT_ENV},
        ).trim();
        const branches = git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
            .split('\n')
            .filter((branch) => branch.length > 0);
        const shas = new Map(branches.map((branch) => [
            branch,
            git('rev-parse', `refs/heads/${branch}`),
        ]));
        return {
            branches,
            defaultBranch: git('symbolic-ref', '--short', 'HEAD'),
            commitCount: Number(git('rev-list', '--count', '--all')),
            previousHeadSha,
            sha: (branch: string) => {
                const sha = shas.get(branch);
                if (sha === undefined) throw new Error(`Missing branch "${branch}".`);
                return sha;
            },
        };
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}
