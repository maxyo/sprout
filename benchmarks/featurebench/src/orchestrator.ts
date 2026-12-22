import {createHash} from 'node:crypto';
import type {AttemptCheckpoint, BenchmarkMode, FeatureBenchInstance, StageRecord} from './contracts';
import {FeatureBenchSproutClient, type GitLabStub} from './client';
import {featureBenchDocuments, featureBenchTask} from './task-adapter';
import {prepareFixture, writeFixturePatch} from './fixtures';
import {readStubPatch} from './git-patch';
import type {RunArtifacts} from './artifacts';
import {readCheckpoint, writeCheckpoint} from './artifacts';
import {
    actionableFindings,
    changedPullRequestNumber,
    developInputs,
    patchApplied,
    patchInputs,
    planReviewApproved,
    planTaskInputs,
    reviewedPlanningOutputs,
    reviewInputs,
} from './workflow-inputs';

const GITLAB_TOKEN = 'featurebench-stub-token';

export async function runAttempt(options: {
    instance: FeatureBenchInstance;
    attempt: number;
    mode: BenchmarkMode;
    datasetSha: string;
    client: FeatureBenchSproutClient;
    artifacts: RunArtifacts;
    resume: boolean;
}): Promise<AttemptCheckpoint> {
    const existing = options.resume
        ? readCheckpoint(options.artifacts, options.instance.instance_id, options.attempt)
        : null;
    if (existing?.status === 'completed') return existing;
    const identity = createHash('sha256')
        .update(`${options.datasetSha}:${options.instance.instance_id}:${options.attempt}`)
        .digest('hex');
    const fixture = await prepareFixture(options.instance, options.datasetSha);
    const checkpoint: AttemptCheckpoint = existing ?? {
        instanceId: options.instance.instance_id,
        attempt: options.attempt,
        mode: options.mode,
        status: 'running',
        failureStage: null,
        task: featureBenchTask(options.instance, options.datasetSha),
        branch: `featurebench/${identity.slice(0, 20)}/a${options.attempt}`,
        projectPath: `featurebench/${identity.slice(0, 24)}`,
        stages: {},
        stageHistory: {},
        p0Patch: null,
        p1Patch: null,
        repairDisposition: options.mode === 'plan-develop' ? 'not_requested' : null,
    };
    if (checkpoint.mode !== options.mode) throw new Error('Resume mode does not match checkpoint mode');
    normalizeCheckpointForResume(checkpoint);
    writeCheckpoint(options.artifacts, checkpoint);
    const userId = evalWorkflowUserId(identity);
    const resumeWithMergeRequest = checkpoint.stages.develop?.status === 'completed'
        && checkpoint.p0Patch !== null;
    const patchName = resumeWithMergeRequest && checkpoint.p0Patch?.trim()
        ? writeFixturePatch(fixture, `resume-a${options.attempt}.diff`, checkpoint.p0Patch)
        : undefined;
    let stub: GitLabStub | null = null;
    try {
        stub = await options.client.provisionGitLab({
            fixture: fixture.name,
            ...(patchName === undefined ? {} : {patch: patchName}),
            userId,
            scenario: {
                projectPath: checkpoint.projectPath,
                defaultBranch: 'main',
                accessToken: GITLAB_TOKEN,
                pipelines: [{id: 1, status: 'success'}],
                ...(resumeWithMergeRequest ? {mergeRequest: {
                    iid: 1,
                    title: checkpoint.task.title,
                    description: checkpoint.task.description,
                    sourceBranch: checkpoint.branch,
                    targetBranch: 'main',
                }} : {}),
            },
        });
        await executeStages(checkpoint, stub, userId, options);
        writeCheckpoint(options.artifacts, checkpoint);
        return checkpoint;
    } catch (error) {
        checkpoint.status = 'flow_failed';
        checkpoint.failureStage ??= 'orchestrator';
        recordStage(checkpoint, 'orchestrator', failedStage('orchestrator', error));
        writeCheckpoint(options.artifacts, checkpoint);
        return checkpoint;
    } finally {
        if (stub !== null) await options.client.releaseGitLab(userId).catch(() => {});
    }
}

export function evalWorkflowUserId(identity: string): string {
    if (!/^[0-9a-f]{64}$/u.test(identity)) throw new Error('FeatureBench attempt identity must be SHA-256');
    return `eval:workflow:featurebench-${identity.slice(0, 40)}`;
}

export function normalizeCheckpointForResume(checkpoint: AttemptCheckpoint): void {
    for (const [stageName, stage] of Object.entries(checkpoint.stages)) {
        const history = checkpoint.stageHistory[stageName] ?? [];
        if (history.length === 0) history.push(stage);
        checkpoint.stageHistory[stageName] = history;
    }
    delete checkpoint.stages.orchestrator;
    if (
        checkpoint.stages.plan?.workflow === 'plan-task'
        && checkpoint.stages.planReview === undefined
    ) {
        delete checkpoint.stages.plan;
    }
    if (checkpoint.stages.develop?.status === 'completed' && checkpoint.p0Patch === null) {
        delete checkpoint.stages.develop;
    }
    if (checkpoint.stages.patch?.status === 'completed' && checkpoint.p1Patch === null) {
        delete checkpoint.stages.patch;
    }
    if (checkpoint.status !== 'flow_failed') return;
    switch (checkpoint.failureStage) {
        case 'planReview':
            delete checkpoint.stages.plan;
            delete checkpoint.stages.develop;
            delete checkpoint.stages.review;
            delete checkpoint.stages.patch;
            checkpoint.p0Patch = null;
            checkpoint.p1Patch = null;
            break;
        case 'plan':
        case 'develop':
            delete checkpoint.stages.develop;
            delete checkpoint.stages.review;
            delete checkpoint.stages.patch;
            checkpoint.p0Patch = null;
            checkpoint.p1Patch = null;
            break;
        case 'review':
            delete checkpoint.stages.review;
            delete checkpoint.stages.patch;
            checkpoint.p1Patch = null;
            break;
        case 'patch':
            delete checkpoint.stages.patch;
            checkpoint.p1Patch = null;
            break;
        default:
            break;
    }
    checkpoint.status = 'running';
    checkpoint.failureStage = null;
    checkpoint.repairDisposition = checkpoint.mode === 'plan-develop' ? 'not_requested' : null;
}

