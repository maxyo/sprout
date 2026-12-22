import {Module} from '@nestjs/common';
import {EventEmitterModule} from '@nestjs/event-emitter';
import {AppConfigModule} from '../platform/config/app-config.module';
import {RuntimeModule} from './runtime.module';

@Module({
    imports: [
        AppConfigModule,
        EventEmitterModule.forRoot(),
        RuntimeModule,
    ],
})
export class AppModule {}
