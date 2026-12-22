import type {AgentMemoryPolicy} from '../agent-configs/schemas/agent-config.schema';

export type MemoryAccessPolicy = Readonly<{
    read: boolean;
    write: boolean;
    forget: boolean;
    /** Maximum importance an explicit write by this agent may persist. */
    maxImportance: number;
    /** Entity kinds the agent may touch; `null` means every declared entity. */
    entities: readonly string[] | null;
}>;

export const MISSING_MEMORY_POLICY: MemoryAccessPolicy = Object.freeze({
    read: false,
    write: false,
    forget: false,
    maxImportance: 0,
    entities: Object.freeze([]),
});

/**
 * Resolves capabilities for the current team's graph. `forget` defaults to
 * `write`: whoever may write memory may also retract it unless narrowed.
 */
export function resolveMemoryAccessPolicy(
    declared: AgentMemoryPolicy | undefined,
): MemoryAccessPolicy {
    if (declared === undefined) return MISSING_MEMORY_POLICY;
    return Object.freeze({
        read: declared.read,
        write: declared.write,
        forget: declared.forget ?? declared.write,
        maxImportance: declared.maxImportance,
        entities: declared.entities === undefined
            ? null
            : Object.freeze([...declared.entities].sort((left, right) => left.localeCompare(right))),
    });
}
