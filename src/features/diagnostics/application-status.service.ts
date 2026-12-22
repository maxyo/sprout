import {Injectable} from '@nestjs/common';
import {HealthService} from '../../platform/health/health.service';
import type {HealthResponse} from '../../platform/health/health.types';
import {ApplicationFileLogStatusService} from '../../platform/observability/application-file-log-status.service';
import {LocalMetricsRegistryService} from '../../platform/metrics/local-metrics-registry.service';
import {
    ApplicationStatusSchema,
    type ApplicationStatus,
} from './diagnostics.types';
import {ApplicationInfoService} from './application-info.service';

@Injectable()
export class ApplicationStatusService {
    constructor(
        private readonly health: HealthService,
        private readonly applicationInfo: ApplicationInfoService,
        private readonly fileLogStatus: ApplicationFileLogStatusService,
        private readonly metrics: LocalMetricsRegistryService,
    ) {}

    async snapshot(): Promise<ApplicationStatus> {
        const live = this.health.live();
        const healthSnapshot = await this.safeHealthSnapshot();
        const {startup, readiness: ready} = healthSnapshot;
        const logging = this.fileLogStatus.getStatus();
        const metrics = await this.probeMetrics();
        const probeDegraded = [...Object.values(startup.dependencies ?? {}), ...Object.values(ready.dependencies ?? {})]
            .some((probe) => (
                (probe.observedStatus === 'down' && probe.severity !== 'informational')
                || probe.reasonCode === 'db_latency_warning'
                || probe.reasonCode === 'disk_pressure_warning'
                || probe.reasonCode === 'inode_pressure_warning'
            ));
        const status = startup.status === 'down' || ready.status === 'down' || live.status === 'down'
            ? 'down'
            : logging.status === 'degraded' || metrics.status === 'degraded' || probeDegraded
                ? 'degraded'
                : 'up';

        return ApplicationStatusSchema.parse({
            status,
            checkedAt: new Date().toISOString(),
            application: this.applicationInfo.snapshot(),
            health: {
                live: {
                    status: live.status,
                    checkedAt: live.checkedAt,
                },
                startup: summarizeProbes(startup),
                ready: {
                    ...summarizeProbes(ready),
                },
            },
            logging,
            metrics,
        });
    }

    private async safeHealthSnapshot(): Promise<{startup: HealthResponse; readiness: HealthResponse}> {
        try {
            return await this.health.diagnosticSnapshot();
        } catch {
            const unavailable: HealthResponse = {
                status: 'down',
                uptimeSeconds: process.uptime(),
                checkedAt: new Date().toISOString(),
                dependencies: {
                    diagnostics: {
                        status: 'down',
                        observedStatus: 'down',
                        severity: 'blocking',
                        reasonCode: 'probe_error',
                        observedAt: new Date().toISOString(),
                        durationMs: 0,
                        stale: false,
                        rollout: 'enforced',
                        details: {},
                    },
                },
            };
            return {startup: unavailable, readiness: unavailable};
        }
    }

    private async probeMetrics(): Promise<{status: 'up'; sampleCount: number} | {status: 'degraded'}> {
        try {
            const snapshot = await this.metrics.snapshot({sampleLimit: 1});
            return {status: 'up', sampleCount: snapshot.sampleCount};
        } catch {
            return {status: 'degraded'};
        }
    }
}

function summarizeProbes(response: HealthResponse): {
    status: HealthResponse['status'];
    checkedAt: string;
    probes: NonNullable<HealthResponse['dependencies']>;
} {
    const probes = response.dependencies ?? {};
    return {
        status: response.status,
        checkedAt: response.checkedAt,
        probes,
    };
}
