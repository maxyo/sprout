import {defineContract, z} from '@sprout/sdk/package';
import {
    HashValueSchema,
    RevisionRefSchema,
    TaskKeySchema,
    TaskReferenceSchema,
    UuidSchema,
} from './core-contracts';
import {TaskRfc3339Schema} from './task-contract-shared';

export const SourceVersionTokenSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('content_hash'),
        value: HashValueSchema,
    }).strict(),
    z.object({
        kind: z.literal('revision'),
        revision: RevisionRefSchema,
    }).strict(),
]);

export const TaskSourceVersionGuardSchema = defineContract(
    'sprout://contracts/task-source-version-guard',
    z.object({
        id: UuidSchema,
        taskKey: TaskKeySchema,
        taskSnapshotHash: HashValueSchema,
        sourceReference: TaskReferenceSchema,
        expectedVersion: SourceVersionTokenSchema,
        sourceSnapshotHash: HashValueSchema,
        observedAt: TaskRfc3339Schema,
    }).strict(),
);
