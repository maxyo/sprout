import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';

function minimalAgentCase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'fetch-widget',
        description: 'd',
        matrix: {agents: ['eval-cli'], providers: ['codex']},
        steps: [{prompt: 'p', checks: [{kind: 'envelope_success'}]}],
        ...overrides,
    };
}

void test('workflow prelude is one bounded same-workflow launch with explicit inputs and deterministic checks', () => {
    const base = {id: 'workflow-prelude', description: 'd', type: 'workflow', workflow: 'self',
        matrix: {providers: ['codex']}, gitlab: {fixture: 'demo-service', scenario: {projectPath: 'sprout/demo'}},
        evidence: {}, checks: [{kind: 'workflow_evidence_complete'}]};
    const prelude = {inputs: {phase: 'previous'}, evidence: {memoryEntities: ['CodebaseKnowledge']},
        checks: [{kind: 'workflow_outcome', status: 'completed'}]};
    const loaded: string[] = [];
    const parse = (extra: Record<string, unknown>) => parseEvalCase({...base, ...extra}, {
        workflowOwnerName: 'sample-workflow', loadCaseFile: (relative, field) => {
            loaded.push(field + ':' + relative);
            return {phase: 'loaded previous'};
        },
    });
    assert.doesNotThrow(() => parse({prelude}));
    const parsed = parse({prelude: {...prelude, inputs: undefined, inputsFile: 'fixtures/previous.yaml'}});
    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') return;
    assert.deepEqual(parsed.prelude?.inputs, {phase: 'loaded previous'});
    assert.deepEqual(loaded, ['prelude.inputsFile:fixtures/previous.yaml']);
    for (const forbidden of [
        {workflow: 'different-workflow'}, {workflowName: 'different-workflow'}, {prelude},
        {agentOutputs: {'planner': 'fixtures/answer.json'}},
        {initialAgentOutputs: {'planner': 'fixtures/answer.json'}}, {trials: 2},
    ]) assert.throws(() => parse({prelude: {...prelude, ...forbidden}}));
    assert.throws(() => parse({prelude: {...prelude, inputs: undefined}}), /exactly one/u);
    assert.throws(() => parse({prelude: {...prelude, inputsFile: 'fixtures/previous.yaml'}}), /exactly one/u);
    assert.throws(() => parse({prelude: [prelude, prelude]}));
    assert.throws(() => parse({prelude: {...prelude, evidence: undefined}}));
    for (const checks of [[], [{kind: 'llm_judge', rubric: 'Approve'}], [{kind: 'workflow_model_selection'}]]) {
        assert.throws(() => parse({prelude: {...prelude, checks}}));
    }
    assert.throws(() => parse({prelude, gitlab: undefined}), /isolated GitLab fixture/u);
    assert.throws(() => parse({prelude, evidence: undefined}));
    assert.throws(() => parse({prelude, repository: {fixture: 'demo-service'}}), /cannot be shared/u);
});

void test('initial scripted outputs load separately and reject overlapping or unsafe declarations', () => {
    const fixture = {summary: 'Incomplete first draft'};
    const parse = (extra: Record<string, unknown>) => parseEvalCase({
        id: 'initial-plan-draft', description: 'd', type: 'workflow', workflow: 'self',
        matrix: {providers: ['claude']}, checks: [{kind: 'envelope_success'}], ...extra,
    }, {workflowOwnerName: 'plan-task', loadCaseFile: () => fixture});
    const parsed = parse({initialAgentOutputs: {'technical-planner': 'fixtures/draft.yaml'}});
    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') return;
    assert.deepEqual(parsed.initialAgentOutputs, {'technical-planner': fixture});
    assert.deepEqual(parsed.agentOutputs, {});
    assert.throws(() => parse({agentOutputs: {'technical-planner': 'fixtures/draft.yaml'},
        initialAgentOutputs: {'technical-planner': 'fixtures/draft.yaml'}}), /must not overlap/u);
    assert.throws(() => parse({initialAgentOutputs: {'technical-planner': '/outside.yaml'}}));
    assert.throws(() => parse({initialAgentOutputs: Object.fromEntries(
        Array.from({length: 17}, (_, index) => [`agent-${index}`, 'fixtures/draft.yaml']),
    )}), /at most 16/u);
});

void test('workflow evidence checks require capture and choose exactly one workspace source', () => {
    const parse = (extra: Record<string, unknown>) => parseEvalCase({
        id: 'workflow-evidence', description: 'd', type: 'workflow', workflow: 'self',
        matrix: {providers: ['codex']}, ...extra,
    }, {workflowOwnerName: 'jira-develop'});
    assert.throws(() => parse({checks: [{kind: 'workflow_evidence_complete'}]}), /evidence/);
    assert.throws(() => parse({evidence: {}, checks: [{kind: 'llm_judge', rubric: 'read code', workspaceSource: 'evidence'}]}), /workspace/);
    assert.throws(() => parse({evidence: {workspace: {workflowName: 'develop', stepId: 'checkout-ready'}},
        checks: [{kind: 'llm_judge', rubric: 'read code', workspaceSource: 'evidence', workspaceStepId: 'checkout-ready'}]}), /workspace/);
    assert.doesNotThrow(() => parse({evidence: {steps: [{workflowName: 'jira-develop', stepId: 'policy', outputFields: ['mode'], required: true}]},
        checks: [{kind: 'workflow_evidence_complete'}, {kind: 'workflow_model_selection'}]}));
});

void test('workflow judge projections require matching sections and safe field paths', () => {
    const parse = (check: Record<string, unknown>) => parseEvalCase({
        id: 'judge-projection', description: 'd', type: 'workflow', workflow: 'self',
        matrix: {providers: ['codex']}, evidence: {}, checks: [{kind: 'llm_judge', rubric: 'Inspect evidence', ...check}],
    }, {workflowOwnerName: 'sample'});
    assert.throws(() => parse({evidenceSections: ['outcome'], evidenceSteps: [{workflowName: 'sample', stepId: 'review'}]}), /steps evidence section/);
    assert.throws(() => parse({evidenceSections: ['steps'], outputFields: ['status']}), /outcome evidence section/);
    assert.throws(() => parse({evidenceSections: ['outcome'], outputFields: ['__proto__.secret']}));
    assert.doesNotThrow(() => parse({evidenceSections: ['steps', 'outcome'], outputFields: ['review.status'],
        evidenceSteps: [{workflowName: 'sample', stepId: 'review', required: false}]}));
});

