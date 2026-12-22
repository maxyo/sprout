import {Module} from '@nestjs/common';
import {IntegrationsCoreModule} from './core';
import {InstalledSproutPackagesModule} from './packages';

@Module({
    imports: [
        IntegrationsCoreModule,
        InstalledSproutPackagesModule,
    ],
    exports: [
        IntegrationsCoreModule,
        InstalledSproutPackagesModule,
    ],
})
export class IntegrationsModule {}
