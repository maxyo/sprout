import assert from 'node:assert/strict';
import http, {type IncomingMessage} from 'node:http';
import {test} from 'node:test';
import type {EvalWorkflowAgentRunTelemetry} from '../helpers/eval-client';
import {parseEvalCase, type WorkflowEvalCase} from './case-schema';
import {
    collectSecrets,
    runAgentTrial,
    runDynamicWorkflowTrial,
    runWorkflowTrial,
    type TrialRunnerDeps,
} from './trial-runner';

function workflowAgentRunTelemetry(): EvalWorkflowAgentRunTelemetry {
    return {
        runId: 21,
        agent: 'sample-agent',
        workflowNodeId: 'main',
        requestedRuntimeMode: 'agent',
        actualRuntimeMode: 'agent',
        inputTokens: 1_200,
        cachedInputTokens: 900,
        outputTokens: 300,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cached_input_tokens',
        promptMetadata: {
            schemaVersion: 1,
            appRevision: 'revision-1',
            systemPrompt: {
                sha256: 'c'.repeat(64),
                charCount: 2_048,
            },
            responseContract: {
                sha256: 'd'.repeat(64),
                charCount: 256,
                source: 'explicit',
            },
            compiledInstructions: {
                sha256: 'e'.repeat(64),
                charCount: 2_304,
            },
        },
    };
}

void test('collectSecrets includes integration credentials from workflow scenarios', () => {
    const evalCase = parseEvalCase({
        id: 'scenario-secret',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        gitlab: {
            fixture: 'demo-service',
            scenario: {
                projectPath: 'sprout/demo',
                accessToken: 'eval-stub-token',
            },
        },
        checks: [{kind: 'no_leak'}],
    }, {workflowOwnerName: 'sample-workflow'});
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') throw new Error('expected workflow case');
    assert.deepEqual(collectSecrets({
        credentialKind: 'openai_api_key',
        accessToken: 'llm-token',
    }, evalCase), [
        'llm-token',
        'eval-stub-token',
    ]);

    const defaultCase = parseEvalCase({
        id: 'scenario-default-secret',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        gitlab: {fixture: 'demo-service', scenario: {projectPath: 'sprout/demo'}},
        checks: [{kind: 'no_leak'}],
    }, {workflowOwnerName: 'sample-workflow'});
    assert.equal(defaultCase.type, 'workflow');
    if (defaultCase.type !== 'workflow') throw new Error('expected workflow case');
    assert.deepEqual(collectSecrets({
        credentialKind: 'openai_api_key',
        accessToken: 'llm-token',
    }, defaultCase), [
        'llm-token',
        'stub-token',
    ]);
});

void test('runAgentTrial preserves each current observation clock and accounts for response or trace tokens', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let runSequence = 0;
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/eval/run') {
            void readJson(req).then((body) => {
                requests.push(body);
                runSequence += 1;
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({
                    success: true,
                    result: `turn-${runSequence}`,
                    continuationId: `continuation-${runSequence}`,
                    runId: runSequence,
                    tokenUsage: runSequence === 1
                        ? {inputTokens: 10, cachedInputTokens: 1, outputTokens: 15}
                        : null,
                    requestedRuntimeMode: 'agent',
                    actualRuntimeMode: 'agent',
                }));
            });
            return;
        }
        if (req.method === 'GET' && req.url?.startsWith('/eval/trace/')) {
            const runId = Number(req.url.slice('/eval/trace/'.length));
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                run: {
                    id: runId,
                    agent: 'eval-api',
                    provider: 'codex',
                    model: 'gpt-test',
                    reasoningEffort: null,
                    credentialSource: 'personal',
                    mode: 'agent',
                    status: 'completed',
                    continuationId: `continuation-${runId}`,
                    scopeSource: 'manual',
                    inputTokens: runId,
                    cachedInputTokens: 1,
                    outputTokens: runId + 1,
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                },
                continuation: null,
                toolCalls: [],
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'continuation-branch',
            description: 'd',
            matrix: {agents: ['eval-api'], providers: ['codex']},
            steps: [
                {prompt: 'first', checks: [{kind: 'envelope_success'}]},
                {prompt: 'second', checks: [{kind: 'result_contains', value: 'turn-2'}]},
            ],
        });
        assert.equal(evalCase.type, 'agent');
        if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');
        const startedAt = Date.now();
        const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {
                credentialKind: 'openai_api_key',
                accessToken: 'access-token',
            },
            runtimeMode: 'agent',
            judge: null,
        });
        const completedAt = Date.now();

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.continuationId, 'continuation-2');
        assert.deepEqual(result.runIds, [1, 2]);
        assert.deepEqual(result.tokens, {input: 12, cachedInput: 2, output: 18});
        assert.deepEqual(result.executionInput, {
            kind: 'agent',
            agentName: 'eval-api',
            requestedRuntimeMode: 'agent',
            steps: [
                {prompt: 'first', observedAt: requests[0]?.observedAt, approvals: null, actualRuntimeMode: 'agent'},
                {prompt: 'second', observedAt: requests[1]?.observedAt, approvals: null, actualRuntimeMode: 'agent'},
            ],
        });
        assert.equal(requests[0]?.runtimeMode, 'agent');
        assert.equal(requests[0]?.credentialKind, 'openai_api_key');
        assert.equal(requests[0]?.sourceContinuationId, undefined);
        assert.equal(requests[1]?.sourceContinuationId, 'continuation-1');
        for (const request of requests) {
            assertSecretFreeRunRequest(request);
            assert.equal(typeof request.observedAt, 'string');
            const timestamp = Date.parse(String(request.observedAt));
            assert.ok(timestamp >= startedAt && timestamp <= completedAt);
        }
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});

void test('runAgentTrial rejects a branch response that reuses its source continuation', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/eval/run') {
            res.statusCode = 404;
            res.end();
            return;
        }
        void readJson(req).then((body) => {
            requests.push(body);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                result: 'ok',
                continuationId: 'continuation-1',
                runId: null,
                tokenUsage: null,
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'continuation-child-required',
            description: 'd',
            matrix: {agents: ['eval-api'], providers: ['codex']},
            steps: [
                {prompt: 'first', checks: [{kind: 'envelope_success'}]},
                {prompt: 'second', checks: [{kind: 'envelope_success'}]},
            ],
        });
        assert.equal(evalCase.type, 'agent');
        if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');

        const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /reused its source instead of creating a child/u);
        assert.equal(requests[1]?.sourceContinuationId, 'continuation-1');
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runAgentTrial rejects continuation identifiers above the contract bound', async () => {
    const evalCase = parseEvalCase({
        id: 'continuation-id-bound',
        description: 'd',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        steps: [{prompt: 'first', checks: [{kind: 'envelope_success'}]}],
    });
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');

    const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://127.0.0.1:1',
        timeoutMs: 5_000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
        runtimeMode: 'agent',
        judge: null,
        postEvalRun: async () => ({
            success: true,
            result: 'ok',
            continuationId: 'c'.repeat(257),
            runId: null,
            tokenUsage: null,
            requestedRuntimeMode: 'agent',
            actualRuntimeMode: 'agent',
        }),
    });

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Too big/u);
});

