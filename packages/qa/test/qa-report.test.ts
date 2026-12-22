import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {QaReportService} from '../src/tools/qa-report-tool.group';

const BASE_URL = 'https://staging.example.test/api';
const CONTRACT_DIGEST = `sha256:${'d'.repeat(64)}`;

function call(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        sequence: 0,
        requestDigest: `sha256:${'a'.repeat(64)}`,
        agentName: 'api-tester',
        toolName: 'openapi_probe',
        stateChanging: false,
        operationKey: 'GET /orders',
        operationId: 'listOrders',
        contractDigest: CONTRACT_DIGEST,
        method: 'GET',
        url: `${BASE_URL}/orders`,
        query: {},
        headers: {},
        body: '',
        intent: 'list orders',
        status: 'success',
        responseStatus: 200,
        responseBodySnippet: '{"orders":[]}',
        responseBodyBytes: 13,
        outcome: 'responded',
        durationMs: 40,
        unparseable: false,
        ...overrides,
    };
}

function journal(
    httpCalls: readonly Record<string, unknown>[],
    integrity: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        httpCalls,
        otherToolCalls: [],
        containerTools: [],
        integrity: {
            settled: true,
            complete: true,
            recordedRequestCount: httpCalls.length,
            claimedRequestCount: httpCalls.length,
            unparseableRecords: 0,
            listTruncated: false,
            notes: [],
            ...integrity,
        },
    };
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        summary: 'Exercised the order listing.',
        completed: true,
        attemptedRequestCount: 1,
        findings: [],
        settledCheckIds: [],
        notExercised: [],
        blockers: [],
        ...overrides,
    };
}

function postmanInput(
    httpCalls: readonly Record<string, unknown>[],
): Record<string, unknown> {
    return {
        journal: journal(httpCalls),
        targetLabel: 'staging / order-api',
        targetUrl: BASE_URL,
    };
}

function finalizeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const service = new QaReportService();
    const calls = (overrides.httpCalls as Record<string, unknown>[] | undefined) ?? [call()];
    const charter = (overrides.charter as Record<string, unknown> | undefined) ?? {};
    return {
        charter: {
            targetLabel: 'staging / order-api',
            swaggerUrl: `${BASE_URL}/openapi.yaml`,
            targetUrl: BASE_URL,
            contractDigest: CONTRACT_DIGEST,
            checks: [{id: 'check-1', statement: 'List orders works.', source: 'caller_focus'}],
            ...charter,
        },
        journal: journal(calls, (overrides.integrity as Record<string, unknown>) ?? {}),
        draft: draft({settledCheckIds: ['check-1'], ...(overrides.draft as Record<string, unknown> ?? {})}),
        logs: null,
        postman: service.buildPostmanCollection(postmanInput(calls)),
    };
}

void test('a confirmed finding survives only when its cited request was recorded', () => {
    const service = new QaReportService();
    const digest = `sha256:${'a'.repeat(64)}`;
    const report = service.finalizeReport(finalizeInput({
        draft: {
            findings: [
                {
                    title: 'Orders endpoint returns 500 for an empty page',
                    severity: 'major',
                    disposition: 'confirmed',
                    expected: 'An empty list',
                    observed: 'HTTP 500',
                    requestDigests: [digest],
                },
                {
                    title: 'Rate limiting looks wrong',
                    severity: 'minor',
                    disposition: 'confirmed',
                    expected: 'A 429 after the limit',
                    observed: 'No 429 seen',
                    requestDigests: [`sha256:${'b'.repeat(64)}`],
                },
            ],
        },
    }));

    assert.deepEqual(
        report.findings.map(({title}) => title),
        ['Orders endpoint returns 500 for an empty page'],
    );
    // A claim the record cannot support is kept and named, never silently
    // dropped and never presented as evidence.
    assert.equal(report.unverifiedClaims.length, 1);
    assert.match(report.unverifiedClaims[0]?.reason ?? '', /none of its cited requests/u);
    assert.equal(report.outcome, 'defects_found');
});

