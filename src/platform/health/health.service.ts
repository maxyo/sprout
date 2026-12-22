import {Inject, Injectable, Optional} from '@nestjs/common';
import {performance} from 'node:perf_hooks';
import {DataSource} from 'typeorm';
import {AppConfig, validateAppConfig} from '../config/app.config';
import {
    parseHealthProbePolicy,
    type HealthProbeName,
    type HealthProbePolicy,
    type HealthProbeSettings,
} from '../config/observability-config';
import {ChannelRegistryService} from '../../features/channels/core/channel-registry.service';
import {IntegrationRegistryService} from '../../features/integrations/core/integration-registry.service';
import {SchedulerRegistryService} from '../scheduler/scheduler-registry.service';
import {ProcessRunnerService} from '../process-runner/process-runner.service';
import {AgentMetricsService} from '../metrics/agent-metrics.service';
import {RuntimeResourcesService} from '../diagnostics/runtime-resources.service';
import {WorkflowRunEntity} from '../../features/workflows/entities/workflow-run.entity';
import {MemoryGraphService} from '../../features/memory/memory-graph.service';
import {
    HealthProbeDetailsSchema,
    HealthResponseSchema,
    type HealthDependency,
    type HealthDependencyStatus,
    type HealthProbeDetails,
    type HealthProbeReasonCode,
    type HealthResponse,
} from './health.types';

const SCHEDULE_RUNNER_INTERVAL = 'scheduled-workflow-runner';

export interface HealthProbeRawResult {
    status: HealthDependencyStatus;
    reasonCode: HealthProbeReasonCode;
    details?: HealthProbeDetails;
    hardFailure?: boolean;
}

export interface HealthProbeDefinition {
    name: string;
    settings: HealthProbeSettings;
    run: () => Promise<HealthProbeRawResult> | HealthProbeRawResult;
}

interface CachedProbe {
    observation: HealthDependency;
    expiresAt: number;
}

interface HysteresisState {
    effectiveStatus: Exclude<HealthDependencyStatus, 'disabled'>;
    failures: number;
    recoveries: number;
}

export const HEALTH_PROBE_CLOCK = Symbol('HEALTH_PROBE_CLOCK');

@Injectable()
export class HealthProbeRegistry {
    private readonly cache = new Map<string, CachedProbe>();
    private readonly inFlight = new Map<string, Promise<HealthDependency>>();
    private readonly hysteresis = new Map<string, HysteresisState>();

    private readonly now: () => Date;

    constructor(@Optional() @Inject(HEALTH_PROBE_CLOCK) now?: () => Date) {
        this.now = now ?? (() => new Date());
    }

    observe(definition: HealthProbeDefinition): Promise<HealthDependency> {
        const nowMs = this.now().getTime();
        const cached = this.cache.get(definition.name);
        if (cached && cached.expiresAt > nowMs) return Promise.resolve(cached.observation);
        const existing = this.inFlight.get(definition.name);
        if (existing) return existing;
        const pending = this.execute(definition, cached?.observation)
            .finally(() => {
                this.inFlight.delete(definition.name);
            });
        this.inFlight.set(definition.name, pending);
        return pending;
    }

    disabled(definition: HealthProbeDefinition, reasonCode: 'disabled'): HealthDependency {
        const observedAt = this.now().toISOString();
        return {
            status: 'disabled',
            observedStatus: 'disabled',
            severity: definition.settings.severity,
            reasonCode,
            observedAt,
            durationMs: 0,
            stale: false,
            rollout: definition.settings.rollout,
            details: HealthProbeDetailsSchema.parse({required: false}),
        };
    }

    clear(): void {
        this.cache.clear();
        this.hysteresis.clear();
    }