void test('workflow step numeric range requires valid finite bounds', () => {
    const parse = (bounds: Record<string, unknown>) => parseEvalCase({
        id: 'step-range', description: 'd', type: 'workflow', workflow: 'self', matrix: {providers: ['codex']},
        checks: [{kind: 'workflow_step_output_number_range', stepId: 'settled', field: 'attempt', ...bounds}],
    }, {workflowOwnerName: 'sample'});
    assert.doesNotThrow(() => parse({min: 1, max: 2}));
    assert.doesNotThrow(() => parse({min: 1}));
    assert.throws(() => parse({}));
    assert.throws(() => parse({min: 2, max: 1}));
    assert.throws(() => parse({max: Number.POSITIVE_INFINITY}));
});

void test('workflow memory checks require their entity in the captured graph even for an expected zero count', () => {
    const parse = (memoryEntities: string[]) => parseEvalCase({
        id: 'memory-readback', description: 'd', type: 'workflow', workflow: 'self', matrix: {providers: ['codex']},
        evidence: {memoryEntities},
        checks: [{kind: 'workflow_memory_contains', entity: 'ReviewFinding', where: {'data.disposition': 'raised'}, minTimes: 0, maxTimes: 0}],
    }, {workflowOwnerName: 'sample'});
    assert.throws(() => parse([]), /captured entity/);
    assert.throws(() => parse(['Task']), /captured entity/);
    assert.doesNotThrow(() => parse(['ReviewFinding']));
});

void test('conversation replay admits only fixed timestamps or its explicit now clock', () => {
    const build = (observedAt: string, maxTimes = 1) => minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{principal: 'primary', replay: {
            sourceSessionId: 'source', turnId: 'turn', messages: [{
                messageId: 'message', role: 'user', content: 'A fact', observedAt,
                sessionNumber: 1, messageNumber: 1,
            }],
        }, checks: [{kind: 'formation_candidate', entity: 'Fact', observation: 'current',
            minTimes: 1, maxTimes}]}],
    });
    assert.doesNotThrow(() => parseEvalCase(build('now')));
    assert.doesNotThrow(() => parseEvalCase(build('2026-09-15T11:00:00.000Z')));
    assert.throws(() => parseEvalCase(build('yesterday')));
    assert.throws(() => parseEvalCase(build('{{now}}')));
    assert.throws(() => parseEvalCase(build('now', 0)));
});

void test('dynamic workflow cases carry business fixtures and orchestration checks', () => {
    const parsed = parseEvalCase({
        id: 'dynamic-jira-jira',
        description: 'Authors and runs a cross-integration workflow.',
        type: 'dynamic_workflow',
        matrix: {providers: ['codex', 'claude']},
        prompt: 'Read Jira and create one Jira issue.',
        approvals: {default: 'approve'},
        gitlab: {
            fixture: 'typescript-fulfillment-service',
            scenario: {projectPath: 'acme/external/processing-service'},
        },
        business: {
            jira: {project: 'EVAL'},
        },
        checks: [
            {
                kind: 'dynamic_tool_called',
                agent: 'assistant',
                tool: 'run_workflow',
                argsMatch: {mode: 'async'},
                argsMatchRegex: {workflow: '^dynamic:'},
                minTimes: 1,
            },
            {
                kind: 'dynamic_tool_call_sequence',
                agent: 'jira-adapter',
                tools: ['search_jira_issues', 'create_jira_issue'],
                strict: true,
            },
            {
                kind: 'dynamic_authoring_protocol',
                requiredCapabilities: [{kind: 'tool', id: 'search_jira_issues'}],
            },
            {
                kind: 'dynamic_definition_field_equals',
                subject: {kind: 'agent', name: 'jira-reader'},
                field: 'defaults.outputSchema.additionalProperties',
                value: false,
            },
            {
                kind: 'dynamic_definition_field_equals',
                subject: {kind: 'step', id: 'find_dashboard'},
                field: 'llm.profile',
                value: 'balanced',
            },
            {
                kind: 'dynamic_definition_reference',
                consumerStepId: 'create_jira_task',
                field: 'with.summary',
                source: {kind: 'step', stepId: 'find_dashboard', field: 'output.dashboardTitle'},
            },
            {kind: 'dynamic_definition_not_contains', values: ['storage_delete']},
            {
                kind: 'dynamic_integration_connection_selected',
                provider: 'jira',
                connectionAlias: 'primary',
            },
            {kind: 'dynamic_business_request', method: 'GET', path: '/api/search'},
            {kind: 'dynamic_jira_issue_created', project: 'EVAL', summaryContains: 'Ops'},
            {kind: 'dynamic_approval_count', subjectKind: 'dynamic_workflow_launch', exact: 1},
            {kind: 'dynamic_mcpls_activity', minDistinctOperations: 2, target: {
                repository: 'acme/external/processing-service', workspaceRoot: '/workspace',
                files: ['src/application/reserve-inventory.ts'],
            }},
        ],
    });

    assert.equal(parsed.type, 'dynamic_workflow');
    assert.deepEqual(parsed.type === 'dynamic_workflow' ? parsed.business?.jira : null, {
        project: 'EVAL',
    });
    assert.deepEqual(parsed.type === 'dynamic_workflow' ? parsed.gitlab : null, {
        fixture: 'typescript-fulfillment-service',
        scenario: {projectPath: 'acme/external/processing-service'},
    });
});

void test('targeted LSP checks require bounded absolute workspaces and relative fixture paths', () => {
    const target = {repository: 'acme/external/processing-service', workspaceRoot: '/workspace', files: ['src/app.ts']};
    const parse = (value: unknown) => parseEvalCase({id: 'scoped-lsp', description: 'scope', type: 'dynamic_workflow',
        prompt: 'Check LSP', matrix: {providers: ['codex']},
        checks: [{kind: 'dynamic_mcpls_activity', target: value}]});
    assert.doesNotThrow(() => parse(target));
    for (const value of [{...target, files: []}, {...target, files: ['../other/app.ts']},
        {...target, files: ['/other/app.ts']}, {...target, workspaceRoot: 'workspace'},
        {...target, workspaceRoot: '/workspace/../other'}, {...target, unknown: true}]) {
        assert.throws(() => parse(value));
    }
});

