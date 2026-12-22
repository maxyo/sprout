import {Global, Module} from '@nestjs/common';
import {AppConfigModule} from '../../platform/config/app-config.module';
import {AgentConfigService} from './agent-config.service';
import {InstalledSproutPackagesModule} from '../integrations/packages';

@Global()
@Module({
    imports: [AppConfigModule, InstalledSproutPackagesModule],
    providers: [AgentConfigService],
    exports: [AgentConfigService],
})
export class AgentConfigsModule {}
