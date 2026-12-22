import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Logger, type LoggerService} from '@nestjs/common';
import {ApplicationFileLogStatusService} from '../../../src/platform/observability/application-file-log-status.service';
import type {ApplicationLogEvent} from '../../../src/platform/observability/application-log.contracts';
import {
  CompositeApplicationLogger,
  ApplicationJsonLogger,
  createBootstrapLogger,
} from '../../../src/platform/observability/logger';
import {resolveApplicationLogLevel} from '../../../src/platform/observability/log-level';
import {redactStructuredLogValue} from '../../../src/platform/observability/log-redaction';
import type {ApplicationFileLogSink} from '../../../src/platform/observability/pino-rotating-file-log-sink';

void test('StandaloneJsonLogger writes ECS-like JSON records', () => {
  const stdout: string[] = [];
  const logger = new ApplicationJsonLogger({
    level: 'info',
    serviceName: 'sprout',
    stdout: (line) => stdout.push(line),
    stderr: () => undefined,
  });

  logger.log('ready', 'Bootstrap');

  assert.equal(stdout.length, 1);
  const record = JSON.parse(stdout[0]) as {
    service: {name: string};
    log: {level: string; logger?: string};
    message: string;
    ecs: {version: string};
  };
  assert.equal(record.service.name, 'sprout');
  assert.equal(record.log.level, 'info');
  assert.equal(record.log.logger, 'Bootstrap');
  assert.equal(record.message, 'ready');
  assert.equal(record.ecs.version, '8.11.0');
});

void test('application log-level normalization is shared by every runtime profile', () => {
  assert.equal(resolveApplicationLogLevel('verbose'), 'trace');
  assert.equal(resolveApplicationLogLevel('warning'), 'warn');
  assert.equal(resolveApplicationLogLevel('invalid'), 'info');
});

void test('StandaloneJsonLogger filters below configured level and writes errors to stderr', () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logger = new ApplicationJsonLogger({
    level: 'warn',
    serviceName: 'sprout',
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });

  logger.log('hidden', 'Bootstrap');
  logger.error(new Error('boom'), 'Bootstrap');

  assert.deepEqual(stdout, []);
  assert.equal(stderr.length, 1);
  const record = JSON.parse(stderr[0]) as {
    log: {level: string; logger?: string};
    message: string;
    error: {message: string; type?: string; stack_trace?: string};
  };
  assert.equal(record.log.level, 'error');
  assert.equal(record.log.logger, 'Bootstrap');
  assert.equal(record.message, 'boom');
  assert.equal(record.error.message, 'boom');
  assert.equal(record.error.type, 'Error');
  assert.equal(typeof record.error.stack_trace, 'string');
});

void test('standalone bootstrap fatal logging bypasses the pending Nest log buffer', () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logger = createBootstrapLogger({
    serviceName: 'sprout',
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });

  Logger.attachBuffer();
  try {
    logger.fatal(new Error('bootstrap exploded'), 'Bootstrap');
    assert.equal(stderr.length, 1);
  } finally {
    Logger.detachBuffer();
  }

  assert.deepEqual(stdout, []);
  const record = JSON.parse(stderr[0]) as {
    service: {name: string};
    log: {level: string; logger?: string};
    message: string;
    error: {message: string; type?: string; stack_trace?: string};
  };
  assert.equal(record.service.name, 'sprout');
  assert.equal(record.log.level, 'fatal');
  assert.equal(record.log.logger, 'Bootstrap');
  assert.equal(record.message, 'bootstrap exploded');
  assert.equal(record.error.message, 'bootstrap exploded');
  assert.equal(record.error.type, 'Error');
  assert.equal(typeof record.error.stack_trace, 'string');
});

