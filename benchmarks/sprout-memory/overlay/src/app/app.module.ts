import {Module} from '@nestjs/common';
import {EventEmitterModule} from '@nestjs/event-emitter';
import {BenchModule} from '../bench/bench.module';
import {EvalModule} from '../eval/eval.module';
import {AppConfigModule} from '../platform/config/app-config.module';
import {RuntimeModule} from './runtime.module';

/**
 * Same module list as the eval overlay's `AppModule`, plus `BenchModule`. It shadows the
 * eval overlay copy because the bench overlay is copied over `src/` after it.
 */
@Module({
    imports: [
        AppConfigModule,
        EventEmitterModule.forRoot(),
        RuntimeModule,
        EvalModule,
        BenchModule,
    ],
})
export class AppModule {}
