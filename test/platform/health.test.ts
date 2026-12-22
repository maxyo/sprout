import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {ServiceUnavailableException} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {Column, DataSource, Entity, PrimaryColumn, type EntityManager} from 'typeorm';
import {HealthController} from '../../src/platform/health/health.controller';
import {
  HealthProbeRegistry,
  HealthService,
  type HealthProbeDefinition,
} from '../../src/platform/health/health.service';
import {ChannelRegistryService} from '../../src/features/channels/core/channel-registry.service';
import {IntegrationRegistryService} from '../../src/features/integrations/core/integration-registry.service';
import {SchedulerRegistryService} from '../../src/platform/scheduler/scheduler-registry.service';
import {ProcessRunnerService, type SpawnedProcess} from '../../src/platform/process-runner/process-runner.service';
import {RuntimeResourcesService} from '../../src/platform/diagnostics/runtime-resources.service';
import {AgentMetricsService} from '../../src/platform/metrics/agent-metrics.service';
import {MemoryGraphService} from '../../src/features/memory/memory-graph.service';
import {serializeSqliteTransactions} from '../../src/platform/persistence/sqlite-transaction-serializer';
import {AppConfig} from '../../src/platform/config/app.config';
import {
  parseHealthProbePolicy,
  type HealthProbeSettings,
} from '../../src/platform/config/observability-config';
import {createAppConfig} from '../helpers/config.helper';

void test('liveness is process-only while startup and readiness use separate probe sets', async () => {
  let queries = 0;
  const scheduler = registeredScheduler();
  const service = createService({
    dataSource: readyDataSource({onQuery: () => { queries += 1; }}),
    scheduler,
  });
  const controller = new HealthController(service);

  const live = controller.live();
  assert.equal(live.status, 'up');
  assert.equal(live.phase, 'live');
  assert.equal(live.dependencies, undefined);
  assert.equal(queries, 0);

  const startup = await controller.startup();
  const ready = await controller.ready();
  assert.equal(startup.phase, 'startup');
  assert.deepEqual(Object.keys(startup.dependencies ?? {}), ['config', 'schema', 'migration']);
  assert.equal(ready.phase, 'readiness');
  assert.equal(ready.status, 'up');
  assert.equal(ready.dependencies?.db.status, 'up');
  assert.equal(ready.dependencies?.dbWrite.status, 'up');
  assert.equal(ready.dependencies?.channel.status, 'disabled');
  assert.equal(ready.dependencies?.docker.status, 'up');
  assert.equal(ready.dependencies?.docker.details?.mode, 'agent');
  assert.equal(ready.dependencies?.scheduler.status, 'up');
  assert.equal(ready.dependencies?.schedulerHeartbeat.status, 'disabled');
  assert.equal(ready.dependencies?.trigger.status, 'up');
  assert.equal(ready.dependencies?.trigger.details?.registered, 0);
  assert.equal(ready.dependencies?.memory.status, 'disabled');
  assert.ok(queries > 0);
  scheduler.onModuleDestroy();
});

void test('startup hard-fails immediately for pending migrations regardless of hysteresis', async () => {
  const policy = parseHealthProbePolicy({
    probes: {migration: {failureThreshold: 5, recoveryThreshold: 5}},
  });
  const service = createService({
    configPolicy: policy,
    dataSource: readyDataSource({pendingMigrations: true}),
  });
  const controller = new HealthController(service);

  await assert.rejects(
    () => controller.startup(),
    (error: unknown) => error instanceof ServiceUnavailableException
      && error.getStatus() === 503
      && JSON.stringify(error.getResponse()).includes('migration_mismatch'),
  );
});

void test('startup hard-fails when registered runtime metadata points to a missing table', async () => {
  const controller = new HealthController(createService({
    dataSource: readyDataSource({missingTable: 'workflow_runs'}),
  }));

  await assert.rejects(
    () => controller.startup(),
    (error: unknown) => error instanceof ServiceUnavailableException
      && error.getStatus() === 503
      && JSON.stringify(error.getResponse()).includes('schema_mismatch'),
  );
});

