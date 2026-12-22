import {Injectable, Logger, OnModuleDestroy, OnModuleInit} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {StorageService} from '../features/storages/storage.service';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';

const RETENTION_TTL_MS = 2 * 60 * 60 * 1_000;
const EXPIRATION_SWEEP_MS = 60_000;
const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const;

type CleanupResult = Awaited<ReturnType<StorageService['cleanupWorkflowStorages']>>;
type Cleanup = (workflowRunId: string) => Promise<CleanupResult>;

/**
 * Eval workflows are checked after their terminal envelope is observed. The
 * production storage listener normally removes workflow-owned storage at that
 * point, so an eval-only registration holds those cleanups until the runner has
 * finished its checks (including a repository judge).
 */
@Injectable()
export class EvalWorkflowStorageRetentionService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(EvalWorkflowStorageRetentionService.name);
    private readonly retainedUsers = new Map<string, {rootRunId: string; expiresAt: number}>();
    private originalCleanup: Cleanup | null = null;
    private expirationTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly storages: StorageService,
        @InjectRepository(WorkflowRunEntity)
        private readonly workflowRuns: Repository<WorkflowRunEntity>,
    ) {}

    onModuleInit(): void {
        if (this.originalCleanup !== null) return;
        const original = this.storages.cleanupWorkflowStorages.bind(this.storages);
        this.originalCleanup = original;
        this.storages.cleanupWorkflowStorages = async (workflowRunId: string) => {
            if (await this.shouldRetain(workflowRunId)) {
                return {requested: 0, deleted: 0, pending: 0};
            }
            return original(workflowRunId);
        };
        this.expirationTimer = setInterval(() => {
            void this.expire().catch((error: unknown) => {
                this.logger.warn(`Eval workflow storage retention sweep failed: ${errorMessage(error)}`);
            });
        }, EXPIRATION_SWEEP_MS);
        this.expirationTimer.unref();
    }

    async onModuleDestroy(): Promise<void> {
        if (this.expirationTimer !== null) clearInterval(this.expirationTimer);
        const registrations = [...this.retainedUsers.entries()];
        this.retainedUsers.clear();
        for (const [userId, registration] of registrations) {
            await this.flush(registration.rootRunId, userId).catch((error: unknown) => {
                this.logger.warn(`Eval workflow storage cleanup failed during shutdown: ${errorMessage(error)}`);
            });
        }
    }

    register(userId: string, rootRunId: string): void {
        if (!userId.startsWith('eval:')) {
            throw new Error('Eval workflow storage retention requires an eval user.');
        }
        this.retainedUsers.set(userId, {
            rootRunId,
            expiresAt: Date.now() + RETENTION_TTL_MS,
        });
    }

    async release(userId: string, rootRunId: string): Promise<void> {
        const registration = this.retainedUsers.get(userId);
        if (registration === undefined || registration.rootRunId !== rootRunId) return;
        this.retainedUsers.delete(userId);
        await this.flush(rootRunId, userId);
    }

    private async shouldRetain(workflowRunId: string): Promise<boolean> {
        await this.expire();
        if (this.retainedUsers.size === 0) return false;
        const run = await this.workflowRuns.findOne({
            where: {id: workflowRunId},
            select: {id: true, ownerUserId: true, createdByUserId: true},
        });
        if (!run) return false;
        const retained = [...this.retainedUsers.keys()].some((userId) =>
            run.ownerUserId === userId || run.createdByUserId === userId,
        );
        return retained;
    }

    private async flush(rootRunId: string, userId: string): Promise<void> {
        const cleanup = this.originalCleanup;
        if (cleanup === null) return;
        const runs = await this.workflowRuns.find({
            where: [
                ...TERMINAL_STATUSES.flatMap((status) => [
                    {id: rootRunId, ownerUserId: userId, status},
                    {id: rootRunId, createdByUserId: userId, status},
                    {ownerUserId: userId, status},
                    {createdByUserId: userId, status},
                ]),
            ],
            select: {id: true},
        });
        const runIds = new Set(runs.map((run) => run.id));
        for (const runId of runIds) {
            try {
                await cleanup(runId);
            } catch (error: unknown) {
                this.logger.warn(`Eval workflow storage cleanup failed run=${runId}: ${errorMessage(error)}`);
            }
        }
    }

    private async expire(): Promise<void> {
        const now = Date.now();
        const expired = [...this.retainedUsers.entries()]
            .filter(([, registration]) => registration.expiresAt <= now);
        for (const [userId, registration] of expired) {
            this.retainedUsers.delete(userId);
            await this.flush(registration.rootRunId, userId);
        }
    }

}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
