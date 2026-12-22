import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {
    EvalFormationByJobPresentResponseSchema,
    EvalFormationDrainJobSchema,
    EvalFormationDrainResponseSchema,
    EvalFormationExactPhaseSchema,
    EvalFormationPhaseSchema,
    EvalMemoryEntrySchema,
    MemoryPreparationTraceSchema,
    type BenchmarkConfig,
    type DatasetName,
    type LongMemEvalQuestion,
    type TokenTotals,
} from './contracts';
import {
    resolveSproutEvaluationLeaseTarget,
} from './sprout-evaluator';
import {
    loadEvaluationSource,
    parseSproutEvaluationRecords,
    validateEvaluationRecordPrefix,
    type SproutEvaluationRecord,
} from './evaluation-integrity';
import {addTokenUsage, emptyTokenTotals} from './tokens';
import {questionStratum, type QuestionStratum} from './dataset';
import {
    LongMemRetrievalContractSchema,
    ModelBindingsSchema,
    type ModelBindings,
} from './models';
import {
    atomicWriteArtifactFile,
    ensureSafeArtifactDirectory,
    readSafeArtifactFile,
} from './artifact-path-safety';
import {
    acquireOutputLease,
    assertOutputLease,
    type OutputLease,
} from './output-lease';
import {BenchmarkManifestSchema, type QuestionResult} from './artifacts';
import {ARTIFACTS_ROOT, resolveContainedPath} from './paths';
import {safeDiagnosticText} from './diagnostics';

const ManifestSummarySchema = z.object({
    runId: z.string(),
    runFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    createdAt: z.string(),
    completedAt: z.string(),
    upstreamCommit: z.string().nullable(),
    dataset: z.object({
        name: z.string(),
        sha256: z.string(),
        questionCount: z.number().int(),
        selectionStrategy: z.enum(['deterministic_stratified', 'per_stratum']).optional(),
    }).passthrough(),
    sprout: z.object({
        agentName: z.string(),
        provider: z.string(),
        runtimeMode: z.string(),
        credentialKind: z.string(),
        serverMode: z.string(),
        models: ModelBindingsSchema.optional(),
        modelContractFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
        retrieval: LongMemRetrievalContractSchema.optional(),
        consolidationInactivityMs: z.number().int().positive().optional(),
        image: z.string().optional(),
        imageId: z.string().optional(),
    }).passthrough(),
    totals: z.object({
        completed: z.number().int(),
        failed: z.number().int(),
        tokens: z.object({
            inputTokens: z.number().int().nonnegative(),
            cachedInputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            incompleteReports: z.number().int().nonnegative(),
        }).strict(),
        formationTokens: z.object({
            inputTokens: z.number().int().nonnegative(),
            cachedInputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            incompleteReports: z.number().int().nonnegative(),
        }).strict().optional(),
        formation: z.object({
            sourceSessionsProcessed: z.number().int().nonnegative(),
            sourceMessagesProcessed: z.number().int().nonnegative(),
            turnsProcessed: z.number().int().nonnegative(),
            jobsCompleted: z.number().int().nonnegative(),
            jobsFailed: z.number().int().nonnegative(),
            jobsSkipped: z.number().int().nonnegative().optional(),
            modelCalls: z.number().int().nonnegative(),
            modelCallCountIncompleteReports: z.number().int().nonnegative(),
            localRepairs: z.number().int().nonnegative(),
            candidatesExtracted: z.number().int().nonnegative(),
            graphEntriesPublished: z.number().int().nonnegative(),
            preAnswerMemoryEntries: z.number().int().nonnegative().optional(),
            preAnswerFactEntries: z.number().int().nonnegative().optional(),
            finalMemoryEntries: z.number().int().nonnegative(),
            finalFactEntries: z.number().int().nonnegative(),
        }).strict().optional(),
        consolidation: z.object({
            conversationsExpected: z.number().int().nonnegative(),
            jobsCompleted: z.number().int().nonnegative(),
            jobsFailed: z.number().int().nonnegative(),
            graphEntriesPublished: z.number().int().nonnegative(),
        }).strict().optional(),
        memoryContract: z.object({
            passed: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative(),
            notRun: z.number().int().nonnegative(),
        }).strict().optional(),
        memoryPreparation: z.object({
            turns: z.number().int().nonnegative(),
            completed: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative(),
            hitsFound: z.number().int().nonnegative(),
            hitsInjected: z.number().int().nonnegative(),
            injectedBytes: z.number().int().nonnegative(),
        }).strict().optional(),
    }).passthrough(),
    campaign: z.object({
        resumable: z.literal(false).optional(),
        checkpointStorage: z.literal('source_shards').optional(),
        shardCount: z.number().int().positive(),
        shards: z.array(z.object({
            output: z.string(),
            runId: z.string(),
            runFingerprint: z.string(),
            questionCount: z.number().int().positive(),
        }).strict()).min(1),
    }).strict().optional(),
    results: z.array(z.object({
        questionId: z.string(),
        durationMs: z.number().int().nonnegative(),
        memoryToolCalls: z.record(z.string(), z.number().int().nonnegative()),
        formationTokens: z.object({
            inputTokens: z.number().int().nonnegative(),
            cachedInputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            incompleteReports: z.number().int().nonnegative(),
        }).strict().optional(),
        formationJobs: z.array(z.object({
            jobId: z.string().optional(),
            sourceRunId: z.number().int().positive(),
            status: z.enum(['completed', 'failed', 'skipped']).optional(),
            skipReason: z.string().nullable().optional(),
            errorCode: z.string().max(128).nullable().optional(),
            errorMessage: z.string().max(2_000).nullable().optional(),
            curatorVersion: z.string().optional(),
            reconcileModel: z.string().optional(),
            sourceModel: z.string().optional(),
            sourceReasoningEffort: z.string().nullable().optional(),
            memoryDefinitionDigest: z.string().optional(),
            extractedCandidates: z.number().int().nonnegative(),
            publishedGraphEntries: z.number().int().nonnegative(),
            attempts: z.number().int().nonnegative(),
            decisionCounts: z.object({
                ADD: z.number().int().nonnegative(),
                UPDATE: z.number().int().nonnegative(),
                NOOP: z.number().int().nonnegative(),
                INVALIDATE: z.number().int().nonnegative(),
            }).strict().optional(),
            evidenceRegistry: z.object({
                version: z.literal(1),
                entries: z.array(z.object({
                    kind: z.enum(['message', 'agent_run']),
                    ref: z.string(),
                    runId: z.string().optional(),
                    messageId: z.string().optional(),
                    sessionNumber: z.number().int().positive().optional(),
                    messageNumber: z.number().int().positive().optional(),
                    author: z.object({ref: z.string()}).passthrough().optional(),
                }).passthrough()),
            }).strict().optional(),
            candidates: z.array(z.object({
                ref: z.string(),
                entity: z.string(),
                evidenceRefs: z.array(z.string()),
                subjectRefs: z.array(z.string()),
                externalEvidence: z.array(z.unknown()),
            }).strict()).optional(),
            decisions: z.array(z.object({
                ref: z.string(),
                action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
            }).strict()).optional(),
            records: z.array(z.object({
                ref: z.string(),
                action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
                outcome: z.enum([
                    'added',
                    'updated',
                    'invalidated',
                    'noop',
                    'blocked_foreign',
                    'unknown_target',
                    'unknown_claim',
                ]),
                reason: z.enum(['changed', 'wrong']).optional(),
            }).strict()).optional(),
            phases: z.array(z.union([
                EvalFormationPhaseSchema,
                EvalFormationExactPhaseSchema,
            ])),
            durationMs: z.number().int().nonnegative().nullable().optional(),
        }).passthrough()).optional(),
        memoryEntries: z.array(z.object({
            entity: z.string(),
            id: z.string(),
            system: z.record(z.string(), z.unknown()).optional(),
            data: z.record(z.string(), z.unknown()),
            createdAt: z.string(),
            updatedAt: z.string(),
        }).passthrough()).optional(),
        agentToolCalls: z.array(z.object({
            runId: z.number().int().positive(),
            phase: z.enum(['source_turn', 'answer']),
            sessionIndex: z.number().int().nonnegative().nullable(),
            sequence: z.number().int().nonnegative(),
            agentName: z.string(),
            toolName: z.string(),
            status: z.string(),
            errorType: z.string().nullable(),
            durationMs: z.number().int().nonnegative().nullable(),
            params: z.unknown(),
            response: z.unknown(),
            createdAt: z.string(),
        }).strict()).optional(),
        memoryPreparations: z.array(MemoryPreparationTraceSchema.extend({
            runId: z.number().int().positive(),
            phase: z.enum(['source_turn', 'answer']),
            sessionIndex: z.number().int().nonnegative().nullable(),
            turnId: z.string().nullable(),
        }).strict()).optional(),
        formationTurns: z.array(z.object({
            turnId: z.string(),
            sourceSessionId: z.string(),
            datasetSessionIndex: z.number().int().nonnegative(),
            processedSessionIndex: z.number().int().nonnegative(),
            turnIndex: z.number().int().nonnegative(),
            runId: z.number().int().positive(),
            continuationId: z.string(),
            observedAt: z.string(),
            messages: z.array(z.object({
                messageId: z.string(),
                sourceSessionId: z.string(),
                datasetSessionIndex: z.number().int().nonnegative(),
                processedSessionIndex: z.number().int().nonnegative(),
                messageIndex: z.number().int().nonnegative(),
                turnId: z.string(),
                role: z.enum(['user', 'assistant']),
                content: z.string(),
                observedAt: z.string(),
                hasAnswer: z.boolean(),
            }).strict()).min(1),
            generatedAssistant: z.object({
                content: z.string(),
                tokenUsage: z.object({
                    inputTokens: z.number().int().nonnegative().nullable(),
                    cachedInputTokens: z.number().int().nonnegative().nullable(),
                    outputTokens: z.number().int().nonnegative().nullable(),
                }).strict().nullable(),
            }).strict().nullable(),
            memoryPreparation: MemoryPreparationTraceSchema,
            formationJob: z.object({
                jobId: z.string().optional(),
                sourceRunId: z.number().int().positive(),
                status: z.enum(['completed', 'failed', 'skipped']),
                skipReason: z.string().nullable().optional(),
                errorCode: z.string().max(128).nullable().optional(),
                errorMessage: z.string().max(2_000).nullable().optional(),
                curatorVersion: z.string().optional(),
                reconcileModel: z.string().optional(),
                sourceModel: z.string().optional(),
                sourceReasoningEffort: z.string().nullable().optional(),
                memoryDefinitionDigest: z.string().optional(),
                attempts: z.number().int().nonnegative(),
                extractedCandidates: z.number().int().nonnegative(),
                decisionCounts: z.object({
                    ADD: z.number().int().nonnegative(),
                    UPDATE: z.number().int().nonnegative(),
                    NOOP: z.number().int().nonnegative(),
                    INVALIDATE: z.number().int().nonnegative(),
                }).strict(),
                evidenceRegistry: z.object({
                    version: z.literal(1),
                    entries: z.array(z.object({
                        kind: z.enum(['message', 'agent_run']),
                        ref: z.string(),
                        runId: z.string().optional(),
                        messageId: z.string().optional(),
                        sessionNumber: z.number().int().positive().optional(),
                        messageNumber: z.number().int().positive().optional(),
                        author: z.object({ref: z.string()}).passthrough().optional(),
                    }).passthrough()),
                }).strict().optional(),
                candidates: z.array(z.object({
                    ref: z.string(),
                    entity: z.string(),
                    evidenceRefs: z.array(z.string()),
                    subjectRefs: z.array(z.string()),
                    externalEvidence: z.array(z.unknown()),
                }).strict()).optional(),
                decisions: z.array(z.object({
                    ref: z.string(),
                    action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
                }).strict()).optional(),
                records: z.array(z.object({
                    ref: z.string(),
                    action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
                    outcome: z.enum([
                        'added',
                        'updated',
                        'invalidated',
                        'noop',
                        'blocked_foreign',
                        'unknown_target',
                        'unknown_claim',
                    ]),
                    reason: z.enum(['changed', 'wrong']).optional(),
                }).strict()).optional(),
                phases: z.array(z.union([
                    EvalFormationPhaseSchema,
                    EvalFormationExactPhaseSchema,
                ])),
                publishedGraphEntries: z.number().int().nonnegative(),
                durationMs: z.number().int().nonnegative().nullable(),
            }).strict(),
            memoryChanges: z.array(z.object({
                action: z.enum(['created', 'updated', 'removed']),
                entry: z.object({
                    entity: z.string(),
                    id: z.string(),
                    system: z.record(z.string(), z.unknown()).optional(),
                    data: z.record(z.string(), z.unknown()),
                    createdAt: z.string(),
                    updatedAt: z.string(),
                }).passthrough(),
                previous: z.object({
                    entity: z.string(),
                    id: z.string(),
                    system: z.record(z.string(), z.unknown()).optional(),
                    data: z.record(z.string(), z.unknown()),
                    createdAt: z.string(),
                    updatedAt: z.string(),
                }).passthrough().nullable(),
            }).strict()),
            memoryEntryCountAfter: z.number().int().nonnegative(),
        }).strict()).optional(),
        consolidation: EvalFormationDrainResponseSchema.omit({jobs: true}).extend({
            drainJobs: z.array(EvalFormationDrainJobSchema),
            jobs: z.array(EvalFormationByJobPresentResponseSchema.safeExtend({
                jobKind: z.literal('consolidation'),
                conversationKey: z.string(),
                consolidationModel: z.string(),
                admission: z.null(),
            })),
            expectedConversations: z.number().int().nonnegative(),
            memoryChanges: z.array(z.object({
                action: z.enum(['created', 'updated', 'removed']),
                entry: EvalMemoryEntrySchema,
                previous: EvalMemoryEntrySchema.nullable(),
            }).strict()),
            memoryEntryCountAfter: z.number().int().nonnegative(),
        }).strict().nullable().optional(),
        answerMemoryContract: z.object({
            preparation: z.enum(['passed', 'failed', 'not_run']),
            anchoredRecall: z.enum(['passed', 'failed', 'not_run']),
            issues: z.array(z.string()),
        }).strict().optional(),
        postAnswerMemoryEntries: z.array(z.object({
            entity: z.string(),
            id: z.string(),
            system: z.record(z.string(), z.unknown()).optional(),
            data: z.record(z.string(), z.unknown()),
            createdAt: z.string(),
            updatedAt: z.string(),
        }).passthrough()).optional(),
        answerMemoryChanges: z.array(z.object({
            action: z.enum(['created', 'updated', 'removed']),
            entry: z.object({
                entity: z.string(),
                id: z.string(),
                system: z.record(z.string(), z.unknown()).optional(),
                data: z.record(z.string(), z.unknown()),
                createdAt: z.string(),
                updatedAt: z.string(),
            }).passthrough(),
            previous: z.object({
                entity: z.string(),
                id: z.string(),
                system: z.record(z.string(), z.unknown()).optional(),
                data: z.record(z.string(), z.unknown()),
                createdAt: z.string(),
                updatedAt: z.string(),
            }).passthrough().nullable(),
        }).strict()).optional(),
    }).passthrough()),
}).passthrough();

