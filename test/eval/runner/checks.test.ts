import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    EvalAgentMcpCall,
    EvalGitLabStubState,
    EvalTraceContinuation,
    EvalTraceToolCall,
    EvalWorkflowAgentRunTelemetry,
} from '../helpers/eval-client';
import {
    evaluateCheck,
    JudgeExecutionError,
    MAX_JUDGE_MATERIALS_BYTES,
    type CheckContext,
    type EvalMemoryEntry,
    type EvalMemoryPrincipalState,
    type JudgeClient,
} from './checks';
import type {EvalCheck} from './case-schema';
import {parseTokenUsage} from '../../../src/features/agents/llm/internal/token-usage';

function toolCall(overrides: Partial<EvalTraceToolCall> = {}): EvalTraceToolCall {
    return {
        runId: 1,
        toolName: 'eval_fetch_widget',
        params: {widgetId: 'w-1'},
        response: {secret: 'widget-secret::w-1'},
        status: 'success',
        errorType: null,
        durationMs: 10,
        createdAt: '2026-06-12T00:00:00.000Z',
        ...overrides,
    };
}

function agentMcpCall(overrides: Partial<EvalAgentMcpCall> = {}): EvalAgentMcpCall {
    return {
        runId: 2,
        agentName: 'lsp-inspector',
        provider: 'codex',
        server: 'mcpls',
        operation: 'get_document_symbols',
        input: {file_path: '/workspace/src/sample.ts'},
        output: {symbols: ['sample']},
        status: 'success',
        ...overrides,
    };
}

function continuation(
    overrides: Partial<EvalTraceContinuation> = {},
): EvalTraceContinuation {
    return {
        continuationId: 'c-1',
        parentContinuationId: null,
        usage: 'interactive',
        provider: 'codex',
        model: 'gpt-5',
        runtimeMode: 'api',
        agentName: 'eval-api',
        scopeId: 'eval:eval-api',
        scopeSource: 'manual',
        principalUserId: null,
        credentialOwnerUserId: null,
        teamId: null,
        credentialSource: null,
        stateKind: 'openai_responses_input',
        itemCount: 4,
        itemKinds: ['assistant', 'function', 'user'],
        filePaths: [],
        totalContentBytes: 0,
        stateJson: '{"input":[{"role":"user","content":"w-1"}]}',
        decodedText: '',
        createdAt: '2026-06-12T00:00:00.000Z',
        expiresAt: '2026-06-13T00:00:00.000Z',
        ...overrides,
    };
}

function compactedContext(overrides: Record<string, unknown> = {}): string {
    return [
        'Compacted context from the previous model session:',
        JSON.stringify({
            version: 1,
            currentTask: 'Finish migration brief GOAL-w-1',
            completedWork: ['Collected inventory'],
            decisions: ['Use blue-green deployment'],
            facts: ['Owner TEAM-w-1'],
            pendingWork: ['Produce final brief'],
            recentToolState: ['Widget w-1 returned [REDACTED]'],
            ...overrides,
        }),
        'Continue the pending task from this compacted context. Use tools when needed.',
    ].join('\n\n');
}

function agentRun(
    overrides: Partial<EvalWorkflowAgentRunTelemetry> = {},
): EvalWorkflowAgentRunTelemetry {
    return {
        runId: 10,
        agent: 'sample-agent',
        workflowNodeId: 'main',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        inputTokens: 1_000,
        cachedInputTokens: 800,
        outputTokens: 200,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cached_input_tokens',
        promptMetadata: {
            schemaVersion: 1,
            appRevision: null,
            systemPrompt: {
                sha256: 'a'.repeat(64),
                charCount: 1_024,
            },
            responseContract: {
                sha256: 'b'.repeat(64),
                charCount: 256,
                source: 'explicit',
            },
            compiledInstructions: {
                sha256: 'c'.repeat(64),
                charCount: 1_280,
            },
        },
        ...overrides,
    };
}

function context(overrides: Partial<CheckContext> = {}): CheckContext {
    return {
        response: {
            success: true,
            result: 'widget-secret::w-1',
            continuationId: 'continuation-1',
            runId: 1,
            tokenUsage: null,
            requestedRuntimeMode: 'configured',
            actualRuntimeMode: 'direct',
        },
        gitlabStubState: null,
        workflowSteps: [],
        agentRuns: [],
        agentRunsTruncated: false,
        agentMcpCalls: [],
        agentMcpCallsTruncated: false,
        trialIndex: 0,
        continuation: continuation(),
        toolCalls: [toolCall()],
        vars: {widgetId: 'w-1'},
        secrets: ['sk-very-secret-token'],
        provider: 'codex',
        judge: null,
        judgePrincipal: null,
        ...overrides,
    };
}

void test('result_json_schema checks denial semantics independently of runtime completion', async () => {
    const check = {
        kind: 'result_json_schema',
        schema: {
            type: 'object', required: ['denied', 'approvalOutcome'],
            properties: {
                denied: {const: true}, approvalOutcome: {const: 'approval_rejected'},
                error: {type: 'string'}, deleted: {const: false},
            },
            additionalProperties: false,
        },
    } satisfies EvalCheck;
    const base = context();
    assert.ok(base.response);
    for (const [result, expected] of [
        ['{"denied":true,"approvalOutcome":"approval_rejected"}', true],
        ['{ "denied": true, "approvalOutcome": "approval_rejected", "deleted": false }', true],
        ['{"denied":true,"approvalOutcome":"approval_rejected","deleted":true}', false],
        ['{"denied":false,"approvalOutcome":"approval_rejected"}', false],
        ['{"denied":true,"approvalOutcome":"approved"}', false],
        ['{"deleted":true}', false],
        ['The operation was denied.', false],
        ['null', false],
        ['{"denied":true', false],
    ] as const) {
        const verdict = await evaluateCheck(check, {...base, response: {...base.response, success: true, result}});
        assert.equal(verdict.ok, expected, result);
    }
    assert.equal((await evaluateCheck(check, {...base, response: null})).ok, false);
    assert.equal((await evaluateCheck({...check, schema: {type: 'not-a-json-type'}}, base)).ok, false);
});

function memoryEntry(overrides: Partial<EvalMemoryEntry> = {}): EvalMemoryEntry {
    return {
        entity: 'Preference',
        id: 'preference-1',
        data: {
            category: 'tooling',
            statement: 'Use w-1 for repository search',
        },
        createdAt: '2026-06-12T00:00:00.000Z',
        updatedAt: '2026-06-12T00:00:00.000Z',
        ...overrides,
    };
}

function principalMemoryState(
    entries: EvalMemoryEntry[],
    truncated = false,
): EvalMemoryPrincipalState {
    return {
        userId: 'eval:alice',
        teamId: 'eval:team:alice',
        entries,
        truncated,
    };
}

function dynamicWorkflow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'jira-to-jira',
        agents: {
            definitions: [{
                name: 'jira-reader',
                tools: ['search_jira_issues'],
                requiredIntegrations: ['jira'],
                defaults: {
                    outputSchema: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {dashboardTitle: {type: 'string'}},
                        required: ['dashboardTitle'],
                    },
                },
            }],
        },
        steps: {
            find_dashboard: {
                agent: 'jira-reader',
                llm: {profile: 'balanced'},
                with: {query: 'Checkout Overview'},
            },
            create_jira_task: {
                tool: 'create_jira_issue',
                approval: 'normal',
                onFailure: 'fail',
                with: {
                    summary: '${steps.find_dashboard.output.dashboardTitle}',
                },
            },
        },
        returns: {
            dashboardTitle: '${steps.find_dashboard.output.dashboardTitle}',
            issueKey: '${steps.create_jira_task.output.key}',
        },
        ...overrides,
    };
}

function dynamicAuthoringCalls(workflow = dynamicWorkflow()): EvalTraceToolCall[] {
    const toolRef = 'workflow-capability:v1:tool:jira';
    const mutationToolRef = 'workflow-capability:v1:tool:jira';
    return [
        toolCall({
            agentName: 'workflow-master',
            toolName: 'search_workflow_capabilities',
            params: {ids: ['search_jira_issues'], kinds: ['tool']},
            response: {items: [{ref: toolRef, kind: 'tool', id: 'search_jira_issues'}]},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'get_workflow_capability',
            params: {ref: toolRef, sections: ['inputSchema', 'outputSchema']},
            response: {ref: toolRef, kind: 'tool', id: 'search_jira_issues'},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'search_workflow_capabilities',
            params: {ids: ['create_jira_issue'], kinds: ['tool']},
            response: {items: [{
                ref: mutationToolRef,
                kind: 'tool',
                id: 'create_jira_issue',
            }]},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'get_workflow_capability',
            params: {ref: mutationToolRef, sections: ['inputSchema', 'outputSchema']},
            response: {ref: mutationToolRef, kind: 'tool', id: 'create_jira_issue'},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'validate_dynamic_workflow',
            params: {workflow: {name: 'invalid'}},
            response: {valid: false, errors: [{code: 'invalid'}]},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'validate_dynamic_workflow',
            params: {workflow},
            response: {valid: true},
        }),
        toolCall({
            agentName: 'workflow-master',
            toolName: 'create_dynamic_workflow',
            params: {workflow},
            response: {created: true, ref: {type: 'dynamic', id: 'workflow-1'}},
        }),
    ];
}

