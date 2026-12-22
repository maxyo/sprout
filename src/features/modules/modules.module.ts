import {Global, Module} from '@nestjs/common';
import {TeamsModule} from '../identity/users/teams.module';
import {ModuleAuditService} from './module-audit.service';
import {TeamModulePolicyService} from './team-module-policy.service';

@Global()
@Module({
    imports: [TeamsModule],
    providers: [ModuleAuditService, TeamModulePolicyService],
    exports: [ModuleAuditService, TeamModulePolicyService],
})
export class ModulesModule {}

