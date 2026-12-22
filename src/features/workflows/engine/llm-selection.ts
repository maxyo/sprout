import {z} from 'zod';
import {
    AnthropicWorkflowLlmParametersSchema as CanonicalAnthropicWorkflowLlmParametersSchema,
    OpenAiWorkflowLlmParametersSchema as CanonicalOpenAiWorkflowLlmParametersSchema,
    WorkflowLlmReasoningEffortSchema,
} from '../../agents/llm/contracts/workflow-llm-decision';
import {LiteralModelNameSchema, WorkflowLiteralNameSchema} from './common';

export const WorkflowReasoningEffortSchema = WorkflowLlmReasoningEffortSchema;
export const OpenAiWorkflowLlmParametersSchema =
    CanonicalOpenAiWorkflowLlmParametersSchema;
export const AnthropicWorkflowLlmParametersSchema =
    CanonicalAnthropicWorkflowLlmParametersSchema;

export const WORKFLOW_LLM_PROVIDER_PARAMETER_SCHEMAS = Object.freeze({
    openai: OpenAiWorkflowLlmParametersSchema,
    anthropic: AnthropicWorkflowLlmParametersSchema,
});

const IndependenceGroupIdSchema = WorkflowLiteralNameSchema.max(128);

export const OpenAiWorkflowLlmCandidateSchema = z.object({
    provider: z.literal('openai'),
    model: LiteralModelNameSchema,
    reasoningEffort: WorkflowReasoningEffortSchema.optional(),
    parameters: OpenAiWorkflowLlmParametersSchema.optional(),
    independenceGroupId: IndependenceGroupIdSchema.optional(),
}).strict();

export const AnthropicWorkflowLlmCandidateSchema = z.object({
    provider: z.literal('anthropic'),
    model: LiteralModelNameSchema,
    parameters: AnthropicWorkflowLlmParametersSchema.optional(),
    independenceGroupId: IndependenceGroupIdSchema.optional(),
}).strict();

export const WorkflowLlmCandidateSchema = z.discriminatedUnion('provider', [
    OpenAiWorkflowLlmCandidateSchema,
    AnthropicWorkflowLlmCandidateSchema,
]);

const WorkflowLlmProfileSelectionSchema = z.object({
    profile: WorkflowLiteralNameSchema,
    reasoningEffort: WorkflowReasoningEffortSchema.optional(),
}).strict();

const WorkflowLlmCandidatesSelectionSchema = z.object({
    candidates: z.array(WorkflowLlmCandidateSchema).min(1).max(16),
}).strict();

export const WorkflowLlmSelectionSchema = z.union([
    OpenAiWorkflowLlmCandidateSchema,
    AnthropicWorkflowLlmCandidateSchema,
    WorkflowLlmProfileSelectionSchema,
    WorkflowLlmCandidatesSelectionSchema,
]);

export type OpenAiWorkflowLlmParameters = z.infer<typeof OpenAiWorkflowLlmParametersSchema>;
export type AnthropicWorkflowLlmParameters = z.infer<typeof AnthropicWorkflowLlmParametersSchema>;
export type WorkflowLlmCandidate = z.infer<typeof WorkflowLlmCandidateSchema>;
export type WorkflowLlmSelection = z.infer<typeof WorkflowLlmSelectionSchema>;