async function executeStages(
    checkpoint: AttemptCheckpoint,
    stub: GitLabStub,
    userId: string,
    options: Parameters<typeof runAttempt>[0],
): Promise<void> {
    const runStage = async (key: string, workflow: string, inputs: Record<string, unknown>): Promise<StageRecord> => {
        const current = checkpoint.stages[key];
        if (current?.status === 'completed') return current;
        const stage = await options.client.workflow({userId, workflowName: workflow, inputs});
        recordStage(checkpoint, key, stage);
        writeCheckpoint(options.artifacts, checkpoint);
        return stage;
    };
    const planning = await runStage('plan', 'featurebench-plan-and-review', planTaskInputs(
        checkpoint.task,
        checkpoint.projectPath,
        featureBenchDocuments(options.instance),
    ));
    if (!stageCompleted(planning)) return fail(checkpoint, 'plan');
    const {planReview} = reviewedPlanningOutputs(planning.output);
    if (!planReviewApproved(planReview)) return fail(checkpoint, 'planReview');
    const develop = await runStage('develop', 'develop', developInputs(
        planReview,
        checkpoint.projectPath,
        checkpoint.branch,
        checkpoint.task.title,
    ));
    if (!stageCompleted(develop)) return fail(checkpoint, 'develop');
    const changeNumber = changedPullRequestNumber(develop.output);
    if (changeNumber === null) return fail(checkpoint, 'develop');
    if (checkpoint.p0Patch === null) {
        checkpoint.p0Patch = await readStubPatch(stub, checkpoint.branch, 'main', GITLAB_TOKEN);
        writeCheckpoint(options.artifacts, checkpoint);
    }
    if (checkpoint.mode === 'plan-develop') {
        checkpoint.p1Patch = null;
        checkpoint.status = 'completed';
        return;
    }
    const review = await runStage('review', 'review', reviewInputs(
        checkpoint.task,
        checkpoint.projectPath,
        changeNumber,
        planReview,
    ));
    if (!stageCompleted(review)) {
        checkpoint.p1Patch = checkpoint.p0Patch;
        checkpoint.repairDisposition = 'failed';
        return fail(checkpoint, 'review');
    }
    const findings = actionableFindings(review.output);
    if (findings.length === 0) {
        checkpoint.p1Patch = checkpoint.p0Patch;
        checkpoint.repairDisposition = 'no_actionable_findings';
        checkpoint.status = 'completed';
        return;
    }
    let inputs: Record<string, unknown>;
    try {
        inputs = patchInputs(checkpoint.projectPath, changeNumber, findings, planReview);
    } catch (error) {
        recordStage(checkpoint, 'patch', failedStage('patch', error));
        checkpoint.p1Patch = checkpoint.p0Patch;
        checkpoint.repairDisposition = 'blocked';
        return fail(checkpoint, 'patch');
    }
    const patch = await runStage('patch', 'patch', inputs);
    checkpoint.p1Patch = await readStubPatch(stub, checkpoint.branch, 'main', GITLAB_TOKEN)
        .catch(() => checkpoint.p0Patch ?? '');
    if (!stageCompleted(patch)) {
        checkpoint.repairDisposition = 'failed';
        return fail(checkpoint, 'patch');
    }
    checkpoint.repairDisposition = patchApplied(patch.output) ? 'applied' : 'blocked';
    checkpoint.status = patchApplied(patch.output) ? 'completed' : 'flow_failed';
    if (checkpoint.status === 'flow_failed') checkpoint.failureStage = 'patch';
}

function stageCompleted(stage: StageRecord): boolean {
    return stage.status === 'completed';
}

function fail(checkpoint: AttemptCheckpoint, stage: string): void {
    checkpoint.status = 'flow_failed';
    checkpoint.failureStage = stage;
    checkpoint.p0Patch ??= '';
    if (checkpoint.mode === 'plan-develop-review-fix') checkpoint.p1Patch ??= checkpoint.p0Patch;
}

function failedStage(workflow: string, error: unknown): StageRecord {
    return {
        workflow,
        status: 'failed',
        output: null,
        error: error instanceof Error ? error.message : String(error),
        durationMs: null,
        tokens: {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0},
        workflowRunId: null,
        workflowConfigId: null,
        catalogSnapshotId: null,
        catalogSnapshotHash: null,
        workflowGraphHash: null,
        agentRuns: [],
        agentRunsTruncated: false,
    };
}

function recordStage(checkpoint: AttemptCheckpoint, key: string, stage: StageRecord): void {
    checkpoint.stages[key] = stage;
    const history = checkpoint.stageHistory[key] ?? [];
    history.push(stage);
    checkpoint.stageHistory[key] = history;
}
