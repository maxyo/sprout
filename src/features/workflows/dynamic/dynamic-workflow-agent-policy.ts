import type {WorkflowCatalogAgentConfig} from '../engine/agent-llm-resolution';

const HOST_ORCHESTRATOR_AGENT_NAMES: ReadonlySet<string> = new Set([
    'assistant',
    'workflow-master',
]);

export function isDynamicWorkflowAuthorableAgent(
    agent: Pick<WorkflowCatalogAgentConfig, 'name'>,
): boolean {
    return !HOST_ORCHESTRATOR_AGENT_NAMES.has(agent.name);
}