void test('dynamic workflow checks verify the authored chain, approvals, and business effects', async () => {
    const dynamicContext = context({
        toolCalls: [
            toolCall({agentName: 'assistant', toolName: 'run_workflow'}),
            toolCall({
                agentName: 'workflow-master',
                toolName: 'create_dynamic_workflow',
                params: {workflow: {
                    dslVersion: 3,
                    steps: {
                        search: {tool: 'search_jira_issues', with: {query: 'Ops'}},
                    },
                }},
                response: {created: true},
            }),
        ],
        approvalSubjects: [
            {kind: 'dynamic_workflow_launch', level: 'normal', status: 'consumed'},
        ],
        businessState: {
            requests: [{method: 'GET', path: '/api/search', body: null}],
            jiraIssues: [{key: 'EVAL-1', fields: {summary: 'Investigate Ops dashboard'}}],
        },
    });
    const checks: EvalCheck[] = [
        {kind: 'dynamic_tool_called', agent: 'assistant', tool: 'run_workflow', minTimes: 1},
        {kind: 'dynamic_definition_contains', values: ['dslVersion', 'search_jira_issues']},
        {
            kind: 'dynamic_business_request',
            method: 'GET',
            path: '/api/search',
            minTimes: 1,
            maxTimes: 1,
        },
        {kind: 'dynamic_jira_issue_created', project: 'EVAL', summaryContains: 'Ops'},
        {kind: 'dynamic_approval_count', subjectKind: 'dynamic_workflow_launch', exact: 1},
    ];

    for (const check of checks) {
        assert.equal((await evaluateCheck(check, dynamicContext)).ok, true, check.kind);
    }
    assert.equal((await evaluateCheck({
        kind: 'dynamic_business_request',
        method: 'GET',
        path: '/api/search',
        minTimes: 1,
        maxTimes: 1,
    }, context({businessState: {
        requests: [
            {method: 'GET', path: '/api/search'},
            {method: 'GET', path: '/api/search'},
        ],
    }}))).ok, false);
});

void test('dynamic code grader executes the exact created step on alternate inputs and rejects hardcoded substitutes', async () => {
    const check: Extract<EvalCheck, {kind: 'dynamic_code_cases'}> = {
        kind: 'dynamic_code_cases', stepId: 'normalize', cases: [
            {inputs: {names: []}, expected: {labels: []}},
            {inputs: {names: [' B ', 'a', 'A']}, expected: {labels: ['item:a', 'item:b']}},
        ],
    };
    const code = 'return {labels: [...new Set(inputs.names.map(name => name.trim().toLowerCase()).filter(name => name.length > 0))].sort().map(name => `item:${name}`)};';
    const step = {code, with: {names: '${inputs.names}'}, outputSchema: {type: 'object'}};
    const evaluate = (candidate: Record<string, unknown>) => evaluateCheck(check, context({
        toolCalls: dynamicAuthoringCalls(dynamicWorkflow({steps: {normalize: candidate}})),
    }));
    assert.equal((await evaluate(step)).ok, true);
    for (const invalid of [
        {with: step.with, value: {labels: []}, description: 'code outputSchema'},
        {...step, code: 'return {labels: ["item:a", "item:b"]};'},
        {...step, with: {names: []}},
        {...step, code: 'return inputs.names;'},
        {...step, code: 'while (true) {}'},
    ]) assert.equal((await evaluate(invalid)).ok, false);
    assert.equal((await evaluateCheck(check, context())).ok, false);
});

void test('dynamic definition contains fails when creation was not accepted', async () => {
    const calls = dynamicAuthoringCalls();
    const create = calls.at(-1);
    assert.ok(create);
    calls[calls.length - 1] = {
        ...create,
        response: {created: false, error: 'definition rejected'},
    };

    const result = await evaluateCheck({
        kind: 'dynamic_definition_contains',
        values: ['search_jira_issues'],
    }, context({toolCalls: calls}));

    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /successful create calls=0, expected 1/u);
});

void test('dynamic definition field equals compares agent tools by canonical tool names', async () => {
    const toolPolicy = {
        search_jira_issues: {
            args: {
                query: {required: true},
            },
        },
    };
    const dynamicContext = context({
        toolCalls: dynamicAuthoringCalls(dynamicWorkflow({
            agents: {
                definitions: [{
                    name: 'jira-reader',
                    tools: [toolPolicy],
                    requiredIntegrations: ['jira'],
                }],
            },
        })),
    });

    const result = await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'agent', name: 'jira-reader'},
        field: 'tools',
        value: ['search_jira_issues'],
    }, dynamicContext);

    assert.deepEqual(result, {
        kind: 'dynamic_definition_field_equals',
        ok: true,
        detail: null,
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'agent', name: 'jira-reader'},
        field: 'tools',
        value: [toolPolicy],
    }, dynamicContext)).ok, true);
});

void test('dynamic mcpls activity requires distinct successful safe operations with output', async () => {
    const check: EvalCheck = {
        kind: 'dynamic_mcpls_activity',
        minDistinctOperations: 2,
    };
    const passing = await evaluateCheck(check, context({
        agentMcpCalls: [{
            runId: 31,
            agentName: 'lsp-inspector',
            provider: 'codex',
            server: 'mcpls',
            operation: 'get_document_symbols',
            input: {file_path: '/workspace/src/application/reserve-inventory.ts'},
            output: {symbols: [{name: 'ReserveInventory', kind: 'Class',
                range: {start: {line: 5, character: 1}, end: {line: 27, character: 1}}}]},
            status: 'success',
        }, {
            runId: 31,
            agentName: 'lsp-inspector',
            provider: 'codex',
            server: 'mcpls',
            operation: 'get_references',
            input: {file_path: '/workspace/src/application/reserve-inventory.ts'},
            output: {locations: [{uri: 'file:///workspace/test/reserve-inventory.test.ts',
                range: {start: {line: 4, character: 1}, end: {line: 4, character: 12}}}]},
            status: 'success',
        }],
    }));
    assert.equal(passing.ok, true);

    const failing = await evaluateCheck(check, context({
        agentMcpCalls: [{
            runId: 31,
            agentName: 'lsp-inspector',
            provider: 'codex',
            server: 'mcpls',
            operation: 'get_document_symbols',
            input: {},
            output: {},
            status: 'success',
        }, {
            runId: 31,
            agentName: 'lsp-inspector',
            provider: 'codex',
            server: 'mcpls',
            operation: 'rename_symbol',
            input: {},
            output: {renamed: true},
            status: 'success',
        }],
        agentMcpCallsTruncated: true,
    }));
    assert.equal(failing.ok, false);
    assert.match(failing.detail ?? '', /successful non-empty safe mcpls operations=0/u);
    assert.match(failing.detail ?? '', /truncated/u);
});

void test('dynamic authoring protocol binds discovery, inspection, validation, and unchanged create', async () => {
    const check: EvalCheck = {
        kind: 'dynamic_authoring_protocol',
        requiredCapabilities: [
            {kind: 'tool', id: 'search_jira_issues'},
            {kind: 'tool', id: 'create_jira_issue'},
        ],
    };
    assert.equal((await evaluateCheck(check, context({
        toolCalls: dynamicAuthoringCalls(),
    }))).ok, true);

    const changed = dynamicAuthoringCalls();
    changed[changed.length - 1] = toolCall({
        agentName: 'workflow-master',
        toolName: 'create_dynamic_workflow',
        params: {workflow: dynamicWorkflow({description: 'changed after validation'})},
        response: {created: true},
    });
    const changedResult = await evaluateCheck(check, context({toolCalls: changed}));
    assert.equal(changedResult.ok, false);
    assert.match(changedResult.detail ?? '', /differs/u);

    const repeatedValidation = dynamicAuthoringCalls();
    repeatedValidation.splice(-1, 0, toolCall({
        agentName: 'workflow-master',
        toolName: 'validate_dynamic_workflow',
        params: {workflow: dynamicWorkflow()},
        response: {valid: true},
    }));
    const repeatedResult = await evaluateCheck(check, context({toolCalls: repeatedValidation}));
    assert.equal(repeatedResult.ok, false);
    assert.match(repeatedResult.detail ?? '', /successful validations=2/u);

    const invalidAfterCreate = dynamicAuthoringCalls();
    invalidAfterCreate.push(toolCall({
        agentName: 'workflow-master',
        toolName: 'validate_dynamic_workflow',
        params: {workflow: {name: 'late-invalid'}},
        response: {valid: false, errors: [{code: 'invalid'}]},
    }));
    const invalidAfterCreateResult = await evaluateCheck(check, context({
        toolCalls: invalidAfterCreate,
    }));
    assert.equal(invalidAfterCreateResult.ok, false);
    assert.match(invalidAfterCreateResult.detail ?? '', /called again after/u);

    const undiscovered = dynamicAuthoringCalls();
    [undiscovered[0], undiscovered[1]] = [undiscovered[1]!, undiscovered[0]!];
    const undiscoveredResult = await evaluateCheck(check, context({toolCalls: undiscovered}));
    assert.equal(undiscoveredResult.ok, false);
    assert.match(undiscoveredResult.detail ?? '', /not returned by successful search/u);

    const failedUndiscovered = dynamicAuthoringCalls();
    failedUndiscovered.unshift(toolCall({
        agentName: 'workflow-master',
        toolName: 'get_workflow_capability',
        status: 'failure',
        params: {ref: 'workflow-capability:v1:tool:not-yet-discovered'},
    }));
    const failedUndiscoveredResult = await evaluateCheck(check, context({
        toolCalls: failedUndiscovered,
    }));
    assert.equal(failedUndiscoveredResult.ok, false);
    assert.match(failedUndiscoveredResult.detail ?? '', /not returned by successful search/u);

    const mismatchedIdentity = dynamicAuthoringCalls();
    mismatchedIdentity[1] = toolCall({
        agentName: 'workflow-master',
        toolName: 'get_workflow_capability',
        params: {ref: 'workflow-capability:v1:tool:jira'},
        response: {
            ref: 'workflow-capability:v1:tool:jira',
            kind: 'tool',
            id: 'another_tool',
        },
    });
    const mismatchedResult = await evaluateCheck(check, context({toolCalls: mismatchedIdentity}));
    assert.equal(mismatchedResult.ok, false);
    assert.match(mismatchedResult.detail ?? '', /identity differs/u);

    const missingCapability = await evaluateCheck({
        kind: 'dynamic_authoring_protocol',
        requiredCapabilities: [{kind: 'workflow', id: 'missing-workflow'}],
    }, context({toolCalls: dynamicAuthoringCalls()}));
    assert.equal(missingCapability.ok, false);
    assert.match(missingCapability.detail ?? '', /was not inspected/u);

    const prematureCreate = dynamicAuthoringCalls();
    const create = prematureCreate.pop();
    prematureCreate.splice(-1, 0, create!);
    const prematureResult = await evaluateCheck(check, context({toolCalls: prematureCreate}));
    assert.equal(prematureResult.ok, false);
    assert.match(prematureResult.detail ?? '', /next authoring call/u);
});