void test('only enforced blocking probes make readiness return 503', async () => {
  const blocking = new HealthController(createService({
    configOverrides: {slackEnabled: true},
    channels: new ChannelRegistryService(createMetricsService()),
  }));
  await assert.rejects(() => blocking.ready(), ServiceUnavailableException);

  const nonBlockingPolicy = parseHealthProbePolicy({
    probes: {channel: {severity: 'degraded'}},
  });
  const nonBlocking = new HealthController(createService({
    configOverrides: {slackEnabled: true},
    configPolicy: nonBlockingPolicy,
    channels: new ChannelRegistryService(createMetricsService()),
  }));
  const degraded = await nonBlocking.ready();
  assert.equal(degraded.status, 'up');
  assert.equal(degraded.dependencies?.channel.observedStatus, 'down');
  assert.equal(degraded.dependencies?.channel.severity, 'degraded');

  const shadowPolicy = parseHealthProbePolicy({
    probes: {channel: {rollout: 'shadow'}},
  });
  const shadow = await createService({
    configOverrides: {slackEnabled: true},
    configPolicy: shadowPolicy,
    channels: new ChannelRegistryService(createMetricsService()),
  }).ready();
  assert.equal(shadow.status, 'up');
  assert.equal(shadow.dependencies?.channel.rollout, 'shadow');
  assert.equal(shadow.dependencies?.channel.observedStatus, 'down');
});

void test('disabled dependencies are visible and never block', async () => {
  const policy = parseHealthProbePolicy({probes: {trigger: {enabled: false}}});
  const result = await createService({configPolicy: policy}).ready();
  assert.equal(result.status, 'up');
  assert.equal(result.dependencies?.trigger.status, 'disabled');
  assert.equal(result.dependencies?.trigger.reasonCode, 'disabled');
});

void test('SQLite busy and slow capability checks are bounded and classified without persisted writes', async () => {
  const busy = await createService({
    dataSource: failingDataSource(Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'})),
  }).ready();
  assert.equal(busy.status, 'down');
  assert.equal(busy.dependencies?.db.reasonCode, 'db_locked');

  const policy = parseHealthProbePolicy({
    probes: {dbWrite: {rollout: 'enforced', failureThreshold: 1}},
    thresholds: {dbWarningLatencyMs: 1, dbBlockingLatencyMs: 2},
  });
  const statements: string[] = [];
  const slow = await createService({
    configPolicy: policy,
    dataSource: readyDataSource({delayMs: 4, statements}),
  }).ready();
  assert.equal(slow.status, 'down');
  assert.equal(slow.dependencies?.dbWrite.reasonCode, 'db_slow');
  assert.deepEqual(
    statements.filter((statement) => statement.startsWith('DELETE FROM')),
    ['DELETE FROM "workflow_runs" WHERE 0'],
  );
});

void test('SQLite write probe shares the application transaction serializer', async () => {
  const source = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [HealthTransactionProbeEntity],
  });
  await source.initialize();
  serializeSqliteTransactions(source);
  let releaseApplicationTransaction: (() => void) | undefined;
  let markApplicationTransactionStarted: (() => void) | undefined;
  const applicationTransactionStarted = new Promise<void>((resolve) => {
    markApplicationTransactionStarted = resolve;
  });
  const applicationTransaction = source.transaction(async (manager) => {
    await manager.getRepository(HealthTransactionProbeEntity).save({id: 'application', value: 1});
    markApplicationTransactionStarted?.();
    await new Promise<void>((resolve) => {
      releaseApplicationTransaction = resolve;
    });
  });
  await applicationTransactionStarted;

  const readiness = createService({
    dataSource: source,
    configPolicy: dbWriteOnlyPolicy(),
  }).ready();
  await delay(10);
  releaseApplicationTransaction?.();

  const result = await readiness;
  await applicationTransaction;
  assert.equal(result.status, 'up');
  assert.equal(result.dependencies?.dbWrite.status, 'up');
  assert.equal(await source.getRepository(HealthTransactionProbeEntity).count(), 1);
  await source.destroy();
});

