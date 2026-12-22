import {createHash} from 'node:crypto';
import {
    ADAPTER_SCHEMA_VERSION,
    ARTIFACT_SCHEMA_VERSION,
    CONTRACT_ITEMS,
    ContractFlagsSchema,
    RunManifestSchema,
    type CaseId,
    type ContractFlags,
    type ContractItem,
    type ModelBindings,
    type RetrievalProfile,
    type RunManifest,
} from './contracts';

export type RunManifestInput = {
    runId: string;
    startedAt: string;
    completedAt: string | null;
    tier: 'smoke' | 'nightly' | 'release';
    retrievalProfile: RetrievalProfile;
    dataset: {
        name: string;
        vocabulary: 'synthetic' | 'real-team';
        sha256: string;
        fixtureCount: number;
        caseIds: CaseId[];
    };
    sprout: {
        image: string;
        imageId: string;
        imageDigest: string;
        agentOverlayDigest: string;
    };
    contractFlags: ContractFlags;
    models: ModelBindings;
};

export function buildRunManifest(input: RunManifestInput): RunManifest {
    const identity = {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        adapterSchemaVersion: ADAPTER_SCHEMA_VERSION,
        tier: input.tier,
        retrievalProfile: input.retrievalProfile,
        provider: 'codex' as const,
        dataset: input.dataset,
        sprout: input.sprout,
        contractFlags: ContractFlagsSchema.parse(input.contractFlags),
        models: input.models,
    };
    return RunManifestSchema.parse({
        ...identity,
        runId: input.runId,
        startedAt: input.startedAt,
        completedAt: input.completedAt,
        runFingerprint: fingerprint(identity),
    });
}

export function computeRunFingerprint(manifest: Omit<RunManifest, 'runFingerprint' | 'runId' | 'startedAt' | 'completedAt'>): string {
    return fingerprint(manifest);
}

export function assertManifestIntegrity(manifest: RunManifest): void {
    const parsed = RunManifestSchema.parse(manifest);
    const identity = {
        schemaVersion: parsed.schemaVersion,
        adapterSchemaVersion: parsed.adapterSchemaVersion,
        tier: parsed.tier,
        retrievalProfile: parsed.retrievalProfile,
        provider: parsed.provider,
        dataset: parsed.dataset,
        sprout: parsed.sprout,
        contractFlags: parsed.contractFlags,
        models: parsed.models,
    };
    const expected = computeRunFingerprint(identity);
    if (parsed.runFingerprint !== expected) {
        throw new Error(`Manifest fingerprint is stale: expected ${expected}, received ${parsed.runFingerprint}`);
    }
}

export function contractFlagsFromActive(active: ReadonlySet<ContractItem>): ContractFlags {
    return ContractFlagsSchema.parse(Object.fromEntries(
        CONTRACT_ITEMS.map((item) => [item, active.has(item)]),
    ));
}

export function assertMatchingFingerprint(
    expected: Pick<RunManifest, 'runFingerprint'>,
    candidate: Pick<RunManifest, 'runFingerprint'>,
): void {
    if (candidate.runFingerprint !== expected.runFingerprint) {
        throw new Error(
            `Run fingerprint mismatch: expected ${expected.runFingerprint}, received ${candidate.runFingerprint}`,
        );
    }
}

export function fingerprint(value: unknown): string {
    return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === 'object') {
        const record = value as Readonly<Record<string, unknown>>;
        const output: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const item = record[key];
            if (item !== undefined) output[key] = canonicalize(item);
        }
        return output;
    }
    return value;
}
