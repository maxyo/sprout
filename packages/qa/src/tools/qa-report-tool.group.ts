import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {Tool} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {
    ManualTestReportSchema,
    QaBuildPostmanInputSchema,
    QaFinalizeReportInputSchema,
    QaPostmanExportSchema,
    type QaRecordedCall,
} from '../contracts/journal';
import {stableJson} from '../integrations/http-target.service';

/**
 * A collection larger than this is not offered. It would be opened and run
 * against a live system, and a silently trimmed one is worse than none.
 */
const POSTMAN_MAX_BYTES = 2 * 1024 * 1024;

const POSTMAN_SCHEMA_URL =
    'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

/** What the tool-call journal writes in place of a value it considered secret. */
const REDACTED_MARKER = '[REDACTED]';

@Injectable()
export class QaReportService {
    /**
     * Renders the recorded requests as a Postman collection a human can replay.
     *
     * It is built from the journal, never from the tester's account, and it is
     * secret-free by construction rather than by scrubbing: authentication is a
     * collection-level variable that ships empty, and any value the journal
     * already redacted becomes a named variable a human must fill in.
     */
    @Tool({
        name: 'qa_build_postman_collection',
        description: 'Render a deterministic, secret-free Postman collection from a recorded QA run journal.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: QaBuildPostmanInputSchema,
        output: QaPostmanExportSchema,
    })
    buildPostmanCollection(rawInput: unknown): z.infer<typeof QaPostmanExportSchema> {
        const input = QaBuildPostmanInputSchema.parse(rawInput);
        const omitted: {
            sequence: number;
            requestDigest: string;
            reason: 'unparseable_params' | 'size_budget' | 'not_dispatched';
        }[] = [];
        const secretKeys = new Set<string>();

        const exportable = input.journal.httpCalls.filter((call) => {
            if (call.unparseable) {
                omitted.push({
                    sequence: call.sequence,
                    requestDigest: call.requestDigest,
                    reason: 'unparseable_params',
                });
                return false;
            }
            if (call.method === '' || call.url === '') {
                omitted.push({
                    sequence: call.sequence,
                    requestDigest: call.requestDigest,
                    reason: 'not_dispatched',
                });
                return false;
            }
            return true;
        });

        const items = exportable.map((call) => postmanItem(call, input.targetUrl, secretKeys));
        const collectionBearerAuth = exportable.length > 0;
        const variables = [
            {key: 'authToken', description: 'Token for the target. Deliberately empty.'},
            {key: 'baseUrl', description: input.targetUrl},
            ...[...secretKeys].sort().map((key) => ({
                key: `secret_${key}`,
                description: `The platform redacted "${key}"; supply it to replay this request.`,
            })),
        ];

        const build = (entries: readonly Record<string, unknown>[]): Record<string, unknown> => ({
            info: {
                name: `manual-test ${input.targetLabel}`,
                _postman_id: deterministicUuid({
                    targetLabel: input.targetLabel,
                    digests: exportable.map(({requestDigest}) => requestDigest),
                }),
                schema: POSTMAN_SCHEMA_URL,
                description: 'Recorded by a Sprout manual-test run. Requests are exactly '
                    + 'what the platform sent; responses are what it received. Set '
                    + '{{authToken}} before running.',
            },
            auth: collectionBearerAuth
                ? {
                    type: 'bearer',
                    bearer: [{key: 'token', value: '{{authToken}}', type: 'string'}],
                }
                : {type: 'noauth'},
            variable: [
                {key: 'authToken', value: '', type: 'string'},
                {key: 'baseUrl', value: input.targetUrl, type: 'string'},
                ...[...secretKeys].sort().map((key) => ({
                    key: `secret_${key}`,
                    value: '',
                    type: 'string',
                })),
            ],
            item: entries,
        });

        // Degrade in a fixed order, recording every drop, rather than emitting
        // something that looks complete and is not.
        const stages: {entries: Record<string, unknown>[]; note: string | null}[] = [
            {entries: items, note: null},
            {entries: items.map(withoutResponseBodies), note: 'response bodies dropped'},
            {entries: items.map(withoutResponses), note: 'recorded responses dropped'},
        ];
        for (const stage of stages) {
            // Serialized with sorted keys so re-exporting the same journal
            // produces byte-identical output.
            const collection = stableJson(build(stage.entries));
            if (Buffer.byteLength(collection, 'utf8') <= POSTMAN_MAX_BYTES) {
                return QaPostmanExportSchema.parse({
                    status: omitted.length > 0 || stage.note !== null ? 'partial' : 'included',
                    reason: stage.note,
                    requestCount: stage.entries.length,
                    omitted,
                    variables,
                    collection,
                });
            }
        }

        return QaPostmanExportSchema.parse({
            status: 'omitted',
            reason: 'The collection exceeds the export budget even without responses.',
            requestCount: 0,
            omitted: [
                ...omitted,
                ...exportable.map((call) => ({
                    sequence: call.sequence,
                    requestDigest: call.requestDigest,
                    reason: 'size_budget' as const,
                })),
            ].slice(0, 1_000),
            variables,
            collection: null,
        });
    }

