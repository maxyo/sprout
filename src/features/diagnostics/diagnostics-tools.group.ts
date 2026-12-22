import {Inject, Injectable} from '@nestjs/common';
import {z} from 'zod';
import {
    ApplicationLogQueryResultSchema,
    ApplicationLogQuerySchema,
    type ApplicationLogQueryInput,
    type ApplicationLogQueryResult,
} from '../../platform/observability/application-log.contracts';
import type {ApplicationLogReader} from '../../platform/observability/application-log-reader';
import {LocalMetricsRegistryService} from '../../platform/metrics/local-metrics-registry.service';
import {
    LocalMetricsSnapshotInputSchema,
    LocalMetricsSnapshotSchema,
    type LocalMetricsSnapshot,
    type LocalMetricsSnapshotInput,
} from '../../platform/metrics/local-metrics.types';
import {RuntimeResourcesService} from '../../platform/diagnostics/runtime-resources.service';
import {
    RuntimeResourcesSnapshotSchema,
    type RuntimeResourcesSnapshot,
} from '../../platform/diagnostics/runtime-resources.types';
import {Tool, ToolGroup} from '../mcp/tools/tool-group';
import {ApplicationStatusService} from './application-status.service';
import {
    ApplicationStatusSchema,
    type ApplicationStatus,
} from './diagnostics.types';
import {APPLICATION_LOG_READER} from './diagnostics.tokens';

const EmptyInputSchema = z.object({}).strict();
const DIAGNOSTICS_VISIBILITY = {
    requiresUserContext: true,
    allowedAgents: ['diagnostics-master'],
} as const;

@ToolGroup()
@Injectable()
export class DiagnosticsToolGroup {
    constructor(
        private readonly applicationStatus: ApplicationStatusService,
        @Inject(APPLICATION_LOG_READER) private readonly logs: ApplicationLogReader,
        private readonly resources: RuntimeResourcesService,
        private readonly metrics: LocalMetricsRegistryService,
    ) {}

    @Tool({
        name: 'get_application_status',
        description: 'Get the current application version and a sanitized aggregate of liveness, readiness, file logging, and local metrics health.',
        input: EmptyInputSchema,
        output: ApplicationStatusSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: DIAGNOSTICS_VISIBILITY,
    })
    async getApplicationStatus(): Promise<ApplicationStatus> {
        return ApplicationStatusSchema.parse(await this.applicationStatus.snapshot());
    }

    @Tool({
        name: 'get_application_logs',
        description: 'Read a bounded newest-first window from the application-owned rotated NDJSON logs. Supports time, level, and text filters; does not accept file paths.',
        input: ApplicationLogQuerySchema,
        output: ApplicationLogQueryResultSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: DIAGNOSTICS_VISIBILITY,
    })
    async getApplicationLogs(input: ApplicationLogQueryInput): Promise<ApplicationLogQueryResult> {
        return ApplicationLogQueryResultSchema.parse(await this.logs.read(input));
    }

    @Tool({
        name: 'get_runtime_resources',
        description: 'Get process, container/cgroup, persistent-filesystem, and OS-visible resource readings. This is not physical-host or cluster-wide telemetry.',
        input: EmptyInputSchema,
        output: RuntimeResourcesSnapshotSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: DIAGNOSTICS_VISIBILITY,
    })
    async getRuntimeResources(): Promise<RuntimeResourcesSnapshot> {
        return RuntimeResourcesSnapshotSchema.parse(await this.resources.snapshot());
    }

    @Tool({
        name: 'get_application_metrics',
        description: 'Get a bounded snapshot from the local Prometheus registry, optionally filtered by exact metric names. This tool does not execute PromQL.',
        input: LocalMetricsSnapshotInputSchema,
        output: LocalMetricsSnapshotSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: DIAGNOSTICS_VISIBILITY,
    })
    async getApplicationMetrics(input: LocalMetricsSnapshotInput): Promise<LocalMetricsSnapshot> {
        return LocalMetricsSnapshotSchema.parse(await this.metrics.snapshot(input));
    }
}
