import {Inject, Injectable, Logger} from '@nestjs/common';
import type {LlmCredentialSource, RunTokenUsage} from '../../shared/contracts/app.types';
import {
    METRICS_SINK,
    type MetricMeasurementEvent,
    type MetricOperationEvent,
    type MetricsSink,
} from './metrics-sink';
import {WorkflowNameProjector, type WorkflowNameProjectionResult} from './workflow-name-projector';

const LLM_REQUEST_OPERATION = 'llm.request';
const LLM_TOKENS_GAUGE = 'llm.tokens';
const LLM_TOKEN_COVERAGE_OPERATION = 'llm.token_usage_coverage';
const TOOL_CALL_OPERATION = 'tool.call';
const WORKFLOW_RUN_OPERATION = 'workflow.run';
const WORKFLOW_STEP_OPERATION = 'workflow.step';
const TRIGGER_DISPATCH_OPERATION = 'trigger.dispatch';
const SCHEDULE_RUN_OPERATION = 'schedule.run';
const CHANNEL_DELIVERY_OPERATION = 'channel.delivery';
const DB_ERROR_OPERATION = 'db.error';
const WORKER_ERROR_OPERATION = 'worker.error';
const UNKNOWN_LABEL = 'unknown';
const NONE_LABEL = 'none';
const UNASSIGNED_TEAM_LABEL = 'unassigned';
const MAX_LABEL_LENGTH = 128;

type LlmRequestStatus = 'success' | 'failure';
type ToolCallStatus = 'success' | 'failure' | 'denied' | 'commented' | 'unavailable';
type TokenType = 'input' | 'cached_input' | 'output';
type RuntimeMetricStatus = 'success' | 'failure' | 'skipped' | 'running' | 'waiting' | 'cancelled' | 'recovery_required';
type RuntimeErrorArea = 'db' | 'worker';

export type LlmMetricContext = {
    agentName: string;
    provider?: string | null;
    teamId?: string | null;
    slackTeamId?: string | null;
    scopeSource?: string | null;
    credentialSource?: LlmCredentialSource | null;
    model?: string | null;
    mode?: string | null;
};

export type LlmRequestMetric = LlmMetricContext & {
    status: LlmRequestStatus;
    errorType?: string | null;
};

export type LlmTokenUsageMetric = LlmMetricContext & {
    tokenUsage: RunTokenUsage | null;
};

export type ToolCallMetric = {
    agentName: string;
    toolName: string;
    status: ToolCallStatus;
    teamId?: string | null;
    slackTeamId?: string | null;
    errorType?: string | null;
};

export type WorkflowRunMetric = {
    workflowName?: string | null;
    workflowSource?: string | null;
    status: RuntimeMetricStatus;
    errorType?: string | null;
};

export type WorkflowStepMetric = {
    workflowName?: string | null;
    workflowSource?: string | null;
    stepType?: string | null;
    status: RuntimeMetricStatus;
    errorType?: string | null;
};

export type TriggerDispatchMetric = {
    provider?: string | null;
    type?: string | null;
    status: string;
    errorType?: string | null;
};

export type ScheduleRunMetric = {
    scheduleKind?: string | null;
    status: RuntimeMetricStatus;
    errorType?: string | null;
};

export type ChannelDeliveryMetric = {
    channel?: string | null;
    deliveryType?: string | null;
    status: RuntimeMetricStatus;
    errorType?: string | null;
};

export type RuntimeErrorMetric = {
    area: RuntimeErrorArea;
    errorType?: string | null;
};

export interface AgentMetricsRecorder {
    recordLlmRequest(metric: LlmRequestMetric): void;
    recordLlmTokenUsage(metric: LlmTokenUsageMetric): void;
    recordToolCall(metric: ToolCallMetric): void;
    recordWorkflowRun(metric: WorkflowRunMetric): void;
    recordWorkflowStep(metric: WorkflowStepMetric): void;
    recordTriggerDispatch(metric: TriggerDispatchMetric): void;
    recordScheduleRun(metric: ScheduleRunMetric): void;
    recordChannelDelivery(metric: ChannelDeliveryMetric): void;
    recordRuntimeError(metric: RuntimeErrorMetric): void;
}

@Injectable()
export class AgentMetricsService implements AgentMetricsRecorder {
    private readonly logger = new Logger(AgentMetricsService.name);
    private workflowNames = new WorkflowNameProjector([], 128);
    private overflowWarningEmitted = false;

    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    configureWorkflowNames(
        activeWorkflowNames: readonly string[],
        limit: number,
    ): void {
        this.workflowNames = new WorkflowNameProjector(activeWorkflowNames, limit);
        this.overflowWarningEmitted = false;
    }

