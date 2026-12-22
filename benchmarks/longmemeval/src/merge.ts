import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    ArtifactStore,
    BENCHMARK_SCHEMA_VERSION,
    BenchmarkManifestSchema,
    type BenchmarkManifest,
    type QuestionResult,
} from './artifacts';
import {ARTIFACTS_ROOT, resolveContainedPath} from './paths';
import {modelContractFingerprint} from './models';
import {
    acquireOutputLease,
    assertOutputLeaseTarget,
    type OutputLease,
} from './output-lease';
import {readSafeArtifactFile} from './artifact-path-safety';
import {sealBenchmarkRunContract} from './run-integrity';
import {canonicalJson} from './canonical-json';

const CampaignManifestSchema = BenchmarkManifestSchema;

type Shard = {
    output: string;
    manifest: BenchmarkManifest;
    results: QuestionResult[];
};

export function mergeBenchmarkRuns(options: {
    inputs: readonly string[];
    output: string;
    writerLease?: OutputLease;
}): BenchmarkManifest {
    if (path.isAbsolute(options.output)) throw new Error('--output must be relative to .artifacts');
    const outputDirectory = resolveContainedPath(ARTIFACTS_ROOT, options.output);
    const lease = options.writerLease ?? acquireOutputLease('writer', outputDirectory);
    const ownsLease = options.writerLease === undefined;
    assertOutputLeaseTarget(lease, outputDirectory);
    try {
        return mergeBenchmarkRunsWithLease(options);
    } finally {
        if (ownsLease) lease.release();
    }
}

function mergeBenchmarkRunsWithLease(options: {
    inputs: readonly string[];
    output: string;
}): BenchmarkManifest {
    if (options.inputs.length < 1) throw new Error('Merge requires at least one --input run');
    const shards = options.inputs.map(loadShard);
    assertCompatible(shards);
    const first = shards[0];
    if (first === undefined) throw new Error('Merge inputs are empty');
    const shardResults: QuestionResult[] = [];
    const selectedQuestionIds: string[] = [];
    const seen = new Set<string>();
    for (const shard of shards) {
        for (const result of shard.results) {
            if (seen.has(result.questionId)) {
                throw new Error(`Duplicate question across merge inputs: ${result.questionId}`);
            }
            if (result.error !== null) {
                throw new Error(`Cannot merge failed question ${result.questionId}: ${result.error}`);
            }
            seen.add(result.questionId);
            selectedQuestionIds.push(result.questionId);
            shardResults.push(result);
        }
    }
    const runContract = campaignRunContract(shards, selectedQuestionIds);
    const runFingerprint = runContract.fingerprint;
    const results = shardResults.map((result): QuestionResult => ({
        ...result,
        runFingerprint,
    }));
    const manifest: BenchmarkManifest = {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        runId: `campaign-${randomUUID()}`,
        createdAt: shards.map((shard) => shard.manifest.createdAt).sort()[0] ?? new Date().toISOString(),
        completedAt: shards.map((shard) => shard.manifest.completedAt).sort().at(-1) ?? new Date().toISOString(),
        upstreamCommit: first.manifest.upstreamCommit,
        runFingerprint,
        runContract,
        dataset: {
            name: first.manifest.dataset.name,
            sha256: first.manifest.dataset.sha256,
            questionCount: results.length,
            selectedQuestionIds,
            selectionStrategy: first.manifest.dataset.selectionStrategy,
        },
        sprout: first.manifest.sprout,
        totals: sumTotals(shards),
        results,
        campaign: {
            resumable: false,
            checkpointStorage: 'source_shards',
            shardCount: shards.length,
            shards: shards.map((shard) => ({
                output: shard.output,
                runId: shard.manifest.runId,
                runFingerprint: shard.manifest.runFingerprint,
                questionCount: shard.results.length,
            })),
        },
    };
    const store = new ArtifactStore(options.output, false);
    store.finalize(manifest);
    return manifest;
}

function loadShard(output: string): Shard {
    if (path.isAbsolute(output)) throw new Error('--input must be relative to .artifacts');
    const directory = resolveContainedPath(ARTIFACTS_ROOT, output);
    const manifestFile = path.join(directory, 'manifest.json');
    if (!fs.existsSync(manifestFile)) throw new Error(`Shard manifest not found: ${manifestFile}`);
    const parsedManifest = CampaignManifestSchema.parse(
        JSON.parse(readSafeArtifactFile(manifestFile).toString('utf8')) as unknown,
    );
    const store = new ArtifactStore(output, true);
    const manifest = store.loadManifest(parsedManifest.runContract);
    if (manifest === null || canonicalJson(manifest) !== canonicalJson(parsedManifest)) {
        throw new Error(`Shard ${output} manifest changed during integrity verification`);
    }
    const expectedModelFingerprint = modelContractFingerprint(manifest.sprout.models);
    if (manifest.sprout.modelContractFingerprint !== expectedModelFingerprint) {
        throw new Error(`Shard ${output} has a stale model contract fingerprint`);
    }
    if (manifest.totals.failed !== 0 || manifest.totals.completed !== manifest.dataset.questionCount) {
        throw new Error(`Shard ${output} is incomplete or contains failed questions`);
    }
    if (manifest.dataset.selectedQuestionIds.length !== manifest.dataset.questionCount) {
        throw new Error(`Shard ${output} has inconsistent selected-question metadata`);
    }
    const results = manifest.dataset.selectedQuestionIds.map((questionId) => {
        const result = store.load(questionId, manifest.runFingerprint);
        if (result === null) throw new Error(`Shard ${output} is missing checkpoint ${questionId}`);
        return result;
    });
    if (canonicalJson(results) !== canonicalJson(manifest.results)) {
        throw new Error(`Shard ${output} checkpoints differ from its sealed manifest results`);
    }
    return {output, manifest, results};
}

