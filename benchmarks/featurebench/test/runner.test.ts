import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AttemptCheckpoint} from '../src/contracts';
import {predictionForCheckpoint} from '../src/runner';
import {featureBenchTask} from '../src/task-adapter';

void test('failed Sprout flows emit official failed predictions', () => {
    const checkpoint: AttemptCheckpoint = {
        instanceId: 'task-1',
        attempt: 1,
        mode: 'plan-develop',
        status: 'flow_failed',
        failureStage: 'develop',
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
        p0Patch: '',
        p1Patch: null,
        repairDisposition: 'not_requested',
    };

    const prediction = predictionForCheckpoint(checkpoint, 'p0', 'codex');

    assert.equal(prediction.success, false);
    assert.match(prediction.error ?? '', /develop/u);
});