    /**
     * Reconciles what the tester claims against what the platform recorded.
     *
     * A finding survives as a finding only when every request it cites resolves
     * to a recorded call. Anything else is demoted to an unverified claim —
     * kept, because an unsupported claim is worth seeing, but never presented
     * as evidence.
     */
    @Tool({
        name: 'qa_finalize_report',
        description: 'Reconcile a tester draft with the recorded run journal and produce the canonical manual-test report.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: QaFinalizeReportInputSchema,
        output: ManualTestReportSchema,
    })
    finalizeReport(rawInput: unknown): z.infer<typeof ManualTestReportSchema> {
        const input = QaFinalizeReportInputSchema.parse(rawInput);
        const byDigest = new Map(
            input.journal.httpCalls
                .filter(({requestDigest}) => requestDigest !== '')
                .map((call) => [call.requestDigest, call]),
        );

        const findings: z.infer<typeof ManualTestReportSchema>['findings'] = [];
        const unverifiedClaims: {title: string; reason: string}[] = [];

        for (const finding of input.draft.findings) {
            const resolved = finding.requestDigests
                .map((digest) => byDigest.get(digest))
                .filter((call): call is QaRecordedCall => call !== undefined);
            if (finding.disposition === 'confirmed' && resolved.length === 0) {
                unverifiedClaims.push({
                    title: finding.title,
                    reason: finding.requestDigests.length === 0
                        ? 'Reported as confirmed but cited no request.'
                        : 'Reported as confirmed but none of its cited requests were recorded.',
                });
                continue;
            }
            findings.push({
                title: finding.title,
                severity: finding.severity,
                disposition: finding.disposition,
                expected: finding.expected,
                observed: finding.observed,
                evidence: resolved.map((call) => ({
                    requestDigest: call.requestDigest,
                    sequence: call.sequence,
                    method: call.method,
                    url: call.url,
                    responseStatus: call.responseStatus,
                })),
            });
        }

        const confirmedBlocking = findings.some(({disposition, severity}) =>
            disposition === 'confirmed' && (severity === 'blocker' || severity === 'major'));
        const integrity = input.journal.integrity;
        const charterCheckIds = input.charter.checks.map(({id}) => id);
        const coveredCheckIds = new Set(charterCheckIds);
        const settledCheckIds = input.draft.settledCheckIds;
        const settled = new Set(settledCheckIds);
        const settledCount = [...settled].filter((id) => coveredCheckIds.has(id)).length;
        const charterIdsUnique = coveredCheckIds.size === charterCheckIds.length;
        const settledIdsUnique = settled.size === settledCheckIds.length;
        const hasUnknownSettledIds = settledCheckIds.some((id) => !coveredCheckIds.has(id));
        const notExercisedCheckIds = input.draft.notExercised.map(({checkId}) => checkId);
        const notExercised = new Set(notExercisedCheckIds);
        const notExercisedIdsUnique = notExercised.size === notExercisedCheckIds.length;
        const hasUnknownNotExercisedIds = notExercisedCheckIds
            .some((id) => !coveredCheckIds.has(id));
        const settledAndNotExercisedDisjoint = settledCheckIds
            .every((id) => !notExercised.has(id));
        const allChecksSettled = charterCheckIds.length > 0
            && charterIdsUnique
            && settledIdsUnique
            && !hasUnknownSettledIds
            && notExercisedCheckIds.length === 0
            && notExercisedIdsUnique
            && !hasUnknownNotExercisedIds
            && settledAndNotExercisedDisjoint
            && settledCount === charterCheckIds.length;

        // Inconclusive is not a failure mode to hide. "Passed" requires all of:
        // the tester finished, the record is complete, every claim it made was
        // supported, and nothing was left unsettled — an unsettled finding is
        // precisely the case where saying "passed" would mislead.
        const outcome = findings.some(({disposition}) => disposition === 'confirmed')
            ? 'defects_found'
            : (!input.draft.completed
                || !integrity.complete
                || !allChecksSettled
                || unverifiedClaims.length > 0
                || findings.some(({disposition}) => disposition === 'uncertain')
                ? 'inconclusive'
                : 'passed');

        return ManualTestReportSchema.parse({
            outcome,
            summary: summarize(input.draft.summary, outcome, integrity, confirmedBlocking),
            targetLabel: input.charter.targetLabel,
            swaggerUrl: input.charter.swaggerUrl,
            targetUrl: input.charter.targetUrl,
            contractDigest: input.charter.contractDigest,
            findings,
            unverifiedClaims,
            coverage: {
                checks: input.charter.checks.length,
                settled: settledCount,
                notExercised: input.draft.notExercised,
            },
            activity: {
                recordedRequests: input.journal.httpCalls.length,
                stateChangingRequests: input.journal.httpCalls
                    .filter(({stateChanging}) => stateChanging).length,
                otherToolCalls: input.journal.otherToolCalls.length,
                containerTools: input.journal.containerTools,
            },
            journalIntegrity: integrity,
            logCorrelation: input.logs,
            postman: input.postman,
            blockers: input.draft.blockers,
        });
    }
}

