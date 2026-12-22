import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    MAX_TRANSPORT_ERROR_CHARS, MAX_TRANSPORT_EVENTS, summarizeTransportError,
    summarizeTransportPayload, TransportSnapshotSchema,
} from '../overlay/src/eval/eval-transport-diagnostics';
import {EvalTransportDiagnosticsService} from '../overlay/src/eval/eval-transport-diagnostics.service';

const network = (cause: unknown, stream = false) => ({
    name: 'LlmApiProviderError', status: null,
    originalError: {name: 'AxAIServiceNetworkError',
        ...(stream ? {context: {streamMetrics: {streamChunks: 1}}} : {}),
        originalError: {name: 'TypeError', message: 'fetch failed', cause}},
});

void test('nested AggregateError reports connect failures without exposing error payloads', () => {
    const secret = 'sk-live-private-token';
    const summary = summarizeTransportError({
        ...network({name: 'AggregateError', code: 'ETIMEDOUT', errors: [
            {code: 'ETIMEDOUT', syscall: 'connect', address: 'private-address', message: secret},
            {code: 'ENETUNREACH', syscall: 'connect', stack: secret},
        ]}),
        message: secret, headers: {authorization: secret}, requestBody: {prompt: secret},
        responseBody: {token: secret}, url: `https://private.example/?token=${secret}`,
    });
    assert.deepEqual(summary, {phase: 'connect', codes: ['ENETUNREACH', 'ETIMEDOUT'],
        syscalls: ['connect'], httpStatus: null, truncated: false});
    assert.doesNotMatch(JSON.stringify(summary), /private|token|https|authorization|prompt/u);
});

void test('read reset with unknown response phase, stream termination, abort and HTTP status stay distinct', () => {
    assert.equal(summarizeTransportError(network({code: 'ECONNRESET', syscall: 'read'})).phase, 'transport_read');
    assert.equal(summarizeTransportError({...network({code: 'ECONNRESET'}), responseBody: null}).phase, 'unknown');
    assert.equal(summarizeTransportError(network({code: 'UND_ERR_HEADERS_TIMEOUT'})).phase, 'pre_response');
    assert.equal(summarizeTransportError(network({code: 'ECONNRESET', syscall: 'read'}, true)).phase, 'stream');
    assert.equal(summarizeTransportError({name: 'AxAIServiceStreamTerminatedError'}).phase, 'stream');
    assert.equal(summarizeTransportError({originalError: {name: 'AxAIServiceAbortedError',
        cause: {code: 'UND_ERR_ABORTED'}}}).phase, 'aborted');
    assert.equal(summarizeTransportError({name: 'AbortError', cause: {code: 'ECONNRESET'},
        context: {streamMetrics: {}}}).phase, 'aborted');
    assert.equal(summarizeTransportError(network({code: 'ENOTFOUND', syscall: 'getaddrinfo'})).phase, 'dns');
    assert.equal(summarizeTransportError(network({code: 'ERR_TLS_CERT_ALTNAME_INVALID'})).phase, 'tls');
    assert.deepEqual(summarizeTransportError({status: 503, responseBody: {private: 'secret'}}), {
        phase: 'http', codes: [], syscalls: [], httpStatus: 503, truncated: false,
    });
});

void test('unknown strings, request-shaped nested values and accessors cannot leak or add evidence', () => {
    const value = Object.create({code: 'ETIMEDOUT'}) as Record<string, unknown>;
    Object.defineProperty(value, 'cause', {get: () => { throw new Error('accessor ran'); }});
    value.code = 'ECONNRESET secret-token';
    value.syscall = 'connect?token=secret';
    value.requestBody = {cause: {code: 'ETIMEDOUT', syscall: 'connect'}};
    value.originalError = {name: 'private-token', code: 'private-token', message: 'private-token'};
    assert.deepEqual(summarizeTransportError(value), {
        phase: 'unknown', codes: [], syscalls: [], httpStatus: null, truncated: false,
    });
    assert.throws(() => TransportSnapshotSchema.parse({events: [], secret: 'private-token'}));
});

void test('cyclic, deep, excessive and oversized error evidence is bounded and marked', () => {
    const cycle: {cause?: unknown; code: string} = {code: 'ECONNRESET'};
    cycle.cause = cycle;
    assert.deepEqual(summarizeTransportError(cycle).codes, ['ECONNRESET']);
    let deep: unknown = {code: 'ECONNRESET'};
    for (let i = 0; i < 30; i += 1) deep = {cause: deep};
    assert.equal(summarizeTransportError(deep).truncated, true);
    assert.equal(summarizeTransportError({errors: Array.from({length: 100}, () => ({code: 'ETIMEDOUT'}))}).truncated, true);
    for (const payload of ['invalid json', 'x'.repeat(MAX_TRANSPORT_ERROR_CHARS + 1)]) {
        assert.deepEqual(summarizeTransportPayload(payload), {
            phase: 'unknown', codes: [], syscalls: [], httpStatus: null, truncated: true,
        });
    }
});