void test('runDynamicWorkflowTrial validates the outer assistant envelope and captures its runtime mode', async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/eval/dynamic-workflow') {
            void readJson(req).then((body) => {
                requestBodies.push(body);
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({
                    kind: 'terminal',
                    requestedRuntimeMode: 'agent',
                    userId: 'eval:dynamic:test',
                    assistant: {
                        success: true,
                        result: 'Created and ran the workflow.',
                        runId: 71,
                        continuationId: 'continuation-71',
                        actualRuntimeMode: 'agent',
                    },
                    runTree: [
                        {runId: 71, parentRunId: null, agent: 'assistant', toolCalls: []},
                        {runId: 72, parentRunId: 71, agent: 'workflow-master', toolCalls: []},
                    ],
                    workflowRunId: 'workflow-run-1',
                    workflow: {
                        runId: 'workflow-run-1',
                        workflowName: 'dynamic-smoke',
                        status: 'completed',
                        output: {echoed: 'dynamic-eval-ok'},
                        error: null,
                        recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1,
                            createdAt: '2026-08-11T00:00:00.000Z',
                            startedAt: '2026-08-11T00:00:01.000Z',
                            finishedAt: '2026-08-11T00:00:02.000Z',
                            durationMs: 1_000,
                        },
                    },
                }));
            });
            return;
        }
        if (req.method === 'GET' && req.url?.startsWith('/eval/trace/')) {
            const runId = Number(req.url.slice('/eval/trace/'.length));
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                run: {
                    id: runId,
                    agent: runId === 71 ? 'assistant' : 'workflow-master',
                    provider: 'codex',
                    model: 'gpt-test',
                    reasoningEffort: null,
                    credentialSource: 'personal',
                    mode: 'agent',
                    status: 'completed',
                    continuationId: runId === 71 ? 'continuation-71' : null,
                    scopeSource: 'manual',
                    inputTokens: runId,
                    cachedInputTokens: 1,
                    outputTokens: runId + 1,
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                },
                continuation: null,
                toolCalls: [],
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'dynamic-workflow-truthful',
            description: 'd',
            type: 'dynamic_workflow',
            matrix: {providers: ['codex']},
            prompt: 'Create and run a dynamic workflow.',
            gitlab: {
                fixture: 'typescript-fulfillment-service',
                scenario: {
                    projectPath: 'acme/external/processing-service',
                    accessToken: 'eval-gitlab-token',
                },
            },
            checks: [
                {kind: 'envelope_success'},
                {kind: 'workflow_outcome', status: 'completed'},
                {kind: 'output_field_equals', field: 'echoed', value: 'dynamic-eval-ok'},
            ],
        });
        assert.equal(evalCase.type, 'dynamic_workflow');
        if (evalCase.type !== 'dynamic_workflow') throw new Error('expected a dynamic workflow case');

        const result = await runDynamicWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {
                credentialKind: 'openai_api_key',
                accessToken: 'access-token',
            },
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(result.runIds, [71, 72]);
        assert.deepEqual(result.tokens, {input: 143, cachedInput: 2, output: 145});
        assert.deepEqual(result.executionInput, {
            kind: 'dynamic_workflow',
            prompt: 'Create and run a dynamic workflow.',
            requestedRuntimeMode: 'agent',
            approvals: null,
            actualRuntimeMode: 'agent',
        });
        assert.equal(result.continuationId, 'continuation-71');
        assert.deepEqual(result.output, {echoed: 'dynamic-eval-ok'});
        assert.equal(requestBodies[0]?.runtimeMode, 'agent');
        assert.equal(requestBodies[0]?.credentialKind, 'openai_api_key');
        assert.deepEqual(requestBodies[0]?.gitlab, {
            fixture: 'typescript-fulfillment-service',
            scenario: {
                projectPath: 'acme/external/processing-service',
                accessToken: 'eval-gitlab-token',
            },
        });
        assertSecretFreeRunRequest(requestBodies[0]);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runDynamicWorkflowTrial treats a terminal workflow as authoritative even if the assistant reply was provisional', async () => {
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/eval/dynamic-workflow') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                kind: 'terminal',
                requestedRuntimeMode: 'agent',
                userId: 'eval:dynamic:test',
                assistant: {
                    success: false,
                    result: 'The workflow is waiting for approval.',
                    runId: 73,
                    continuationId: 'continuation-73',
                    actualRuntimeMode: 'agent',
                },
                runTree: [{runId: 73, parentRunId: null, agent: 'assistant', toolCalls: []}],
                workflowRunId: 'workflow-run-terminal',
                workflow: {
                    runId: 'workflow-run-terminal',
                    workflowName: 'dynamic-smoke',
                    status: 'completed',
                    output: {echoed: 'dynamic-eval-ok'},
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                        executionEpoch: 1,
                        createdAt: '2026-08-12T00:00:00.000Z',
                        startedAt: '2026-08-12T00:00:01.000Z',
                        finishedAt: '2026-08-12T00:00:02.000Z',
                        durationMs: 1_000,
                    },
                },
                businessState: null,
                approvalSubjects: [{kind: 'workflow_action_set', level: 'normal', status: 'resumed'}],
                agentMcpCalls: [],
                agentMcpCallsTruncated: false,
            }));
            return;
        }
        if (req.method === 'GET' && req.url?.startsWith('/eval/trace/')) {
            const runId = Number(req.url.slice('/eval/trace/'.length));
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                run: {
                    id: runId,
                    agent: 'assistant',
                    provider: 'codex',
                    model: 'gpt-test',
                    reasoningEffort: null,
                    credentialSource: 'personal',
                    mode: 'agent',
                    status: 'completed',
                    continuationId: 'continuation-73',
                    scopeSource: 'manual',
                    inputTokens: 73,
                    cachedInputTokens: 1,
                    outputTokens: 74,
                    createdAt: '2026-08-12T00:00:00.000Z',
                    updatedAt: '2026-08-12T00:00:00.000Z',
                },
                continuation: null,
                toolCalls: [],
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'dynamic-workflow-terminal-authoritative',
            description: 'd',
            type: 'dynamic_workflow',
            matrix: {providers: ['codex']},
            prompt: 'Create and run a dynamic workflow.',
            checks: [
                {kind: 'envelope_success'},
                {kind: 'workflow_outcome', status: 'completed'},
                {kind: 'output_field_equals', field: 'echoed', value: 'dynamic-eval-ok'},
            ],
        });
        assert.equal(evalCase.type, 'dynamic_workflow');
        if (evalCase.type !== 'dynamic_workflow') throw new Error('expected a dynamic workflow case');

        const result = await runDynamicWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.workflowRunId, 'workflow-run-terminal');
        assert.deepEqual(result.workflowOutcome, {status: 'completed', error: null});
        assert.equal(result.checks.every((check) => check.ok), true);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runDynamicWorkflowTrial rejects a mismatched requested runtime mode before evaluating checks', async () => {
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/eval/dynamic-workflow') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                kind: 'terminal',
                requestedRuntimeMode: 'configured',
                userId: 'eval:dynamic:test',
                assistant: {
                    success: true,
                    result: 'Created and ran the workflow.',
                    runId: 81,
                    continuationId: 'continuation-81',
                    actualRuntimeMode: 'agent',
                },
                runTree: [{runId: 81, parentRunId: null, agent: 'assistant', toolCalls: []}],
                workflowRunId: 'workflow-run-1',
                workflow: {
                    runId: 'workflow-run-1',
                    workflowName: 'dynamic-smoke',
                    status: 'completed',
                    output: {echoed: 'dynamic-eval-ok'},
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                        executionEpoch: 1,
                        createdAt: '2026-08-11T00:00:00.000Z',
                        startedAt: '2026-08-11T00:00:01.000Z',
                        finishedAt: '2026-08-11T00:00:02.000Z',
                        durationMs: 1_000,
                    },
                },
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'dynamic-workflow-mode-mismatch',
            description: 'd',
            type: 'dynamic_workflow',
            matrix: {providers: ['codex']},
            prompt: 'Create and run a dynamic workflow.',
            checks: [{kind: 'envelope_success'}],
        });
        assert.equal(evalCase.type, 'dynamic_workflow');
        if (evalCase.type !== 'dynamic_workflow') throw new Error('expected a dynamic workflow case');

        const result = await runDynamicWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /requestedRuntimeMode=configured/u);
        assert.equal(result.checks.length, 0);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runDynamicWorkflowTrial preserves failed workflow-master calls in the report payload', async () => {
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/eval/dynamic-workflow') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                kind: 'orchestration_failed',
                requestedRuntimeMode: 'agent',
                userId: 'eval:dynamic:test',
                assistant: {
                    success: true,
                    result: 'Workflow authoring failed: maximum tool iterations reached.',
                    runId: 91,
                    continuationId: 'continuation-91',
                    actualRuntimeMode: 'agent',
                },
                runTree: [{
                    runId: 91,
                    parentRunId: null,
                    agent: 'assistant',
                    toolCalls: [],
                }, {
                    runId: 92,
                    parentRunId: 91,
                    agent: 'workflow-master',
                    toolCalls: [{
                        runId: 92,
                        agentName: 'workflow-master',
                        toolName: 'validate_dynamic_workflow',
                        params: {definition: {name: 'broken'}},
                        response: {valid: false},
                        status: 'success',
                        errorType: null,
                        durationMs: 1,
                        createdAt: '2026-01-01T00:00:00.000Z',
                    }],
                }],
                workflowRunId: null,
                workflow: null,
                businessState: {jira: {queries: 2}},
                approvalSubjects: [],
                error: 'Assistant run tree contains no successful run_workflow acknowledgement: '
                    + 'Workflow authoring failed: maximum tool iterations reached.',
            }));
            return;
        }
        if (req.method === 'GET' && req.url?.startsWith('/eval/trace/')) {
            const runId = Number(req.url.slice('/eval/trace/'.length));
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({
                run: {
                    id: runId,
                    agent: runId === 91 ? 'assistant' : 'workflow-master',
                    provider: 'codex',
                    model: 'gpt-test',
                    reasoningEffort: null,
                    credentialSource: 'personal',
                    mode: 'agent',
                    status: runId === 91 ? 'completed' : 'failed',
                    continuationId: runId === 91 ? 'continuation-91' : null,
                    scopeSource: runId === 91 ? 'manual' : 'mcp',
                    inputTokens: runId,
                    cachedInputTokens: 1,
                    outputTokens: runId + 1,
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                },
                continuation: null,
                toolCalls: [],
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'dynamic-workflow-authoring-failure-trace',
            description: 'd',
            type: 'dynamic_workflow',
            matrix: {providers: ['codex']},
            prompt: 'Create and run a dynamic workflow.',
            checks: [{kind: 'envelope_success'}],
        });
        assert.equal(evalCase.type, 'dynamic_workflow');
        if (evalCase.type !== 'dynamic_workflow') throw new Error('expected a dynamic workflow case');

        const result = await runDynamicWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /maximum tool iterations reached/u);
        assert.deepEqual(result.runIds, [91, 92]);
        assert.equal(result.continuationId, 'continuation-91');
        assert.deepEqual(result.tokens, {input: 183, cachedInput: 2, output: 185});
        assert.deepEqual(
            result.dynamicOrchestration?.runTree
                .find(({agent}) => agent === 'workflow-master')?.toolCalls,
            [{
                toolName: 'validate_dynamic_workflow',
                status: 'success',
                params: {definition: {name: 'broken'}},
                response: {valid: false},
                errorType: null,
            }],
        );
        assert.deepEqual(result.dynamicOrchestration?.businessState, {jira: {queries: 2}});
        assert.equal(result.checks.length, 0);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runWorkflowTrial templates nested inputs and evaluates structured output', async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const stepRequestBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST') {
            res.statusCode = 404;
            res.end();
            return;
        }
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/workflow-steps') {
                stepRequestBodies.push(body);
                res.end(JSON.stringify({
                    steps: [{
                        stepId: 'audit',
                        status: 'completed',
                        output: {review: {status: 'approved'}},
                    }],
                }));
                return;
            }
            if (req.url !== '/eval/workflow') {
                res.statusCode = 404;
                res.end(JSON.stringify({message: 'not found'}));
                return;
            }
            requestBodies.push(body);
            res.end(JSON.stringify({
                kind: 'terminal',
                workflowName: 'sample-workflow',
                workflowConfigId: 'config-1',
                catalogSnapshotId: 'snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                requestedRuntimeMode: 'agent',
                agentRuns: [workflowAgentRunTelemetry()],
                agentRunsTruncated: false,
                envelope: {
                    runId: 'workflow-run-1',
                    status: 'completed',
                    output: {
                        result: {
                            reference: 'case-workflow-trial-codex-0',
                            summary: 'Processed the sample request',
                        },
                    },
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase: WorkflowEvalCase = {
            id: 'workflow-trial',
            description: 'Runs a workflow eval',
            type: 'workflow',
            status: 'active',
            trials: 1,
            passThreshold: 1,
            vars: {
                expectedReference: 'case-workflow-trial-codex-0',
                providerName: 'codex',
                caseName: 'workflow-trial',
            },
            suites: [],
            matrix: {providers: ['codex']},
            workflow: {name: 'sample-workflow'},
            agentOutputs: {},
            inputs: {
                request: {
                    reference: '{{expectedReference}}',
                    labels: ['{{providerName}}', {nested: '{{caseName}}'}],
                },
            },
            checks: [
                {kind: 'envelope_success', expected: true},
                {kind: 'workflow_outcome', status: 'completed'},
                {
                    kind: 'output_field_equals',
                    field: 'result.reference',
                    value: '{{expectedReference}}',
                },
                {
                    kind: 'output_field_contains',
                    field: 'result.summary',
                    value: 'sample',
                    expected: true,
                },
                {
                    kind: 'workflow_step_output_equals',
                    stepId: 'audit',
                    field: 'review.status',
                    value: 'approved',
                },
                {
                    kind: 'prompt_cache',
                    agent: 'sample-agent',
                    workflowNodeId: 'main',
                    expectedSystemPromptSha256: 'c'.repeat(64),
                    expectedSystemPromptCharCount: 2_048,
                    expectedCompiledInstructionsSha256: 'e'.repeat(64),
                    expectedCompiledInstructionsCharCount: 2_304,
                    expectedResponseContractSha256: 'd'.repeat(64),
                    expectedResponseContractCharCount: 256,
                    minCachedInputTokens: 512,
                    fromTrial: 0,
                },
            ],
        };
        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {
                credentialKind: 'openai_api_key',
                accessToken: 'access-token',
            },
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.workflowRunId, 'workflow-run-1');
        assert.equal(result.workflow?.catalogSnapshotId, 'snapshot-1');
        assert.deepEqual(result.workflowOutcome, {status: 'completed', error: null});
        assert.deepEqual(result.runIds, [21]);
        assert.deepEqual(result.tokens, {
            input: 1_200,
            cachedInput: 900,
            output: 300,
        });
        assert.deepEqual(result.agentRuns, [workflowAgentRunTelemetry()]);
        assert.equal(result.agentRunsTruncated, false);
        assert.deepEqual(result.executionInput, {
            kind: 'workflow',
            workflowName: 'sample-workflow',
            requestedRuntimeMode: 'agent',
            inputs: {
                request: {
                    reference: 'case-workflow-trial-codex-0',
                    labels: ['codex', {nested: 'workflow-trial'}],
                },
            },
        });
        assert.deepEqual(requestBodies[0]?.inputs, {
            request: {
                reference: 'case-workflow-trial-codex-0',
                labels: ['codex', {nested: 'workflow-trial'}],
            },
        });
        assert.equal(requestBodies[0]?.runtimeMode, 'agent');
        assert.equal(requestBodies[0]?.credentialKind, 'openai_api_key');
        assertSecretFreeRunRequest(requestBodies[0]);
        assert.deepEqual(stepRequestBodies, [{
            runId: 'workflow-run-1',
            workflowName: 'sample-workflow',
            stepIds: ['audit'],
        }]);
        assert.deepEqual(result.output, {
            result: {
                reference: 'case-workflow-trial-codex-0',
                summary: 'Processed the sample request',
            },
        });
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

// A workflow whose only non-determinism is one local agent decision runs
// offline when the case scripts that decision. Two properties matter: the
// scripted answer reaches the run rendered like an input, and a script the run
// never consumed fails the trial instead of passing on checks that never saw it.
void test('runWorkflowTrial sends scripted agent outputs and fails when one is never used', async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    let scriptedAgentUses: Record<string, number> = {'release-tagger': 1, 'technical-planner': 1};
    const server = http.createServer((req, res) => {
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url !== '/eval/workflow') {
                res.statusCode = 404;
                res.end(JSON.stringify({message: 'not found'}));
                return;
            }
            requestBodies.push(body);
            res.end(JSON.stringify({
                kind: 'terminal',
                workflowName: 'sample-workflow',
                workflowConfigId: 'config-1',
                catalogSnapshotId: 'snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                requestedRuntimeMode: 'configured',
                agentRuns: [],
                agentRunsTruncated: false,
                scriptedAgentUses,
                envelope: {
                    runId: 'workflow-run-scripted',
                    status: 'completed',
                    output: {status: 'released'},
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                        executionEpoch: 1,
                        createdAt: '2026-09-03T00:00:00.000Z',
                        startedAt: '2026-09-03T00:00:01.000Z',
                        finishedAt: '2026-09-03T00:00:02.000Z',
                        durationMs: 1_000,
                    },
                },
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase: WorkflowEvalCase = {
            ...workflowCase(
                'scripted-agent',
                {},
                [{kind: 'output_field_equals', field: 'status', value: 'released'}],
            ),
            agentOutputs: {
                'release-tagger': {
                    bumpLevel: 'minor',
                    nextVersion: '1.5.0',
                    rationale: 'Scripted for {{unique}}.',
                },
            },
            initialAgentOutputs: {'technical-planner': {summary: 'First draft for {{unique}}.'}},
        };
        const deps = {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key' as const, accessToken: 'codex-token'},
            runtimeMode: 'configured' as const,
            judge: null,
        };

        const used = await runWorkflowTrial(evalCase, 'codex', 0, deps);

        assert.equal(used.ok, true, JSON.stringify(used));
        const sent = requestBodies[0]?.agentOutputs as Record<string, Record<string, unknown>>;
        assert.equal(sent['release-tagger']?.bumpLevel, 'minor');
        assert.equal(sent['release-tagger']?.nextVersion, '1.5.0');
        assert.match(
            String(sent['release-tagger']?.rationale),
            /^Scripted for scripted-agent-sample-workflow-codex-t0-[0-9a-f]{8}\.$/u,
        );
        const sentInitial = requestBodies[0]?.initialAgentOutputs as Record<string, Record<string, unknown>>;
        assert.match(String(sentInitial['technical-planner']?.summary),
            /^First draft for scripted-agent-sample-workflow-codex-t0-[0-9a-f]{8}\.$/u);

        scriptedAgentUses = {'release-tagger': 1, 'technical-planner': 2};
        const repeated = await runWorkflowTrial(evalCase, 'codex', 0, deps);
        assert.equal(repeated.ok, false);
        assert.match(repeated.error ?? '', /exactly once for: technical-planner/u);

        scriptedAgentUses = {'release-tagger': 1, 'technical-planner': 0};
        const initialUnused = await runWorkflowTrial(evalCase, 'codex', 0, deps);
        assert.equal(initialUnused.ok, false);
        assert.match(initialUnused.error ?? '', /never used for: technical-planner/u);

        scriptedAgentUses = {'release-tagger': 0, 'technical-planner': 1};
        const unused = await runWorkflowTrial(evalCase, 'codex', 0, deps);

        assert.equal(unused.ok, false);
        assert.match(unused.error ?? '', /never used for: release-tagger/u);
        assert.deepEqual(unused.checks, []);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runWorkflowTrial templates the preallocated storage owner into fixture-backed inputs', async () => {
    const fixtureRequests: Array<Record<string, unknown>> = [];
    const workflowRequests: Array<Record<string, unknown>> = [];
    const releaseRequests: Array<Record<string, unknown>> = [];
    const storageId = '7c615d3a-b8e2-4c7b-9d52-3b576edf0568';
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST') {
            res.statusCode = 404;
            res.end();
            return;
        }
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/fixture-storage') {
                fixtureRequests.push(body);
                res.end(JSON.stringify({
                    storageId,
                    storageName: 'scm-workspace',
                    userId: 'eval:fixture-user',
                    baseSha: 'a'.repeat(40),
                    headSha: 'b'.repeat(40),
                }));
                return;
            }
            if (req.url === '/eval/fixture-storage/release') {
                releaseRequests.push(body);
                res.end(JSON.stringify({released: true}));
                return;
            }
            if (req.url !== '/eval/workflow') {
                res.statusCode = 404;
                res.end(JSON.stringify({message: 'not found'}));
                return;
            }
            workflowRequests.push(body);
            res.end(JSON.stringify({
                kind: 'terminal',
                workflowName: 'sample-workflow',
                workflowConfigId: 'config-1',
                catalogSnapshotId: 'snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                requestedRuntimeMode: 'configured',
                agentRuns: [],
                agentRunsTruncated: false,
                envelope: {
                    runId: body.runId,
                    status: 'completed',
                    output: {mounted: true},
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
            }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase: WorkflowEvalCase = {
            id: 'fixture-owner',
            description: 'Templates fixture storage ownership',
            type: 'workflow',
            status: 'active',
            trials: 1,
            passThreshold: 1,
            vars: {},
            suites: [],
            matrix: {providers: ['codex']},
            workflow: {name: 'sample-workflow'},
            agentOutputs: {},
            repository: {
                fixture: 'demo-service',
                storageName: 'scm-workspace',
            },
            inputs: {
                storage: {
                    id: '{{storageId}}',
                    name: '{{storageName}}',
                    ownerId: '{{storageOwnerId}}',
                    baseSha: '{{baseSha}}',
                    headSha: '{{headSha}}',
                },
            },
            checks: [
                {kind: 'envelope_success', expected: true},
                {kind: 'workflow_outcome', status: 'completed'},
            ],
        };
        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {
                credentialKind: 'openai_api_key',
                accessToken: 'access-token',
            },
            runtimeMode: 'configured',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(fixtureRequests.length, 1);
        assert.equal(workflowRequests.length, 1);
        const fixtureRunId = fixtureRequests[0]?.workflowRunId;
        assert.equal(typeof fixtureRunId, 'string');
        assert.equal(workflowRequests[0]?.runId, fixtureRunId);
        assert.deepEqual(workflowRequests[0]?.inputs, {
            storage: {
                id: storageId,
                name: 'scm-workspace',
                ownerId: fixtureRunId,
                baseSha: 'a'.repeat(40),
                headSha: 'b'.repeat(40),
            },
        });
        assert.deepEqual(releaseRequests, [{
            storageName: 'scm-workspace',
            workflowRunId: fixtureRunId,
        }]);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runWorkflowTrial checks GitLab stub state before releasing the stub', async () => {
    const requestOrder: string[] = [];
    const stateRequests: unknown[] = [];
    const finalSha = 'b'.repeat(40);
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST') {
            res.statusCode = 404;
            res.end();
            return;
        }
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/gitlab-stub') {
                requestOrder.push('provision');
                res.end(JSON.stringify({
                    baseUrl: 'https://172.17.0.1:4443',
                    projectPath: 'sprout/demo',
                    mergeRequestIid: null,
                    baseSha: '0'.repeat(40),
                    headSha: '0'.repeat(40),
                    connectionRef: 'gitlab:eval',
                }));
                return;
            }
            if (req.url === '/eval/workflow') {
                requestOrder.push('workflow');
                res.end(JSON.stringify({
                    kind: 'terminal',
                    workflowName: 'develop',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1',
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    requestedRuntimeMode: 'agent',
                    agentRuns: [],
                    agentRunsTruncated: false,
                    envelope: {
                        runId: 'workflow-run-1',
                        status: 'completed',
                        output: {
                            change: {
                                sourceBranch: 'sprout/develop-full-cycle',
                                targetBranch: 'main',
                                headSha: finalSha,
                                pullRequestNumber: 7,
                            },
                        },
                        error: null,
                        recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1,
                            createdAt: '2026-08-07T00:00:00.000Z',
                            startedAt: '2026-08-07T00:00:01.000Z',
                            finishedAt: '2026-08-07T00:00:02.000Z',
                            durationMs: 1_000,
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/state') {
                requestOrder.push('state');
                stateRequests.push(body);
                res.end(JSON.stringify({
                    state: {
                        pushEvents: [
                            {
                                branch: 'sprout/develop-full-cycle',
                                sha: 'a'.repeat(40),
                            },
                            {branch: 'sprout/develop-full-cycle', sha: finalSha},
                        ],
                        mergeRequests: [{
                            iid: 7,
                            sourceBranch: 'sprout/develop-full-cycle',
                            targetBranch: 'main',
                            origin: 'created',
                        }],
                        repositorySnapshot: {
                            sourceBranch: 'sprout/develop-full-cycle',
                            targetBranch: 'main',
                            sourceSha: finalSha,
                            targetSha: '0'.repeat(40),
                            files: [{
                                path: 'src/service.ts',
                                status: 'modified',
                                content: 'customer_blocked',
                                contentTruncated: false,
                                binary: false,
                            }],
                            totalFiles: 1,
                            filesTruncated: false,
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/release') {
                requestOrder.push('release');
                res.end(JSON.stringify({released: true}));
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
            id: 'develop-lifecycle',
            description: 'Checks the real Git lifecycle.',
            type: 'workflow',
            matrix: {providers: ['codex']},
            workflow: 'self',
            gitlab: {
                fixture: 'demo-service',
                scenario: {projectPath: 'sprout/demo'},
            },
            inputs: {},
            checks: [
                {
                    kind: 'gitlab_stub_develop_lifecycle',
                    sourceBranch: 'sprout/develop-full-cycle',
                    targetBranch: 'main',
                    exactPushes: 2,
                    exactMergeRequests: 1,
                    mergeRequestOrigin: 'created',
                },
                {
                    kind: 'gitlab_stub_branch_snapshot',
                    sourceBranch: 'sprout/develop-full-cycle',
                    targetBranch: 'main',
                    files: [{
                        path: 'src/service.ts',
                        status: 'modified',
                        contentContains: ['customer_blocked'],
                    }],
                },
            ],
        }, {workflowOwnerName: 'develop'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('expected workflow case');

        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(requestOrder, ['provision', 'workflow', 'state', 'release']);
        assert.equal(result.checks[0]?.kind, 'gitlab_stub_develop_lifecycle');
        assert.equal(result.checks[1]?.kind, 'gitlab_stub_branch_snapshot');
        assert.equal(stateRequests.length, 1);
        const stateRequest = stateRequests[0] as Record<string, unknown>;
        assert.equal(typeof stateRequest.userId, 'string');
        assert.deepEqual(stateRequest.repositorySnapshot, {
            sourceBranch: 'sprout/develop-full-cycle',
            targetBranch: 'main',
        });
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runWorkflowTrial preserves the workflow outcome when GitLab snapshot refs were never created', async () => {
    const stateRequests: unknown[] = [];
    const server = http.createServer((req, res) => {
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/gitlab-stub') {
                res.end(JSON.stringify({
                    baseUrl: 'https://gitlab.stub',
                    projectPath: 'sprout/demo',
                    mergeRequestIid: null,
                    baseSha: '0'.repeat(40),
                    headSha: '0'.repeat(40),
                    connectionRef: 'connection:gitlab:eval',
                }));
                return;
            }
            if (req.url === '/eval/workflow') {
                res.end(JSON.stringify({
                    kind: 'terminal',
                    workflowName: 'develop',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1',
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    requestedRuntimeMode: 'agent',
                    agentRuns: [],
                    agentRunsTruncated: false,
                    envelope: {
                        runId: 'run-1',
                        workflowName: 'develop',
                        status: 'failed',
                        output: null,
                        error: {
                            code: 'step_execution_failed',
                            category: 'execution',
                            message: 'workflow failed before the first push',
                        },
                        recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1,
                            createdAt: '2026-08-07T00:00:00.000Z',
                            startedAt: '2026-08-07T00:00:01.000Z',
                            finishedAt: '2026-08-07T00:00:02.000Z',
                            durationMs: 1_000,
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/state') {
                stateRequests.push(body);
                res.end(JSON.stringify({
                    state: {
                        pushEvents: [],
                        mergeRequests: [],
                        repositorySnapshotError: {
                            sourceBranch: 'sprout/develop-full-cycle',
                            targetBranch: 'main',
                            missingRef: 'source',
                            message: 'GitLab repository snapshot unavailable: source branch "sprout/develop-full-cycle" does not exist in the stub repository yet. The workflow likely failed before the first push created it.',
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/release') {
                res.end(JSON.stringify({released: true}));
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
            id: 'develop-snapshot-missing-ref',
            description: 'Reports the missing branch without masking the workflow failure.',
            type: 'workflow',
            matrix: {providers: ['codex']},
            workflow: 'self',
            gitlab: {
                fixture: 'demo-service',
                scenario: {projectPath: 'sprout/demo'},
            },
            inputs: {},
            checks: [{
                kind: 'gitlab_stub_branch_snapshot',
                sourceBranch: 'sprout/develop-full-cycle',
                targetBranch: 'main',
                files: [{
                    path: 'src/service.ts',
                    status: 'modified',
                    contentContains: ['customer_blocked'],
                }],
            }],
        }, {workflowOwnerName: 'develop'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('expected workflow case');

        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, false);
        assert.equal(result.error, null);
        assert.equal(result.workflowOutcome?.status, 'failed');
        assert.match(
            result.workflowOutcome?.error?.message ?? '',
            /workflow failed before the first push/u,
        );
        assert.equal(result.checks[0]?.kind, 'gitlab_stub_branch_snapshot');
        assert.match(
            result.checks[0]?.detail ?? '',
            /source branch "sprout\/develop-full-cycle" does not exist/u,
        );
        assert.equal(stateRequests.length, 1);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runAgentTrial annotates network failures with eval container diagnostics', async () => {
    const evalCase = parseEvalCase({
        id: 'agent-runtime-down',
        description: 'd',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        steps: [
            {prompt: 'first', checks: [{kind: 'envelope_success'}]},
        ],
    });
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');

    const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://eval.test',
        timeoutMs: 25,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
        runtimeMode: 'agent',
        judge: null,
        postEvalRun: async () => {
            throw new Error('fetch failed: simulated network interruption');
        },
        claimRuntimeFailure: () => [
            'eval container exited unexpectedly after startup (docker wait exit=137)',
            'container=sprout-eval-deadbeef',
            'baseUrl=http://127.0.0.1:4310',
            '--- container logs ---',
            'fatal: worker bootstrap failed',
        ].join('\n'),
    });

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /simulated network interruption/u);
    assert.match(result.error ?? '', /eval service failure/u);
    assert.match(result.error ?? '', /worker bootstrap failed/u);
});

void test('runWorkflowTrial evaluates terminal and launch failures as workflow outcomes', async () => {
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/eval/workflow') {
            res.statusCode = 404;
            res.end();
            return;
        }
        void readJson(req).then((body) => {
            const inputs = body.inputs as {scenario?: string} | undefined;
            res.setHeader('content-type', 'application/json');
            if (inputs?.scenario === 'launch') {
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
                return;
            }
            if (inputs?.scenario === 'unexpected') {
                res.statusCode = 500;
                res.end(JSON.stringify({message: 'unexpected eval infrastructure failure'}));
                return;
            }
            if (inputs?.scenario === 'recovery') {
                res.end(JSON.stringify({
                    kind: 'terminal',
                    workflowName: 'sample-workflow',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1',
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    requestedRuntimeMode: 'agent',
                    agentRuns: [],
                    agentRunsTruncated: false,
                    envelope: {
                        runId: 'workflow-run-recovery',
                        status: 'recovery_required',
                        output: null,
                        error: {
                            code: 'workflow.external_outcome_ambiguous',
                            category: 'recovery',
                            message: 'The checkout outcome is ambiguous.',
                            stepId: 'checkout',
                            actionId: 'checkout-development-repository',
                        },
                        recovery: {
                            reason: 'The checkout receipt could not be reconciled.',
                            actionId: 'checkout-development-repository',
                            reconciliationRequired: true,
                            authoritativeLookup: 'Inspect the canonical checkout receipt.',
                        },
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
                return;
            }
            res.end(JSON.stringify({
                kind: 'terminal',
                workflowName: 'sample-workflow',
                workflowConfigId: 'config-1',
                catalogSnapshotId: 'snapshot-1',
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                requestedRuntimeMode: 'agent',
                agentRuns: [],
                agentRunsTruncated: false,
                envelope: {
                    runId: 'workflow-run-failed',
                    status: 'failed',
                    output: null,
                    error: {
                        code: 'sample_failed',
                        category: 'execution',
                        message: 'The sample workflow failed.',
                        stepId: 'execute',
                        actionId: null,
                    },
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const deps = {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        } satisfies TrialRunnerDeps;
        const failed = await runWorkflowTrial(workflowCase(
            'terminal-failure',
            {scenario: 'terminal'},
            [
                {kind: 'envelope_success', expected: false},
                {
                    kind: 'workflow_outcome',
                    status: 'failed',
                    errorCode: 'sample_failed',
                    errorCategory: 'execution',
                },
            ],
        ), 'codex', 0, deps);
        assert.equal(failed.ok, true, JSON.stringify(failed));
        assert.equal(failed.error, null);
        assert.equal(failed.workflowRunId, 'workflow-run-failed');
        assert.deepEqual(failed.workflowOutcome, {
            status: 'failed',
            error: {
                code: 'sample_failed',
                category: 'execution',
                message: 'The sample workflow failed.',
            },
        });

        const recoveryRequired = await runWorkflowTrial(workflowCase(
            'recovery-required',
            {scenario: 'recovery'},
            [
                {kind: 'envelope_success', expected: false},
                {
                    kind: 'workflow_outcome',
                    status: 'recovery_required',
                    errorCode: 'workflow.external_outcome_ambiguous',
                    errorCategory: 'recovery',
                },
            ],
        ), 'codex', 0, deps);
        assert.equal(recoveryRequired.ok, true, JSON.stringify(recoveryRequired));
        assert.equal(recoveryRequired.workflowRunId, 'workflow-run-recovery');
        assert.deepEqual(recoveryRequired.workflowOutcome, {
            status: 'recovery_required',
            error: {
                code: 'workflow.external_outcome_ambiguous',
                category: 'recovery',
                message: 'The checkout outcome is ambiguous.',
            },
            recovery: {
                reason: 'The checkout receipt could not be reconciled.',
                actionId: 'checkout-development-repository',
                reconciliationRequired: true,
                authoritativeLookup: 'Inspect the canonical checkout receipt.',
            },
        });

        const launchFailed = await runWorkflowTrial(workflowCase(
            'launch-failure',
            {scenario: 'launch'},
            [
                {kind: 'envelope_success', expected: false},
                {
                    kind: 'workflow_outcome',
                    status: 'launch_failed',
                    errorCode: 'input_validation_failed',
                },
            ],
        ), 'codex', 0, deps);
        assert.equal(launchFailed.ok, true, JSON.stringify(launchFailed));
        assert.equal(launchFailed.error, null);
        assert.equal(launchFailed.workflowRunId, null);
        assert.equal(launchFailed.workflow, null);
        assert.deepEqual(launchFailed.workflowOutcome, {
            status: 'launch_failed',
            error: {
                code: 'input_validation_failed',
                category: null,
                message: 'The sample input is invalid.',
            },
        });

        const unexpected = await runWorkflowTrial(workflowCase(
            'unexpected-failure',
            {scenario: 'unexpected'},
            [{kind: 'envelope_success', expected: true}],
        ), 'codex', 0, deps);
        assert.equal(unexpected.ok, false);
        assert.match(unexpected.error ?? '', /unexpected eval infrastructure failure/u);
        assert.equal(unexpected.workflowOutcome, null);
        assert.deepEqual(unexpected.checks, []);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

function workflowCase(
    id: string,
    inputs: WorkflowEvalCase['inputs'],
    checks: WorkflowEvalCase['checks'],
): WorkflowEvalCase {
    return {
        id,
        description: `Runs ${id}.`,
        type: 'workflow',
        status: 'active',
        trials: 1,
        passThreshold: 1,
        vars: {},
        suites: [],
        matrix: {providers: ['codex']},
        workflow: {name: 'sample-workflow'},
        agentOutputs: {},
        inputs,
        checks,
    };
}

void test('runWorkflowTrial provisions the Atlassian stub beside GitLab and checks it before release', async () => {
    const requestOrder: string[] = [];
    const provisionBodies: Record<string, unknown>[] = [];
    const workflowBodies: Record<string, unknown>[] = [];
    const stateBodies: Record<string, unknown>[] = [];
    const releaseBodies: Record<string, unknown>[] = [];
    const server = http.createServer((req, res) => {
        void readJson(req).then((body) => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/gitlab-stub') {
                requestOrder.push('gitlab');
                res.end(JSON.stringify({
                    baseUrl: 'https://172.17.0.1:4443',
                    projectPath: 'sprout/demo',
                    mergeRequestIid: null,
                    baseSha: '0'.repeat(40),
                    headSha: '0'.repeat(40),
                    connectionRef: 'gitlab:eval',
                }));
                return;
            }
            if (req.url === '/eval/atlassian-stub') {
                requestOrder.push('atlassian');
                provisionBodies.push(body);
                res.end(JSON.stringify({
                    baseUrl: 'http://172.17.0.1:5555',
                    jira: {projectKey: 'EVAL', issueKeys: ['EVAL-101', 'EVAL-102']},
                    confluence: {
                        spaceKey: 'EVAL',
                        pageIds: ['1001', '1002'],
                        pageUrls: [
                            'http://172.17.0.1:5555/wiki/spaces/EVAL/pages/1001',
                            'http://172.17.0.1:5555/wiki/spaces/EVAL/pages/1002',
                        ],
                    },
                    connectionRefs: {jira: 'jira:eval', confluence: 'confluence:eval'},
                }));
                return;
            }
            if (req.url === '/eval/workflow') {
                requestOrder.push('workflow');
                workflowBodies.push(body);
                res.end(JSON.stringify({
                    kind: 'terminal',
                    workflowName: 'jira-plan-task',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1',
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    requestedRuntimeMode: 'agent',
                    agentRuns: [],
                    agentRunsTruncated: false,
                    envelope: {
                        runId: 'workflow-run-1',
                        status: 'completed',
                        output: {},
                        error: null,
                        recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1,
                            createdAt: '2026-08-07T00:00:00.000Z',
                            startedAt: '2026-08-07T00:00:01.000Z',
                            finishedAt: '2026-08-07T00:00:02.000Z',
                            durationMs: 1_000,
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/state') {
                requestOrder.push('gitlab-state');
                res.end(JSON.stringify({state: {pushEvents: [], mergeRequests: []}}));
                return;
            }
            if (req.url === '/eval/atlassian-stub/state') {
                requestOrder.push('atlassian-state');
                stateBodies.push(body);
                res.end(JSON.stringify({
                    state: {
                        jira: {
                            issues: [{
                                key: 'EVAL-101',
                                summary: 'Add a retry to the ingest worker',
                                description: 'Brief\n\nSprout: technical plan\n\n1. Bound retries.',
                                status: 'In Review',
                                reporter: 'eval-reporter',
                                remoteLinks: [],
                                comments: [],
                                properties: {'sprout.technical-plan': {version: 1}},
                                transitions: [
                                    {id: '11', name: 'To Do', to: 'To Do'},
                                    {id: '21', name: 'In Progress', to: 'In Progress'},
                                    {id: '31', name: 'In Review', to: 'In Review'},
                                    {id: '41', name: 'Done', to: 'Done'},
                                ],
                            }],
                            mutations: [
                                {
                                    kind: 'description_upsert',
                                    issueKey: 'EVAL-101',
                                    method: 'PUT',
                                    path: '/rest/api/3/issue/EVAL-101',
                                },
                                {
                                    kind: 'property',
                                    issueKey: 'EVAL-101',
                                    method: 'PUT',
                                    path: '/rest/api/3/issue/EVAL-101/properties/sprout.technical-plan',
                                },
                                {
                                    kind: 'transition',
                                    issueKey: 'EVAL-101',
                                    method: 'POST',
                                    path: '/rest/api/3/issue/EVAL-101/transitions',
                                },
                                {
                                    kind: 'transition',
                                    issueKey: 'EVAL-101',
                                    method: 'POST',
                                    path: '/rest/api/3/issue/EVAL-101/transitions',
                                },
                            ],
                            requests: [],
                        },
                        confluence: {pages: [], requests: []},
                    },
                }));
                return;
            }
            if (req.url === '/eval/gitlab-stub/release') {
                requestOrder.push('gitlab-release');
                res.end(JSON.stringify({released: true}));
                return;
            }
            if (req.url === '/eval/atlassian-stub/release') {
                requestOrder.push('atlassian-release');
                releaseBodies.push(body);
                res.end(JSON.stringify({released: true}));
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
            id: 'atlassian-planning',
            description: 'Plans one Jira issue from Confluence context.',
            type: 'workflow',
            matrix: {providers: ['codex']},
            workflow: 'self',
            gitlab: {fixture: 'demo-service', scenario: {projectPath: 'sprout/demo'}},
            jira: {
                issues: [
                    {key: 'EVAL-101', summary: 'Add a retry to the ingest worker'},
                    {key: 'EVAL-102', summary: 'Unrelated'},
                ],
            },
            confluence: {
                pages: [
                    {id: '1001', title: 'Ingest worker design'},
                    {id: '1002', title: 'Retry budget'},
                ],
            },
            inputs: {
                issueKey: '{{issueKey}}',
                projectKey: '{{jiraProjectKey}}',
                jiraBaseUrl: '{{jiraBaseUrl}}',
                pageId: '{{confluencePageId}}',
                pageUrl: '{{confluencePageUrl}}',
                spaceKey: '{{confluenceSpaceKey}}',
                confluenceBaseUrl: '{{confluenceBaseUrl}}',
            },
            checks: [
                {
                    kind: 'jira_stub_issue_description_contains',
                    issueKey: '{{issueKey}}',
                    pattern: 'Sprout: technical plan',
                },
                {kind: 'jira_stub_issue_status_equals', issueKey: '{{issueKey}}', status: 'In Review'},
                {kind: 'jira_stub_mutation_count', mutation: 'description_upsert', exact: 1},
                {kind: 'jira_stub_mutation_count', mutation: 'comment', exact: 0},
                {kind: 'jira_stub_mutation_count', mutation: 'property', exact: 1},
                {kind: 'jira_stub_mutation_count', mutation: 'transition', min: 2},
            ],
        }, {workflowOwnerName: 'jira-plan-task'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('expected a workflow case');

        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, true, JSON.stringify(result.checks));
        assert.deepEqual(requestOrder, [
            'gitlab',
            'atlassian',
            'workflow',
            'gitlab-state',
            'atlassian-state',
            'gitlab-release',
            'atlassian-release',
        ]);
        // Both stubs share the trial's single eval user, so the workflow launch resolves
        // every provisioned connection from one principal.
        const provisionBody = provisionBodies[0];
        const stateBody = stateBodies[0];
        assert.equal(typeof provisionBody?.userId, 'string');
        assert.equal(stateBody?.userId, provisionBody?.userId);
        assert.equal(releaseBodies[0]?.userId, provisionBody?.userId);
        assert.deepEqual(provisionBody?.jira, evalCase.jira);
        // The stub receives the resolved transition chain, so it can compute the
        // transitions available from each issue's current status.
        assert.deepEqual(evalCase.jira?.issues[0]?.transitions, [
            {id: '11', name: 'To Do', to: 'To Do'},
            {id: '21', name: 'In Progress', to: 'In Progress'},
            {id: '31', name: 'In Review', to: 'In Review'},
            {id: '41', name: 'Done', to: 'Done'},
        ]);
        assert.deepEqual(evalCase.jira?.issues[0]?.properties, {});
        assert.deepEqual(provisionBody?.confluence, evalCase.confluence);
        assert.deepEqual(workflowBodies[0]?.inputs, {
            issueKey: 'EVAL-101',
            projectKey: 'EVAL',
            jiraBaseUrl: 'http://172.17.0.1:5555',
            pageId: '1001',
            pageUrl: 'http://172.17.0.1:5555/wiki/spaces/EVAL/pages/1001',
            spaceKey: 'EVAL',
            confluenceBaseUrl: 'http://172.17.0.1:5555',
        });
        assert.deepEqual(result.checks.map(({kind, ok}) => ({kind, ok})), [
            {kind: 'jira_stub_issue_description_contains', ok: true},
            {kind: 'jira_stub_issue_status_equals', ok: true},
            {kind: 'jira_stub_mutation_count', ok: true},
            {kind: 'jira_stub_mutation_count', ok: true},
            {kind: 'jira_stub_mutation_count', ok: true},
            {kind: 'jira_stub_mutation_count', ok: true},
        ]);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

void test('runWorkflowTrial fails a Jira check when the stub state cannot be read', async () => {
    const server = http.createServer((req, res) => {
        void readJson(req).then(() => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/eval/atlassian-stub') {
                res.end(JSON.stringify({
                    baseUrl: 'http://172.17.0.1:5555',
                    jira: {projectKey: 'EVAL', issueKeys: ['EVAL-101']},
                    confluence: null,
                    connectionRefs: {jira: 'jira:eval'},
                }));
                return;
            }
            if (req.url === '/eval/workflow') {
                res.end(JSON.stringify({
                    kind: 'terminal',
                    workflowName: 'hydrate-task',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'snapshot-1',
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    requestedRuntimeMode: 'agent',
                    agentRuns: [],
                    agentRunsTruncated: false,
                    envelope: {
                        runId: 'workflow-run-2',
                        status: 'completed',
                        output: {},
                        error: null,
                        recovery: null,
                        runtimeMetadata: {
                            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                            executionEpoch: 1,
                            createdAt: '2026-08-07T00:00:00.000Z',
                            startedAt: '2026-08-07T00:00:01.000Z',
                            finishedAt: '2026-08-07T00:00:02.000Z',
                            durationMs: 1_000,
                        },
                    },
                }));
                return;
            }
            if (req.url === '/eval/atlassian-stub/state') {
                res.end(JSON.stringify({state: null}));
                return;
            }
            if (req.url === '/eval/atlassian-stub/release') {
                res.end(JSON.stringify({released: true}));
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
            id: 'atlassian-missing-state',
            description: 'A released stub must not pass a Jira check vacuously.',
            type: 'workflow',
            matrix: {providers: ['codex']},
            workflow: 'self',
            jira: {issues: [{key: 'EVAL-101', summary: 'Add a retry'}]},
            inputs: {},
            checks: [{kind: 'jira_stub_no_mutations'}],
        }, {workflowOwnerName: 'hydrate-task'});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('expected a workflow case');

        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
            runtimeMode: 'agent',
            judge: null,
        });

        assert.equal(result.ok, false);
        assert.match(result.checks[0]?.detail ?? '', /no Jira stub state captured/u);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
        );
    }
});

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function assertSecretFreeRunRequest(value: unknown): void {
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

void test('a step declaring a new session changes the session key and breaks the continuation chain', async () => {
    const sent: Array<{
        principal?: {userId: string; teamId?: string};
        sessionKey?: string;
        sourceContinuationId?: string;
    }> = [];
    const evalCase = parseEvalCase({
        id: 'memory-session-plumbing',
        description: 'session plumbing',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        principals: [{id: 'primary', team: 'core'}],
        steps: [
            {prompt: 'first', principal: 'primary', checks: [{kind: 'envelope_success'}]},
            {prompt: 'second', principal: 'primary', checks: [{kind: 'envelope_success'}]},
            {
                prompt: 'third',
                principal: 'primary',
                session: 'new',
                checks: [{kind: 'envelope_success'}],
            },
        ],
    });
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');

    let issued = 0;
    await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://127.0.0.1:1',
        timeoutMs: 5_000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
        runtimeMode: 'agent',
        judge: null,
        postEvalRun: async (_baseUrl, body) => {
            issued += 1;
            sent.push({
                ...(body.principal === undefined ? {} : {principal: body.principal}),
                ...(body.sessionKey === undefined ? {} : {sessionKey: body.sessionKey}),
                ...(body.sourceContinuationId === undefined
                    ? {}
                    : {sourceContinuationId: body.sourceContinuationId}),
            });
            return {
                success: true,
                result: 'ok',
                continuationId: `continuation-${issued}`,
                runId: null,
                tokenUsage: null,
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
            };
        },
    });

    assert.equal(sent.length, 3);
    // The principal is minted per trial, so it must be identical across the steps and
    // must never be the literal id declared in the case.
    const principal = sent[0].principal;
    assert.ok(principal);
    assert.match(principal.userId, /^eval:agent:.+:primary$/u);
    assert.match(principal.teamId ?? '', /^eval:team:.+:core$/u);
    assert.deepEqual(sent[1].principal, principal);
    assert.deepEqual(sent[2].principal, principal);

    // Steps 1 and 2 share one session; step 3 starts a new one. Without a distinct
    // session key the runtime conversation would silently stay the same and the
    // multi-session scenarios would prove nothing.
    assert.equal(sent[0].sessionKey, 's0');
    assert.equal(sent[1].sessionKey, 's0');
    assert.equal(sent[2].sessionKey, 's1');

    // A new session also starts a fresh continuation.
    assert.equal(sent[0].sourceContinuationId, undefined);
    assert.equal(sent[1].sourceContinuationId, 'continuation-1');
    assert.equal(sent[2].sourceContinuationId, undefined);
});

void test('memory state checks query every declared principal only on the checked step', async () => {
    const queried: Array<{
        principal: {userId: string; teamId?: string};
        agentName: string;
    }> = [];
    const evalCase = parseEvalCase({
        id: 'memory-state-capture',
        description: 'memory state capture',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        principals: [{id: 'alice'}, {id: 'bob', team: 'core'}],
        steps: [
            {
                prompt: 'first',
                principal: 'alice',
                checks: [{kind: 'envelope_success'}],
            },
            {
                prompt: 'second',
                principal: 'bob',
                checks: [
                    {kind: 'envelope_success'},
                    {
                        kind: 'memory_absent',
                        principal: 'bob',
                        match: {contains: ['never-stored']},
                    },
                ],
            },
        ],
    });
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');

    let issued = 0;
    const result = await runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://127.0.0.1:1',
        timeoutMs: 5_000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
        runtimeMode: 'agent',
        judge: null,
        postEvalRun: async () => {
            issued += 1;
            return {
                success: true,
                result: 'ok',
                continuationId: `continuation-${issued}`,
                runId: null,
                tokenUsage: null,
                requestedRuntimeMode: 'agent',
                actualRuntimeMode: 'agent',
            };
        },
        postEvalMemoryQuery: async (_baseUrl, body) => {
            queried.push({principal: body.principal, agentName: body.agentName});
            return {entries: [], entryCount: 0, truncated: false};
        },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(queried.length, 2);
    assert.deepEqual(queried.map(({agentName}) => agentName), ['eval-api', 'eval-api']);
    assert.match(queried[0]?.principal.userId ?? '', /^eval:agent:.+:alice$/u);
    assert.match(queried[0]?.principal.teamId ?? '', /^eval:team:.+:alice$/u);
    assert.match(queried[1]?.principal.userId ?? '', /^eval:agent:.+:bob$/u);
    assert.match(queried[1]?.principal.teamId ?? '', /^eval:team:.+:core$/u);
});

for (const observedAt of ['2026-08-20T09:00:00.000Z', 'now']) {
void test(`conversation replay resolves ${observedAt}, waits for formation and evaluates graph checks`, async () => {
    const evalCase = parseEvalCase({
        id: 'formation-replay-step',
        description: 'formation replay step',
        matrix: {agents: ['eval-formation-main'], providers: ['codex']},
        principals: [{id: 'primary', team: 'core'}],
        steps: [{
            replay: {
                sourceSessionId: 'source-{{unique}}',
                turnId: 'turn-{{unique}}',
                messages: [{
                    messageId: 'message-{{unique}}',
                    role: 'user',
                    content: 'Remember fact {{marker}}.',
                    observedAt,
                    sessionNumber: 1,
                    messageNumber: 1,
                }, {
                    messageId: 'reply-{{unique}}',
                    role: 'assistant',
                    content: 'Acknowledged.',
                    observedAt,
                    sessionNumber: 1,
                    messageNumber: 2,
                }],
            },
            principal: 'primary',
            session: 'new',
            checks: [
                {kind: 'formation_completed'},
                {kind: 'formation_decision', actions: ['ADD']},
                {kind: 'memory_written', match: {contains: ['{{marker}}']}},
            ],
        }],
        vars: {marker: 'formation-marker'},
    });
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('expected an agent eval case');
    let replayedTurnId = '';
    let replayedMessages: Array<{sessionNumber: number; messageNumber: number; observedAt: string}> = [];
    const startedAt = Date.now();

    const result = await runAgentTrial(evalCase, 'eval-formation-main', 'codex', 0, {
        baseUrl: 'http://127.0.0.1:1',
        timeoutMs: 5_000,
        credentials: {credentialKind: 'openai_api_key', accessToken: 'token'},
        runtimeMode: 'configured',
        judge: null,
        postEvalConversationReplay: async (_baseUrl, body) => {
            replayedTurnId = body.turnId;
            replayedMessages = body.messages.map(({sessionNumber, messageNumber, observedAt}) => ({
                sessionNumber,
                messageNumber,
                observedAt,
            }));
            return {
                turnId: body.turnId,
                runId: 42,
                continuationId: 'continuation-replay-1',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                result: 'Imported response',
                tokenUsage: null,
                completion: {mode: 'importedAssistant'},
            };
        },
        getEvalTrace: async () => ({
            run: {
                inputTokens: null,
                cachedInputTokens: null,
                outputTokens: null,
            },
            toolCalls: [],
            continuation: null,
        }) as never,
        getEvalFormationJob: async () => ({
            status: 'completed',
            sourceRunId: 42,
            reconcileModel: 'gpt-test',
            decisions: [{ref: 'fact', action: 'ADD'}],
            records: [{ref: 'fact', action: 'ADD', outcome: 'added'}],
            publishedEntryCount: 1,
            errorCode: null,
        }),
        postEvalMemoryQuery: async () => ({
            entries: [{
                entity: 'Fact',
                id: 'fact-1',
                system: {claimAttribute: 'formation-marker'},
                data: {statement: 'formation-marker'},
                createdAt: '2026-08-20T09:00:00.000Z',
                updatedAt: '2026-08-20T09:00:00.000Z',
            }],
            entryCount: 1,
            truncated: false,
        }),
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(replayedTurnId, /^turn-formation-replay-step-/u);
    const timestamp = replayedMessages[0]?.observedAt;
    assert.ok(timestamp);
    if (observedAt === 'now') {
        assert.ok(Date.parse(timestamp) >= startedAt);
        assert.ok(Date.parse(timestamp) <= Date.now());
    } else {
        assert.equal(timestamp, observedAt);
    }
    assert.deepEqual(replayedMessages, [
        {sessionNumber: 1, messageNumber: 1, observedAt: timestamp},
        {sessionNumber: 1, messageNumber: 2, observedAt: timestamp},
    ]);
});
}

for (const diagnosticsAvailable of [true, false]) {
    void test(`workflow timeout retains root and captures diagnostics before cleanup, available=${diagnosticsAvailable}`, async () => {
        const order: string[] = [];
        let launched: Record<string, unknown> = {};
        const secret = 'diagnostic-private-canary';
        const server = http.createServer((req, res) => {
            void readJson(req).then((body) => {
                order.push(req.url ?? '');
                res.setHeader('content-type', 'application/json');
                if (req.url === '/eval/workflow') {
                    launched = body;
                    res.statusCode = 408;
                    res.end(JSON.stringify({message: 'original workflow deadline'}));
                } else if (req.url === '/eval/workflow-diagnostics') {
                    assert.equal(req.headers['x-eval-request-timeout-ms'], '10000');
                    assert.deepEqual(body, {runId: launched.runId, userId: launched.userId});
                    if (!diagnosticsAvailable) {
                        res.statusCode = 500;
                        res.end(JSON.stringify({message: 'secondary diagnostic failure'}));
                        return;
                    }
                    res.end(JSON.stringify({rootRunId: body.runId, capturedAt: '2026-09-16T00:00:00.000Z',
                        phase: 'before_cleanup', complete: true, truncated: false, missing: [],
                        runs: [{runId: body.runId, parentRunId: null, workflowName: 'sample-workflow', status: 'waiting',
                            startedAt: null, finishedAt: null, error: secret}], steps: []}));
                } else if (req.url === '/eval/workflow-storage/release') {
                    res.end(JSON.stringify({released: true}));
                } else {
                    res.statusCode = 404;
                    res.end('{}');
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const result = await runWorkflowTrial(workflowCase('timeout-diagnostics', {}, [
                {kind: 'llm_judge', rubric: 'This judge must never execute after timeout.'},
            ]), 'codex', 0, {
                baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000,
                credentials: {credentialKind: 'openai_api_key', accessToken: secret}, runtimeMode: 'agent', judge: null,
            });
            assert.equal(result.ok, false);
            assert.equal(result.workflowRunId, launched.runId);
            assert.equal(result.workflowDiagnostics?.rootRunId, launched.runId);
            assert.match(result.error ?? '', /408.*original workflow deadline/u);
            assert.equal(JSON.stringify(result.workflowDiagnostics).includes(secret), false);
            assert.equal(JSON.stringify(result).includes('secondary diagnostic failure'), false);
            assert.deepEqual(order, ['/eval/workflow', '/eval/workflow-diagnostics', '/eval/workflow-storage/release']);
            if (diagnosticsAvailable) {
                assert.equal(result.workflowDiagnostics?.phase, 'before_cleanup');
                assert.equal(result.workflowDiagnostics?.runs[0]?.status, 'waiting');
            } else {
                assert.equal(result.workflowDiagnostics?.complete, false);
                assert.deepEqual(result.workflowDiagnostics?.missing, ['diagnostics_unavailable']);
            }
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });
}

void test('workflow hard timeout without fixtures still preallocates its principal and retrieves diagnostics after the trial budget', async () => {
    let launched: Record<string, unknown> = {};
    let diagnosticRequests = 0;
    const server = http.createServer((req, res) => {
        void readJson(req).then((body) => {
            if (req.url === '/eval/workflow') {
                launched = body;
                return;
            }
            if (req.url === '/eval/workflow-diagnostics') {
                diagnosticRequests++;
                assert.deepEqual(body, {runId: launched.runId, userId: launched.userId});
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({rootRunId: body.runId, capturedAt: new Date().toISOString(),
                    phase: 'before_cleanup', complete: true, truncated: false, missing: [], runs: [], steps: []}));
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
        const result = await runWorkflowTrial(workflowCase('hard-timeout-diagnostics', {}, []), 'codex', 0, {
            baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 100,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'private-token'}, runtimeMode: 'agent', judge: null,
        });
        assert.equal(result.ok, false);
        assert.equal(typeof launched.runId, 'string');
        assert.equal(typeof launched.userId, 'string');
        assert.equal(result.workflowRunId, launched.runId);
        assert.equal(result.workflowDiagnostics?.rootRunId, launched.runId);
        assert.match(result.error ?? '', /timed out/u);
        assert.equal(diagnosticRequests, 1);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});

for (const terminalFailure of [false, true]) {
    void test(`workflow diagnostic capture ignores selectors for terminal failure=${terminalFailure}`, async () => {
        let diagnosticRequests = 0;
        const server = http.createServer((req, res) => {
            void readJson(req).then((body) => {
                res.setHeader('content-type', 'application/json');
                if (req.url === '/eval/workflow') {
                    res.end(JSON.stringify({kind: 'terminal', workflowName: 'sample-workflow', workflowConfigId: 'config',
                        catalogSnapshotId: 'catalog', catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`, requestedRuntimeMode: 'agent',
                        agentRuns: [], agentRunsTruncated: false, scriptedAgentUses: {},
                        envelope: {runId: body.runId, status: terminalFailure ? 'failed' : 'completed',
                            output: terminalFailure ? null : {}, recovery: null,
                            error: terminalFailure ? {code: 'sample_failure', category: 'execution', message: 'sample failed', stepId: null, actionId: null} : null,
                            runtimeMetadata: {catalogSnapshotHash: `sha256:${'a'.repeat(64)}`, workflowGraphHash: `sha256:${'b'.repeat(64)}`}}}));
                    return;
                }
                if (req.url === '/eval/workflow-diagnostics') {
                    diagnosticRequests++;
                    res.end(JSON.stringify({rootRunId: body.runId, capturedAt: new Date().toISOString(),
                        phase: terminalFailure ? 'terminal' : 'requested', complete: true, truncated: false,
                        missing: [], runs: [], steps: []}));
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
            const result = await runWorkflowTrial(workflowCase('failed-case-diagnostics', {}, [
                {kind: 'workflow_outcome', status: 'failed'},
            ]), 'codex', 0, {
                baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000,
                credentials: {credentialKind: 'openai_api_key', accessToken: 'private-token'}, runtimeMode: 'agent', judge: null,
            });
            assert.equal(result.ok, terminalFailure, JSON.stringify(result));
            assert.equal(result.workflowDiagnostics?.rootRunId, result.workflowRunId);
            assert.equal(diagnosticRequests, 1);
            assert.equal(result.workflowEvidence, undefined);
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });
}
