import {Global, Module} from '@nestjs/common';
import {IntegrationRegistryService} from './integration-registry.service';
import {IntegrationSetupService} from './integration-setup.service';
import {IntegrationSetupDialogService} from './integration-setup-dialog.service';

@Global()
@Module({
    providers: [
        IntegrationRegistryService,
        IntegrationSetupService,
        IntegrationSetupDialogService,
    ],
    exports: [
        IntegrationRegistryService,
        IntegrationSetupService,
        IntegrationSetupDialogService,
    ],
})
export class IntegrationsCoreModule {}
