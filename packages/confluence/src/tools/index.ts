import {Module} from '@nestjs/common';
import {ConfluenceIntegrationModule} from '../integrations';
import {ConfluenceMutationToolProvider} from './tool-mutation-provider';
import {ConfluenceReadToolProvider} from './tool-read-provider';

@Module({
    imports: [ConfluenceIntegrationModule],
    providers: [
        ConfluenceReadToolProvider,
        ConfluenceMutationToolProvider,
    ],
    exports: [
        ConfluenceReadToolProvider,
        ConfluenceMutationToolProvider,
    ],
})
export class ConfluenceToolsModule {}

export {
    ConfluenceMutationToolProvider,
    ConfluenceReadToolProvider,
};
