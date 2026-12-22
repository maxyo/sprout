import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {DatabaseModule} from './database.module';
import {ToolCallLogEntity} from './entities/tool-call-log.entity';
import {ToolCallLogRepository} from './repositories/tool-call-log.repository';
import {ToolCallLogService} from './tool-call-log.service';

@Module({
    imports: [DatabaseModule, TypeOrmModule.forFeature([ToolCallLogEntity])],
    providers: [ToolCallLogRepository, ToolCallLogService],
    exports: [ToolCallLogService],
})
export class ToolCallLogsModule {}