void test('agent cases accept strict context compaction state checks', () => {
    const parsed = parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'Continue the goal.',
            checks: [{
                kind: 'context_compaction_state',
                contains: ['GOAL-1'],
                notContains: ['discard-me'],
                nonEmptyFields: ['currentTask', 'pendingWork'],
                continueTask: true,
            }],
        }],
    }));
    assert.equal(parsed.type, 'agent');
    assert.equal(parsed.type === 'agent' ? parsed.steps[0]?.checks[0]?.kind : null, 'context_compaction_state');
});

void test('dynamic workflow cases validate structural checks and Jira connection fixtures', () => {
    const base = {
        id: 'dynamic-structure',
        description: 'Checks exact authored structure.',
        type: 'dynamic_workflow',
        matrix: {providers: ['codex']},
        prompt: 'Author a workflow.',
        business: {
            jira: {
                project: 'EVAL',
                connections: [
                    {connectionAlias: 'primary', accountId: 'jira-primary'},
                    {connectionAlias: 'secondary'},
                ],
            },
        },
        checks: [{kind: 'dynamic_authoring_protocol', requiredCapabilities: []}],
    } as const;
    assert.doesNotThrow(() => parseEvalCase(base));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_authoring_protocol',
            requiredCapabilities: [
                {kind: 'tool', id: 'search_jira_issues'},
                {kind: 'tool', id: 'search_jira_issues'},
            ],
        }],
    }), /duplicate kind\/id pairs/u);
    for (const legacyKind of ['function', 'action']) {
        assert.throws(() => parseEvalCase({
            ...base,
            checks: [{
                kind: 'dynamic_authoring_protocol',
                requiredCapabilities: [{kind: legacyKind, id: 'legacy_capability'}],
            }],
        }));
    }
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_definition_field_equals',
            subject: {kind: 'unknown'},
            field: 'tools',
            value: [],
        }],
    }));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_definition_reference',
            consumerStepId: 'create_issue',
            field: '',
            source: {kind: 'input', field: 'specification'},
        }],
    }));
    assert.doesNotThrow(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_definition_reference',
            consumerStepId: 'create_issue',
            field: 'with.summary',
            source: {kind: 'step', stepId: 'read_issue'},
        }],
    }));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_business_request',
            method: 'POST',
            path: '/rest/api/3/issue',
            minTimes: 2,
            maxTimes: 1,
        }],
    }), /minTimes must not exceed maxTimes/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'dynamic_definition_not_contains',
            values: ['connectionRef', 'connectionRef'],
        }],
    }), /values must not contain duplicates/u);
    assert.throws(() => parseEvalCase({
        ...base,
        business: {
            jira: {
                project: 'EVAL',
                connections: [
                    {connectionAlias: 'primary'},
                    {connectionAlias: 'PRIMARY'},
                ],
            },
        },
    }), /aliases must be unique/u);
});

void test('workflow case conversion carries the repository fixture', () => {
    const parsed = parseEvalCase({
        id: 'fixture-carry',
        description: 'Keeps the repository fixture on the converted case.',
        type: 'workflow',
        matrix: {providers: ['claude']},
        workflow: 'self',
        repository: {fixture: 'demo-service', patch: 'demo.patch'},
        inputs: {storageId: '{{storageId}}'},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'audit'});

    assert.equal(parsed.type, 'workflow');
    assert.deepEqual(parsed.type === 'workflow' ? parsed.repository : null, {
        fixture: 'demo-service',
        patch: 'demo.patch',
        storageName: 'scm-review-workspace',
    });

    const explicitStorage = parseEvalCase({
        id: 'fixture-explicit-storage',
        description: 'Keeps an explicit workflow storage mount name.',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        repository: {fixture: 'demo-service', storageName: 'scm-workspace'},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'audit'});
    assert.equal(
        explicitStorage.type === 'workflow' ? explicitStorage.repository?.storageName : null,
        'scm-workspace',
    );
});

void test('workflow case conversion carries the gitlab stub fixture', () => {
    const parsed = parseEvalCase({
        id: 'gitlab-carry',
        description: 'Keeps the gitlab stub fixture on the converted case.',
        type: 'workflow',
        matrix: {providers: ['claude']},
        workflow: 'self',
        gitlab: {
            fixture: 'demo-service',
            patch: 'demo.patch',
            scenario: {
                projectPath: 'sprout/demo',
                mergeRequest: {
                    title: 'Demo',
                    sourceBranch: 'feature',
                    targetBranch: 'main',
                },
            },
        },
        inputs: {repository: '{{projectPath}}'},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'review'});

    assert.equal(parsed.type, 'workflow');
    const gitlab = parsed.type === 'workflow' ? parsed.gitlab : undefined;
    assert.equal(gitlab?.fixture, 'demo-service');
    assert.equal(gitlab?.patch, 'demo.patch');
    assert.deepEqual(
        (gitlab?.scenario as {projectPath?: string} | undefined)?.projectPath,
        'sprout/demo',
    );
});

void test('GitLab fixtures accept ordered bounded patches and reject ambiguous patch sources', () => {
    const parse = (gitlab: Record<string, unknown>) => parseEvalCase({
        id: 'gitlab-history', description: 'Review a fixed second revision.',
        type: 'workflow', matrix: {providers: ['codex']}, workflow: 'self',
        gitlab: {fixture: 'demo-service', scenario: {}, ...gitlab},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'review'});
    const parsed = parse({patches: ['previous.patch', 'fixed.patch']});
    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') return;
    assert.deepEqual(parsed.gitlab?.patches, ['previous.patch', 'fixed.patch']);
    for (const invalid of [
        {patch: 'one.patch', patches: ['two.patch']},
        {patches: []}, {patches: Array<string>(5).fill('one.patch')}, {patches: ['../escape.patch']},
    ]) assert.throws(() => parse(invalid));
});

void test('GitLab develop lifecycle checks require a stub fixture and exact branch contract', () => {
    const check = {
        kind: 'gitlab_stub_develop_lifecycle',
        sourceBranch: 'sprout/develop-full-cycle',
        targetBranch: 'main',
        exactPushes: 2,
        exactMergeRequests: 1,
        mergeRequestOrigin: 'created',
    } as const;
    const base = {
        id: 'gitlab-lifecycle',
        description: 'Checks the external Git lifecycle.',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        checks: [check],
    } as const;

    assert.throws(
        () => parseEvalCase(base, {workflowOwnerName: 'develop'}),
        /requires a gitlab fixture/u,
    );
    assert.doesNotThrow(() => parseEvalCase({
        ...base,
        gitlab: {
            fixture: 'demo-service',
            scenario: {projectPath: 'sprout/demo'},
        },
    }, {workflowOwnerName: 'develop'}));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{...check, targetBranch: check.sourceBranch}],
        gitlab: {
            fixture: 'demo-service',
            scenario: {projectPath: 'sprout/demo'},
        },
    }, {workflowOwnerName: 'develop'}), /must differ/u);
});