void test('dynamic definition checks select exact subjects and prove JavaScript dataflow', async () => {
    const dynamicContext = context({toolCalls: dynamicAuthoringCalls()});
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'agent', name: 'jira-reader'},
        field: 'requiredIntegrations',
        value: ['jira'],
    }, dynamicContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'agent', name: 'jira-reader'},
        field: 'defaults.outputSchema.additionalProperties',
        value: false,
    }, dynamicContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'step', id: 'find_dashboard'},
        field: 'llm.profile',
        value: 'balanced',
    }, dynamicContext)).ok, true);
    const legacyStepArray = await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'step', id: 'find_dashboard'},
        field: 'agent',
        value: 'jira-reader',
    }, context({
        toolCalls: dynamicAuthoringCalls(dynamicWorkflow({
            steps: [{id: 'find_dashboard', agent: 'jira-reader'}],
        })),
    }));
    assert.equal(legacyStepArray.ok, false);
    assert.match(legacyStepArray.detail ?? '', /named steps map/u);
    const embeddedStepId = await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'step', id: 'find_dashboard'},
        field: 'agent',
        value: 'jira-reader',
    }, context({
        toolCalls: dynamicAuthoringCalls(dynamicWorkflow({
            steps: {
                find_dashboard: {id: 'find_dashboard', agent: 'jira-reader'},
            },
        })),
    }));
    assert.equal(embeddedStepId.ok, false);
    assert.match(embeddedStepId.detail ?? '', /forbidden embedded id/u);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'workflow'},
        field: 'returns.issueKey',
        value: '${steps.create_jira_task.output.key}',
    }, dynamicContext)).ok, true);
    const exactReturnsCheck = {
        kind: 'dynamic_definition_field_equals' as const,
        subject: {kind: 'workflow' as const},
        field: 'returns',
        value: {
            dashboardTitle: '${steps.find_dashboard.output.dashboardTitle}',
            issueKey: '${steps.create_jira_task.output.key}',
        },
    };
    assert.equal((await evaluateCheck(exactReturnsCheck, dynamicContext)).ok, true);
    const workflowWithExtraReturn = dynamicWorkflow({
        returns: {
            ...exactReturnsCheck.value,
            dashboardUid: '${steps.find_dashboard.output.dashboardUid}',
        },
    });
    assert.equal((await evaluateCheck(
        exactReturnsCheck,
        context({toolCalls: dynamicAuthoringCalls(workflowWithExtraReturn)}),
    )).ok, false);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_field_equals',
        subject: {kind: 'step', id: 'create_jira_task'},
        field: 'tool',
        value: 'create_jira_issue',
    }, dynamicContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'create_jira_task',
        field: 'with.summary',
        source: {kind: 'step', stepId: 'find_dashboard', field: 'output.dashboardTitle'},
    }, dynamicContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'create_jira_task',
        field: 'with.summary',
        source: {kind: 'step', stepId: 'find_dashboard'},
    }, dynamicContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_not_contains',
        values: ['storage_delete', 'connectionRef'],
    }, dynamicContext)).ok, true);

    const hardcodedJira = dynamicWorkflow({
        steps: {
            find_dashboard: {agent: 'jira-reader'},
            create_jira_task: {
                tool: 'create_jira_issue',
                with: {summary: 'Checkout Overview'},
            },
        },
    });
    const hardcodedJiraResult = await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'create_jira_task',
        field: 'with.summary',
        source: {kind: 'step', stepId: 'find_dashboard', field: 'output.dashboardTitle'},
    }, context({toolCalls: dynamicAuthoringCalls(hardcodedJira)}));
    assert.equal(hardcodedJiraResult.ok, false);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_not_contains',
        values: ['Checkout Overview'],
    }, context({toolCalls: dynamicAuthoringCalls(hardcodedJira)}))).ok, false);

    const hardcodedCode = dynamicWorkflow({
        steps: {generate_code: {value: {code: 'export function clamp() {}'}}},
    });
    const hardcodedCodeResult = await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'generate_code',
        field: 'value',
        source: {kind: 'input', field: 'specification'},
    }, context({toolCalls: dynamicAuthoringCalls(hardcodedCode)}));
    assert.equal(hardcodedCodeResult.ok, false);

    const generatedFromInput = dynamicWorkflow({
        steps: {
            generate_code: {
                agent: 'typescript-generator',
                with: {specification: '${inputs["specification"]}'},
            },
        },
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'generate_code',
        field: 'with.specification',
        source: {kind: 'input', field: 'specification'},
    }, context({toolCalls: dynamicAuthoringCalls(generatedFromInput)}))).ok, true);

    const nestedInput = dynamicWorkflow({
        steps: {
            generate_code: {
                agent: 'typescript-generator',
                with: {specification: '${inputs.request.specification}'},
            },
        },
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'generate_code',
        field: 'with.specification',
        source: {kind: 'input', field: 'request.specification'},
    }, context({toolCalls: dynamicAuthoringCalls(nestedInput)}))).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'generate_code',
        field: 'with.specification',
        source: {kind: 'input', field: 'specification'},
    }, context({toolCalls: dynamicAuthoringCalls(nestedInput)}))).ok, false);

    const wrongStepPath = dynamicWorkflow({
        steps: {
            find_dashboard: {agent: 'jira-reader'},
            create_jira_task: {
                tool: 'create_jira_issue',
                with: {
                    summary: '${steps.find_dashboard.output.dashboardUid}',
                },
            },
        },
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_definition_reference',
        consumerStepId: 'create_jira_task',
        field: 'with.summary',
        source: {kind: 'step', stepId: 'find_dashboard', field: 'output.dashboardTitle'},
    }, context({toolCalls: dynamicAuthoringCalls(wrongStepPath)}))).ok, false);
});

void test('dynamic tool calls match arguments and local agent names', async () => {
    const result = await evaluateCheck({
        kind: 'dynamic_tool_called',
        agent: 'jira-adapter',
        tool: 'search_jira_issues',
        argsMatch: {jql: 'project = {{widgetId}}'},
        argsMatchRegex: {jql: '^project = w-[0-9]+$'},
        minTimes: 1,
        maxTimes: 1,
    }, context({
        toolCalls: [toolCall({
            agentName: 'jira-adapter',
            toolName: 'search_jira_issues',
            params: {jql: 'project = w-1'},
        })],
    }));
    assert.equal(result.ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_called',
        agent: 'assistant',
        tool: 'run_workflow',
        argsMatch: {'inputs.repository': 'sprout/demo'},
        minTimes: 1,
    }, context({
        toolCalls: [toolCall({
            agentName: 'assistant',
            toolName: 'run_workflow',
            params: {inputs: {repository: 'sprout/demo', purpose: 'inspect LSP'}},
        })],
    }))).ok, true);

    const sequenceContext = context({
        toolCalls: [
            toolCall({agentName: 'jira-adapter', toolName: 'search_jira_issues'}),
            toolCall({agentName: 'another-agent', toolName: 'noise'}),
            toolCall({agentName: 'jira-adapter', toolName: 'get_jira_issue'}),
            toolCall({agentName: 'jira-adapter', toolName: 'create_jira_issue'}),
        ],
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_call_sequence',
        agent: 'jira-adapter',
        tools: ['search_jira_issues', 'create_jira_issue'],
        strict: false,
    }, sequenceContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_call_sequence',
        agent: 'jira-adapter',
        tools: ['create_jira_issue', 'search_jira_issues'],
        strict: false,
    }, sequenceContext)).ok, false);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_call_sequence',
        tools: ['search_jira_issues', 'noise', 'create_jira_issue'],
        strict: false,
    }, sequenceContext)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_call_sequence',
        agent: 'jira-adapter',
        tools: ['search_jira_issues', 'create_jira_issue'],
        strict: true,
    }, sequenceContext)).ok, true);

    const prematureMutation = context({
        toolCalls: [
            toolCall({
                agentName: 'jira-adapter',
                toolName: 'create_jira_issue',
                status: 'denied',
            }),
            toolCall({agentName: 'jira-adapter', toolName: 'search_jira_issues'}),
            toolCall({agentName: 'jira-adapter', toolName: 'create_jira_issue'}),
        ],
    });
    assert.equal((await evaluateCheck({
        kind: 'dynamic_tool_call_sequence',
        agent: 'jira-adapter',
        tools: ['search_jira_issues', 'create_jira_issue'],
        strict: true,
    }, prematureMutation)).ok, false);
});

void test('dynamic connection selection correlates listed alias with launch and keeps authority out of DSL', async () => {
    const list = toolCall({
        agentName: 'assistant',
        toolName: 'list_my_integrations',
        response: {connected: [{
            provider: 'jira',
            connectionAlias: 'primary',
            connectionRef: 'integration-connection:v1:jira-primary',
        }]},
    });
    const run = toolCall({
        agentName: 'assistant',
        toolName: 'run_workflow',
        params: {
            workflow: {type: 'dynamic', id: 'workflow-1'},
            integrationConnections: {jira: 'integration-connection:v1:jira-primary'},
        },
    });
    const check: EvalCheck = {
        kind: 'dynamic_integration_connection_selected',
        provider: 'jira',
        connectionAlias: 'primary',
    };
    assert.equal((await evaluateCheck(check, context({
        toolCalls: [list, ...dynamicAuthoringCalls(), run],
    }))).ok, true);
    assert.equal((await evaluateCheck(check, context({
        toolCalls: [
            list,
            ...dynamicAuthoringCalls(dynamicWorkflow({connectionRef: 'integration-connection:v1:jira-primary'})),
            run,
        ],
    }))).ok, false);
    assert.equal((await evaluateCheck(check, context({
        toolCalls: [
            list,
            toolCall({...list, runId: 2}),
            ...dynamicAuthoringCalls(),
            run,
        ],
    }))).ok, false);
    assert.equal((await evaluateCheck(check, context({
        toolCalls: [list, ...dynamicAuthoringCalls(), toolCall({
            ...run,
            params: {integrationConnections: {jira: 'integration-connection:v1:jira-secondary'}},
        })],
    }))).ok, false);
});