    private async execute(
        definition: HealthProbeDefinition,
        previous: HealthDependency | undefined,
    ): Promise<HealthDependency> {
        const startedAt = performance.now();
        const observedAt = this.now();
        let timer: NodeJS.Timeout | undefined;
        let raw: HealthProbeRawResult;
        let stale = false;
        try {
            raw = await Promise.race([
                Promise.resolve().then(definition.run),
                new Promise<HealthProbeRawResult>((resolve) => {
                    timer = setTimeout(() => {
                        resolve({status: 'down', reasonCode: 'probe_timeout'});
                    }, definition.settings.timeoutMs);
                }),
            ]);
            stale = raw.reasonCode === 'probe_timeout' && previous !== undefined;
        } catch {
            raw = {status: 'down', reasonCode: 'probe_error'};
            stale = previous !== undefined;
        } finally {
            if (timer) clearTimeout(timer);
        }
        const effectiveStatus = this.applyHysteresis(definition, raw);
        const details = HealthProbeDetailsSchema.parse({
            ...(raw.details ?? {}),
            ...(stale && previous ? {lastKnownStatus: previous.status} : {}),
        });
        const observation: HealthDependency = {
            status: effectiveStatus,
            observedStatus: raw.status,
            severity: definition.settings.severity,
            reasonCode: raw.reasonCode,
            observedAt: observedAt.toISOString(),
            durationMs: Math.max(0, performance.now() - startedAt),
            stale,
            rollout: definition.settings.rollout,
            details,
        };
        this.cache.set(definition.name, {
            observation,
            expiresAt: observedAt.getTime() + definition.settings.cacheTtlMs,
        });
        return observation;
    }

    private applyHysteresis(
        definition: HealthProbeDefinition,
        raw: HealthProbeRawResult,
    ): HealthDependencyStatus {
        if (raw.status === 'disabled') return 'disabled';
        const state = this.hysteresis.get(definition.name) ?? {
            effectiveStatus: 'up' as const,
            failures: 0,
            recoveries: 0,
        };
        if (raw.status === 'down') {
            state.failures += 1;
            state.recoveries = 0;
            if (raw.hardFailure || state.failures >= definition.settings.failureThreshold) {
                state.effectiveStatus = 'down';
            }
        } else {
            state.failures = 0;
            state.recoveries += 1;
            if (state.effectiveStatus === 'down' && state.recoveries >= definition.settings.recoveryThreshold) {
                state.effectiveStatus = 'up';
            }
        }
        this.hysteresis.set(definition.name, state);
        return state.effectiveStatus;
    }
}

@Injectable()
export class HealthService {
    private readonly policy: HealthProbePolicy;

    constructor(
        private readonly config: AppConfig,
        private readonly dataSource: DataSource,
        private readonly channels: ChannelRegistryService,
        private readonly integrations: IntegrationRegistryService,
        private readonly scheduler: SchedulerRegistryService,
        private readonly processRunner: ProcessRunnerService,
        private readonly metrics: AgentMetricsService,
        private readonly resources: RuntimeResourcesService,
        private readonly registry: HealthProbeRegistry,
        @Optional() @Inject(MemoryGraphService) private readonly memoryGraph: MemoryGraphService | null = null,
    ) {
        this.policy = parseHealthProbePolicy(this.config.healthProbePolicy);
    }

    live(): HealthResponse {
        return HealthResponseSchema.parse({
            status: 'up',
            phase: 'live',
            uptimeSeconds: process.uptime(),
            checkedAt: new Date().toISOString(),
        });
    }

    async startup(): Promise<HealthResponse> {
        return this.runPhase('startup', ['config', 'schema', 'migration']);
    }

    async ready(): Promise<HealthResponse> {
        return this.runPhase('readiness', [
            'db',
            'dbWrite',
            'channel',
            'integration',
            'docker',
            'scheduler',
            'schedulerHeartbeat',
            'trigger',
            'disk',
            'workflowLease',
            'recoveryBacklog',
            'memory',
        ]);
    }

    async diagnosticSnapshot(): Promise<{startup: HealthResponse; readiness: HealthResponse}> {
        const [startup, readiness] = await Promise.all([this.startup(), this.ready()]);
        return {startup, readiness};
    }

