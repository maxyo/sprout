import {Module} from '@nestjs/common';
import {
    provideSproutHostCapabilities,
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
} from '@sprout/sdk/package';
import {ConfluenceClientService} from './client';
import {ConfluenceDiagramRendererService} from './diagram-renderer';
import {ConfluenceIntegrationProvider} from './integration';
import {ConfluenceObservationService} from './observation.service';
import {ConfluenceTaskAnalysisPublisher} from './task-analysis-publisher.service';

@Module({
    providers: [
        ConfluenceClientService,
        ConfluenceDiagramRendererService,
        ConfluenceObservationService,
        ConfluenceTaskAnalysisPublisher,
        ConfluenceIntegrationProvider,
        provideSproutHostCapabilities([SPROUT_INTEGRATION_HTTP_CAPABILITY]),
    ],
    exports: [
        ConfluenceClientService,
        ConfluenceDiagramRendererService,
        ConfluenceObservationService,
        ConfluenceTaskAnalysisPublisher,
    ],
})
export class ConfluenceIntegrationModule {}

export {
    ConfluenceClientService,
    ConfluenceDiagramRendererService,
    ConfluenceIntegrationProvider,
    ConfluenceObservationService,
    ConfluenceTaskAnalysisPublisher,
};
