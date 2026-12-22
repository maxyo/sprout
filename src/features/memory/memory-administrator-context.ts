import {AsyncLocalStorage} from 'node:async_hooks';
import {z} from 'zod';
import type {McpToolContext} from '../mcp/contracts/mcp-tool.types';

const AdministratorMemoryContextSchema = z.strictObject({
    actorUserId: z.string().min(1), teamId: z.string().min(1), auditId: z.uuid(),
    expectedVersion: z.number().int().positive().optional(),
});
export type AdministratorMemoryContext = z.infer<typeof AdministratorMemoryContextSchema>;
const authority = new AsyncLocalStorage<AdministratorMemoryContext>();

export function withAdministratorMemoryContext<T>(input: AdministratorMemoryContext, operation: () => Promise<T>): Promise<T> {
    return authority.run(AdministratorMemoryContextSchema.parse(input), operation);
}

export function administratorMemoryContext(context?: McpToolContext): AdministratorMemoryContext | undefined {
    const current = authority.getStore();
    if (context !== undefined && current !== undefined
        && (context.userId !== current.actorUserId || context.teamId !== current.teamId)) return undefined;
    return current;
}

export function isExplicitMemorySourceKind(value: unknown): boolean {
    return value === 'agent_explicit' || value === 'human_explicit';
}
