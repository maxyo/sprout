import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    CredentialManagerService,
    ResolvedCredential,
} from '../../../src/features/identity/auth/credential-manager.service';
import {LlmAccessRouterService} from '../../../src/features/agents/llm/llm-access-router.service';
import {
    assertWorkflowLlmDecisionSupportsMode,
    WorkflowLlmExecutionDecisionSchema,
} from '../../../src/features/agents/llm/contracts/workflow-llm-decision';

const PERSONAL_CREDENTIAL: ResolvedCredential = {
    accessToken: 'secret-openai-token',
    ownerUserId: 'owner-1',
    source: 'personal',
};

void test('workflow admission uses provider aliases in order and returns only a credential binding', async () => {
    const providers: string[] = [];
    const manager = {
        async getCredentialForUser(provider: string) {
            providers.push(provider);
            return provider === 'anthropic' ? PERSONAL_CREDENTIAL : null;
        },
    } satisfies Pick<CredentialManagerService, 'getCredentialForUser'>;
    const router = new LlmAccessRouterService(manager as unknown as CredentialManagerService);

    const decision = await router.admitWorkflowCandidate({
        candidates: [
            {provider: 'openai', model: 'gpt-fixed'},
            {
                provider: 'anthropic',
                model: 'claude-fixed',
                parameters: {maxTokens: 8_000},
            },
        ],
        userId: 'requester-1',
        workflowName: 'review',
        stepId: 'agent',
        agentName: 'reviewer',
    });

    assert.deepEqual(providers, ['openai', 'anthropic']);
    assert.deepEqual(decision, {
        workflowName: 'review',
        stepId: 'agent',
        agentName: 'reviewer',
        provider: 'anthropic',
        model: 'claude-fixed',
        reasoningEffort: null,
        parameters: {maxTokens: 8_000},
        independenceGroupId: null,
        credential: {
            ownerUserId: 'owner-1',
            source: 'personal',
        },
    });
    assert.doesNotMatch(JSON.stringify(decision), /secret-openai-token/u);
});

void test('workflow execution resolves only the exact admitted credential binding', async () => {
    const calls: unknown[] = [];
    const manager = {
        async getCredentialForBinding(
            provider: string,
            userId: string,
            binding: {ownerUserId: string; source: 'personal' | 'team'},
        ) {
            calls.push({provider, userId, binding});
            return {
                ...PERSONAL_CREDENTIAL,
                ownerUserId: binding.ownerUserId,
                source: binding.source,
            };
        },
    } satisfies Pick<CredentialManagerService, 'getCredentialForBinding'>;
    const router = new LlmAccessRouterService(manager as unknown as CredentialManagerService);

    const credential = await router.resolveWorkflowDecisionCredential({
        userId: 'requester-1',
        decision: {
            provider: 'openai',
            model: 'gpt-fixed',
            reasoningEffort: 'high',
            parameters: null,
            credential: {
                ownerUserId: 'owner-2',
                source: 'team',
            },
        },
    });

    assert.equal(credential?.accessToken, 'secret-openai-token');
    assert.deepEqual(calls, [{
        provider: 'openai',
        userId: 'requester-1',
        binding: {
            ownerUserId: 'owner-2',
            source: 'team',
        },
    }]);
});

void test('workflow decisions admit direct Anthropic and reject unsupported mode-specific parameters', () => {
    const base = {
        model: 'fixed-model',
        reasoningEffort: null,
        credential: {
            ownerUserId: 'owner-1',
            source: 'personal' as const,
        },
    };
    assert.throws(
        () => WorkflowLlmExecutionDecisionSchema.parse({
            ...base,
            provider: 'openai',
            parameters: {apiKey: 'must-not-be-accepted'},
        }),
        /unrecognized key/iu,
    );
    const anthropic = WorkflowLlmExecutionDecisionSchema.parse({
        ...base,
        provider: 'anthropic',
        parameters: {temperature: 0.2, maxTokens: 100},
    });
    assert.doesNotThrow(
        () => assertWorkflowLlmDecisionSupportsMode(anthropic, 'direct'),
    );
    const anthropicWithReasoning = WorkflowLlmExecutionDecisionSchema.parse({
        ...base,
        provider: 'anthropic',
        reasoningEffort: 'high',
        parameters: null,
    });
    assert.throws(
        () => assertWorkflowLlmDecisionSupportsMode(
            anthropicWithReasoning,
            'direct',
        ),
        /does not support reasoningEffort/u,
    );
    const openAiAgent = WorkflowLlmExecutionDecisionSchema.parse({
        ...base,
        provider: 'openai',
        parameters: {temperature: 0.2},
    });
    assert.throws(
        () => assertWorkflowLlmDecisionSupportsMode(openAiAgent, 'agent'),
        /does not support provider parameters/u,
    );
});