void test('memory readiness uses configured enforcement and hysteresis and is present in diagnostics', async () => {
  const policy = parseHealthProbePolicy({
    probes: {
      memory: {
        severity: 'blocking',
        rollout: 'enforced',
        failureThreshold: 2,
        cacheTtlMs: 10,
      },
    },
  });
  const service = createService({
    configPolicy: policy,
    memoryGraph: memoryGraphStatus({enabled: true, ready: false}),
  });

  const first = await service.ready();
  assert.equal(first.status, 'up');
  assert.equal(first.dependencies?.memory.observedStatus, 'down');
  assert.equal(first.dependencies?.memory.status, 'up');
  assert.equal(first.dependencies?.memory.severity, 'blocking');
  assert.equal(first.dependencies?.memory.rollout, 'enforced');

  await delay(11);
  const second = await service.ready();
  assert.equal(second.status, 'down');
  assert.equal(second.dependencies?.memory.status, 'down');
  const snapshot = await service.diagnosticSnapshot();
  assert.equal(snapshot.readiness.dependencies?.memory.status, 'down');
});

void test('critical disk and inode pressure, stale leases, and recovery backlog produce shadow observations', async () => {
  const policy = parseHealthProbePolicy({
    probes: {
      disk: {failureThreshold: 1},
      workflowLease: {failureThreshold: 1},
      recoveryBacklog: {failureThreshold: 1},
    },
  });
  const service = createService({
    configPolicy: policy,
    dataSource: readyDataSource({workflowCounts: {staleLeases: 2, recoveryRequired: 3}}),
    resources: resourceSnapshot({availableBytes: 4, totalBytes: 100, freeInodes: 80, totalInodes: 100}),
  });

  const result = await service.ready();
  assert.equal(result.status, 'up');
  assert.equal(result.dependencies?.disk.reasonCode, 'disk_pressure_critical');
  assert.equal(result.dependencies?.disk.status, 'down');
  assert.equal(result.dependencies?.workflowLease.reasonCode, 'stale_workflow_leases');
  assert.equal(result.dependencies?.recoveryBacklog.reasonCode, 'recovery_backlog_unsafe');

  const inodeService = createService({
    configPolicy: policy,
    resources: resourceSnapshot({availableBytes: 50, totalBytes: 100, freeInodes: 4, totalInodes: 100}),
  });
  const inodeResult = await inodeService.ready();
  assert.equal(inodeResult.dependencies?.disk.reasonCode, 'inode_pressure_critical');

  const warningService = createService({
    configPolicy: policy,
    resources: resourceSnapshot({availableBytes: 8, totalBytes: 100, freeInodes: 80, totalInodes: 100}),
  });
  const warningResult = await warningService.ready();
  assert.equal(warningResult.status, 'up');
  assert.equal(warningResult.dependencies?.disk.reasonCode, 'disk_pressure_warning');
});

void test('required stale scheduler heartbeat blocks readiness', async () => {
  const stopped = await createService({scheduler: new SchedulerRegistryService()}).ready();
  assert.equal(stopped.status, 'down');
  assert.equal(stopped.dependencies?.scheduler.reasonCode, 'scheduler_missing');

  const scheduler = registeredScheduler();
  scheduler.recordHeartbeat('scheduled-workflow-runner', true, new Date(Date.now() - 10_000));
  const heartbeatPolicy = parseHealthProbePolicy({
    probes: {schedulerHeartbeat: {enabled: true, rollout: 'enforced', failureThreshold: 1}},
    thresholds: {schedulerHeartbeatMaxAgeMs: 1_000},
  });
  const heartbeat = await createService({configPolicy: heartbeatPolicy, scheduler}).ready();
  assert.equal(heartbeat.status, 'down');
  assert.equal(heartbeat.dependencies?.schedulerHeartbeat.reasonCode, 'scheduler_heartbeat_stale');
  scheduler.onModuleDestroy();

});

void test('Docker capability is cached and public output never contains raw process output or paths', async () => {
  let spawns = 0;
  const runner = processRunnerExit(1, 'secret token at /var/run/docker.sock', () => { spawns += 1; });
  const service = createService({
    configOverrides: {llmRuntimeDockerImage: 'private/image:tag'},
    processRunner: runner,
  });

  const [first, second] = await Promise.all([service.ready(), service.ready()]);
  const serialized = JSON.stringify({first, second});
  assert.equal(spawns, 1);
  assert.equal(first.dependencies?.docker.reasonCode, 'docker_unavailable');
  assert.doesNotMatch(serialized, /secret token|docker\.sock|private\/image|storagePath|stack|SELECT/);
});

