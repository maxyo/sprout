import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {getEvalTransportCursor, getEvalTransportSnapshot, getEvalWorkflowDiagnostics, postEvalCredentials, postEvalMemoryQuery, postEvalRun, postEvalWorkflow, postEvalWorkflowMemoryFixture} from './eval-client';
import {EVAL_REQUEST_TIMEOUT_HEADER} from '../overlay/src/eval/eval-request-lifetime';

void test('memory query client forwards the explicit ended view and preserves its response marker', async () => {
    const body = {principal: {userId: 'eval:ended:user', teamId: 'eval:ended:team'},
        agentName: 'assistant', includeEnded: true};
    const server = http.createServer((req, res) => {
        assert.equal(req.url, '/eval/memory/query');
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, body);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({entries: [], entryCount: 0, truncated: false, temporalMode: 'includeEnded'}));
        });
    });
    const baseUrl = await listen(server);
    try {
        assert.equal((await postEvalMemoryQuery(baseUrl, body, 1000)).temporalMode, 'includeEnded');
    } finally { await close(server); }
});

void test('workflow diagnostics client validates its principal, snapshot shape and requested root', async () => {
    const body = {runId: 'dc950f2a-55d7-4ba2-a95e-9bd9efb29a53', userId: 'eval:workflow:diagnostic'};
    let requests = 0;
    const server = http.createServer((req, res) => {
        requests++;
        assert.equal(req.url, '/eval/workflow-diagnostics');
        assert.equal(req.headers[EVAL_REQUEST_TIMEOUT_HEADER], '1000');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
            rootRunId: requests === 2 ? 'e0c49038-eb63-41b8-83c9-9c47200e4158' : body.runId,
            capturedAt: '2026-09-16T00:00:00.000Z', phase: 'before_cleanup', complete: true,
            truncated: false, missing: [], runs: [], steps: [],
            ...(requests === 3 ? {rawPrompt: 'unrequested prompt'} : {}),
        }));
    });
    const baseUrl = await listen(server);
    try {
        assert.equal((await getEvalWorkflowDiagnostics(baseUrl, body, 1000)).phase, 'before_cleanup');
        await assert.rejects(getEvalWorkflowDiagnostics(baseUrl, body, 1000), /root differs/u);
        await assert.rejects(getEvalWorkflowDiagnostics(baseUrl, body, 1000));
        await assert.rejects(getEvalWorkflowDiagnostics(baseUrl, {...body, userId: 'production'}, 1000));
        assert.equal(requests, 3);
    } finally { await close(server); }
});

void test('transport diagnostic client validates cursors, bounds and rejects unexpected secret-bearing fields', async () => {
    let unsafe = false;
    let requests = 0;
    const server = http.createServer((req, res) => {
        requests += 1;
        const value = req.url === '/eval/transport-diagnostics/cursor' ? {eventId: 10} : {
            afterEventId: 10, throughEventId: 11, totalEvents: 1, requestCount: 0, responseCount: 0,
            errorCount: 1, truncated: false,
            events: [{eventId: 11, runId: 1, physicalAttempt: 2, kind: 'provider_error',
                error: {phase: 'transport_read', codes: ['ECONNRESET'], syscalls: ['read'], httpStatus: null, truncated: false}}],
        };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({...value, ...(unsafe ? {headers: {authorization: 'Bearer private-token'}} : {})}));
    });
    const baseUrl = await listen(server);
    try {
        assert.deepEqual(await getEvalTransportCursor(baseUrl, 1000), {eventId: 10});
        assert.equal((await getEvalTransportSnapshot(baseUrl, 10, 1000)).events[0].error?.phase, 'transport_read');
        await assert.rejects(getEvalTransportSnapshot(baseUrl, -1, 1000));
        assert.equal(requests, 2);
        unsafe = true;
        await assert.rejects(getEvalTransportCursor(baseUrl, 1000));
        await assert.rejects(getEvalTransportSnapshot(baseUrl, 10, 1000));
    } finally { await close(server); }
});

void test('workflow memory fixture client validates its isolated request and returned receipt', async () => {
    const body = {runId: 'dc950f2a-55d7-4ba2-a95e-9bd9efb29a53', userId: 'eval:user:seed', teamId: 'eval:team:seed',
        seed: {candidates: [{ref: 'task', entity: 'Task', data: {title: 'Fixture'}, relations: []}]}};
    let requests = 0;
    const server = http.createServer((req, res) => {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/eval/workflow-memory-fixture');
        assert.equal(req.headers[EVAL_REQUEST_TIMEOUT_HEADER], '45000');
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            requests += 1;
            assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, body);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({kind: 'workflow_memory_fixture', runId: body.runId, userId: body.userId,
                teamId: body.teamId, memoryDefinitionDigest: requests === 1 ? `sha256:${'a'.repeat(64)}` : 'invalid',
                entries: [{entity: 'Task', id: 'entry-id', action: 'created'}]}));
        });
    });
    const baseUrl = await listen(server);
    try {
        const response = await postEvalWorkflowMemoryFixture(baseUrl, body, 45_000);
        assert.equal(response.entries[0]?.id, 'entry-id');
        await assert.rejects(postEvalWorkflowMemoryFixture(baseUrl, body, 45_000));
        await assert.rejects(postEvalWorkflowMemoryFixture(baseUrl, {...body, teamId: 'production'}, 45_000));
        assert.equal(requests, 2);
    } finally { await close(server); }
});

