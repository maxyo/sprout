import {Module} from '@nestjs/common';
import {QaIntegrationsModule} from '../integrations/qa-integrations.module';
import {HttpTargetToolGroup} from './http-target-tool.group';
import {QaReportService} from './qa-report-tool.group';
import {QaSessionService} from './qa-session-tool.group';

@Module({
    imports: [QaIntegrationsModule],
    providers: [HttpTargetToolGroup, QaReportService, QaSessionService],
    exports: [HttpTargetToolGroup, QaReportService, QaSessionService],
})
export class QaToolsModule {}
