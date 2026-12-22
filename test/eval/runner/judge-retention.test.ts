import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {runWorkflowTrial} from './trial-runner';

void test('runWorkflowTrial retains storage through judge and releases even after its budget expires', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    for (const failure of [false, true]) {
        const order: string[] = [];
        const captured: {
            launch: Record<string, unknown> | null;
            release: Record<string, unknown> | null;
            releaseTimeout: string | undefined;
        } = {launch: null, release: null, releaseTimeout: undefined};
        const server = http.createServer((req, res) => {
            void readJson(req).then((body) => {
                res.setHeader('content-type', 'application/json');
                if (req.url === '/eval/workflow') {
                    order.push('launch');
                    captured.launch = body;
                    res.end(JSON.stringify(workflowResponse(body)));
                    return;
                }
                if (req.url === '/eval/workflow-storage/release') {
                    order.push('release');
                    captured.release = body;
                    captured.releaseTimeout = req.headers['x-eval-request-timeout-ms'] as string | undefined;
                    res.end(JSON.stringify({released: true}));
                    return;
                }
                if (req.url === '/eval/workflow-steps') {
                    res.end(JSON.stringify({
                        steps: [{
                            stepId: 'checkout-ready',
                            status: 'completed',
                            output: {
                                storage: {
                                    name: 'scm-workspace',
                                    owner: {kind: 'workflow', id: captured.launch?.runId},
                                },
                                path: '.',
                            },
                        }],
                    }));
                    return;
                }
                res.statusCode = 404;
                res.end(JSON.stringify({message: 'not found'}));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const evalCase = parseEvalCase({
                id: failure ? 'judge-retention-failure' : 'judge-retention-success',
                description: 'retains storage for judge',
                type: 'workflow',
                matrix: {providers: ['codex']},
                workflow: 'self',
                checks: [{kind: 'llm_judge', rubric: 'review the result', workspaceStepId: 'checkout-ready'}],
            }, {workflowOwnerName: 'sample-workflow'});
            assert.equal(evalCase.type, 'workflow');
            if (evalCase.type !== 'workflow') throw new Error('expected workflow case');
            const result = await runWorkflowTrial(evalCase, 'codex', 0, {
                baseUrl: `http://127.0.0.1:${address.port}`,
                timeoutMs: 5_000,
                credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
                runtimeMode: 'configured',
                judge: {
                    async judge() {
                        order.push('judge');
                        if (failure) {
                            t.mock.timers.tick(5_001);
                            throw new Error('judge timed out');
                        }
                        return {
                            pass: true,
                            reason: 'ok',
                            runId: 9,
                            tokens: {input: 1, cachedInput: 0, output: 1},
                            provider: 'codex',
                            requestedRuntimeMode: 'configured',
                            actualRuntimeMode: 'direct',
                        };
                    },
                },
            });

            assert.equal(result.ok, !failure, JSON.stringify(result));
            assert.deepEqual(order, ['launch', 'judge', 'release']);
            assert.equal(captured.launch?.retainWorkflowStorages, true);
            assert.equal(typeof captured.launch?.runId, 'string');
            assert.equal(captured.release?.userId, captured.launch?.userId);
            assert.equal(captured.release?.workflowRunId, captured.launch?.runId);
            assert.equal(captured.releaseTimeout, '30000');
        } finally {
            await new Promise<void>((resolve, reject) =>
                server.close((error) => error ? reject(error) : resolve())
            );
        }
    }
});

function workflowResponse(body: Record<string, unknown>): Record<string, unknown> {
    return {
        kind: 'terminal',
        workflowName: 'sample-workflow',
        workflowConfigId: 'config-1',
        catalogSnapshotId: 'snapshot-1',
        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
        requestedRuntimeMode: 'configured',
        agentRuns: [],
        agentRunsTruncated: false,
        scriptedAgentUses: {},
        envelope: {
            runId: body.runId,
            status: 'completed',
            output: {state: 'ready'},
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                executionEpoch: 1,
                createdAt: '2026-08-27T00:00:00.000Z',
                startedAt: '2026-08-27T00:00:01.000Z',
                finishedAt: '2026-08-27T00:00:02.000Z',
                durationMs: 1_000,
            },
        },
    };
}

function readJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
            } catch (error) {
                reject(error);
            }
        });
        request.on('error', reject);
    });
}