void test('postEvalCredentials sends the API key to the seed endpoint once', async () => {
    const forwardedBodies: unknown[] = [];
    let forwardedTimeout: string | undefined;
    const server = http.createServer((req, res) => {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/eval/credentials');
        forwardedTimeout = req.headers[EVAL_REQUEST_TIMEOUT_HEADER] as string | undefined;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            forwardedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                provider: 'claude',
                credentialKind: 'anthropic_api_key',
                ownerUserId: 'eval:credential:claude',
                seeded: 'created',
            }));
        });
    });
    const baseUrl = await listen(server);
    try {
        const response = await postEvalCredentials(baseUrl, {
            provider: 'claude',
            runtimeMode: 'agent',
            credentialKind: 'anthropic_api_key',
            accessToken: 'sk-ant-api03-access',
        }, 45_000);

        assert.deepEqual(response, {
            provider: 'claude',
            credentialKind: 'anthropic_api_key',
            ownerUserId: 'eval:credential:claude',
            seeded: 'created',
        });
        assert.equal(forwardedTimeout, '45000');
        assert.deepEqual(forwardedBodies, [{
            provider: 'claude',
            runtimeMode: 'agent',
            credentialKind: 'anthropic_api_key',
            accessToken: 'sk-ant-api03-access',
        }]);
    } finally {
        await close(server);
    }
});

void test('postEvalRun forwards the hard request timeout to the eval service', async () => {
    let forwardedTimeout: string | undefined;
    let forwardedBody: unknown;
    const server = http.createServer((req, res) => {
        forwardedTimeout = req.headers[EVAL_REQUEST_TIMEOUT_HEADER] as string | undefined;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            forwardedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                result: 'ok',
                continuationId: 'continuation-1',
                runId: 7,
                tokenUsage: {inputTokens: 900, cachedInputTokens: 700, outputTokens: 180},
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
            }));
        });
    });
    const baseUrl = await listen(server);
    try {
        const response = await postEvalRun(baseUrl, {
            ...runRequest(),
            observedAt: '2020-06-15T09:00:00.000Z',
            sourceContinuationId: 'continuation-source',
        }, 45_000);
        assert.equal(response.result, 'ok');
        assert.equal(response.continuationId, 'continuation-1');
        assert.deepEqual(response.tokenUsage, {
            inputTokens: 900,
            cachedInputTokens: 700,
            outputTokens: 180,
        });
        assert.equal(forwardedTimeout, '45000');
        assert.deepEqual(forwardedBody, {
            ...runRequest(),
            observedAt: '2020-06-15T09:00:00.000Z',
            sourceContinuationId: 'continuation-source',
        });
        assertSecretFreeRequest(forwardedBody);
    } finally {
        await close(server);
    }
});

void test('postEvalRun rejects at its hard deadline when the response body stalls', async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, {'content-type': 'application/json'});
        res.write('{"success":true');
    });
    const baseUrl = await listen(server);
    try {
        await assert.rejects(
            postEvalRun(baseUrl, runRequest(), 50),
            new RegExp(`POST ${escapeRegExp(baseUrl)}/eval/run timed out after 50ms`),
        );
    } finally {
        server.closeAllConnections();
        await close(server);
    }
});

void test('postEvalRun rejects an oversized source continuation before transport', async () => {
    await assert.rejects(
        postEvalRun('http://127.0.0.1:1', {
            ...runRequest(),
            sourceContinuationId: 'c'.repeat(257),
        }, 50),
        /Too big/u,
    );
});

