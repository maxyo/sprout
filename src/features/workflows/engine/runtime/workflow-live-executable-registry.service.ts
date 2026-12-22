import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {
    WorkflowEngineExecutableSnapshotSchema,
    type WorkflowEngineExecutableSnapshot,
} from '../workflow-engine-launch.service';

type PersistedExecutableSnapshotRecord = Pick<
    WorkflowRunEntity,
    'id' | 'executableSnapshotJson'
>;

@Injectable()
export class WorkflowLiveExecutableRegistryService {
    private static readonly snapshots = new Map<string, WorkflowEngineExecutableSnapshot>();
    private static readonly restores = new Map<
        string,
        Promise<WorkflowEngineExecutableSnapshot>
    >();

    set(runId: string, snapshot: WorkflowEngineExecutableSnapshot): void {
        WorkflowLiveExecutableRegistryService.set(runId, snapshot);
    }

    get(runId: string): WorkflowEngineExecutableSnapshot | null {
        return WorkflowLiveExecutableRegistryService.get(runId);
    }

    delete(runId: string): void {
        WorkflowLiveExecutableRegistryService.delete(runId);
    }

    static get(runId: string): WorkflowEngineExecutableSnapshot | null {
        return this.snapshots.get(runId) ?? null;
    }

    static set(runId: string, snapshot: WorkflowEngineExecutableSnapshot): void {
        this.snapshots.set(runId, snapshot);
    }

    static delete(runId: string): void {
        this.snapshots.delete(runId);
        this.restores.delete(runId);
    }

    async resolve(
        run: PersistedExecutableSnapshotRecord,
    ): Promise<WorkflowEngineExecutableSnapshot> {
        const live = WorkflowLiveExecutableRegistryService.get(run.id);
        if (live !== null) return live;

        const existing = WorkflowLiveExecutableRegistryService.restores.get(run.id);
        if (existing !== undefined) return existing;

        const restore = Promise.resolve(this.restorePersisted(run));
        WorkflowLiveExecutableRegistryService.restores.set(run.id, restore);
        try {
            return await restore;
        } finally {
            if (WorkflowLiveExecutableRegistryService.restores.get(run.id) === restore) {
                WorkflowLiveExecutableRegistryService.restores.delete(run.id);
            }
        }
    }

    async resolveParsed<T extends WorkflowEngineExecutableSnapshot>(
        run: PersistedExecutableSnapshotRecord,
        schema: z.ZodType<T>,
    ): Promise<T> {
        return schema.parse(await this.resolve(run));
    }

    private restorePersisted(
        run: PersistedExecutableSnapshotRecord,
    ): WorkflowEngineExecutableSnapshot {
        let raw: unknown;
        try {
            raw = JSON.parse(run.executableSnapshotJson) as unknown;
        } catch (error) {
            throw new Error(
                `Workflow executable snapshot "${run.id}" is invalid: ${errorMessage(error)}`,
            );
        }
        const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(raw);
        WorkflowLiveExecutableRegistryService.set(run.id, snapshot);
        return snapshot;
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
