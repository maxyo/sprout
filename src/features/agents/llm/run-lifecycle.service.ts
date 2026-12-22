import {Injectable, Logger, Optional} from '@nestjs/common';
import {
    RunRepository,
    type WorkflowTraceUsageAggregateRow,
} from '../../../platform/persistence/repositories/run.repository';
import type {
    LlmCredentialSource,
    RunMode,
    RunScopeSource,
    RunTokenUsage,
} from '../../../shared/contracts/app.types';
import {AppConfig} from '../../../platform/config/app.config';
import type {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {toErrorMessage} from '../../../shared/utils/error-format';
import {ApiTokenCostAttributionSchema, type ApiTokenCostAttribution} from './internal/api-token-pricing';
import type {LlmInstructionBundle} from './internal/llm-instructions';
import {
    buildRunPromptMetadata,
    parseRunPromptMetadata,
    type RunPromptMetadataV1,
} from './run-prompt-metadata';
import {createAuditErrorMetadata} from '../../../platform/persistence/audit-error-metadata';
import {ApiTokenPricingService} from './api-token-pricing.service';
import type {AgentRunCompletedEvent} from '../runtime/agent-run-completion';
import {
    AgentRunCompletionOutboxService,
} from '../runtime/agent-run-completion-outbox.service';
import type {
    MemoryFormationPolicySnapshot,
} from '../../memory/formation/memory-formation-policy';
export type RunLifecycleScope = {
    agent: string;
    userId?: string | null;
    teamId?: string | null;
    conversationTraceId?: string | null;
    memoryFormationPolicy?: MemoryFormationPolicySnapshot;
    issueKey?: string;
    scopeId?: string;
    scopeSource?: RunScopeSource;
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    mode: RunMode;
    llmCredentialOwnerUserId?: string;
    llmCredentialSource?: LlmCredentialSource;
    workflowRunId?: string | null;
    workflowName?: string | null;
    workflowNodeId?: string | null;
    workflowStepAttemptId?: number | null;
    executionPhase?: string | null;
    rootWorkflowName?: string | null;
    executingWorkflowName?: string | null;
};
export type SessionRunStatus = 'completed' | 'failed';
export type ChildRunRow = Omit<RunEntity, 'pricingAttributionJson' | 'promptMetadataJson' | 'cachedInputStatus'> & {
    cachedInputStatus: 'unavailable' | 'unsupported' | 'zero' | 'actual' | null;
    pricingAttribution: ApiTokenCostAttribution | null;
    promptMetadata: RunPromptMetadataV1 | null;
};
@Injectable()
export class RunLifecycleService {
    private readonly logger = new Logger(RunLifecycleService.name);
    private readonly pricing: ApiTokenPricingService;
    constructor(
        private readonly runRepository: RunRepository,
        private readonly config: AppConfig,
        @Optional() pricing?: ApiTokenPricingService,
        @Optional() private readonly completionOutbox?: AgentRunCompletionOutboxService,
    ) {
        this.pricing = pricing ?? new ApiTokenPricingService(config);
    }
    async startRun(
        scope: RunLifecycleScope,
        sessionId: string | null,
        parentRunId?: number | null,
        prompt?: string | null,
        instructionBundle?: LlmInstructionBundle | null,
    ): Promise<number | null> {
        const agent = normalizeAgentName(scope.agent);
        if (!agent) {
            if (this.requiresDurableRun(scope)) {
                throw new Error('A durable direct agent run requires a non-empty agent name.');
            }
            return null;
        }
        if (this.requiresDurableRun(scope) && this.completionOutbox === undefined) {
            throw new Error('Agent run completion outbox is unavailable.');
        }
        try {
            const promptMetadata = this.buildPromptMetadata(instructionBundle ?? null);
            const run = await this.runRepository.createRun(
                agent,
                scope.mode,
                sessionId,
                scope.issueKey,
                scope.scopeId,
                scope.scopeSource,
                parentRunId,
                prompt,
                scope.provider ?? null,
                scope.llmCredentialOwnerUserId ?? null,
                scope.llmCredentialSource ?? null,
                scope.workflowRunId ?? null,
                scope.model ?? null,
                scope.reasoningEffort ?? null,
                scope.workflowName ?? null,
                scope.workflowNodeId ?? null,
                scope.workflowStepAttemptId ?? null,
                promptMetadata,
                scope.executionPhase ?? 'source',
                scope.rootWorkflowName ?? null,
                scope.executingWorkflowName ?? null,
                {userId: scope.userId, teamId: scope.teamId, conversationTraceId: scope.conversationTraceId},
            );
            return run.id;
        } catch (error) {
            if (this.requiresDurableRun(scope)) {
                this.logger.error(
                    `Failed to create required durable run for agent="${agent}" issueKey="${scope.issueKey ?? ''}" scopeId="${scope.scopeId ?? ''}": ${toErrorMessage(error)}. Provider dispatch is blocked.`,
                );
                throw error;
            }
            this.logger.warn(
                `Failed to create run for agent="${agent}" issueKey="${scope.issueKey ?? ''}" scopeId="${scope.scopeId ?? ''}": ${toErrorMessage(error)}. Continuing without run tracking.`,
            );
            return null;
        }
    }
    async finishRun(
        runId: number | null,
        status: SessionRunStatus,
        sessionId: string | null,
        tokenUsage?: RunTokenUsage | null,
        response?: string | null,
        failure?: unknown,
        completionEvent?: AgentRunCompletedEvent,
        completionScope?: Pick<RunLifecycleScope, 'mode' | 'memoryFormationPolicy'>,
    ): Promise<boolean> {
        const durableCompletion = status === 'completed'
            && completionScope !== undefined
            && this.requiresDurableRun(completionScope);
        if (runId === null) return false;
        try {
            let attribution: ApiTokenCostAttribution | null = null;
            if (tokenUsage) {
                try {
                    const run = await this.runRepository.findById(runId);
                    if (run) {
                        attribution = await this.pricing.estimate(run.provider, run.model, run.reasoningEffort, tokenUsage, run.createdAt);
                    }
                } catch (error) {
                    this.logger.warn(`Failed to resolve token pricing for run ${runId}: ${toErrorMessage(error)}`);
                }
            }
            let completionPayloadJson: string | undefined;
            if (durableCompletion) {
                if (this.completionOutbox === undefined) {
                    throw new Error('Agent run completion outbox is unavailable.');
                }
                if (completionEvent === undefined) {
                    throw new Error('Required durable agent run completion evidence is unavailable.');
                }
                completionPayloadJson = this.completionOutbox.serialize(completionEvent);
            }
            await this.runRepository.finishRun(
                runId,
                status,
                sessionId,
                tokenUsage,
                response,
                attribution,
                status === 'failed'
                    ? createAuditErrorMetadata(failure, {
                        fallbackCode: 'run_failed',
                        fallbackMessage: 'Agent run failed.',
                    })
                    : null,
                completionPayloadJson,
            );
            return true;
        } catch (error) {
            const message = `Failed to finish run ${runId} (status=${status}): ${toErrorMessage(error)}`;
            if (durableCompletion) {
                this.logger.error(`${message}. Successful completion is blocked.`);
                throw error;
            }
            this.logger.warn(message);
            return false;
        }
    }
    async findChildRuns(parentRunId: number, limit = 50): Promise<ChildRunRow[]> {
        try {
            const runs = await this.runRepository.findChildrenByParentId(parentRunId, limit);
            return runs.map(toChildRunRow);
        } catch (error) {
            this.logger.warn(`Failed to fetch child runs for ${parentRunId}: ${toErrorMessage(error)}`);
            return [];
        }
    }
    async findRunsByWorkflowRunId(workflowRunId: string, limit = 100): Promise<ChildRunRow[]> {
        try {
            const runs = await this.runRepository.findByWorkflowRunId(workflowRunId, limit);
            return runs.map(toChildRunRow);
        } catch (error) {
            this.logger.warn(`Failed to fetch runs for workflowRunId="${workflowRunId}": ${toErrorMessage(error)}`);
            return [];
        }
    }
    async findWorkflowAgentRun(workflowRunId: string, runId: number): Promise<ChildRunRow | null> {
        try {
            const run = await this.runRepository.findById(runId);
            if (!run || run.workflowRunId !== workflowRunId) return null;
            return toChildRunRow(run);
        } catch (error) {
            this.logger.warn(`Failed to fetch agent run ${runId} for workflowRunId="${workflowRunId}": ${toErrorMessage(error)}`);
            return null;
        }
    }
    async aggregateWorkflowTraceUsage(workflowRunId: string): Promise<WorkflowTraceUsageAggregateRow[]> {
        try {
            return await this.runRepository.aggregateWorkflowTraceUsage(workflowRunId);
        } catch (error) {
            this.logger.warn(`Failed to aggregate workflow trace usage for workflowRunId="${workflowRunId}": ${toErrorMessage(error)}`);
            return [];
        }
    }
    private buildPromptMetadata(bundle: LlmInstructionBundle | null): RunPromptMetadataV1 | null {
        if (!bundle) return null;
        try {
            return buildRunPromptMetadata(bundle, this.config.appRevision);
        } catch (error) {
            this.logger.warn(`Failed to build run prompt metadata: ${toErrorMessage(error)}. Continuing without prompt metadata.`);
            return null;
        }
    }
    private requiresDurableRun(
        scope: Pick<RunLifecycleScope, 'mode' | 'memoryFormationPolicy'>,
    ): boolean {
        return scope.mode === 'direct'
            && scope.memoryFormationPolicy?.enabled === true
            && this.config.memoryEnabled
            && this.config.memoryFormationMode !== 'off';
    }
}
function toChildRunRow(r: RunEntity): ChildRunRow {
    const {pricingAttributionJson, promptMetadataJson, cachedInputStatus, ...persisted} = r;
    return {
        ...persisted,
        cachedInputStatus: normalizeCachedInputStatus(cachedInputStatus),
        pricingAttribution: parsePricingAttribution(pricingAttributionJson),
        promptMetadata: parseRunPromptMetadata(promptMetadataJson),
    };
}
function normalizeCachedInputStatus(value: string | null): ChildRunRow['cachedInputStatus'] {
    return value === 'unavailable' || value === 'unsupported' || value === 'zero' || value === 'actual' ? value : null;
}
function parsePricingAttribution(value: string | null): ApiTokenCostAttribution | null {
    if (!value) return null;
    try {
        return ApiTokenCostAttributionSchema.parse(JSON.parse(value) as unknown);
    } catch {
        return null;
    }
}
function normalizeAgentName(agent: string): string | null {
    const trimmed = agent.trim();
    return trimmed.length > 0 ? trimmed : null;
}
