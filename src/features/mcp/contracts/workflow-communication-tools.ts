export const WORKFLOW_COMMUNICATION_TOOL_NAMES = Object.freeze([
    'send_message',
    'read_messages',
    'wait_for_message',
] as const);

const WORKFLOW_COMMUNICATION_TOOLS = new Set<string>(
    WORKFLOW_COMMUNICATION_TOOL_NAMES,
);

export function isWorkflowCommunicationTool(name: string): boolean {
    return WORKFLOW_COMMUNICATION_TOOLS.has(name);
}