void test('postEvalWorkflow forwards the hard request timeout and workflow inputs', async () => {
    let forwardedTimeout: string | undefined;
    let forwardedBody: unknown;
    const server = http.createServer((req, res) => {
        forwardedTimeout = req.headers[EVAL_REQUEST_TIMEOUT_HEADER] as string | undefined;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            forwardedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                kind: 'terminal',
                workflowName: 'sample-workflow',
                workflowConfigId: 'config-1',
                catalogSnapshotId: 'snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                requestedRuntimeMode: 'agent',
                agentRuns: [{
                    runId: 7,
                    agent: 'sample-agent',
                    workflowNodeId: 'main',
                    requestedRuntimeMode: 'agent',
                    actualRuntimeMode: 'agent',
                    inputTokens: 900,
                    cachedInputTokens: 700,
                    outputTokens: 180,
                    cachedInputStatus: 'actual',
                    cachedInputSource: 'cached_input_tokens',
                    promptMetadata: {
                        schemaVersion: 1,
                        appRevision: null,
                        systemPrompt: {
                            sha256: 'c'.repeat(64),
                            charCount: 1_024,
                        },
                        responseContract: {
                            sha256: 'd'.repeat(64),
                            charCount: 128,
                            source: 'explicit',
                        },
                        compiledInstructions: {
                            sha256: 'e'.repeat(64),
                            charCount: 1_152,
                        },
                    },
                }],
                agentRunsTruncated: false,
                envelope: {
                    runId: 'run-1',
                    status: 'completed',
                    output: {state: 'ready'},
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                        executionEpoch: 1,
                        createdAt: '2026-07-28T00:00:00.000Z',
                        startedAt: '2026-07-28T00:00:01.000Z',
                        finishedAt: '2026-07-28T00:00:02.000Z',
                        durationMs: 1_000,
                    },
                },
            }));
        });
    });
    const baseUrl = await listen(server);
    try {
        const response = await postEvalWorkflow(baseUrl, {
            workflowName: 'sample-workflow',
            inputs: {request: 'sample'},
            provider: 'codex',
            runtimeMode: 'agent',
            credentialKind: 'openai_api_key',
            retainWorkflowStorages: true,
        }, 45_000);
        assert.equal(response.kind, 'terminal');
        if (response.kind !== 'terminal') assert.fail('Expected a terminal workflow response.');
        assert.equal(response.envelope.status, 'completed');
        assert.equal(response.agentRuns[0]?.promptMetadata?.systemPrompt?.sha256, 'c'.repeat(64));
        assert.equal(response.agentRuns[0]?.cachedInputStatus, 'actual');
        assert.equal(response.agentRuns[0]?.outputTokens, 180);
        assert.equal(response.agentRunsTruncated, false);
        assert.equal(forwardedTimeout, '45000');
        assert.deepEqual(forwardedBody, {
            workflowName: 'sample-workflow',
            inputs: {request: 'sample'},
            provider: 'codex',
            runtimeMode: 'agent',
            credentialKind: 'openai_api_key',
            retainWorkflowStorages: true,
        });
        assertSecretFreeRequest(forwardedBody);
    } finally {
        await close(server);
    }
});

void test('postEvalWorkflow returns typed launch errors as successful protocol responses', async () => {
    const server = http.createServer((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
            kind: 'launch_error',
            workflowName: 'sample-workflow',
            requestedRuntimeMode: 'agent',
            error: {
                code: 'input_validation_failed',
                message: 'The sample input is invalid.',
            },
            agentRuns: [],
            agentRunsTruncated: false,
        }));
    });
    const baseUrl = await listen(server);
    try {
        const response = await postEvalWorkflow(baseUrl, workflowRequest(), 45_000);
        assert.equal(response.kind, 'launch_error');
        if (response.kind !== 'launch_error') assert.fail('Expected a launch error response.');
        assert.deepEqual(response.error, {
            code: 'input_validation_failed',
            message: 'The sample input is invalid.',
        });
        assert.deepEqual(response.agentRuns, []);
        assert.equal(response.agentRunsTruncated, false);
    } finally {
        await close(server);
    }
});

void test('postEvalWorkflow rejects at its hard deadline when the response body stalls', async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, {'content-type': 'application/json'});
        res.write('{"kind":"terminal","workflowName":"sample-workflow"');
    });
    const baseUrl = await listen(server);
    try {
        await assert.rejects(
            postEvalWorkflow(baseUrl, workflowRequest(), 50),
            new RegExp(`POST ${escapeRegExp(baseUrl)}/eval/workflow timed out after 50ms`),
        );
    } finally {
        server.closeAllConnections();
        await close(server);
    }
});

function workflowRequest() {
    return {
        workflowName: 'sample-workflow',
        inputs: {},
        provider: 'codex' as const,
        runtimeMode: 'agent' as const,
        credentialKind: 'openai_api_key' as const,
    };
}

function runRequest() {
    return {
        agentName: 'eval-api',
        prompt: 'hello',
        provider: 'codex' as const,
        runtimeMode: 'agent' as const,
        credentialKind: 'openai_api_key' as const,
    };
}

function assertSecretFreeRequest(value: unknown): void {
    assert.ok(value !== null && typeof value === 'object');
    for (const field of [
        'accessToken',
        'refreshToken',
        'idToken',
        'accessTokenExpiresAt',
    ]) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(value, field),
            false,
            `request must not contain ${field}`,
        );
    }
}

async function listen(server: http.Server): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return `http://127.0.0.1:${address.port}`;
}

async function close(server: http.Server): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    });
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
