import {Global, Module} from '@nestjs/common';
import {Registry} from 'prom-client';
import {AgentMetricsService} from './agent-metrics.service';
import {LOCAL_METRICS_REGISTRY, LocalMetricsRegistryService} from './local-metrics-registry.service';
import {MetricsController} from './metrics.controller';
import {METRICS_SINK} from './metrics-sink';

@Global()
@Module({
    controllers: [MetricsController],
    providers: [
        {provide: LOCAL_METRICS_REGISTRY, useFactory: (): Registry => new Registry()},
        LocalMetricsRegistryService,
        {provide: METRICS_SINK, useExisting: LocalMetricsRegistryService},
        AgentMetricsService,
    ],
    exports: [AgentMetricsService, LocalMetricsRegistryService, METRICS_SINK],
})
export class MetricsModule {}
