import {Injectable, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {MemoryFormationConsolidationService} from '../features/memory/formation/memory-formation-consolidation.service';
import {MemoryFormationJobEntity} from '../features/memory/formation/memory-formation-job.entity';
import {MemoryFormationWorkerService} from '../features/memory/formation/memory-formation-worker.service';
import {MemoryFormationSourceTurnJobIdsSchema} from '../features/memory/formation/memory-formation.contracts';

const MAX_VISIBLE_CONSOLIDATION_JOBS = 200;
const ACTIVE_JOB_POLL_MS = 50;

export const EvalFormationDrainRequestSchema = z.object({
    teamId: z.string().trim().min(1).max(256)
        .regex(/^eval(?::|$)/u, 'eval formation drain is restricted to eval teams'),
    passes: z.array(z.enum(['consolidation', 'formation'])).min(1).max(2)
        .refine((passes) => new Set(passes).size === passes.length, 'passes must be unique'),
    now: z.iso.datetime({offset: true}),
    timeoutMs: z.number().int().positive().max(3_600_000).default(300_000),
}).strict();

export type EvalFormationDrainRequest = z.infer<typeof EvalFormationDrainRequestSchema>;

export type EvalFormationDrainJob = Readonly<{
    jobId: string;
    sourceRunId: number;
    conversationKey: string;
    sourceTurnJobIds: readonly string[];
    status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed';
    consolidationModel: string;
    reconcileModel: string;
    sourceModel: string;
    attempts: number;
    publishedEntryCount: number | null;
    errorCode: string | null;
    createdAt: string;
    finishedAt: string | null;
}>;

export type EvalFormationDrainResponse = Readonly<{
    now: string;
    consolidation: Readonly<{
        queued: number;
        scanIterations: number;
    }> | null;
    formation: Readonly<{
        claimed: number;
        completed: number;
        failed: number;
        iterations: number;
    }> | null;
    jobs: readonly EvalFormationDrainJob[];
    jobsTruncated: boolean;
}>;

@Injectable()
export class EvalFormationDrainService implements OnModuleInit {
    private consolidation: MemoryFormationConsolidationService | null = null;
    private worker: MemoryFormationWorkerService | null = null;
    private dataSource: DataSource | null = null;

    constructor(private readonly moduleRef: ModuleRef) {}

    onModuleInit(): void {
        this.consolidation = this.moduleRef.get(
            MemoryFormationConsolidationService,
            {strict: false},
        );
        this.worker = this.moduleRef.get(MemoryFormationWorkerService, {strict: false});
        this.dataSource = this.moduleRef.get(DataSource, {strict: false});
    }

    async drain(request: EvalFormationDrainRequest): Promise<EvalFormationDrainResponse> {
        const parsed = EvalFormationDrainRequestSchema.parse(request);
        const now = new Date(parsed.now);
        const passes = new Set(parsed.passes);
        const deadline = Date.now() + parsed.timeoutMs;

        let consolidation: EvalFormationDrainResponse['consolidation'] = null;
        if (passes.has('consolidation')) {
            let queued = 0;
            let scanIterations = 0;
            for (;;) {
                const count = await this.require(this.consolidation).enqueueInactiveOnce(now);
                queued += count;
                scanIterations += 1;
                if (count === 0) break;
                if (Date.now() >= deadline) {
                    throw new Error('Eval consolidation scan timed out before reaching an empty page.');
                }
            }
            consolidation = {queued, scanIterations};
        }

        let formation: EvalFormationDrainResponse['formation'] = null;
        if (passes.has('formation')) {
            let claimed = 0;
            let completed = 0;
            let failed = 0;
            let iterations = 0;
            for (;;) {
                const result = await this.require(this.worker).pollOnce(now);
                claimed += result.claimed;
                completed += result.completed;
                failed += result.failed;
                iterations += 1;
                if (result.claimed > 0) {
                    if (Date.now() >= deadline) {
                        throw new Error('Eval formation drain timed out with claimed jobs remaining.');
                    }
                    continue;
                }
                if (!await this.hasRunningJob(parsed.teamId)) break;
                if (Date.now() >= deadline) {
                    throw new Error('Eval formation drain timed out with a running job.');
                }
                await waitForActiveJob();
            }
            formation = {claimed, completed, failed, iterations};
        }

        const visible = await this.consolidationJobs(parsed.teamId);
        return {
            now: now.toISOString(),
            consolidation,
            formation,
            jobs: visible.slice(0, MAX_VISIBLE_CONSOLIDATION_JOBS),
            jobsTruncated: visible.length > MAX_VISIBLE_CONSOLIDATION_JOBS,
        };
    }

    private async hasRunningJob(teamId: string): Promise<boolean> {
        return this.require(this.dataSource).getRepository(MemoryFormationJobEntity).exists({
            where: {teamId, jobKind: 'consolidation', status: 'running'},
        });
    }

    private async consolidationJobs(teamId: string): Promise<EvalFormationDrainJob[]> {
        const rows = await this.require(this.dataSource).getRepository(MemoryFormationJobEntity).find({
            where: {teamId, jobKind: 'consolidation'},
            order: {createdAt: 'ASC', id: 'ASC'},
            take: MAX_VISIBLE_CONSOLIDATION_JOBS + 1,
        });
        return rows.map((row) => {
            if (row.conversationKey === null) {
                throw new Error(`Consolidation job ${row.id} has no conversation key.`);
            }
            return {
                jobId: row.id,
                sourceRunId: row.sourceRunId,
                conversationKey: row.conversationKey,
                sourceTurnJobIds: MemoryFormationSourceTurnJobIdsSchema.parse(
                    JSON.parse(row.sourceTurnJobIdsJson) as unknown,
                ),
                status: row.status,
                consolidationModel: row.extractionModel,
                reconcileModel: row.reconcileModel,
                sourceModel: row.sourceModel,
                attempts: row.attempts,
                publishedEntryCount: row.publishedEntryCount,
                errorCode: row.errorCode,
                createdAt: new Date(row.createdAt).toISOString(),
                finishedAt: row.finishedAt === null
                    ? null
                    : new Date(row.finishedAt).toISOString(),
            };
        });
    }

    private require<T>(value: T | null): T {
        if (value === null) throw new Error('Eval formation drain is not initialized.');
        return value;
    }
}

function waitForActiveJob(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ACTIVE_JOB_POLL_MS));
}
