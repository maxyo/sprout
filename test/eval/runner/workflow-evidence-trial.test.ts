import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {runWorkflowTrial} from './trial-runner';
import type {JudgeWorkspace} from './checks';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';

void test('workflow evidence shares one isolated team and retained descendant workspace through judging', async () => {
    const requests: Array<{url: string; body: Record<string, unknown>}> = [];
    const childId = '51a043bb-029e-4aa3-a5d0-276e4ba1a9df';
    let judgedWorkspace: JudgeWorkspace | undefined;
    let judgedMaterials = '';
    let rootId = '';
    const server = http.createServer((req, res) => {
        void (async () => {
            let bodyText = '';
            for await (const chunk of req) bodyText += String(chunk);
            const body = JSON.parse(bodyText) as Record<string, unknown>;
            const url = req.url ?? '';
            requests.push({url, body});
            res.setHeader('content-type', 'application/json');
            let output: unknown;
            switch (url) {
                case '/eval/gitlab-stub':
                    output = {projectPath: 'acme/mobile-app', mergeRequestIid: null, baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40), baseUrl: 'http://gitlab.test'};
                    break;
                case '/eval/atlassian-stub':
                    output = {jira: {projectKey: 'ACME', issueKeys: ['ACME-5897']}, confluence: null};
                    break;
                case '/eval/workflow':
                    rootId = String(body.runId);
                    output = {kind: 'terminal', workflowName: 'jira-develop', requestedRuntimeMode: 'agent',
                        workflowConfigId: 'config', catalogSnapshotId: 'snapshot', catalogSnapshotHash: 'hash', workflowGraphHash: 'graph',
                        envelope: {runId: rootId, status: 'completed', output: {status: 'developed'}},
                        agentRuns: [], agentRunsTruncated: false, scriptedAgentUses: {}};
                    break;
                case '/eval/gitlab-stub/state':
                    output = {state: {pushEvents: [{branch: 'feature/photo', sha: 'b'.repeat(40)}],
                        repositorySnapshot: {sourceBranch: 'feature/photo', targetBranch: 'master', sourceSha: 'b'.repeat(40), targetSha: 'a'.repeat(40),
                            files: [], totalFiles: 0, filesTruncated: false}}};
                    break;
                case '/eval/atlassian-stub/state':
                    output = {state: {jira: {issues: [], mutations: [], requests: []}}};
                    break;
                case '/eval/workflow-evidence': {
                    const timestamp = '2026-09-15T12:00:00.000Z';
                    output = {
                        rootRunId: rootId, complete: true, truncated: false, missing: [],
                        runs: [{runId: rootId, parentRunId: null, workflowName: 'jira-develop', status: 'completed', startedAt: timestamp, finishedAt: timestamp},
                            {runId: childId, parentRunId: rootId, workflowName: 'develop', status: 'completed', startedAt: timestamp, finishedAt: timestamp}],
                        agents: [{runId: 41, workflowRunId: childId, workflowName: 'implement-change', stateScope: 'implement-change', stepId: 'author', stepAttemptId: 2,
                            agent: 'author', provider: 'codex', model: 'sample-model', reasoningEffort: 'high', runtimeMode: 'agent', status: 'success',
                            inputTokens: 100, cachedInputTokens: 20, outputTokens: 50}],
                        modelDecisions: [],
                        steps: [{workflowRunId: childId, workflowName: 'develop', stateScope: 'develop', stepId: 'checkout-ready', stepAttemptId: 1, attempt: 1,
                            status: 'completed', kind: 'tool', toolName: 'checkout', startedAt: timestamp, finishedAt: timestamp, input: null, output: null}],
                        memory: {entries: [], truncated: false},
                        workspaces: [{workflowRunId: childId, workflowName: 'develop', stateScope: 'develop', stepId: 'checkout-ready', stepAttemptId: 1,
                            startedAt: timestamp, finishedAt: timestamp, storage: {name: 'scm-workspace', owner: {kind: 'workflow', id: childId}}, path: '.', observation: null}],
                    } satisfies EvalWorkflowEvidenceResponse;
                    break;
                }
                default:
                    assert.match(url, /\/release$/u);
                    output = {released: true};
            }
            res.end(JSON.stringify(output));
        })().catch((error: unknown) => {
            res.statusCode = 500;
            res.end(JSON.stringify({error: String(error)}));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'evidence-through-judge', description: 'evidence integration', type: 'workflow',
            workflow: {name: 'jira-develop'}, matrix: {providers: ['codex']},
            gitlab: {fixture: 'mobile-app-baseline', scenario: {projectPath: 'acme/mobile-app'},
                repositorySnapshot: {sourceBranch: 'feature/photo', targetBranch: 'master'}},
            jira: {issues: [{key: 'ACME-5897', summary: 'Photo upload'}]},
            evidence: {workspace: {workflowNames: ['develop', 'patch'], stepId: 'checkout-ready'}},
            checks: [{kind: 'workflow_evidence_complete'}, {kind: 'llm_judge', label: 'implementation', rubric: 'Read code',
                workspaceSource: 'evidence', evidenceSections: ['outcome', 'repository']}],
        }, {packageWorkflowNames: ['jira-develop']});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('Expected workflow case');
        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'llm-secret-token'}, runtimeMode: 'agent',
            judge: {judge: async (_rubric, materials, _timeout, workspace, complete) => {
                assert.equal(complete, true);
                assert.ok(!requests.some(({url}) => url.endsWith('/release')));
                judgedWorkspace = workspace;
                judgedMaterials = materials;
                return {pass: true, reason: 'Inspected final code', runId: 42, tokens: {input: 10, cachedInput: 0, output: 5},
                    provider: 'codex', requestedRuntimeMode: 'agent', actualRuntimeMode: 'agent'};
            }},
        });
        assert.equal(result.ok, true, JSON.stringify(result));
        const provisions = requests.filter(({url}) => ['/eval/gitlab-stub', '/eval/atlassian-stub', '/eval/workflow', '/eval/workflow-evidence'].includes(url));
        assert.equal(new Set(provisions.map(({body}) => body.teamId)).size, 1);
        assert.equal(provisions[0]?.body.teamId, `eval:team:${rootId}`);
        assert.equal(new Set(provisions.map(({body}) => body.userId)).size, 1);
        assert.equal(requests.find(({url}) => url === '/eval/workflow')?.body.retainWorkflowStorages, true);
        assert.deepEqual(requests.find(({url}) => url === '/eval/gitlab-stub/state')?.body.repositorySnapshot,
            {sourceBranch: 'feature/photo', targetBranch: 'master'});
        assert.equal(judgedWorkspace?.workflowRunId, childId);
        assert.equal(judgedWorkspace?.teamId, `eval:team:${rootId}`);
        assert.match(judgedMaterials, /controlled eval fixtures/);
        assert.deepEqual(result.runIds, [41, 42]);
        assert.deepEqual(result.tokens, {input: 110, cachedInput: 20, output: 55});
        assert.equal(result.workflowEvidence?.rootRunId, rootId);
        assert.equal(result.checks[1]?.label, 'implementation');
        assert.equal(result.checks[1]?.judgeReason, 'Inspected final code');
        assert.deepEqual(requests.slice(-3).map(({url}) => url), ['/eval/workflow-storage/release', '/eval/gitlab-stub/release', '/eval/atlassian-stub/release']);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});
