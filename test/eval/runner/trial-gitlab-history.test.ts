import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {runWorkflowTrial} from './trial-runner';

void test('workflow trials provision ordered GitLab patches and render the previous actual head', async () => {
    const requests = new Map<string, Record<string, unknown>>();
    const baseSha = 'a'.repeat(40);
    const previousHeadSha = 'b'.repeat(40);
    const headSha = 'c'.repeat(40);
    const server = http.createServer((request, response) => {
        void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
            const route = request.url ?? '';
            requests.set(route, body);
            response.setHeader('content-type', 'application/json');
            if (route === '/eval/gitlab-stub') {
                response.end(JSON.stringify({
                    baseUrl: 'https://gitlab.eval.invalid', projectPath: 'sprout/history',
                    mergeRequestIid: 7, baseSha, previousHeadSha, headSha, connectionRef: 'gitlab:eval',
                }));
            } else if (route === '/eval/workflow') {
                response.end(JSON.stringify({
                    kind: 'terminal', workflowName: 'sample-review', workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1', catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`, requestedRuntimeMode: 'agent',
                    agentRuns: [], agentRunsTruncated: false,
                    envelope: {
                        runId: body.workflowRunId, status: 'completed', output: {}, error: null, recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`, executionEpoch: 1,
                            createdAt: '2026-09-15T00:00:00.000Z', startedAt: '2026-09-15T00:00:01.000Z',
                            finishedAt: '2026-09-15T00:00:02.000Z', durationMs: 1_000,
                        },
                    },
                }));
            } else if (route === '/eval/gitlab-stub/state') {
                response.end(JSON.stringify({state: null}));
            } else if (route === '/eval/gitlab-stub/release') {
                response.end(JSON.stringify({released: true}));
            } else {
                response.statusCode = 404;
                response.end(JSON.stringify({message: 'Unexpected test route'}));
            }
        })().catch((error: unknown) => {
            response.statusCode = 500;
            response.end(JSON.stringify({message: String(error)}));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address !== null && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'review-history', description: 'Review two actual fixture revisions.',
            type: 'workflow', workflow: 'self', matrix: {providers: ['codex']},
            gitlab: {
                fixture: 'demo-service', patches: ['previous.patch', 'fixed.patch'],
                scenario: {projectPath: 'sprout/history', mergeRequest: {
                    iid: 7, title: 'Review current revision', sourceBranch: 'feature', targetBranch: 'main',
                }},
            },
            inputs: {baseSha: '{{baseSha}}', previousHeadSha: '{{previousHeadSha}}', headSha: '{{headSha}}'},
            checks: [{kind: 'workflow_outcome', status: 'completed'}],
        }, {workflowOwnerName: 'sample-review'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') return;
        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'fixture-token'},
            runtimeMode: 'agent', judge: null,
        });
        assert.equal(result.ok, true, JSON.stringify(result.checks));
        assert.deepEqual(requests.get('/eval/gitlab-stub')?.patches, ['previous.patch', 'fixed.patch']);
        assert.deepEqual(requests.get('/eval/workflow')?.inputs, {baseSha, previousHeadSha, headSha});
        assert.equal(requests.has('/eval/gitlab-stub/release'), true);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});
