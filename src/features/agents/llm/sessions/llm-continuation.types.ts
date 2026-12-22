import {z} from 'zod';
import type {LlmProvider} from '../contracts/provider';

export const LLM_CONTINUATION_SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

export const LlmContinuationUsageSchema = z.enum([
    'interactive',
    'workflow',
    'formation_seed',
    'formation_attempt',
]);
export type LlmContinuationUsage = z.infer<typeof LlmContinuationUsageSchema>;

export const LlmContinuationRuntimeModeSchema = z.enum(['api', 'cli']);
export type LlmContinuationRuntimeMode = z.infer<typeof LlmContinuationRuntimeModeSchema>;

export const LlmContinuationExpiryPolicySchema = z.strictObject({
    mode: z.literal('sliding'),
    ttlMs: z.number().int().min(60_000).max(365 * 24 * 60 * 60 * 1_000),
});
export type LlmContinuationExpiryPolicy = z.infer<typeof LlmContinuationExpiryPolicySchema>;

export const LlmContinuationStateKindSchema = z.enum([
    'openai_responses_input',
    'anthropic_messages',
    'executor_state',
]);
export type LlmContinuationStateKind = z.infer<typeof LlmContinuationStateKindSchema>;

export const LlmContinuationAccessSchema = z.strictObject({
    provider: z.enum(['claude', 'codex']),
    model: z.string().trim().min(1).max(256),
    runtimeMode: LlmContinuationRuntimeModeSchema,
    principalUserId: z.string().trim().min(1).max(256).nullable(),
    credentialOwnerUserId: z.string().trim().min(1).max(256).nullable(),
    teamId: z.string().trim().min(1).max(256).nullable(),
    credentialSource: z.enum(['personal', 'team']).nullable(),
    credentialFingerprint: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
    bindingDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN).nullable(),
    compatibilityDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
});

export type LlmContinuationAccess = Omit<z.infer<typeof LlmContinuationAccessSchema>, 'provider'> & {
    provider: LlmProvider;
};

export type OpenAiInputItem = Record<string, unknown>;
export type OpenAiSessionState = {
    input: OpenAiInputItem[];
    remoteId: string | null;
};
export type AnthropicMessageHistoryItem = Record<string, unknown>;
export type ExecutorStateFile = {
    path: string;
    contentBase64: string;
    mode?: number;
};

export const OpenAiContinuationStateSchema = z.strictObject({
    kind: z.literal('openai_responses_input'),
    input: z.array(z.record(z.string(), z.unknown())).max(50),
    remoteId: z.string().trim().min(1).nullable(),
    lastInputTokens: z.number().int().nonnegative().nullable().optional(),
    lastOutputTokens: z.number().int().nonnegative().nullable().optional(),
});
export type OpenAiContinuationState = z.infer<typeof OpenAiContinuationStateSchema>;

export const AnthropicContinuationStateSchema = z.strictObject({
    kind: z.literal('anthropic_messages'),
    messages: z.array(z.record(z.string(), z.unknown())).max(50),
    lastInputTokens: z.number().int().nonnegative().nullable().optional(),
    lastOutputTokens: z.number().int().nonnegative().nullable().optional(),
});
export type AnthropicContinuationState = z.infer<typeof AnthropicContinuationStateSchema>;

export const ExecutorContinuationStateSchema = z.strictObject({
    kind: z.literal('executor_state'),
    files: z.array(z.strictObject({
        path: z.string(),
        contentBase64: z.string(),
        mode: z.number().int().optional(),
    })),
    nativeSessionId: z.string().trim().min(1).nullable(),
});
export type ExecutorContinuationState = z.infer<typeof ExecutorContinuationStateSchema>;

export const LlmContinuationStateSchema = z.discriminatedUnion('kind', [
    OpenAiContinuationStateSchema,
    AnthropicContinuationStateSchema,
    ExecutorContinuationStateSchema,
]);
export type LlmContinuationState = z.infer<typeof LlmContinuationStateSchema>;

export type LlmContinuationSnapshot<TState extends LlmContinuationState = LlmContinuationState> = {
    id: string;
    parentId: string | null;
    usage: LlmContinuationUsage;
    access: LlmContinuationAccess;
    agentName: string;
    scopeId: string | null;
    state: TState;
    stateDigest: string;
    createdAt: Date;
    expiresAt: Date;
};

export const LlmContinuationResultSnapshotSchema = z.strictObject({
    id: z.string().trim().min(1).max(256),
    stateDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
    usage: LlmContinuationUsageSchema,
    expiresAt: z.date(),
    access: z.strictObject({
        teamId: z.string().trim().min(1).max(256).nullable(),
    }),
});
export type LlmContinuationResultSnapshot = z.infer<
    typeof LlmContinuationResultSnapshotSchema
>;
