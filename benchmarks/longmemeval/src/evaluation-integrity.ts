import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {
    type BenchmarkConfig,
    type DatasetName,
    type LongMemEvalQuestion,
} from './contracts';
import {
    BenchmarkManifestSchema,
    type BenchmarkManifest,
} from './artifacts';
import {
    assertSafeArtifactDirectory,
    assertSafeArtifactFile,
    readSafeArtifactFile,
} from './artifact-path-safety';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    ModelBindingsSchema,
    modelContractFingerprint,
    modelContractLabel,
    type ModelBindings,
} from './models';
import {ARTIFACTS_ROOT, resolveContainedPath} from './paths';
import {assertOutputLease, type OutputLease} from './output-lease';
import {
    currentSubjectAdapterContract,
    judgeAgentBundleContract,
} from './adapter-integrity';
import {canonicalJson, canonicalSha256} from './canonical-json';
import type {ManagedServerImageContract} from './docker';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const JUDGE_AGENT_NAME = 'longmemeval-judge' as const;
const JUDGE_ADAPTER_VERSION = 1 as const;

export const HypothesisSchema = z.object({
    question_id: z.string().min(1).max(256),
    hypothesis: z.string().min(1),
}).strict();

export const EvaluationSourceManifestSchema = BenchmarkManifestSchema;

const JudgeAdapterContractSchema = z.object({
    version: z.literal(JUDGE_ADAPTER_VERSION),
    hostAdapterSha256: z.string().regex(SHA256_PATTERN),
    imageJudgeBundleSha256: z.string().regex(SHA256_PATTERN),
}).strict();

const EvaluationContractMaterialSchema = z.object({
    version: z.literal(1),
    sourceRunFingerprint: z.string().regex(SHA256_PATTERN),
    sourceManifestSha256: z.string().regex(SHA256_PATTERN),
    sourceManifestFileSha256: z.string().regex(SHA256_PATTERN),
    datasetSha256: z.string().regex(SHA256_PATTERN),
    hypothesesSha256: z.string().regex(SHA256_PATTERN),
    models: ModelBindingsSchema,
    modelContractFingerprint: z.string().regex(SHA256_PATTERN),
    judgeRuntime: z.object({
        imageId: z.string().regex(IMAGE_ID_PATTERN),
        requestedRuntimeMode: z.enum(['configured', 'agent']),
        agentName: z.literal(JUDGE_AGENT_NAME),
    }).strict(),
    judgeAdapter: JudgeAdapterContractSchema,
}).strict();

export const SproutEvaluationContractSchema = EvaluationContractMaterialSchema.extend({
    fingerprint: z.string().regex(SHA256_PATTERN),
}).strict();

export const SproutEvaluationRecordSchema = HypothesisSchema.extend({
    benchmark_contract: SproutEvaluationContractSchema,
    autoeval_label: z.object({
        model: z.string().min(1),
        label: z.boolean(),
    }).strict(),
    sprout_judge: z.object({
        reason: z.string().min(1),
        runId: z.number().int().positive(),
        tokenUsage: z.object({
            inputTokens: z.number().int().nonnegative().nullable(),
            cachedInputTokens: z.number().int().nonnegative().nullable(),
            outputTokens: z.number().int().nonnegative().nullable(),
        }).strict().nullable(),
        requestedRuntimeMode: z.enum(['configured', 'agent']),
        actualRuntimeMode: z.enum(['direct', 'agent']),
        provider: z.string().min(1),
        model: z.string().min(1),
        reasoningEffort: z.string().min(1),
    }).strict(),
}).strict();

export type Hypothesis = z.infer<typeof HypothesisSchema>;
export type EvaluationSourceManifest = BenchmarkManifest;
export type SproutEvaluationContract = z.infer<typeof SproutEvaluationContractSchema>;
export type SproutEvaluationRecord = z.infer<typeof SproutEvaluationRecordSchema>;

export type EvaluationSource = Readonly<{
    hypothesesFile: string;
    outputFile: string;
    manifestFile: string;
    manifestSha256: string;
    manifestFileSha256: string;
    hypothesesSha256: string;
    hypotheses: readonly Hypothesis[];
    manifest: EvaluationSourceManifest;
}>;