function summarize(
    draftSummary: string,
    outcome: string,
    integrity: z.infer<typeof QaFinalizeReportInputSchema>['journal']['integrity'],
    confirmedBlocking: boolean,
): string {
    const lines = [draftSummary.trim()];
    if (outcome === 'defects_found' && confirmedBlocking) {
        lines.push('At least one confirmed finding is blocking or major.');
    }
    if (!integrity.complete) {
        // Said plainly and every time: the account is of what was recorded, and
        // the recording is not provably complete.
        lines.push(
            `This report accounts for the ${integrity.recordedRequestCount} request(s) the `
            + 'platform recorded. It is not a claim that no other request was made: '
            + integrity.notes.join(' '),
        );
    }
    return lines.join('\n\n').slice(0, 8_000);
}

function postmanItem(
    call: QaRecordedCall,
    targetUrl: string,
    secretKeys: Set<string>,
): Record<string, unknown> {
    const url = new URL(call.url);
    const underTarget = call.url === targetUrl || call.url.startsWith(`${targetUrl}/`);
    const remainder = !underTarget
        ? url.pathname
        : call.url.slice(targetUrl.length);
    const rawBase = underTarget ? '{{baseUrl}}' : url.origin;

    const query = Object.entries(call.query)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .flatMap(([key, values]) => values.map((value) => {
            if (value !== REDACTED_MARKER) return {key, value};
            secretKeys.add(key);
            return {key, value: `{{secret_${key}}}`};
        }));
    const headers = Object.entries(call.headers)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, value]) => {
            if (value !== REDACTED_MARKER) return {key, value};
            secretKeys.add(key);
            return {key, value: `{{secret_${key}}}`};
        });
    headers.sort(({key: left}, {key: right}) =>
        left < right ? -1 : left > right ? 1 : 0,
    );

    const notes = [
        call.intent === '' ? null : `Intent: ${call.intent}`,
        `Digest: ${call.requestDigest}`,
        // Postman follows redirects by default while the platform did not, so a
        // human replaying a 3xx would otherwise observe something the run never
        // saw.
        call.responseStatus !== null && call.responseStatus >= 300 && call.responseStatus < 400
            ? 'The platform did not follow this redirect; Postman will unless you disable it.'
            : null,
    ].filter((note): note is string => note !== null);

    return {
        name: `${String(call.sequence).padStart(3, '0')} ${call.method} ${remainder || '/'}`,
        request: {
            method: call.method,
            header: headers,
            ...(call.body === '' ? {} : {
                body: {mode: 'raw', raw: call.body, options: {raw: {language: 'json'}}},
            }),
            url: {
                raw: `${rawBase}${remainder}`,
                host: [rawBase],
                path: remainder.split('/').filter((segment) => segment.length > 0),
                ...(query.length === 0 ? {} : {query}),
            },
            description: notes.join('\n'),
        },
        response: call.responseStatus === null ? [] : [{
            name: 'recorded',
            code: call.responseStatus,
            status: String(call.responseStatus),
            body: call.responseBodySnippet,
            header: [],
        }],
    };
}

function withoutResponseBodies(item: Record<string, unknown>): Record<string, unknown> {
    const responses = Array.isArray(item.response) ? item.response : [];
    return {
        ...item,
        response: responses.map((response) => {
            const record = response as Record<string, unknown>;
            const {body, ...rest} = record;
            void body;
            return rest;
        }),
    };
}

function withoutResponses(item: Record<string, unknown>): Record<string, unknown> {
    return {...item, response: []};
}

function deterministicUuid(value: unknown): string {
    const bytes = createHash('sha256').update(stableJson(value)).digest().subarray(0, 16);
    bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
    bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
    const hex = bytes.toString('hex');
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20),
    ].join('-');
}