void test('a confirmed finding citing nothing at all is demoted', () => {
    const report = new QaReportService().finalizeReport(finalizeInput({
        draft: {
            findings: [{
                title: 'Something felt slow',
                severity: 'observation',
                disposition: 'confirmed',
                expected: 'Fast',
                observed: 'Slow',
                requestDigests: [],
            }],
        },
    }));
    assert.deepEqual(report.findings, []);
    assert.match(report.unverifiedClaims[0]?.reason ?? '', /cited no request/u);
});

void test('an uncertain finding is kept as uncertain without evidence', () => {
    const report = new QaReportService().finalizeReport(finalizeInput({
        draft: {
            findings: [{
                title: 'Possible race on concurrent updates',
                severity: 'major',
                disposition: 'uncertain',
                expected: 'Serialized updates',
                observed: 'Could not settle within the session',
                requestDigests: [],
            }],
        },
    }));
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.disposition, 'uncertain');
    assert.deepEqual(report.findings[0]?.evidence, []);
    assert.equal(report.outcome, 'inconclusive');
});

void test('an incomplete record cannot yield a passing verdict', () => {
    const report = new QaReportService().finalizeReport(finalizeInput({
        integrity: {
            complete: false,
            settled: false,
            claimedRequestCount: 4,
            notes: ['The tester reported 4 request(s) while 1 were recorded.'],
        },
    }));
    assert.equal(report.outcome, 'inconclusive');
    // Said in the summary itself, not only in a field a reader might skip.
    assert.match(report.summary, /not a claim that no other request was made/u);
    assert.equal(report.journalIntegrity.complete, false);
});

void test('a run with no settled checks cannot yield a passing verdict', () => {
    const report = new QaReportService().finalizeReport(finalizeInput({
        draft: {settledCheckIds: [], attemptedRequestCount: 0},
        httpCalls: [],
    }));
    assert.equal(report.outcome, 'inconclusive');
    assert.equal(report.coverage.settled, 0);
});

void test('a run must settle every unique charter check and reject unknown or duplicate ids', () => {
    const checks = [
        {id: 'check-1', statement: 'List orders works.', source: 'caller_focus'},
        {id: 'check-2', statement: 'Missing orders are handled.', source: 'caller_focus'},
    ];
    const partial = new QaReportService().finalizeReport(finalizeInput({
        charter: {checks},
        draft: {settledCheckIds: ['check-1']},
    }));
    assert.equal(partial.outcome, 'inconclusive');

    for (const settledCheckIds of [
        ['check-1', 'check-2', 'check-2'],
        ['check-1', 'check-2', 'unknown'],
    ]) {
        const report = new QaReportService().finalizeReport(finalizeInput({
            charter: {checks},
            draft: {settledCheckIds},
        }));
        assert.equal(report.outcome, 'inconclusive');
    }
});

void test('not-exercised checks cannot produce a passing verdict', () => {
    const checks = [
        {id: 'check-1', statement: 'List orders works.', source: 'caller_focus'},
        {id: 'check-2', statement: 'Missing orders are handled.', source: 'caller_focus'},
    ];
    const report = new QaReportService().finalizeReport(finalizeInput({
        charter: {checks},
        draft: {
            settledCheckIds: ['check-1', 'check-2'],
            notExercised: [{checkId: 'check-2', reason: 'The fixture was unavailable.'}],
        },
    }));
    assert.equal(report.outcome, 'inconclusive');
    assert.deepEqual(report.coverage.notExercised, [{
        checkId: 'check-2',
        reason: 'The fixture was unavailable.',
    }]);
});

void test('not-exercised ids must be unique, known, and disjoint from settled ids', () => {
    const checks = [
        {id: 'check-1', statement: 'List orders works.', source: 'caller_focus'},
        {id: 'check-2', statement: 'Missing orders are handled.', source: 'caller_focus'},
    ];
    for (const notExercised of [
        [
            {checkId: 'check-2', reason: 'not run'},
            {checkId: 'check-2', reason: 'still not run'},
        ],
        [{checkId: 'unknown', reason: 'not run'}],
        [{checkId: 'check-1', reason: 'already settled'}],
    ]) {
        const report = new QaReportService().finalizeReport(finalizeInput({
            charter: {checks},
            draft: {settledCheckIds: ['check-1'], notExercised},
        }));
        assert.equal(report.outcome, 'inconclusive');
    }
});