    recordWorkflowOperational(
        name: string,
        workflowName: string | null | undefined,
        attributes: Record<string, string>,
        value = 1,
        options: {workflowSource?: string | null} = {},
    ): void {
        const projected = this.workflowNames.project({workflowName, source: options.workflowSource});
        this.recordWorkflowProjection(projected);
        this.recordMeasurement({
            name,
            value,
            attributes: {
                workflow_name: projected.workflowName,
                ...sanitizeWorkflowOperationalAttributes(name, attributes),
            },
        });
    }

    recordLlmRequest(metric: LlmRequestMetric): void {
        this.recordOperation({
            name: LLM_REQUEST_OPERATION,
            status: metric.status,
            outcome: metric.status,
            attributes: {
                ...llmTags(metric),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordLlmTokenUsage(metric: LlmTokenUsageMetric): void {
        const status = tokenCoverageStatus(metric.tokenUsage);
        const commonAttributes = llmTags(metric);
        this.recordOperation({
            name: LLM_TOKEN_COVERAGE_OPERATION,
            status,
            outcome: 'success',
            attributes: {
                ...commonAttributes,
                'cached.usage.status': metric.tokenUsage?.cachedInputStatus
                    ?? (metric.tokenUsage?.cachedInputTokens == null ? 'unavailable' : metric.tokenUsage.cachedInputTokens === 0 ? 'zero' : 'actual'),
                'error.type': NONE_LABEL,
            },
        });
        const values: Array<{type: TokenType; value: number | null}> = [
            {type: 'input', value: metric.tokenUsage?.inputTokens ?? null},
            {type: 'cached_input', value: metric.tokenUsage?.cachedInputTokens ?? null},
            {type: 'output', value: metric.tokenUsage?.outputTokens ?? null},
        ];
        for (const item of values) {
            if (!isPositiveFiniteNumber(item.value)) continue;
            this.recordMeasurement({
                name: LLM_TOKENS_GAUGE,
                value: item.value,
                attributes: {
                    ...commonAttributes,
                    'token.type': item.type,
                    'result.status': 'success',
                    'error.type': NONE_LABEL,
                },
            });
        }
    }

    recordToolCall(metric: ToolCallMetric): void {
        this.recordOperation({
            name: TOOL_CALL_OPERATION,
            status: metric.status,
            outcome: metric.status === 'failure' || metric.status === 'unavailable' ? 'failure' : 'success',
            attributes: {
                'agent.name': normalizeLabel(metric.agentName),
                'team.id': normalizeLabel(metric.teamId, UNASSIGNED_TEAM_LABEL),
                'slack.team.id': normalizeLabel(metric.slackTeamId),
                provider: UNKNOWN_LABEL,
                'scope.source': 'mcp',
                'credential.source': UNKNOWN_LABEL,
                'tool.name': normalizeLabel(metric.toolName),
                'token.type': UNKNOWN_LABEL,
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordWorkflowRun(metric: WorkflowRunMetric): void {
        const projected = this.workflowNames.project({workflowName: metric.workflowName, source: metric.workflowSource});
        this.recordWorkflowProjection(projected);
        this.recordOperation({
            name: WORKFLOW_RUN_OPERATION,
            status: metric.status,
            outcome: metricOutcome(metric.status),
            attributes: {
                ...runtimeDefaultTags(),
                workflow_name: projected.workflowName,
                'workflow.name': projected.workflowName,
                'workflow.source': normalizeLabel(metric.workflowSource),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordWorkflowStep(metric: WorkflowStepMetric): void {
        const projected = this.workflowNames.project({workflowName: metric.workflowName, source: metric.workflowSource});
        this.recordWorkflowProjection(projected);
        this.recordOperation({
            name: WORKFLOW_STEP_OPERATION,
            status: metric.status,
            outcome: metricOutcome(metric.status),
            attributes: {
                ...runtimeDefaultTags(),
                workflow_name: projected.workflowName,
                'workflow.name': projected.workflowName,
                'workflow.step.type': normalizeLabel(metric.stepType),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordTriggerDispatch(metric: TriggerDispatchMetric): void {
        const status = metric.status === 'failed' ? 'failure' : 'success';
        this.recordOperation({
            name: TRIGGER_DISPATCH_OPERATION,
            status,
            outcome: status,
            attributes: {
                ...runtimeDefaultTags(),
                'trigger.provider': normalizeLabel(metric.provider),
                'trigger.type': normalizeLabel(metric.type),
                'trigger.status': normalizeLabel(metric.status),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordScheduleRun(metric: ScheduleRunMetric): void {
        this.recordOperation({
            name: SCHEDULE_RUN_OPERATION,
            status: metric.status,
            outcome: metricOutcome(metric.status),
            attributes: {
                ...runtimeDefaultTags(),
                'schedule.kind': normalizeLabel(metric.scheduleKind),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordChannelDelivery(metric: ChannelDeliveryMetric): void {
        this.recordOperation({
            name: CHANNEL_DELIVERY_OPERATION,
            status: metric.status,
            outcome: metricOutcome(metric.status),
            attributes: {
                ...runtimeDefaultTags(),
                'channel.kind': normalizeLabel(metric.channel),
                'delivery.type': normalizeLabel(metric.deliveryType),
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    recordRuntimeError(metric: RuntimeErrorMetric): void {
        this.recordOperation({
            name: metric.area === 'db' ? DB_ERROR_OPERATION : WORKER_ERROR_OPERATION,
            status: 'failure',
            outcome: 'failure',
            attributes: {
                ...runtimeDefaultTags(),
                'runtime.area': metric.area,
                'error.type': normalizeLabel(metric.errorType, NONE_LABEL),
            },
        });
    }

    private recordOperation(event: MetricOperationEvent): void {
        this.sink.recordOperation(event);
    }

    private recordMeasurement(event: MetricMeasurementEvent): void {
        this.sink.recordMeasurement(event);
    }

    private recordWorkflowProjection(projected: WorkflowNameProjectionResult): void {
        this.recordMeasurement({
            name: 'workflow_metric_name_projection_total',
            value: 1,
            attributes: {projection: projected.projection},
        });
        if (projected.projection !== 'overflow' || this.overflowWarningEmitted) return;
        this.overflowWarningEmitted = true;
        this.logger.warn('Workflow metric name projection overflow detected; inspect workflow_metric_name_projection_total and increase metrics.workflowNameLabelLimit if appropriate.');
    }
}

function metricOutcome(status: RuntimeMetricStatus): 'success' | 'failure' {
    return status === 'success' || status === 'running' || status === 'waiting' ? 'success' : 'failure';
}

function llmTags(metric: LlmMetricContext): Record<string, string> {
    return {
        'agent.name': normalizeLabel(metric.agentName),
        'team.id': normalizeLabel(metric.teamId, UNASSIGNED_TEAM_LABEL),
        'slack.team.id': normalizeLabel(metric.slackTeamId),
        provider: normalizeLabel(metric.provider),
        model: normalizeLabel(metric.model),
        mode: normalizeLabel(metric.mode),
        'cached.usage.status': UNKNOWN_LABEL,
        'scope.source': normalizeLabel(metric.scopeSource),
        'credential.source': normalizeLabel(metric.credentialSource),
        'tool.name': UNKNOWN_LABEL,
        'token.type': UNKNOWN_LABEL,
    };
}

function runtimeDefaultTags(): Record<string, string> {
    return {
        'agent.name': UNKNOWN_LABEL,
        'team.id': UNASSIGNED_TEAM_LABEL,
        'slack.team.id': UNKNOWN_LABEL,
        provider: UNKNOWN_LABEL,
        model: UNKNOWN_LABEL,
        mode: UNKNOWN_LABEL,
        'cached.usage.status': UNKNOWN_LABEL,
        'scope.source': UNKNOWN_LABEL,
        'credential.source': UNKNOWN_LABEL,
        'tool.name': UNKNOWN_LABEL,
        'token.type': UNKNOWN_LABEL,
        'workflow.name': UNKNOWN_LABEL,
        'workflow.source': UNKNOWN_LABEL,
        'workflow.step.type': UNKNOWN_LABEL,
        'trigger.provider': UNKNOWN_LABEL,
        'trigger.type': UNKNOWN_LABEL,
        'trigger.status': UNKNOWN_LABEL,
        'schedule.kind': UNKNOWN_LABEL,
        'channel.kind': UNKNOWN_LABEL,
        'delivery.type': UNKNOWN_LABEL,
        'runtime.area': UNKNOWN_LABEL,
    };
}

function normalizeLabel(value: string | null | undefined, fallback = UNKNOWN_LABEL): string {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    return trimmed.length > MAX_LABEL_LENGTH ? trimmed.slice(0, MAX_LABEL_LENGTH) : trimmed;
}

function isPositiveFiniteNumber(value: number | null): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function tokenCoverageStatus(tokenUsage: RunTokenUsage | null): 'success' | 'partial' | 'unavailable' {
    if (tokenUsage === null) return 'unavailable';
    return tokenUsage.inputTokens === null || tokenUsage.outputTokens === null ? 'partial' : 'success';
}

const WORKFLOW_OPERATIONAL_LABEL_VALUES: Readonly<Partial<Record<string, Readonly<Record<string, ReadonlySet<string>>>>>> = {
    'workflow.recovery.incident': {problem_type: new Set(['workflow_contract', 'workflow_assertion', 'workflow_budget', 'workflow_timeout', 'provider_transient', 'provider_quota', 'external_dependency_transient', 'external_dependency_terminal', 'runtime_interruption', 'runtime_resource_limit', 'input_invalid_or_missing', 'credentials_or_permission', 'approval_required', 'user_cancelled', 'unsafe_side_effect', 'unknown'])},
    'workflow.recovery.attempt': {
        strategy: new Set(['retry_original', 'complete_failed_step', 'replace_tail']),
        outcome: new Set(['running', 'completed', 'failed', 'denied', 'skipped', 'recovery_required']),
    },
    'workflow.recovery.duration': {outcome: new Set(['completed', 'failed', 'denied', 'recovery_required'])},
    'workflow.recovery.budget_exhaustion': {dimension: new Set(['pricing', 'calendar_age', 'tokens_cost_or_turns', 'tokens', 'cost', 'llm_turns', 'actions', 'agent_calls', 'active_wall_clock', 'settlement_overshoot', 'provider_usage_exceeded_reservation', 'period_quota', 'unknown'])},
    'workflow.llm.tokens': {
        execution_phase: new Set(['source', 'recovery_supervisor', 'recovery_replay', 'recovery_continuation', 'recovery_verification']),
        type: new Set(['input', 'cached_input', 'output']),
    },
    'workflow.llm.cost': {
        execution_phase: new Set(['source', 'recovery_supervisor', 'recovery_replay', 'recovery_continuation', 'recovery_verification']),
        pricing_status: new Set(['priced', 'unpriced', 'charged_unknown', 'unknown']),
    },
    'workflow.tool.call': {
        execution_phase: new Set(['source', 'recovery_supervisor', 'recovery_replay', 'recovery_continuation', 'recovery_verification']),
        status: new Set(['success', 'failure', 'denied', 'commented', 'unavailable']),
        risk: new Set(['read_only', 'idempotent', 'mutating', 'unknown']),
    },
    'approval.request': {
        origin: new Set(['workflow', 'agent', 'delegate', 'mcp', 'schedule', 'trigger']),
        status: new Set(['active', 'approved_policy', 'approved', 'denied', 'commented', 'expired']),
        level: new Set(['normal', 'critical', 'none']),
    },
    'approval.wait.duration': {
        origin: new Set(['workflow', 'agent', 'delegate', 'mcp', 'schedule', 'trigger']),
        outcome: new Set(['approve', 'reject', 'comment', 'cancel', 'approved', 'denied', 'commented', 'expired']),
    },
    'approval.grant.consumption': {
        origin: new Set(['workflow', 'agent', 'delegate', 'mcp', 'schedule', 'trigger']),
        outcome: new Set(['consumed', 'duplicate', 'mismatch', 'unavailable', 'expired', 'already_consumed', 'not_found']),
    },
    'workflow.run.completion': {completion_mode: new Set(['original', 'recovered_resumed', 'recovered_replaced_tail'])},
    'workflow.learning.analysis': {outcome: learningOutcomes()},
    'workflow.learning.improvement_request': {outcome: learningOutcomes()},
    'workflow.learning.improvement': {outcome: learningOutcomes()},
};

function learningOutcomes(): ReadonlySet<string> {
    return new Set([
        'scheduled', 'skipped', 'created', 'deduplicated', 'cooldown', 'not_eligible', 'recurrence',
        'pending_approval', 'approved', 'resumed', 'rejected', 'expired', 'blocked', 'in_progress',
        'completed', 'failed', 'cancelled', 'noop',
    ]);
}

function sanitizeWorkflowOperationalAttributes(name: string, attributes: Record<string, string>): Record<string, string> {
    const allowed = WORKFLOW_OPERATIONAL_LABEL_VALUES[name];
    if (!allowed) return {};
    return Object.fromEntries(Object.entries(allowed).map(([label, values]) => {
        const candidate = attributes[label];
        if (typeof candidate !== 'string' || !values.has(candidate)) return [label, 'other'];
        return [label, candidate];
    }));
}
