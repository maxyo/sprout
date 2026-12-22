import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TelegramWorkflowService} from '../../../../src/features/channels/telegram/workflows/telegram-workflow.service';
import {WorkflowInteractionService} from '../../../../src/features/channels/core/workflow-interaction.service';
import type {ChatContext} from '../../../../src/features/channels/core/contracts/chat.types';
import type {UserService} from '../../../../src/features/identity/users/user.service';
import type {TeamModulePolicyService} from '../../../../src/features/modules';
import type {WorkflowCatalogRegistryService} from '../../../../src/features/workflows/catalog';
import type {
    WorkflowEngineLaunchRequest,
    WorkflowEngineLaunchService,
} from '../../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowQuestionSetService} from '../../../../src/features/workflows/engine/state';
import {stableSha256} from '../../../../src/features/workflows/engine/common';
import type {WorkflowRunService} from '../../../../src/features/workflows/runtime/workflow-run.service';
import {createUserEntity} from '../../../helpers/user.helper';

const workflow = {
    id: 'workflow-1',
    catalogSnapshotId: 'catalog-1',
    catalogSnapshotHash: `sha256:${'1'.repeat(64)}`,
    packageName: '@sprout/workflows-core',
    packageVersion: '1.0.0',
    name: 'greet',
    sourcePath: 'workflows/greet/workflow.yaml',
    yamlDigest: `sha256:${'2'.repeat(64)}`,
    graphDigest: `sha256:${'3'.repeat(64)}`,
    inputSchema: {
        type: 'object',
        properties: {
            userMessage: {type: 'string'},
            attempts: {type: 'integer'},
        },
        required: ['userMessage'],
        additionalProperties: false,
    },
    outputSchema: {type: 'object', additionalProperties: false},
    builtAt: new Date('2026-01-01T00:00:00.000Z'),
    compiledGraph: {},
};

function make(options: {
    empty?: boolean;
    launchError?: Error;
    deny?: boolean;
    waitingQuestion?: boolean;
} = {}): {
    service: TelegramWorkflowService;
    launchCalls: WorkflowEngineLaunchRequest[];
    questionAnswerCalls: Array<Record<string, unknown>>;
} {
    const launchCalls: WorkflowEngineLaunchRequest[] = [];
    const questionAnswerCalls: Array<Record<string, unknown>> = [];
    const users = {
        async getOrCreateCanonical(userId: string) {
            return createUserEntity({userId: userId, teamId: 'core'});
        },
    } as unknown as UserService;
    const catalog = {
        async listActiveWorkflows() {
            return options.empty ? [] : [workflow];
        },
        async getActiveWorkflow(name: string) {
            return !options.empty && name === workflow.name ? workflow : null;
        },
    } as unknown as WorkflowCatalogRegistryService;
    const engine = {
        async launch(request: WorkflowEngineLaunchRequest) {
            launchCalls.push(request);
            if (options.launchError) throw options.launchError;
            return {
                workflowName: request.workflowName,
                workflowConfigId: workflow.id,
                catalogSnapshotId: workflow.catalogSnapshotId,
                acceptedInputs: request.inputs,
                runtimePolicy: {},
                modelDecisions: [],
                envelope: {
                    runId: 'engine-run-1',
                    status: 'queued',
                    output: null,
                    error: null,
                    recovery: null,
                    runtimeMetadata: {
                        catalogSnapshotHash: workflow.catalogSnapshotHash,
                        workflowGraphHash: workflow.graphDigest,
                        executionEpoch: 0,
                        createdAt: '2026-01-01T00:00:00.000Z',
                        startedAt: null,
                        finishedAt: null,
                        durationMs: null,
                    },
                },
            };
        },
    } as unknown as WorkflowEngineLaunchService;
    const runs = {
        async getAccessibleRun() {
            return {
                id: 'engine-run-1',
                workflowName: 'greet',
                scope: 'team',
                ownerUserId: null,
                direction: 'core',
                createdByUserId: 'telegram:1',
                output: null,
                status: 'queued',
                error: null,
                startedAt: null,
                finishedAt: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            };
        },
        async cancelAccessibleRun() {
            return {
                ok: true,
                run: {
                    id: 'engine-run-1',
                    workflowName: 'greet',
                    status: 'cancelling',
                },
            };
        },
    } as unknown as WorkflowRunService;
    const questionSets = {
        async get() {
            return {
                id: 'questions-1',
                workflowRunId: 'engine-run-1',
                revision: 2,
                status: options.waitingQuestion ? 'open' : 'answered',
                waitRequestIds: ['wait-1'],
                answers: [],
            };
        },
        async submitAnswer(input: Record<string, unknown>) {
            questionAnswerCalls.push(input);
            return {
                id: 'questions-1',
                workflowRunId: 'engine-run-1',
                revision: 2,
                status: 'answered',
                waitRequestIds: ['wait-1'],
                answers: [{
                    waitRequestId: 'wait-1',
                    disposition: 'accepted',
                }],
            };
        },
    } as unknown as WorkflowQuestionSetService;
    return {
        service: new TelegramWorkflowService(new WorkflowInteractionService(
            users,
            runs,
            catalog,
            engine,
            {
                checkAccess() {
                    return options.deny
                        ? {ok: false, reason: 'module_disabled', message: 'denied'}
                        : {ok: true};
                },
            } as unknown as TeamModulePolicyService,
            questionSets,
        )),
        launchCalls,
        questionAnswerCalls,
    };
}

