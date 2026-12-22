import {z} from 'zod';

export const EvalRuntimeModeSchema = z.enum(['configured', 'agent']);
export type EvalRuntimeMode = z.infer<typeof EvalRuntimeModeSchema>;
export type EvalActualRuntimeMode = 'direct' | 'agent';

export const EvalCredentialKindSchema = z.enum(['openai_api_key', 'anthropic_api_key']);
export type EvalCredentialKind = z.infer<typeof EvalCredentialKindSchema>;

export const EvalCredentialReferenceFields = {
    provider: z.enum(['codex', 'claude']),
    runtimeMode: EvalRuntimeModeSchema,
    credentialKind: EvalCredentialKindSchema,
} as const;

export const EvalCredentialSeedFields = {
    ...EvalCredentialReferenceFields,
    accessToken: z.string().min(1),
} as const;

export const EvalCredentialReferenceSchema = z.object(EvalCredentialReferenceFields)
    .strict()
    .superRefine(validateEvalCredentialReferenceCompatibility);
export type EvalCredentialReference = z.infer<typeof EvalCredentialReferenceSchema>;

export const EvalCredentialSeedRequestSchema = z.object(EvalCredentialSeedFields)
    .strict()
    .superRefine(validateEvalCredentialSeedCompatibility);
export type EvalCredentialSeedRequest = z.infer<typeof EvalCredentialSeedRequestSchema>;

export function validateEvalCredentialReferenceCompatibility(
    request: {
        provider: 'codex' | 'claude';
        credentialKind: EvalCredentialKind;
    },
    context: z.RefinementCtx,
): void {
    const expected = request.provider === 'codex' ? 'openai_api_key' : 'anthropic_api_key';
    if (request.credentialKind !== expected) {
        addIssue(
            context,
            'credentialKind',
            `Eval requests for ${request.provider} require credentialKind=${expected}.`,
        );
    }
}

export function validateEvalCredentialSeedCompatibility(
    request: {
        provider: 'codex' | 'claude';
        credentialKind: EvalCredentialKind;
        accessToken: string;
    },
    context: z.RefinementCtx,
): void {
    validateEvalCredentialReferenceCompatibility(request, context);
    if (request.credentialKind === 'anthropic_api_key') {
        if (!request.accessToken.startsWith('sk-ant-api')) {
            addIssue(context, 'accessToken', 'Anthropic API keys must use the sk-ant-api prefix.');
        }
        return;
    }
    if (!request.accessToken.startsWith('sk-') || request.accessToken.startsWith('sk-ant-')) {
        addIssue(context, 'accessToken', 'OpenAI API keys must use the sk- prefix.');
    }
}

export function evalActualRuntimeModeMatchesRequest(
    requestedRuntimeMode: EvalRuntimeMode,
    actualRuntimeMode: EvalActualRuntimeMode | null,
): boolean {
    return requestedRuntimeMode === 'configured' || actualRuntimeMode === 'agent';
}

function addIssue(context: z.RefinementCtx, field: string, message: string): void {
    context.addIssue({
        code: 'custom',
        path: [field],
        message,
    });
}
