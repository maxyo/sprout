import {z} from 'zod';
import type {ToolEffect} from '@sprout/sdk';
import {WORKFLOW_COMMUNICATION_TOOL_NAMES} from '../contracts/workflow-communication-tools';

export const AgentToolModeSchema = z.enum(['full', 'read_only']);

export type AgentToolMode = z.infer<typeof AgentToolModeSchema>;

/**
 * Non-read tools that stay published in `read_only` mode: they ask the
 * launching user something, recall knowledge, talk inside the workflow, or hand
 * the task to another agent that is itself resolved in `read_only` mode. None of
 * them writes to a system the agent is reading.
 */
export const READ_ONLY_MODE_TOOL_NAMES: readonly string[] = Object.freeze([
    'ask_user',
    'ask_user_form',
    'memory_recall',
    'delegate_run',
    'list_agents',
    'list_subagent_runs',
    ...WORKFLOW_COMMUNICATION_TOOL_NAMES,
]);

const READ_ONLY_MODE_TOOLS = new Set<string>(READ_ONLY_MODE_TOOL_NAMES);

export type ToolModeCandidate = Readonly<{
    name: string;
    effect?: ToolEffect;
    annotations?: Readonly<{readOnlyHint?: boolean}>;
}>;

export function isReadOnlyModeTool(name: string): boolean {
    return READ_ONLY_MODE_TOOLS.has(name);
}

export function isToolAllowedInToolMode(
    tool: ToolModeCandidate,
    mode: AgentToolMode,
): boolean {
    if (mode === 'full') return true;
    if (isReadOnlyModeTool(tool.name)) return true;
    if (tool.effect !== undefined) return tool.effect === 'read';
    return tool.annotations?.readOnlyHint === true;
}