type ManifestSummary = z.infer<typeof ManifestSummarySchema>;
type ReportFormationTurn = NonNullable<
    ManifestSummary['results'][number]['formationTurns']
>[number];
type ReportFormationCandidate = NonNullable<
    ReportFormationTurn['formationJob']['candidates']
>[number];
type ReportFormationRecord = NonNullable<
    ReportFormationTurn['formationJob']['records']
>[number];
type ReportMemoryChange = ReportFormationTurn['memoryChanges'][number];

type CandidatePersistenceMapping =
    | {
        status: 'exact';
        changeIndex: number;
        entry: ReportMemoryChange['entry'];
    }
    | {
        status: 'not_persisted' | 'unavailable';
        reason: string;
    };

type TypeSummary = {
    type: QuestionStratum;
    correct: number;
    total: number;
    accuracy: number;
};

export type GeneratedReport = {
    reportFile: string;
    resultFile: string;
    correct: number;
    total: number;
};

export type GeneratedDiagnosticReport = {
    reportFile: string;
    failed: number;
};

const QUESTION_TYPE_ORDER: QuestionStratum[] = [
    'single-session-user',
    'single-session-assistant',
    'single-session-preference',
    'temporal-reasoning',
    'knowledge-update',
    'multi-session',
    'abstention',
];

const PAGED_REPORT_THRESHOLD = 50;
const REPORT_PAGE_SIZE = 20;

export function generateSproutHtmlReport(options: {
    hypotheses: string;
    datasetName: DatasetName;
    datasetSha256: string;
    questions: LongMemEvalQuestion[];
    config: BenchmarkConfig;
    models: ModelBindings;
    writerLease?: OutputLease;
}): GeneratedReport {
    const leaseTarget = resolveSproutEvaluationLeaseTarget(options.hypotheses);
    const lease = options.writerLease ?? acquireOutputLease('writer', leaseTarget);
    const ownsLease = options.writerLease === undefined;
    assertOutputLease(lease, 'writer', leaseTarget);
    try {
        return generateSproutHtmlReportWithLease(options, lease);
    } finally {
        if (ownsLease) lease.release();
    }
}

export function generateSproutDiagnosticHtmlReport(options: {
    hypotheses: string;
    writerLease?: OutputLease;
}): GeneratedDiagnosticReport {
    const leaseTarget = resolveSproutEvaluationLeaseTarget(options.hypotheses);
    const lease = options.writerLease ?? acquireOutputLease('writer', leaseTarget);
    const ownsLease = options.writerLease === undefined;
    assertOutputLease(lease, 'writer', leaseTarget);
    try {
        const hypothesesFile = resolveContainedPath(ARTIFACTS_ROOT, options.hypotheses);
        const manifestFile = path.join(path.dirname(hypothesesFile), 'manifest.json');
        const manifest = BenchmarkManifestSchema.parse(
            JSON.parse(readSafeArtifactFile(manifestFile).toString('utf8')) as unknown,
        );
        const failures = manifest.results.filter((result) => result.error !== null);
        const reportFile = path.join(path.dirname(hypothesesFile), 'diagnostic-report.html');
        atomicWriteArtifactFile(reportFile, buildDiagnosticReport(manifest.runId, failures));
        return {reportFile, failed: failures.length};
    } finally {
        if (ownsLease) lease.release();
    }
}

function generateSproutHtmlReportWithLease(options: {
    hypotheses: string;
    datasetName: DatasetName;
    datasetSha256: string;
    questions: LongMemEvalQuestion[];
    config: BenchmarkConfig;
    models: ModelBindings;
}, writerLease: OutputLease): GeneratedReport {
    const source = loadEvaluationSource({
        hypotheses: options.hypotheses,
        datasetName: options.datasetName,
        datasetSha256: options.datasetSha256,
        questions: options.questions,
        models: options.models,
        writerLease,
    });
    const {hypothesesFile, outputFile: resultFile} = source;
    if (!fs.existsSync(resultFile)) {
        throw new Error(`Sprout judge results not found: ${resultFile}`);
    }
    const records = parseSproutEvaluationRecords(resultFile);
    validateEvaluationRecordPrefix({
        source,
        records,
        models: options.models,
        requestedRuntimeMode: options.config.sprout.runtimeMode,
        complete: true,
    });
    const references = new Map(options.questions.map((question) => [question.question_id, question]));
    const manifest = BenchmarkManifestSchema.parse(source.manifest);
    const reportFile = path.join(path.dirname(hypothesesFile), 'report.html');
    if (records.length > PAGED_REPORT_THRESHOLD) {
        const pagesDirectory = path.join(path.dirname(hypothesesFile), 'report-pages');
        ensureSafeArtifactDirectory(pagesDirectory);
        const pageCount = Math.ceil(records.length / REPORT_PAGE_SIZE);
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
            const start = pageIndex * REPORT_PAGE_SIZE;
            const page = buildReport({
                records: records.slice(start, start + REPORT_PAGE_SIZE),
                references,
                manifest,
                resultFile,
                indexOffset: start,
                pageLabel: `Detailed audit page ${pageIndex + 1} of ${pageCount}`,
            });
            atomicWriteArtifactFile(
                path.join(pagesDirectory, reportPageName(pageIndex)),
                page.html,
            );
        }
    }
    const paged = records.length > PAGED_REPORT_THRESHOLD;
    const report = buildReport({
        records,
        references,
        manifest,
        resultFile,
        ...(paged ? {
            pageLabel: `Summary index · full audit split into ${Math.ceil(records.length / REPORT_PAGE_SIZE)} pages`,
            detailPages: new Map(records.map((record, index) => [
                record.question_id,
                `report-pages/${reportPageName(Math.floor(index / REPORT_PAGE_SIZE))}`
                    + `?question=${encodeURIComponent(record.question_id)}`,
            ])),
        } : {}),
    });
    atomicWriteArtifactFile(reportFile, report.html);
    return {
        reportFile,
        resultFile,
        correct: report.correct,
        total: records.length,
    };
}

