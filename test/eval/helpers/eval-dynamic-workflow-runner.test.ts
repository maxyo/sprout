import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import type {EvalDynamicWorkflowControlResult, EvalDynamicWorkflowRunRequest} from './eval-client';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const RUNNER_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-dynamic-workflow-runner.ts');
const BUSINESS_STUB_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-business-stub.service.ts');

type DynamicRequest = EvalDynamicWorkflowRunRequest;

type EvalDynamicWorkflowRunnerInstance = {
    run(request: DynamicRequest, signal?: AbortSignal): Promise<{
        kind: 'orchestration_failed' | 'terminal';
        runTree: Array<{agent: string; toolCalls: Array<{toolName: string}>}>;
        workflowRunId: string | null;
        error: string | null;
        userId: string;
        businessState: unknown;
        controls?: EvalDynamicWorkflowControlResult[];
        agentMcpCalls: Array<{
            runId: number;
            agentName: string;
            server: string;
            operation: string;
            input: unknown;
            output: unknown;
            status: 'success';
        }>;
        agentMcpCallsTruncated: boolean;
    }>;
};

type EvalDynamicWorkflowRunnerConstructor =
    new (...args: unknown[]) => EvalDynamicWorkflowRunnerInstance;

type EvalBusinessStubServiceInstance = {
    provision(request: {
        userId: string;
        jira: {
            project: string;
            connections: Array<{connectionAlias: string; accountId: string}>;
        };
    }): Promise<{connectionRefs: Record<string, string>}>;
    release(userId: string): Promise<void>;
};

type EvalBusinessStubServiceConstructor =
    new (...args: unknown[]) => EvalBusinessStubServiceInstance;

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

let EvalDynamicWorkflowRunner: EvalDynamicWorkflowRunnerConstructor;
let EvalBusinessStubService: EvalBusinessStubServiceConstructor;
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(path.join(
                    REPOSITORY_ROOT,
                    targetRoot,
                    request.slice(prefix.length),
                ), parent, isMain, options);
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    const runnerModule = require(RUNNER_MODULE_PATH) as {
        EvalDynamicWorkflowRunner: EvalDynamicWorkflowRunnerConstructor;
    };
    EvalDynamicWorkflowRunner = runnerModule.EvalDynamicWorkflowRunner;
    const businessStubModule = require(BUSINESS_STUB_MODULE_PATH) as {
        EvalBusinessStubService: EvalBusinessStubServiceConstructor;
    };
    EvalBusinessStubService = businessStubModule.EvalBusinessStubService;
});

