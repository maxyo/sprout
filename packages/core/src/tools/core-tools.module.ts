import {Module} from '@nestjs/common';
import {CoreClassificationToolsModule} from './classification/classification-tools.module';
import {CoreTaskAnalysisToolsModule} from './task-analysis/task-analysis-tools.module';

@Module({
    imports: [CoreClassificationToolsModule, CoreTaskAnalysisToolsModule],
})
export class CoreToolsModule {}
