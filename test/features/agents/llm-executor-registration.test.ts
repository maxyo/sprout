import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LlmExecutorService} from '../../../src/features/agents/llm/llm-executor.service';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from '../../../src/features/agents/llm/contracts/executor.types';
import {isSupportedExecution} from '../../../src/features/agents/llm/contracts/provider';
import type {CodexApiExecutorService} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {AnthropicApiExecutorService} from '../../../src/features/agents/llm/executors/api/anthropic.executor';
import type {DockerAgentExecutorService} from '../../../src/features/agents/llm/executors/cli/docker-agent.executor';
import {
    assertWorkflowLlmAdmissionCandidateSupportsMode,
} from '../../../src/features/agents/llm/contracts/workflow-llm-decision';
import {llmExecutorProviders} from '../../../src/features/agents/llm/llm.providers';

class StaticExecutor implements LlmExecutor {
    readonly seen: string[] = [];
    readonly models: string[] = [];
    constructor(private readonly tag: string) {}
    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        this.seen.push(`${context.mode}:${context.provider ?? 'none'}:${prompt}`);
        this.models.push(context.model ?? 'none');
        return {output: `${this.tag}:${prompt}`, sessionId: null};
    }
    async shutdown(): Promise<void> {}
}

function fixture(): {
    service: LlmExecutorService;
    agent: StaticExecutor;
    codexDirect: StaticExecutor;
    anthropicDirect: StaticExecutor;
} {
    const agent = new StaticExecutor('agent');
    const codexDirect = new StaticExecutor('codex-direct');
    const anthropicDirect = new StaticExecutor('anthropic-direct');
    return {
        service: new LlmExecutorService(
            agent as unknown as DockerAgentExecutorService,
            codexDirect as unknown as CodexApiExecutorService,
            anthropicDirect as unknown as AnthropicApiExecutorService,
        ),
        agent,
        codexDirect,
        anthropicDirect,
    };
}

void test('execution compatibility permits both registered providers in direct and agent modes', () => {
    assert.equal(isSupportedExecution('direct', 'codex'), true);
    assert.equal(isSupportedExecution('direct', 'claude'), true);
    assert.equal(isSupportedExecution('agent', 'codex'), true);
    assert.equal(isSupportedExecution('agent', 'claude'), true);
    assert.equal(llmExecutorProviders.includes(AnthropicApiExecutorService), true);
});

void test('LlmExecutorService routes each direct provider without changing its model', async () => {
    const {service, agent, codexDirect, anthropicDirect} = fixture();
    assert.equal((await service.run('one', {agent: 'x', provider: 'codex', model: 'gpt-exact', mode: 'direct'})).output, 'codex-direct:one');
    assert.equal((await service.run('two', {agent: 'x', provider: 'claude', model: 'm', mode: 'agent'})).output, 'agent:two');
    assert.equal((await service.run('three', {agent: 'x', provider: 'openai', model: 'gpt-alias', mode: 'direct'})).output, 'codex-direct:three');
    assert.equal((await service.run('four', {agent: 'x', provider: 'anthropic', model: 'm', mode: 'agent'})).output, 'agent:four');
    assert.equal((await service.run('five', {agent: 'x', provider: 'anthropic', model: 'claude-exact', mode: 'direct'})).output, 'anthropic-direct:five');
    assert.deepEqual(codexDirect.seen, ['direct:codex:one', 'direct:codex:three']);
    assert.deepEqual(anthropicDirect.seen, ['direct:claude:five']);
    assert.deepEqual(codexDirect.models, ['gpt-exact', 'gpt-alias']);
    assert.deepEqual(anthropicDirect.models, ['claude-exact']);
    assert.deepEqual(agent.seen, ['agent:claude:two', 'agent:claude:four']);
});

void test('LlmExecutorService fails early for invalid routing data', () => {
    const {service} = fixture();
    assert.throws(() => service.run('x', {agent: 'x', provider: 'other', model: 'm', mode: 'agent'}), /Unsupported agent LLM provider/);
    assert.throws(() => service.run('x', {agent: 'x', model: 'm', mode: 'agent'}), /provider is required/);
    assert.throws(() => service.run('x', {agent: 'x', provider: 'codex', mode: 'agent'}), /model is required/);
});

void test('direct mode rejects Docker-only runtime fields', () => {
    const {service} = fixture();
    assert.throws(
        () => service.run('x', {agent: 'x', provider: 'codex', model: 'm', mode: 'direct', runtimeCwd: '/repo'}),
        /Direct mode does not support/,
    );
});

void test('canonical workflow candidate admission matches direct executor capabilities', () => {
    assert.doesNotThrow(() => assertWorkflowLlmAdmissionCandidateSupportsMode({
        provider: 'anthropic',
        model: 'claude-exact',
        parameters: {temperature: 0.2, maxTokens: 100},
    }, 'direct'));
    assert.throws(
        () => assertWorkflowLlmAdmissionCandidateSupportsMode({
            provider: 'openai',
            model: 'gpt-exact',
            parameters: {frequencyPenalty: 0.5},
        }, 'direct'),
        /does not support workflow parameter\(s\): frequencyPenalty/u,
    );
    assert.throws(
        () => assertWorkflowLlmAdmissionCandidateSupportsMode({
            provider: 'anthropic',
            model: 'claude-exact',
            reasoningEffort: 'high',
        }, 'direct'),
        /does not support reasoningEffort/u,
    );
});
