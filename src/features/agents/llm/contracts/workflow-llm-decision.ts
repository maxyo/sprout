import {z} from 'zod';
import type {RunMode} from '../../../../shared/contracts/app.types';
import type {LlmProvider} from './provider';

export const WorkflowLlmProviderAliasSchema = z.enum(['openai', 'anthropic']);
export type WorkflowLlmProviderAlias = z.infer<typeof WorkflowLlmProviderAliasSchema>;

export const WorkflowLlmReasoningEffortSchema = z.enum([
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
]);

export const OpenAiWorkflowLlmParametersSchema = z.object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    frequencyPenalty: z.number().min(-2).max(2).optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    seed: z.number().int().optional(),
    stop: z.union([
        z.string().min(1),
        z.array(z.string().min(1)).min(1).max(4),
    ]).optional(),
}).strict();

export const AnthropicWorkflowLlmParametersSchema = z.object({
    temperature: z.number().min(0).max(1).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    stopSequences: z.array(z.string().min(1)).min(1).optional(),
}).strict();

const WorkflowLlmCredentialBindingSchema = z.object({
    ownerUserId: z.string().trim().min(1).max(256),
    source: z.enum(['personal', 'team']),
}).strict();

const WorkflowLlmDecisionMetadataSchema = z.object({
    workflowName: z.string().trim().min(1).max(256).optional(),
    stepId: z.string().trim().min(1).max(128).optional(),
    agentName: z.string().trim().min(1).max(256).optional(),
    independenceGroupId: z.string().trim().min(1).max(128).nullable().optional(),
});

const OpenAiWorkflowLlmDecisionSchema = WorkflowLlmDecisionMetadataSchema.extend({
    provider: z.literal('openai'),
    model: z.string().trim().min(1).max(256),
    reasoningEffort: WorkflowLlmReasoningEffortSchema.nullable(),
    parameters: OpenAiWorkflowLlmParametersSchema.nullable(),
    credential: WorkflowLlmCredentialBindingSchema,
}).strict();

const AnthropicWorkflowLlmDecisionSchema = WorkflowLlmDecisionMetadataSchema.extend({
    provider: z.literal('anthropic'),
    model: z.string().trim().min(1).max(256),
    reasoningEffort: WorkflowLlmReasoningEffortSchema.nullable(),
    parameters: AnthropicWorkflowLlmParametersSchema.nullable(),
    credential: WorkflowLlmCredentialBindingSchema,
}).strict();

export const WorkflowLlmExecutionDecisionSchema = z.discriminatedUnion('provider', [
    OpenAiWorkflowLlmDecisionSchema,
    AnthropicWorkflowLlmDecisionSchema,
]);

export type OpenAiWorkflowLlmParameters = z.infer<typeof OpenAiWorkflowLlmParametersSchema>;
export type AnthropicWorkflowLlmParameters = z.infer<typeof AnthropicWorkflowLlmParametersSchema>;
export type WorkflowLlmProviderParameters =
    | OpenAiWorkflowLlmParameters
    | AnthropicWorkflowLlmParameters;
export type WorkflowLlmExecutionDecision = z.infer<typeof WorkflowLlmExecutionDecisionSchema>;
export type WorkflowLlmExecutionDecisionInput = z.input<typeof WorkflowLlmExecutionDecisionSchema>;
export type WorkflowLlmCredentialBinding = z.infer<typeof WorkflowLlmCredentialBindingSchema>;

export type WorkflowLlmDecisionLike = {
    workflowName?: string;
    stepId?: string;
    agentName?: string;
    provider: WorkflowLlmProviderAlias;
    model: string;
    reasoningEffort: string | null;
    parameters: Readonly<Record<string, unknown>> | null;
    independenceGroupId?: string | null;
    credential: {
        ownerUserId: string;
        source: 'personal' | 'team';
    };
};

const WorkflowLlmAdmissionCandidateMetadataSchema = z.object({
    model: z.string().trim().min(1).max(256),
    independenceGroupId: z.string().trim().min(1).max(128).nullable().optional(),
});

export const WorkflowLlmAdmissionCandidateSchema = z.discriminatedUnion(
    'provider',
    [
        WorkflowLlmAdmissionCandidateMetadataSchema.extend({
            provider: z.literal('openai'),
            reasoningEffort: WorkflowLlmReasoningEffortSchema.nullable().optional(),
            parameters: OpenAiWorkflowLlmParametersSchema.nullable().optional(),
        }).strict(),
        WorkflowLlmAdmissionCandidateMetadataSchema.extend({
            provider: z.literal('anthropic'),
            reasoningEffort: WorkflowLlmReasoningEffortSchema.nullable().optional(),
            parameters: AnthropicWorkflowLlmParametersSchema.nullable().optional(),
        }).strict(),
    ],
);

export type WorkflowLlmAdmissionCandidate = z.infer<
    typeof WorkflowLlmAdmissionCandidateSchema
>;

export function toExecutorProvider(provider: WorkflowLlmProviderAlias): LlmProvider {
    return provider === 'openai' ? 'codex' : 'claude';
}

export function assertWorkflowLlmDecisionSupportsMode(
    decision: WorkflowLlmExecutionDecision,
    mode: RunMode,
): void {
    assertWorkflowLlmParametersSupport({
        provider: decision.provider,
        reasoningEffort: decision.reasoningEffort,
        parameters: decision.parameters,
        mode,
    });
}

export function assertWorkflowLlmAdmissionCandidateSupportsMode(
    candidate: WorkflowLlmAdmissionCandidate,
    mode: RunMode,
): void {
    const parsed = WorkflowLlmAdmissionCandidateSchema.parse(candidate);
    assertWorkflowLlmParametersSupport({
        provider: parsed.provider,
        reasoningEffort: parsed.reasoningEffort ?? null,
        parameters: parsed.parameters ?? null,
        mode,
    });
}

export function assertWorkflowLlmParametersSupport(args: {
    provider: WorkflowLlmProviderAlias;
    reasoningEffort: string | null;
    parameters: WorkflowLlmProviderParameters | null;
    mode: RunMode;
}): void {
    const {provider, reasoningEffort, parameters, mode} = args;
    if (mode === 'direct') {
        if (provider === 'anthropic') {
            if (reasoningEffort !== null) {
                throw new Error('Anthropic direct executor does not support reasoningEffort.');
            }
            AnthropicWorkflowLlmParametersSchema.parse(parameters ?? {});
            return;
        }
        const openAiParameters = OpenAiWorkflowLlmParametersSchema.parse(parameters ?? {});
        const unsupported = [
            openAiParameters.frequencyPenalty !== undefined ? 'frequencyPenalty' : null,
            openAiParameters.presencePenalty !== undefined ? 'presencePenalty' : null,
            openAiParameters.stop !== undefined ? 'stop' : null,
        ].filter((value): value is string => value !== null);
        if (unsupported.length > 0) {
            throw new Error(
                `OpenAI direct executor does not support workflow parameter(s): ${unsupported.join(', ')}.`,
            );
        }
        return;
    }

    if (provider === 'anthropic' && reasoningEffort !== null) {
        throw new Error('Anthropic agent executor does not support reasoningEffort.');
    }
    if (parameters && Object.keys(parameters).length > 0) {
        throw new Error(
            `${provider === 'openai' ? 'OpenAI' : 'Anthropic'} agent executor `
            + 'does not support provider parameters; the workflow decision was refused before spawn.',
        );
    }
}
