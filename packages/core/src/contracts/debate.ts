import {defineContract, z} from '@sprout/sdk/package';

const DebateTextSchema = z.string().trim().min(1).max(8_000);
const DebateTextListSchema = z.array(DebateTextSchema).max(32);

export const DebateInputSchema = defineContract('sprout://contracts/debate-input', z.object({
    question: z.string().trim().min(1).max(16_000),
    context: z.string().trim().min(1).max(32_768).nullable().default(null),
    options: DebateTextListSchema.default([]),
    criteria: DebateTextListSchema.default([]),
    constraints: DebateTextListSchema.default([]),
}).strict());

export const DebatePositionSchema = defineContract('sprout://contracts/debate-position', z.object({
    title: z.string().trim().min(1).max(300),
    proposal: DebateTextSchema,
    rationale: DebateTextSchema,
    advantages: DebateTextListSchema,
    tradeoffs: DebateTextListSchema,
    assumptions: DebateTextListSchema,
    risks: DebateTextListSchema,
    rejectedAlternatives: DebateTextListSchema,
}).strict());

export const DebateConfidenceSchema = z.enum(['low', 'medium', 'high']);
export const DebateVerdictSchema = z.enum(['selected', 'undetermined']);

export const DebateOutputSchema = defineContract('sprout://contracts/debate-output', z.object({
    verdict: DebateVerdictSchema,
    decision: DebateTextSchema.nullable(),
    confidence: DebateConfidenceSchema,
    rationale: DebateTextSchema,
    assumptions: DebateTextListSchema,
    risks: DebateTextListSchema,
    openQuestions: DebateTextListSchema,
    missingInformation: DebateTextListSchema,
    nextSteps: DebateTextListSchema,
}).strict().superRefine((output, context) => {
    if (output.verdict === 'selected' && output.decision === null) {
        context.addIssue({
            code: 'custom',
            message: 'a selected verdict requires a decision',
            path: ['decision'],
        });
    }
    if (output.verdict === 'undetermined' && output.decision !== null) {
        context.addIssue({
            code: 'custom',
            message: 'an undetermined verdict cannot select a decision',
            path: ['decision'],
        });
    }
    if (
        output.verdict === 'undetermined'
        && output.missingInformation.length === 0
        && output.nextSteps.length === 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'an undetermined verdict must explain how to resolve the uncertainty',
            path: ['missingInformation'],
        });
    }
}));

export type DebateInput = z.infer<typeof DebateInputSchema>;
export type DebatePosition = z.infer<typeof DebatePositionSchema>;
export type DebateOutput = z.infer<typeof DebateOutputSchema>;
