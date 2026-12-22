import {Controller, Get, Res} from '@nestjs/common';
import type {ServerResponse} from 'node:http';
import {AppConfig} from '../config/app.config';
import {LocalMetricsRegistryService} from './local-metrics-registry.service';

@Controller()
export class MetricsController {
    constructor(
        private readonly config: AppConfig,
        private readonly metrics: LocalMetricsRegistryService,
    ) {}

    @Get('metrics')
    async getMetrics(@Res() response: ServerResponse): Promise<void> {
        if (!this.config.metricsPrometheusEndpointEnabled) {
            response.statusCode = 404;
            response.setHeader('Content-Type', 'text/plain; charset=utf-8');
            response.end('Not Found');
            return;
        }
        const body = await this.metrics.exposition();
        response.statusCode = 200;
        response.setHeader('Content-Type', this.metrics.contentType());
        response.end(body);
    }
}