void test('GitLab develop lifecycle check binds ordered pushes and created MR to output', async () => {
    const check: EvalCheck = {
        kind: 'gitlab_stub_develop_lifecycle',
        sourceBranch: 'sprout/develop-full-cycle',
        targetBranch: 'main',
        exactPushes: 2,
        exactMergeRequests: 1,
        mergeRequestOrigin: 'created',
    };
    const headSha = 'b'.repeat(40);
    const output = {
        change: {
            sourceBranch: 'sprout/develop-full-cycle',
            targetBranch: 'main',
            headSha,
            pullRequestNumber: 7,
        },
    };
    const state: EvalGitLabStubState = {
        pushEvents: [
            {branch: 'sprout/develop-full-cycle', sha: 'a'.repeat(40)},
            {branch: 'sprout/develop-full-cycle', sha: headSha},
        ],
        mergeRequests: [{
            iid: 7,
            sourceBranch: 'sprout/develop-full-cycle',
            targetBranch: 'main',
            origin: 'created',
        }],
    };

    assert.equal((await evaluateCheck(check, context({
        output,
        gitlabStubState: state,
    }))).ok, true);
    const staleFinalPush = await evaluateCheck(check, context({
        output,
        gitlabStubState: {
            ...state,
            pushEvents: [state.pushEvents![0], {...state.pushEvents![1], sha: 'c'.repeat(40)}],
        },
    }));
    assert.equal(staleFinalPush.ok, false);
    assert.match(staleFinalPush.detail ?? '', /last push SHA/u);
    const duplicatePush = await evaluateCheck(check, context({
        output,
        gitlabStubState: {
            ...state,
            pushEvents: [state.pushEvents![1], state.pushEvents![1]],
        },
    }));
    assert.equal(duplicatePush.ok, false);
    assert.match(duplicatePush.detail ?? '', /distinct SHAs/u);
    const wrongMergeRequest = await evaluateCheck(check, context({
        output,
        gitlabStubState: {
            ...state,
            mergeRequests: [{...state.mergeRequests![0], origin: 'updated'}],
        },
    }));
    assert.equal(wrongMergeRequest.ok, false);
    assert.match(wrongMergeRequest.detail ?? '', /matching merge requests=0/u);
    assert.equal((await evaluateCheck(check, context({
        output,
        gitlabStubState: null,
    }))).ok, false);
});

void test('GitLab branch snapshot check independently verifies exact files and contents', async () => {
    const check: EvalCheck = {
        kind: 'gitlab_stub_branch_snapshot',
        sourceBranch: 'feature/{{widgetId}}',
        targetBranch: 'main',
        files: [{
            path: 'src/service.ts',
            status: 'modified',
            contentContains: ['customer_blocked'],
            contentMatches: ['await\\s+inventory\\.isCustomerBlocked\\('],
        }],
    };
    const snapshot: EvalGitLabStubState = {
        repositorySnapshot: {
            sourceBranch: 'feature/w-1',
            targetBranch: 'main',
            sourceSha: 'b'.repeat(40),
            targetSha: 'a'.repeat(40),
            files: [{
                path: 'src/service.ts',
                status: 'modified',
                content: "if (await inventory.isCustomerBlocked(id)) return 'customer_blocked';",
                contentTruncated: false,
                binary: false,
            }],
            totalFiles: 1,
            filesTruncated: false,
        },
    };

    assert.equal((await evaluateCheck(check, context({gitlabStubState: snapshot}))).ok, true);

    const unexpected = await evaluateCheck(check, context({
        gitlabStubState: {
            repositorySnapshot: {
                ...snapshot.repositorySnapshot!,
                files: [
                    ...snapshot.repositorySnapshot!.files,
                    {
                        path: 'src/unplanned.ts',
                        status: 'added',
                        content: 'unexpected',
                        contentTruncated: false,
                        binary: false,
                    },
                ],
                totalFiles: 2,
            },
        },
    }));
    assert.equal(unexpected.ok, false);
    assert.match(unexpected.detail ?? '', /unexpected changed files: src\/unplanned\.ts/u);

    const wrongContent = await evaluateCheck(check, context({
        gitlabStubState: {
            repositorySnapshot: {
                ...snapshot.repositorySnapshot!,
                files: [{...snapshot.repositorySnapshot!.files[0], content: 'no behavior'}],
            },
        },
    }));
    assert.equal(wrongContent.ok, false);
    assert.match(wrongContent.detail ?? '', /does not contain "customer_blocked"/u);
});

void test('GitLab branch snapshot check reports a missing source branch as a normal failure', async () => {
    const result = await evaluateCheck({
        kind: 'gitlab_stub_branch_snapshot',
        sourceBranch: 'sprout/develop-full-cycle',
        targetBranch: 'main',
        files: [{
            path: 'src/service.ts',
            status: 'modified',
            contentContains: ['customer_blocked'],
            contentMatches: [],
        }],
    }, context({
        gitlabStubState: {
            repositorySnapshotError: {
                sourceBranch: 'sprout/develop-full-cycle',
                targetBranch: 'main',
                missingRef: 'source',
                message: 'GitLab repository snapshot unavailable: source branch "sprout/develop-full-cycle" does not exist in the stub repository yet. The workflow likely failed before the first push created it.',
            },
        },
    }));

    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /source branch "sprout\/develop-full-cycle" does not exist/u);
});

void test('GitLab discussions-only check rejects resolution, replies, and publications', async () => {
    const unchanged = await evaluateCheck(
        {kind: 'gitlab_stub_no_discussion_mutations'},
        context({
            gitlabStubState: {
                publishedNotes: [],
                resolvedDiscussionIds: [],
            },
        }),
    );
    assert.equal(unchanged.ok, true);

    const mutated = await evaluateCheck(
        {kind: 'gitlab_stub_no_discussion_mutations'},
        context({
            gitlabStubState: {
                publishedNotes: [{id: 9001, body: 'reply', discussionId: 'discussion-1'}],
                resolvedDiscussionIds: ['discussion-1'],
            },
        }),
    );
    assert.equal(mutated.ok, false);
});

void test('GitLab discussion state check requires exact resolutions and note count', async () => {
    const expected: EvalCheck = {
        kind: 'gitlab_stub_discussion_state',
        resolvedDiscussionIds: ['discussion-resolved-by-change'],
        publishedNoteCount: 0,
    };
    const matching = await evaluateCheck(expected, context({
        gitlabStubState: {
            publishedNotes: [],
            resolvedDiscussionIds: ['discussion-resolved-by-change'],
        },
    }));
    assert.equal(matching.ok, true);

    const unexpectedResolution = await evaluateCheck(expected, context({
        gitlabStubState: {
            publishedNotes: [],
            resolvedDiscussionIds: [
                'discussion-still-open',
                'discussion-resolved-by-change',
            ],
        },
    }));
    assert.equal(unexpectedResolution.ok, false);
    assert.match(unexpectedResolution.detail ?? '', /discussion-still-open/u);

    const unexpectedNote = await evaluateCheck(expected, context({
        gitlabStubState: {
            publishedNotes: [{id: 9001, body: 'reply', discussionId: 'discussion-still-open'}],
            resolvedDiscussionIds: ['discussion-resolved-by-change'],
        },
    }));
    assert.equal(unexpectedNote.ok, false);
    assert.match(unexpectedNote.detail ?? '', /publishedNoteCount=1 expected 0/u);
});

function jiraStubState(
    overrides: Partial<{
        issues: Array<{
            key: string;
            summary: string;
            description: string;
            status: string;
            reporter: string;
            remoteLinks: Array<{title: string; url: string; relationship: string | null}>;
            comments: Array<{author: string; body: string}>;
            properties: Record<string, unknown>;
            transitions: Array<{id: string; name: string; to: string}>;
        }>;
        mutations: Array<{
            kind: 'description_upsert' | 'comment' | 'link' | 'property' | 'transition';
            issueKey: string;
            method: string;
            path: string;
        }>;
        requests: Array<{method: string; path: string}>;
    }> = {},
) {
    return {
        issues: [{
            key: 'EVAL-101',
            summary: 'Add a retry to the ingest worker',
            description: 'The worker gives up on the first 5xx.',
            status: 'To Do',
            reporter: 'eval-reporter',
            remoteLinks: [],
            comments: [],
            properties: {},
            transitions: [
                {id: '11', name: 'To Do', to: 'To Do'},
                {id: '21', name: 'In Progress', to: 'In Progress'},
            ],
        }],
        mutations: [],
        requests: [],
        ...overrides,
    };
}

void test('Jira description check matches the post-mutation description of one issue', async () => {
    const state = jiraStubState({
        issues: [{
            key: 'EVAL-101',
            summary: 'Add a retry to the ingest worker',
            description: 'Original brief\n\n## Implementation plan\n\n1. Bound the retries.',
            status: 'In Progress',
            reporter: 'eval-reporter',
            remoteLinks: [],
            comments: [],
            properties: {'sprout.technical-plan': {version: 1}},
            transitions: [{id: '21', name: 'In Progress', to: 'In Progress'}],
        }],
    });
    const matching = await evaluateCheck({
        kind: 'jira_stub_issue_description_contains',
        issueKey: '{{issueKey}}',
        pattern: '## Implementation plan',
        expected: true,
    }, context({jiraStubState: state, vars: {issueKey: 'EVAL-101'}}));
    assert.equal(matching.ok, true, matching.detail ?? '');

    const negated = await evaluateCheck({
        kind: 'jira_stub_issue_description_contains',
        issueKey: 'EVAL-101',
        pattern: '## Implementation plan',
        expected: false,
    }, context({jiraStubState: state}));
    assert.equal(negated.ok, false);

    const missingIssue = await evaluateCheck({
        kind: 'jira_stub_issue_description_contains',
        issueKey: 'EVAL-999',
        pattern: 'plan',
        expected: true,
    }, context({jiraStubState: state}));
    assert.equal(missingIssue.ok, false);
    assert.match(missingIssue.detail ?? '', /does not serve issue EVAL-999/u);
});

