import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {FeatureBenchSproutClient} from '../src/client';

void test('workflow stages preserve Sprout identities and complete agent traces', async () => {
    const server = createServer((request, response) => {
        response.setHeader('content-type', 'application/json');
        if (request.method === 'POST' && request.url === '/eval/workflow') {
            response.end(JSON.stringify(workflowResponse()));
            return;
        }
        if (request.method === 'GET' && request.url === '/eval/trace/17') {
            response.end(JSON.stringify(traceResponse()));
            return;
        }
        response.statusCode = 404;
        response.end('{"message":"not found"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('test server address unavailable');
        const client = new FeatureBenchSproutClient(
            `http://127.0.0.1:${address.port}`,
            5_000,
            {provider: 'codex', runtimeMode: 'agent', credentialKind: 'openai_api_key'},
        );

        const stage = await client.workflow({userId: 'eval:user', workflowName: 'develop', inputs: {}});

        assert.equal(stage.workflowRunId, '00000000-0000-4000-8000-000000000001');
        assert.equal(stage.workflowGraphHash, 'graph-hash');
        assert.equal(stage.agentRunsTruncated, false);
        assert.equal(stage.agentRuns[0]?.trace?.toolCalls[0]?.toolName, 'mcp__scm__read_file');
        assert.equal(stage.agentRuns[0]?.traceError, null);
        assert.deepEqual(stage.tokens, {inputTokens: 10, cachedInputTokens: 2, outputTokens: 3});
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});

function workflowResponse(): unknown {
    return {
        kind: 'terminal',
        workflowName: 'develop',
        workflowConfigId: 'config-id',
        catalogSnapshotId: 'snapshot-id',
        catalogSnapshotHash: 'snapshot-hash',
        workflowGraphHash: 'graph-hash',
        requestedRuntimeMode: 'agent',
        envelope: {
            runId: '00000000-0000-4000-8000-000000000001',
            status: 'completed',
            output: {change: {number: 1}},
            error: null,
            runtimeMetadata: {durationMs: 100},
        },
        agentRuns: [{
            runId: 17,
            agent: 'developer',
            workflowNodeId: 'develop',
            requestedRuntimeMode: 'agent',
            actualRuntimeMode: 'agent',
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 3,
            cachedInputStatus: 'actual',
            cachedInputSource: 'provider',
            promptMetadata: null,
        }],
        agentRunsTruncated: false,
    };
}

function traceResponse(): unknown {
    return {
        run: {
            id: 17,
            agent: 'developer',
            provider: 'openai',
            model: 'gpt-5',
            reasoningEffort: 'high',
            credentialSource: 'principal',
            mode: 'agent',
            status: 'completed',
            continuationId: null,
            scopeSource: 'workflow',
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 3,
            createdAt: '2026-08-30T10:00:00.000Z',
            updatedAt: '2026-08-30T10:01:00.000Z',
        },
        continuation: null,
        toolCalls: [{
            id: 1,
            runId: 17,
            agentName: 'developer',
            toolName: 'mcp__scm__read_file',
            params: {path: 'src/a.ts'},
            response: {content: 'x'},
            status: 'success',
            errorType: null,
            durationMs: 5,
            createdAt: '2026-08-30T10:00:10.000Z',
        }],
    };
}