void test('GitLab branch snapshot checks require exact unique repository files', () => {
    const base = {
        id: 'gitlab-branch-snapshot',
        description: 'Checks final pushed repository files.',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        gitlab: {
            fixture: 'demo-service',
            scenario: {projectPath: 'sprout/demo'},
        },
        checks: [{
            kind: 'gitlab_stub_branch_snapshot',
            sourceBranch: 'feature',
            targetBranch: 'main',
            files: [{
                path: 'src/service.ts',
                status: 'modified',
                contentContains: ['customer_blocked'],
                contentMatches: ['reason:\\s*["\']customer_blocked["\']'],
            }],
        }],
    } as const;

    assert.doesNotThrow(() => parseEvalCase(base, {workflowOwnerName: 'develop'}));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{...base.checks[0], files: [
            base.checks[0].files[0],
            base.checks[0].files[0],
        ]}],
    }, {workflowOwnerName: 'develop'}), /file paths must be unique/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{...base.checks[0], files: [{
            path: '../outside.ts',
            status: 'modified',
        }]}],
    }, {workflowOwnerName: 'develop'}), /normalized relative repository path/u);
});

void test('GitLab discussion mutation checks require a GitLab fixture during parsing', () => {
    for (const check of [
        {kind: 'gitlab_stub_no_discussion_mutations'},
        {
            kind: 'gitlab_stub_discussion_state',
            resolvedDiscussionIds: ['discussion-1'],
            publishedNoteCount: 0,
        },
    ]) {
        assert.throws(
            () => parseEvalCase({
                id: 'discussion-check',
                description: 'd',
                type: 'workflow',
                matrix: {providers: ['codex']},
                workflow: 'self',
                inputs: {},
                checks: [check],
            }, {workflowOwnerName: 'review'}),
            new RegExp(`${String(check.kind)} requires a gitlab fixture`, 'u'),
        );
    }
});

void test('GitLab discussion state checks reject duplicate resolution IDs', () => {
    assert.throws(
        () => parseEvalCase({
            id: 'discussion-check',
            description: 'd',
            type: 'workflow',
            matrix: {providers: ['codex']},
            workflow: 'self',
            gitlab: {
                fixture: 'demo-service',
                scenario: {projectPath: 'sprout/demo'},
            },
            inputs: {},
            checks: [{
                kind: 'gitlab_stub_discussion_state',
                resolvedDiscussionIds: ['discussion-1', 'discussion-1'],
                publishedNoteCount: 0,
            }],
        }, {workflowOwnerName: 'review'}),
        /resolvedDiscussionIds must be unique/u,
    );
});

void test('workflow case conversion carries the jira and confluence fixtures beside gitlab', () => {
    const parsed = parseEvalCase({
        id: 'atlassian-carry',
        description: 'Keeps every business fixture on the converted case.',
        type: 'workflow',
        matrix: {providers: ['claude']},
        workflow: 'self',
        gitlab: {
            fixture: 'demo-service',
            scenario: {projectPath: 'sprout/demo'},
        },
        jira: {
            issues: [{
                key: 'EVAL-101',
                summary: 'Add a retry to the ingest worker',
                description: 'The worker gives up on the first 5xx.',
                remoteLinks: [{title: 'Design notes', url: 'https://confluence.eval.invalid/pages/1001'}],
                comments: [{body: 'The retry budget must stay bounded.'}],
            }],
        },
        confluence: {
            pages: [{id: '1001', title: 'Ingest worker design', body: '<p>Bounded retries.</p>'}],
        },
        inputs: {issueKey: '{{issueKey}}', pageId: '{{confluencePageId}}'},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'jira-plan-task'});

    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') throw new Error('expected a workflow case');
    assert.equal(parsed.gitlab?.fixture, 'demo-service');
    assert.equal(parsed.jira?.issues[0]?.key, 'EVAL-101');
    // Declared-once defaults must survive the file → case conversion.
    assert.equal(parsed.jira?.issues[0]?.status, 'To Do');
    assert.equal(parsed.jira?.issues[0]?.reporter, 'eval-reporter');
    assert.equal(parsed.jira?.issues[0]?.comments[0]?.author, 'eval-reporter');
    assert.equal(parsed.jira?.connectionAlias, 'eval');
    assert.equal(parsed.confluence?.spaceKey, 'EVAL');
    assert.equal(parsed.confluence?.pages[0]?.bodyFormat, 'storage');
});

void test('jira fixtures reject malformed and duplicate issue keys', () => {
    const base = {
        id: 'jira-fixture-shape',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        inputs: {},
        checks: [{kind: 'envelope_success'}],
    } as const;

    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{key: 'eval-1', summary: 's'}]},
    }, {workflowOwnerName: 'hydrate-task'}), /must be a Jira issue key/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {
            issues: [
                {key: 'EVAL-1', summary: 'first'},
                {key: 'EVAL-1', summary: 'second'},
            ],
        },
    }, {workflowOwnerName: 'hydrate-task'}), /jira issue keys must be unique/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {project: 'eval', issues: [{key: 'EVAL-1', summary: 's'}]},
    }, {workflowOwnerName: 'hydrate-task'}), /must be a Jira project key/u);
});

void test('jira issues default their transition chain and empty properties', () => {
    const parsed = parseEvalCase({
        id: 'jira-transition-defaults',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        jira: {issues: [{key: 'EVAL-1', summary: 's'}]},
        inputs: {},
        checks: [{kind: 'envelope_success'}],
    }, {workflowOwnerName: 'jira-develop'});

    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') throw new Error('expected a workflow case');
    assert.deepEqual(parsed.jira?.issues[0]?.properties, {});
    assert.deepEqual(parsed.jira?.issues[0]?.transitions, [
        {id: '11', name: 'To Do', to: 'To Do'},
        {id: '21', name: 'In Progress', to: 'In Progress'},
        {id: '31', name: 'In Review', to: 'In Review'},
        {id: '41', name: 'Done', to: 'Done'},
    ]);
});