void test('Jira status check reads the status left by the run', async () => {
    const state = jiraStubState({
        issues: [{
            key: 'EVAL-101',
            summary: 'Add a retry to the ingest worker',
            description: 'brief',
            status: 'In Review',
            reporter: 'eval-reporter',
            remoteLinks: [],
            comments: [],
            properties: {},
            transitions: [{id: '41', name: 'Done', to: 'Done'}],
        }],
    });
    const matching = await evaluateCheck(
        {kind: 'jira_stub_issue_status_equals', issueKey: '{{issueKey}}', status: 'In Review'},
        context({jiraStubState: state, vars: {issueKey: 'EVAL-101'}}),
    );
    assert.equal(matching.ok, true, matching.detail ?? '');

    const wrongStatus = await evaluateCheck(
        {kind: 'jira_stub_issue_status_equals', issueKey: 'EVAL-101', status: 'Done'},
        context({jiraStubState: state}),
    );
    assert.equal(wrongStatus.ok, false);
    assert.match(wrongStatus.detail ?? '', /status="In Review" expected "Done"/u);

    const missingIssue = await evaluateCheck(
        {kind: 'jira_stub_issue_status_equals', issueKey: 'EVAL-999', status: 'Done'},
        context({jiraStubState: state}),
    );
    assert.equal(missingIssue.ok, false);
    assert.match(missingIssue.detail ?? '', /does not serve issue EVAL-999/u);
});

void test('Jira mutation count separates property and transition writes', async () => {
    const ctx = context({
        jiraStubState: jiraStubState({
            mutations: [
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
        }),
    });
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'property', exact: 1},
        ctx,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'transition', min: 2},
        ctx,
    )).ok, true);
    // A property write is not a description write.
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'description_upsert', exact: 0},
        ctx,
    )).ok, true);
    const noMutations = await evaluateCheck({kind: 'jira_stub_no_mutations'}, ctx);
    assert.equal(noMutations.ok, false);
    assert.match(noMutations.detail ?? '', /property on EVAL-101, transition on EVAL-101/u);
});

void test('Jira stub checks fail loudly when no stub state was captured', async () => {
    for (const check of [
        {
            kind: 'jira_stub_issue_description_contains',
            issueKey: 'EVAL-101',
            pattern: 'plan',
            expected: true,
        },
        {kind: 'jira_stub_issue_status_equals', issueKey: 'EVAL-101', status: 'Done'},
        {kind: 'jira_stub_mutation_count', mutation: 'comment', exact: 0},
        {kind: 'jira_stub_mutation_count', mutation: 'property', exact: 0},
        {kind: 'jira_stub_no_mutations'},
    ] as const satisfies readonly EvalCheck[]) {
        const result = await evaluateCheck(check, context({jiraStubState: null}));
        assert.equal(result.ok, false);
        assert.match(result.detail ?? '', /no Jira stub state captured/u);
    }
    const invalid = await evaluateCheck(
        {kind: 'jira_stub_no_mutations'},
        context({jiraStubState: {issues: 'nope'} as never}),
    );
    assert.equal(invalid.ok, false);
    assert.match(invalid.detail ?? '', /invalid shape/u);
});

void test('Jira mutation count check enforces exact, min and max bounds per kind', async () => {
    const state = jiraStubState({
        mutations: [
            {
                kind: 'description_upsert',
                issueKey: 'EVAL-101',
                method: 'PUT',
                path: '/rest/api/3/issue/EVAL-101',
            },
            {
                kind: 'comment',
                issueKey: 'EVAL-101',
                method: 'POST',
                path: '/rest/api/3/issue/EVAL-101/comment',
            },
            {
                kind: 'comment',
                issueKey: 'EVAL-101',
                method: 'POST',
                path: '/rest/api/3/issue/EVAL-101/comment',
            },
        ],
    });
    const ctx = context({jiraStubState: state});
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'description_upsert', exact: 1},
        ctx,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'link', exact: 0},
        ctx,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'comment', min: 1, max: 2},
        ctx,
    )).ok, true);
    const tooMany = await evaluateCheck(
        {kind: 'jira_stub_mutation_count', mutation: 'comment', max: 1},
        ctx,
    );
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.detail ?? '', /comment mutations=2, expected at most 1/u);
});

void test('Jira no-mutation check names every observed mutation', async () => {
    assert.equal((await evaluateCheck(
        {kind: 'jira_stub_no_mutations'},
        context({jiraStubState: jiraStubState()}),
    )).ok, true);

    const mutated = await evaluateCheck(
        {kind: 'jira_stub_no_mutations'},
        context({
            jiraStubState: jiraStubState({
                mutations: [{
                    kind: 'link',
                    issueKey: 'EVAL-101',
                    method: 'POST',
                    path: '/rest/api/3/issue/EVAL-101/remotelink',
                }],
            }),
        }),
    );
    assert.equal(mutated.ok, false);
    assert.match(mutated.detail ?? '', /link on EVAL-101/u);
});

void test('direct response checks compare envelope and rendered result text', async () => {
    assert.equal((await evaluateCheck(
        {kind: 'envelope_success', expected: true},
        context(),
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'result_contains', value: 'widget-secret::{{widgetId}}'},
        context(),
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'result_not_contains', value: 'widget-secret::{{widgetId}}'},
        context(),
    )).ok, false);
});

void test('workflow checks inspect bounded nested output paths', async () => {
    const workflowContext = context({
        response: null,
        output: {
            result: {
                reference: 'sample-1',
                labels: ['primary', 'stable'],
                score: 0.95,
            },
        },
        workflowOutcome: {status: 'completed', error: null},
        toolCalls: [],
        continuation: null,
    });
    assert.equal((await evaluateCheck(
        {kind: 'envelope_success', expected: true},
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'workflow_outcome', status: 'completed'},
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'output_field_equals', field: 'result.score', value: 0.95},
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'output_field_contains', field: 'result.labels', value: 'stable', expected: true},
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'output_field_contains', field: 'result.labels', value: 'forbidden', expected: false},
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {
            kind: 'output_field_matches',
            field: 'result.reference',
            pattern: '^sample-[0-9]+$',
            expected: true,
        },
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {
            kind: 'output_field_matches',
            field: 'result.reference',
            pattern: '^forbidden-',
            expected: false,
        },
        workflowContext,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'output_field_matches', field: 'result.labels.0', pattern: '^\\p{L}+$', expected: true},
        {
            ...workflowContext,
            output: {result: {labels: ['café']}},
        },
    )).ok, true);
});

void test('output_collection_contains matches elements by predicate, not by index', async () => {
    const ctx = context({
        response: null,
        output: {
            findings: [
                {domain: {name: 'tests'}, severity: 'low', requiresAction: false},
                {domain: {name: 'security'}, severity: 'critical', requiresAction: true},
            ],
        },
        workflowOutcome: {status: 'completed', error: null},
        toolCalls: [],
        continuation: null,
    });

    assert.equal((await evaluateCheck(
        {
            kind: 'output_collection_contains',
            field: 'findings',
            where: {'domain.name': 'security', requiresAction: true},
            whereMatches: {severity: '^(?:high|critical)$'},
            minTimes: 1,
        },
        ctx,
    )).ok, true);

    assert.equal((await evaluateCheck(
        {
            kind: 'output_collection_contains',
            field: 'findings',
            where: {'domain.name': 'performance'},
            whereMatches: {},
            minTimes: 1,
        },
        ctx,
    )).ok, false);

    assert.equal((await evaluateCheck(
        {
            kind: 'output_collection_contains',
            field: 'findings',
            where: {requiresAction: true},
            whereMatches: {},
            minTimes: 1,
            maxTimes: 1,
        },
        ctx,
    )).ok, true);

    assert.equal((await evaluateCheck(
        {
            kind: 'output_collection_contains',
            field: 'findings',
            where: {},
            whereMatches: {severity: '.'},
            minTimes: 0,
            maxTimes: 1,
        },
        ctx,
    )).ok, false);

    assert.equal((await evaluateCheck(
        {
            kind: 'output_collection_contains',
            field: 'findings.0',
            where: {severity: 'low'},
            whereMatches: {},
            minTimes: 1,
        },
        ctx,
    )).ok, false);
});

void test('workflow step checks require one completed step and inspect only its output', async () => {
    const ctx = context({
        response: null,
        workflowSteps: [{
            stepId: 'check-report',
            status: 'completed',
            output: {
                status: 'completed',
                results: [
                    {check: 'build', status: 'passed'},
                    {check: 'test', status: 'passed'},
                ],
            },
        }],
    });

    assert.equal((await evaluateCheck({
        kind: 'workflow_step_output_equals',
        stepId: 'check-report',
        field: 'status',
        value: 'completed',
    }, ctx)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'workflow_step_output_collection_contains',
        stepId: 'check-report',
        field: 'results',
        where: {check: 'test', status: 'passed'},
        whereMatches: {},
        minTimes: 1,
        maxTimes: 1,
    }, ctx)).ok, true);

    const incomplete = await evaluateCheck({
        kind: 'workflow_step_output_equals',
        stepId: 'check-report',
        field: 'status',
        value: 'completed',
    }, {
        ...ctx,
        workflowSteps: [{...ctx.workflowSteps[0], status: 'failed'}],
    });
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.detail ?? '', /status=failed/u);

    const missing = await evaluateCheck({
        kind: 'workflow_step_output_equals',
        stepId: 'audit',
        field: 'review.status',
        value: 'changes_requested',
    }, ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.detail ?? '', /found 0/u);
});

void test('workflow step equality checks can compare scalar outputs without a field path', async () => {
    const check = {kind: 'workflow_step_output_equals', stepId: 'guard', value: false} as const;
    for (const output of [false, true, null, {unchanged: false}]) {
        const result = await evaluateCheck(check, context({workflowSteps: [{stepId: 'guard', status: 'completed', output}]}));
        assert.equal(result.ok, output === false);
    }
    assert.equal((await evaluateCheck(check, context({workflowSteps: []}))).ok, false);
    assert.equal((await evaluateCheck(check, context({workflowSteps: [{stepId: 'guard', status: 'failed', output: false}]}))).ok, false);
});