export type PreparedSproutEvaluation = Readonly<{
    source: EvaluationSource;
    existingRecords: readonly SproutEvaluationRecord[];
    resume: boolean;
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'];
    modelContractFingerprint: string;
    expectedContract: SproutEvaluationContract;
    complete: boolean;
}>; 

const PREPARED_EVALUATIONS = new WeakSet<object>();
const LOADED_EVALUATION_SOURCES = new WeakSet<object>();

export function resolveSproutEvaluationOutputFile(hypotheses: string): string {
    const hypothesesFile = resolveContainedPath(ARTIFACTS_ROOT, hypotheses);
    const relative = path.relative(ARTIFACTS_ROOT, hypothesesFile);
    return resolveContainedPath(ARTIFACTS_ROOT, `${relative}.eval-results-sprout`);
}

export function resolveSproutEvaluationLeaseTarget(hypotheses: string): string {
    return path.dirname(resolveContainedPath(ARTIFACTS_ROOT, hypotheses));
}

export function loadEvaluationSource(options: Readonly<{
    hypotheses: string;
    datasetName: DatasetName;
    datasetSha256: string;
    questions: readonly LongMemEvalQuestion[];
    models: ModelBindings;
    writerLease: OutputLease;
}>): EvaluationSource {
    const hypothesesFile = resolveContainedPath(ARTIFACTS_ROOT, options.hypotheses);
    const leaseTarget = resolveSproutEvaluationLeaseTarget(options.hypotheses);
    assertOutputLease(options.writerLease, 'writer', leaseTarget);
    const outputFile = resolveSproutEvaluationOutputFile(options.hypotheses);
    const manifestFile = path.join(path.dirname(hypothesesFile), 'manifest.json');
    assertSafeArtifactDirectory(path.dirname(hypothesesFile));
    assertSafeArtifactFile(hypothesesFile);
    assertSafeArtifactFile(manifestFile);
    const hypothesesBytes = readSafeArtifactFile(hypothesesFile);
    const manifestBytes = readSafeArtifactFile(manifestFile);
    const hypotheses = parseJsonLines(hypothesesBytes.toString('utf8'), hypothesesFile, HypothesisSchema);
    const manifest = parseJsonDocument(
        manifestBytes.toString('utf8'),
        manifestFile,
        EvaluationSourceManifestSchema,
    );
    validateEvaluationSource({
        hypothesesBytes,
        hypotheses,
        manifest,
        datasetName: options.datasetName,
        datasetSha256: options.datasetSha256,
        questions: options.questions,
        models: options.models,
    });
    const source = Object.freeze({
        hypothesesFile,
        outputFile,
        manifestFile,
        manifestSha256: canonicalSha256(manifest),
        manifestFileSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        hypothesesSha256: createHash('sha256').update(hypothesesBytes).digest('hex'),
        hypotheses: Object.freeze([...hypotheses]),
        manifest,
    });
    LOADED_EVALUATION_SOURCES.add(source);
    return source;
}

export function prepareSproutEvaluation(options: Readonly<{
    hypotheses: string;
    datasetName: DatasetName;
    datasetSha256: string;
    questions: readonly LongMemEvalQuestion[];
    models: ModelBindings;
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'];
    imageContract: ManagedServerImageContract;
    source?: EvaluationSource;
    resume: boolean;
    writerLease: OutputLease;
}>): PreparedSproutEvaluation {
    const source = options.source ?? loadEvaluationSource(options);
    if (!LOADED_EVALUATION_SOURCES.has(source)) {
        throw new Error('Evaluation source was not produced by the integrity loader');
    }
    const expectedContract = buildSproutEvaluationContract({
        source,
        models: options.models,
        imageContract: options.imageContract,
        requestedRuntimeMode: options.requestedRuntimeMode,
    });
    let existingRecords: SproutEvaluationRecord[] = [];
    if (fs.existsSync(source.outputFile)) {
        assertSafeArtifactFile(source.outputFile);
        if (!options.resume) {
            throw new Error(`Judge result file already exists; pass --resume: ${source.outputFile}`);
        }
        existingRecords = parseJsonLines(
            readSafeArtifactFile(source.outputFile).toString('utf8'),
            source.outputFile,
            SproutEvaluationRecordSchema,
        );
        validateEvaluationRecordPrefix({
            source,
            records: existingRecords,
            models: options.models,
            requestedRuntimeMode: options.requestedRuntimeMode,
            expectedContract,
            complete: false,
        });
    }
    const prepared = Object.freeze({
        source,
        existingRecords: Object.freeze([...existingRecords]),
        resume: options.resume,
        requestedRuntimeMode: options.requestedRuntimeMode,
        modelContractFingerprint: modelContractFingerprint(options.models),
        expectedContract,
        complete: existingRecords.length === source.hypotheses.length,
    });
    PREPARED_EVALUATIONS.add(prepared);
    return prepared;
}

