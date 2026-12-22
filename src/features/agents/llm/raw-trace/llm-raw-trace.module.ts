import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {DatabaseModule} from '../../../../platform/persistence/database.module';
import {LlmRawTraceEventEntity} from '../../../../platform/persistence/entities/llm-raw-trace-event.entity';
import {LlmRawTraceRepository} from '../../../../platform/persistence/repositories/llm-raw-trace.repository';
import {AuthModule} from '../../../identity/auth/auth.module';
import {LlmRawTraceEventService} from './llm-raw-trace.service';

@Module({
    imports: [
        DatabaseModule,
        AuthModule,
        TypeOrmModule.forFeature([LlmRawTraceEventEntity]),
    ],
    providers: [LlmRawTraceRepository, LlmRawTraceEventService],
    exports: [LlmRawTraceEventService],
})
export class LlmRawTraceModule {}
