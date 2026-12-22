import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {runWorkflowTrial} from './trial-runner';

const NOW = '2026-09-16T00:00:00.000Z';
const SECRET = 'synthetic-seed-secret';

void test('workflow trial seeds rendered memory after provisioning and preserves a separate redacted receipt', async () => {
    let mode: 'success' | 'seed_failure' | 'wrong_principal' | 'workflow_failure' = 'success';
    let order: string[] = [];
    let principal: {runId: string; userId: string; teamId: string} | undefined;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
            order.push(req.url ?? 'missing');
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/gitlab-stub') {
                assert.match(String(body.teamId), /^eval:team:/);
                res.end(JSON.stringify({projectPath: 'eval/from-fixture', mergeRequestIid: null,
                    baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40), baseUrl: 'http://fixture.invalid'}));
                return;
            }
            if (req.url === '/eval/workflow-memory-fixture') {
                const seed = body.seed as {candidates: Array<{data: {repository: string}}>};
                assert.equal(seed.candidates[0]?.data.repository, 'eval/from-fixture');
                principal = {runId: String(body.runId), userId: String(body.userId), teamId: String(body.teamId)};
                if (mode === 'seed_failure') {
                    res.statusCode = 500;
                    res.end(JSON.stringify({message: 'seed rejected'}));
                    return;
                }
                res.end(JSON.stringify({kind: 'workflow_memory_fixture', ...principal,
                    ...(mode === 'wrong_principal' ? {teamId: 'eval:team:another'} : {}),
                    memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
                    entries: [{entity: 'ProjectRule', id: `rule-${SECRET}`, action: 'created'}]}));
                return;
            }
            if (req.url === '/eval/workflow') {
                assert.ok(principal);
                assert.equal(body.runId, principal.runId);
                assert.equal(body.userId, principal.userId);
                assert.equal(body.teamId, principal.teamId);
                assert.equal('memorySeed' in body, false);
                if (mode === 'workflow_failure') {
                    res.statusCode = 500;
                    res.end(JSON.stringify({message: 'main workflow transport failure'}));
                    return;
                }
                res.end(JSON.stringify({kind: 'terminal', workflowName: 'sample', workflowConfigId: 'config',
                    catalogSnapshotId: 'catalog', catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`, requestedRuntimeMode: 'agent',
                    agentRuns: [], agentRunsTruncated: false,
                    envelope: {runId: principal.runId, status: 'completed', output: {}, error: null, recovery: null,
                        runtimeMetadata: {catalogSnapshotHash: `sha256:${'a'.repeat(64)}`, workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1, createdAt: NOW, startedAt: NOW, finishedAt: NOW, durationMs: 0}}}));
                return;
            }
            if (req.url === '/eval/gitlab-stub/state') {
                res.end(JSON.stringify({state: {requests: [], mergeRequests: [], repositoryMutations: []}}));
                return;
            }
            if (req.url === '/eval/workflow-evidence') {
                assert.ok(principal);
                assert.equal(body.runId, principal.runId);
                assert.equal(body.teamId, principal.teamId);
                res.end(JSON.stringify({rootRunId: principal.runId, complete: true, truncated: false, missing: [],
                    runs: [{runId: principal.runId, parentRunId: null, workflowName: 'sample', status: 'completed',
                        startedAt: NOW, finishedAt: NOW}], agents: [], modelDecisions: [], steps: [],
                    memory: {entries: [], truncated: false}, workspaces: []}));
                return;
            }
            if (req.url === '/eval/gitlab-stub/release') {
                res.end(JSON.stringify({released: true}));
                return;
            }
            res.statusCode = 404;
            res.end('{}');
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'seed-memory-workflow', type: 'workflow', workflow: 'self', description: 'd',
            matrix: {providers: ['codex']}, gitlab: {fixture: 'demo-service', scenario: {projectPath: 'eval/declared'}},
            memorySeed: {candidates: [{ref: 'rule', entity: 'ProjectRule', data: {repository: '{{projectPath}}'}}]},
            evidence: {memoryEntities: ['ProjectRule']}, checks: [{kind: 'workflow_evidence_complete'}],
        }, {workflowOwnerName: 'sample'});
        if (evalCase.type !== 'workflow') throw new Error('Expected workflow case');
        const deps = {baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 5000,
            credentials: {credentialKind: 'openai_api_key' as const, accessToken: SECRET},
            runtimeMode: 'agent' as const, judge: null};
        const result = await runWorkflowTrial(evalCase, 'codex', 0, deps);
        assert.equal(result.ok, true);
        assert.deepEqual(order.slice(0, 3), ['/eval/gitlab-stub', '/eval/workflow-memory-fixture', '/eval/workflow']);
        assert.equal(result.memorySeedReceipt?.kind, 'workflow_memory_fixture');
        assert.equal(result.memorySeedReceipt?.entries[0]?.id, 'rule-[REDACTED]');
        assert.equal(JSON.stringify(result.memorySeedReceipt).includes(SECRET), false);
        assert.deepEqual(result.workflowEvidence?.memory.entries, []);
        assert.equal(order.at(-1), '/eval/gitlab-stub/release');

        for (mode of ['seed_failure', 'wrong_principal', 'workflow_failure'] as const) {
            order = [];
            const failed = await runWorkflowTrial(evalCase, 'codex', 0, deps);
            assert.equal(failed.ok, false);
            assert.equal(order.includes('/eval/workflow'), mode === 'workflow_failure');
            assert.equal(failed.memorySeedReceipt !== undefined, mode !== 'seed_failure');
            assert.equal(JSON.stringify(failed.memorySeedReceipt ?? null).includes(SECRET), false);
            assert.equal(order.at(-1), '/eval/gitlab-stub/release');
        }
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});