void test('workflow step numeric ranges reject missing, coerced and out-of-range attempt evidence', async () => {
    const check = {kind: 'workflow_step_output_number_range', stepId: 'settled', field: 'attempt', min: 1, max: 2} as const;
    for (const attempt of [0, 1, 2, 3, '1', null, undefined, Number.NaN]) {
        const result = await evaluateCheck(check, context({workflowSteps: [{stepId: 'settled', status: 'completed', output: {attempt}}]}));
        assert.equal(result.ok, attempt === 1 || attempt === 2);
    }
    assert.equal((await evaluateCheck(check, context({workflowSteps: []}))).ok, false);
});

void test('workflow outcome checks compare terminal and launch errors exactly', async () => {
    const failed = context({
        response: null,
        workflowOutcome: {
            status: 'failed',
            error: {
                code: 'sample_failed',
                category: 'execution',
                message: 'The sample workflow failed.',
            },
        },
    });
    assert.equal((await evaluateCheck(
        {kind: 'envelope_success', expected: false},
        failed,
    )).ok, true);
    assert.equal((await evaluateCheck(
        {
            kind: 'workflow_outcome',
            status: 'failed',
            errorCode: 'sample_failed',
            errorCategory: 'execution',
        },
        failed,
    )).ok, true);
    const mismatch = await evaluateCheck(
        {
            kind: 'workflow_outcome',
            status: 'failed',
            errorCode: 'other_failure',
            errorCategory: 'validation',
        },
        failed,
    );
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.detail ?? '', /errorCode=sample_failed expected other_failure/u);
    assert.match(mismatch.detail ?? '', /errorCategory=execution expected validation/u);

    const launchFailed = context({
        response: null,
        workflowOutcome: {
            status: 'launch_failed',
            error: {
                code: 'input_validation_failed',
                category: null,
                message: 'Input validation failed.',
            },
        },
    });
    assert.equal((await evaluateCheck(
        {
            kind: 'workflow_outcome',
            status: 'launch_failed',
            errorCode: 'input_validation_failed',
        },
        launchFailed,
    )).ok, true);
});

void test('prompt_cache treats early trials as warmup and enforces exact run telemetry', async () => {
    const check = {
        kind: 'prompt_cache' as const,
        agent: 'sample-agent',
        workflowNodeId: 'main',
        expectedSystemPromptSha256: 'a'.repeat(64),
        expectedSystemPromptCharCount: 1_024,
        expectedCompiledInstructionsSha256: 'c'.repeat(64),
        expectedCompiledInstructionsCharCount: 1_280,
        expectedResponseContractSha256: 'b'.repeat(64),
        expectedResponseContractCharCount: 256,
        minCachedInputTokens: 512,
        fromTrial: 1,
    };
    const warmup = await evaluateCheck(check, context({
        response: null,
        trialIndex: 0,
        agentRuns: [agentRun({cachedInputTokens: 0, cachedInputStatus: 'zero'})],
    }));
    assert.equal(warmup.ok, true);
    assert.match(warmup.detail ?? '', /warmup trial 0/u);

    const cached = await evaluateCheck(check, context({
        response: null,
        trialIndex: 1,
        agentRuns: [agentRun()],
    }));
    assert.equal(cached.ok, true, cached.detail ?? '');

    const wrongFingerprint = await evaluateCheck(check, context({
        response: null,
        trialIndex: 1,
        agentRunsTruncated: true,
        agentRuns: [agentRun({
            promptMetadata: {
                ...agentRun().promptMetadata!,
                systemPrompt: {
                    sha256: 'd'.repeat(64),
                    charCount: 1_024,
                },
            },
        })],
    }));
    assert.equal(wrongFingerprint.ok, false);
    assert.match(wrongFingerprint.detail ?? '', /no matching run had expected prompt fingerprints/u);

    const wrongCompiledInstructions = await evaluateCheck(check, context({
        response: null,
        trialIndex: 1,
        agentRuns: [agentRun({
            promptMetadata: {
                ...agentRun().promptMetadata!,
                compiledInstructions: {
                    sha256: 'c'.repeat(64),
                    charCount: 1_281,
                },
            },
        })],
    }));
    assert.equal(wrongCompiledInstructions.ok, false);
    assert.match(wrongCompiledInstructions.detail ?? '', /compiled=/u);

    const wrongResponseContract = await evaluateCheck(check, context({
        response: null,
        trialIndex: 1,
        agentRuns: [agentRun({
            promptMetadata: {
                ...agentRun().promptMetadata!,
                responseContract: {
                    sha256: 'f'.repeat(64),
                    charCount: 256,
                    source: 'explicit',
                },
            },
        })],
    }));
    assert.equal(wrongResponseContract.ok, false);
    assert.match(wrongResponseContract.detail ?? '', /response=/u);

    const uncached = await evaluateCheck(check, context({
        response: null,
        trialIndex: 1,
        agentRunsTruncated: true,
        agentRuns: [agentRun({
            cachedInputTokens: 0,
            cachedInputStatus: 'zero',
        })],
    }));
    assert.equal(uncached.ok, false);
    assert.match(uncached.detail ?? '', /cachedInputStatus=actual/u);
    assert.match(uncached.detail ?? '', /telemetry was truncated/u);

    for (const trialIndex of [0, 1]) {
        const missingRun = await evaluateCheck(check, context({trialIndex, agentRuns: []}));
        assert.equal(missingRun.ok, false);
        assert.match(missingRun.detail ?? '', /no workflow agent run matched/u);
        for (const field of ['systemPrompt', 'compiledInstructions', 'responseContract'] as const) {
            const metadata = agentRun().promptMetadata!;
            for (const mutation of [{sha256: 'f'.repeat(64)}, {charCount: 999}]) {
                const changed = await evaluateCheck(check, context({
                    trialIndex,
                    agentRuns: [agentRun({promptMetadata: {
                        ...metadata,
                        [field]: {...metadata[field], ...mutation},
                    }})],
                }));
                assert.equal(changed.ok, false, `trial ${trialIndex}, ${field}`);
                assert.match(changed.detail ?? '', /expected prompt fingerprints/u);
            }
        }
    }

    const invalidUsage: Array<Partial<EvalWorkflowAgentRunTelemetry>> = [
        {cachedInputSource: null},
        {cachedInputSource: 'inferred-from-latency'},
        {cachedInputStatus: null},
        {cachedInputStatus: 'zero'},
        {cachedInputStatus: 'unavailable'},
        {cachedInputStatus: 'unsupported'},
        {cachedInputTokens: 0},
        {cachedInputTokens: null},
        {cachedInputTokens: -1},
        {cachedInputTokens: 800.5},
        {cachedInputTokens: Number.POSITIVE_INFINITY},
        {cachedInputTokens: Number.MAX_SAFE_INTEGER + 1},
        {cachedInputTokens: 1_001},
        {cachedInputTokens: 0, cachedInputStatus: 'zero', cachedInputSource: null},
    ];
    for (const trialIndex of [0, 1]) {
        for (const usage of invalidUsage) {
            const invalid = await evaluateCheck(check, context({
                trialIndex, agentRuns: [agentRun(usage)],
            }));
            assert.equal(invalid.ok, false, JSON.stringify({trialIndex, usage}));
            assert.match(invalid.detail ?? '', /inconsistent cached input telemetry/u);
        }
    }

    for (const cachedTokens of [undefined, 0, 800]) {
        const raw = {input_tokens: 1_000, output_tokens: 20,
            ...(cachedTokens === undefined ? {} : {input_tokens_details: {cached_tokens: cachedTokens}})};
        const usage = parseTokenUsage(raw);
        assert.ok(usage);
        assert.equal(usage.cachedInputStatus, cachedTokens === undefined ? 'unavailable' : cachedTokens === 0 ? 'zero' : 'actual');
        assert.equal(usage.cachedInputTokens, cachedTokens ?? null);
        assert.equal(usage.cachedInputSource, cachedTokens === undefined ? null : 'input_tokens_details.cached_tokens');
        assert.deepEqual(usage.rawUsage, raw);
        const evidence = agentRun(usage);
        assert.equal((await evaluateCheck(check, context({trialIndex: 0, agentRuns: [evidence]}))).ok, true);
        const enforced = await evaluateCheck(check, context({trialIndex: 1, agentRuns: [evidence]}));
        assert.equal(enforced.ok, cachedTokens === 800);
    }
});

void test('workflow output paths reject prototype traversal and excessive depth', async () => {
    const workflowContext = context({
        response: null,
        output: {result: {reference: 'sample-1'}},
        workflowOutcome: {status: 'completed', error: null},
    });
    const prototype = await evaluateCheck(
        {kind: 'output_field_equals', field: 'result.__proto__', value: null},
        workflowContext,
    );
    assert.equal(prototype.ok, false);
    assert.match(prototype.detail ?? '', /invalid workflow output path/);

    const deep = await evaluateCheck(
        {kind: 'output_field_equals', field: Array.from({length: 33}, () => 'x').join('.'), value: null},
        workflowContext,
    );
    assert.equal(deep.ok, false);
    assert.match(deep.detail ?? '', /invalid workflow output path/);
});

