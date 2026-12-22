import type {McpToolVisibility, ToolSurface} from '@sprout/sdk';
import type {McpToolDefinition} from '../contracts/mcp-tool.types';

export function toolSupportsSurface(
    tool: McpToolDefinition,
    surface: ToolSurface,
): boolean {
    const declarations = [
        tool.surfaces,
        tool.packageRuntime?.surfaces,
    ].filter((candidate): candidate is readonly ToolSurface[] => candidate !== undefined);
    if (declarations.length === 0) {
        return tool.packageRuntime === undefined;
    }
    return declarations.every((candidate) => candidate.includes(surface));
}

export function assertToolWorkflowVisibility(
    visibility: Pick<McpToolVisibility, 'allowedWorkflows'> | null | undefined,
    workflowName: string | undefined,
    toolId: string,
    errorFactory: (message: string) => Error = (message) => new TypeError(message),
): void {
    const allowedWorkflows = visibility?.allowedWorkflows;
    if (allowedWorkflows === undefined) return;
    if (allowedWorkflows.length === 0) {
        throw errorFactory(
            `Workflow Tool "${toolId}" declares an empty allowedWorkflows policy.`,
        );
    }
    if (workflowName === undefined) return;
    if (allowedWorkflows.includes(workflowName)) return;
    throw errorFactory(
        `Workflow Tool "${toolId}" is not visible to workflow "${workflowName}".`,
    );
}
