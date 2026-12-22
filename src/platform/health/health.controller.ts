import {Controller, Get, HttpCode, ServiceUnavailableException} from '@nestjs/common';
import {HealthService} from './health.service';
import type {HealthResponse} from './health.types';

@Controller('health')
export class HealthController {
    constructor(private readonly health: HealthService) {}

    @Get('live')
    @HttpCode(200)
    live(): HealthResponse {
        return this.health.live();
    }

    @Get('startup')
    @HttpCode(200)
    async startup(): Promise<HealthResponse> {
        const response = await this.health.startup();
        if (response.status === 'down') {
            throw new ServiceUnavailableException(response);
        }
        return response;
    }

    @Get('ready')
    @HttpCode(200)
    async ready(): Promise<HealthResponse> {
        const response = await this.health.ready();
        if (response.status === 'down') {
            throw new ServiceUnavailableException(response);
        }
        return response;
    }
}