after(() => {
    delete require.cache[RUNNER_MODULE_PATH];
    delete require.cache[BUSINESS_STUB_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('EvalBusinessStubService provisions two distinct personal Jira connections', async () => {
    const created: Array<{connectionAlias: string; accountId: string; scope: unknown}> = [];
    const service = new EvalBusinessStubService(
        {
            create: async (request: {
                connectionAlias: string;
                credential: {accountId: string};
                scope: unknown;
            }) => {
                created.push({
                    connectionAlias: request.connectionAlias,
                    accountId: request.credential.accountId,
                    scope: request.scope,
                });
                return {reference: {connectionRef: `ref:${request.connectionAlias}`}};
            },
        },
        {get: () => ({packageBinding: {packageName: '@sprout/jira'}})},
    );
    try {
        const fixture = await service.provision({
            userId: 'eval-user',
            jira: {
                project: 'EVAL',
                connections: [
                    {connectionAlias: 'primary-jira', accountId: 'primary-account'},
                    {connectionAlias: 'backup-jira', accountId: 'backup-account'},
                ],
            },
        });

        assert.deepEqual(created, [{
            connectionAlias: 'primary-jira',
            accountId: 'primary-account',
            scope: {kind: 'user', id: 'eval-user'},
        }, {
            connectionAlias: 'backup-jira',
            accountId: 'backup-account',
            scope: {kind: 'user', id: 'eval-user'},
        }]);
        assert.deepEqual(fixture.connectionRefs, {
            'jira:primary-jira': 'ref:primary-jira',
            'jira:backup-jira': 'ref:backup-jira',
        });
    } finally {
        await service.release('eval-user');
    }
});

void test('EvalDynamicWorkflowRunner includes post-terminal workflow-local tool calls at the tree cap', async () => {
    const assistantRun = {id: 1, parentRunId: null, agent: 'assistant', workflowRunId: null};
    const masterRun = {id: 2, parentRunId: 1, agent: 'workflow-master', workflowRunId: null};
    const assistantDescendants = Array.from({length: 128}, (_, index) => ({
        id: index + 3,
        parentRunId: 1,
        agent: `authoring-helper-${index}`,
        workflowRunId: null,
    }));
    const localRun = {
        id: 1_000,
        parentRunId: null,
        agent: 'jira-worker',
        workflowRunId: 'workflow-run-1',
    };
    const calls = [{
        id: 10,
        runId: 1,
        agentName: 'assistant',
        toolName: 'run_workflow',
        params: {},
        response: {runId: 'workflow-run-1'},
        status: 'success',
        errorType: null,
        durationMs: 1,
        createdAt: new Date(),
    }, {
        id: 11,
        runId: localRun.id,
        agentName: 'jira-worker',
        toolName: 'search_jira_issues',
        params: {query: 'stale checkout'},
        response: {issues: []},
        status: 'success',
        errorType: null,
        durationMs: 1,
        createdAt: new Date(),
    }];
    const runs = [assistantRun, masterRun, ...assistantDescendants, localRun];
    const gitlabLifecycle: Array<{action: 'provision' | 'release'; userId: string}> = [];
    const actionEvents = [{
        id: 100,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_started',
        toolId: 'mcpls-1',
        input: {file: 'src/application/reserve-inventory.ts'},
        output: null,
        metadata: {server: 'mcpls', operation: 'get_document_symbols'},
        isError: null,
    }, {
        id: 101,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_completed',
        toolId: 'mcpls-1',
        input: null,
        output: {symbols: ['ReserveInventory']},
        metadata: {server: 'mcpls', operation: 'get_document_symbols'},
        isError: false,
    }, {
        id: 102,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_started',
        toolId: 'mcpls-2',
        input: {file: 'src/application/reserve-inventory.ts', symbol: 'ReserveInventory'},
        output: null,
        metadata: {server: 'mcpls', operation: 'get_references'},
        isError: null,
    }, {
        id: 103,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_completed',
        toolId: 'mcpls-2',
        input: null,
        output: [{file: 'test/reserve-inventory.test.ts'}],
        metadata: {server: 'mcpls', operation: 'get_references'},
        isError: false,
    }, {
        id: 104,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_started',
        toolId: 'mcpls-3',
        input: {file: 'x'.repeat(12 * 1024)},
        output: null,
        metadata: {server: 'mcpls', operation: 'get_hover'},
        isError: null,
    }, {
        id: 105,
        workflowRunId: 'workflow-run-1',
        runId: localRun.id,
        agentName: 'lsp-inspector',
        provider: 'codex',
        kind: 'tool_call_completed',
        toolId: 'mcpls-3',
        input: null,
        output: {hover: 'y'.repeat(24 * 1024)},
        metadata: {server: 'mcpls', operation: 'get_hover'},
        isError: false,
    }];
    const runner = new EvalDynamicWorkflowRunner(
        {
            runEval: async () => ({
                success: true,
                result: 'queued',
                runId: 1,
                continuationId: 'continuation-1',
            }),
        },
        {register: () => 'unused', consume: () => ({action: 'approved'})},
        {},
        {
            getResultEnvelope: async () => ({
                runId: 'workflow-run-1',
                status: 'completed',
                output: {created: true},
                error: null,
                recovery: null,
                runtimeMetadata: {
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    executionEpoch: 1,
                    createdAt: '2026-08-12T00:00:00.000Z',
                    startedAt: '2026-08-12T00:00:00.000Z',
                    finishedAt: '2026-08-12T00:00:01.000Z',
                    durationMs: 1_000,
                },
            }),
        },
        {
            getTrace: async () => ({run: {mode: 'direct'}}),
            toTraceToolCall: (call: unknown) => call,
        },
        {getOrCreateCanonical: async () => ({})},
        {provision: async () => ({}), state: () => null, release: async () => undefined},
        {
            provision: async (request: {userId: string}) => {
                gitlabLifecycle.push({action: 'provision', userId: request.userId});
                return {};
            },
            release: async (userId: string) => {
                gitlabLifecycle.push({action: 'release', userId});
            },
        },
        {
            list: async (request: {kind: string}) => {
                const events = actionEvents.filter(({kind}) => kind === request.kind);
                return {
                    events,
                    totalCount: events.length,
                    limit: 200,
                    offset: 0,
                    hasNextPage: false,
                };
            },
        },
        {
            find: async (options: {where: unknown}) => {
                if (!Array.isArray(options.where)) {
                    return (options.where as {workflowRunId?: string}).workflowRunId === 'workflow-run-1'
                        ? [localRun]
                        : [];
                }
                const selectors = options.where as Array<{id?: number; parentRunId?: number}>;
                return runs.filter((run) => selectors.some((selector) =>
                    selector.id === run.id || selector.parentRunId === run.parentRunId
                ));
            },
        },
        {
            find: async (options: {where: Array<{runId: number}>}) => {
                const ids = new Set(options.where.map(({runId}) => runId));
                return calls.filter(({runId}) => ids.has(runId));
            },
        },
        {find: async () => []},
        {
            createQueryBuilder: () => ({
                insert: () => ({
                    into: () => ({
                        values: () => ({
                            orIgnore: () => ({execute: async () => undefined}),
                        }),
                    }),
                }),
            }),
        },
    );

    const result = await runner.run({
        prompt: 'Run a Jira workflow.',
        provider: 'codex',
        runtimeMode: 'configured',
        credentialKind: 'openai_api_key',
        gitlab: {
            fixture: 'typescript-fulfillment-service',
            scenario: {projectPath: 'acme/external/processing-service'},
        },
    });

    assert.deepEqual(
        result.runTree.find(({agent}) => agent === 'jira-worker')?.toolCalls
            .map(({toolName}) => toolName),
        ['search_jira_issues'],
    );
    assert.deepEqual(gitlabLifecycle, [
        {action: 'provision', userId: result.userId},
        {action: 'release', userId: result.userId},
    ]);
    assert.deepEqual(result.agentMcpCalls.slice(0, 2).map(({operation, input, output}) => ({
        operation,
        input,
        output,
    })), [{
        operation: 'get_document_symbols',
        input: {file: 'src/application/reserve-inventory.ts'},
        output: {symbols: ['ReserveInventory']},
    }, {
        operation: 'get_references',
        input: {file: 'src/application/reserve-inventory.ts', symbol: 'ReserveInventory'},
        output: [{file: 'test/reserve-inventory.test.ts'}],
    }]);
    const bounded = result.agentMcpCalls[2];
    assert.equal(bounded?.operation, 'get_hover');
    assert.ok(Buffer.byteLength(JSON.stringify(bounded?.input), 'utf8') <= 8 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded?.output), 'utf8') <= 16 * 1024);
    assert.equal((bounded?.input as {truncated?: boolean} | undefined)?.truncated, true);
    assert.equal((bounded?.output as {truncated?: boolean} | undefined)?.truncated, true);
    assert.equal(result.agentMcpCallsTruncated, false);
});

void test('EvalDynamicWorkflowRunner returns failed child tool calls when authoring never launches', async () => {
    const assistantRun = {id: 1, parentRunId: null, agent: 'assistant', workflowRunId: null};
    const masterRun = {id: 2, parentRunId: 1, agent: 'workflow-master', workflowRunId: null};
    const calls = [{
        id: 10,
        runId: 1,
        agentName: 'assistant',
        toolName: 'delegate_run',
        params: {agent: 'workflow-master'},
        response: {success: false},
        status: 'failed',
        errorType: 'subagent_failed',
        durationMs: 1,
        createdAt: new Date(),
    }, {
        id: 11,
        runId: 2,
        agentName: 'workflow-master',
        toolName: 'search_workflow_capabilities',
        params: {query: 'jira'},
        response: {items: []},
        status: 'success',
        errorType: null,
        durationMs: 1,
        createdAt: new Date(),
    }, {
        id: 12,
        runId: 2,
        agentName: 'workflow-master',
        toolName: 'validate_dynamic_workflow',
        params: {definition: {name: 'broken'}},
        response: {
            valid: false,
            errors: ['Step "fetch" has an invalid capability reference.'],
            definition: {privateMarker: 'full-definition-must-not-reach-error'},
            outputSchema: {privateMarker: 'full-schema-must-not-reach-error'},
        },
        status: 'success',
        errorType: null,
        durationMs: 1,
        createdAt: new Date(),
    }];
    const runs = [assistantRun, masterRun];
    let released = false;
    const runner = new EvalDynamicWorkflowRunner(
        {
            runEval: async () => ({
                success: true,
                result: 'Workflow authoring failed: maximum tool iterations reached.',
                runId: 1,
                continuationId: 'continuation-1',
            }),
        },
        {register: () => 'unused', consume: () => ({action: 'approved'})},
        {},
        {},
        {
            getTrace: async () => ({run: {mode: 'agent'}}),
            toTraceToolCall: (call: unknown) => call,
        },
        {getOrCreateCanonical: async () => ({})},
        {
            provision: async () => ({}),
            state: () => ({jira: {queries: 2}}),
            release: async () => {
                released = true;
            },
        },
        {provision: async () => ({}), release: async () => undefined},
        {
            list: async () => ({
                events: [],
                totalCount: 0,
                limit: 200,
                offset: 0,
                hasNextPage: false,
            }),
        },
        {
            find: async (options: {where: unknown}) => {
                const selectors = options.where as Array<{id?: number; parentRunId?: number}>;
                return runs.filter((run) => selectors.some((selector) =>
                    selector.id === run.id || selector.parentRunId === run.parentRunId
                ));
            },
        },
        {
            find: async (options: {where: Array<{runId: number}>}) => {
                const ids = new Set(options.where.map(({runId}) => runId));
                return calls.filter(({runId}) => ids.has(runId));
            },
        },
        {find: async () => []},
        {
            createQueryBuilder: () => ({
                insert: () => ({
                    into: () => ({
                        values: () => ({
                            orIgnore: () => ({execute: async () => undefined}),
                        }),
                    }),
                }),
            }),
        },
    );

    const result = await runner.run({
        prompt: 'Create a Jira workflow.',
        provider: 'codex',
        runtimeMode: 'configured',
        credentialKind: 'openai_api_key',
    });

    assert.equal(result.kind, 'orchestration_failed');
    assert.equal(result.workflowRunId, null);
    const error = result.error ?? '';
    assert.match(error, /maximum tool iterations reached/u);
    const details = JSON.parse(error.slice(error.indexOf('{'))) as {
        relevantCalls: Array<{
            agent: string;
            toolName: string;
            response: string | null;
        }>;
        omittedRelevantCallCount: number;
    };
    const validationCall = details.relevantCalls.find(
        ({toolName}) => toolName === 'validate_dynamic_workflow',
    );
    assert.equal(validationCall?.agent, 'workflow-master');
    assert.match(validationCall?.response ?? '', /invalid capability reference/u);
    assert.doesNotMatch(error, /full-definition-must-not-reach-error/u);
    assert.doesNotMatch(error, /full-schema-must-not-reach-error/u);
    assert.equal(details.omittedRelevantCallCount, 0);
    assert.ok(error.length < 8_000);
    assert.deepEqual(
        result.runTree.find(({agent}) => agent === 'workflow-master')?.toolCalls
            .map(({toolName}) => toolName),
        ['search_workflow_capabilities', 'validate_dynamic_workflow'],
    );
    assert.equal(released, true);
});

void test('dynamic controls reuse the successful definition and bindings without authoring again', async () => {
    const events: string[] = [];
    const launchRequests: Array<{request: Record<string, unknown>; constraints: Record<string, unknown>}> = [];
    const mutableBusiness = {requests: [{method: 'POST', path: '/rest/api/2/issue'}], jiraIssues: [{key: 'EVAL-1'}]};
    const primary = {id: 1, parentRunId: null, agent: 'assistant', workflowRunId: null};
    const controlRun = {id: 2, parentRunId: null, agent: 'jira-worker', workflowRunId: 'control-run'};
    const originalCall = {
        runId: 1, toolName: 'run_workflow', status: 'success', errorType: null,
        params: {ref: {type: 'dynamic', id: 'immutable-definition'}, inputs: {message: 'original'},
            integrationConnections: {jira: 'same-connection'}},
        response: {runId: 'primary-run'},
    };
    const failedCall = {...originalCall, status: 'failure',
        params: {...originalCall.params, ref: {type: 'dynamic', id: 'wrong-definition'}}};
    const envelope = (runId: string) => ({runId, status: 'completed', output: {created: true}, error: null});
    const runner = new EvalDynamicWorkflowRunner(
        {runEval: async () => {
            events.push('author');
            return {success: true, result: 'launched', runId: 1, continuationId: 'continuation'};
        }},
        {register: () => 'same-approval-script', consume: () => ({action: 'approved'})},
        {},
        {
            getResultEnvelope: async (id: string) => envelope(id),
            launchDynamic: async (request: Record<string, unknown>, constraints: Record<string, unknown>) => {
                launchRequests.push({request, constraints});
                events.push('control');
                return {envelope: envelope('control-run')};
            },
        },
        {getTrace: async () => ({run: {mode: 'agent'}}), toTraceToolCall: (call: unknown) => call},
        {getOrCreateCanonical: async () => ({})},
        {
            provision: async () => events.push('provision'),
            resetFixture: () => {
                events.push('reset');
                mutableBusiness.requests.length = 0;
                mutableBusiness.jiraIssues.length = 0;
            },
            state: () => mutableBusiness,
            release: async () => events.push('release'),
        },
        {release: async () => undefined},
        {list: async () => ({events: [], hasNextPage: false})},
        {find: async (options: {where: unknown}) => {
            if (Array.isArray(options.where)) {
                return options.where.some((where: {id?: number}) => where.id === 1) ? [primary] : [];
            }
            return (options.where as {workflowRunId: string}).workflowRunId === 'control-run' ? [controlRun] : [];
        }},
        {find: async (options: {where: Array<{runId: number}>}) =>
            options.where.some(({runId}) => runId === 1) ? [originalCall, failedCall] : []},
        {find: async () => []},
        {createQueryBuilder: () => ({insert: () => ({into: () => ({values: () => ({
            orIgnore: () => ({execute: async () => undefined}),
        })})})})},
    );
    const abort = new AbortController();
    const response = await runner.run({
        prompt: 'Create the workflow once', provider: 'codex', runtimeMode: 'agent', credentialKind: 'openai_api_key',
        approvals: {default: 'approve'}, business: {jira: {project: 'EVAL'}},
        controls: [{id: 'alternate', inputs: {message: 'changed'}}],
    }, abort.signal);
    assert.deepEqual(events, ['provision', 'author', 'reset', 'control', 'release']);
    assert.equal(launchRequests.length, 1);
    const {request, constraints} = launchRequests[0]!;
    assert.equal(request.dynamicWorkflowDefinitionId, 'immutable-definition');
    assert.deepEqual(request.inputs, {message: 'changed'});
    assert.deepEqual(request.integrationConnections, {jira: 'same-connection'});
    assert.equal(request.userId, response.userId);
    assert.equal(request.teamId, 'eval');
    assert.equal((request.destination as {context: {threadId: string}}).context.threadId, 'same-approval-script');
    assert.equal(constraints.requiredModelProvider, 'openai');
    assert.equal(constraints.requiredRuntimeMode, 'agent');
    assert.equal(constraints.signal, abort.signal);
    assert.deepEqual(response.businessState, {requests: [{method: 'POST', path: '/rest/api/2/issue'}], jiraIssues: [{key: 'EVAL-1'}]});
    assert.equal(response.controls?.[0]?.runTree[0]?.runId, 2);
    assert.deepEqual(response.controls?.[0]?.businessState, {requests: [], jiraIssues: []});
});

void test('dynamic controls reject a catalog launch without inventing a definition or rerunning authoring', async () => {
    let launchCount = 0;
    const runner = new EvalDynamicWorkflowRunner(
        {runEval: async () => ({success: true, result: 'launched', runId: 1, continuationId: 'continuation'})},
        {}, {},
        {getResultEnvelope: async () => ({runId: 'primary', status: 'completed', output: {}, error: null}),
            launchDynamic: async () => {launchCount += 1;}},
        {getTrace: async () => ({run: {mode: 'agent'}}), toTraceToolCall: (call: unknown) => call},
        {getOrCreateCanonical: async () => ({})},
        {state: () => null, release: async () => undefined},
        {release: async () => undefined},
        {list: async () => ({events: [], hasNextPage: false})},
        {find: async (options: {where: unknown}) => Array.isArray(options.where)
            && options.where.some((where: {id?: number}) => where.id === 1)
            ? [{id: 1, parentRunId: null, agent: 'assistant'}] : []},
        {find: async () => [{runId: 1, toolName: 'run_workflow', status: 'success',
            params: {ref: {type: 'catalog', name: 'existing'}, inputs: {}}, response: {runId: 'primary'}}]},
        {find: async () => []},
        {createQueryBuilder: () => ({insert: () => ({into: () => ({values: () => ({
            orIgnore: () => ({execute: async () => undefined}),
        })})})})},
    );
    const response = await runner.run({prompt: 'launch', provider: 'codex', runtimeMode: 'configured',
        credentialKind: 'openai_api_key', controls: [{id: 'alternate'}]});
    assert.equal(launchCount, 0);
    assert.equal(response.controls?.[0]?.dynamicWorkflowDefinitionId, null);
    assert.match(response.controls?.[0]?.error ?? '', /successful dynamic run_workflow/u);
});