function buildReport(options: {
    records: SproutEvaluationRecord[];
    references: ReadonlyMap<string, LongMemEvalQuestion>;
    manifest: ManifestSummary | null;
    resultFile: string;
    indexOffset?: number;
    pageLabel?: string;
    detailPages?: ReadonlyMap<string, string>;
}): {html: string; correct: number} {
    const judgeTokens = emptyTokenTotals();
    const typeCounts = new Map<QuestionStratum, {correct: number; total: number}>();
    const runDetails = new Map(
        (options.manifest?.results ?? []).map((result) => [result.questionId, result]),
    );
    let correct = 0;
    for (const record of options.records) {
        const question = options.references.get(record.question_id);
        if (question === undefined) {
            throw new Error(`Judge result is not present in the dataset: ${record.question_id}`);
        }
        addTokenUsage(judgeTokens, record.sprout_judge.tokenUsage);
        const stratum = questionStratum(question);
        const counts = typeCounts.get(stratum) ?? {correct: 0, total: 0};
        counts.total += 1;
        if (record.autoeval_label.label) {
            correct += 1;
            counts.correct += 1;
        }
        typeCounts.set(stratum, counts);
    }
    const typeSummaries = QUESTION_TYPE_ORDER.map((type): TypeSummary => {
        const counts = typeCounts.get(type) ?? {correct: 0, total: 0};
        return {
            type,
            ...counts,
            accuracy: counts.total === 0 ? 0 : counts.correct / counts.total,
        };
    });
    const coveredStrata = typeSummaries.filter((summary) => summary.total > 0).length;
    const total = options.records.length;
    const accuracy = correct / total;
    const subjectTokens = options.manifest?.totals.tokens ?? null;
    const generatedAt = new Date().toISOString();
    const questionCards = options.records.map((record, index) => {
        const absoluteIndex = (options.indexOffset ?? 0) + index;
        const cardOptions = {
            record,
            question: requireReference(options.references, record.question_id),
            index: absoluteIndex,
        };
        const detailPage = options.detailPages?.get(record.question_id);
        return detailPage === undefined
            ? renderQuestionCard({
                ...cardOptions,
                runDetails: runDetails.get(record.question_id) ?? null,
            })
            : renderQuestionSummaryCard({...cardOptions, detailPage});
    }).join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sprout × LongMemEval report</title>
  <style>
    :root { color-scheme: light; --ink:#17211b; --muted:#647069; --paper:#f4f6f2; --card:#fff; --line:#dce2db; --green:#16784a; --green-soft:#e1f3e9; --red:#aa3535; --red-soft:#fae6e3; --accent:#c7f36b; }
    * { box-sizing:border-box; }
    body { margin:0; color:var(--ink); background:var(--paper); font:15px/1.55 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
    main { width:min(1120px,calc(100% - 32px)); margin:40px auto 80px; }
    .report-header { padding:34px; border:1px solid #24352a; border-radius:22px; color:#f8fff8; background:#17251c; box-shadow:0 16px 40px #182a1b1c; }
    .eyebrow { margin:0 0 8px; color:var(--accent); font-size:12px; font-weight:800; letter-spacing:.13em; text-transform:uppercase; }
    h1 { margin:0; font-size:clamp(30px,6vw,58px); line-height:1; letter-spacing:-.045em; }
    .subtitle { max-width:760px; margin:18px 0 0; color:#c9d4cc; }
    .metrics { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; margin:18px 0; }
    .metric,.panel { border:1px solid var(--line); border-radius:16px; background:var(--card); box-shadow:0 8px 24px #2533290b; }
    .metric { padding:18px; }
    .metric .label { color:var(--muted); font-size:12px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; }
    .metric .value { display:block; margin-top:5px; font-size:25px; font-weight:800; font-variant-numeric:tabular-nums; }
    .panel { margin-top:18px; padding:22px; }
    h2 { margin:0 0 16px; font-size:20px; }
    .type-row { display:grid; grid-template-columns:minmax(190px,1fr) 3fr 90px; gap:14px; align-items:center; margin:10px 0; }
    .bar { height:10px; overflow:hidden; border-radius:999px; background:#edf0ec; }
    .bar > span { display:block; height:100%; border-radius:inherit; background:var(--green); }
    .score { text-align:right; font-variant-numeric:tabular-nums; }
    .controls { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    button,input { min-height:40px; border:1px solid var(--line); border-radius:10px; background:#fff; color:var(--ink); font:inherit; }
    button { padding:0 14px; cursor:pointer; font-weight:700; }
    button[aria-pressed="true"] { border-color:#24352a; color:#fff; background:#24352a; }
    input { flex:1 1 260px; padding:0 13px; }
    .question-list { display:grid; gap:12px; margin-top:14px; }
    .question-card { overflow:hidden; border:1px solid var(--line); border-radius:14px; background:var(--card); }
    .question-card[open] { box-shadow:0 10px 28px #25332910; }
    .question-card > summary { display:grid; grid-template-columns:auto 1fr auto; gap:12px; align-items:center; padding:16px 18px; cursor:pointer; list-style:none; }
    .question-card > summary::-webkit-details-marker,.audit-disclosure > summary::-webkit-details-marker { display:none; }
    .index { color:var(--muted); font-variant-numeric:tabular-nums; }
    .question-title { min-width:0; overflow:hidden; font-weight:750; text-overflow:ellipsis; white-space:nowrap; }
    .badge { padding:4px 9px; border-radius:999px; font-size:12px; font-weight:850; text-transform:uppercase; }
    .pass { color:var(--green); background:var(--green-soft); }
    .fail { color:var(--red); background:var(--red-soft); }
    .question-body { padding:4px 18px 20px; border-top:1px solid var(--line); }
    .answer-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
    .answer { min-width:0; padding:14px; border-radius:12px; background:#f5f7f4; }
    .answer h3 { margin:0 0 7px; color:var(--muted); font-size:11px; letter-spacing:.08em; text-transform:uppercase; }
    .answer p { margin:0; overflow-wrap:anywhere; white-space:pre-wrap; }
    .reason { margin:14px 0 0; padding:13px 15px; border-left:4px solid var(--green); background:#f0f7f2; }
    .reason.failed { border-color:var(--red); background:#fff2f0; }
    .telemetry,.meta { color:var(--muted); font-size:13px; }
    .telemetry { display:flex; flex-wrap:wrap; gap:7px 18px; margin-top:13px; }
    .subsection { margin-top:16px; }
    .subsection h3 { margin:0 0 9px; font-size:14px; }
    .memory-list { display:grid; gap:8px; }
    .memory-record { padding:12px; border:1px solid var(--line); border-radius:10px; background:#fbfcfa; }
    .memory-record header { display:flex; justify-content:space-between; gap:10px; padding:0; border:0; border-radius:0; color:var(--ink); background:none; box-shadow:none; }
    pre { max-height:300px; margin:9px 0 0; overflow:auto; padding:10px; border-radius:8px; background:#edf1ec; white-space:pre-wrap; overflow-wrap:anywhere; }
    .notice { margin:18px 0; padding:16px 18px; border:1px solid #d6b45d; border-radius:14px; background:#fff8df; }
    .notice strong { display:block; margin-bottom:4px; }
    .turn-list { display:grid; gap:12px; }
    .turn-card { overflow:hidden; border:1px solid var(--line); border-radius:14px; background:#fbfcfa; }
    .turn-header { display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px 18px; padding:13px 15px; border-bottom:1px solid var(--line); background:#f0f4ef; }
    .turn-header-main { min-width:0; }
    .turn-header-main code { overflow-wrap:anywhere; }
    .turn-header-meta { color:var(--muted); font-size:12px; }
    .message-stack { display:grid; gap:10px; padding:14px; }
    .message-record { display:grid; grid-template-columns:minmax(150px,210px) minmax(0,1fr); overflow:hidden; border:1px solid var(--line); border-radius:11px; background:#fff; }
    .message-meta { display:flex; flex-direction:column; align-items:flex-start; gap:6px; min-width:0; padding:12px; border-right:1px solid var(--line); background:#f6f8f5; }
    .message-meta code { overflow-wrap:anywhere; }
    .message-content { min-width:0; padding:12px 14px; overflow-wrap:anywhere; white-space:pre-wrap; }
    .turn-audit-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; padding:0 14px 14px; }
    .audit-block { min-width:0; padding:12px; border:1px solid var(--line); border-radius:11px; background:#fff; }
    .audit-block.wide { grid-column:1 / -1; }
    .audit-block h4 { margin:0 0 7px; font-size:12px; letter-spacing:.05em; text-transform:uppercase; }
    .audit-disclosure { margin-top:8px; overflow:hidden; border:1px solid var(--line); border-radius:9px; background:#f7f9f6; }
    .audit-disclosure > summary { display:flex; align-items:center; gap:7px; padding:8px 10px; cursor:pointer; color:var(--muted); font-size:12px; font-weight:700; list-style:none; }
    .audit-disclosure[open] > summary { border-bottom:1px solid var(--line); }
    .audit-disclosure pre { max-height:360px; margin:0; border-radius:0; }
    .table-scroll { max-width:100%; overflow:auto; }
    .table-scroll table { min-width:760px; }
    .source-message-table { min-width:0!important; table-layout:fixed; }
    .source-message-table th:nth-child(1) { width:190px; }
    .source-message-table th:nth-child(3) { width:250px; }
    .source-message-content,.source-message-preview { white-space:pre-wrap; overflow-wrap:anywhere; vertical-align:top; }
    .source-message-preview { max-height:12.4em; overflow:hidden; }
    .source-message-full { margin-top:8px; }
    .formation-mapping { margin:8px 10px; color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
    .formation-mapping a { color:var(--green); font-weight:750; }
    .mapping-unavailable { color:#795c12; background:#fff2be; }
    .turn-saved-entries { scroll-margin-top:12px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th,td { padding:9px 7px; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; }
    th { color:var(--muted); font-size:11px; letter-spacing:.06em; text-transform:uppercase; }
    .empty { color:var(--muted); font-style:italic; }
    .meta { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:7px 20px; }
    .meta span { overflow-wrap:anywhere; }
    code { font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace; }
    footer { margin-top:22px; color:var(--muted); font-size:12px; text-align:center; }
    [hidden] { display:none !important; }
    @media (max-width:760px) { .metrics { grid-template-columns:1fr 1fr; } .answer-grid,.meta,.turn-audit-grid { grid-template-columns:1fr; } .audit-block.wide { grid-column:auto; } .message-record { grid-template-columns:1fr; } .message-meta { border-right:0; border-bottom:1px solid var(--line); } .type-row { grid-template-columns:1fr 2fr 90px; } .report-header { padding:26px; } }
  </style>
</head>
<body>
<main>
  <header class="report-header">
    <p class="eyebrow">Memory benchmark</p>
    <h1>Sprout × LongMemEval</h1>
    <p class="subtitle">${escapeHtml(options.pageLabel ?? 'Human-readable evaluation report for the online-memory adapter.')} Judge verdicts use the benchmark-owned smart-profile Sprout agent and are not the publication-comparable official GPT-4o score.</p>
  </header>

  <section class="metrics" aria-label="Summary metrics">
    ${renderMetric('Accuracy', formatPercent(accuracy))}
    ${renderMetric('Passed', `${correct} / ${total}`)}
    ${renderMetric('Assistant tokens', formatTokenTotal(subjectTokens))}
    ${renderMetric('Source messages', String(options.manifest?.totals.formation?.sourceMessagesProcessed ?? 'not reported'))}
    ${renderMetric('Formation turns', String(options.manifest?.totals.formation?.turnsProcessed ?? 'not reported'))}
    ${renderMetric('Formation jobs', formatFormationJobTotals(options.manifest?.totals.formation ?? null))}
    ${renderMetric('Formation calls / repairs', formatFormationExecutionTotals(options.manifest?.totals.formation ?? null))}
    ${renderMetric('Consolidations', formatConsolidationTotals(options.manifest?.totals.consolidation ?? null))}
    ${renderMetric('Pre-answer claim entries', String(options.manifest?.totals.formation?.preAnswerFactEntries ?? options.manifest?.totals.formation?.finalFactEntries ?? 'not reported'))}
    ${renderMetric('Memory contract', formatMemoryContract(options.manifest?.totals.memoryContract ?? null))}
    ${renderMetric('Prep injected', formatMemoryPreparationTotal(options.manifest?.totals.memoryPreparation ?? null))}
    ${renderMetric('Formation tokens', formatTokenTotal(options.manifest?.totals.formationTokens ?? null))}
    ${renderMetric('Judge tokens', formatTokenTotal(judgeTokens))}
  </section>

  ${renderValidityNotice(options.manifest?.dataset.name ?? null, coveredStrata, QUESTION_TYPE_ORDER.length)}

  <section class="panel">
    <h2>Accuracy by ability stratum</h2>
    ${typeSummaries.map(renderTypeSummary).join('\n')}
  </section>

  <section class="panel">
    <h2>Run metadata</h2>
    <div class="meta">
      ${renderMetadata(options.manifest, options.records[0]!, options.resultFile, generatedAt)}
    </div>
  </section>

  <section class="panel">
    <h2>Question results</h2>
    <div class="controls">
      <button type="button" data-filter="all" aria-pressed="true">All (${total})</button>
      <button type="button" data-filter="pass" aria-pressed="false">Passed (${correct})</button>
      <button type="button" data-filter="fail" aria-pressed="false">Failed (${total - correct})</button>
      <input id="question-search" type="search" placeholder="Search questions and answers" aria-label="Search question results">
    </div>
    <div class="question-list" id="question-list">
      ${questionCards}
    </div>
  </section>

  <footer>Generated ${escapeHtml(generatedAt)} · self-contained report · no credentials included</footer>
</main>
<script>
(() => {
  const cards = [...document.querySelectorAll('[data-result]')];
  const buttons = [...document.querySelectorAll('[data-filter]')];
  const search = document.querySelector('#question-search');
  const requestedQuestion = new URLSearchParams(location.search).get('question');
  if (requestedQuestion !== null) {
    const requestedCard = cards.find((card) => card.dataset.questionId === requestedQuestion);
    if (requestedCard instanceof HTMLDetailsElement) requestedCard.open = true;
  }
  let filter = 'all';
  const apply = () => {
    const query = search.value.trim().toLowerCase();
    for (const card of cards) {
      const matchesFilter = filter === 'all' || card.dataset.result === filter;
      const matchesQuery = query === '' || card.textContent.toLowerCase().includes(query);
      card.hidden = !matchesFilter || !matchesQuery;
    }
  };
  for (const button of buttons) button.addEventListener('click', () => {
    filter = button.dataset.filter;
    for (const candidate of buttons) candidate.setAttribute('aria-pressed', String(candidate === button));
    apply();
  });
  search.addEventListener('input', apply);
})();
</script>
</body>
</html>
`;
    return {html, correct};
}

function renderQuestionSummaryCard(options: {
    record: SproutEvaluationRecord;
    question: LongMemEvalQuestion;
    index: number;
    detailPage: string;
}): string {
    const passed = options.record.autoeval_label.label;
    return `<details class="question-card" data-result="${passed ? 'pass' : 'fail'}" data-question-id="${escapeHtml(options.record.question_id)}">
  <summary>
    <span class="index">${String(options.index + 1).padStart(3, '0')}</span>
    <span class="question-title">${escapeHtml(options.question.question)}</span>
    <span class="badge ${passed ? 'pass' : 'fail'}">${passed ? 'pass' : 'fail'}</span>
  </summary>
  <div class="question-body">
    <p class="telemetry"><span>${escapeHtml(options.question.question_type)}</span><span>ID: <code>${escapeHtml(options.record.question_id)}</code></span><span>Question date: ${escapeHtml(options.question.question_date)}</span></p>
    <div class="answer-grid">
      <section class="answer"><h3>Reference answer / rubric</h3><p>${escapeHtml(String(options.question.answer))}</p></section>
      <section class="answer"><h3>Sprout hypothesis</h3><p>${escapeHtml(options.record.hypothesis)}</p></section>
    </div>
    <p class="reason${passed ? '' : ' failed'}"><strong>Judge:</strong> ${escapeHtml(options.record.sprout_judge.reason)}</p>
    <p><a href="${escapeHtml(options.detailPage)}">Open full per-message formation, preparation, memory, and tool audit</a></p>
  </div>
</details>`;
}

function reportPageName(pageIndex: number): string {
    return `page-${String(pageIndex + 1).padStart(3, '0')}.html`;
}

function renderQuestionCard(options: {
    record: SproutEvaluationRecord;
    question: LongMemEvalQuestion;
    index: number;
    runDetails: ManifestSummary['results'][number] | null;
}): string {
    const passed = options.record.autoeval_label.label;
    const tokenUsage = options.record.sprout_judge.tokenUsage;
    const memoryCalls = options.runDetails === null
        ? 'not reported'
        : Object.entries(options.runDetails.memoryToolCalls)
            .map(([name, count]) => `${name}=${count}`)
            .join(', ') || 'none';
    const formationJobs = options.runDetails?.formationJobs ?? [];
    const memoryEntries = options.runDetails?.memoryEntries ?? [];
    const toolCalls = options.runDetails?.agentToolCalls ?? [];
    const memoryPreparations = options.runDetails?.memoryPreparations ?? [];
    const formationTurns = options.runDetails?.formationTurns ?? [];
    const consolidation = options.runDetails?.consolidation ?? null;
    const answerMemoryContract = options.runDetails?.answerMemoryContract ?? null;
    const postAnswerMemoryEntries = options.runDetails?.postAnswerMemoryEntries ?? memoryEntries;
    const preAnswerClaimEntries = countReportClaimEntries(memoryEntries);
    const postAnswerClaimEntries = countReportClaimEntries(postAnswerMemoryEntries);
    const answerMemoryChanges = options.runDetails?.answerMemoryChanges ?? [];
    const sourceFormationRunIds = new Set(formationTurns.map((turn) => turn.runId));
    const answerFormationJobs = formationJobs.filter((job) => (
        !sourceFormationRunIds.has(job.sourceRunId)
    ));
    const completedFormationJobs = formationJobs.filter((job) => job.status === 'completed').length;
    const failedFormationJobs = formationJobs.filter((job) => job.status === 'failed').length;
    const skippedFormationJobs = formationJobs.filter((job) => job.status === 'skipped').length;
    const consolidationJobs = consolidation?.jobs ?? [];
    const candidates = formationJobs.reduce((total, job) => total + job.extractedCandidates, 0)
        + consolidationJobs.reduce((total, job) => total + job.candidates.length, 0);
    const published = formationJobs.reduce((total, job) => total + job.publishedGraphEntries, 0)
        + consolidationJobs.reduce((total, job) => total + (job.publishedEntryCount ?? 0), 0);
    const modelPhases = [
        ...formationJobs.flatMap((job) => job.phases),
        ...consolidationJobs.flatMap((job) => job.phases),
    ];
    const modelCalls = modelPhases.reduce(
        (total, phase) => total + phase.modelCallCount,
        0,
    );
    const modelCallCountIncompleteReports = modelPhases.filter(
        (phase) => !phase.modelCallCountComplete,
    ).length;
    const localRepairs = modelPhases.reduce(
        (total, phase) => total + phase.repairCount,
        0,
    );
    const unpublishedWrites = formationJobs.reduce(
        (total, job) => total + unpublishedCandidateWrites(job),
        0,
    );
    return `<details class="question-card" data-result="${passed ? 'pass' : 'fail'}" data-question-id="${escapeHtml(options.record.question_id)}">
  <summary>
    <span class="index">${String(options.index + 1).padStart(3, '0')}</span>
    <span class="question-title">${escapeHtml(options.question.question)}</span>
    <span class="badge ${passed ? 'pass' : 'fail'}">${passed ? 'pass' : 'fail'}</span>
  </summary>
  <div class="question-body">
    <p class="telemetry"><span>${escapeHtml(options.question.question_type)}</span><span>ID: <code>${escapeHtml(options.record.question_id)}</code></span><span>Question date: ${escapeHtml(options.question.question_date)}</span></p>
    <div class="answer-grid">
      <section class="answer"><h3>Reference answer / rubric</h3><p>${escapeHtml(String(options.question.answer))}</p></section>
      <section class="answer"><h3>Sprout hypothesis</h3><p>${escapeHtml(options.record.hypothesis)}</p></section>
    </div>
    <p class="reason${passed ? '' : ' failed'}"><strong>Judge:</strong> ${escapeHtml(options.record.sprout_judge.reason)}</p>
    <p class="telemetry">
      <span>Judge run: ${options.record.sprout_judge.runId}</span>
      <span>Runtime: ${escapeHtml(options.record.sprout_judge.requestedRuntimeMode)} → ${escapeHtml(options.record.sprout_judge.actualRuntimeMode ?? 'unknown')}</span>
      <span>Judge model: ${escapeHtml(options.record.sprout_judge.model ?? 'not reported')}</span>
      <span>Judge tokens: ${escapeHtml(formatTokenUsage(tokenUsage))}</span>
      <span>Subject duration: ${escapeHtml(formatDuration(options.runDetails?.durationMs ?? null))}</span>
      <span>Memory calls: ${escapeHtml(memoryCalls)}</span>
    </p>
    <p class="telemetry">
      <span>Formation jobs: ${completedFormationJobs} completed · ${failedFormationJobs} failed · ${skippedFormationJobs} skipped (${formationTurns.length} source · ${answerFormationJobs.length} answer)</span>
      <span>Formation model calls: ${formatModelCalls(modelCalls, modelCallCountIncompleteReports)} · local repairs: ${localRepairs}</span>
      <span>Extracted candidates: ${candidates}</span>
      <span>Published graph entries: ${published}</span>
      <span>Actionable writes not published: ${unpublishedWrites}</span>
      <span>Formation tokens: ${escapeHtml(formatTokenTotal(options.runDetails?.formationTokens ?? null))}</span>
      <span>Consolidation: ${escapeHtml(formatQuestionConsolidation(consolidation))}</span>
      <span>Pre-answer memory: ${memoryEntries.length} entries · ${preAnswerClaimEntries} claims</span>
      <span>Post-answer memory: ${postAnswerMemoryEntries.length} entries · ${postAnswerClaimEntries} claims</span>
      <span>Prep: ${memoryPreparations.filter((item) => item.status === 'completed').length}/${memoryPreparations.length} completed</span>
      <span>Prep injected: ${memoryPreparations.reduce((total, item) => (
        total + item.includedCount + item.standingIncludedCount + item.projectionIncludedCount
    ), 0)}/${memoryPreparations.reduce((total, item) => (
        total + item.hitCount + item.standingHitCount + item.projectionHitCount
    ), 0)} hits · ${memoryPreparations.reduce((total, item) => total + item.injectedBytes, 0)} B</span>
      <span>Memory contract: ${escapeHtml(formatAnswerMemoryContract(answerMemoryContract))}</span>
    </p>
    ${answerMemoryContract === null || answerMemoryContract.issues.length === 0 ? '' : `<p class="reason failed"><strong>Memory contract:</strong> ${escapeHtml(answerMemoryContract.issues.join(' · '))}</p>`}
    <section class="subsection">
      <h3>Automatic memory preparation and formation by message</h3>
      ${renderFormationTurnMessages(formationTurns)}
      <h3>Conversation consolidation before the tested answer</h3>
      ${renderConsolidation(consolidation)}
      <h3>Answer turn preparation</h3>
      ${renderMemoryPreparations(memoryPreparations.filter((item) => item.phase === 'answer'))}
      <h3>Answer formation job</h3>
      ${renderAnswerFormationJobs(answerFormationJobs)}
      <h3>Memory changes from answer formation</h3>
      <div class="audit-block">${renderMemoryChanges(answerMemoryChanges)}</div>
    </section>
    <section class="subsection">
      <h3>Agent tool-call history</h3>
      ${renderToolCalls(toolCalls)}
    </section>
    <section class="subsection">
      <h3>Final memory entries after answer formation</h3>
      <p class="telemetry"><span>${memoryEntries.length} entries were available to the answer · ${postAnswerMemoryEntries.length} entries after answer formation</span></p>
      ${renderMemoryEntries(postAnswerMemoryEntries)}
    </section>
  </div>
</details>`;
}

function renderFormationTurnMessages(
    turns: NonNullable<ManifestSummary['results'][number]['formationTurns']>,
): string {
    if (turns.length === 0) {
        return '<p class="empty">Sequential source-message processing was not reported.</p>';
    }
    return `<div class="turn-list">${turns.map((turn) => {
        const savedEntriesAnchor = `saved-${safeHtmlId(turn.turnId)}-${turn.runId}`;
        const decisions = new Map(
            (turn.formationJob.decisions ?? []).map((decision) => [decision.ref, decision.action]),
        );
        const publicationRecords = new Map(
            (turn.formationJob.records ?? []).map((record) => [record.ref, record]),
        );
        const persistenceMappings = resolveCandidatePersistenceMappings(
            turn.formationJob.candidates ?? [],
            turn.formationJob.records ?? [],
            turn.memoryChanges,
        );
        const renderEvidenceFormation = (evidenceRef: string | undefined): string => {
            const candidates = evidenceRef === undefined
                ? []
                : (turn.formationJob.candidates ?? []).filter((candidate) => (
                    candidate.evidenceRefs.includes(evidenceRef)
                ));
            if (candidates.length === 0) return '<span class="empty">none</span>';
            return candidates.map((candidate) => {
                const publication = publicationRecords.get(candidate.ref);
                const action = publication?.action ?? decisions.get(candidate.ref) ?? 'not decided';
                const outcome = publication?.outcome ?? 'not published';
                const published = publication === undefined
                    ? null
                    : isPublishedFormationOutcome(publication.outcome);
                return `<details class="audit-disclosure">
<summary><code>${escapeHtml(candidate.ref)}</code> · ${escapeHtml(candidate.entity)} · <span class="badge${published === true ? ' pass' : published === false && action !== 'NOOP' ? ' fail' : ''}">${escapeHtml(`${action} → ${outcome}`)}</span></summary>
${renderCandidatePersistence(
                    persistenceMappings.get(candidate.ref) ?? {
                        status: 'unavailable',
                        reason: 'candidate identity is duplicated or missing from the publication trace',
                    },
                    savedEntriesAnchor,
                    turn.memoryChanges.length,
                )}
<pre>${escapeHtml(renderJson({
                    published,
                    publication: publication ?? null,
                    evidenceRefs: candidate.evidenceRefs,
                    subjectRefs: candidate.subjectRefs,
                    externalEvidence: candidate.externalEvidence,
                }))}</pre></details>`;
            }).join('');
        };
        const rows = turn.messages.map((message) => {
            const source = turn.formationJob.evidenceRegistry?.entries.find((entry) => (
                entry.kind === 'message' && entry.messageId === message.messageId
            ));
            const channelCoordinate = source?.kind === 'message'
                && typeof source.channelId === 'string'
                ? `<br><small>channel ${escapeHtml(source.channelId)}</small>`
                : '';
            return `<tr>
  <td><span class="badge">${escapeHtml(message.role)}</span>${message.hasAnswer ? ' <span class="badge pass">answer evidence</span>' : ''}<br><code>${escapeHtml(source?.ref ?? 'unregistered')}</code><br><small>#${message.messageIndex + 1} · ${escapeHtml(message.messageId)}<br>${escapeHtml(message.observedAt)}</small>${channelCoordinate}</td>
  <td>${renderSourceMessageContent(message.content)}</td>
  <td>${renderEvidenceFormation(source?.ref)}</td>
</tr>`;
        });
        if (turn.generatedAssistant !== null) {
            const source = turn.formationJob.evidenceRegistry?.entries.find((entry) => (
                entry.kind === 'agent_run' && entry.runId === String(turn.runId)
            ));
            rows.push(`<tr>
  <td><span class="badge pass">generated assistant</span><br><code>${escapeHtml(source?.ref ?? 'unregistered run')}</code><br><small>production response · no dataset source address<br>${escapeHtml(formatTokenUsage(turn.generatedAssistant.tokenUsage))}</small></td>
  <td>${renderSourceMessageContent(turn.generatedAssistant.content)}</td>
  <td>${renderEvidenceFormation(source?.ref)}</td>
</tr>`);
        }
        const generatedSuffix = turn.generatedAssistant === null ? '' : ' + generated assistant';
        const missingLeadingUser = turn.generatedAssistant === null
            && turn.messages.every((message) => message.role === 'assistant');
        const sourceBoundary = missingLeadingUser
            ? ' · <span class="badge fail">dataset omits initiating user</span>'
            : '';
        return `<article class="turn-card">
  <header class="turn-header">
    <div class="turn-header-main"><strong>Session ${turn.processedSessionIndex + 1} · turn ${turn.turnIndex + 1}</strong><br><code>${escapeHtml(turn.sourceSessionId)}</code></div>
    <div class="turn-header-meta">run ${turn.runId} · ${turn.messages.length} source messages${generatedSuffix}${sourceBoundary} · snapshot ${turn.memoryEntryCountAfter}</div>
  </header>
  <div class="table-scroll"><table class="source-message-table"><thead><tr><th>Message identity</th><th>Message</th><th>Formation result</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
  <div class="turn-audit-grid">
    <section class="audit-block"><h4>Automatic preparation</h4>${renderPreparationCell(turn.memoryPreparation)}</section>
    <section class="audit-block"><h4>Formation job</h4>${renderFormationCell(turn.formationJob, turn.memoryEntryCountAfter)}</section>
    <section class="audit-block wide turn-saved-entries" id="${savedEntriesAnchor}"><h4>Turn-level saved entries</h4>${renderMemoryChanges(turn.memoryChanges, savedEntriesAnchor)}</section>
  </div>
</article>`;
    }).join('')}</div>`;
}

export function resolveCandidatePersistenceMappings(
    candidates: readonly ReportFormationCandidate[],
    records: readonly ReportFormationRecord[],
    changes: readonly ReportMemoryChange[],
): ReadonlyMap<string, CandidatePersistenceMapping> {
    const recordsByRef = new Map(records.map((record) => [record.ref, record]));
    const duplicateCandidateRefs = duplicateValues(candidates.map((candidate) => candidate.ref));
    const duplicateRecordRefs = duplicateValues(records.map((record) => record.ref));
    const persisted = candidates.flatMap((candidate) => {
        const record = recordsByRef.get(candidate.ref);
        return record !== undefined && isPublishedFormationOutcome(record.outcome)
            ? [{candidate, record}]
            : [];
    });
    const mappings = new Map<string, CandidatePersistenceMapping>();
    for (const candidate of candidates) {
        if (duplicateCandidateRefs.has(candidate.ref) || duplicateRecordRefs.has(candidate.ref)) {
            mappings.set(candidate.ref, {
                status: 'unavailable',
                reason: 'candidate or publication ref is not unique in the production trace',
            });
            continue;
        }
        const record = recordsByRef.get(candidate.ref);
        if (record === undefined) {
            mappings.set(candidate.ref, {
                status: 'unavailable',
                reason: 'publication record is unavailable',
            });
            continue;
        }
        if (!isPublishedFormationOutcome(record.outcome)) {
            mappings.set(candidate.ref, {
                status: 'not_persisted',
                reason: `${record.action} → ${record.outcome}`,
            });
            continue;
        }
        const peers = persisted.filter(({candidate: peer, record: peerRecord}) => (
            peer.entity === candidate.entity
            && peerRecord.action === record.action
            && peerRecord.outcome === record.outcome
        ));
        const matchingChanges = changes
            .map((change, changeIndex) => ({change, changeIndex}))
            .filter(({change}) => (
                change.entry.entity === candidate.entity
                && changeMatchesPublication(change.action, record)
            ));
        if (peers.length === 1 && matchingChanges.length === 1) {
            const match = matchingChanges[0];
            if (match !== undefined) {
                mappings.set(candidate.ref, {
                    status: 'exact',
                    changeIndex: match.changeIndex,
                    entry: match.change.entry,
                });
                continue;
            }
        }
        mappings.set(candidate.ref, {
            status: 'unavailable',
            reason: 'production trace has no direct persisted id and the turn snapshot delta is '
                + `not a unique match (${peers.length} candidate writes, `
                + `${matchingChanges.length} matching entry changes)`,
        });
    }
    return mappings;
}

function changeMatchesPublication(
    change: ReportMemoryChange['action'],
    record: ReportFormationRecord,
): boolean {
    if (record.action === 'ADD' && record.outcome === 'added') return change === 'created';
    if (record.action === 'UPDATE' && record.outcome === 'updated') return change === 'updated';
    if (record.action === 'INVALIDATE' && record.outcome === 'invalidated') {
        return change === 'updated' || change === 'removed';
    }
    return false;
}

function duplicateValues(values: readonly string[]): ReadonlySet<string> {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const value of values) {
        if (seen.has(value)) duplicates.add(value);
        else seen.add(value);
    }
    return duplicates;
}

function renderCandidatePersistence(
    mapping: CandidatePersistenceMapping,
    savedEntriesAnchor: string,
    savedEntryCount: number,
): string {
    const turnEntriesLink = `<a href="#${savedEntriesAnchor}">turn-level saved entries (${savedEntryCount})</a>`;
    if (mapping.status === 'exact') {
        const changeAnchor = `${savedEntriesAnchor}-change-${mapping.changeIndex + 1}`;
        return `<p class="formation-mapping"><strong>Persisted:</strong> <a href="#${changeAnchor}"><code>${escapeHtml(mapping.entry.entity)}/${escapeHtml(mapping.entry.id)}</code></a> <span class="badge pass">unique snapshot match</span> · ${turnEntriesLink}</p>`;
    }
    if (mapping.status === 'not_persisted') {
        return `<p class="formation-mapping"><strong>Persisted:</strong> none (${escapeHtml(mapping.reason)}) · ${turnEntriesLink}</p>`;
    }
    return `<p class="formation-mapping"><strong>Persisted mapping:</strong> <span class="badge mapping-unavailable">unavailable</span> ${escapeHtml(mapping.reason)} · ${turnEntriesLink}</p>`;
}

function renderConsolidation(
    consolidation: NonNullable<ManifestSummary['results'][number]['consolidation']> | null,
): string {
    if (consolidation === null) {
        return '<p class="empty">Conversation consolidation was not reported.</p>';
    }
    const rows = consolidation.jobs.map((job) => `<tr>
  <td><code>${escapeHtml(job.jobId)}</code><br><small>source run ${job.sourceRunId} · ${job.sourceTurnJobIds.length} turns</small></td>
  <td><span class="badge${job.status === 'completed' ? ' pass' : ' fail'}">${escapeHtml(job.status)}</span><br><small>${escapeHtml(job.errorCode ?? 'no error')}</small></td>
  <td>${escapeHtml(job.consolidationModel)}<br><small>reconcile: ${escapeHtml(job.reconcileModel)}<br>source: ${escapeHtml(job.sourceModel)}</small></td>
  <td>${escapeHtml(formationExecutionSummary(job.phases))}</td>
  <td>${job.publishedEntryCount ?? 0}</td>
</tr>`).join('');
    const jobs = rows.length === 0
        ? '<p class="empty">No conversation had two completed formation turns to consolidate.</p>'
        : `<div class="table-scroll"><table><thead><tr><th>Job</th><th>Status</th><th>Models</th><th>Calls / repairs</th><th>Published</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    const exactAudits = consolidation.jobs.map((job) => diagnosticDetails(
        `Exact consolidation job ${job.jobId}`,
        `${job.phases.length} phase(s) · ${job.candidates.length} candidate(s) · ${job.records.length} publication record(s)`,
        {
            identity: {
                jobId: job.jobId,
                sourceRunId: job.sourceRunId,
                conversationKey: job.conversationKey,
                sourceTurnJobIds: job.sourceTurnJobIds,
                attempts: job.attempts,
                leaseEpoch: job.leaseEpoch,
            },
            models: {
                source: job.sourceModel,
                consolidation: job.consolidationModel,
                reconciliation: job.reconcileModel,
            },
            phaseAuditComplete: job.phaseAuditComplete,
            phasesTruncated: job.phasesTruncated,
            phases: job.phases,
            candidates: job.candidates,
            decisions: job.decisions,
            records: job.records,
            publishedEntryCount: job.publishedEntryCount,
            error: job.errorCode === null && job.errorMessage === null
                ? null
                : {code: job.errorCode, message: job.errorMessage, at: job.errorAt},
            timestamps: {
                createdAt: job.createdAt,
                startedAt: job.startedAt,
                finishedAt: job.finishedAt,
                updatedAt: job.updatedAt,
            },
        },
        50_000,
    )).join('');
    return `<div class="audit-block">
  <p class="telemetry"><span>Expected conversations: ${consolidation.expectedConversations}</span><span>Queued now: ${consolidation.consolidation?.queued ?? 0}</span><span>Scans: ${consolidation.consolidation?.scanIterations ?? 0}</span><span>Worker: ${consolidation.formation?.completed ?? 0} completed · ${consolidation.formation?.failed ?? 0} failed</span><span>Clock: ${escapeHtml(consolidation.now)}</span></p>
  ${jobs}
  ${exactAudits}
  <h4>Memory changes from consolidation</h4>
  ${renderMemoryChanges(consolidation.memoryChanges)}
</div>`;
}

function renderSourceMessageContent(content: string): string {
    const previewLimit = 600;
    if (content.length <= previewLimit) {
        return `<div class="source-message-content">${escapeHtml(content)}</div>`;
    }
    const preview = `${content.slice(0, previewLimit).trimEnd()}…`;
    return `<div class="source-message-preview">${escapeHtml(preview)}</div>
<details class="audit-disclosure source-message-full"><summary>Full message · ${content.length} characters</summary><div class="message-content">${escapeHtml(content)}</div></details>`;
}

function renderPreparationCell(
    preparation: NonNullable<ManifestSummary['results'][number]['formationTurns']>[number]['memoryPreparation'],
): string {
    return `<strong>${escapeHtml(preparation.status)}</strong><br>
<small>query ${preparation.includedCount}/${preparation.hitCount} · standing ${preparation.standingIncludedCount}/${preparation.standingHitCount} · projection ${preparation.projectionIncludedCount}/${preparation.projectionHitCount} · ${preparation.injectedBytes} B</small>
<details class="audit-disclosure"><summary>Query and prepared hits</summary><pre>${escapeHtml(renderJson({
        source: preparation.source,
        query: preparation.query,
        fields: preparation.fields,
        hits: preparation.hits,
        standingHits: preparation.standingHits,
        projectionHits: preparation.projectionHits,
    }))}</pre></details>`;
}

function renderFormationCell(
    job: NonNullable<ManifestSummary['results'][number]['formationTurns']>[number]['formationJob'],
    memoryEntryCountAfter: number,
): string {
    const unpublishedWrites = unpublishedCandidateWrites(job);
    if (job.status === 'skipped') {
        return `<strong>skipped</strong><br><small>${escapeHtml(job.skipReason ?? 'no reason reported')} · snapshot ${memoryEntryCountAfter}</small>`;
    }
    const failure = job.status === 'failed'
        ? `<p class="reason failed"><strong>Formation failed:</strong> ${escapeHtml(job.errorCode ?? 'unknown')} · ${escapeHtml(job.errorMessage ?? 'No error message was reported.')}</p>`
        : '';
    return `<code>${escapeHtml(job.jobId ?? `source run ${job.sourceRunId}`)}</code><br>
<small>${job.extractedCandidates} candidates · ${job.publishedGraphEntries} published · ${formationExecutionSummary(job.phases)} · ${job.attempts} durable attempt(s) · snapshot ${memoryEntryCountAfter}</small>${unpublishedWrites === 0 ? '' : `<br><span class="badge fail">${unpublishedWrites} actionable write${unpublishedWrites === 1 ? '' : 's'} not published</span>`}
${failure}
${job.reconcileModel === undefined ? '' : `<br><small>source model: ${escapeHtml(job.sourceModel ?? 'unknown')} · reconcile: ${escapeHtml(job.reconcileModel)} · curator: ${escapeHtml(job.curatorVersion ?? 'unknown')}</small>`}
<details class="audit-disclosure"><summary>Model phases</summary><pre>${escapeHtml(renderJson(job.phases))}</pre></details>
<details class="audit-disclosure"><summary>Decision counts</summary><pre>${escapeHtml(renderJson(job.decisionCounts))}</pre></details>
${job.records === undefined ? '' : `<details class="audit-disclosure"><summary>Publication records</summary><pre>${escapeHtml(renderJson(job.records))}</pre></details>`}`;
}

function renderMemoryChanges(
    changes: NonNullable<ManifestSummary['results'][number]['formationTurns']>[number]['memoryChanges'],
    anchorPrefix?: string,
): string {
    if (changes.length === 0) return '<span class="empty">none</span>';
    return changes.map((change, index) => `<details class="audit-disclosure"${anchorPrefix === undefined ? '' : ` id="${anchorPrefix}-change-${index + 1}"`}><summary>${escapeHtml(change.action)} · <code>${escapeHtml(change.entry.entity)}/${escapeHtml(change.entry.id)}</code></summary><pre>${escapeHtml(renderJson({
        data: change.entry.data,
        system: change.entry.system ?? null,
        previous: change.previous === null
            ? null
            : {data: change.previous.data, system: change.previous.system ?? null},
        createdAt: change.entry.createdAt,
        updatedAt: change.entry.updatedAt,
    }))}</pre></details>`).join('');
}

function renderMemoryPreparations(
    preparations: NonNullable<ManifestSummary['results'][number]['memoryPreparations']>,
): string {
    if (preparations.length === 0) return '<p class="empty">Memory preparation was not reported.</p>';
    return `<div class="table-scroll"><table><thead><tr><th>Phase</th><th>Status</th><th>Query / projection</th><th>Hits</th><th>Bytes</th><th>Prepared entries</th></tr></thead><tbody>${preparations.map((preparation) => `<tr>
  <td>${escapeHtml(preparation.phase)}${preparation.sessionIndex === null ? '' : ` #${preparation.sessionIndex}`}</td>
  <td>${escapeHtml(preparation.status)}${preparation.reason === null ? '' : ` · ${escapeHtml(preparation.reason)}`}</td>
  <td><code>${escapeHtml(preparation.source ?? 'none')}</code><br>${escapeHtml(preparation.query ?? '—')}<br><small>fields: ${escapeHtml(preparation.fields.join(', ') || 'none')}</small></td>
  <td>query ${preparation.includedCount}/${preparation.hitCount}${preparation.omittedCount === 0 ? '' : ` · ${preparation.omittedCount} omitted`}<br>standing ${preparation.standingIncludedCount}/${preparation.standingHitCount}${preparation.standingOmittedCount === 0 ? '' : ` · ${preparation.standingOmittedCount} omitted`}<br>projection ${preparation.projectionIncludedCount}/${preparation.projectionHitCount}${preparation.projectionOmittedCount === 0 ? '' : ` · ${preparation.projectionOmittedCount} omitted`}</td>
  <td>total ${preparation.injectedBytes}<br><small>query ${preparation.candidateBytes} candidate / ${preparation.topicalInjectedBytes ?? 'unreported'} injected<br>standing ${preparation.standingCandidateBytes} candidate / ${preparation.standingInjectedBytes} injected<br>projection ${preparation.projectionCandidateBytes} candidate / ${preparation.projectionInjectedBytes} injected</small></td>
  <td><details class="audit-disclosure"><summary>Show hits</summary><pre>${escapeHtml(renderJson({query: preparation.hits, standing: preparation.standingHits, projection: preparation.projectionHits}))}</pre></details></td>
</tr>`).join('')}</tbody></table></div>`;
}

function renderAnswerFormationJobs(
    jobs: NonNullable<ManifestSummary['results'][number]['formationJobs']>,
): string {
    if (jobs.length === 0) return '<p class="empty">Answer formation was not reported.</p>';
    return `<div class="turn-audit-grid">${jobs.map((job) => {
        const unpublishedWrites = unpublishedCandidateWrites(job);
        if (job.status === 'skipped') {
            return `<section class="audit-block">
  <strong>source run ${job.sourceRunId}</strong><br>
  <span class="badge">formation skipped</span>
  <p>${escapeHtml(job.skipReason ?? 'No skip reason was reported.')}</p>
</section>`;
        }
        const failure = job.status === 'failed'
            ? `<p class="reason failed"><strong>Formation failed:</strong> ${escapeHtml(job.errorCode ?? 'unknown')} · ${escapeHtml(job.errorMessage ?? 'No error message was reported.')}</p>`
            : '';
        return `<section class="audit-block">
  <strong>${escapeHtml(job.jobId ?? `source run ${job.sourceRunId}`)}</strong><br>
  <small>${job.extractedCandidates} candidates · ${job.publishedGraphEntries} published · ${formationExecutionSummary(job.phases)} · ${job.attempts} durable attempt(s)</small>
  ${failure}
  ${unpublishedWrites === 0 ? '' : `<p><span class="badge fail">${unpublishedWrites} actionable write${unpublishedWrites === 1 ? '' : 's'} not published</span></p>`}
  ${job.reconcileModel === undefined ? '' : `<p class="telemetry"><span>source model: ${escapeHtml(job.sourceModel ?? 'unknown')}</span><span>reconcile: ${escapeHtml(job.reconcileModel)}</span><span>curator: ${escapeHtml(job.curatorVersion ?? 'unknown')}</span></p>`}
  <details class="audit-disclosure"><summary>Model phases</summary><pre>${escapeHtml(renderJson(job.phases))}</pre></details>
  ${job.decisionCounts === undefined ? '' : `<details class="audit-disclosure"><summary>Decision counts</summary><pre>${escapeHtml(renderJson(job.decisionCounts))}</pre></details>`}
  ${job.records === undefined ? '' : `<details class="audit-disclosure"><summary>Publication records</summary><pre>${escapeHtml(renderJson(job.records))}</pre></details>`}
</section>`;
    }).join('')}</div>`;
}

function unpublishedCandidateWrites(job: Readonly<{
    decisionCounts?: Readonly<{ADD: number; UPDATE: number}>;
    publishedGraphEntries: number;
    records?: ReadonlyArray<Readonly<{
        action: 'ADD' | 'UPDATE' | 'NOOP' | 'INVALIDATE';
        outcome: string;
    }>>;
}>): number {
    if (job.records !== undefined) {
        return job.records.filter((record) => (
            record.action !== 'NOOP' && !isPublishedFormationOutcome(record.outcome)
        )).length;
    }
    if (job.decisionCounts === undefined) return 0;
    return Math.max(
        0,
        job.decisionCounts.ADD + job.decisionCounts.UPDATE - job.publishedGraphEntries,
    );
}

function formationExecutionSummary(
    phases: ReadonlyArray<Readonly<{
        modelCallCount: number;
        modelCallCountComplete: boolean;
        repairCount: number;
    }>>,
): string {
    const modelCalls = phases.reduce((total, phase) => total + phase.modelCallCount, 0);
    const incompleteReports = phases.filter((phase) => !phase.modelCallCountComplete).length;
    const localRepairs = phases.reduce((total, phase) => total + phase.repairCount, 0);
    return `${formatModelCalls(modelCalls, incompleteReports)} · ${localRepairs} local repair(s)`;
}

function isPublishedFormationOutcome(outcome: string): boolean {
    return outcome === 'added' || outcome === 'updated' || outcome === 'invalidated';
}

function renderToolCalls(calls: NonNullable<ManifestSummary['results'][number]['agentToolCalls']>): string {
    if (calls.length === 0) return '<p class="empty">No tool calls were recorded.</p>';
    return `<div class="table-scroll"><table><thead><tr><th>Phase</th><th>Run</th><th>Tool</th><th>Status</th><th>Duration</th><th>Payload</th></tr></thead><tbody>${calls.map((call) => `<tr>
  <td>${escapeHtml(call.phase)}${call.sessionIndex === null ? '' : ` #${call.sessionIndex}`}</td>
  <td>${call.runId}</td>
  <td><code>${escapeHtml(call.toolName)}</code></td>
  <td>${escapeHtml(call.status)}${call.errorType === null ? '' : ` · ${escapeHtml(call.errorType)}`}</td>
  <td>${escapeHtml(formatDuration(call.durationMs))}</td>
  <td><details class="audit-disclosure"><summary>Show payload</summary><pre>${escapeHtml(renderJson({params: call.params, response: call.response}))}</pre></details></td>
</tr>`).join('')}</tbody></table></div>`;
}

function renderMemoryEntries(
    entries: NonNullable<ManifestSummary['results'][number]['memoryEntries']>,
): string {
    if (entries.length === 0) return '<p class="empty">No memory entries were published.</p>';
    return `<div class="memory-list">${entries.map((entry) => `<article class="memory-record">
  <header><strong>${escapeHtml(entry.entity)}</strong><code>${escapeHtml(entry.id)}</code></header>
  <p class="telemetry"><span>created: ${escapeHtml(entry.createdAt)}</span><span>updated: ${escapeHtml(entry.updatedAt)}</span></p>
  <pre>${escapeHtml(renderJson({data: entry.data, system: entry.system ?? null}))}</pre>
</article>`).join('')}</div>`;
}

function countReportClaimEntries(
    entries: NonNullable<ManifestSummary['results'][number]['memoryEntries']>,
): number {
    return entries.filter((entry) => entry.system?.claimAttribute != null).length;
}

function renderJson(value: unknown): string {
    return JSON.stringify(value, null, 2) ?? 'null';
}

function renderMetric(label: string, value: string): string {
    return `<div class="metric"><span class="label">${escapeHtml(label)}</span><span class="value">${escapeHtml(value)}</span></div>`;
}

function formatFormationJobTotals(
    formation: ManifestSummary['totals']['formation'] | null,
): string {
    if (formation === null || formation === undefined) return 'not reported';
    return `${formation.jobsCompleted} completed · ${formation.jobsFailed} failed · ${formation.jobsSkipped ?? 0} skipped`;
}

function formatFormationExecutionTotals(
    formation: Readonly<{
        modelCalls: number;
        modelCallCountIncompleteReports: number;
        localRepairs: number;
    }> | null,
): string {
    if (formation === null) return 'not reported';
    return `${formatModelCalls(
        formation.modelCalls,
        formation.modelCallCountIncompleteReports,
    )} · ${formation.localRepairs} repairs`;
}

function formatModelCalls(modelCalls: number, incompleteReports: number): string {
    if (incompleteReports === 0) return `${modelCalls} exact model call(s)`;
    return `≥${modelCalls} model call(s) · ${incompleteReports} incomplete count report(s)`;
}

function formatConsolidationTotals(
    consolidation: ManifestSummary['totals']['consolidation'] | null,
): string {
    if (consolidation === null || consolidation === undefined) return 'not reported';
    return `${consolidation.jobsCompleted}/${consolidation.conversationsExpected} completed`
        + (consolidation.jobsFailed === 0 ? '' : ` · ${consolidation.jobsFailed} failed`);
}

function formatQuestionConsolidation(
    consolidation: NonNullable<ManifestSummary['results'][number]['consolidation']> | null,
): string {
    if (consolidation === null) return 'not reported';
    const completed = consolidation.jobs.filter((job) => job.status === 'completed').length;
    const published = consolidation.jobs.reduce(
        (total, job) => total + (job.publishedEntryCount ?? 0),
        0,
    );
    return `${completed}/${consolidation.expectedConversations} completed`
        + ` · ${published} published · ${consolidation.memoryChanges.length} memory changes`;
}

function renderTypeSummary(summary: TypeSummary): string {
    const percent = summary.accuracy * 100;
    const score = summary.total === 0
        ? 'not sampled'
        : `${summary.correct}/${summary.total} · ${formatPercent(summary.accuracy)}`;
    return `<div class="type-row"><span>${escapeHtml(summary.type)}</span><span class="bar"><span style="width:${percent.toFixed(2)}%"></span></span><span class="score">${score}</span></div>`;
}

function renderValidityNotice(
    dataset: string | null,
    coveredStrata: number,
    totalStrata: number,
): string {
    const notes: string[] = [];
    if (dataset === 'oracle') {
        notes.push('The oracle dataset contains evidence sessions only; it does not measure distractor retrieval at LongMemEval-S scale.');
    }
    if (coveredStrata < totalStrata) {
        notes.push(`This run covers ${coveredStrata}/${totalStrata} ability strata, so its aggregate accuracy is not representative of the complete benchmark.`);
    }
    notes.push('The Sprout smart-profile judge is useful for regression testing but is not the official GPT-4o evaluator.');
    return `<section class="notice"><strong>How to interpret this score</strong>${notes.map((note) => `<div>${escapeHtml(note)}</div>`).join('')}</section>`;
}

function renderMetadata(
    manifest: ManifestSummary | null,
    firstRecord: SproutEvaluationRecord,
    resultFile: string,
    generatedAt: string,
): string {
    const entries: Array<[string, string]> = [
        ['Judge', firstRecord.autoeval_label.model],
        ['Judge resolved model', firstRecord.sprout_judge.model ?? 'not reported'],
        ['Generated', generatedAt],
        ['Result file', path.basename(resultFile)],
    ];
    if (manifest !== null) {
        const models = manifest.sprout.models;
        entries.unshift(
            ['Run', manifest.runId],
            ['Dataset', `${manifest.dataset.name} · ${manifest.dataset.sha256}`],
            ['Selection', manifest.dataset.selectionStrategy ?? 'legacy / not reported'],
            ['Subject', `${manifest.sprout.agentName} · ${manifest.sprout.provider} · ${manifest.sprout.runtimeMode}`],
            ['Answer model', models === undefined
                ? 'not reported'
                : `${models.answer.provider}/${models.answer.model} (${models.answer.profile})`],
            ['Formation models', models === undefined
                ? 'not reported'
                : `extraction ${models.extraction.model} · reconciliation ${models.reconciliation.model} · consolidation ${models.consolidation.model}`],
            ['Model contract', manifest.sprout.modelContractFingerprint ?? 'not reported'],
            ['Retrieval', manifest.sprout.retrieval === undefined
                ? 'not reported'
                : `${manifest.sprout.retrieval.profile} · vector=${String(manifest.sprout.retrieval.vectorEnabled)} · embedding=${String(manifest.sprout.retrieval.embeddingEnabled)}`],
            ['Consolidation inactivity', manifest.sprout.consolidationInactivityMs === undefined
                ? 'not reported'
                : `${formatNumber(manifest.sprout.consolidationInactivityMs)} ms`],
            ['Runtime image', `${manifest.sprout.image ?? 'unknown'} · ${manifest.sprout.imageId ?? 'id not reported'}`],
            ['Campaign shards', manifest.campaign === undefined ? 'single run' : String(manifest.campaign.shardCount)],
            ['Checkpoint contract', manifest.campaign === undefined
                ? 'resumable run-local checkpoints'
                : 'non-resumable merged output · checkpoints in source shards'],
            ['Upstream', manifest.upstreamCommit ?? 'unknown'],
            ['Completed', manifest.completedAt],
        );
    }
    return entries.map(([label, value]) => (
        `<span><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</span>`
    )).join('\n');
}

function buildDiagnosticReport(runId: string, failures: readonly QuestionResult[]): string {
    const cards = failures.map((result) => {
        const error = safeDiagnosticText(result.error ?? 'Unknown benchmark failure');
        const preview = error.length <= 180 ? error : `${error.slice(0, 179)}…`;
        const attempted = result.attemptedHypothesis === null
            ? '<p class="empty">No answer was produced before the failure.</p>'
            : diagnosticDetails(
                'Attempted answer',
                `${result.attemptedHypothesis.length} captured characters`,
                result.attemptedHypothesis,
                20_000,
            );
        return `<article>
  <header><h2>${escapeHtml(result.questionId)}</h2><span>${escapeHtml(result.questionType)}</span></header>
  ${diagnosticDetails('Failure', preview, error, 2_000)}
  ${attempted}
  ${diagnosticDetails(
        'Turn and answer formation jobs',
        `${result.formationJobs.length} exact/skip audit(s)`,
        result.formationJobs,
        50_000,
    )}
  ${diagnosticDetails(
        'Consolidation drain and exact jobs',
        result.consolidation === null
            ? 'no drain response captured'
            : `${result.consolidation.drainJobs.length} drain summary / ${result.consolidation.jobs.length} exact job(s)`,
        result.consolidation,
        50_000,
    )}
  ${diagnosticDetails(
        'Agent tool-call history',
        `${result.agentToolCalls.length} call(s)`,
        result.agentToolCalls,
        50_000,
    )}
  ${diagnosticDetails(
        'Memory snapshots and changes',
        `${result.memoryEntries.length} pre-answer / ${result.postAnswerMemoryEntries.length} terminal entries`,
        {
            sourceTurns: result.formationTurns.map((turn) => ({
                turnId: turn.turnId,
                runId: turn.runId,
                memoryChanges: turn.memoryChanges,
                memoryEntryCountAfter: turn.memoryEntryCountAfter,
            })),
            consolidationChanges: result.consolidation?.memoryChanges ?? [],
            preAnswerEntries: result.memoryEntries,
            postAnswerEntries: result.postAnswerMemoryEntries,
            answerChanges: result.answerMemoryChanges,
        },
        50_000,
    )}
</article>`;
    }).join('\n');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sprout LongMemEval diagnostics</title><style>
body{font:15px/1.45 system-ui,sans-serif;margin:0;background:#f5f7fb;color:#172033}main{max-width:1100px;margin:auto;padding:32px}article{background:white;border:1px solid #d9dfeb;border-radius:12px;padding:20px;margin:18px 0}header{display:flex;align-items:center;justify-content:space-between;gap:16px}h1,h2{margin:.2em 0}details{border-top:1px solid #e3e7ef;padding:10px 0}summary{cursor:pointer;font-weight:650}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#101827;color:#e8edf7;padding:14px;border-radius:8px;max-height:34rem;overflow:auto}.empty{color:#667085}
</style></head><body><main><h1>Sprout × LongMemEval failure diagnostics</h1>
<p>Run <code>${escapeHtml(runId)}</code> · ${failures.length} failed subject question(s). Values are bounded and credential-shaped text is redacted.</p>
${cards === '' ? '<p class="empty">No failed subject results were recorded.</p>' : cards}
</main></body></html>\n`;
}

function diagnosticDetails(
    label: string,
    summary: string,
    value: unknown,
    limit: number,
): string {
    const rendered = typeof value === 'string' ? value : renderJson(value);
    return `<details class="audit-disclosure"><summary>${escapeHtml(label)} · ${escapeHtml(summary)}</summary><pre>${escapeHtml(
        safeDiagnosticText(rendered, limit),
    )}</pre></details>`;
}

function formatTokenTotal(tokens: TokenTotals | null): string {
    if (tokens === null) return 'not reported';
    const total = formatNumber(tokens.inputTokens + tokens.outputTokens);
    return tokens.incompleteReports === 0
        ? total
        : `≥${total} · ${formatNumber(tokens.incompleteReports)} incomplete`;
}

function formatTokenUsage(usage: SproutEvaluationRecord['sprout_judge']['tokenUsage']): string {
    if (usage === null) return 'not reported';
    return `${formatNumber(usage.inputTokens ?? 0)} in · ${formatNumber(usage.outputTokens ?? 0)} out`;
}

function formatDuration(durationMs: number | null): string {
    if (durationMs === null) return 'not reported';
    return durationMs < 1_000 ? `${durationMs} ms` : `${(durationMs / 1_000).toFixed(1)} s`;
}

function formatMemoryPreparationTotal(
    preparation: ManifestSummary['totals']['memoryPreparation'] | null,
): string {
    if (preparation === null || preparation === undefined) return 'not reported';
    return `${preparation.hitsInjected}/${preparation.hitsFound} hits · ${preparation.injectedBytes} B`;
}

function formatMemoryContract(
    contract: ManifestSummary['totals']['memoryContract'] | null,
): string {
    if (contract === null || contract === undefined) return 'not reported';
    return `${contract.passed} passed · ${contract.failed} failed · ${contract.notRun} not run`;
}

function formatAnswerMemoryContract(
    contract: NonNullable<ManifestSummary['results'][number]['answerMemoryContract']> | null,
): string {
    if (contract === null) return 'not reported';
    return `prep ${contract.preparation} · anchored recall ${contract.anchoredRecall}`;
}

function formatPercent(value: number): string {
    return `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value: number): string {
    return new Intl.NumberFormat('en-US').format(value);
}

function requireReference(
    references: ReadonlyMap<string, LongMemEvalQuestion>,
    questionId: string,
): LongMemEvalQuestion {
    const reference = references.get(questionId);
    if (reference === undefined) throw new Error(`Missing dataset reference: ${questionId}`);
    return reference;
}

function escapeHtml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

function safeHtmlId(value: string): string {
    return value.replace(/[^A-Za-z0-9_-]/gu, '-');
}
