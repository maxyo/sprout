import {Injectable, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {DataSource} from 'typeorm';
import {MemoryFormationCoordinatorService} from '../features/memory/formation/memory-formation-coordinator.service';
import {MemoryFormationConsolidationService} from '../features/memory/formation/memory-formation-consolidation.service';
import {MemoryFormationJobEntity} from '../features/memory/formation/memory-formation-job.entity';
import {MemoryFormationWorkerService} from '../features/memory/formation/memory-formation-worker.service';
import {MemoryRetentionService} from '../features/memory/retention/memory-retention.service';
import type {MemoryRetentionReport} from '../features/memory/retention/memory-retention.contracts';
import type {BenchDrainRequest} from './bench-request-contracts';

/**
 * On-demand replacement for the background timers, so a benchmark never waits on wall
 * clock. `now` is forwarded verbatim into the production entrypoints, which also lets a
 * technically deferred retry become due without faking a clock anywhere.
 *
 * The retention pass is reported exactly as the service returns it: with
 * `memory.retention.enabled=false` — the smoke-tier default, because a background sweep
 * would falsify the read-only `memory_unchanged` invariant — `tick()` answers
 * `skipped: 'disabled'`, which a caller must not read as "zero work needed".
 */

export type BenchDrainJobStatus = Readonly<{
    sourceRunId: number;
    status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed' | 'missing';
}>;

export type BenchDrainResponse = Readonly<{
    admission: Readonly<{reconciled: number}> | null;
    consolidation: Readonly<{queued: number; scanIterations: number}> | null;
    formation: Readonly<{
        claimed: number;
        completed: number;
        failed: number;
        iterations: number;
    }> | null;
    retention: Record<string, number> | null;
    jobs: readonly BenchDrainJobStatus[];
}>;

@Injectable()
export class BenchDrainService implements OnModuleInit {
    private coordinator: MemoryFormationCoordinatorService | null = null;
    private consolidation: MemoryFormationConsolidationService | null = null;
    private worker: MemoryFormationWorkerService | null = null;
    private retention: MemoryRetentionService | null = null;
    private dataSource: DataSource | null = null;

    constructor(private readonly moduleRef: ModuleRef) {}

    onModuleInit(): void {
        // Resolved out of the already-built injector: none of these classes is exported by
        // `MemoryModule`, and re-declaring them here would create a second worker and a
        // second retention timer competing for the same jobs.
        this.coordinator = this.moduleRef.get(MemoryFormationCoordinatorService, {strict: false});
        this.consolidation = this.moduleRef.get(
            MemoryFormationConsolidationService,
            {strict: false},
        );
        this.worker = this.moduleRef.get(MemoryFormationWorkerService, {strict: false});
        this.retention = this.moduleRef.get(MemoryRetentionService, {strict: false});
        this.dataSource = this.moduleRef.get(DataSource, {strict: false});
    }

    async drain(request: BenchDrainRequest): Promise<BenchDrainResponse> {
        const now = request.now === undefined ? new Date() : new Date(request.now);
        const passes = new Set(request.passes);
        const deadline = Date.now() + request.timeoutMs;

        let admission: Readonly<{reconciled: number}> | null = null;
        if (passes.has('admission')) {
            admission = {reconciled: await this.require(this.coordinator).reconcilePendingOnce(now)};
        }

        let consolidation: BenchDrainResponse['consolidation'] = null;
        if (passes.has('consolidation')) {
            let queued = 0;
            let scanIterations = 0;
            for (;;) {
                const count = await this.require(this.consolidation).enqueueInactiveOnce(now);
                queued += count;
                scanIterations += 1;
                if (count === 0) break;
                if (Date.now() >= deadline) {
                    throw new Error('Benchmark consolidation scan timed out before an empty page.');
                }
            }
            consolidation = {queued, scanIterations};
        }

        let formation: BenchDrainResponse['formation'] = null;
        if (passes.has('formation')) {
            const worker = this.require(this.worker);
            let claimed = 0;
            let completed = 0;
            let failed = 0;
            let iterations = 0;
            for (;;) {
                const result = await worker.pollOnce(now);
                iterations += 1;
                claimed += result.claimed;
                completed += result.completed;
                failed += result.failed;
                if (result.claimed === 0) break;
                if (Date.now() >= deadline) break;
            }
            formation = {claimed, completed, failed, iterations};
        }

        let retention: Record<string, number> | null = null;
        if (passes.has('retention')) {
            retention = retentionCounters(await this.require(this.retention).tick(now));
        }

        return {
            admission,
            consolidation,
            formation,
            retention,
            jobs: await this.jobs(request.sourceRunId),
        };
    }

    private async jobs(sourceRunId: number | undefined): Promise<readonly BenchDrainJobStatus[]> {
        const repository = this.require(this.dataSource).getRepository(MemoryFormationJobEntity);
        if (sourceRunId === undefined) {
            const rows = await repository.find({
                where: {jobKind: 'turn'},
                order: {sourceRunId: 'ASC'},
                take: 200,
            });
            return rows.map((row) => ({sourceRunId: row.sourceRunId, status: row.status}));
        }
        const row = await repository.findOne({where: {sourceRunId, jobKind: 'turn'}});
        return row === null
            ? [{sourceRunId, status: 'missing'}]
            : [{sourceRunId: row.sourceRunId, status: row.status}];
    }

    private require<T>(value: T | null): T {
        if (value === null) throw new Error('Bench drain is not initialized.');
        return value;
    }
}

/**
 * Flattens the retention report into a counter map: the benchmark asserts on totals, and
 * a flat map survives the addition of a retention pass without a schema change.
 */
function retentionCounters(report: MemoryRetentionReport): Record<string, number> {
    const counters: Record<string, number> = {
        ran: report.ran ? 1 : 0,
        durationMs: report.durationMs,
    };
    if (report.skipped !== null) counters[`skipped_${report.skipped}`] = 1;
    for (const pass of report.passes) {
        counters[`${pass.pass}_examined`] = pass.examined;
        counters[`${pass.pass}_invalidated`] = pass.invalidated;
        counters[`${pass.pass}_exhausted`] = pass.exhausted ? 1 : 0;
    }
    for (const [outcome, count] of Object.entries(report.contradictions)) {
        counters[`contradiction_${outcome}`] = count;
    }
    return counters;
}
