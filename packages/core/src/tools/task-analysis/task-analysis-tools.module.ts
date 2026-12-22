import {Module} from '@nestjs/common';
import {CoreTaskAnalysisToolService} from './task-analysis-tool.service';

@Module({
    providers: [CoreTaskAnalysisToolService],
})
export class CoreTaskAnalysisToolsModule {}
