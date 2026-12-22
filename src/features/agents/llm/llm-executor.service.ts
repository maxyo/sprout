import {Injectable, Optional, type OnApplicationShutdown} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import {directProviderUsageHooks} from '../../../platform/persistence/direct-provider-usage';
import {ApiTokenPricingService} from './api-token-pricing.service';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from './contracts/executor.types';
import {isSupportedExecution, normalizeProviderName} from './contracts/provider';
import {CodexApiExecutorService} from './executors/api/codex.executor';
import {AnthropicApiExecutorService} from './executors/api/anthropic.executor';
import {DockerAgentExecutorService} from './executors/cli/docker-agent.executor';
import {assertWorkflowLlmParametersSupport} from './contracts/workflow-llm-decision';
@Injectable()
export class LlmExecutorService implements LlmExecutor, OnApplicationShutdown {
    constructor(
        private readonly agentExecutor: DockerAgentExecutorService,
        private readonly codexDirectExecutor: CodexApiExecutorService,
        private readonly anthropicDirectExecutor: AnthropicApiExecutorService,
        @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
        @Optional() private readonly pricing?: ApiTokenPricingService,
    ) {}
    run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        if (context.mode === 'direct' && (
            context.runtimeCwd !== undefined
            || context.runtimeMcplsEnabled !== undefined
            || context.runtimeMounts !== undefined
        )) {
            throw new Error('Direct mode does not support runtime cwd, MCPLS, or storage mounts.');
        }
        const provider = normalizeProviderName(context.provider);
        if (!provider) throw new Error(context.provider ? `Unsupported ${context.mode} LLM provider "${context.provider}"` : 'LLM provider is required after routing.');
        const model = context.model?.trim();
        if (!model) throw new Error('LLM model is required after routing.');
        if (!isSupportedExecution(context.mode, provider)) {
            throw new Error(`${provider} has no ${context.mode} executor.`);
        }
        if (context.llmParameters !== undefined) {
            assertWorkflowLlmParametersSupport({
                provider: provider === 'codex' ? 'openai' : 'anthropic',
                reasoningEffort: context.reasoningEffort ?? null,
                parameters: context.llmParameters,
                mode: context.mode,
            });
        }
        const request = {...context, provider, model};
        if (context.mode === 'direct' && context.providerBudget === undefined && this.dataSource !== undefined) {
            request.providerBudget = directProviderUsageHooks(this.dataSource, request, this.pricing);
        }
        if (context.mode === 'agent') {
            return this.agentExecutor.run(prompt, request);
        }
        return provider === 'codex'
            ? this.codexDirectExecutor.run(prompt, request)
            : this.anthropicDirectExecutor.run(prompt, request);
    }
    async onApplicationShutdown(): Promise<void> {
        await Promise.all([
            this.agentExecutor.shutdown().catch(() => {}),
            this.codexDirectExecutor.shutdown().catch(() => {}),
            this.anthropicDirectExecutor.shutdown().catch(() => {}),
        ]);
    }
}
