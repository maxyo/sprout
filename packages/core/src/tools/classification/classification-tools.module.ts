import {Module} from '@nestjs/common';
import {CoreClassificationToolService} from './classification-tool.service';

@Module({
    providers: [CoreClassificationToolService],
})
export class CoreClassificationToolsModule {}