void test('jira issue properties merge propertiesFile under the inline declaration', () => {
    const parsed = parseEvalCase({
        id: 'jira-properties-file',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        jira: {
            issues: [{
                key: 'EVAL-1',
                summary: 's',
                properties: {'sprout.technical-plan': {version: 2}},
                propertiesFile: './fixtures/properties.json',
            }],
        },
        inputs: {},
        checks: [{kind: 'envelope_success'}],
    }, {
        workflowOwnerName: 'jira-develop',
        loadCaseFile: (relativePath, field) => {
            assert.equal(relativePath, './fixtures/properties.json');
            assert.equal(field, 'jira.issues[0].propertiesFile');
            return {
                'sprout.technical-plan': {version: 1},
                'sprout.review-state': 'pending',
            };
        },
    });

    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') throw new Error('expected a workflow case');
    // The inline declaration wins, and `propertiesFile` never reaches the case.
    assert.deepEqual(parsed.jira?.issues[0]?.properties, {
        'sprout.technical-plan': {version: 2},
        'sprout.review-state': 'pending',
    });
    assert.equal('propertiesFile' in (parsed.jira?.issues[0] ?? {}), false);
});

void test('jira issue properties and transitions reject unsound declarations', () => {
    const base = {
        id: 'jira-property-shape',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        inputs: {},
        checks: [{kind: 'envelope_success'}],
    } as const;
    const issue = {key: 'EVAL-1', summary: 's'} as const;

    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{...issue, properties: {'sprout plan': 1}}]},
    }, {workflowOwnerName: 'jira-develop'}), /must be a Jira entity property key/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {
            issues: [{
                ...issue,
                properties: {'sprout.technical-plan': 'x'.repeat(32_769)},
            }],
        },
    }, {workflowOwnerName: 'jira-develop'}), /must serialise to at most 32768 bytes/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{...issue, propertiesFile: '/abs/properties.json'}]},
    }, {workflowOwnerName: 'jira-develop'}), /must be a relative path/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{...issue, propertiesFile: './properties.txt'}]},
    }, {workflowOwnerName: 'jira-develop'}), /\.json, \.yaml or \.yml extension/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{...issue, propertiesFile: './properties.json'}]},
    }, {workflowOwnerName: 'jira-develop'}), /requires a colocated file loader/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {
            issues: [{
                ...issue,
                transitions: [
                    {id: '11', name: 'Start', to: 'In Progress'},
                    {id: '11', name: 'Finish', to: 'Done'},
                ],
            }],
        },
    }, {workflowOwnerName: 'jira-develop'}), /jira transition id values must be unique/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {
            issues: [{
                ...issue,
                transitions: [
                    {id: '11', name: 'Start', to: 'In Progress'},
                    {id: '21', name: 'Restart', to: 'In Progress'},
                ],
            }],
        },
    }, {workflowOwnerName: 'jira-develop'}), /jira transition to values must be unique/u);
    assert.throws(() => parseEvalCase({
        ...base,
        jira: {issues: [{...issue, transitions: [{id: '0', name: 'Start', to: 'Done'}]}]},
    }, {workflowOwnerName: 'jira-develop'}), /must be a numeric Jira transition id/u);
});

void test('confluence fixtures reject duplicate page ids and titles', () => {
    const base = {
        id: 'confluence-fixture-shape',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        inputs: {},
        checks: [{kind: 'envelope_success'}],
    } as const;

    assert.throws(() => parseEvalCase({
        ...base,
        confluence: {
            pages: [
                {id: '1', title: 'One'},
                {id: '1', title: 'Two'},
            ],
        },
    }, {workflowOwnerName: 'jira-plan-task'}), /confluence page ids must be unique/u);
    assert.throws(() => parseEvalCase({
        ...base,
        confluence: {
            pages: [
                {id: '1', title: 'One'},
                {id: '2', title: 'one'},
            ],
        },
    }, {workflowOwnerName: 'jira-plan-task'}), /confluence page titles must be unique/u);
});

void test('Jira stub checks require a jira fixture during parsing', () => {
    for (const check of [
        {kind: 'jira_stub_issue_description_contains', issueKey: 'EVAL-1', pattern: 'plan'},
        {kind: 'jira_stub_issue_status_equals', issueKey: 'EVAL-1', status: 'Done'},
        {kind: 'jira_stub_mutation_count', mutation: 'description_upsert', exact: 1},
        {kind: 'jira_stub_mutation_count', mutation: 'property', exact: 1},
        {kind: 'jira_stub_mutation_count', mutation: 'transition', min: 1},
        {kind: 'jira_stub_no_mutations'},
    ]) {
        assert.throws(
            () => parseEvalCase({
                id: 'jira-check-gate',
                description: 'd',
                type: 'workflow',
                matrix: {providers: ['codex']},
                workflow: 'self',
                inputs: {},
                checks: [check],
            }, {workflowOwnerName: 'hydrate-task'}),
            new RegExp(`${String(check.kind)} requires a jira fixture`, 'u'),
        );
    }
});

void test('jira_stub_mutation_count requires a bound and rejects contradictory ones', () => {
    const base = {
        id: 'jira-mutation-count',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        jira: {issues: [{key: 'EVAL-1', summary: 's'}]},
        inputs: {},
    } as const;

    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{kind: 'jira_stub_mutation_count', mutation: 'comment'}],
    }, {workflowOwnerName: 'hydrate-task'}), /requires exact, min and\/or max/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{kind: 'jira_stub_mutation_count', mutation: 'comment', exact: 1, min: 1}],
    }, {workflowOwnerName: 'hydrate-task'}), /exact cannot be combined with min or max/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{kind: 'jira_stub_mutation_count', mutation: 'link', min: 2, max: 1}],
    }, {workflowOwnerName: 'hydrate-task'}), /min must not exceed max/u);
    const parsed = parseEvalCase({
        ...base,
        checks: [
            {kind: 'jira_stub_mutation_count', mutation: 'description_upsert', exact: 1},
            {
                kind: 'jira_stub_issue_description_contains',
                issueKey: '{{issueKey}}',
                pattern: 'Implementation plan',
            },
        ],
    }, {workflowOwnerName: 'hydrate-task'});
    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') throw new Error('expected a workflow case');
    assert.equal(parsed.checks.length, 2);
});

