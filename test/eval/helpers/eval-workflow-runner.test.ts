import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {FindOperator} from 'typeorm';
import type {EvalWorkflowCheckpointSpec, EvalWorkflowCheckpointObservation, EvalWorkflowCheckpointCleanup} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import type {EvalWorkflowRunResponse} from './eval-client';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const RUNNER_MODULE_PATH = path.join(
    OVERLAY_EVAL_ROOT,
    'eval-workflow-runner.ts',
);

type WorkflowRequest = {
    workflowName: string;
    inputs: Record<string, unknown>;
    provider: 'codex' | 'claude';
    runtimeMode: 'configured' | 'agent';
    credentialKind: 'openai_api_key' | 'anthropic_api_key';
    userId?: string;
    checkpoint?: EvalWorkflowCheckpointSpec;
    agentOutputs?: Record<string, Record<string, unknown>>;
    initialAgentOutputs?: Record<string, Record<string, unknown>>;
};

type EvalWorkflowRunnerInstance = {
    run(request: WorkflowRequest, signal?: AbortSignal): Promise<unknown>;
};

type EvalWorkflowApprovalRunnerInstance = EvalWorkflowRunnerInstance & {
    answerPendingApprovals(userId: string, approvalScriptId: string): Promise<void>;
};

type EvalWorkflowRunnerConstructor = new (...args: unknown[]) => EvalWorkflowRunnerInstance;

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

type CheckpointService = {
    observe(root: string, user: string, spec: EvalWorkflowCheckpointSpec): Promise<EvalWorkflowCheckpointObservation | null>;
    cleanupState(observation: EvalWorkflowCheckpointObservation): Promise<EvalWorkflowCheckpointCleanup>;
};
let CheckpointService: new (...args: unknown[]) => CheckpointService;
let EvalWorkflowRunner: EvalWorkflowRunnerConstructor;
let parseWorkflowRequest: (input: unknown) => unknown;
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
                const rewrittenRequest = path.join(
                    REPOSITORY_ROOT,
                    targetRoot,
                    request.slice(prefix.length),
                );
                return originalResolveFilename(rewrittenRequest, parent, isMain, options);
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    const runnerModule = require(RUNNER_MODULE_PATH) as {
        EvalWorkflowRunner: EvalWorkflowRunnerConstructor;
        EvalWorkflowRunRequestSchema: {parse(input: unknown): unknown};
    };
    CheckpointService = (require(path.join(OVERLAY_EVAL_ROOT, 'eval-workflow-checkpoint.service.ts')) as {EvalWorkflowCheckpointService: typeof CheckpointService}).EvalWorkflowCheckpointService;
    EvalWorkflowRunner = runnerModule.EvalWorkflowRunner;
    parseWorkflowRequest = (input) => runnerModule.EvalWorkflowRunRequestSchema.parse(input);
});