function assertCompatible(shards: readonly Shard[]): void {
    const first = shards[0];
    if (first === undefined) return;
    const expected = compatibilityKey(first.manifest);
    for (const shard of shards.slice(1)) {
        if (compatibilityKey(shard.manifest) !== expected) {
            throw new Error(`Shard ${shard.output} uses a different dataset, runtime image, or Sprout contract`);
        }
    }
}

function compatibilityKey(manifest: BenchmarkManifest): string {
    const material = manifest.runContract.material;
    return canonicalJson({
        ...material,
        dataset: {...material.dataset, selectedQuestionIds: []},
        campaignShards: null,
    });
}

function campaignRunContract(
    shards: readonly Shard[],
    selectedQuestionIds: string[],
) {
    const first = shards[0];
    if (first === undefined) throw new Error('Campaign cannot seal an empty shard set');
    const firstMaterial = first.manifest.runContract.material;
    return sealBenchmarkRunContract({
        ...firstMaterial,
        kind: 'campaign',
        dataset: {...firstMaterial.dataset, selectedQuestionIds},
        campaignShards: shards.map((shard) => ({
            output: shard.output,
            runFingerprint: shard.manifest.runFingerprint,
            selectedQuestionIds: shard.manifest.dataset.selectedQuestionIds,
        })),
    });
}

function sumTotals(shards: readonly Shard[]): BenchmarkManifest['totals'] {
    const totals: BenchmarkManifest['totals'] = {
        completed: 0,
        failed: 0,
        tokens: emptyTokenTotals(),
        formationTokens: emptyTokenTotals(),
        formation: {
            sourceSessionsProcessed: 0,
            sourceMessagesProcessed: 0,
            turnsProcessed: 0,
            jobsCompleted: 0,
            jobsFailed: 0,
            jobsSkipped: 0,
            modelCalls: 0,
            modelCallCountIncompleteReports: 0,
            localRepairs: 0,
            candidatesExtracted: 0,
            graphEntriesPublished: 0,
            preAnswerMemoryEntries: 0,
            preAnswerFactEntries: 0,
            finalMemoryEntries: 0,
            finalFactEntries: 0,
        },
        consolidation: {
            conversationsExpected: 0,
            jobsCompleted: 0,
            jobsFailed: 0,
            graphEntriesPublished: 0,
        },
        memoryContract: {passed: 0, failed: 0, notRun: 0},
        memoryPreparation: {
            turns: 0,
            completed: 0,
            failed: 0,
            hitsFound: 0,
            hitsInjected: 0,
            injectedBytes: 0,
        },
    };
    for (const shard of shards) {
        const source = shard.manifest.totals;
        totals.completed += source.completed;
        totals.failed += source.failed;
        addTokenTotals(totals.tokens, source.tokens);
        addTokenTotals(totals.formationTokens, source.formationTokens);
        for (const key of Object.keys(totals.formation) as Array<keyof typeof totals.formation>) {
            totals.formation[key] += source.formation[key];
        }
        for (const key of Object.keys(totals.consolidation) as Array<keyof typeof totals.consolidation>) {
            totals.consolidation[key] += source.consolidation[key];
        }
        for (const key of Object.keys(totals.memoryContract) as Array<keyof typeof totals.memoryContract>) {
            totals.memoryContract[key] += source.memoryContract[key];
        }
        for (const key of Object.keys(totals.memoryPreparation) as Array<keyof typeof totals.memoryPreparation>) {
            totals.memoryPreparation[key] += source.memoryPreparation[key];
        }
    }
    return totals;
}

function emptyTokenTotals(): BenchmarkManifest['totals']['tokens'] {
    return {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
}

function addTokenTotals(
    target: BenchmarkManifest['totals']['tokens'],
    source: BenchmarkManifest['totals']['tokens'],
): void {
    target.inputTokens += source.inputTokens;
    target.cachedInputTokens += source.cachedInputTokens;
    target.outputTokens += source.outputTokens;
    target.incompleteReports += source.incompleteReports;
}
