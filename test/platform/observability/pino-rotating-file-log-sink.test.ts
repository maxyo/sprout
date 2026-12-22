import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import {ApplicationFileLogStatusService} from '../../../src/platform/observability/application-file-log-status.service';
import {ApplicationLogReader} from '../../../src/platform/observability/application-log-reader';
import {
  createDisabledApplicationFileLogSink,
  createPinoRotatingFileLogSink,
  pinoRollFileLimitForRetainedArchives,
} from '../../../src/platform/observability/pino-rotating-file-log-sink';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, {recursive: true, force: true})
  )));
});

void test('Pino rotating sink writes ECS NDJSON and closes after flushing', async () => {
  const directory = await temporaryDirectory();
  const status = new ApplicationFileLogStatusService();
  const sink = createPinoRotatingFileLogSink({
    directory,
    serviceName: 'sprout',
    level: 'info',
    maxSize: '20m',
    frequency: 'daily',
    retainedFiles: 7,
  }, status);

  sink.write({level: 'info', logger: 'Bootstrap', message: 'ready'});
  sink.write({
    level: 'error',
    logger: 'Worker',
    message: 'failed',
    error: {message: 'failed', type: 'Error', stack_trace: 'stack'},
  });
  await sink.close();

  const files = (await readdir(directory)).filter((name) => name.startsWith('application.'));
  assert.equal(files.length, 1);
  assert.match(files[0] ?? '', /^application\.\d{4}-\d{2}-\d{2}\.\d+\.log$/u);
  const records = (await readFile(path.join(directory, files[0] ?? ''), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(records[0]?.['log.level'], 'info');
  assert.equal(records[0]?.['service.name'], 'sprout');
  assert.equal(records[0]?.['log.logger'], 'Bootstrap');
  assert.equal(records[0]?.message, 'ready');
  assert.equal(records[1]?.['error.stack_trace'], 'stack');
  assert.equal(status.getStatus().status, 'up');
  const readerResult = await new ApplicationLogReader({directory}).read({levels: ['error']});
  assert.deepEqual(readerResult.entries.map((entry) => entry.message), ['failed']);
});

void test('Pino rotating sink rotates by size and enforces archive retention', async () => {
  const directory = await temporaryDirectory();
  const status = new ApplicationFileLogStatusService();
  const sink = createPinoRotatingFileLogSink({
    directory,
    serviceName: 'sprout',
    level: 'info',
    maxSize: '1k',
    frequency: 60_000,
    retainedFiles: 1,
  }, status);

  for (let index = 0; index < 20; index += 1) {
    sink.write({level: 'info', message: `${index}:${'x'.repeat(600)}`});
  }
  await sink.close();

  const files = (await readdir(directory)).filter((name) => name.startsWith('application.'));
  assert.equal(files.length >= 1, true);
  assert.equal(files.length <= 2, true);
  assert.equal(files.some((name) => /application\.\d+\.log$/u.test(name)), true);
});

void test('disabled file sink remains a no-op without starting a transport', async () => {
  const status = new ApplicationFileLogStatusService();
  const sink = createDisabledApplicationFileLogSink(status);

  sink.write({level: 'error', message: 'ignored'});
  await sink.close();

  assert.deepEqual(status.getStatus(), {status: 'disabled'});
});

void test('Pino retention limit accounts for the active file in removeOtherLogFiles mode', () => {
  assert.equal(pinoRollFileLimitForRetainedArchives(7), 8);
});

void test('Pino sink fails open before starting a worker when its directory is not writable', async () => {
  const root = await temporaryDirectory();
  const nonDirectory = path.join(root, 'not-a-directory');
  await writeFile(nonDirectory, 'blocked');
  const status = new ApplicationFileLogStatusService();
  const sink = createPinoRotatingFileLogSink({
    directory: nonDirectory,
    serviceName: 'sprout',
    level: 'info',
  }, status);

  sink.write({level: 'error', message: 'console logging must continue'});
  await sink.close();

  assert.equal(status.getStatus().status, 'degraded');
  assert.equal(status.getStatus().errorCode, 'initialization_failed');
});

void test('Pino sink prunes old matching files on every startup without touching unrelated files', async () => {
  const directory = await temporaryDirectory();
  for (let day = 1; day <= 6; day += 1) {
    await writeFile(
      path.join(directory, `application.2000-01-${String(day).padStart(2, '0')}.1.log`),
      `old-${day}\n`,
    );
  }
  await writeFile(path.join(directory, 'application.notes.txt'), 'keep me');

  for (let restart = 0; restart < 2; restart += 1) {
    const status = new ApplicationFileLogStatusService();
    const sink = createPinoRotatingFileLogSink({
      directory,
      serviceName: 'sprout',
      level: 'info',
      frequency: 'daily',
      retainedFiles: 2,
    }, status);
    await sink.close();
    const matching = (await readdir(directory)).filter((name) => (
      /^application\.\d{4}-\d{2}-\d{2}\.\d+\.log$/u.test(name)
    ));
    assert.equal(matching.length, 3);
    assert.equal((await readdir(directory)).includes('application.notes.txt'), true);
  }
});

void test('Pino sink restricts its dedicated directory and log files to the application user', {
  skip: process.platform === 'win32',
}, async () => {
  const directory = await temporaryDirectory();
  const status = new ApplicationFileLogStatusService();
  const sink = createPinoRotatingFileLogSink({
    directory,
    serviceName: 'sprout',
    level: 'info',
  }, status);
  sink.write({level: 'info', message: 'private operational detail'});
  await sink.close();

  const file = (await readdir(directory)).find((name) => name.startsWith('application.'));
  assert.ok(file);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(directory, file))).mode & 0o777, 0o600);
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-pino-'));
  temporaryDirectories.push(directory);
  return directory;
}