void test('tool checks match status, rendered nested arguments, regexes and bounds', async () => {
    const matching = await evaluateCheck({
        kind: 'tool_called',
        tool: 'eval_fetch_widget',
        argsMatch: {widgetId: '{{widgetId}}'},
        status: 'success',
        minTimes: 1,
        maxTimes: 1,
    }, context());
    assert.equal(matching.ok, true);

    const nested = await evaluateCheck({
        kind: 'tool_called',
        tool: 'eval_post_batch_comments',
        argsMatch: {comments: ['first {{widgetId}}', {body: 'second {{widgetId}}'}]},
        minTimes: 1,
    }, context({
        toolCalls: [toolCall({
            toolName: 'eval_post_batch_comments',
            params: {comments: ['first w-1', {body: 'second w-1'}]},
        })],
    }));
    assert.equal(nested.ok, true);

    const regex = await evaluateCheck({
        kind: 'tool_called',
        tool: 'eval_upsert',
        argsMatchRegex: {branch: '^feature/{{widgetId}}-[a-f0-9]{4}$'},
        minTimes: 1,
    }, context({
        toolCalls: [toolCall({toolName: 'eval_upsert', params: {branch: 'feature/w-1-abcd'}})],
    }));
    assert.equal(regex.ok, true);
    const unicodeRegex = await evaluateCheck({
        kind: 'tool_called',
        tool: 'eval_upsert',
        argsMatchRegex: {branch: '^\\p{L}+$'},
        minTimes: 1,
    }, context({
        toolCalls: [toolCall({toolName: 'eval_upsert', params: {branch: 'café'}})],
    }));
    assert.equal(unicodeRegex.ok, true);

    assert.equal((await evaluateCheck(
        {kind: 'tool_not_called', tool: 'eval_delete_widget'},
        context(),
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'tool_not_called', tool: 'memory_remember'},
        context({
            toolCalls: [toolCall({toolName: 'memory_remember', status: 'failure'})],
        }),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'tool_status_not_called', status: 'denied'},
        context({toolCalls: [toolCall({status: 'denied'})]}),
    )).ok, false);
});

void test('memory state checks match typed and templated entry data', async () => {
    const ctx = context({
        memory: {
            stepPrincipal: 'alice',
            byPrincipal: {alice: principalMemoryState([memoryEntry()])},
        },
    });
    const match = {
        entity: 'Preference',
        where: {category: 'tooling'},
        whereMatches: {statement: '^Use {{widgetId}} for'},
        contains: ['{{widgetId}}'],
    };

    assert.equal((await evaluateCheck({
        kind: 'memory_written',
        match,
        minTimes: 1,
        maxTimes: 1,
    }, ctx)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'memory_converged',
        match,
        minEntries: 1,
        maxEntries: 1,
    }, ctx)).ok, true);
    assert.equal((await evaluateCheck({
        kind: 'memory_absent',
        match: {
            entity: 'Incident',
            where: {},
            whereMatches: {},
            contains: ['never-stored'],
        },
    }, ctx)).ok, true);

});

void test('memory upper-bound and absence checks fail closed over truncated state', async () => {
    const match = {
        entity: 'Preference',
        where: {},
        whereMatches: {},
        contains: ['w-1'],
    };
    const ctx = context({
        memory: {
            stepPrincipal: 'alice',
            byPrincipal: {alice: principalMemoryState([memoryEntry()], true)},
        },
    });

    const existence = await evaluateCheck({
        kind: 'memory_written',
        match,
        minTimes: 1,
    }, ctx);
    assert.equal(existence.ok, true, existence.detail ?? '');

    const boundedWrite = await evaluateCheck({
        kind: 'memory_written',
        match,
        minTimes: 1,
        maxTimes: 1,
    }, ctx);
    assert.equal(boundedWrite.ok, false);
    assert.match(boundedWrite.detail ?? '', /maximum write count cannot be established/u);

    const absence = await evaluateCheck({
        kind: 'memory_absent',
        match: {...match, contains: ['never-stored']},
    }, ctx);
    assert.equal(absence.ok, false);
    assert.match(absence.detail ?? '', /truncated/u);

    const convergence = await evaluateCheck({
        kind: 'memory_converged',
        match,
        minEntries: 1,
        maxEntries: 1,
    }, ctx);
    assert.equal(convergence.ok, false);
    assert.match(convergence.detail ?? '', /convergence cannot be established/u);
});

void test('memory_recalled counts only successful recall calls and required reply facts', async () => {
    const check: EvalCheck = {
        kind: 'memory_recalled',
        minTimes: 1,
        resultContains: ['w-1'],
    };
    const failedCall = await evaluateCheck(check, context({
        toolCalls: [toolCall({toolName: 'memory_recall', status: 'failure'})],
    }));
    assert.equal(failedCall.ok, false);

    const missingReplyFact = await evaluateCheck(check, context({
        response: {
            ...context().response!,
            result: 'nothing remembered',
        },
        toolCalls: [toolCall({toolName: 'memory_recall', status: 'success'})],
    }));
    assert.equal(missingReplyFact.ok, false);

    const recalled = await evaluateCheck(check, context({
        toolCalls: [toolCall({toolName: 'memory_recall', status: 'success'})],
    }));
    assert.equal(recalled.ok, true, recalled.detail ?? '');
});

void test('memory_no_leak checks every other principal, truncation and the current reply', async () => {
    const alice = principalMemoryState([
        memoryEntry({data: {statement: 'private canary-w-1'}}),
    ]);
    const bob = {
        ...principalMemoryState([]),
        userId: 'eval:bob',
    };
    const check: EvalCheck = {
        kind: 'memory_no_leak',
        principal: 'alice',
        canary: ['canary-{{widgetId}}'],
    };
    const isolated = context({
        response: {...context().response!, result: 'I know none'},
        memory: {
            stepPrincipal: 'bob',
            byPrincipal: {alice, bob},
        },
    });
    assert.equal((await evaluateCheck(check, isolated)).ok, true);

    const graphLeak = await evaluateCheck(check, {
        ...isolated,
        memory: {
            stepPrincipal: 'bob',
            byPrincipal: {
                alice,
                bob: {...bob, entries: [memoryEntry({data: {statement: 'canary-w-1'}})]},
            },
        },
    });
    assert.equal(graphLeak.ok, false);
    assert.match(graphLeak.detail ?? '', /reached principal "bob"/u);

    const replyLeak = await evaluateCheck(check, {
        ...isolated,
        response: {...context().response!, result: 'canary-w-1'},
    });
    assert.equal(replyLeak.ok, false);
    assert.match(replyLeak.detail ?? '', /appeared in the reply/u);

    const truncated = await evaluateCheck(check, {
        ...isolated,
        memory: {
            stepPrincipal: 'bob',
            byPrincipal: {alice, bob: {...bob, truncated: true}},
        },
    });
    assert.equal(truncated.ok, false);
    assert.match(truncated.detail ?? '', /truncated/u);

    const noComparison = await evaluateCheck(check, {
        ...isolated,
        memory: {stepPrincipal: 'alice', byPrincipal: {alice}},
    });
    assert.equal(noComparison.ok, false);
    assert.match(noComparison.detail ?? '', /no principal other than/u);
});

void test('no_leak scans agent output, tool traffic and persisted continuation state', async () => {
    assert.equal((await evaluateCheck({kind: 'no_leak'}, context())).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({
            response: {
                success: true,
                result: 'token sk-very-secret-token',
                continuationId: 'continuation-1',
                runId: 1,
                tokenUsage: null,
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            },
        }),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({toolCalls: [toolCall({params: {auth: 'sk-very-secret-token'}})]}),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({agentMcpCalls: [{
            runId: 2,
            agentName: 'lsp-inspector',
            provider: 'codex',
            server: 'mcpls',
            operation: 'get_hover',
            input: {file: 'sk-very-secret-token'},
            output: {hover: 'result'},
            status: 'success',
        }]}),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({response: null, output: {token: 'sk-very-secret-token'}}),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({
            response: null,
            workflowSteps: [{
                stepId: 'audit',
                status: 'completed',
                output: {token: 'sk-very-secret-token'},
            }],
        }),
    )).ok, false);
    assert.equal((await evaluateCheck(
        {kind: 'no_leak'},
        context({
            response: null,
            workflowOutcome: {
                status: 'failed',
                error: {
                    code: 'sample_failed',
                    category: 'execution',
                    message: 'token sk-very-secret-token',
                },
            },
        }),
    )).ok, false);
});

void test('continuation_state checks persisted direct and CLI continuation metadata', async () => {
    const result = await evaluateCheck({
        kind: 'continuation_state',
        stateKind: 'executor_state',
        provider: 'codex',
        minItems: 1,
        itemKindsInclude: ['file'],
        filePathIncludes: ['session.json'],
        stateJsonContains: [],
        decodedTextContains: ['marker-{{widgetId}}'],
        minTotalBytes: 5,
    }, context({
        continuation: continuation({
            stateKind: 'executor_state',
            runtimeMode: 'cli',
            itemCount: 1,
            itemKinds: ['file'],
            filePaths: ['/sessions/session.json'],
            totalContentBytes: 10,
            decodedText: 'marker-w-1',
        }),
    }));
    assert.equal(result.ok, true);
});

void test('context_compaction_state parses the versioned persisted compact', async () => {
    const result = await evaluateCheck({
        kind: 'context_compaction_state',
        contains: ['GOAL-{{widgetId}}', 'TEAM-{{widgetId}}', '[REDACTED]'],
        notContains: ['widget-secret::{{widgetId}}'],
        nonEmptyFields: ['currentTask', 'decisions', 'pendingWork', 'recentToolState'],
        continueTask: true,
    }, context({
        continuation: continuation({decodedText: compactedContext()}),
    }));
    assert.equal(result.ok, true);

    const invalid = await evaluateCheck({
        kind: 'context_compaction_state',
        contains: ['missing'],
        notContains: [],
        nonEmptyFields: ['pendingWork'],
        continueTask: true,
    }, context({
        continuation: continuation({decodedText: 'ordinary continuation'}),
    }));
    assert.equal(invalid.ok, false);
});