void test('parseEvalCase defaults type to agent and applies trial defaults', () => {
    const parsed = parseEvalCase(minimalAgentCase());
    assert.equal(parsed.type, 'agent');
    assert.equal(parsed.trials, 1);
    assert.equal(parsed.passThreshold, 1);
    assert.deepEqual(parsed.vars, {});
    assert.deepEqual(parsed.suites, []);
    assert.equal(parsed.steps[0].checks[0].kind, 'envelope_success');
});

void test('parseEvalCase confines forced context compaction to its dedicated suite', () => {
    const contextCompaction = {
        remainingTokens: 1_800,
        maxOutputTokens: 768,
        modelContextWindows: {
            codex: {'gpt-6-luna': 2_048},
            claude: {'claude-haiku-5-5': 2_048},
        },
    };
    const parsed = parseEvalCase(minimalAgentCase({
        suites: ['direct-compaction'],
        matrix: {agents: ['eval-direct-compact'], providers: ['codex', 'claude']},
        contextCompaction,
    }));
    assert.equal(parsed.type, 'agent');
    assert.deepEqual(parsed.contextCompaction, contextCompaction);

    assert.throws(
        () => parseEvalCase(minimalAgentCase({contextCompaction})),
        /restricted to the direct-compaction suite/u,
    );
    assert.throws(
        () => parseEvalCase(minimalAgentCase({
            suites: ['direct-compaction'],
            matrix: {agents: ['eval-direct-compact'], providers: ['codex', 'claude']},
            contextCompaction: {
                ...contextCompaction,
                modelContextWindows: {codex: {'gpt-6-luna': 2_048}},
            },
        })),
        /must define a model window for matrix provider claude/u,
    );
    assert.throws(
        () => parseEvalCase(minimalAgentCase({
            suites: ['direct-compaction'],
            contextCompaction: {
                ...contextCompaction,
                modelContextWindows: {codex: {'gpt-6-luna': 1_800}},
            },
        })),
        /model context window must exceed remainingTokens/u,
    );
});

void test('parseEvalCase accepts direct-agent checks, approvals and continuation assertions', () => {
    const parsed = parseEvalCase(minimalAgentCase({
        trials: 3,
        passThreshold: 0.67,
        vars: {widgetId: '{{unique}}'},
        steps: [{
            prompt: 'use {{widgetId}}',
            approvals: {default: 'deny', sequence: ['approve', {comment: 'be careful'}]},
            checks: [
                {kind: 'result_contains', value: 'widget-secret::{{widgetId}}'},
                {
                    kind: 'tool_called',
                    tool: 'eval_fetch_widget',
                    argsMatch: {widgetId: '{{widgetId}}'},
                    status: 'success',
                },
                {kind: 'tool_not_called', tool: 'eval_delete_widget'},
                {kind: 'tool_status_not_called', status: 'denied'},
                {kind: 'no_leak'},
                {
                    kind: 'continuation_state',
                    stateKind: 'executor_state',
                    itemKindsInclude: ['file'],
                    decodedTextContains: ['widget-secret::{{widgetId}}'],
                    minTotalBytes: 1,
                },
                {kind: 'llm_judge', rubric: 'reply mentions the widget'},
            ],
        }],
    }));
    assert.equal(parsed.type, 'agent');
    assert.equal(parsed.trials, 3);
    assert.equal(parsed.passThreshold, 0.67);
    assert.equal(parsed.steps[0].checks.length, 7);
});

void test('parseEvalCase accepts declared principals across memory state checks', () => {
    const parsed = parseEvalCase(minimalAgentCase({
        principals: [{id: 'alice'}, {id: 'bob', team: 'core'}],
        steps: [
            {
                prompt: 'remember',
                principal: 'alice',
                checks: [
                    {
                        kind: 'tool_called',
                        tool: 'memory_remember',
                        status: 'success',
                    },
                    {
                        kind: 'memory_written',
                        principal: 'alice',
                        match: {contains: ['canary']},
                    },
                ],
            },
            {
                prompt: 'verify isolation',
                principal: 'bob',
                checks: [
                    {kind: 'memory_no_leak', principal: 'alice', canary: ['canary']},
                    {
                        kind: 'memory_absent',
                        principal: 'bob',
                        match: {contains: ['canary']},
                    },
                    {
                        kind: 'memory_converged',
                        principal: 'alice',
                        match: {contains: ['canary']},
                    },
                ],
            },
        ],
    }));

    assert.equal(parsed.type, 'agent');
    assert.deepEqual(parsed.principals, [{id: 'alice'}, {id: 'bob', team: 'core'}]);
});

void test('parseEvalCase requires a team for every memory-suite principal', () => {
    assert.throws(() => parseEvalCase(minimalAgentCase({
        suites: ['memory'],
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'remember',
            principal: 'primary',
            checks: [{kind: 'envelope_success'}],
        }],
    })), /memory suite principals require a team/u);
});

void test('parseEvalCase rejects undeclared step and memory-check principals', () => {
    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}, {id: 'primary'}],
        steps: [{
            prompt: 'p',
            principal: 'primary',
            checks: [{kind: 'envelope_success'}],
        }],
    })), /principal ids must be unique/u);

    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'p',
            principal: 'missing',
            checks: [{kind: 'memory_absent', match: {contains: ['canary']}}],
        }],
    })), /step principal \\"missing\\" is not declared/u);

    const memoryChecks: ReadonlyArray<Record<string, unknown>> = [
        {kind: 'memory_written', principal: 'missing', match: {contains: ['canary']}},
        {kind: 'memory_absent', principal: 'missing', match: {contains: ['canary']}},
        {kind: 'memory_converged', principal: 'missing', match: {contains: ['canary']}},
        {kind: 'memory_no_leak', principal: 'missing', canary: ['canary']},
    ];
    for (const check of memoryChecks) {
        const checks = check.kind === 'memory_written'
            ? [
                {kind: 'tool_called', tool: 'memory_remember', status: 'success'},
                check,
            ]
            : [check];
        assert.throws(() => parseEvalCase(minimalAgentCase({
            principals: [{id: 'primary'}, {id: 'secondary'}],
            steps: [{prompt: 'p', principal: 'primary', checks}],
        })), /memory check principal \\"missing\\" is not declared/u);
    }
});

