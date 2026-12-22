import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';

export function createApprovalTestMetrics(): AgentMetricsService {
    return {
        recordWorkflowOperational: () => undefined,
    } as unknown as AgentMetricsService;
}
