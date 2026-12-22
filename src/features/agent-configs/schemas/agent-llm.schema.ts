import {z} from 'zod';
import {
    LlmAccessProviderSchema,
    type LlmAccessProvider,
} from '../../identity/auth/llm-access-provider';

export {LlmAccessProviderSchema};
export type {LlmAccessProvider};

const LLM_PROFILE_NAME = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;

export const BUILT_IN_LLM_PROFILE_NAMES = [
    'nano',
    'fast',
    'balanced',
    'smart',
    'super-smart',
] as const;

const BUILT_IN_LLM_PROFILE_NAME_SET = new Set<string>(BUILT_IN_LLM_PROFILE_NAMES);

export const AgentLlmCandidateSchema = z.object({
    provider: LlmAccessProviderSchema,
    model: z.string().trim().min(1).refine(
        (model) => !model.includes('${'),
        'model must be a literal identifier',
    ),
    reasoningEffort: z.string().trim().min(1).optional(),
}).strict();

const AgentLlmGenerationSchema = z.object({
    reasoningEffort: z.string().trim().min(1).optional(),
}).strict();

const AgentLlmProfileSelectionSchema = AgentLlmGenerationSchema.extend({
    profile: z.string()
        .regex(LLM_PROFILE_NAME, 'must be kebab-case, 2-64 chars')
        .refine((profile) => BUILT_IN_LLM_PROFILE_NAME_SET.has(profile), 'unknown LLM profile'),
}).strict();

const AgentLlmCandidateSelectionSchema = AgentLlmGenerationSchema.extend({
    candidates: z.array(AgentLlmCandidateSchema).min(1),
}).strict();

export const AgentLlmSelectionSchema = z.union([
    AgentLlmProfileSelectionSchema,
    AgentLlmCandidateSelectionSchema,
]);

export type AgentLlmCandidate = z.infer<typeof AgentLlmCandidateSchema>;
export type AgentLlmSelection = z.infer<typeof AgentLlmSelectionSchema>;
