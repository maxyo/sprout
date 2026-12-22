import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WorkflowNameProjector} from '../../src/platform/metrics/workflow-name-projector';

void test('WorkflowNameProjector selects exact workflow labels from a sorted active catalog snapshot', () => {
  const projector = new WorkflowNameProjector(['registered-c', 'registered-a', 'registered-b', 'registered-a'], 2);

  assert.deepEqual(projector.project({workflowName: 'registered-a', source: 'bundled'}), {
    workflowName: 'registered-a', projection: 'exact',
  });
  assert.deepEqual(projector.project({workflowName: 'registered-b', source: 'inline'}), {
    workflowName: 'registered-b', projection: 'exact',
  });
  assert.deepEqual(projector.project({workflowName: 'registered-c', source: 'bundled'}), {
    workflowName: '__overflow__', projection: 'overflow',
  });
  assert.equal(projector.exactNameCount, 2);
});

void test('WorkflowNameProjector uses bounded sentinel names for dynamic and non-workflow operations', () => {
  const projector = new WorkflowNameProjector(['registered'], 1);

  for (let index = 0; index < 10_000; index += 1) {
    assert.deepEqual(projector.project({workflowName: `generated-${index}`, source: 'inline'}), {
      workflowName: '__dynamic__', projection: 'dynamic',
    });
  }
  assert.deepEqual(projector.project({workflowName: 'saved-title', source: 'saved'}), {
    workflowName: '__overflow__', projection: 'overflow',
  });
  assert.deepEqual(projector.project({workflowName: 'source-less-workflow'}), {
    workflowName: '__overflow__', projection: 'overflow',
  });
  assert.equal(projector.exactNameCount, 1);
  assert.deepEqual(projector.project({}), {workflowName: '__none__', projection: 'none'});
});

void test('WorkflowNameProjector rejects an invalid exact-name cap', () => {
  assert.throws(
    () => new WorkflowNameProjector(['one', 'two'], 0),
    /positive integer/u,
  );
});

void test('WorkflowNameProjector produces the same labels from the same catalog activation on every replica', () => {
    const firstReplica = new WorkflowNameProjector(['zeta', 'alpha', 'beta'], 2);
    const restartedReplica = new WorkflowNameProjector(['beta', 'zeta', 'alpha'], 2);

    for (const projector of [firstReplica, restartedReplica]) {
        assert.deepEqual(projector.project({workflowName: 'alpha', source: 'bundled'}), {
            workflowName: 'alpha',
            projection: 'exact',
        });
        assert.deepEqual(projector.project({workflowName: 'zeta', source: 'bundled'}), {
            workflowName: '__overflow__',
            projection: 'overflow',
        });
    }
});
