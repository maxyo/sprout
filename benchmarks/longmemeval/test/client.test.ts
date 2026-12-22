import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {HttpSproutClient} from '../src/client';
import {
    EvalConversationReplayResponseSchema,
    EvalMemoryQueryResponseSchema,
} from '../src/contracts';

const CONTROL_TOKEN = 't'.repeat(43);

void test('HTTP client refuses to exist without a strong per-run bearer capability', () => {
    assert.throws(
        () => new HttpSproutClient('http://127.0.0.1:4311', 45_000, ''),
        /valid per-run control token/u,
    );
});

void test('HTTP client sends the eval timeout contract and accepts responses without success', async () => {
    let timeoutHeader: string | undefined;
    let authorizationHeader: string | undefined;
    const server = createServer((request, response) => {
        const rawTimeout = request.headers['x-eval-request-timeout-ms'];
        timeoutHeader = Array.isArray(rawTimeout) ? rawTimeout[0] : rawTimeout;
        const rawAuthorization = request.headers.authorization;
        authorizationHeader = Array.isArray(rawAuthorization)
            ? rawAuthorization[0]
            : rawAuthorization;
        request.resume();
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({
                result: 'answer',
                continuationId: null,
                runId: 1,
                tokenUsage: {inputTokens: 1, cachedInputTokens: 0, outputTokens: 1},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);
        const result = await client.run({
            agentName: 'longmemeval',
            prompt: 'question',
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
            principal: {userId: 'eval:test', teamId: 'eval:test:team'},
            sessionKey: 's0',
        });
        assert.equal(timeoutHeader, '45000');
        assert.equal(authorizationHeader, `Bearer ${CONTROL_TOKEN}`);
        assert.equal(result.result, 'answer');
        assert.equal('success' in result, false);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('HTTP replay client sends completion mode and returns generated assistant telemetry', async () => {
    let body: unknown;
    const server = createServer((request, response) => {
        let raw = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { raw += chunk; });
        request.once('end', () => {
            body = JSON.parse(raw) as unknown;
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({
                turnId: 'source:t1',
                runId: 7,
                continuationId: 'continuation-7',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                memoryPreparation: completedPreparation(),
                result: 'Generated assistant reply',
                tokenUsage: {inputTokens: 12, cachedInputTokens: 2, outputTokens: 3},
                completion: {mode: 'generateAssistant'},
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);
        const result = await client.replayTurn({
            agentName: 'assistant',
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
            principal: {userId: 'eval:test', teamId: 'eval:test:team'},
            sessionKey: 's0',
            sourceSessionId: 'source',
            turnId: 'source:t1',
            completion: {mode: 'generateAssistant'},
            channel: {kind: 'dm', provider: 'slack', channelId: 'DLM123'},
            messages: [{
                messageId: 'source:m1',
                role: 'user',
                content: 'Please answer.',
                observedAt: '2026-09-02T10:00:00Z',
                sessionNumber: 1,
                messageNumber: 1,
            }],
        });

        assert.deepEqual((body as {completion?: unknown}).completion, {mode: 'generateAssistant'});
        assert.deepEqual((body as {channel?: unknown}).channel, {
            kind: 'dm',
            provider: 'slack',
            channelId: 'DLM123',
        });
        assert.equal(result.result, 'Generated assistant reply');
        assert.equal(result.tokenUsage?.outputTokens, 3);
        assert.equal(result.completion.mode, 'generateAssistant');
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('HTTP client provisions the canonical replay author with a Slack identity', async () => {
    let body: unknown;
    const author = {
        userId: 'eval:test',
        teamId: 'eval:test:team',
        displayName: 'LongMemEval participant',
        timezone: null,
        admin: false,
        identities: [{provider: 'slack' as const, externalId: 'ULM123'}],
    };
    const server = createServer((request, response) => {
        let raw = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { raw += chunk; });
        request.once('end', () => {
            body = JSON.parse(raw) as unknown;
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({authors: [author]}));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);
        const result = await client.provisionConversationAuthors({authors: [author]});

        assert.deepEqual(body, {authors: [author]});
        assert.deepEqual(result.authors, [author]);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('replay response contract rejects generated metadata without a result', () => {
    assert.equal(EvalConversationReplayResponseSchema.safeParse({
        turnId: 'source:t1',
        runId: 7,
        continuationId: 'continuation-7',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: completedPreparation(),
        tokenUsage: null,
        completion: {mode: 'generateAssistant'},
    }).success, false);
});

void test('replay response contract requires complete projection preparation telemetry', () => {
    const preparation = completedPreparation();
    const {projectionHits, ...incompletePreparation} = preparation;
    assert.deepEqual(projectionHits, []);
    assert.equal(EvalConversationReplayResponseSchema.safeParse({
        turnId: 'source:t1',
        runId: 7,
        continuationId: 'continuation-7',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: incompletePreparation,
        result: 'Generated assistant reply',
        tokenUsage: null,
        completion: {mode: 'generateAssistant'},
    }).success, false);
});

void test('HTTP client aggregates dedicated formation token series across phases', async () => {
    const server = createServer((request, response) => {
        request.resume();
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'text/plain'});
            response.end([
                'memory_formation_tokens_total{provider="openai",phase="extraction",type="input"} 120',
                'memory_formation_tokens_total{provider="openai",phase="reconciliation",type="input"} 30',
                'memory_formation_tokens_total{provider="openai",phase="extraction",type="cached_input"} 40',
                'memory_formation_tokens_total{provider="openai",phase="extraction",type="output"} 12',
                'memory_formation_token_usage_incomplete_total{provider="openai",phase="extraction"} 2',
                'memory_formation_token_usage_incomplete_total{provider="anthropic",phase="consolidation"} 1',
                'sprout_llm_tokens_total{type="input"} 9999',
                '',
            ].join('\n'));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);
        assert.deepEqual(await client.tokenMetrics(), {
            inputTokens: 150,
            cachedInputTokens: 40,
            outputTokens: 12,
            incompleteReports: 3,
        });
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('HTTP client requests a complete per-entity memory snapshot', async () => {
    let body = '';
    const server = createServer((request, response) => {
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { body += chunk; });
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({entries: [], entryCount: 0, truncated: false}));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);

        await client.memoryEntries({
            principal: {userId: 'eval:test', teamId: 'eval:test:team'},
            agentName: 'assistant',
        });

        assert.deepEqual(JSON.parse(body) as unknown, {
            principal: {userId: 'eval:test', teamId: 'eval:test:team'},
            agentName: 'assistant',
            limit: 200,
            complete: true,
        });
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('memory snapshot response rejects an entry count that differs from returned entries', () => {
    assert.throws(
        () => EvalMemoryQueryResponseSchema.parse({
            entries: [],
            entryCount: 1,
            truncated: false,
        }),
        /memory entry count must match/u,
    );
});

void test('HTTP client reads formation telemetry from the eval endpoint', async () => {
    let requestUrl: string | undefined;
    const server = createServer((request, response) => {
        requestUrl = request.url;
        request.resume();
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({
                status: 'missing',
                sourceRunId: 17,
                admission: {
                    status: 'skipped',
                    reason: 'agent_disabled',
                    recordedAt: '2026-08-31T09:11:02.455Z',
                    availableAt: null,
                },
                phases: [],
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);

        const result = await client.formation(17);

        assert.equal(requestUrl, '/eval/formation/17');
        assert.equal(result.status, 'missing');
        assert.equal(result.admission?.status, 'skipped');
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('HTTP client reads one exact durable formation job by id', async () => {
    const jobId = '00000000-0000-4000-8000-000000000042';
    let requestUrl: string | undefined;
    const server = createServer((request, response) => {
        requestUrl = request.url;
        request.resume();
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify(exactTurnJobResponse(jobId)));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);

        const result = await client.formationJob(jobId);

        assert.equal(requestUrl, `/eval/formation/job/${jobId}`);
        assert.equal(result.status, 'completed');
        assert.equal(result.jobKind, 'turn');
        assert.equal(result.conversationKey, `sha256:${'c'.repeat(64)}`);
        assert.equal(result.phaseAuditComplete, true);
        assert.deepEqual(result.phases.map(({phase}) => phase), [
            'extraction',
            'reconciliation',
        ]);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

void test('HTTP client drains consolidation with an explicit future clock', async () => {
    let requestUrl: string | undefined;
    let body: unknown;
    const server = createServer((request, response) => {
        requestUrl = request.url;
        let raw = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { raw += chunk; });
        request.once('end', () => {
            body = JSON.parse(raw) as unknown;
            response.writeHead(200, {'content-type': 'application/json'});
            response.end(JSON.stringify({
                now: '2026-09-10T09:11:02.455Z',
                consolidation: {queued: 1, scanIterations: 2},
                formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
                jobs: [{
                    jobId: '00000000-0000-4000-8000-000000000042',
                    sourceRunId: 17,
                    conversationKey: `sha256:${'a'.repeat(64)}`,
                    sourceTurnJobIds: [
                        '00000000-0000-4000-8000-000000000040',
                        '00000000-0000-4000-8000-000000000041',
                    ],
                    status: 'completed',
                    consolidationModel: 'gpt-5.6-terra',
                    reconcileModel: 'gpt-5.6-terra',
                    sourceModel: 'gpt-5.6-sol',
                    attempts: 1,
                    publishedEntryCount: 2,
                    errorCode: null,
                    createdAt: '2026-09-02T09:11:02.455Z',
                    finishedAt: '2026-09-02T09:12:02.455Z',
                }],
                jobsTruncated: false,
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server has no port');
        const client = new HttpSproutClient(`http://127.0.0.1:${address.port}`, 45_000, CONTROL_TOKEN);

        const result = await client.drainFormation({
            teamId: 'eval:test:team',
            passes: ['consolidation', 'formation'],
            now: '2026-09-10T09:11:02.455Z',
            timeoutMs: 30_000,
        });

        assert.equal(requestUrl, '/eval/formation/drain');
        assert.deepEqual(body, {
            teamId: 'eval:test:team',
            passes: ['consolidation', 'formation'],
            now: '2026-09-10T09:11:02.455Z',
            timeoutMs: 30_000,
        });
        assert.equal(result.consolidation?.queued, 1);
        assert.equal(result.jobs[0]?.consolidationModel, 'gpt-5.6-terra');
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

function completedPreparation() {
    return {
        status: 'completed' as const,
        source: 'currentMessage' as const,
        query: 'Please answer.',
        entities: null,
        fields: [],
        limit: null,
        maxBytes: null,
        hitCount: 0,
        includedCount: 0,
        omittedCount: 0,
        candidateBytes: 0,
        topicalInjectedBytes: 0,
        injectedBytes: 0,
        hits: [],
        standingHitCount: 0,
        standingIncludedCount: 0,
        standingOmittedCount: 0,
        standingCandidateBytes: 0,
        standingInjectedBytes: 0,
        standingHits: [],
        projectionHitCount: 0,
        projectionIncludedCount: 0,
        projectionOmittedCount: 0,
        projectionCandidateBytes: 0,
        projectionInjectedBytes: 0,
        projectionHits: [],
        reason: null,
    };
}

function exactTurnJobResponse(jobId: string): Record<string, unknown> {
    const startedAt = '2026-08-31T09:11:02.455Z';
    const finishedAt = '2026-08-31T09:11:03.455Z';
    const phase = (name: 'extraction' | 'reconciliation') => ({
        jobId,
        jobKind: 'turn',
        attempt: 1,
        leaseEpoch: 1,
        phase: name,
        status: 'completed',
        provider: 'openai',
        model: name === 'extraction' ? 'gpt-5.6-luna' : 'gpt-5.6-terra',
        tokens: {input: 10, cachedInput: 0, output: 2},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt,
        finishedAt,
        durationMs: 1_000,
        errorCode: null,
    });
    return {
        status: 'completed',
        jobId,
        jobKind: 'turn',
        sourceRunId: 17,
        conversationKey: `sha256:${'c'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: 'memory-curator-v12',
        extractionModel: 'gpt-5.6-luna',
        consolidationModel: null,
        reconcileModel: 'gpt-5.6-terra',
        sourceModel: 'gpt-5.6-sol',
        sourceReasoningEffort: 'high',
        memoryDefinitionDigest: `sha256:${'d'.repeat(64)}`,
        attempts: 1,
        leaseEpoch: 1,
        evidenceRegistry: {version: 1, entries: []},
        candidates: [],
        decisions: [],
        records: [],
        publishedEntryCount: 0,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt,
        finishedAt,
        createdAt: startedAt,
        updatedAt: finishedAt,
        admission: {
            status: 'admitted',
            reason: null,
            recordedAt: startedAt,
            availableAt: startedAt,
        },
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: [phase('extraction'), phase('reconciliation')],
    };
}
