import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {HealthService} from '../../../src/platform/health/health.service';
import type {HealthDependency, HealthResponse} from '../../../src/platform/health/health.types';
import type {ApplicationFileLogStatusService} from '../../../src/platform/observability/application-file-log-status.service';
import type {LocalMetricsRegistryService} from '../../../src/platform/metrics/local-metrics-registry.service';
import {ApplicationInfoService} from '../../../src/features/diagnostics/application-info.service';
import {ApplicationStatusService} from '../../../src/features/diagnostics/application-status.service';
import type {AppConfig} from '../../../src/platform/config/app.config';

const CHECKED_AT = '2026-07-16T08:00:00.000Z';

void test('application metadata uses configured build identity and includes runtime details', () => {
    const service = new ApplicationInfoService({
        appVersion: ' 2.3.4 ',
        appRevision: ' abc123 ',
        appBuildTime: '2026-07-16T13:00:00+05:00',
    } as unknown as AppConfig);

    const result = service.snapshot();

    assert.equal(result.version, '2.3.4');
    assert.equal(result.revision, 'abc123');
    assert.equal(result.buildTime, CHECKED_AT);
    assert.equal(result.pid, process.pid);
    assert.equal(result.nodeVersion, process.version);
    assert.ok(result.uptimeSeconds >= 0);
});

void test('application diagnostics exposes startup and full redacted probe snapshots', async () => {
    const stale = probe({
        status: 'down',
        observedStatus: 'down',
        reasonCode: 'probe_timeout',
        stale: true,
        rollout: 'shadow',
        details: {lastKnownStatus: 'up'},
    });
    const disabled = probe({
        status: 'disabled',
        observedStatus: 'disabled',
        reasonCode: 'disabled',
        details: {required: false},
    });
    const service = createService({
        startup: healthResponse('up', {config: probe()}),
        ready: healthResponse('up', {disk: stale, metrics: disabled}),
    });

    const result = await service.snapshot();

    assert.equal(result.status, 'degraded');
    assert.equal(result.health.startup.probes.config?.status, 'up');
    assert.equal(result.health.ready.probes.disk?.status, 'down');
    assert.equal(result.health.ready.probes.metrics?.status, 'disabled');
    assert.equal(result.health.ready.probes.disk.stale, true);
    assert.equal(result.health.ready.probes.disk.rollout, 'shadow');
    assert.equal(result.health.ready.probes.metrics?.reasonCode, 'disabled');
    assert.doesNotMatch(JSON.stringify(result), /storagePath|private|SELECT|stack|secret|Docker daemon/);
});

void test('application status is down only for startup or enforced readiness failure', async () => {
    const startupDown = createService({
        startup: healthResponse('down', {migration: probe({status: 'down', observedStatus: 'down', reasonCode: 'migration_mismatch'})}),
    });
    const readinessDown = createService({
        ready: healthResponse('down', {db: probe({status: 'down', observedStatus: 'down', reasonCode: 'db_locked'})}),
    });

    const [startupResult, readinessResult] = await Promise.all([startupDown.snapshot(), readinessDown.snapshot()]);
    assert.equal(startupResult.status, 'down');
    assert.equal(readinessResult.status, 'down');
});

void test('application status keeps logging and zero-sample metrics probes separate from readiness', async () => {
    const loggerDegraded = createService({
        logStatus: {status: 'degraded', lastErrorAt: CHECKED_AT, errorCode: 'write_failed'},
        metricSampleCount: 0,
    });
    const metricsDegraded = createService({metricsFailure: true});

    const [loggerResult, metricsResult] = await Promise.all([loggerDegraded.snapshot(), metricsDegraded.snapshot()]);
    assert.equal(loggerResult.status, 'degraded');
    assert.equal(loggerResult.logging.errorCode, 'write_failed');
    assert.deepEqual(loggerResult.metrics, {status: 'up', sampleCount: 0});
    assert.equal(metricsResult.status, 'degraded');
    assert.deepEqual(metricsResult.metrics, {status: 'degraded'});
});

void test('application status converts an unexpected health snapshot exception into sanitized down states', async () => {
    const service = createService({healthFailure: true});

    const result = await service.snapshot();

    assert.equal(result.status, 'down');
    assert.equal(result.health.startup.probes.diagnostics?.status, 'down');
    assert.equal(result.health.ready.probes.diagnostics?.status, 'down');
    assert.doesNotMatch(JSON.stringify(result), /sensitive health failure/);
});

function createService(options: {
    startup?: HealthResponse;
    ready?: HealthResponse;
    healthFailure?: boolean;
    metricsFailure?: boolean;
    metricSampleCount?: number;
    logStatus?: ReturnType<ApplicationFileLogStatusService['getStatus']>;
} = {}): ApplicationStatusService {
    const health = {
        live: () => healthResponse('up'),
        diagnosticSnapshot: async () => {
            if (options.healthFailure) throw new Error('sensitive health failure at /private/path');
            return {
                startup: options.startup ?? healthResponse('up', {config: probe()}),
                readiness: options.ready ?? healthResponse('up', {db: probe()}),
            };
        },
    } as unknown as HealthService;
    const applicationInfo = {
        snapshot: () => ({
            name: 'sprout',
            version: '2.3.4',
            revision: 'abc123',
            buildTime: CHECKED_AT,
            nodeVersion: 'v22.0.0',
            platform: 'linux',
            architecture: 'x64',
            pid: 42,
            uptimeSeconds: 120,
        }),
    } as unknown as ApplicationInfoService;
    const fileLogStatus = {
        getStatus: () => options.logStatus ?? {status: 'up'},
    } as unknown as ApplicationFileLogStatusService;
    const metrics = {
        snapshot: async () => {
            if (options.metricsFailure) throw new Error('registry failed');
            return {
                generatedAt: CHECKED_AT,
                sampleCount: options.metricSampleCount ?? 1,
                truncated: false,
                metrics: [],
            };
        },
    } as unknown as LocalMetricsRegistryService;
    return new ApplicationStatusService(health, applicationInfo, fileLogStatus, metrics);
}

function healthResponse(
    status: 'up' | 'down',
    dependencies?: HealthResponse['dependencies'],
): HealthResponse {
    return {
        status,
        uptimeSeconds: 120,
        checkedAt: CHECKED_AT,
        ...(dependencies ? {dependencies} : {}),
    };
}

function probe(overrides: Partial<HealthDependency> = {}): HealthDependency {
    return {
        status: 'up',
        observedStatus: 'up',
        severity: 'blocking',
        reasonCode: 'ok',
        observedAt: CHECKED_AT,
        durationMs: 1,
        stale: false,
        rollout: 'enforced',
        details: {},
        ...overrides,
    };
}