void test('probe registry reuses TTL cache and shares concurrent in-flight execution', async () => {
  let nowMs = Date.parse('2026-07-18T00:00:00.000Z');
  let calls = 0;
  let release: (() => void) | undefined;
  const registry = new HealthProbeRegistry(() => new Date(nowMs));
  const definition = probeDefinition(async () => {
    calls += 1;
    await new Promise<void>((resolve) => { release = resolve; });
    return {status: 'up', reasonCode: 'ok'};
  });

  const first = registry.observe(definition);
  const concurrent = registry.observe(definition);
  await delay(0);
  assert.equal(calls, 1);
  release?.();
  assert.deepEqual(await first, await concurrent);
  assert.equal((await registry.observe(definition)).status, 'up');
  assert.equal(calls, 1);

  nowMs += definition.settings.cacheTtlMs + 1;
  const refreshed = registry.observe({...definition, run: () => {
    calls += 1;
    return {status: 'up', reasonCode: 'ok'};
  }});
  assert.equal((await refreshed).status, 'up');
  assert.equal(calls, 2);
});

void test('probe registry marks timed-out refresh stale and exposes last known status', async () => {
  let nowMs = Date.parse('2026-07-18T00:00:00.000Z');
  const registry = new HealthProbeRegistry(() => new Date(nowMs));
  const healthy = probeDefinition(() => ({status: 'up', reasonCode: 'ok'}), {timeoutMs: 10, cacheTtlMs: 10});
  assert.equal((await registry.observe(healthy)).status, 'up');
  nowMs += 11;

  const result = await registry.observe({...healthy, run: () => new Promise(() => undefined)});
  assert.equal(result.reasonCode, 'probe_timeout');
  assert.equal(result.stale, true);
  assert.equal(result.details.lastKnownStatus, 'up');
});

void test('probe registry applies sustained failure and recovery hysteresis with hard-failure bypass', async () => {
  let nowMs = Date.parse('2026-07-18T00:00:00.000Z');
  const registry = new HealthProbeRegistry(() => new Date(nowMs));
  const results: Array<'up' | 'down'> = ['down', 'down', 'up', 'up'];
  const definition = probeDefinition(
    () => ({status: results.shift() ?? 'up', reasonCode: 'db_unavailable'}),
    {cacheTtlMs: 10, failureThreshold: 2, recoveryThreshold: 2},
  );

  assert.equal((await registry.observe(definition)).status, 'up');
  nowMs += 11;
  assert.equal((await registry.observe(definition)).status, 'down');
  nowMs += 11;
  assert.equal((await registry.observe(definition)).status, 'down');
  nowMs += 11;
  assert.equal((await registry.observe(definition)).status, 'up');

  const hardRegistry = new HealthProbeRegistry(() => new Date(nowMs));
  const hard = await hardRegistry.observe(probeDefinition(
    () => ({status: 'down', reasonCode: 'migration_mismatch', hardFailure: true}),
    {failureThreshold: 10},
  ));
  assert.equal(hard.status, 'down');
});

void test('health probe policy rejects inconsistent and invalid thresholds', () => {
  assert.throws(
    () => parseHealthProbePolicy({thresholds: {dbWarningLatencyMs: 20, dbBlockingLatencyMs: 10}}),
    /dbWarningLatencyMs/,
  );
  assert.throws(
    () => parseHealthProbePolicy({probes: {db: {timeoutMs: 0}}}),
    /too_small|greater than or equal/i,
  );
  assert.throws(
    () => parseHealthProbePolicy({thresholds: {diskBlockingFreePercent: 20, diskWarningFreePercent: 10}}),
    /diskBlockingFreePercent/,
  );
});

void test('probe registry can be constructed by Nest without a test clock provider', async () => {
  const module = await Test.createTestingModule({providers: [HealthProbeRegistry]}).compile();
  assert.ok(module.get(HealthProbeRegistry));
  await module.close();
});

