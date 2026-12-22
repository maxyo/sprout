import {Module} from '@nestjs/common';
import {BenchController} from './bench.controller';
import {BenchChannelEventService} from './bench-channel-event.service';
import {BenchDrainService} from './bench-drain.service';
import {BenchSeedService} from './bench-seed.service';
import {BenchSnapshotService} from './bench-snapshot.service';

/**
 * Deliberately bare: no imports and no re-declared production providers.
 *
 * Everything the primitives need (MemoryGraphService, the formation coordinator and
 * worker, the retention service, the eval replay service, the TypeORM DataSource) is
 * pulled out of the already-built injector with `ModuleRef.get(..., {strict: false})`.
 * Two of those classes are not exported by their modules, and re-providing any of them
 * would stand up a second instance owning its own database handle, timers and job leases.
 */
@Module({
    controllers: [BenchController],
    providers: [
        BenchSeedService,
        BenchSnapshotService,
        BenchDrainService,
        BenchChannelEventService,
    ],
})
export class BenchModule {}
