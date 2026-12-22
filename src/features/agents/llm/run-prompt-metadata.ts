import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {LlmInstructionBundle} from './internal/llm-instructions';
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const RunPromptTextFingerprintSchema = z.object({
    sha256: Sha256Schema,
    charCount: z.number().int().nonnegative(),
}).strict();
const RunResponseContractFingerprintSchema = RunPromptTextFingerprintSchema.extend({
    source: z.enum(['default-conversation', 'default-worker', 'explicit', 'generated-schema']),
}).strict();
export const RunPromptMetadataV1Schema = z.object({
    schemaVersion: z.literal(1),
    appRevision: z.string().min(1).nullable(),
    systemPrompt: RunPromptTextFingerprintSchema.nullable(),
    responseContract: RunResponseContractFingerprintSchema,
    compiledInstructions: RunPromptTextFingerprintSchema,
}).strict();
export type RunPromptMetadataV1 = z.infer<typeof RunPromptMetadataV1Schema>;
export function buildRunPromptMetadata(
    bundle: LlmInstructionBundle,
    appRevision: string | null | undefined,
): RunPromptMetadataV1 {
    return RunPromptMetadataV1Schema.parse({
        schemaVersion: 1,
        appRevision: normalizeAppRevision(appRevision),
        systemPrompt: bundle.systemPrompt ? fingerprint(bundle.systemPrompt) : null,
        responseContract: {
            ...fingerprint(bundle.responseContract),
            source: bundle.responseContractSource,
        },
        compiledInstructions: fingerprint(bundle.compiledInstructions),
    });
}
export function parseRunPromptMetadata(value: string | null | undefined): RunPromptMetadataV1 | null {
    if (!value) return null;
    try {
        return RunPromptMetadataV1Schema.parse(JSON.parse(value) as unknown);
    } catch {
        return null;
    }
}
function fingerprint(value: string): z.infer<typeof RunPromptTextFingerprintSchema> {
    return {
        sha256: createHash('sha256').update(value, 'utf8').digest('hex'),
        charCount: value.length,
    };
}
function normalizeAppRevision(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : null;
}