void test('HealthService receives the optional memory graph through its explicit Nest token', async () => {
  const scheduler = registeredScheduler();
  const module = await Test.createTestingModule({
    providers: [
      HealthService,
      HealthProbeRegistry,
      {provide: AppConfig, useValue: createAppConfig()},
      {provide: DataSource, useValue: readyDataSource()},
      {provide: ChannelRegistryService, useValue: new ChannelRegistryService(createMetricsService())},
      {provide: IntegrationRegistryService, useValue: integrationRegistry(['jira', 'gitlab'])},
      {provide: SchedulerRegistryService, useValue: scheduler},
      {provide: ProcessRunnerService, useValue: processRunnerExit(0, '')},
      {provide: AgentMetricsService, useValue: createMetricsService()},
      {
        provide: RuntimeResourcesService,
        useValue: resourceSnapshot({availableBytes: 50, totalBytes: 100, freeInodes: 50, totalInodes: 100}),
      },
      {provide: MemoryGraphService, useValue: memoryGraphStatus({enabled: true, ready: true})},
    ],
  }).compile();
  try {
    const readiness = await module.get(HealthService).ready();
    assert.equal(readiness.dependencies?.memory.status, 'up');
    assert.equal(readiness.dependencies?.memory.reasonCode, 'ok');
  } finally {
    scheduler.onModuleDestroy();
    await module.close();
  }
});

interface ServiceOptions {
  configOverrides?: Parameters<typeof createAppConfig>[0];
  configPolicy?: ReturnType<typeof parseHealthProbePolicy>;
  dataSource?: DataSource;
  channels?: ChannelRegistryService;
  scheduler?: SchedulerRegistryService;
  processRunner?: ProcessRunnerService;
  resources?: RuntimeResourcesService;
  memoryGraph?: MemoryGraphService | null;
}

function createService(options: ServiceOptions = {}): HealthService {
  return new HealthService(
    createAppConfig({...options.configOverrides, ...(options.configPolicy ? {healthProbePolicy: options.configPolicy} : {})}),
    options.dataSource ?? readyDataSource(),
    options.channels ?? new ChannelRegistryService(createMetricsService()),
    integrationRegistry(['jira', 'gitlab']),
    options.scheduler ?? registeredScheduler(),
    options.processRunner ?? processRunnerExit(0, ''),
    createMetricsService(),
    options.resources ?? resourceSnapshot({availableBytes: 50, totalBytes: 100, freeInodes: 50, totalInodes: 100}),
    new HealthProbeRegistry(),
    options.memoryGraph ?? null,
  );
}

function createMetricsService(): AgentMetricsService {
  return new AgentMetricsService({
    recordOperation: () => undefined,
    recordMeasurement: () => undefined,
  });
}

function readyDataSource(options: {
  pendingMigrations?: boolean;
  onQuery?: () => void;
  delayMs?: number;
  statements?: string[];
  activeTriggers?: number;
  workflowCounts?: {staleLeases: number; recoveryRequired: number};
  missingTable?: string;
} = {}): DataSource {
  const query = async (statement: string): Promise<unknown[]> => {
    options.onQuery?.();
    options.statements?.push(statement);
    if (options.delayMs) await delay(options.delayMs);
    if (options.missingTable && statement.startsWith('SELECT EXISTS(')
      && statement.includes(`FROM "${options.missingTable}" LIMIT 1`)) {
      throw new Error(`no such table: ${options.missingTable}`);
    }
    if (statement.includes('FROM workflow_runs')) {
      return [options.workflowCounts ?? {staleLeases: 0, recoveryRequired: 0}];
    }
    if (statement.includes('FROM scheduled_workflows')) {
      return [{activeTriggers: options.activeTriggers ?? 0}];
    }
    return [{ok: 1}];
  };
  const manager = {query} as unknown as EntityManager;
  return {
    isInitialized: true,
    entityMetadatas: [{tablePath: 'workflow_runs'}, {tablePath: 'scheduled_workflows'}],
    hasMetadata: () => true,
    showMigrations: async () => options.pendingMigrations ?? false,
    query,
    transaction: async <T>(run: (transactionManager: EntityManager) => Promise<T>) => run(manager),
  } as unknown as DataSource;
}

