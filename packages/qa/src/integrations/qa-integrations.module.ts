import {Module} from '@nestjs/common';
import {HttpTargetIntegrationProvider} from './http-target-integration.provider';
import {HttpTargetService} from './http-target.service';
import {OpenApiCatalogService} from './openapi-catalog.service';

@Module({
    providers: [HttpTargetService, OpenApiCatalogService, HttpTargetIntegrationProvider],
    exports: [HttpTargetService, OpenApiCatalogService, HttpTargetIntegrationProvider],
})
export class QaIntegrationsModule {}
