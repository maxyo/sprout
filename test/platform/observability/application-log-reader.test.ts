import assert from 'node:assert/strict';
import {mkdtemp, rm, symlink, utimes, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import {ApplicationLogReader} from '../../../src/platform/observability/application-log-reader';
import {resolveApplicationLogDirectory} from '../../../src/platform/observability/application-log-paths';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, {recursive: true, force: true})
  )));
});

void test('ApplicationLogReader reads newest rotated records and redacts structured secrets', async () => {
  const directory = await temporaryDirectory();
  const older = path.join(directory, 'application.2026-07-15.1.log');
  const newer = path.join(directory, 'application.2026-07-16.2.log');
  await writeFile(older, `${jsonLine({
    '@timestamp': '2026-07-15T12:00:00.000Z',
    'log.level': 'warn',
    message: 'older warning',
    token: 'old-private',
  })}\n`);
  await writeFile(newer, [
    jsonLine({
      '@timestamp': '2026-07-16T11:00:00.000Z',
      'log.level': 'info',
      'log.logger': 'Bootstrap',
      message: 'ready with token in free text',
      authorization: 'Bearer private',
      nested: {apiKey: 'private-key', safe: true},
    }),
    jsonLine({
      '@timestamp': '2026-07-16T12:00:00.000Z',
      log: {level: 'error', logger: 'Worker'},
      message: 'worker failed',
      cookie: 'private-cookie',
    }),
  ].join('\n') + '\n');
  await writeFile(path.join(directory, 'application.notes.txt'), 'must not be exposed\n');
  await utimes(older, new Date('2026-07-15T12:00:00.000Z'), new Date('2026-07-15T12:00:00.000Z'));
  await utimes(newer, new Date('2026-07-16T12:00:00.000Z'), new Date('2026-07-16T12:00:00.000Z'));

  const result = await new ApplicationLogReader({directory}).read({});

  assert.deepEqual(result.entries.map((entry) => entry.message), [
    'worker failed',
    'ready with token in free text',
    'older warning',
  ]);
  assert.equal(result.entries[0]?.logger, 'Worker');
  assert.equal(result.entries[0]?.record?.cookie, '[REDACTED]');
  assert.equal(result.entries[1]?.record?.authorization, '[REDACTED]');
  assert.deepEqual(result.entries[1]?.record?.nested, {apiKey: '[REDACTED]', safe: true});
  assert.equal(result.entries[1]?.message, 'ready with token in free text');
  assert.equal(result.scannedFiles, 2);
  assert.equal(result.truncated, false);
});

void test('ApplicationLogReader applies strict filters and returns malformed lines safely', async () => {
  const directory = await temporaryDirectory();
  await writeFile(path.join(directory, 'application.1.log'), [
    jsonLine({'@timestamp': '2026-07-16T09:00:00.000Z', 'log.level': 'warn', message: 'before cutoff'}),
    'malformed raw line',
    jsonLine({'@timestamp': '2026-07-16T11:00:00.000Z', 'log.level': 'error', message: 'database unavailable'}),
    jsonLine({'@timestamp': '2026-07-16T12:00:00.000Z', 'log.level': 'info', message: 'database recovered'}),
  ].join('\n'));
  const reader = new ApplicationLogReader({directory});

  const filtered = await reader.read({
    since: '2026-07-16T10:00:00.000Z',
    levels: ['error'],
    contains: 'DATABASE',
  });
  const all = await reader.read({});

  assert.deepEqual(filtered.entries.map((entry) => entry.message), ['database unavailable']);
  assert.equal(all.entries[2]?.malformed, true);
  assert.equal(all.entries[2]?.message, 'malformed raw line');
  await assert.rejects(() => reader.read({limit: 501}));
  await assert.rejects(() => reader.read({unknown: true}));
});

void test('ApplicationLogReader enforces result and scan limits without following symlinks', async () => {
  const directory = await temporaryDirectory();
  const outside = path.join(await temporaryDirectory(), 'application.outside.log');
  await writeFile(outside, `${jsonLine({'@timestamp': '2026-07-16T13:00:00.000Z', 'log.level': 'error', message: 'outside'})}\n`);
  await symlink(outside, path.join(directory, 'application.link.log'));
  const longMessage = 'quoted " value '.repeat(600);
  await writeFile(path.join(directory, 'application.1.log'), [
    jsonLine({'@timestamp': '2026-07-16T12:00:00.000Z', 'log.level': 'info', message: longMessage}),
    jsonLine({'@timestamp': '2026-07-16T12:01:00.000Z', 'log.level': 'info', message: 'latest'}),
  ].join('\n'));

  const result = await new ApplicationLogReader({
    directory,
    maxResultBytes: 1024,
    maxScanBytes: 64 * 1024,
  }).read({});

  assert.equal(result.entries.some((entry) => entry.message === 'outside'), false);
  assert.equal(result.entries[0]?.message, 'latest');
  assert.equal(result.entries[1]?.truncated, true);
  assert.equal(result.entries[1]?.record, null);
  assert.equal(result.resultBytes <= 1024, true);
  assert.equal(result.truncated, true);
});

void test('resolveApplicationLogDirectory uses an explicit directory or storage-adjacent logs', () => {
  assert.equal(
    resolveApplicationLogDirectory(' ./custom-logs ', '/srv/data/tasks.sqlite'),
    path.resolve('./custom-logs'),
  );
  assert.equal(
    resolveApplicationLogDirectory('', '/srv/data/tasks.sqlite'),
    '/srv/data/logs/sprout',
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-logs-'));
  temporaryDirectories.push(directory);
  return directory;
}

function jsonLine(value: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(value);
}
