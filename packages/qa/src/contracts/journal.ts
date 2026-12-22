import {defineContract, z} from '@sprout/sdk/package';
import {QaSessionDraftSchema, QaLogCorrelationDraftSchema, QaCheckSchema} from './session';
import {AuthSchemeSchema} from './http-call';
import {OpenApiContractDigestSchema} from './openapi';

/**
 * One HTTP call as the platform recorded it — not as the tester described it.
 * Everything here comes from the tool-call journal, which is written by the
 * dispatcher rather than by the agent.
 */
export const QaRecordedCallSchema = z.object({
    sequence: z.number().int().nonnegative(),
    requestDigest: z.string().trim().max(128),
    operationKey: z.string().trim().max(2_304),
    operationId: z.string().trim().max(512).nullable(),
    contractDigest: OpenApiContractDigestSchema.nullable(),
    agentName: z.string().trim().min(1).max(128),
    toolName: z.string().trim().min(1).max(128),
    stateChanging: z.boolean(),
    // Empty when the recorded arguments could not be read back. The call is
    // still listed and counted — dropping it would understate what the session
    // did — but it carries nothing that could be replayed.
    method: z.string().trim().max(16),
    url: z.string().trim().max(2_048),
    query: z.record(z.string(), z.array(z.string()).max(256)),
    headers: z.record(z.string(), z.string()),
    body: z.string().max(16_384),
    intent: z.string().max(500),
    authHeaderName: z.string().max(64).nullable().optional(),
    authScheme: AuthSchemeSchema.optional(),
    status: z.string().trim().min(1).max(32),
    responseStatus: z.number().int().nullable(),
    responseBodySnippet: z.string().max(16_384),
    responseBodyBytes: z.number().int().nonnegative().nullable(),
    outcome: z.string().max(64),
    durationMs: z.number().int().nullable(),
    /**
     * True when the stored arguments did not parse. Such a call is counted but
     * never exported: a half-read request replayed against a live system would
     * be a different request.
     */
    unparseable: z.boolean(),
}).strict();

export const QaContainerToolUseSchema = z.object({
    toolName: z.string().trim().min(1).max(128),
    calls: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
}).strict();

/**
 * How far the record can be trusted. These are not diagnostics: the report
 * quotes them, because a caller acting on an incomplete account should know it
 * is incomplete.
 */
export const QaJournalIntegritySchema = z.object({
    settled: z.boolean()
        .describe('False when the journal was still growing while it was read.'),
    complete: z.boolean()
        .describe('False when the recorded count disagrees with what the tester claimed.'),
    recordedRequestCount: z.number().int().nonnegative(),
    claimedRequestCount: z.number().int().nonnegative(),
    unparseableRecords: z.number().int().nonnegative(),
    listTruncated: z.boolean(),
    notes: z.array(z.string().trim().min(1).max(500)).max(20),
}).strict();

export const QaRunJournalSchema = defineContract('sprout://contracts/qa-run-journal', z.object({
    httpCalls: z.array(QaRecordedCallSchema).max(1_000),
    otherToolCalls: z.array(z.object({
        sequence: z.number().int().nonnegative(),
        agentName: z.string().trim().min(1).max(128),
        toolName: z.string().trim().min(1).max(128),
        status: z.string().trim().min(1).max(32),
    }).strict()).max(1_000),
    containerTools: z.array(QaContainerToolUseSchema).max(64),
    integrity: QaJournalIntegritySchema,
}).strict());

export const QaCollectJournalInputSchema = z.object({
    claimedRequestCount: z.number().int().min(0).max(1_000),
    settleMs: z.number().int().min(0).max(5_000),
    limit: z.number().int().min(1).max(1_000),
}).strict();