void test('CompositeApplicationLogger preserves console calls and redacts structured file messages', async () => {
  const consoleCalls: Array<{method: string; message: unknown; params: unknown[]}> = [];
  const consoleLogger: LoggerService = {
    log: (message: unknown, ...params: unknown[]) => consoleCalls.push({method: 'log', message, params}),
    error: (message: unknown, ...params: unknown[]) => consoleCalls.push({method: 'error', message, params}),
    warn: (message: unknown, ...params: unknown[]) => consoleCalls.push({method: 'warn', message, params}),
  };
  const sink = new CapturingFileSink();
  const status = new ApplicationFileLogStatusService();
  status.markStarted();
  const logger = new CompositeApplicationLogger(consoleLogger, sink, status);
  const message = {
    operation: 'request',
    authorization: 'Bearer private',
    nested: {access_token: 'private-token', safe: 'visible'},
  };

  logger.log(message, 'HttpClient');
  logger.error('token in free-form message remains visible', 'trace\nline', 'HttpClient');
  await logger.onApplicationShutdown();

  assert.deepEqual(consoleCalls[0], {method: 'log', message, params: ['HttpClient']});
  assert.equal(sink.events[0]?.logger, 'HttpClient');
  assert.equal(sink.events[0]?.message, '{"operation":"request","authorization":"[REDACTED]","nested":{"access_token":"[REDACTED]","safe":"visible"}}');
  assert.equal(sink.events[1]?.message, 'token in free-form message remains visible');
  assert.equal(sink.events[1]?.error?.stack_trace, 'trace\nline');
  assert.equal(sink.closed, true);
  assert.equal(logger.getFileSinkStatus().status, 'up');
});

void test('ApplicationFileLogStatusService keeps an asynchronous sink failure degraded', () => {
  const status = new ApplicationFileLogStatusService();
  status.markStarted();
  status.markFailure('write_failed', new Date('2026-07-16T10:00:00.000Z'));
  status.markWrite(new Date('2026-07-16T10:01:00.000Z'));

  assert.deepEqual(status.getStatus(), {
    status: 'degraded',
    lastWriteAt: '2026-07-16T10:01:00.000Z',
    lastErrorAt: '2026-07-16T10:00:00.000Z',
    errorCode: 'write_failed',
  });
});

void test('ApplicationFileLogStatusService closes the registered sink through Nest lifecycle', async () => {
  const status = new ApplicationFileLogStatusService();
  let shutdowns = 0;
  status.registerShutdownHandler(() => {
    shutdowns += 1;
    return Promise.resolve();
  });

  await status.onApplicationShutdown();

  assert.equal(shutdowns, 1);
});

void test('CompositeApplicationLogger keeps the caller fail-open when structured redaction throws', () => {
  const consoleMessages: unknown[] = [];
  const consoleLogger: LoggerService = {
    log: (message: unknown) => consoleMessages.push(message),
    error: () => undefined,
    warn: () => undefined,
  };
  const sink = new CapturingFileSink();
  const status = new ApplicationFileLogStatusService();
  status.markStarted();
  const logger = new CompositeApplicationLogger(consoleLogger, sink, status);
  const getterMessage = {
    get token(): string {
      throw new Error('getter exploded');
    },
  };
  const proxyMessage = new Proxy({}, {
    ownKeys: () => {
      throw new Error('proxy exploded');
    },
  });

  assert.doesNotThrow(() => logger.log(getterMessage));
  assert.doesNotThrow(() => logger.log(proxyMessage));

  assert.deepEqual(consoleMessages, [getterMessage, proxyMessage]);
  assert.deepEqual(sink.events, []);
  assert.equal(status.getStatus().status, 'degraded');
  assert.equal(status.getStatus().errorCode, 'write_failed');
});

void test('structured redaction covers explicit project secret keys without masking counters', () => {
  assert.deepEqual(redactStructuredLogValue({
    clientSecret: 'private',
    slackSigningSecret: 'private',
    webhookToken: 'private',
    privateKey: 'private',
    integrationEncryptionKey: 'private',
    'set-cookie': 'private',
    'proxy-authorization': 'private',
    'x-api-key': 'private',
    credentials: ['private'],
    secrets: {nested: 'private'},
    tokenCount: 42,
  }), {
    clientSecret: '[REDACTED]',
    slackSigningSecret: '[REDACTED]',
    webhookToken: '[REDACTED]',
    privateKey: '[REDACTED]',
    integrationEncryptionKey: '[REDACTED]',
    'set-cookie': '[REDACTED]',
    'proxy-authorization': '[REDACTED]',
    'x-api-key': '[REDACTED]',
    credentials: '[REDACTED]',
    secrets: '[REDACTED]',
    tokenCount: 42,
  });
});

class CapturingFileSink implements ApplicationFileLogSink {
  readonly events: ApplicationLogEvent[] = [];
  closed = false;

  write(event: ApplicationLogEvent): void {
    this.events.push(event);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}