    private async runPhase(phase: 'startup' | 'readiness', names: readonly HealthProbeName[]): Promise<HealthResponse> {
        const dependencies = Object.fromEntries(await Promise.all(names.map(async (name) => {
            const definition = this.definition(name);
            const dependency = !definition.settings.enabled
                ? this.registry.disabled(definition, 'disabled')
                : await this.registry.observe(definition);
            return [name, dependency] as const;
        })));
        const status = Object.values(dependencies).some((dependency) => (
            dependency.status === 'down'
            && dependency.severity === 'blocking'
            && dependency.rollout === 'enforced'
        )) ? 'down' : 'up';
        return HealthResponseSchema.parse({
            status,
            phase,
            uptimeSeconds: process.uptime(),
            checkedAt: new Date().toISOString(),
            dependencies,
        });
    }

    private definition(name: HealthProbeName): HealthProbeDefinition {
        const runners: Record<string, () => Promise<HealthProbeRawResult> | HealthProbeRawResult> = {
            config: () => this.checkConfig(),
            schema: () => this.checkSchema(),
            migration: () => this.checkMigrations(),
            db: () => this.checkDb(),
            dbWrite: () => this.checkDbWrite(),
            channel: () => this.checkChannels(),
            integration: () => this.checkIntegrations(),
            docker: () => this.checkDocker(),
            scheduler: () => this.checkScheduler(),
            schedulerHeartbeat: () => this.checkSchedulerHeartbeat(),
            trigger: () => this.checkTriggers(),
            disk: () => this.checkDisk(),
            workflowLease: () => this.checkWorkflowState('leases'),
            recoveryBacklog: () => this.checkWorkflowState('recovery'),
            memory: () => this.checkMemory(),
        };
        return {name, settings: this.policy.probes[name], run: runners[name]};
    }

    private checkConfig(): HealthProbeRawResult {
        try {
            validateAppConfig(this.config);
            return {status: 'up', reasonCode: 'ok'};
        } catch {
            return {status: 'down', reasonCode: 'config_invalid', hardFailure: true};
        }
    }

    private async checkSchema(): Promise<HealthProbeRawResult> {
        if (!this.dataSource.isInitialized) {
            return {status: 'down', reasonCode: 'db_not_initialized', hardFailure: true};
        }
        try {
            if (typeof this.dataSource.hasMetadata !== 'function') {
                return {status: 'down', reasonCode: 'schema_unavailable'};
            }
            const hasWorkflowSchema = this.dataSource.hasMetadata(WorkflowRunEntity);
            const tablePaths = [...new Set(this.dataSource.entityMetadatas.map((metadata) => metadata.tablePath))];
            if (!hasWorkflowSchema || tablePaths.length === 0 || tablePaths.some((tablePath) => tablePath.length === 0)) {
                return {status: 'down', reasonCode: 'schema_mismatch', hardFailure: true};
            }
            const tableChecks = tablePaths
                .map((tablePath) => `EXISTS(SELECT 1 FROM ${quoteSqliteIdentifier(tablePath)} LIMIT 1)`)
                .join(', ');
            await this.dataSource.query(`SELECT ${tableChecks}`);
            return {status: 'up', reasonCode: 'ok'};
        } catch (error) {
            if (isMissingTableError(error)) {
                return {status: 'down', reasonCode: 'schema_mismatch', hardFailure: true};
            }
            return {status: 'down', reasonCode: 'schema_unavailable'};
        }
    }

    private async checkMigrations(): Promise<HealthProbeRawResult> {
        if (!this.dataSource.isInitialized) {
            return {status: 'down', reasonCode: 'db_not_initialized', hardFailure: true};
        }
        try {
            if (typeof this.dataSource.showMigrations !== 'function') {
                return {status: 'down', reasonCode: 'schema_unavailable'};
            }
            const pendingMigrations = await this.dataSource.showMigrations();
            return pendingMigrations
                ? {
                    status: 'down',
                    reasonCode: 'migration_mismatch',
                    hardFailure: true,
                    details: {pendingMigrations: true},
                }
                : {status: 'up', reasonCode: 'ok', details: {pendingMigrations: false}};
        } catch {
            return {status: 'down', reasonCode: 'schema_unavailable'};
        }
    }