export function assertPreparedSproutEvaluation(
    prepared: PreparedSproutEvaluation,
    hypotheses: string,
    resume: boolean,
    models: ModelBindings,
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'],
    imageContract: ManagedServerImageContract,
    writerLease: OutputLease,
): void {
    if (!PREPARED_EVALUATIONS.has(prepared)) {
        throw new Error('Sprout evaluation input was not produced by the integrity preflight');
    }
    assertOutputLease(writerLease, 'writer', resolveSproutEvaluationLeaseTarget(hypotheses));
    const hypothesesFile = resolveContainedPath(ARTIFACTS_ROOT, hypotheses);
    if (
        prepared.source.hypothesesFile !== hypothesesFile
        || prepared.resume !== resume
        || prepared.requestedRuntimeMode !== requestedRuntimeMode
        || prepared.modelContractFingerprint !== modelContractFingerprint(models)
        || prepared.expectedContract.judgeRuntime.imageId !== imageContract.imageId
        || prepared.expectedContract.judgeAdapter.imageJudgeBundleSha256
            !== imageContract.judgeBundleSha256
    ) {
        throw new Error('Prepared Sprout evaluation input does not match this invocation');
    }
}

export function buildSproutEvaluationContract(options: Readonly<{
    source: EvaluationSource;
    models: ModelBindings;
    imageContract: ManagedServerImageContract;
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'];
}>): SproutEvaluationContract {
    const material = EvaluationContractMaterialSchema.parse({
        version: 1,
        sourceRunFingerprint: options.source.manifest.runFingerprint,
        sourceManifestSha256: options.source.manifestSha256,
        sourceManifestFileSha256: options.source.manifestFileSha256,
        datasetSha256: options.source.manifest.dataset.sha256,
        hypothesesSha256: options.source.hypothesesSha256,
        models: options.models,
        modelContractFingerprint: modelContractFingerprint(options.models),
        judgeRuntime: {
            imageId: options.imageContract.imageId,
            requestedRuntimeMode: options.requestedRuntimeMode,
            agentName: JUDGE_AGENT_NAME,
        },
        judgeAdapter: judgeAdapterContract(options.imageContract.judgeBundleSha256),
    });
    return SproutEvaluationContractSchema.parse({
        ...material,
        fingerprint: evaluationContractFingerprint(material),
    });
}

export function validateEvaluationRecordPrefix(options: Readonly<{
    source: EvaluationSource;
    records: readonly SproutEvaluationRecord[];
    models: ModelBindings;
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'];
    expectedContract?: SproutEvaluationContract;
    complete: boolean;
}>): void {
    assertEvaluationRecordSequence(options.source, options.records, options.complete);
    if (options.records.length === 0) {
        if (options.complete) throw new Error('Sprout judge results are empty');
        return;
    }
    const expected = options.expectedContract ?? options.records[0]!.benchmark_contract;
    assertEvaluationContractIntegrity({
        contract: expected,
        source: options.source,
        models: options.models,
        requestedRuntimeMode: options.requestedRuntimeMode,
    });
    for (const record of options.records) {
        if (canonicalJson(record.benchmark_contract) !== canonicalJson(expected)) {
            throw new Error(`Judge result ${record.question_id} has a different evaluation contract`);
        }
        if (record.autoeval_label.model !== modelContractLabel(options.models.judge)) {
            throw new Error(`Judge result ${record.question_id} has a different judge model label`);
        }
        if (
            record.sprout_judge.provider !== options.models.judge.provider
            || record.sprout_judge.model !== options.models.judge.model
            || record.sprout_judge.reasoningEffort !== options.models.judge.reasoningEffort
            || record.sprout_judge.requestedRuntimeMode !== options.requestedRuntimeMode
        ) {
            throw new Error(
                `Judge result ${record.question_id} has mismatched observed judge/runtime metadata`,
            );
        }
        const expectedActualMode = options.requestedRuntimeMode === 'configured' ? 'direct' : 'agent';
        if (record.sprout_judge.actualRuntimeMode !== expectedActualMode) {
            throw new Error(
                `Judge result ${record.question_id} has actual runtime mode `
                + `${record.sprout_judge.actualRuntimeMode}; expected ${expectedActualMode}`,
            );
        }
    }
}

