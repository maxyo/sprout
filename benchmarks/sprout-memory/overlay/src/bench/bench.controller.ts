import {
    Body,
    Controller,
    Get,
    HttpException,
    HttpStatus,
    Logger,
    Post,
    Query,
} from '@nestjs/common';
import {z} from 'zod';
import {
    BenchDrainRequestSchema,
    BenchChannelEventRequestSchema,
    BenchFaultsRequestSchema,
    BenchSeedRequestSchema,
    BenchSnapshotQuerySchema,
} from './bench-request-contracts';
import {
    benchFaultState,
    setBenchEmbeddingFault,
    setBenchMemoryDatabaseFault,
    type BenchFaultState,
} from './bench-fault-state';
import {BenchSeedService, type BenchSeedResponse} from './bench-seed.service';
import {BenchSnapshotService, type BenchSnapshotResponse} from './bench-snapshot.service';
import {BenchDrainService, type BenchDrainResponse} from './bench-drain.service';
import {
    BenchChannelEventService,
    type BenchChannelEventResponse,
} from './bench-channel-event.service';

/**
 * The five benchmark primitives.
 *
 * They exist ONLY in the derived `sprout:sprout-memory` image: this file is copied over
 * `src/` by `benchmarks/sprout-memory/Dockerfile` and by nothing else. They write and
 * read raw graph state and drive the formation timers by hand, so they must never be
 * added to production `src/` — and every one of them refuses a principal whose user id
 * and team id are not both `eval:`-prefixed, the same rule `EvalMemoryService` enforces.
 */
@Controller('bench')
export class BenchController {
    private readonly logger = new Logger(BenchController.name);

    constructor(
        private readonly seeds: BenchSeedService,
        private readonly snapshots: BenchSnapshotService,
        private readonly drains: BenchDrainService,
        private readonly channelEvents: BenchChannelEventService,
    ) {}

    @Post('memory/seed')
    async seed(@Body() body: unknown): Promise<BenchSeedResponse> {
        const request = parse(BenchSeedRequestSchema, body, 'bench memory seed');
        return this.run('memory seed', () => this.seeds.seed(request));
    }

    @Get('memory/snapshot')
    async snapshot(@Query() query: unknown): Promise<BenchSnapshotResponse> {
        const parsed = parse(BenchSnapshotQuerySchema, query, 'bench memory snapshot');
        const entities = parsed.entities
            ?.split(',')
            .map((entity) => entity.trim())
            .filter((entity) => entity.length > 0);
        return this.run('memory snapshot', () => this.snapshots.snapshot({
            principal: {userId: parsed.userId, teamId: parsed.teamId},
            ...(entities === undefined || entities.length === 0 ? {} : {entities}),
            ...(parsed.recordedAsOf === undefined ? {} : {recordedAsOf: parsed.recordedAsOf}),
        }));
    }

    @Post('formation/drain')
    async drain(@Body() body: unknown): Promise<BenchDrainResponse> {
        const request = parse(BenchDrainRequestSchema, body, 'bench formation drain');
        return this.run('formation drain', () => this.drains.drain(request));
    }

    @Post('faults')
    faults(@Body() body: unknown): BenchFaultState {
        const request = parse(BenchFaultsRequestSchema, body, 'bench faults');
        if (request.embedding !== undefined) {
            setBenchEmbeddingFault({
                mode: request.embedding.mode,
                failuresRemaining: request.embedding.failuresRemaining ?? null,
                latencyMs: request.embedding.latencyMs ?? 0,
            });
        }
        if (request.memoryDatabase !== undefined) {
            setBenchMemoryDatabaseFault({mode: request.memoryDatabase.mode});
        }
        return benchFaultState();
    }

    @Post('channel/event')
    async channelEvent(@Body() body: unknown): Promise<BenchChannelEventResponse> {
        const request = parse(BenchChannelEventRequestSchema, body, 'bench channel event');
        return this.run('channel event', () => this.channelEvents.publish(request));
    }

    private async run<T>(subject: string, action: () => Promise<T>): Promise<T> {
        try {
            return await action();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`bench ${subject} failed: ${message}`);
            throw new HttpException({message}, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
}

function parse<T extends z.ZodType>(schema: T, body: unknown, subject: string): z.infer<T> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
        throw new HttpException(
            {message: `invalid ${subject} request`, issues: parsed.error.issues},
            HttpStatus.BAD_REQUEST,
        );
    }
    return parsed.data as z.infer<T>;
}