    private async checkDb(): Promise<HealthProbeRawResult> {
        if (!this.dataSource.isInitialized) {
            this.metrics.recordRuntimeError({area: 'db', errorType: 'not_initialized'});
            return {status: 'down', reasonCode: 'db_not_initialized'};
        }
        const startedAt = performance.now();
        try {
            await this.dataSource.query('SELECT 1');
            const latencyMs = Math.max(0, performance.now() - startedAt);
            return {
                status: 'up',
                reasonCode: latencyMs >= this.policy.thresholds.dbWarningLatencyMs ? 'db_latency_warning' : 'ok',
                details: {latencyMs},
            };
        } catch (error) {
            const reasonCode = databaseFailureReason(error);
            this.metrics.recordRuntimeError({area: 'db', errorType: reasonCode});
            return {status: 'down', reasonCode};
        }
    }

    private async checkDbWrite(): Promise<HealthProbeRawResult> {
        if (!this.dataSource.isInitialized) {
            return {status: 'down', reasonCode: 'db_not_initialized'};
        }
        const tablePath = this.dataSource.entityMetadatas[0]?.tablePath;
        if (!tablePath) return {status: 'down', reasonCode: 'db_unavailable'};
        const startedAt = performance.now();
        try {
            await this.dataSource.transaction(async (manager) => {
                await manager.query(`DELETE FROM ${quoteSqliteIdentifier(tablePath)} WHERE 0`);
            });
            const latencyMs = Math.max(0, performance.now() - startedAt);
            if (latencyMs >= this.policy.thresholds.dbBlockingLatencyMs) {
                return {status: 'down', reasonCode: 'db_slow', details: {latencyMs}};
            }
            return {
                status: 'up',
                reasonCode: latencyMs >= this.policy.thresholds.dbWarningLatencyMs ? 'db_latency_warning' : 'ok',
                details: {latencyMs},
            };
        } catch (error) {
            return {status: 'down', reasonCode: databaseFailureReason(error)};
        }
    }

    private checkChannels(): HealthProbeRawResult {
        const required = [
            this.config.slackEnabled ? 'slack' : null,
            this.config.telegramEnabled ? 'telegram' : null,
        ].filter((entry): entry is 'slack' | 'telegram' => entry !== null);
        if (required.length === 0) {
            return {status: 'disabled', reasonCode: 'disabled', details: {registered: this.channels.list().length}};
        }
        const missing = required.filter((channel) => !this.channels.has(channel));
        return missing.length > 0
            ? {status: 'down', reasonCode: 'channel_missing', details: {registered: this.channels.list().length}}
            : {status: 'up', reasonCode: 'ok', details: {registered: this.channels.list().length}};
    }

    private checkIntegrations(): HealthProbeRawResult {
        try {
            return {status: 'up', reasonCode: 'ok', details: {providers: this.integrations.listProviderIds().length}};
        } catch {
            return {status: 'down', reasonCode: 'dependency_unavailable'};
        }
    }

    private async checkDocker(): Promise<HealthProbeRawResult> {
        if (!this.config.llmRuntimeDockerImage?.trim()) {
            return {status: 'down', reasonCode: 'docker_image_missing'};
        }
        const result = await this.runDockerCapability();
        if (result === 'ok') {
            return {status: 'up', reasonCode: 'ok', details: {mode: 'agent', capability: 'docker_daemon'}};
        }
        this.metrics.recordRuntimeError({area: 'worker', errorType: result});
        return {status: 'down', reasonCode: result};
    }

