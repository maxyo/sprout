import assert from 'node:assert/strict';
import {test} from 'node:test';
import {nextCronRun, parseCronExpression, validateTimeZone} from '../../../src/features/schedules/cron';

void test('parseCronExpression accepts the supported five-field cron surface', () => {
    assert.doesNotThrow(() => parseCronExpression('*/15 9-17/2 * 1,6 0,7'));
    assert.throws(() => parseCronExpression('0 */15 9-17/2 * 1,6 0,7'), /exactly 5 fields/u);
});

void test('nextCronRun returns the next matching minute in the requested timezone', () => {
    const next = nextCronRun('30 9 * * 1-5', 'UTC', new Date('2026-06-17T09:29:20.000Z'));

    assert.equal(next.toISOString(), '2026-06-17T09:30:00.000Z');
});

void test('nextCronRun uses crontab OR semantics when day-of-month and day-of-week are both restricted', () => {
    const next = nextCronRun('0 0 1 * 1', 'UTC', new Date('2026-06-02T00:00:00.000Z'));

    assert.equal(next.toISOString(), '2026-06-08T00:00:00.000Z');
});

void test('nextCronRun calculates annual and leap-day schedules without minute-by-minute scanning', () => {
    const annual = nextCronRun('0 0 1 1 *', 'UTC', new Date('2026-01-02T00:00:00.000Z'));
    const leapDay = nextCronRun('0 0 29 2 *', 'UTC', new Date('2025-03-01T00:00:00.000Z'));

    assert.equal(annual.toISOString(), '2027-01-01T00:00:00.000Z');
    assert.equal(leapDay.toISOString(), '2028-02-29T00:00:00.000Z');
});

void test('nextCronRun preserves cron-parser timezone DST semantics', () => {
    const spring = nextCronRun('30 2 * * *', 'Europe/Berlin', new Date('2026-03-29T00:00:00.000Z'));
    const autumn = nextCronRun('30 2 * * *', 'Europe/Berlin', new Date('2026-10-25T00:00:00.000Z'));

    assert.equal(spring.toISOString(), '2026-03-29T01:30:00.000Z');
    assert.equal(autumn.toISOString(), '2026-10-25T00:30:00.000Z');
});

void test('validateTimeZone rejects invalid IANA names', () => {
    assert.equal(validateTimeZone('UTC'), 'UTC');
    assert.throws(() => validateTimeZone('Not/AZone'), /Invalid timezone/);
});
