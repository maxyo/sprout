import type {McpToolContext} from '../mcp/contracts/mcp-tool.types';
import {MemoryAccessDeniedError} from './memory.contracts';
import type {MemoryAccessPolicy} from './memory-policy';

function hasTeam(context: McpToolContext): boolean {
    return Boolean(context.teamId?.trim());
}

export function assertMemoryReadable(
    context: McpToolContext,
    policy: MemoryAccessPolicy,
): void {
    if (hasTeam(context) && policy.read) return;
    throw new MemoryAccessDeniedError(
        hasTeam(context)
            ? 'This agent may not read long-term memory.'
            : 'Long-term memory requires a canonical team context.',
    );
}

export function isMemoryReadable(
    context: McpToolContext,
    policy: MemoryAccessPolicy,
): boolean {
    return hasTeam(context) && policy.read;
}

export function assertMemoryWritable(
    context: McpToolContext,
    policy: MemoryAccessPolicy,
): void {
    if (hasTeam(context) && policy.write) return;
    throw new MemoryAccessDeniedError(
        hasTeam(context)
            ? 'This agent may not write long-term memory.'
            : 'Long-term memory requires a canonical team context.',
    );
}

export function assertMemoryForgettable(
    context: McpToolContext,
    policy: MemoryAccessPolicy,
): void {
    if (hasTeam(context) && policy.forget) return;
    throw new MemoryAccessDeniedError(
        hasTeam(context)
            ? 'This agent may not forget long-term memory.'
            : 'Long-term memory requires a canonical team context.',
    );
}