void test('a clean, complete run passes', () => {
    const report = new QaReportService().finalizeReport(finalizeInput());
    assert.equal(report.outcome, 'passed');
    assert.equal(report.activity.recordedRequests, 1);
    assert.equal(report.activity.stateChangingRequests, 0);
});

void test('the exported collection is deterministic and free of secrets', () => {
    const service = new QaReportService();
    const calls = [
        call(),
        call({
            sequence: 1,
            requestDigest: `sha256:${'c'.repeat(64)}`,
            toolName: 'openapi_request',
            stateChanging: true,
            method: 'POST',
            url: `${BASE_URL}/orders`,
            body: '{"sku":"x"}',
            responseStatus: 201,
        }),
    ];
    const first = service.buildPostmanCollection(postmanInput(calls));
    const second = service.buildPostmanCollection(postmanInput(calls));

    assert.equal(first.status, 'included');
    assert.equal(first.requestCount, 2);
    assert.equal(first.collection, second.collection, 'the same journal must export identically');
    assert.ok(first.collection);
    assert.equal(first.collection.includes('super-secret-token'), false);
    // Auth is a collection-level variable that ships empty, so the artifact is
    // secret-free by construction rather than by scrubbing.
    assert.match(first.collection, /\{\{authToken\}\}/u);
    assert.match(first.collection, /\{\{baseUrl\}\}/u);
});

void test('Postman export always uses collection-level Bearer auth', () => {
    const exported = new QaReportService().buildPostmanCollection(postmanInput([call()]));
    assert.match(exported.collection ?? '', /"type":"bearer"/u);
    assert.match(exported.collection ?? '', /\{\{authToken\}\}/u);
    assert.equal(exported.collection?.includes('super-secret-token'), false);
});

void test('a redacted value becomes a variable a human must fill in', () => {
    const exported = new QaReportService().buildPostmanCollection(postmanInput([
        call({query: {api_key: ['[REDACTED]'], page: ['2']}}),
    ]));
    assert.ok(exported.collection);
    assert.match(exported.collection, /\{\{secret_api_key\}\}/u);
    assert.ok(exported.variables.some(({key}) => key === 'secret_api_key'));
});

void test('an unreadable record is counted but never exported', () => {
    const exported = new QaReportService().buildPostmanCollection(postmanInput([
        call(),
        call({sequence: 1, unparseable: true, method: '', url: ''}),
    ]));
    assert.equal(exported.requestCount, 1);
    assert.equal(exported.status, 'partial');
    assert.deepEqual(
        exported.omitted.map(({reason}) => reason),
        ['unparseable_params'],
    );
});

void test('a recorded redirect is flagged because Postman follows one and the platform did not', () => {
    const exported = new QaReportService().buildPostmanCollection(postmanInput([
        call({responseStatus: 302}),
    ]));
    assert.ok(exported.collection);
    assert.match(exported.collection, /did not follow this redirect/u);
});

void test('a collection over budget is refused rather than silently trimmed', () => {
    const calls = Array.from({length: 400}, (_, index) => call({
        sequence: index,
        requestDigest: `sha256:${String(index).padStart(64, '0')}`,
        toolName: 'openapi_request',
        stateChanging: true,
        method: 'POST',
        // Each request alone is within its own bound; together they are not.
        body: 'z'.repeat(16_000),
        responseBodySnippet: 'w'.repeat(16_000),
    }));
    const exported = new QaReportService().buildPostmanCollection(postmanInput(calls));
    assert.equal(exported.status, 'omitted');
    assert.equal(exported.collection, null);
    assert.match(exported.reason ?? '', /budget/u);
});