    private checkScheduler(): HealthProbeRawResult {
        if (this.config.schedulePollIntervalMs <= 0) {
            return {status: 'disabled', reasonCode: 'disabled', details: {pollIntervalMs: 0}};
        }
        if (!this.scheduler.doesExist('interval', SCHEDULE_RUNNER_INTERVAL)) {
            return {status: 'down', reasonCode: 'scheduler_missing'};
        }
        return {status: 'up', reasonCode: 'ok', details: {pollIntervalMs: this.config.schedulePollIntervalMs}};
    }

    private checkSchedulerHeartbeat(): HealthProbeRawResult {
        const heartbeat = this.scheduler.getHeartbeat(SCHEDULE_RUNNER_INTERVAL);
        if (!heartbeat) return {status: 'down', reasonCode: 'scheduler_heartbeat_unavailable'};
        const ageMs = Math.max(0, Date.now() - heartbeat.lastTickAt.getTime());
        return ageMs > this.policy.thresholds.schedulerHeartbeatMaxAgeMs
            ? {status: 'down', reasonCode: 'scheduler_heartbeat_stale', details: {oldestAgeMs: ageMs}}
            : {status: 'up', reasonCode: 'ok', details: {oldestAgeMs: ageMs}};
    }

    private async checkTriggers(): Promise<HealthProbeRawResult> {
        try {
            const rows = await this.dataSource.query<{activeTriggers: number | string}[]>(
                'SELECT COUNT(*) AS activeTriggers FROM scheduled_workflows WHERE status = ? AND scheduleKind IN (?, ?)',
                ['active', 'external_trigger', 'workflow_event'],
            );
            const activeTriggers = Number(rows[0]?.activeTriggers);
            if (!Number.isSafeInteger(activeTriggers) || activeTriggers < 0) {
                return {status: 'down', reasonCode: 'trigger_unavailable'};
            }
            return {status: 'up', reasonCode: 'ok', details: {registered: activeTriggers}};
        } catch {
            return {status: 'down', reasonCode: 'trigger_unavailable'};
        }
    }

    private async checkDisk(): Promise<HealthProbeRawResult> {
        const snapshot = await this.resources.snapshot();
        if (snapshot.filesystem.status !== 'available' || snapshot.filesystem.totalBytes <= 0) {
            return {status: 'down', reasonCode: 'disk_unavailable'};
        }
        const availablePercent = percentage(snapshot.filesystem.availableBytes, snapshot.filesystem.totalBytes);
        const inodeAvailablePercent = snapshot.filesystem.totalInodes > 0
            ? percentage(snapshot.filesystem.freeInodes, snapshot.filesystem.totalInodes)
            : null;
        const details: HealthProbeDetails = {
            availablePercent,
            ...(inodeAvailablePercent === null ? {} : {inodeAvailablePercent}),
        };
        if (availablePercent <= this.policy.thresholds.diskBlockingFreePercent) {
            return {status: 'down', reasonCode: 'disk_pressure_critical', details};
        }
        if (inodeAvailablePercent !== null && inodeAvailablePercent <= this.policy.thresholds.inodeBlockingFreePercent) {
            return {status: 'down', reasonCode: 'inode_pressure_critical', details};
        }
        if (availablePercent <= this.policy.thresholds.diskWarningFreePercent) {
            return {status: 'up', reasonCode: 'disk_pressure_warning', details};
        }
        if (inodeAvailablePercent !== null && inodeAvailablePercent <= this.policy.thresholds.inodeWarningFreePercent) {
            return {status: 'up', reasonCode: 'inode_pressure_warning', details};
        }
        return {status: 'up', reasonCode: 'ok', details};
    }

    private checkMemory(): HealthProbeRawResult {
        if (this.memoryGraph === null) return {status: 'disabled', reasonCode: 'disabled'};
        const status = this.memoryGraph.status();
        if (!status.enabled) return {status: 'disabled', reasonCode: 'disabled'};
        if (!status.ready) return {status: 'down', reasonCode: 'memory_unavailable'};
        return {
            status: 'up',
            reasonCode: 'ok',
            details: {
                memoryEntities: status.entityCount,
                memoryRelations: status.relationCount,
                memoryVectorEnabled: status.vectorEnabled,
                memoryHistoryEnabled: status.historyEnabled,
                memoryActiveGraphs: status.activeGraphCount,
                memoryFailedGraphs: status.failedGraphCount,
            },
        };
    }