async function databaseFixture(): Promise<DataSource> {
    const database = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await database.initialize();
    await database.query('CREATE TABLE llm_raw_trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, runId INTEGER, kind TEXT, payloadJson TEXT)');
    return database;
}

void test('SQL snapshot isolates the trial and retains failed and successful physical attempts', async () => {
    const database = await databaseFixture();
    const diagnostics = new EvalTransportDiagnosticsService(database);
    const append = (kind: string, attempt: number, error?: unknown) => database.query(
        'INSERT INTO llm_raw_trace_events(runId,kind,payloadJson) VALUES(?,?,?)',
        [7, kind, JSON.stringify({physicalAttempt: attempt, ...(error === undefined ? {} : {error})})],
    );
    try {
        await append('provider_error', 99, network({code: 'ECONNRESET'}));
        const before = await diagnostics.cursor();
        await append('provider_request', 1);
        await append('provider_error', 1, network({code: 'ETIMEDOUT', syscall: 'connect'}));
        await append('tool_request', 22, {message: 'private secret'});
        await append('provider_request', 2);
        await append('provider_response', 2);
        const snapshot = await diagnostics.snapshot(before.eventId);
        assert.deepEqual([snapshot.requestCount, snapshot.responseCount, snapshot.errorCount], [2, 1, 1]);
        assert.deepEqual(snapshot.events.map((event) => event.physicalAttempt), [1, 1, 2, 2]);
        assert.equal(snapshot.events[1].error?.phase, 'connect');
        assert.equal(snapshot.events.every((event) => event.runId === 7), true);
        assert.equal(snapshot.truncated, false);
        assert.doesNotMatch(JSON.stringify(snapshot), /private|secret|payloadJson|requestBody/u);
        await database.query('DELETE FROM llm_raw_trace_events');
        await assert.rejects(diagnostics.snapshot(before.eventId), /reset before capture/u);
    } finally { await database.destroy(); }
});

void test('SQL snapshot keeps total counts beyond caps and flags unavailable error details', async () => {
    const database = await databaseFixture();
    const diagnostics = new EvalTransportDiagnosticsService(database);
    try {
        const query = database.createQueryRunner();
        await query.startTransaction();
        for (let i = 1; i <= MAX_TRANSPORT_EVENTS + 2; i += 1) {
            await query.query('INSERT INTO llm_raw_trace_events(runId,kind,payloadJson) VALUES(1,?,?)',
                ['provider_error', JSON.stringify({physicalAttempt: i, error: network(
                    i === MAX_TRANSPORT_EVENTS + 2
                        ? {code: 'ETIMEDOUT', syscall: 'connect', headers: {authorization: 'private-secret'}}
                        : {code: 'ECONNRESET'},
                )})]);
        }
        await query.commitTransaction();
        await query.release();
        const snapshot = await diagnostics.snapshot(0);
        assert.equal(snapshot.events.length, MAX_TRANSPORT_EVENTS);
        assert.equal(snapshot.errorCount, MAX_TRANSPORT_EVENTS + 2);
        assert.equal(snapshot.truncated, true);
        assert.equal(snapshot.events[0].error?.truncated, true);
        assert.equal(snapshot.events[0].eventId, 3);
        assert.equal(snapshot.events.at(-1)?.physicalAttempt, MAX_TRANSPORT_EVENTS + 2);
        assert.equal(snapshot.events.at(-1)?.error?.phase, 'connect');
        assert.deepEqual(snapshot.events.at(-1)?.error?.codes, ['ETIMEDOUT']);
        assert.doesNotMatch(JSON.stringify(snapshot), /headers|authorization|private-secret/u);
        await database.query('DELETE FROM llm_raw_trace_events');
        await database.query('INSERT INTO llm_raw_trace_events(runId,kind,payloadJson) VALUES(1,?,?)',
            ['provider_error', JSON.stringify({physicalAttempt: 'secret', error: {message: 'x'.repeat(MAX_TRANSPORT_ERROR_CHARS)}})]);
        const oversized = await diagnostics.snapshot(0);
        assert.equal(oversized.events[0].physicalAttempt, null);
        assert.equal(oversized.events[0].error?.truncated, true);
        assert.doesNotMatch(JSON.stringify(oversized), /secret|xxx/u);
    } finally { await database.destroy(); }
});
