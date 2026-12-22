import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {AttemptCheckpoint} from '../src/contracts';
import {writeCheckpoint, type RunArtifacts} from '../src/artifacts';
import {generateReport} from '../src/report';
import {featureBenchTask} from '../src/task-adapter';

void test('comparison reports join P0 and P1 by instance and attempt', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'featurebench-report-'));
    try {
        const artifacts = createArtifacts(root);
        writeCheckpoint(artifacts, checkpoint());
        writeInstanceReport(artifacts.baseline, false, 0.5);
        writeInstanceReport(artifacts.reviewed, true, 1);
        fs.writeFileSync(path.join(artifacts.baseline, 'report.json'), '{"attempt_1":{"resolved_rate":0}}');
        fs.writeFileSync(path.join(artifacts.reviewed, 'report.json'), '{"attempt_1":{"resolved_rate":1}}');

        const generated = generateReport(artifacts);

        assert.equal(generated.report.transitions[0]?.p0?.resolved, false);
        assert.equal(generated.report.transitions[0]?.p1?.resolved, true);
        assert.equal(generated.report.transitionTotals.improved, 1);
        assert.equal(generated.report.flow.stageTelemetry.plan?.tokens.inputTokens, 10);
        assert.equal(fs.existsSync(generated.htmlFile), true);
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
});

void test('failed review flows are graded but excluded from P0 to P1 efficacy', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'featurebench-report-failed-'));
    try {
        const artifacts = createArtifacts(root);
        const failed = checkpoint();
        failed.status = 'flow_failed';
        failed.failureStage = 'patch';
        failed.repairDisposition = 'failed';
        writeCheckpoint(artifacts, failed);
        writeInstanceReport(artifacts.baseline, false, 0.5);
        writeInstanceReport(artifacts.reviewed, false, 0.5);

        const generated = generateReport(artifacts);

        assert.equal(generated.report.transitionTotals.evaluatedBoth, 1);
        assert.equal(generated.report.transitionTotals.comparable, 0);
        assert.equal(generated.report.transitionTotals.excludedFlowFailed, 1);
        assert.equal(generated.report.transitionTotals.unchangedUnresolved, 0);
        assert.equal(generated.report.transitions[0]?.comparisonExclusionReason, 'flow_failed');
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
});

function createArtifacts(root: string): RunArtifacts {
    const artifacts = {
        root,
        checkpoints: path.join(root, 'tasks'),
        baseline: path.join(root, 'plan-develop'),
        reviewed: path.join(root, 'plan-develop-review-fix'),
        sprout: path.join(root, 'sprout'),
    };
    for (const directory of Object.values(artifacts)) fs.mkdirSync(directory, {recursive: true});
    return artifacts;
}

function checkpoint(): AttemptCheckpoint {
    return {
        instanceId: 'task-1', attempt: 1, mode: 'plan-develop-review-fix', status: 'completed',
        failureStage: null,
        task: featureBenchTask({
            instance_id: 'task-1', problem_statement: 'Implement it.',
            image_name: 'featurebench/example', level: 1, repo: 'owner/repo',
            FAIL_TO_PASS: [], PASS_TO_PASS: [],
        }, 'a'.repeat(64)),
        branch: 'feature/task-1', projectPath: 'featurebench/task-1',
        stages: {
            plan: stage('plan-task'),
            review: stage('review'),
        },
        stageHistory: {plan: [stage('plan-task')], review: [stage('review')]},
        p0Patch: 'p0', p1Patch: 'p1', repairDisposition: 'applied',
    };
}

function stage(workflow: string): AttemptCheckpoint['stages'][string] {
    return {
        workflow, status: 'completed', output: {}, error: null, durationMs: 5,
        tokens: {inputTokens: workflow === 'plan-task' ? 10 : 0, cachedInputTokens: 1, outputTokens: 2},
        workflowRunId: null,
        workflowConfigId: null,
        catalogSnapshotId: null,
        catalogSnapshotHash: null,
        workflowGraphHash: null,
        agentRuns: [],
        agentRunsTruncated: false,
    };
}

function writeInstanceReport(directory: string, resolved: boolean, passRate: number): void {
    const attempt = path.join(directory, 'eval_outputs', 'task-1', 'attempt-1');
    fs.mkdirSync(attempt, {recursive: true});
    fs.writeFileSync(path.join(attempt, 'report.json'), JSON.stringify({
        'task-1': {
            n_attempt: 1,
            patch_exists: true,
            patch_successfully_applied: true,
            resolved,
            pass_rate: passRate,
        },
    }));
}