void test('list returns the flat active catalog', async () => {
    const listed = await make().service.list('telegram:1');
    assert.match(listed.text, /greet/u);
    assert.match(listed.text, /@sprout\/workflows-core@1\.0\.0/u);
    assert.doesNotMatch(listed.text, /Личные|Командные/u);
});

void test('list accepts an empty active catalog', async () => {
    const listed = await make({empty: true}).service.list('telegram:1');
    assert.match(listed.text, /пока не зарегистрированы/u);
});

void test('list and run hide workflows denied by team module policy', async () => {
    const {service, launchCalls} = make({deny: true});
    assert.match((await service.list('telegram:1')).text, /пока не зарегистрированы/u);
    assert.match((await service.run('telegram:1', 'greet', 'hello')).text, /не найден/u);
    assert.equal(launchCalls.length, 0);
});

void test('run requires a literal active-catalog name', async () => {
    const service = make({empty: true}).service;
    assert.match((await service.run('telegram:1', '', '')).text, /Использование/u);
    assert.match((await service.run('telegram:1', 'missing', '')).text, /не найден/u);
});

void test('run keeps Telegram identity and chat metadata outside YAML-visible context', async () => {
    const {service, launchCalls} = make();
    const chat: ChatContext = {
        channel: 'telegram',
        channelId: 'chat-1',
        threadId: 'thread-1',
        externalUserId: '42',
        userId: 'telegram:1',
        tenantId: 'tenant-1',
        isDirectMessage: true,
    };
    const result = await service.run(
        'telegram:1',
        'greet',
        'hello attempts=2',
        chat,
    );
    assert.match(result.text, /Status: `queued`/u);
    assert.match(result.text, /engine-run-1/u);
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0]?.workflowName, 'greet');
    assert.equal(launchCalls[0]?.userId, 'telegram:1');
    assert.equal(launchCalls[0]?.teamId, 'core');
    assert.deepEqual(launchCalls[0]?.inputs, {userMessage: 'hello', attempts: 2});
    assert.deepEqual(launchCalls[0]?.context, {});
    assert.deepEqual(launchCalls[0]?.destination, {
        channel: 'telegram',
        context: {
            channel: 'telegram',
            channelId: 'chat-1',
            threadId: 'thread-1',
            externalUserId: '42',
            userId: 'telegram:1',
            tenantId: 'tenant-1',
            isDirectMessage: true,
        },
    });
});

void test('run accepts a JSON input object', async () => {
    const {service, launchCalls} = make();
    await service.run('telegram:1', 'greet', '{"userMessage":"hello","attempts":3}');
    assert.deepEqual(launchCalls[0]?.inputs, {userMessage: 'hello', attempts: 3});
});

void test('run reports admission failure without inventing a run id', async () => {
    const result = await make({launchError: new Error('input schema rejected')})
        .service.run('telegram:1', 'greet', 'hello');
    assert.match(result.text, /не принят/u);
    assert.match(result.text, /input schema rejected/u);
    assert.doesNotMatch(result.text, /Workflow run ID/u);
});

void test('status and cancellation use persisted engine runs', async () => {
    const {service} = make();
    assert.match((await service.status('telegram:1', 'engine-run-1')).text, /queued/u);
    assert.match((await service.cancel('telegram:1', 'engine-run-1')).text, /cancelling/u);
});

void test('answer submits the exact durable question tuple without reading run prompts', async () => {
    const fixture = make({waitingQuestion: true});

    const result = await fixture.service.answer(
        'telegram:1',
        'engine-run-1',
        'questions-1',
        '2',
        'wait-1',
        '{"scope":"repository"}',
    );

    assert.match(result.text, /Ответ принят/u);
    assert.equal(fixture.questionAnswerCalls.length, 1);
    assert.deepEqual(fixture.questionAnswerCalls[0], {
        answerId: stableSha256({
            actorUserId: 'telegram:1',
            questionSetId: 'questions-1',
            questionSetRevision: 2,
            waitRequestId: 'wait-1',
            response: {scope: 'repository'},
        }),
        questionSetId: 'questions-1',
        questionSetRevision: 2,
        waitRequestId: 'wait-1',
        ownerUserId: 'telegram:1',
        teamId: 'core',
        actorUserId: 'telegram:1',
        response: {scope: 'repository'},
    });
});