after(() => {
    delete require.cache[RUNNER_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('workflow request keeps first-only outputs distinct and validates their value shape', () => {
    const request = {workflowName: 'plan-task', inputs: {}, provider: 'claude', runtimeMode: 'agent',
        credentialKind: 'anthropic_api_key', initialAgentOutputs: {'technical-planner': {summary: 'Incomplete'}}};
    assert.doesNotThrow(() => parseWorkflowRequest(request));
    assert.throws(() => parseWorkflowRequest({...request,
        agentOutputs: {'technical-planner': {summary: 'Always scripted'}}}), /must not overlap/u);
    assert.throws(() => parseWorkflowRequest({...request,
        initialAgentOutputs: {'technical-planner': {callback: () => 'not a workflow value'}}}));
});

void test('EvalWorkflowRunner cancels a launch that lacks a catalog workflow config id', async () => {
    let cancelledRun:
        | {userId: string; runId: string}
        | null = null;
    const scriptedRegistrations: {
        userId: string; outputs: Record<string, unknown>; initialOutputs?: Record<string, unknown>;
    }[] = [];
    const scriptedReleases: string[] = [];
    let launchConstraints: Record<string, unknown> | null = null;
    let launchRequest: Record<string, unknown> | null = null;
    let preparedCredentialReference: Record<string, unknown> | null = null;

    const runner = new EvalWorkflowRunner(
        {
            launchEvaluationWorkflow: async (
                request: Record<string, unknown>,
                _authority: unknown,
                constraints: Record<string, unknown>,
            ) => {
                launchRequest = request;
                launchConstraints = constraints;
                return {
                workflowName: 'sample-workflow',
                workflowConfigId: null,
                catalogSnapshotId: 'snapshot-1',
                acceptedInputs: {},
                runtimePolicy: {network: {kind: 'open'}},
                modelDecisions: [{
                    provider: 'openai',
                    profile: 'eval-profile',
                    runtimeMode: 'agent',
                }],
                envelope: {
                    runId: 'run-1',
                    status: 'queued',
                    output: null,
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                        workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                        executionEpoch: 1,
                        createdAt: '2026-08-10T00:00:00.000Z',
                        startedAt: null,
                        finishedAt: null,
                        durationMs: null,
                    },
                },
                };
            },
        },
        {
            cancelAccessibleRun: async (user: {id: string}, runId: string) => {
                cancelledRun = {userId: user.id, runId};
                return {ok: true};
            },
        },
        {
            preparePrincipal: async (reference: Record<string, unknown>) => {
                preparedCredentialReference = reference;
                return {
                    ownerUserId: 'eval:credential-owner:openai',
                    source: 'team',
                };
            },
        },
        {
            getOrCreateCanonical: async (userId: string) => ({id: userId}),
            findByUserId: async (userId: string) => ({id: userId}),
        },
        {
            getWorkflowAgentRuns: async () => ({agentRuns: [], truncated: false}),
        },
        {
            register: () => 'approval-script',
            consume: () => ({action: 'approved'}),
        },
        {
            register: (userId: string, outputs: Record<string, unknown>, initialOutputs?: Record<string, unknown>) => {
                scriptedRegistrations.push({userId, outputs, initialOutputs});
            },
            release: (userId: string) => {
                scriptedReleases.push(userId);
            },
            uses: () => ({}),
        },
        {},
        {},
        {},
    );

    await assert.rejects(
        runner.run({
            workflowName: 'sample-workflow',
            inputs: {},
            provider: 'codex',
            runtimeMode: 'agent',
            credentialKind: 'openai_api_key',
            userId: 'eval-user',
            agentOutputs: {'release-tagger': {nextVersion: '1.5.0'}},
            initialAgentOutputs: {'technical-planner': {summary: 'Incomplete first draft'}},
        }),
        /launched without a catalog workflow config id/u,
    );
    // A scripted answer belongs to exactly one run: it is registered under the
    // run's eval user and released even when the run fails.
    assert.deepEqual(scriptedRegistrations, [{
        userId: 'eval-user',
        outputs: {'release-tagger': {nextVersion: '1.5.0'}},
        initialOutputs: {'technical-planner': {summary: 'Incomplete first draft'}},
    }]);
    assert.deepEqual(scriptedReleases, ['eval-user']);
    assert.deepEqual(cancelledRun, {userId: 'eval-user', runId: 'run-1'});
    const capturedLaunchRequest = launchRequest as Record<string, unknown> | null;
    assert.equal(capturedLaunchRequest?.teamId, 'eval');
    const capturedConstraints = launchConstraints as Record<string, unknown> | null;
    assert.equal(capturedConstraints?.requiredRuntimeMode, 'agent');
    assert.deepEqual(preparedCredentialReference, {
        provider: 'codex',
        runtimeMode: 'agent',
        credentialKind: 'openai_api_key',
    });
});

void test('EvalWorkflowRunner resolves catalog launch and action approvals for its eval delivery', async () => {
    const consumed: string[] = [];
    const resolved: unknown[][] = [];
    let findOptions: unknown = null;
    const runner = new EvalWorkflowRunner(
        {},
        {},
        {},
        {},
        {},
        {
            consume: (scriptId: string) => {
                consumed.push(scriptId);
                return {action: 'approved'};
            },
        },
        {register: () => undefined, release: () => undefined, uses: () => ({})},
        {},
        {},
        {
            find: (options: unknown) => {
                findOptions = options;
                return [
                    evalWait({
                        id: 'launch-wait',
                        subjectKind: 'catalog_workflow_launch',
                        workflowRunId: 'run-1',
                    }),
                    evalWait({
                        id: 'action-wait',
                        subjectKind: 'workflow_action_set',
                        workflowRunId: 'child-run',
                    }),
                    // A persisted child's own launch card: it is its own root, so
                    // only the delivery thread ties it back to this run.
                    evalWait({
                        id: 'child-launch-wait',
                        subjectKind: 'catalog_workflow_launch',
                        workflowRunId: 'child-run',
                        rootWorkflowRunId: 'child-run',
                    }),
                ];
            },
        },
        {
            resolve: (...args: unknown[]) => {
                resolved.push(args);
                return 'resolved';
            },
        },
    ) as unknown as EvalWorkflowApprovalRunnerInstance;

    await runner.answerPendingApprovals('eval-user', 'approval-script');

    // Active approval cards are read as a whole and fenced by their delivery
    // thread, because a persisted child's launch card records that child as its
    // own root and no query by the launching run id can see it.
    assert.deepEqual(findOptions, {
        where: {type: 'approval', status: 'active'},
        take: 500,
    });
    assert.deepEqual(consumed, [
        'approval-script',
        'approval-script',
        'approval-script',
    ]);
    assert.deepEqual(resolved, [
        ['launch-wait', 'approve', 'eval-user', 'eval-approval-launch-wait'],
        ['action-wait', 'approve', 'eval-user', 'eval-approval-action-wait'],
        ['child-launch-wait', 'approve', 'eval-user', 'eval-approval-child-launch-wait'],
    ]);
});

void test('EvalWorkflowRunner ignores waits outside its approval run and delivery', async () => {
    const consumed: string[] = [];
    const resolved: unknown[][] = [];
    const runner = new EvalWorkflowRunner(
        {},
        {},
        {},
        {},
        {},
        {
            consume: (scriptId: string) => {
                consumed.push(scriptId);
                return {action: 'approved'};
            },
        },
        {register: () => undefined, release: () => undefined, uses: () => ({})},
        {},
        {},
        {
            find: () => [
                evalWait({id: 'other-script', approvalScriptId: 'other-script'}),
                evalWait({id: 'other-user', userId: 'other-user'}),
                evalWait({id: 'question', type: 'question'}),
                evalWait({id: 'unsupported-subject', subjectKind: 'question_set'}),
                evalWait({id: 'invalid-delivery', deliveryReferenceJson: '{'}),
            ],
        },
        {
            resolve: (...args: unknown[]) => {
                resolved.push(args);
                return 'resolved';
            },
        },
    ) as unknown as EvalWorkflowApprovalRunnerInstance;

    await runner.answerPendingApprovals('eval-user', 'approval-script');

    assert.deepEqual(consumed, []);
    assert.deepEqual(resolved, []);
});

function evalWait(overrides: {
    id: string;
    type?: string;
    subjectKind?: string;
    rootWorkflowRunId?: string;
    workflowRunId?: string;
    approvalScriptId?: string;
    userId?: string;
    deliveryReferenceJson?: string;
}): Record<string, unknown> {
    const userId = overrides.userId ?? 'eval-user';
    return {
        id: overrides.id,
        type: overrides.type ?? 'approval',
        status: 'active',
        subjectKind: overrides.subjectKind ?? 'workflow_action_set',
        rootWorkflowRunId: overrides.rootWorkflowRunId ?? 'run-1',
        workflowRunId: overrides.workflowRunId ?? 'run-1',
        deliveryReferenceJson: overrides.deliveryReferenceJson ?? JSON.stringify({
            channel: 'telegram',
            context: {
                channel: 'telegram',
                channelId: 'eval',
                threadId: overrides.approvalScriptId ?? 'approval-script',
                externalUserId: userId,
                userId,
                tenantId: null,
                isDirectMessage: true,
            },
        }),
    };
}

const CHECKPOINT_ROOT = '00000000-0000-4000-8000-000000000001';
const CHECKPOINT_CHILD = '00000000-0000-4000-8000-000000000002';
const CHECKPOINT_SET = '00000000-0000-4000-8000-000000000003';
const CHECKPOINT_WAIT = '00000000-0000-4000-8000-000000000004';
const CHECKPOINT_USER = 'eval:checkpoint';
const checkpointSpec: EvalWorkflowCheckpointSpec = {kind: 'question_set', workflowName: 'plan-attempt', stepId: 'clarification',
    captures: [{name: 'draft', workflowName: 'plan-attempt', stepId: 'draft', occurrence: 'first'}]};

function checkpointFixture() {
    const questions = [{id: 'contract', prompt: 'Which InventoryClient public contract is approved?', required: true}];
    const pending = {kind: 'question_set', questionSetId: CHECKPOINT_SET, questionSetRevision: 1,
        waitRequestIds: [CHECKPOINT_WAIT], questions};
    const future = new Date(Date.now() + 60_000);
    const root = {id: CHECKPOINT_ROOT, workflowName: 'plan-task', status: 'waiting',
        ownerUserId: CHECKPOINT_USER, createdByUserId: CHECKPOINT_USER, scope: 'personal', pendingPromptJson: '{}'};
    const child = {...root, id: CHECKPOINT_CHILD, workflowName: 'plan-attempt', pendingPromptJson: JSON.stringify(pending)};
    const questionSet = {id: CHECKPOINT_SET, workflowRunId: CHECKPOINT_CHILD, stepId: 'clarification', revision: 1,
        status: 'open', expiresAt: future, answeredAt: null, canonicalAnswerSetJson: null,
        canonicalAnswerDigest: null, questionsJson: JSON.stringify({questions})};
    const waitingStep = {id: 3, workflowRunId: CHECKPOINT_CHILD, workflowName: 'plan-attempt', stepId: 'clarification',
        stepType: 'questionSet', status: 'waiting', waitRequestId: CHECKPOINT_WAIT};
    const completedStep = {id: 1, workflowRunId: CHECKPOINT_CHILD, workflowName: 'plan-attempt', stepId: 'draft',
        stepType: 'agent', status: 'completed', startedAt: new Date('2026-09-01T00:00:00Z'), metadataJson: '{}'};
    const wait = {id: CHECKPOINT_WAIT, workflowRunId: CHECKPOINT_CHILD, workflowName: 'plan-attempt', stepId: 'clarification',
        type: 'question', subjectKind: 'question_set', status: 'active', expiresAt: future};
    const tables: Record<string, Array<Record<string, unknown>>> = {
        WorkflowRunEntity: [root, child],
        WorkflowRunRelationEntity: [{parentWorkflowRunId: CHECKPOINT_ROOT, childWorkflowRunId: CHECKPOINT_CHILD}],
        WorkflowQuestionSetEntity: [questionSet], WorkflowStepStateEntity: [completedStep, waitingStep], WaitRequestEntity: [wait],
    };
    const select = (name: string, query: {where?: Record<string, unknown>; order?: Record<string, string>; take?: number}) => {
        const matched = (tables[name] ?? []).filter((row) => Object.entries(query.where ?? {}).every(([key, expected]) => {
            if (expected instanceof FindOperator) {
                const values: unknown = expected.value;
                return Array.isArray(values) && values.includes(row[key]);
            }
            return row[key] === expected;
        }));
        if (query.order?.id === 'DESC') matched.reverse();
        return matched.slice(0, query.take);
    };
    const service = new CheckpointService({getRepository: (target: {name: string}) => ({
        find: async (query: Parameters<typeof select>[1]) => select(target.name, query),
        findOne: async (query: Parameters<typeof select>[1]) => select(target.name, query)[0] ?? null,
        findOneBy: async (where: Record<string, unknown>) => select(target.name, {where})[0] ?? null,
    })}, {getPayloadForStep: async () => ({value: {questions: [{blocking: true, text: 'Public contract unresolved'}]}})});
    return {service, root, child, questionSet, wait, waitingStep, completedStep, tables};
}

void test('workflow checkpoint captures only the exact live descendant question and completed durable output', async () => {
    const fixture = checkpointFixture();
    const observation = await fixture.service.observe(CHECKPOINT_ROOT, CHECKPOINT_USER, checkpointSpec);
    assert.ok(observation);
    assert.equal(observation.pending.workflowRunId, CHECKPOINT_CHILD);
    assert.equal(observation.pending.stepId, 'clarification');
    assert.equal(observation.pending.stepType, 'questionSet');
    assert.equal(observation.captures.draft?.stepAttemptId, 1);
    assert.deepEqual(observation.captures.draft?.output, {questions: [{blocking: true, text: 'Public contract unresolved'}]});
    assert.equal(observation.runs[0]?.status, 'waiting');
    fixture.root.status = 'cancelled';
    fixture.child.status = 'cancelled';
    assert.equal((await fixture.service.cleanupState(observation)).ok, true);
    assert.equal(observation.runs[0]?.status, 'waiting');
    fixture.child.status = 'failed';
    assert.equal((await fixture.service.cleanupState(observation)).ok, false);
});

for (const [name, corrupt] of [
    ['transient root waiting', (f) => {f.child.pendingPromptJson = '{"kind":"persisted_child"}';}],
    ['unrelated descendant', (f) => {f.tables.WorkflowRunRelationEntity = [];}],
    ['wrong workflow', (f) => {f.child.workflowName = 'unrelated';}],
    ['wrong question step', (f) => {f.questionSet.stepId = 'other';}],
    ['wrong step type', (f) => {f.waitingStep.stepType = 'tool';}],
    ['completed question step', (f) => {f.waitingStep.status = 'completed';}],
    ['missing active wait', (f) => {f.tables.WaitRequestEntity = [];}],
    ['answered wait', (f) => {f.wait.status = 'resumed';}],
    ['expired question', (f) => {f.questionSet.expiresAt = new Date(0);}],
    ['expired wait', (f) => {f.wait.expiresAt = new Date(0);}],
    ['answered question', (f) => {f.questionSet.status = 'answered';}],
    ['failed root', (f) => {f.root.status = 'failed';}],
    ['failed child', (f) => {f.child.status = 'failed';}],
] satisfies Array<[string, (fixture: ReturnType<typeof checkpointFixture>) => void]>) {
    void test(`workflow checkpoint rejects ${name}`, async () => {
        const fixture = checkpointFixture();
        corrupt(fixture);
        assert.equal(await fixture.service.observe(CHECKPOINT_ROOT, CHECKPOINT_USER, checkpointSpec), null);
    });
}

void test('workflow checkpoint refuses inaccessible descendants and missing required output captures', async () => {
    const foreign = checkpointFixture();
    foreign.child.ownerUserId = 'foreign-user';
    await assert.rejects(foreign.service.observe(CHECKPOINT_ROOT, CHECKPOINT_USER, checkpointSpec), /inaccessible/);
    const missing = checkpointFixture();
    missing.completedStep.status = 'failed';
    await assert.rejects(missing.service.observe(CHECKPOINT_ROOT, CHECKPOINT_USER, checkpointSpec), /no completed executed step/);
});

void test('workflow checkpoint request is bounded and strictly opt in', () => {
    const request = {workflowName: 'plan-task', inputs: {}, provider: 'codex', runtimeMode: 'agent', credentialKind: 'openai_api_key'};
    assert.doesNotThrow(() => parseWorkflowRequest({...request, checkpoint: checkpointSpec}));
    assert.throws(() => parseWorkflowRequest({...request, checkpoint: {...checkpointSpec, kind: 'waiting'}}));
    assert.throws(() => parseWorkflowRequest({...request, checkpoint: {...checkpointSpec, captures: Array(9).fill(checkpointSpec.captures[0])}}));
});

async function checkpointRunnerFixture(terminalFailure = false, cleanupFailure = false) {
    const fixture = checkpointFixture();
    const observation = await fixture.service.observe(CHECKPOINT_ROOT, CHECKPOINT_USER, checkpointSpec);
    assert.ok(observation);
    let cancelled = false;
    let observed = 0;
    const diagnostics: string[] = [];
    const envelope = {runId: CHECKPOINT_ROOT, status: terminalFailure ? 'failed' : 'waiting', output: null, error: null, recovery: null,
        runtimeMetadata: {catalogSnapshotHash: `sha256:${'a'.repeat(64)}`, workflowGraphHash: `sha256:${'b'.repeat(64)}`}};
    const runner = new EvalWorkflowRunner({
        launchEvaluationWorkflow: async () => ({workflowName: 'plan-task', workflowConfigId: 'config', catalogSnapshotId: 'catalog',
            modelDecisions: [{provider: 'openai', runtimeMode: 'agent'}], envelope}),
        getResultEnvelope: async () => envelope,
    }, {cancelAccessibleRun: async () => {cancelled = true; return cleanupFailure ? {ok: false, error: 'not_found'} : {ok: true};}},
    {preparePrincipal: async () => ({})}, {getOrCreateCanonical: async () => ({userId: CHECKPOINT_USER})},
    {getWorkflowAgentRuns: async () => ({agentRuns: [], truncated: false})}, {}, {uses: () => ({})}, {}, {}, {}, {}, {
        observe: async () => {observed++; return observation;},
        cleanupState: async () => ({requested: true, ok: cancelled && !cleanupFailure, rootStatus: cleanupFailure ? 'waiting' : 'cancelled',
            runs: [{runId: CHECKPOINT_ROOT, status: cleanupFailure ? 'waiting' : 'cancelled'}], error: null}),
    }, {captureDiagnostics: async (_request: unknown, phase: string) => {diagnostics.push(phase); assert.equal(cancelled, false);}});
    const response = await runner.run({workflowName: 'plan-task', inputs: {}, provider: 'codex', runtimeMode: 'agent',
        credentialKind: 'openai_api_key', userId: CHECKPOINT_USER, checkpoint: checkpointSpec}) as EvalWorkflowRunResponse;
    return {response, cancelled, observed, diagnostics};
}

void test('workflow runner returns observed waiting separately from verified cleanup', async () => {
    const result = await checkpointRunnerFixture();
    assert.equal(result.response.kind, 'checkpoint');
    if (result.response.kind !== 'checkpoint') assert.fail('checkpoint required');
    assert.equal(result.response.envelope.status, 'waiting');
    assert.equal(result.response.envelope.output, null);
    assert.equal(result.response.checkpoint.observation.runs[0]?.status, 'waiting');
    assert.equal(result.response.checkpoint.cleanup.rootStatus, 'cancelled');
    assert.equal(result.response.checkpoint.cleanup.ok, true);
    assert.deepEqual(result.diagnostics, ['before_cleanup']);
});

void test('workflow runner preserves terminal failures and cleanup failures without manufacturing completion', async () => {
    const failed = await checkpointRunnerFixture(true);
    assert.equal(failed.response.kind, 'terminal');
    assert.equal(failed.cancelled, false);
    assert.equal(failed.observed, 0);
    assert.deepEqual(failed.diagnostics, ['terminal']);
    const cleanup = await checkpointRunnerFixture(false, true);
    assert.equal(cleanup.response.kind, 'checkpoint');
    if (cleanup.response.kind !== 'checkpoint') assert.fail('checkpoint required');
    assert.equal(cleanup.response.envelope.status, 'waiting');
    assert.equal(cleanup.response.checkpoint.cleanup.ok, false);
    assert.equal(cleanup.response.checkpoint.cleanup.error, 'not_found');
});

for (const diagnosticsFail of [false, true]) {
    void test(`workflow runner captures abort state before cancellation when diagnostics fail=${diagnosticsFail}`, async () => {
        const controller = new AbortController();
        const original = new Error('original workflow deadline');
        const events: string[] = [];
        const envelope = {runId: CHECKPOINT_ROOT, status: 'waiting', output: null, error: null, recovery: null,
            runtimeMetadata: {catalogSnapshotHash: `sha256:${'a'.repeat(64)}`, workflowGraphHash: `sha256:${'b'.repeat(64)}`}};
        const runner = new EvalWorkflowRunner({
            launchEvaluationWorkflow: async () => ({workflowName: 'plan-task', workflowConfigId: 'config', catalogSnapshotId: 'catalog',
                modelDecisions: [{provider: 'openai', runtimeMode: 'agent'}], envelope}),
            getResultEnvelope: async () => {controller.abort(original); return envelope;},
        }, {cancelAccessibleRun: async () => {events.push('cancel'); return {ok: true};}},
        {preparePrincipal: async () => ({})}, {getOrCreateCanonical: async () => ({userId: CHECKPOINT_USER})},
        {getWorkflowAgentRuns: async () => ({agentRuns: [], truncated: false})}, {}, {uses: () => ({})}, {}, {}, {}, {}, undefined, {
            captureDiagnostics: async (request: unknown, phase: string) => {
                assert.deepEqual(request, {runId: CHECKPOINT_ROOT, userId: CHECKPOINT_USER});
                events.push(phase);
                if (diagnosticsFail) throw new Error('secondary diagnostic failure');
            },
        });
        await assert.rejects(runner.run({workflowName: 'plan-task', inputs: {}, provider: 'codex', runtimeMode: 'agent',
            credentialKind: 'openai_api_key', userId: CHECKPOINT_USER}, controller.signal), (error) => error === original);
        assert.deepEqual(events, ['before_cleanup', 'cancel']);
    });
}