export function parseSproutEvaluationRecords(file: string): SproutEvaluationRecord[] {
    assertSafeArtifactFile(file);
    return parseJsonLines(
        readSafeArtifactFile(file).toString('utf8'),
        file,
        SproutEvaluationRecordSchema,
    );
}

function validateEvaluationSource(options: Readonly<{
    hypothesesBytes: Buffer;
    hypotheses: readonly Hypothesis[];
    manifest: EvaluationSourceManifest;
    datasetName: DatasetName;
    datasetSha256: string;
    questions: readonly LongMemEvalQuestion[];
    models: ModelBindings;
}>): void {
    const {manifest} = options;
    if (manifest.dataset.name !== options.datasetName) {
        throw new Error(
            `Source manifest dataset is ${manifest.dataset.name}; expected ${options.datasetName}`,
        );
    }
    if (manifest.dataset.sha256 !== options.datasetSha256) {
        throw new Error(
            `Source manifest dataset SHA-256 does not match the currently loaded dataset: `
            + `${manifest.dataset.sha256} != ${options.datasetSha256}`,
        );
    }
    assertUnique(options.questions.map((question) => question.question_id), 'dataset question_id');
    assertUnique(manifest.dataset.selectedQuestionIds, 'selected question_id');
    assertUnique(options.hypotheses.map((entry) => entry.question_id), 'hypothesis question_id');
    const selectedIds = manifest.dataset.selectedQuestionIds;
    if (
        manifest.dataset.questionCount !== selectedIds.length
        || manifest.results.length !== selectedIds.length
        || options.hypotheses.length !== selectedIds.length
        || manifest.totals.completed !== selectedIds.length
        || manifest.totals.failed !== 0
    ) {
        throw new Error(
            'Source run is incomplete: selected questions, results, hypotheses, completed total, '
            + 'and zero failed questions must describe the same complete set',
        );
    }
    const references = new Map(options.questions.map((question) => [question.question_id, question]));
    for (const [index, questionId] of selectedIds.entries()) {
        const result = manifest.results[index]!;
        const hypothesis = options.hypotheses[index]!;
        const reference = references.get(questionId);
        if (reference === undefined) {
            throw new Error(`Selected question_id is not present in the current dataset: ${questionId}`);
        }
        if (result.questionId !== questionId || hypothesis.question_id !== questionId) {
            throw new Error(`Source result/hypothesis order differs at selected index ${index}`);
        }
        if (result.runFingerprint !== manifest.runFingerprint) {
            throw new Error(`Source result ${questionId} has a different run fingerprint`);
        }
        if (result.questionType !== reference.question_type) {
            throw new Error(`Source result ${questionId} has a different question type`);
        }
        if (canonicalJson(result.referenceAnswer) !== canonicalJson(reference.answer)) {
            throw new Error(`Source result ${questionId} has a different reference answer`);
        }
        if (result.hypothesis !== hypothesis.hypothesis) {
            throw new Error(`Source result ${questionId} differs from hypotheses.jsonl`);
        }
    }
    const canonicalHypotheses = `${options.hypotheses.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
    if (!options.hypothesesBytes.equals(Buffer.from(canonicalHypotheses, 'utf8'))) {
        throw new Error('hypotheses.jsonl is not the exact canonical ordered projection of source results');
    }
    const artifactModelFingerprint = modelContractFingerprint(manifest.sprout.models);
    const currentModelFingerprint = modelContractFingerprint(options.models);
    if (manifest.sprout.modelContractFingerprint !== artifactModelFingerprint) {
        throw new Error('Source manifest has a stale model contract fingerprint');
    }
    if (artifactModelFingerprint !== currentModelFingerprint) {
        throw new Error('Hypotheses were produced with a different models.json contract');
    }
    if (canonicalJson(manifest.sprout.retrieval) !== canonicalJson(LONGMEM_RETRIEVAL_CONTRACT)) {
        throw new Error('Hypotheses were not produced under the required FTS-only retrieval contract');
    }
}

function assertEvaluationRecordSequence(
    source: EvaluationSource,
    records: readonly SproutEvaluationRecord[],
    complete: boolean,
): void {
    assertUnique(records.map((record) => record.question_id), 'judge result question_id');
    if (records.length > source.hypotheses.length) {
        throw new Error('Judge result count exceeds the complete source hypothesis set');
    }
    if (complete && records.length !== source.hypotheses.length) {
        throw new Error(
            `Judge result set is incomplete: ${records.length}/${source.hypotheses.length}`,
        );
    }
    for (const [index, record] of records.entries()) {
        const hypothesis = source.hypotheses[index]!;
        if (
            record.question_id !== hypothesis.question_id
            || record.hypothesis !== hypothesis.hypothesis
        ) {
            throw new Error(`Judge results are not an exact ordered prefix at index ${index}`);
        }
    }
}

function assertEvaluationContractIntegrity(options: Readonly<{
    contract: SproutEvaluationContract;
    source: EvaluationSource;
    models: ModelBindings;
    requestedRuntimeMode: BenchmarkConfig['sprout']['runtimeMode'];
}>): void {
    const contract = SproutEvaluationContractSchema.parse(options.contract);
    const {fingerprint, ...materialInput} = contract;
    const material = EvaluationContractMaterialSchema.parse(materialInput);
    if (fingerprint !== evaluationContractFingerprint(material)) {
        throw new Error('Judge evaluation contract fingerprint is stale or invalid');
    }
    if (
        contract.sourceRunFingerprint !== options.source.manifest.runFingerprint
        || contract.sourceManifestSha256 !== options.source.manifestSha256
        || contract.sourceManifestFileSha256 !== options.source.manifestFileSha256
        || contract.datasetSha256 !== options.source.manifest.dataset.sha256
        || contract.hypothesesSha256 !== options.source.hypothesesSha256
    ) {
        throw new Error('Judge evaluation contract does not match its source run and hypotheses');
    }
    const expectedModelFingerprint = modelContractFingerprint(options.models);
    if (
        contract.modelContractFingerprint !== expectedModelFingerprint
        || canonicalJson(contract.models) !== canonicalJson(options.models)
    ) {
        throw new Error('Judge evaluation contract does not contain the current full model contract');
    }
    if (contract.judgeRuntime.requestedRuntimeMode !== options.requestedRuntimeMode) {
        throw new Error('Judge evaluation contract has a different requested runtime mode');
    }
    if (
        canonicalJson(contract.judgeAdapter)
        !== canonicalJson(judgeAdapterContract(contract.judgeAdapter.imageJudgeBundleSha256))
    ) {
        throw new Error('Judge evaluation contract belongs to a different judge adapter or prompt');
    }
}

function judgeAdapterContract(
    imageJudgeBundleSha256: string,
): z.infer<typeof JudgeAdapterContractSchema> {
    const localBundle = judgeAgentBundleContract();
    if (localBundle.sha256 !== imageJudgeBundleSha256) {
        throw new Error(
            `Judge image bundle differs from the current judge agent: `
            + `${imageJudgeBundleSha256} != ${localBundle.sha256}`,
        );
    }
    return {
        version: JUDGE_ADAPTER_VERSION,
        hostAdapterSha256: currentSubjectAdapterContract().sha256,
        imageJudgeBundleSha256,
    };
}

function evaluationContractFingerprint(
    material: z.infer<typeof EvaluationContractMaterialSchema>,
): string {
    return canonicalSha256(material);
}

function parseJsonDocument<T>(source: string, file: string, schema: z.ZodType<T>): T {
    try {
        return schema.parse(JSON.parse(source) as unknown);
    } catch (error) {
        throw new Error(
            `Invalid JSON document ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

function parseJsonLines<T>(source: string, file: string, schema: z.ZodType<T>): T[] {
    return source
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line, index) => {
            try {
                return schema.parse(JSON.parse(line) as unknown);
            } catch (error) {
                throw new Error(
                    `Invalid JSONL record ${index + 1} in ${file}: `
                    + `${error instanceof Error ? error.message : String(error)}`,
                );
            }
        });
}

function assertUnique(values: readonly string[], label: string): void {
    const seen = new Set<string>();
    for (const value of values) {
        if (seen.has(value)) throw new Error(`Duplicate ${label}: ${value}`);
        seen.add(value);
    }
}
