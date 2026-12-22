import {z} from 'zod';
import {EntityNameSchema} from '@sprout/sdk';
import type {AgentMemoryPolicy} from '../../agent-configs/schemas/agent-config.schema';

export const MemoryFormationPolicySnapshotSchema = z.strictObject({
    version: z.literal(1),
    enabled: z.boolean(),
    entities: z.array(EntityNameSchema)
        .refine((entities) => new Set(entities).size === entities.length, {
            message: 'Formation policy entity names must be unique.',
        })
        .refine((entities) => entities.every((entity, index) => (
            index === 0 || compareEntityNames(entities[index - 1], entity) < 0
        )), {
            message: 'Formation policy entity names must be sorted.',
        })
        .nullable(),
    maxImportance: z.number().min(0).max(1),
}).superRefine((snapshot, context) => {
    if (snapshot.enabled) return;
    if (snapshot.entities === null || snapshot.entities.length > 0) {
        context.addIssue({
            code: 'custom',
            path: ['entities'],
            message: 'A disabled formation policy cannot expose memory entities.',
        });
    }
    if (snapshot.maxImportance !== 0) {
        context.addIssue({
            code: 'custom',
            path: ['maxImportance'],
            message: 'A disabled formation policy cannot grant memory importance.',
        });
    }
});

export type MemoryFormationPolicySnapshot = z.infer<
    typeof MemoryFormationPolicySnapshotSchema
>;

const DISABLED_FORMATION_POLICY: MemoryFormationPolicySnapshot = Object.freeze({
    version: 1,
    enabled: false,
    entities: [],
    maxImportance: 0,
});

/** Automatic formation publishes into the source run's team graph. */
export function permitsAutomaticMemoryFormation(
    policy: AgentMemoryPolicy | undefined,
): policy is AgentMemoryPolicy {
    return policy?.formation === true && policy.write;
}

export function snapshotMemoryFormationPolicy(
    policy: AgentMemoryPolicy | undefined,
): MemoryFormationPolicySnapshot {
    if (!permitsAutomaticMemoryFormation(policy)) return DISABLED_FORMATION_POLICY;
    return MemoryFormationPolicySnapshotSchema.parse({
        version: 1,
        enabled: true,
        entities: policy.entities === undefined
            ? null
            : [...policy.entities].sort(compareEntityNames),
        maxImportance: policy.maxImportance,
    });
}

export function intersectMemoryFormationPolicies(
    snapshots: readonly MemoryFormationPolicySnapshot[],
): MemoryFormationPolicySnapshot {
    if (snapshots.length === 0 || snapshots.some((snapshot) => !snapshot.enabled)) {
        return DISABLED_FORMATION_POLICY;
    }
    let entities: ReadonlySet<string> | null = null;
    for (const snapshot of snapshots) {
        if (snapshot.entities === null) continue;
        const current = new Set<string>(snapshot.entities);
        entities = entities === null
            ? current
            : new Set<string>([...entities].filter((entity: string) => current.has(entity)));
    }
    if (entities !== null && entities.size === 0) return DISABLED_FORMATION_POLICY;
    return MemoryFormationPolicySnapshotSchema.parse({
        version: 1,
        enabled: true,
        entities: entities === null ? null : [...entities].sort(compareEntityNames),
        maxImportance: Math.min(...snapshots.map(({maxImportance}) => maxImportance)),
    });
}

function compareEntityNames(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}