function failingDataSource(error: Error): DataSource {
  return {
    isInitialized: true,
    entityMetadatas: [{tablePath: 'workflow_runs'}],
    hasMetadata: () => true,
    showMigrations: async () => false,
    query: async () => Promise.reject(error),
  } as unknown as DataSource;
}

function dbWriteOnlyPolicy(): ReturnType<typeof parseHealthProbePolicy> {
  return parseHealthProbePolicy({
    probes: {
      db: {enabled: false},
      dbWrite: {rollout: 'enforced', failureThreshold: 1},
      channel: {enabled: false},
      integration: {enabled: false},
      docker: {enabled: false},
      scheduler: {enabled: false},
      schedulerHeartbeat: {enabled: false},
      trigger: {enabled: false},
      disk: {enabled: false},
      workflowLease: {enabled: false},
      recoveryBacklog: {enabled: false},
      memory: {enabled: false},
    },
  });
}

function memoryGraphStatus(status: {enabled: boolean; ready: boolean}): MemoryGraphService {
  return {
    status: () => ({
      ...status,
      vectorEnabled: false,
      entityCount: 0,
      relationCount: 0,
      databasePath: '/redacted',
      lastError: status.ready ? null : 'unavailable',
    }),
  } as unknown as MemoryGraphService;
}

@Entity('health_transaction_probe')
class HealthTransactionProbeEntity {
  @PrimaryColumn({type: 'varchar'})
  id!: string;

  @Column({type: 'integer'})
  value!: number;
}

function registeredScheduler(): SchedulerRegistryService {
  const scheduler = new SchedulerRegistryService();
  const interval = setInterval(() => undefined, 30_000);
  interval.unref();
  scheduler.addInterval('scheduled-workflow-runner', interval);
  return scheduler;
}

function integrationRegistry(ids: string[]): IntegrationRegistryService {
  return {listProviderIds: () => ids} as unknown as IntegrationRegistryService;
}

function processRunnerExit(code: number, stderr: string, onSpawn?: () => void): ProcessRunnerService {
  return {
    spawn: () => {
      onSpawn?.();
      return fakeProcess(code, stderr);
    },
  } as unknown as ProcessRunnerService;
}

function fakeProcess(code: number, stderr: string): SpawnedProcess {
  const handlers: Partial<Record<'error' | 'close', ((...args: never[]) => void)[]>> = {};
  const stderrHandlers: Array<(chunk: Buffer) => void> = [];
  const process = {
    stdout: null,
    stderr: {
      on(event: 'data', listener: (chunk: Buffer) => void) {
        if (event === 'data') stderrHandlers.push(listener);
        return this;
      },
    },
    killed: false,
    kill() {
      process.killed = true;
      return true;
    },
    on(event: 'error' | 'close', listener: (...args: never[]) => void) {
      handlers[event] = [...(handlers[event] ?? []), listener];
      return process;
    },
  } as unknown as SpawnedProcess;
  setImmediate(() => {
    for (const listener of stderrHandlers) listener(Buffer.from(stderr));
    for (const listener of handlers.close ?? []) listener(code as never, null as never);
  });
  return process;
}

function resourceSnapshot(filesystem: {
  availableBytes: number;
  totalBytes: number;
  freeInodes: number;
  totalInodes: number;
}): RuntimeResourcesService {
  return {
    snapshot: async () => ({
      capturedAt: new Date().toISOString(),
      scope: 'process_container',
      process: {},
      cgroup: {status: 'unavailable', reason: 'not_supported'},
      filesystem: {status: 'available', freeBytes: filesystem.availableBytes, ...filesystem},
      osView: {},
    }),
  } as unknown as RuntimeResourcesService;
}

function probeDefinition(
  run: HealthProbeDefinition['run'],
  overrides: Partial<HealthProbeSettings> = {},
): HealthProbeDefinition {
  return {
    name: 'test-probe',
    settings: {
      enabled: true,
      severity: 'blocking',
      rollout: 'enforced',
      timeoutMs: 100,
      cacheTtlMs: 100,
      failureThreshold: 1,
      recoveryThreshold: 1,
      ...overrides,
    },
    run,
  };
}