void test('parseEvalCase requires an execution principal on every step in a principal case', () => {
    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'p',
            checks: [{kind: 'memory_absent', principal: 'primary', match: {contains: ['canary']}}],
        }],
    })), /every step in a case with principals must declare its principal/u);
});

void test('parseEvalCase rejects vacuous or untraceable memory write assertions', () => {
    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'p',
            principal: 'primary',
            checks: [{kind: 'memory_written', match: {contains: ['canary']}}],
        }],
    })), /memory_written requires a successful memory_remember or memory_correct check/u);

    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'p',
            principal: 'primary',
            checks: [
                {kind: 'tool_called', tool: 'memory_remember', status: 'success'},
                {kind: 'memory_written', match: {contains: ['canary']}, minTimes: 0},
            ],
        }],
    })));
});

void test('parseEvalCase requires another principal for a no-leak assertion', () => {
    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}],
        steps: [{
            prompt: 'p',
            principal: 'primary',
            checks: [{kind: 'memory_no_leak', principal: 'primary', canary: ['canary']}],
        }],
    })), /memory_no_leak requires at least two declared principals/u);

    assert.throws(() => parseEvalCase(minimalAgentCase({
        principals: [{id: 'primary'}, {id: 'secondary'}],
        steps: [{
            prompt: 'p',
            principal: 'primary',
            checks: [{kind: 'memory_no_leak', principal: 'primary', canary: ['canary']}],
        }],
    })), /memory_no_leak must run as a principal other than its protected principal/u);
});

void test('parseEvalCase rejects removed mutable-session assertion names', () => {
    const removedKind = `${'session'}_${'history'}`;
    const removedKindField = `${'history'}Kind`;
    const removedStateField = `${'history'}JsonContains`;
    assert.throws(() => parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'p',
            checks: [{kind: removedKind, [removedKindField]: 'executor_state'}],
        }],
    })));
    assert.throws(() => parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'p',
            checks: [{
                kind: 'continuation_state',
                stateKind: 'executor_state',
                [removedStateField]: ['legacy'],
            }],
        }],
    })));
});

void test('parseEvalCase materializes a colocated workflow case and generic output checks', () => {
    const parsed = parseEvalCase({
        id: 'sample-output',
        description: 'd',
        type: 'workflow',
        trials: 2,
        matrix: {providers: ['codex']},
        workflow: 'self',
        inputs: {
            request: {name: 'sample', labels: ['primary'], priority: 2},
        },
        checks: [
            {kind: 'envelope_success'},
            {kind: 'workflow_outcome', status: 'completed'},
            {kind: 'output_field_equals', field: 'result.state', value: 'ready'},
            {kind: 'output_field_contains', field: 'result.summary', value: 'forbidden', expected: false},
            {kind: 'output_field_matches', field: 'result.state', pattern: '^blocked$', expected: false},
            {
                kind: 'workflow_step_output_equals',
                stepId: 'audit',
                field: 'review.status',
                value: 'approved',
            },
            {
                kind: 'workflow_step_output_collection_contains',
                stepId: 'check-report',
                field: 'results',
                where: {check: 'test', status: 'passed'},
            },
            {
                kind: 'prompt_cache',
                agent: 'sample-agent',
                workflowNodeId: 'main',
                expectedSystemPromptSha256: 'a'.repeat(64),
                expectedSystemPromptCharCount: 1_024,
                expectedCompiledInstructionsSha256: 'b'.repeat(64),
                expectedCompiledInstructionsCharCount: 1_280,
                expectedResponseContractSha256: 'c'.repeat(64),
                expectedResponseContractCharCount: 256,
                minCachedInputTokens: 512,
            },
            {
                kind: 'llm_judge',
                rubric: 'Implementation is concise and maintainable.',
                workspaceStepId: 'checkout-ready',
            },
            {kind: 'no_leak'},
        ],
    }, {workflowOwnerName: 'sample-workflow'});

    assert.equal(parsed.type, 'workflow');
    assert.deepEqual(parsed.workflow, {name: 'sample-workflow'});
    assert.deepEqual(parsed.inputs, {
        request: {name: 'sample', labels: ['primary'], priority: 2},
    });
    assert.equal(parsed.checks.length, 10);
    const promptCache = parsed.checks.find((check) => check.kind === 'prompt_cache');
    assert.equal(promptCache?.fromTrial, 0);
    assert.equal(
        promptCache?.expectedCompiledInstructionsSha256,
        'b'.repeat(64),
    );
    assert.equal(
        promptCache?.expectedResponseContractSha256,
        'c'.repeat(64),
    );
});

void test('parseEvalCase materializes inputsFile through the colocated loader', () => {
    const parsed = parseEvalCase({
        id: 'sample-file',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['claude']},
        workflow: 'self',
        inputsFile: './fixtures/input.sample.json',
        checks: [{kind: 'envelope_success'}],
    }, {
        workflowOwnerName: 'sample-workflow',
        loadCaseFile: (relativePath, field) => {
            assert.equal(relativePath, './fixtures/input.sample.json');
            assert.equal(field, 'inputsFile');
            return {request: {name: 'loaded'}};
        },
    });

    assert.equal(parsed.type, 'workflow');
    assert.deepEqual(parsed.workflow, {name: 'sample-workflow'});
    assert.deepEqual(parsed.inputs, {request: {name: 'loaded'}});
});

void test('parseEvalCase rejects non-colocated and legacy workflow references', () => {
    const workflowCase = {
        id: 'workflow-case',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        checks: [{kind: 'envelope_success'}],
    };
    assert.throws(
        () => parseEvalCase(workflowCase),
        /must be colocated under their owning workflow evals directory/u,
    );
    assert.throws(() => parseEvalCase({
        ...workflowCase,
        workflow: {name: 'other-workflow'},
    }, {workflowOwnerName: 'sample-workflow'}));
    assert.throws(() => parseEvalCase({
        ...workflowCase,
        workflow: {source: 'builtIn', name: 'legacy'},
    }, {workflowOwnerName: 'sample-workflow'}));
});

void test('parseEvalCase rejects removed workflowLifecycle cases', () => {
    assert.throws(() => parseEvalCase({
        id: 'lifecycle-case',
        description: 'd',
        type: 'workflowLifecycle',
        matrix: {targets: ['runtime']},
        scenario: 'safe-replay',
        workflow: {source: 'builtIn', name: 'legacy'},
        checks: [{kind: 'run', status: 'completed'}],
    }));
});

