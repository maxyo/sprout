import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowRunReportViewService,
    definitionNameFromScope,
} from '../../../src/features/channels/core/workflow-run-report-view.service';
import {pendingLabel} from '../../../src/features/channels/core/workflow-run-report';
import type {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import type {
    WorkflowRunScopeStepStates,
    WorkflowStepStateService,
} from '../../../src/features/workflows/runtime/workflow-step-state.service';
import type {
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';

type InspectionStep = {
    workflowName: string;
    stepId: string;
    ordinal: number;
    kind: string;
    dependencies: string[];
    effectKinds: string[];
    presentation: {kind: 'other'};
};

function inspection(
    definitions: {workflowName: string; steps: InspectionStep[]}[],
    display: {workflowDisplayName?: string | null; workflowDescription?: string | null} = {},
): unknown {
    return {
        definitions,
        workflowDisplayName: display.workflowDisplayName ?? null,
        workflowDescription: display.workflowDescription ?? null,
    };
}

function definition(workflowName: string, steps: [string, string][]): {
    workflowName: string;
    steps: InspectionStep[];
} {
    return {
        workflowName,
        steps: steps.map(([stepId, kind], ordinal) => ({
            workflowName,
            stepId,
            ordinal,
            kind,
            dependencies: [],
            effectKinds: [],
            presentation: {kind: 'other'},
        })),
    };
}

function run(overrides: Partial<WorkflowRunEntity> = {}): WorkflowRunEntity {
    return {
        id: 'run-1',
        workflowName: 'develop',
        status: 'running',
        completionSequence: 0,
        error: null,
        pendingPromptJson: null,
        startedAt: new Date('2026-08-11T10:00:00.000Z'),
        finishedAt: null,
        createdByUserId: 'U1',
        ...overrides,
    } as WorkflowRunEntity;
}

function buildService(input: {
    run: WorkflowRunEntity | null;
    scopes: WorkflowRunScopeStepStates[];
    inspection: unknown;
    truncated?: boolean;
}): WorkflowRunReportViewService {
    const runs = {
        findOne: async () => Promise.resolve(input.run),
    } as unknown as Parameters<typeof makeService>[0];
    return makeService(
        runs,
        {listExecutionsForRunScopes: async () => Promise.resolve(input.scopes), listExecutionPageForRunScopes: async () => ({scopes: input.scopes, truncated: input.truncated ?? false})},
        {getRunInspection: async () => Promise.resolve(input.inspection)},
    );
}

function makeService(
    runs: object,
    stepStates: object,
    launcher: object,
): WorkflowRunReportViewService {
    return new WorkflowRunReportViewService(
        runs as never,
        {find: async () => Promise.resolve([])} as never,
        emptyWaitRequestsRepository() as never,
        stepStates as unknown as WorkflowStepStateService,
        launcher as unknown as WorkflowEngineLaunchService,
        {listChildren: async () => Promise.resolve([])} as never,
    );
}

function emptyWaitRequestsRepository(): object {
    const builder = {
        where: () => builder,
        andWhere: () => builder,
        orderBy: () => builder,
        addOrderBy: () => builder,
        take: () => builder,
        getMany: async () => Promise.resolve([]),
    };
    return {createQueryBuilder: () => builder};
}

function scopeStates(
    stateScope: string,
    steps: [string, WorkflowRunScopeStepStates['steps'][number]['status']][],
): WorkflowRunScopeStepStates {
    return {
        stateScope,
        steps: steps.map(([stepId, status]) => ({
            stepId,
            stepType: 'function',
            attempt: 1,
            status,
            outcome: null,
            error: null,
            durationMs: status === 'completed' || status === 'failed' ? 1_000 : null,
            startedAt: new Date('2026-08-11T10:00:00.000Z'),
            finishedAt: null,
        })),
    };
}

void test('steps observed in a scope are matched against that scope definition by step id', async () => {
    const service = buildService({
        run: run(),
        scopes: [scopeStates('develop', [['observe', 'completed'], ['implement', 'started']])],
        inspection: inspection([definition('develop', [
            ['observe', 'function'],
            ['implement', 'workflow'],
            ['audit', 'workflow'],
        ])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.ok(view);
    assert.deepEqual(
        view.steps.map((step) => [step.stepId, step.status]),
        [['observe', 'completed'], ['implement', 'started'], ['audit', 'pending']],
    );
    assert.deepEqual(view.totals, {total: 3, completed: 1, failed: 0, active: 1, pending: 1});
});

void test('report step carries the observed outcome of a completed step', async () => {
    const scope = scopeStates('develop', [['observe', 'completed'], ['implement', 'completed']]);
    const [publication, applied] = scope.steps;
    assert.ok(publication && applied);
    publication.outcome = 'recovery_required';
    applied.outcome = 'applied';
    const service = buildService({
        run: run(),
        scopes: [scope],
        inspection: inspection([definition('develop', [
            ['observe', 'function'],
            ['implement', 'function'],
        ])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.deepEqual(
        view?.steps.map((step) => [step.stepId, step.status, step.outcome]),
        [
            ['observe', 'completed', 'recovery_required'],
            ['implement', 'completed', 'applied'],
        ],
    );
});

void test('root steps are present as pending before the first step starts', async () => {
    const service = buildService({
        run: run(),
        scopes: [],
        inspection: inspection([definition('develop', [
            ['observe', 'function'],
            ['implement', 'workflow'],
        ])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.deepEqual(
        view?.steps.map((step) => [step.stepId, step.status]),
        [['observe', 'pending'], ['implement', 'pending']],
    );
});

void test('a capped state page is visibly incomplete and never fabricates pending status for missing observations', async () => {
    const service = buildService({run: run(), truncated: true,
        scopes: [scopeStates('develop', [['observe', 'completed']]), scopeStates('child@one', [['inspect', 'completed']])],
        inspection: inspection([definition('develop', [['observe', 'function'], ['later', 'function']]), definition('child', [['inspect', 'function']])]),
    });
    const report = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});
    assert.equal(report?.truncated, true);
    assert.deepEqual(report?.steps.map(step => [step.stepId, step.status]), [['observe', 'completed'], ['inspect', 'completed']]);
    assert.equal(report?.totals.pending, 0);
});

void test('the presentation cap reports omitted later scopes when a preceding scope fills exactly 200 rows', async () => {
    const rootSteps: [string, 'completed'][] = Array.from({length: 200}, (_, index) => [`step-${index}`, 'completed']);
    const service = buildService({run: run(), scopes: [scopeStates('develop', rootSteps), scopeStates('zchild@one', [['last', 'completed']])], inspection: inspection([])});
    const report = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});
    assert.equal(report?.steps.length, 200);
    assert.equal(report?.truncated, true);
});

void test('dynamic report uses the authored display name and description', async () => {
    const service = buildService({
        run: run({workflowName: `dynamic-${'a'.repeat(64)}`}),
        scopes: [],
        inspection: inspection([], {
            workflowDisplayName: 'Проверка GitLab-проекта',
            workflowDescription: 'Проверяет доступ и структуру репозитория.',
        }),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.equal(view?.workflowName, 'Проверка GitLab-проекта');
    assert.equal(view?.workflowDescription, 'Проверяет доступ и структуру репозитория.');
});

void test('recovery report exposes the validated reconciliation descriptor', async () => {
    const recovery = {
        reason: 'Publication outcome is ambiguous.',
        actionId: 'publish-release',
        reconciliationRequired: true,
        authoritativeLookup: 'gitlab:get-release-by-tag',
    } as const;
    const service = buildService({
        run: run({
            status: 'recovery_required',
            completionSequence: 1,
            error: 'Publication requires reconciliation.',
            recoveryJson: JSON.stringify(recovery),
            finishedAt: new Date('2026-08-11T10:01:00.000Z'),
        }),
        scopes: [],
        inspection: inspection([definition('develop', [['publish', 'function']])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.deepEqual(view?.recovery, recovery);
});

void test('invalid recovery metadata does not make the whole report unavailable', async () => {
    const service = buildService({
        run: run({
            status: 'recovery_required',
            completionSequence: 1,
            error: 'Publication requires reconciliation.',
            recoveryJson: '{invalid',
            finishedAt: new Date('2026-08-11T10:01:00.000Z'),
        }),
        scopes: [],
        inspection: inspection([definition('develop', [['publish', 'function']])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.equal(view?.status, 'recovery_required');
    assert.equal(view?.recovery, null);
});

void test('workflow report projects generic active approvals with redacted parameters', async () => {
    const waitBuilder = {
        where: () => waitBuilder,
        andWhere: () => waitBuilder,
        orderBy: () => waitBuilder,
        addOrderBy: () => waitBuilder,
        take: () => waitBuilder,
        getMany: async () => Promise.resolve([
            {
                id: 'approval-1',
                approvalLevel: 'critical',
                status: 'active',
                updatedAt: new Date('2026-08-11T10:00:00.000Z'),
                promptJson: JSON.stringify({
                    toolName: 'maintenance.retry',
                    args: {token: 'raw-secret', issueKey: 'SP-1'},
                }),
            },
            {
                id: 'approval-2',
                approvalLevel: 'normal',
                status: 'rejected',
                updatedAt: new Date('2026-08-11T10:01:00.000Z'),
                promptJson: JSON.stringify({
                    toolName: 'maintenance.publish',
                    args: {issueKey: 'SP-2'},
                }),
            },
            {
                id: 'approval-policy',
                approvalLevel: 'normal',
                status: 'resumed',
                updatedAt: new Date('2026-08-11T10:02:00.000Z'),
                promptJson: JSON.stringify({
                    toolName: 'maintenance.read',
                    args: {},
                }),
            },
        ]),
    };
    const eventBuilder = {
        where: () => eventBuilder,
        andWhere: () => eventBuilder,
        orderBy: () => eventBuilder,
        getMany: async () => Promise.resolve([
            {
                waitRequestId: 'approval-2',
                sequence: 2,
                type: 'wait_request.rejected',
                action: 'reject',
                payloadJson: JSON.stringify({comment: 'Use staging first'}),
                createdAt: new Date('2026-08-11T10:01:00.000Z'),
            },
            {
                waitRequestId: 'approval-policy',
                sequence: 1,
                type: 'wait_request.resumed',
                action: 'approve',
                payloadJson: JSON.stringify({source: 'policy'}),
                createdAt: new Date('2026-08-11T10:02:00.000Z'),
            },
        ]),
    };
    const service = new WorkflowRunReportViewService(
        {findOne: async () => Promise.resolve(run({status: 'waiting'}))} as never,
        {find: async () => Promise.resolve([])} as never,
        {
            createQueryBuilder: () => waitBuilder,
            manager: {getRepository: () => ({createQueryBuilder: () => eventBuilder})},
        } as never,
        {listExecutionsForRunScopes: async () => Promise.resolve([]), listExecutionPageForRunScopes: async () => ({scopes: [], truncated: false})} as never,
        {
            getRunInspection: async () => Promise.resolve(inspection([])),
        } as never,
        {listChildren: async () => Promise.resolve([])} as never,
    );

    const report = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.equal(report?.approvals[0]?.actionName, 'maintenance.retry');
    assert.match(report?.approvals[0]?.paramsSummary ?? '', /SP-1/u);
    assert.doesNotMatch(report?.approvals[0]?.paramsSummary ?? '', /raw-secret/u);
    assert.match(report?.approvals[0]?.paramsSummary ?? '', /redacted/ui);
    assert.equal(report?.approvals[1]?.status, 'commented');
    assert.equal(report?.approvals[1]?.comment, 'Use staging first');
    assert.equal(report?.approvals.length, 2);
});

void test('step details are loaded through the access-checked inspection and include output', async () => {
    const service = makeService(
        {},
        {
            getExecutionForStep: async () => Promise.resolve({
                stepId: 'observe',
                stepType: 'function',
                stepAttemptId: 42,
                stepAttemptIds: [41, 42],
                attempt: 2,
                status: 'completed',
                input: {repository: 'sprout'},
                output: {accessible: true},
                error: null,
                durationMs: 1_000,
                startedAt: new Date('2026-08-11T10:00:00.000Z'),
                completedAt: new Date('2026-08-11T10:00:01.000Z'),
                finishedAt: new Date('2026-08-11T10:00:01.000Z'),
                idempotencyKey: null,
                metadata: {provider: 'gitlab'},
            }),
        },
        {
            getRunInspection: async () => Promise.resolve({
                runId: 'run-1',
                workflowName: `dynamic-${'a'.repeat(64)}`,
                workflowDisplayName: 'Проверка GitLab-проекта',
                workflowDescription: 'Проверяет доступ и структуру репозитория.',
                definitions: [definition('dynamic-root', [['observe', 'function']])],
            }),
        },
    );

    const details = await service.buildStepDetails({
        workflowRunId: 'run-1',
        requesterUserId: 'U1',
        stateScope: 'dynamic-root',
        stepId: 'observe',
    });

    assert.equal(details?.workflowName, 'Проверка GitLab-проекта');
    assert.equal(details?.attempt, 2);
    assert.equal(details?.outputJson, '{\n  "accessible": true\n}');
    assert.equal(details?.inputJson, '{\n  "repository": "sprout"\n}');
    assert.equal('metadataJson' in (details ?? {}), false);
});

void test('agent details sum tokens across step attempts and recover missing totals', async () => {
    let tokenQuery: unknown = null;
    const service = new WorkflowRunReportViewService(
        {} as never,
        {
            find: async (options: unknown) => {
                tokenQuery = options;
                return Promise.resolve([{
                    inputTokens: 50,
                    cachedInputTokens: 10,
                    outputTokens: 10,
                    totalTokens: null,
                }, {
                    inputTokens: 120,
                    cachedInputTokens: 20,
                    outputTokens: 30,
                    totalTokens: null,
                }]);
            },
        } as never,
        emptyWaitRequestsRepository() as never,
        {
            getExecutionForStep: async () => Promise.resolve({
                stepAttemptId: 77,
                stepAttemptIds: [76, 77],
                stepId: 'author',
                stepType: 'agent',
                attempt: 1,
                status: 'completed',
                input: {task: 'implement'},
                output: {summary: 'done'},
                error: null,
                durationMs: 1_000,
                startedAt: new Date('2026-08-11T10:00:00.000Z'),
                completedAt: new Date('2026-08-11T10:00:01.000Z'),
                finishedAt: new Date('2026-08-11T10:00:01.000Z'),
                idempotencyKey: 'attempt-77',
                metadata: {},
            }),
        } as never,
        {
            getRunInspection: async () => Promise.resolve({
                runId: 'run-1',
                workflowName: 'implement-change',
                workflowDisplayName: null,
                workflowDescription: null,
                definitions: [{
                    workflowName: 'implement-change',
                    steps: [{
                        workflowName: 'implement-change',
                        stepId: 'author',
                        ordinal: 0,
                        kind: 'agent',
                        dependencies: [],
                        effectKinds: ['model_call'],
                        presentation: {
                            kind: 'agent',
                            agentName: 'change-author',
                            provider: 'openai',
                            model: 'gpt-5.6-sol',
                            reasoningEffort: 'high',
                            systemPrompt: 'Implement the approved change.',
                            tools: ['mcpls', 'apply_patch'],
                            integrations: [{
                                workflowAlias: 'source',
                                provider: 'gitlab',
                                ownerKind: 'team',
                                alias: 'stage',
                                accountId: 'reviewer',
                                credentialOwnerUserId: 'U1',
                            }],
                            storages: [{
                                name: 'repository',
                                target: '/workspace/repository',
                                access: 'readWrite',
                            }],
                        },
                    }],
                }],
            }),
        } as never,
        {listChildren: async () => Promise.resolve([])} as never,
    );

    const details = await service.buildStepDetails({
        workflowRunId: 'run-1',
        requesterUserId: 'U1',
        stateScope: 'implement-change',
        stepId: 'author',
    });

    assert.equal(details?.presentation.kind, 'agent');
    if (details?.presentation.kind !== 'agent') return;
    assert.deepEqual(details.presentation.tokens, {
        input: 170,
        cachedInput: 30,
        output: 40,
        total: 210,
    });
    assert.equal(details.presentation.systemPrompt, 'Implement the approved change.');
    assert.deepEqual(details.presentation.integrations, [{
        workflowAlias: 'source',
        provider: 'gitlab',
        ownerKind: 'team',
        alias: 'stage',
        accountId: 'reviewer',
        credentialOwnerUserId: 'U1',
    }]);
    assert.deepEqual(tokenQuery, {
        where: [
            {workflowStepAttemptId: 76},
            {workflowStepAttemptId: 77},
        ],
        order: {id: 'ASC'},
    });
});

void test('step details are unavailable when the requester cannot inspect the run', async () => {
    const service = makeService(
        {},
        {getExecutionForStep: async () => assert.fail('step state must not be read')},
        {getRunInspection: async () => Promise.resolve(null)},
    );

    assert.equal(await service.buildStepDetails({
        workflowRunId: 'run-1',
        requesterUserId: 'intruder',
        stateScope: 'dynamic-root',
        stepId: 'observe',
    }), null);
});

void test('nested scope maps back to its definition through the @ separator', async () => {
    // Inline child workflows share the run id but execute under `<definition>@<hash>`, so the
    // definition has to be recovered from the scope prefix or every nested step reads as pending.
    const nestedScope = 'implement-change@a1b2c3d4e5f6a7b8c9d0e1f2';
    const service = buildService({
        run: run(),
        scopes: [
            scopeStates('develop', [['observe', 'completed']]),
            scopeStates(nestedScope, [['author', 'completed'], ['validate', 'started']]),
        ],
        inspection: inspection([
            definition('develop', [['observe', 'tool']]),
            definition('implement-change', [
                ['author', 'agent'],
                ['validate', 'tool'],
                ['push', 'tool'],
            ]),
        ]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.ok(view);
    const nested = view.steps.filter((step) => step.stateScope === nestedScope);
    assert.deepEqual(
        nested.map((step) => [step.stepId, step.status]),
        [['author', 'completed'], ['validate', 'started'], ['push', 'pending']],
    );
    assert.equal(nested[0]?.definitionName, 'implement-change');
});

void test('a forEach definition observed under several scopes yields a section per scope', async () => {
    const service = buildService({
        run: run(),
        scopes: [
            scopeStates('review-one@1111111111111111111111aa', [['scan', 'completed']]),
            scopeStates('review-one@2222222222222222222222bb', [['scan', 'started']]),
        ],
        inspection: inspection([definition('review-one', [['scan', 'agent']])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.ok(view);
    assert.equal(view.steps.length, 2);
    assert.equal(new Set(view.steps.map((step) => step.stateScope)).size, 2);
    assert.deepEqual(view.steps.map((step) => step.definitionName), ['review-one', 'review-one']);
});

void test('inaccessible run yields null rather than a redacted view', async () => {
    const service = buildService({
        run: run(),
        scopes: [],
        inspection: null,
    });
    assert.equal(await service.build({workflowRunId: 'run-1', requesterUserId: 'intruder'}), null);
});

void test('missing run yields null', async () => {
    const service = buildService({run: null, scopes: [], inspection: inspection([])});
    assert.equal(await service.build({workflowRunId: 'gone', requesterUserId: 'U1'}), null);
});

void test('unreadable launch metadata degrades to observed steps instead of failing', async () => {
    const service = makeService(
        {findOne: async () => Promise.resolve(run())},
        {
            listExecutionPageForRunScopes: async () => ({scopes: [
                scopeStates('develop', [['observe', 'completed']]),
            ], truncated: false}),
        },
        {
            getRunInspection: async () => {
                throw new Error('launch metadata cannot be inspected');
            },
            getResultEnvelope: async () => ({runId: 'run-1'}),
        },
    );

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.ok(view);
    assert.equal(view.graphUnavailable, true);
    assert.deepEqual(view.steps.map((step) => step.stepId), ['observe']);
});

void test('step errors are truncated into the bounded summary field', async () => {
    const scope = scopeStates('develop', [['observe', 'failed']]);
    const failing = scope.steps[0];
    assert.ok(failing);
    failing.error = 'x'.repeat(900);
    const service = buildService({
        run: run({status: 'failed', error: 'y'.repeat(900)}),
        scopes: [scope],
        inspection: inspection([definition('develop', [['observe', 'function']])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.ok(view);
    assert.ok((view.errorSummary?.length ?? 0) <= 300);
    assert.ok((view.steps[0]?.errorSummary?.length ?? 0) <= 300);
});

void test('pending wait prompts are classified without rendering their contents', async () => {
    const cases: [string, string][] = [
        ['{"kind":"question_set","questionSetId":"qs-1","questionSetRevision":2,"questions":[1,2]}', 'questions'],
        ['{"kind":"action_set_approval","request":{"secret":"x"}}', 'approval'],
        ['{"kind":"package_action_approval"}', 'approval'],
        ['{"kind":"dynamic_workflow_launch_approval"}', 'approval'],
        ['{"kind":"action_set_pending"}', 'external'],
        ['{"kind":"persisted_children"}', 'children'],
        ['{"kind":"persisted_child"}', 'children'],
        ['{"kind":"something_new"}', 'unknown'],
        ['not json', 'unknown'],
    ];
    for (const [pendingPromptJson, expected] of cases) {
        const service = buildService({
            run: run({status: 'waiting', pendingPromptJson}),
            scopes: [],
            inspection: inspection([definition('develop', [])]),
        });
        const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});
        assert.equal(view?.pendingPrompt?.kind, expected, pendingPromptJson);
        assert.equal(
            JSON.stringify(view?.pendingPrompt).includes('secret'),
            false,
            'wait prompt contents must not reach the view',
        );
    }
});

void test('question prompt classification carries only the answerable tuple', async () => {
    const service = buildService({
        run: run({
            status: 'waiting',
            pendingPromptJson: JSON.stringify({
                kind: 'question_set',
                questionSetId: 'qs-1',
                questionSetRevision: 3,
                questions: [{id: 'a', prompt: 'secret prompt text'}],
                waitRequestIds: ['w-1'],
            }),
        }),
        scopes: [],
        inspection: inspection([definition('develop', [])]),
    });

    const view = await service.build({workflowRunId: 'run-1', requesterUserId: 'U1'});

    assert.deepEqual(view?.pendingPrompt, {
        kind: 'questions',
        questionSetId: 'qs-1',
        questionSetRevision: 3,
        questionCount: 1,
        inThread: false,
    });
});

void test('scope prefix extraction handles root and nested scopes', () => {
    assert.equal(definitionNameFromScope('develop'), 'develop');
    assert.equal(definitionNameFromScope('implement-change@abc123'), 'implement-change');
    assert.equal(definitionNameFromScope('a@b@c'), 'a');
});


void test('step payload remains accessible through the read fence when launch metadata cannot render', async () => {
    let reads = 0;
    const service = makeService({findOne: async () => run()}, {
        getPayloadForStep: async () => { reads++; return {value: {reason: 'unresolved_plan_requirements'}}; },
    }, {
        getRunInspection: async () => { throw new Error('immutable metadata mismatch'); },
        getResultEnvelope: async (id: string, userId: string) => userId === 'U1' ? {runId: id} : null,
    });
    const query = {workflowRunId: 'run-1', stateScope: 'develop', stepId: 'gate', field: 'output' as const};
    assert.deepEqual(await service.buildStepPayload({...query, requesterUserId: 'U1'}), {value: {reason: 'unresolved_plan_requirements'}});
    assert.equal(await service.buildStepPayload({...query, requesterUserId: 'outsider'}), null);
    assert.equal(reads, 1);
    assert.equal(await service.build({workflowRunId: 'run-1', requesterUserId: 'outsider'}), null);
});

void test('authorized step details degrade to observed state when the static graph is unreadable', async () => {
    const service = makeService({findOne: async () => run()}, {
        getExecutionForStep: async () => ({
            stepId: 'gate', stepType: 'value', stepAttemptIds: [1], attempt: 1, status: 'completed',
            input: null, output: {required: true}, error: null, durationMs: 4,
            startedAt: new Date('2026-08-11T10:00:00.000Z'), finishedAt: new Date('2026-08-11T10:00:00.004Z'),
        }),
    }, {
        getRunInspection: async () => { throw new Error('immutable metadata mismatch'); },
        getResultEnvelope: async () => ({runId: 'run-1'}),
    });
    const details = await service.buildStepDetails({workflowRunId: 'run-1', requesterUserId: 'U1', stateScope: 'develop', stepId: 'gate'});
    assert.equal(details?.status, 'completed');
    assert.equal(details?.outputJson, '{\n  "required": true\n}');
    assert.deepEqual(details?.presentation, {kind: 'other'});
});

void test('a run whose dialog waits in its thread reports "ждёт ответа в треде"', async () => {
    const replyMode = buildService({
        run: run({
            status: 'waiting',
            pendingPromptJson: JSON.stringify({
                kind: 'question_set',
                questionSetId: 'qs-1',
                questionSetRevision: 1,
                questions: [{id: 'reply', prompt: 'Which service?'}],
                mode: 'reply',
            }),
        }),
        scopes: [],
        inspection: inspection([definition('develop', [])]),
    });
    const child = await replyMode.build({workflowRunId: 'run-1', requesterUserId: 'U1'});
    assert.equal(child?.pendingPrompt?.kind === 'questions' && child.pendingPrompt.inThread, true);
    assert.ok(child?.pendingPrompt);
    assert.equal(pendingLabel(child.pendingPrompt), 'Ждёт ответа в треде');

    const root = new WorkflowRunReportViewService(
        {findOne: async () => Promise.resolve(run({
            status: 'waiting',
            pendingPromptJson: JSON.stringify({kind: 'persisted_child', stepId: 'interview'}),
        }))} as never,
        {find: async () => Promise.resolve([])} as never,
        emptyWaitRequestsRepository() as never,
        {listExecutionPageForRunScopes: async () => ({scopes: [], truncated: false})} as never,
        {getRunInspection: async () => Promise.resolve(inspection([definition('develop', [])]))} as never,
        {listChildren: async () => Promise.resolve([])} as never,
        {isWaitingForThreadReply: async (runId: string) => Promise.resolve(runId === 'run-1')} as never,
    );
    const view = await root.build({workflowRunId: 'run-1', requesterUserId: 'U1'});
    assert.deepEqual(view?.pendingPrompt, {kind: 'thread_reply'});
});