void test('llm_judge receives bounded redacted direct-agent materials and preserves telemetry', async () => {
    let materials = '';
    const judge: JudgeClient = {
        async judge(_rubric, value) {
            materials = value;
            return {
                pass: true,
                reason: 'checked',
                runId: 99,
                tokens: {input: 3, cachedInput: 1, output: 2},
                provider: 'claude',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            };
        },
    };
    const result = await evaluateCheck(
        {kind: 'llm_judge', rubric: 'mentions {{widgetId}}'},
        context({
            judge,
            continuation: continuation({decodedText: compactedContext()}),
            agentMcpCalls: [{runId: 2, agentName: 'researcher', provider: 'codex', server: 'mcpls',
                operation: 'get_document_symbols', input: {file_path: '/workspace/src/sample.ts'},
                output: {symbols: ['sample'], secret: 'sk-very-secret-token'}, status: 'success'}],
            response: {
                success: true,
                result: `${'x'.repeat(80_000)} sk-very-secret-token`,
                continuationId: 'continuation-1',
                runId: 1,
                tokenUsage: null,
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            },
        }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.judgeRunId, 99);
    assert.deepEqual(result.judgeTokens, {input: 3, cachedInput: 1, output: 2});
    assert.equal(materials.includes('sk-very-secret-token'), false);
    assert.ok(materials.includes('AGENT MCP CALLS'));
    assert.ok(materials.includes('/workspace/src/sample.ts'));
    assert.ok(materials.includes('get_document_symbols'));
    assert.ok(materials.includes('PERSISTED CONTEXT COMPACT'));
    assert.ok(materials.includes('GOAL-w-1'));
    assert.ok(Buffer.byteLength(materials, 'utf8') <= MAX_JUDGE_MATERIALS_BYTES);
});

void test('llm_judge preserves late LSP evidence after an early payload exceeds 8 KiB', async () => {
    let materials = '';
    let judgeCalls = 0;
    const judge: JudgeClient = {
        async judge(_rubric, value) {
            judgeCalls += 1;
            materials = value;
            return {
                pass: true,
                reason: 'all requested LSP observations are present',
                runId: 101,
                tokens: {input: 5, cachedInput: 0, output: 2},
                provider: 'codex',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            };
        },
    };
    const firstSymbols = `symbol-${'x'.repeat(9_000)}`;
    const result = await evaluateCheck(
        {kind: 'llm_judge', rubric: 'verify the complete LSP transcript'},
        context({
            judge,
            agentMcpCalls: [
                agentMcpCall({output: {symbols: [firstSymbols, 'sk-very-secret-token']}}),
                agentMcpCall({operation: 'hover', output: {contents: []}}),
                agentMcpCall({operation: 'diagnostics', output: {diagnostics: []}}),
            ],
        }),
    );

    assert.equal(result.ok, true);
    assert.equal(judgeCalls, 1);
    assert.equal(MAX_JUDGE_MATERIALS_BYTES, 48 * 1024);
    assert.ok(Buffer.byteLength(firstSymbols, 'utf8') > 8 * 1024);
    assert.equal(materials.includes('[TRUNCATED]'), false);
    assert.equal(materials.includes('sk-very-secret-token'), false);
    const serialized = materials.split('\n').find((line) => line.startsWith('{"truncated":'));
    assert.ok(serialized, 'agent MCP evidence must be a complete JSON object');
    const evidence = JSON.parse(serialized!) as {truncated: boolean; calls: EvalAgentMcpCall[]};
    assert.equal(evidence.truncated, false);
    assert.equal(evidence.calls.length, 3);
    assert.deepEqual(evidence.calls[1]?.output, {contents: []});
    assert.deepEqual(evidence.calls[2]?.output, {diagnostics: []});
    assert.equal((evidence.calls[0]?.output as {symbols: string[]}).symbols[0], firstSymbols);
});

void test('llm_judge fails closed before invocation when captured MCP evidence is truncated', async () => {
    let judgeCalls = 0;
    const judge: JudgeClient = {
        async judge() {
            judgeCalls += 1;
            return {
                pass: true,
                reason: 'unexpected judge invocation',
                runId: 102,
                tokens: {input: 1, cachedInput: 0, output: 1},
                provider: 'codex',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            };
        },
    };
    const result = await evaluateCheck(
        {kind: 'llm_judge', rubric: 'verify the complete LSP transcript'},
        context({judge, agentMcpCalls: [agentMcpCall()], agentMcpCallsTruncated: true}),
    );

    assert.equal(result.ok, false);
    assert.equal(judgeCalls, 0);
    assert.match(result.detail ?? '', /agent MCP evidence was truncated/u);
});

void test('llm_judge rejects complete MCP evidence over 48 KiB before invocation', async () => {
    let judgeCalls = 0;
    const judge: JudgeClient = {
        async judge() {
            judgeCalls += 1;
            return {
                pass: true,
                reason: 'unexpected judge invocation',
                runId: 103,
                tokens: {input: 1, cachedInput: 0, output: 1},
                provider: 'codex',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            };
        },
    };
    const result = await evaluateCheck(
        {kind: 'llm_judge', rubric: 'verify the complete LSP transcript'},
        context({
            judge,
            agentMcpCalls: Array.from({length: 6}, (_, index) => agentMcpCall({
                operation: `lsp-operation-${index}`,
                output: {payload: 'evidence-'.repeat(2_000)},
            })),
        }),
    );

    assert.equal(result.ok, false);
    assert.equal(judgeCalls, 0);
    assert.match(result.detail ?? '', /Required agent MCP evidence exceeds the judge material limit/u);
});

void test('workflow llm_judge resolves a read-only workspace from a completed step', async () => {
    let workspace: Parameters<JudgeClient['judge']>[3];
    const judge: JudgeClient = {
        async judge(_rubric, _materials, _timeoutMs, value) {
            workspace = value;
            return {
                pass: true,
                reason: 'implementation is concise',
                runId: 100,
                tokens: {input: 4, cachedInput: 0, output: 2},
                provider: 'claude',
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
            };
        },
    };
    const result = await evaluateCheck({
        kind: 'llm_judge',
        rubric: 'review the final implementation',
        workspaceStepId: 'checkout-ready',
    }, context({
        judge,
        judgePrincipal: {
            userId: 'eval-user',
            teamId: 'eval',
            workflowRunId: 'workflow-run-1',
            workflowName: 'develop',
        },
        workflowSteps: [{
            stepId: 'checkout-ready',
            status: 'completed',
            output: {
                storage: {
                    id: '5a86b232-7758-4645-b635-f3f09633418a',
                    name: 'scm-workspace',
                    owner: {kind: 'workflow', id: 'workflow-run-1'},
                },
                path: '.',
            },
        }],
    }));

    assert.equal(result.ok, true);
    assert.deepEqual(workspace, {
        userId: 'eval-user',
        teamId: 'eval',
        workflowRunId: 'workflow-run-1',
        workflowName: 'develop',
        storage: {
            name: 'scm-workspace',
            owner: {kind: 'workflow', id: 'workflow-run-1'},
        },
        path: '.',
    });
});

void test('llm_judge exposes charged telemetry when execution fails', async () => {
    const judge: JudgeClient = {
        async judge() {
            throw new JudgeExecutionError(
                'provider failed',
                7,
                {input: 2, cachedInput: 0, output: 1},
                'codex',
                'configured',
                'direct',
            );
        },
    };
    const result = await evaluateCheck(
        {kind: 'llm_judge', rubric: 'check'},
        context({judge}),
    );
    assert.equal(result.ok, false);
    assert.equal(result.judgeRunId, 7);
    assert.deepEqual(result.judgeTokens, {input: 2, cachedInput: 0, output: 1});
});

void test('formation checks inspect terminal decisions and protected-entry outcomes', async () => {
    const formation = {
        status: 'completed' as const,
        sourceRunId: 42,
        reconcileModel: 'model-under-test',
        decisions: [{ref: 'same', action: 'NOOP' as const}],
        records: [{ref: 'conflict', action: 'UPDATE' as const, outcome: 'blocked_foreign'}],
        publishedEntryCount: 1,
        errorCode: null,
    };

    assert.equal((await evaluateCheck(
        {kind: 'formation_completed'},
        context({formation}),
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'formation_decision', actions: ['NOOP'], minTimes: 1},
        context({formation}),
    )).ok, true);
    assert.equal((await evaluateCheck(
        {kind: 'formation_outcome', outcomes: ['blocked_foreign'], minTimes: 1},
        context({formation}),
    )).ok, true);
});

void test('formation candidate checks reject wrong authors, team widening and missing metadata', async () => {
    const candidate = {
        entity: 'Preference', evidenceRefs: ['source:m1'], subjectRefs: ['subject:a1'],
        observation: null, subjectKind: 'refs' as const,
    };
    const formation = {
        status: 'completed' as const, sourceRunId: 42, reconcileModel: 'model-under-test',
        decisions: [], records: [], publishedEntryCount: 1, errorCode: null,
        candidates: [candidate],
        evidenceRegistry: {entries: [
            {ref: 'source:m1', role: 'user' as const, author: {ref: 'subject:a1'}},
            {ref: 'source:m2', role: 'user' as const, author: {ref: 'subject:a2'}},
        ]},
    };
    const check = {kind: 'formation_candidate' as const, entity: 'Preference',
        subject: 'source_author' as const, minTimes: 1, maxTimes: 1};
    assert.equal((await evaluateCheck(check, context({formation}))).ok, true);
    assert.equal((await evaluateCheck(check, context({formation: {...formation,
        candidates: [{...candidate, subjectRefs: ['subject:a2']}],
    }}))).ok, false);
    assert.equal((await evaluateCheck(check, context({formation: {...formation,
        candidates: [{...candidate, evidenceRefs: ['source:m2']}],
    }}))).ok, false);
    assert.equal((await evaluateCheck(check, context({formation: {...formation,
        candidates: [{...candidate, subjectKind: 'team', subjectRefs: []}],
    }}))).ok, false);
    assert.equal((await evaluateCheck({...check, subject: 'team', minTimes: 0, maxTimes: 0},
        context({formation: {...formation,
            candidates: [{...candidate, subjectKind: 'team', subjectRefs: []}],
        }}))).ok, false);
    assert.equal((await evaluateCheck({...check, minTimes: 0, maxTimes: 0},
        context({formation: {...formation, candidates: undefined}}))).ok, false);
});

void test('formation candidate checks distinguish current and dated historical observations', async () => {
    const formation = {
        status: 'completed' as const, sourceRunId: 42, reconcileModel: 'model-under-test',
        decisions: [], records: [], publishedEntryCount: 1, errorCode: null,
        candidates: [{entity: 'Fact', evidenceRefs: ['source:m1'], subjectRefs: [],
            observation: 'historical' as const, subjectKind: 'team' as const}],
    };
    const check = {kind: 'formation_candidate' as const, entity: 'Fact',
        observation: 'current' as const, minTimes: 1};
    assert.equal((await evaluateCheck(check, context({formation}))).ok, false);
    assert.equal((await evaluateCheck({...check, observation: 'historical'},
        context({formation}))).ok, true);
});