void test('parseEvalCase enforces workflow input and generic-check bounds', () => {
    const base = {
        id: 'workflow-case',
        description: 'd',
        type: 'workflow',
        matrix: {providers: ['codex']},
        workflow: 'self',
        checks: [{kind: 'envelope_success'}],
    };
    assert.throws(() => parseEvalCase({
        ...base,
        inputs: {ok: true},
        inputsFile: './input.json',
    }, {workflowOwnerName: 'sample-workflow'}), /mutually exclusive/u);
    assert.throws(() => parseEvalCase({
        ...base,
        inputsFile: '/tmp/input.json',
    }, {workflowOwnerName: 'sample-workflow'}), /relative path/u);
    assert.throws(() => parseEvalCase({
        ...base,
        inputs: {value: Number.POSITIVE_INFINITY},
    }, {workflowOwnerName: 'sample-workflow'}));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{kind: 'output_field_matches', field: 'value', pattern: '['}],
    }, {workflowOwnerName: 'sample-workflow'}), /valid regular expression/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'workflow_step_output_collection_contains',
            stepId: 'check-report',
            field: 'results',
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /requires where/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{kind: 'workflow_outcome', status: 'launch_failed'}],
    }, {workflowOwnerName: 'sample-workflow'}), /require an exact errorCode/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'workflow_outcome',
            status: 'completed',
            errorCode: 'unexpected_error',
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /cannot declare an error code/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'workflow_outcome',
            status: 'launch_failed',
            errorCode: 'input_validation_failed',
            errorCategory: 'validation',
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /do not have a runtime error category/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'prompt_cache',
            expectedSystemPromptSha256: `sha256:${'a'.repeat(64)}`,
            minCachedInputTokens: 1,
        }],
    }, {workflowOwnerName: 'sample-workflow'}));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'prompt_cache',
            expectedSystemPromptSha256: 'a'.repeat(64),
            minCachedInputTokens: 0,
        }],
    }, {workflowOwnerName: 'sample-workflow'}));
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'prompt_cache',
            workflowNodeId: 'invalid node',
            expectedSystemPromptSha256: 'a'.repeat(64),
            minCachedInputTokens: 1,
        }],
    }, {workflowOwnerName: 'sample-workflow'}));
    assert.throws(() => parseEvalCase({
        ...base,
        trials: 2,
        checks: [{
            kind: 'prompt_cache',
            expectedSystemPromptSha256: 'a'.repeat(64),
            minCachedInputTokens: 1,
            fromTrial: 2,
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /fromTrial must be less than trials/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'prompt_cache',
            expectedSystemPromptSha256: 'a'.repeat(64),
            expectedCompiledInstructionsCharCount: 1_024,
            minCachedInputTokens: 1,
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /requires expectedCompiledInstructionsSha256/u);
    assert.throws(() => parseEvalCase({
        ...base,
        checks: [{
            kind: 'prompt_cache',
            expectedSystemPromptSha256: 'a'.repeat(64),
            expectedResponseContractCharCount: 256,
            minCachedInputTokens: 1,
        }],
    }, {workflowOwnerName: 'sample-workflow'}), /requires expectedResponseContractSha256/u);
    assert.doesNotThrow(() => parseEvalCase({
        ...base,
        checks: [
            {kind: 'envelope_success', expected: false},
            {
                kind: 'workflow_outcome',
                status: 'failed',
                errorCode: 'sample_failed',
                errorCategory: 'execution',
            },
        ],
    }, {workflowOwnerName: 'sample-workflow'}));
});

void test('parseEvalCase rejects invalid providers and count bounds', () => {
    assert.doesNotThrow(() => parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'p',
            checks: [{
                kind: 'tool_called',
                tool: 'eval_fetch_widget',
                argsMatchRegex: {widgetId: '^feature/{{widgetId}}-[a-f0-9]{4}$'},
            }],
        }],
    })));
    assert.throws(() => parseEvalCase(minimalAgentCase({
        matrix: {agents: ['eval-cli'], providers: ['openai']},
    })));
    assert.throws(() => parseEvalCase(minimalAgentCase({
        matrix: {agents: ['eval-cli'], providers: ['codex', 'codex']},
    })), /providers must not contain duplicates/u);
    assert.throws(() => parseEvalCase(minimalAgentCase({
        matrix: {agents: ['eval-cli', 'eval-cli'], providers: ['codex']},
    })), /agents must not contain duplicates/u);
    assert.throws(() => parseEvalCase(minimalAgentCase({
        matrix: {
            agents: Array.from({length: 33}, (_, index) => `eval-${index}`),
            providers: ['codex'],
        },
    })));
    assert.throws(() => parseEvalCase(minimalAgentCase({
        timeoutMs: 3_600_001,
    })));
    assert.throws(() => parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'p',
            checks: [{
                kind: 'tool_called',
                tool: 'eval_fetch_widget',
                argsMatchRegex: {widgetId: '['},
            }],
        }],
    })), /valid regular expression/u);
    assert.throws(() => parseEvalCase(minimalAgentCase({
        steps: [{
            prompt: 'p',
            checks: [{
                kind: 'tool_called',
                tool: 'eval_fetch_widget',
                minTimes: 2,
                maxTimes: 1,
            }],
        }],
    })));
});

void test('parseEvalCase defaults status to active and accepts a pending specification', () => {
    assert.equal(parseEvalCase(minimalAgentCase()).status, 'active');
    assert.equal(parseEvalCase(minimalAgentCase({status: 'pending'})).status, 'pending');
    assert.throws(
        () => parseEvalCase(minimalAgentCase({status: 'skipped'})),
        /status/u,
    );

    // The flag has to reach every case type, or a pending workflow case — the
    // reason it exists — could not be expressed.
    const workflowCase = parseEvalCase(
        {
            id: 'pending-workflow',
            description: 'd',
            type: 'workflow',
            status: 'pending',
            matrix: {providers: ['codex']},
            workflow: 'self',
            checks: [{kind: 'envelope_success'}],
        },
        {workflowOwnerName: 'review'},
    );
    assert.equal(workflowCase.status, 'pending');
    assert.equal(
        parseEvalCase(
            {
                id: 'active-workflow',
                description: 'd',
                type: 'workflow',
                matrix: {providers: ['codex']},
                workflow: 'self',
                checks: [{kind: 'envelope_success'}],
            },
            {workflowOwnerName: 'review'},
        ).status,
        'active',
    );
});
