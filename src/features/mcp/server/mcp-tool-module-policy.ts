import type {McpToolDefinition, ToolApproval} from '../contracts/mcp-tool.types';
import type {
    ModuleAccessDecision,
    ModuleAccessRequest,
    TeamModulePolicyService,
} from '../../modules';
import type {ToolApprovalOverride} from './mcp-tool-dispatch';

type ModulePolicyChecker = Pick<TeamModulePolicyService, 'checkAccess'>;

export function evaluateToolModuleAccess(input: {
    tool: McpToolDefinition;
    modules: ModulePolicyChecker;
    teamId: string | null;
    approvalOverride?: ToolApprovalOverride;
    skipToolApproval?: boolean;
}): ModuleAccessDecision {
    if (!input.tool.module) return {ok: true};
    return input.modules.checkAccess(toolModuleAccessRequest(input));
}

export function toolModuleAccessRequest(input: {
    tool: McpToolDefinition;
    teamId: string | null;
    approvalOverride?: ToolApprovalOverride;
    skipToolApproval?: boolean;
}): ModuleAccessRequest {
    if (!input.tool.module) {
        throw new Error(`Tool "${input.tool.name}" does not declare a module policy reference.`);
    }
    return {
        ...input.tool.module,
        ...(input.teamId ? {teamId: input.teamId} : {}),
        approval: {
            bypass: approvalBypassTargetsDeclaredApproval({
                skipToolApproval: input.skipToolApproval ?? false,
                approvalOverride: input.approvalOverride,
                toolApproval: input.tool.approval,
                toolApprovalFloor: input.tool.approvalFloor,
            }),
        },
    };
}

function approvalBypassTargetsDeclaredApproval(input: {
    skipToolApproval: boolean;
    approvalOverride: ToolApprovalOverride | undefined;
    toolApproval: ToolApproval | undefined;
    toolApprovalFloor: McpToolDefinition['approvalFloor'];
}): boolean {
    const hasFloor = input.toolApprovalFloor !== undefined
        && input.toolApprovalFloor !== 'none';
    if (input.skipToolApproval) {
        return hasFloor
            || input.toolApproval !== undefined
            || (input.approvalOverride !== undefined && input.approvalOverride !== 'none');
    }
    if (input.approvalOverride === undefined) return false;
    if (input.approvalOverride === 'none') {
        return hasFloor || input.toolApproval !== undefined;
    }
    if (input.approvalOverride === 'critical') return false;
    return input.toolApproval === 'critical'
        || typeof input.toolApproval === 'function';
}
