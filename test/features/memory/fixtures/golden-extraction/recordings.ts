import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {goldenFixtureDirectory} from './golden-case.schema';

/**
 * Recorded curator responses, one JSONL file per provider and model.
 *
 * A recording is the *raw* string the executor returned, not a parsed object,
 * because the offline suite exists to measure the deterministic half of the
 * curator — contract parsing, secret and Luhn filtering, relation repair — and
 * that half starts at a string.
 */

export const GoldenRecordingSchema = z.strictObject({
    caseId: z.string().trim().min(1).max(128),
    /** What this recording is meant to exercise. Read by humans, not by code. */
    note: z.string().trim().min(1).max(500),
    output: z.string().min(1),
});

export type GoldenRecording = z.infer<typeof GoldenRecordingSchema>;

export const GOLDEN_RECORDING_FORMAT_VERSION = 1;
export const GOLDEN_RECORDING_OUTPUT_KIND = 'formation_wire';

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const GoldenRecordingMetadataSchema = z.strictObject({
    origin: z.enum(['hand_authored', 'live', 'mixed']),
    formatVersion: z.literal(GOLDEN_RECORDING_FORMAT_VERSION),
    outputKind: z.literal(GOLDEN_RECORDING_OUTPUT_KIND),
    provider: z.string().trim().min(1).max(64),
    model: z.string().trim().min(1).max(256),
    curatorVersion: z.string().trim().min(1).max(128),
    candidateContractVersion: z.number().int().positive(),
    wireContractVersion: z.number().int().positive(),
    memoryDefinitionDigest: DigestSchema,
    contractDigest: DigestSchema,
});

export type GoldenRecordingMetadata = z.infer<typeof GoldenRecordingMetadataSchema>;

export type GoldenRecordingSet = Readonly<{
    provider: string;
    model: string;
    path: string;
    metadataPath: string;
    metadata: GoldenRecordingMetadata | null;
    byCaseId: ReadonlyMap<string, GoldenRecording>;
}>;

export function recordingsPath(provider: string, model: string): string {
    return join(goldenFixtureDirectory(), 'recordings', `${provider}-${model}.jsonl`);
}

export function recordingsMetadataPath(provider: string, model: string): string {
    return join(goldenFixtureDirectory(), 'recordings', `${provider}-${model}.metadata.json`);
}

export function loadGoldenRecordings(
    provider: string,
    model: string,
): GoldenRecordingSet {
    const path = recordingsPath(provider, model);
    const metadataPath = recordingsMetadataPath(provider, model);
    const byCaseId = new Map<string, GoldenRecording>();
    let metadata: GoldenRecordingMetadata | null = null;
    if (existsSync(path)) {
        if (!existsSync(metadataPath)) {
            throw new Error(`${path} exists without required metadata ${metadataPath}.`);
        }
        metadata = GoldenRecordingMetadataSchema.parse(
            JSON.parse(readFileSync(metadataPath, 'utf8')) as unknown,
        );
        if (metadata.provider !== provider || metadata.model !== model) {
            throw new Error(
                `${metadataPath} identifies ${metadata.provider}/${metadata.model}, expected `
                + `${provider}/${model}.`,
            );
        }
        const raw = readFileSync(path, 'utf8');
        for (const [index, line] of raw.split('\n').entries()) {
            const trimmed = line.trim();
            if (trimmed.length === 0) continue;
            const parsed = GoldenRecordingSchema.safeParse(JSON.parse(trimmed) as unknown);
            if (!parsed.success) {
                throw new Error(
                    `${path} line ${index + 1} is not a recording: ${parsed.error.message}`,
                );
            }
            if (byCaseId.has(parsed.data.caseId)) {
                throw new Error(
                    `${path} records case "${parsed.data.caseId}" twice.`,
                );
            }
            byCaseId.set(parsed.data.caseId, parsed.data);
        }
    } else if (existsSync(metadataPath)) {
        throw new Error(`${metadataPath} exists without recordings ${path}.`);
    }
    return Object.freeze({provider, model, path, metadataPath, metadata, byCaseId});
}

/**
 * The reason a case is skipped, or `null` when it can run. Every skip carries a
 * name so a shrinking corpus reads as a shrinking corpus in the test output
 * rather than as a green suite.
 */
export function recordingSkipReason(
    caseId: string,
    recordings: GoldenRecordingSet,
): string | null {
    if (recordings.byCaseId.has(caseId)) return null;
    return `no recorded ${recordings.provider}/${recordings.model} curator response for `
        + `"${caseId}" in ${recordings.path}; refresh it with the live suite `
        + '(SPROUT_MEMORY_GOLDEN_LIVE=1)';
}

export function recordedRatio(
    caseIds: readonly string[],
    recordings: GoldenRecordingSet,
): number {
    if (caseIds.length === 0) return 1;
    const recorded = caseIds.filter((id) => recordings.byCaseId.has(id)).length;
    return recorded / caseIds.length;
}

/**
 * Rewrites a recordings file in case order. Only the live suite calls this; the
 * offline suite never writes.
 */
export function writeGoldenRecordings(
    provider: string,
    model: string,
    recordings: readonly GoldenRecording[],
    metadata: GoldenRecordingMetadata,
): string {
    const path = recordingsPath(provider, model);
    const metadataPath = recordingsMetadataPath(provider, model);
    mkdirSync(dirname(path), {recursive: true});
    const lines = recordings.map(
        (recording) => JSON.stringify(GoldenRecordingSchema.parse(recording)),
    );
    const parsedMetadata = GoldenRecordingMetadataSchema.parse(metadata);
    if (parsedMetadata.provider !== provider || parsedMetadata.model !== model) {
        throw new Error(
            `Recording metadata identifies ${parsedMetadata.provider}/${parsedMetadata.model}, `
            + `expected ${provider}/${model}.`,
        );
    }
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
    writeFileSync(
        metadataPath,
        `${JSON.stringify(parsedMetadata, null, 2)}\n`,
        'utf8',
    );
    return path;
}