    private async checkWorkflowState(kind: 'leases' | 'recovery'): Promise<HealthProbeRawResult> {
        if (!this.dataSource.isInitialized) return {status: 'down', reasonCode: 'db_not_initialized'};
        try {
            const rows: unknown = await this.dataSource.query(`
                SELECT
                    SUM(CASE WHEN status IN ('running', 'waiting') AND lockExpiresAt <= CURRENT_TIMESTAMP THEN 1 ELSE 0 END) AS staleLeases,
                    SUM(CASE WHEN status = 'recovery_required' THEN 1 ELSE 0 END) AS recoveryRequired
                FROM workflow_runs
            `);
            const counts = workflowStateCounts(rows);
            if (!counts) return {status: 'down', reasonCode: 'workflow_state_unavailable'};
            if (kind === 'leases') {
                return counts.staleLeases > this.policy.thresholds.maxStaleWorkflowLeases
                    ? {status: 'down', reasonCode: 'stale_workflow_leases', details: {staleLeases: counts.staleLeases}}
                    : {status: 'up', reasonCode: 'ok', details: {staleLeases: counts.staleLeases}};
            }
            return counts.recoveryRequired > this.policy.thresholds.maxRecoveryRequiredRuns
                ? {status: 'down', reasonCode: 'recovery_backlog_unsafe', details: {recoveryRequired: counts.recoveryRequired}}
                : {status: 'up', reasonCode: 'ok', details: {recoveryRequired: counts.recoveryRequired}};
        } catch {
            return {status: 'down', reasonCode: 'workflow_state_unavailable'};
        }
    }

    private runDockerCapability(): Promise<'ok' | 'docker_timeout' | 'docker_unavailable'> {
        return new Promise((resolve) => {
            let child: ReturnType<ProcessRunnerService['spawn']>;
            try {
                child = this.processRunner.spawn('docker', ['version', '--format', '{{.Server.Version}}'], {
                    stdio: ['ignore', 'ignore', 'ignore'],
                });
            } catch {
                resolve('docker_unavailable');
                return;
            }
            let settled = false;
            const timeout = setTimeout(() => {
                if (settled) return;
                settled = true;
                child.kill('SIGTERM');
                resolve('docker_timeout');
            }, this.policy.probes.docker.timeoutMs);
            timeout.unref();
            child.on('error', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve('docker_unavailable');
            });
            child.on('close', (code) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(code === 0 ? 'ok' : 'docker_unavailable');
            });
        });
    }
}

function databaseFailureReason(error: unknown): 'db_locked' | 'db_busy' | 'db_unavailable' {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code.toUpperCase() : '';
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    if (code.includes('LOCKED') || message.includes('locked')) return 'db_locked';
    if (code.includes('BUSY') || message.includes('busy')) return 'db_busy';
    return 'db_unavailable';
}

function isMissingTableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    return message.includes('no such table');
}

function quoteSqliteIdentifier(identifier: string): string {
    return `"${identifier.split('"').join('""')}"`;
}

function percentage(part: number, total: number): number {
    return Math.max(0, Math.min(100, (part / total) * 100));
}

function workflowStateCounts(input: unknown): {staleLeases: number; recoveryRequired: number} | null {
    if (!Array.isArray(input) || input.length !== 1 || !isRecord(input[0])) return null;
    const staleLeases = finiteCount(input[0].staleLeases);
    const recoveryRequired = finiteCount(input[0].recoveryRequired);
    return staleLeases === null || recoveryRequired === null ? null : {staleLeases, recoveryRequired};
}

function finiteCount(value: unknown): number | null {
    if (value === null) return 0;
    const number = typeof value === 'string' ? Number(value) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