export const QaPostmanExportSchema = defineContract(
    'sprout://contracts/qa-postman-export',
    z.object({
        status: z.enum(['included', 'partial', 'omitted']),
        reason: z.string().max(500).nullable(),
        requestCount: z.number().int().nonnegative(),
        omitted: z.array(z.object({
            sequence: z.number().int().nonnegative(),
            requestDigest: z.string().max(128),
            reason: z.enum(['unparseable_params', 'size_budget', 'not_dispatched']),
        }).strict()).max(1_000),
        variables: z.array(z.object({
            key: z.string().trim().min(1).max(128),
            description: z.string().max(500),
        }).strict()).max(64),
        /**
         * Postman Collection v2.1, serialized. A string rather than an object
         * because the artifact's shape belongs to Postman and is saved to a file
         * verbatim — modelling it here would claim an ownership this package does
         * not have, and an opaque object is not expressible as a static type.
         */
        collection: z.string().max(2_097_152).nullable(),
    }).strict(),
);

export const QaBuildPostmanInputSchema = z.object({
    journal: QaRunJournalSchema,
    targetLabel: z.string().trim().min(1).max(128),
    targetUrl: z.string().trim().min(1).max(2_048),
}).strict();

export const QaFinalizeReportInputSchema = z.object({
    charter: z.object({
        targetLabel: z.string().trim().min(1).max(128),
        swaggerUrl: z.string().trim().min(1).max(2_048),
        targetUrl: z.string().trim().min(1).max(2_048),
        contractDigest: OpenApiContractDigestSchema,
        checks: z.array(QaCheckSchema).max(64),
    }).strict(),
    journal: QaRunJournalSchema,
    draft: QaSessionDraftSchema,
    logs: QaLogCorrelationDraftSchema.nullable(),
    postman: QaPostmanExportSchema,
}).strict();

export const QaFindingSchema = z.object({
    title: z.string().trim().min(1).max(300),
    severity: z.enum(['blocker', 'major', 'minor', 'observation']),
    disposition: z.enum(['confirmed', 'uncertain']),
    expected: z.string().max(2_000),
    observed: z.string().max(2_000),
    /** Only digests that resolve to a recorded call survive here. */
    evidence: z.array(z.object({
        requestDigest: z.string().max(128),
        sequence: z.number().int().nonnegative(),
        method: z.string().max(16),
        url: z.string().max(2_048),
        responseStatus: z.number().int().nullable(),
    }).strict()).max(20),
}).strict();

export const ManualTestReportSchema = defineContract(
    'sprout://contracts/manual-test-report',
    z.object({
        outcome: z.enum(['passed', 'defects_found', 'inconclusive']),
        summary: z.string().trim().min(1).max(8_000),
        targetLabel: z.string().trim().min(1).max(128),
        swaggerUrl: z.string().trim().min(1).max(2_048),
        targetUrl: z.string().trim().min(1).max(2_048),
        contractDigest: OpenApiContractDigestSchema,
        findings: z.array(QaFindingSchema).max(50),
        /**
         * Claims the tester made that no recorded request supports. They are kept
         * rather than dropped: an unsupported claim is itself worth seeing, but it
         * is never presented as a finding.
         */
        unverifiedClaims: z.array(z.object({
            title: z.string().max(300),
            reason: z.string().max(500),
        }).strict()).max(50),
        coverage: z.object({
            checks: z.number().int().nonnegative(),
            settled: z.number().int().nonnegative(),
            notExercised: z.array(z.object({
                checkId: z.string().max(128),
                reason: z.string().max(1_000),
            }).strict()).max(64),
        }).strict(),
        activity: z.object({
            recordedRequests: z.number().int().nonnegative(),
            stateChangingRequests: z.number().int().nonnegative(),
            otherToolCalls: z.number().int().nonnegative(),
            containerTools: z.array(QaContainerToolUseSchema).max(64),
        }).strict(),
        journalIntegrity: QaJournalIntegritySchema,
        logCorrelation: QaLogCorrelationDraftSchema.nullable(),
        postman: QaPostmanExportSchema,
        blockers: z.array(z.string().max(1_000)).max(20),
    }).strict(),
);

export type QaRecordedCall = z.infer<typeof QaRecordedCallSchema>;
export type QaRunJournal = z.infer<typeof QaRunJournalSchema>;
export type QaPostmanExport = z.infer<typeof QaPostmanExportSchema>;
