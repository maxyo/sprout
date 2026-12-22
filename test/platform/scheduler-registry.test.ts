import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SchedulerRegistryService} from '../../src/platform/scheduler/scheduler-registry.service';

void test('SchedulerRegistryService rejects duplicate interval and timeout names', () => {
  const scheduler = new SchedulerRegistryService();
  const interval = makeInterval();
  const duplicateInterval = makeInterval();
  const timeout = makeTimeout();
  const duplicateTimeout = makeTimeout();

  try {
    scheduler.addInterval('sync', interval);
    scheduler.addTimeout('sync', timeout);

    assert.throws(
      () => scheduler.addInterval('sync', duplicateInterval),
      /Interval "sync" is already registered\./,
    );
    assert.throws(
      () => scheduler.addTimeout('sync', duplicateTimeout),
      /Timeout "sync" is already registered\./,
    );
    assert.equal(scheduler.doesExist('interval', 'sync'), true);
    assert.equal(scheduler.doesExist('timeout', 'sync'), true);
  } finally {
    clearInterval(duplicateInterval);
    clearTimeout(duplicateTimeout);
    scheduler.onModuleDestroy();
  }
});

void test('SchedulerRegistryService deletes registered interval and timeout handles', () => {
  const scheduler = new SchedulerRegistryService();
  const interval = makeInterval();
  const timeout = makeTimeout();

  scheduler.addInterval('job', interval);
  scheduler.addTimeout('job', timeout);
  scheduler.deleteInterval('job');
  scheduler.deleteTimeout('job');

  assert.equal(scheduler.doesExist('interval', 'job'), false);
  assert.equal(scheduler.doesExist('timeout', 'job'), false);
});

function makeInterval(): NodeJS.Timeout {
  const handle = setInterval(() => undefined, 60_000);
  handle.unref();
  return handle;
}

function makeTimeout(): NodeJS.Timeout {
  const handle = setTimeout(() => undefined, 60_000);
  handle.unref();
  return handle;
}
