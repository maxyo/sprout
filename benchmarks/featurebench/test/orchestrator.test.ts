import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AttemptCheckpoint, StageRecord} from '../src/contracts';
import {evalWorkflowUserId, normalizeCheckpointForResume} from '../src/orchestrator';
import {featureBenchTask} from '../src/task-adapter';

void test('resume repeats stages whose remote Git state was not checkpointed', () => {
    const value = checkpoint();
    value.stages = {
        plan: stage('plan-task'),
        develop: stage('develop'),
        patch: stage('patch'),
    };

    normalizeCheckpointForResume(value);

    assert.deepEqual(value.stages, {});
});

void test('attempt identities map to the eval workflow user namespace', () => {
    assert.equal(
        evalWorkflowUserId('a'.repeat(64)),
        `eval:workflow:featurebench-${'a'.repeat(40)}`,
    );
    assert.throws(() => evalWorkflowUserId('task-1'), /must be SHA-256/u);
});

void test('resume retains approved plan and stages backed by persisted patches', () => {
    const value = checkpoint();
    value.p0Patch = 'diff --git a/a b/a';
    value.p1Patch = 'diff --git a/a b/a\n+fixed';
    value.stages = {
        plan: stage('plan-task'),
        planReview: stage('review-plan'),
        develop: stage('develop'),
        patch: stage('patch'),
    };

    normalizeCheckpointForResume(value);

    assert.deepEqual(Object.keys(value.stages), ['plan', 'planReview', 'develop', 'patch']);
});

void test('resume retains the composite planning and review stage', () => {
    const value = checkpoint();
    value.stages = {plan: stage('featurebench-plan-and-review')};

    normalizeCheckpointForResume(value);

    assert.deepEqual(Object.keys(value.stages), ['plan']);
});

void test('resume retries a failed patch while preserving prior stage traces', () => {
    const value = checkpoint();
    value.status = 'flow_failed';
    value.failureStage = 'patch';
    value.repairDisposition = 'failed';
    value.p0Patch = 'diff --git a/a b/a';
    value.p1Patch = 'diff --git a/a b/a\n+partial';
    value.stages = {
        plan: stage('featurebench-plan-and-review'),
        develop: stage('develop'),
        review: stage('review'),
        patch: {...stage('patch'), status: 'failed'},
    };

    normalizeCheckpointForResume(value);

    assert.equal(value.status, 'running');
    assert.equal(value.failureStage, null);
    assert.equal(value.repairDisposition, null);
    assert.equal(value.p0Patch, 'diff --git a/a b/a');
    assert.equal(value.p1Patch, null);
    assert.equal(value.stages.patch, undefined);
    assert.equal(value.stageHistory.patch?.length, 1);
});

function stage(workflow: string): StageRecord {
    return {
        workflow,
        status: 'completed',
        output: {},
        error: null,
        durationMs: 1,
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

function checkpoint(): AttemptCheckpoint {
    return {
        instanceId: 'task-1',
        attempt: 1,
        mode: 'plan-develop-review-fix',
        status: 'running',
        failureStage: null,
        task: featureBenchTask({
            instance_id: 'task-1',
            problem_statement: 'Implement it.',
            image_name: 'featurebench/example',
            level: 1,
            repo: 'owner/repo',
            FAIL_TO_PASS: [],
            PASS_TO_PASS: [],
        }, 'a'.repeat(64)),
        branch: 'feature/task',
        projectPath: 'featurebench/task',
        stages: {},
        stageHistory: {},
        p0Patch: null,
        p1Patch: null,
        repairDisposition: null,
    };
}
