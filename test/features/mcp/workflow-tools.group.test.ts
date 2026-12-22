import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpToolContext} from '@sprout/sdk';
import type {
    AgentConversationSessionService,
} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import type {UserEntity} from '../../../src/features/identity/users/user.entity';
import type {UserService} from '../../../src/features/identity/users/user.service';
import {
    TOOL_METADATA_KEY,
    type ToolMetadata,
} from '../../../src/features/mcp/tools/tool-group';
import {
    WorkflowRefSchema,
    WorkflowToolGroup,
} from '../../../src/features/mcp/tools/groups/workflow-tools.group';
import type {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog';
import {
    DynamicWorkflowDefinitionUnavailableError,
    type DynamicWorkflowDefinition,
    type DynamicWorkflowDefinitionService,
    type DynamicWorkflowUnavailableReason,
} from '../../../src/features/workflows/dynamic';
import type {
    WorkflowEngineDynamicLaunchRequest,
    WorkflowEngineLaunchRequest,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {
    WorkflowQuestionSetService,
} from '../../../src/features/workflows/engine/state/workflow-question-set.service';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import type {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import {readToolTurnDirective} from '../../../src/features/mcp/server/tool-turn-directive';

const catalogWorkflow = {
    id: 'workflow-1',
    catalogSnapshotId: 'catalog-1',
    catalogSnapshotHash: `sha256:${'1'.repeat(64)}`,
    packageName: '@sprout/workflows-core',
    packageVersion: '1.0.0',
    name: 'catalog-review',
    sourcePath: 'workflows/catalog-review/workflow.yaml',
    yamlDigest: `sha256:${'2'.repeat(64)}`,
    graphDigest: `sha256:${'3'.repeat(64)}`,
    inputSchema: {
        type: 'object',
        properties: {repository: {type: 'string'}},
        required: ['repository'],
        additionalProperties: false,
    },
    outputSchema: {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    },
    builtAt: new Date('2026-01-01T00:00:00.000Z'),
    compiledGraph: {
        limits: {stepCount: 1},
        runtimePolicy: {},
        integrations: {},
        nodes: [{
            id: 'review',
            kind: 'value',
            dependencies: [],
            childWorkflowNames: [],
        }],
    },
};

const queuedEnvelope = {
    runId: 'engine-run-1',
    status: 'queued' as const,
    output: null,
    error: null,
    recovery: null,
    runtimeMetadata: {
        catalogSnapshotHash: catalogWorkflow.catalogSnapshotHash,
        workflowGraphHash: catalogWorkflow.graphDigest,
        executionEpoch: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        durationMs: null,
    },
};

const dynamicWorkflowId = '11111111-1111-4111-8111-111111111111';
const dynamicBindingId = '22222222-2222-4222-8222-222222222222';
const dynamicWorkflow = {
    id: dynamicWorkflowId,
    workflowName: 'Session review',
    description: 'Review the current session repository.',
    sourceDigest: `sha256:${'4'.repeat(64)}`,
    definitionDigest: `sha256:${'5'.repeat(64)}`,
    graphDigest: `sha256:${'6'.repeat(64)}`,
    catalogSnapshotId: 'catalog-1',
    catalogSnapshotHash: `sha256:${'7'.repeat(64)}`,
    packageActivationDigest: `sha256:${'8'.repeat(64)}`,
    capabilityDigest: `sha256:${'9'.repeat(64)}`,
    inputSchema: {
        type: 'object',
        properties: {repository: {type: 'string'}},
        required: ['repository'],
        additionalProperties: false,
    },
    outputSchema: {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    },
    definition: {
        compiledGraph: {
            name: 'dynamic-session-review',
            goal: 'Review a repository.',
            assistantGuide: {
                summary: 'Review a repository.',
                useWhen: ['A repository needs review.'],
                doNotUseWhen: ['No repository is available.'],
                sideEffects: ['Reads repository content.'],
                launchConditions: ['A repository is selected.'],
            },
            limits: {stepCount: 1},
            runtimePolicy: {},
            integrations: {},
            nodes: [{
                id: 'review',
                kind: 'value',
                dependencies: [],
                childWorkflowNames: [],
            }],
        },
    },
} as unknown as DynamicWorkflowDefinition;

void test('WorkflowToolGroup exposes one discriminated workflow run contract', () => {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        WorkflowToolGroup.prototype,
        'runWorkflow',
    ) as {
        approval?: string;
        input?: {safeParse: (value: unknown) => {success: boolean}};
    } | undefined;

    assert.equal(metadata?.approval, undefined);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        inputs: {repository: 'platform/sprout'},
        idempotencyKey: 'review-request-42',
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }).success, true);
    // The connection-ref constraint is `trim().min(1).max(1024)`: a blank ref is
    // rejected, a short-but-real one is not. Refs are resolved server-side, so length
    // is not what makes one safe.
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        integrationConnections: {jira: '   '},
    }).success, false);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        inputs: {repository: 'platform/sprout'},
        notifyOnCompletion: false,
    }).success, true);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'dynamic', id: dynamicWorkflowId},
        inputs: {repository: 'platform/sprout'},
        mode: 'sync',
    }).success, true);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'dynamic', id: dynamicWorkflowId},
        inputs: {repository: 'platform/sprout'},
        mode: 'sync',
        notifyOnCompletion: true,
    }).success, false);
    assert.equal(WorkflowRefSchema.safeParse({
        type: 'dynamic',
        id: 'not-a-workflow-id',
    }).success, false);
    assert.equal(WorkflowRefSchema.safeParse({
        type: 'dynamic',
        id: dynamicWorkflowId,
        name: 'catalog-review',
    }).success, false);
    assert.equal(WorkflowRefSchema.safeParse({
        type: 'catalog',
        name: 'catalog-review',
        id: dynamicWorkflowId,
    }).success, false);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        extra: 'repository=platform/sprout',
    }).success, false);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        inputs: {'': 'invalid-empty-key'},
    }).success, false);
    assert.equal(metadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        inputs: {repository: undefined},
    }).success, false);
    const infoMetadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        WorkflowToolGroup.prototype,
        'getWorkflowInfo',
    ) as {input?: {safeParse: (value: unknown) => {success: boolean}}} | undefined;
    assert.equal(infoMetadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        include: ['inputSchema'],
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }).success, true);
    assert.equal(infoMetadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        include: ['unknown'],
    }).success, false);
    assert.equal(infoMetadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        include: ['execution'],
    }).success, false);
    assert.equal(infoMetadata?.input?.safeParse({
        ref: {type: 'catalog', name: 'catalog-review'},
        include: [],
    }).success, false);
    assert.equal(
        Reflect.getMetadata(
            TOOL_METADATA_KEY,
            WorkflowToolGroup.prototype,
            'runDynamicWorkflow',
        ),
        undefined,
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            WorkflowToolGroup.prototype,
            'runDynamicWorkflow',
        ),
        false,
    );
    for (const methodName of [
        'getWorkflowRun',
        'listWorkflowRuns',
        'cancelWorkflowRun',
        'listWorkflowRunSteps',
        'getWorkflowRunStep',
    ]) {
        assert.equal(
            Reflect.getMetadata(
                TOOL_METADATA_KEY,
                WorkflowToolGroup.prototype,
                methodName,
            ),
            undefined,
        );
        assert.equal(
            Object.prototype.hasOwnProperty.call(WorkflowToolGroup.prototype, methodName),
            false,
        );
    }
});

void test('WorkflowToolGroup lists and gets only dynamic workflows from the active workflow-master binding', async () => {
    const bindingRequests: Array<Record<string, unknown>> = [];
    const listRequests: Array<Record<string, unknown>> = [];
    const getRequests: Array<Record<string, unknown>> = [];
    const availabilityRequests: Array<Record<string, unknown>> = [];
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [];
            },
            async getActiveWorkflow() {
                throw new Error('catalog read was not expected');
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async checkDynamicAvailability(request: Record<string, unknown>) {
                availabilityRequests.push(request);
                return availabilityRequests.length === 1
                    ? {canRun: true}
                    : {canRun: false, reasonCode: 'capability_denied'};
            },
        } as unknown as WorkflowEngineLaunchService,
        dynamicDefinitions: {
            async listActiveOwned(request: Record<string, unknown>) {
                listRequests.push(request);
                return [{availability: 'available', definition: dynamicWorkflow}];
            },
            async getActiveOwned(request: Record<string, unknown>) {
                getRequests.push(request);
                return request.id === dynamicWorkflowId ? dynamicWorkflow : null;
            },
        } as unknown as DynamicWorkflowDefinitionService,
        agentConversations: {
            async resolveActiveBinding(request: Record<string, unknown>) {
                bindingRequests.push(request);
                return {
                    id: dynamicBindingId,
                    revision: 4,
                    expiresAt: new Date('2026-12-01T00:00:00.000Z'),
                };
            },
        } as unknown as AgentConversationSessionService,
    });

    const listed = await group.listWorkflows({}, workflowContext()) as {
        workflows: Array<Record<string, unknown>>;
    };
    const info = await group.getWorkflowInfo(
        {
            ref: {type: 'dynamic', id: dynamicWorkflowId},
            include: ['assistantGuide', 'inputSchema', 'outputSchema'],
        },
        workflowContext(),
    ) as {success: boolean; workflow: Record<string, unknown>};

    assert.equal(listed.workflows.length, 1);
    assert.deepEqual(listed.workflows[0], {
        ref: {type: 'dynamic', id: dynamicWorkflowId},
        id: dynamicWorkflowId,
        name: dynamicWorkflow.workflowName,
        description: dynamicWorkflow.description,
        goal: dynamicWorkflow.definition.compiledGraph.goal,
        source: 'dynamic',
        catalogSnapshotHash: dynamicWorkflow.catalogSnapshotHash,
        sourceDigest: dynamicWorkflow.sourceDigest,
        definitionDigest: dynamicWorkflow.definitionDigest,
        graphDigest: dynamicWorkflow.graphDigest,
        inputSchemaDigest: stableSha256(dynamicWorkflow.inputSchema),
        outputSchemaDigest: stableSha256(dynamicWorkflow.outputSchema),
        inputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'repository', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        outputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'summary', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        canRun: true,
        integrations: {},
    });
    assert.equal(info.success, true);
    assert.equal(info.workflow.ref != null, true);
    assert.deepEqual(info.workflow.ref, {type: 'dynamic', id: dynamicWorkflowId});
    assert.equal(info.workflow.name, dynamicWorkflow.workflowName);
    assert.equal(info.workflow.sourcePath, `dynamic://${dynamicWorkflowId}`);
    assert.equal(info.workflow.catalogSnapshotId, dynamicWorkflow.catalogSnapshotId);
    assert.equal(info.workflow.packageActivationDigest, dynamicWorkflow.packageActivationDigest);
    assert.equal(info.workflow.capabilityDigest, dynamicWorkflow.capabilityDigest);
    assert.equal(info.workflow.canRun, false);
    assert.equal(info.workflow.unavailableReason, 'capability_denied');
    assert.deepEqual(info.workflow.inputSchema, dynamicWorkflow.inputSchema);
    assert.deepEqual(info.workflow.outputSchema, dynamicWorkflow.outputSchema);
    assert.deepEqual(info.workflow.assistantGuide, dynamicWorkflow.definition.compiledGraph.assistantGuide);
    assert.equal('steps' in info.workflow, false);
    assert.equal('limits' in info.workflow, false);
    assert.equal('runtimePolicy' in info.workflow, false);
    assert.deepEqual(bindingRequests, [
        {
            callerAgent: 'assistant',
            principalUserId: 'U1',
            teamId: 'core',
            targetAgent: 'workflow-master',
        },
        {
            callerAgent: 'assistant',
            principalUserId: 'U1',
            teamId: 'core',
            targetAgent: 'workflow-master',
        },
    ]);
    assert.deepEqual(listRequests, [{
        ownerUserId: 'U1',
        ownerTeamId: 'core',
        conversationBindingId: dynamicBindingId,
    }]);
    assert.deepEqual(getRequests, [{
        id: dynamicWorkflowId,
        ownerUserId: 'U1',
        ownerTeamId: 'core',
        conversationBindingId: dynamicBindingId,
    }]);
    assert.deepEqual(availabilityRequests, [
        {
            dynamicWorkflowDefinitionId: dynamicWorkflowId,
            userId: 'U1',
            teamId: 'core',
        },
        {
            dynamicWorkflowDefinitionId: dynamicWorkflowId,
            userId: 'U1',
            teamId: 'core',
        },
    ]);
});

void test('WorkflowToolGroup results satisfy every declared exact output contract', async () => {
    const questionState = {
        id: 'questions-1',
        workflowRunId: 'run-waiting',
        revision: 3,
        status: 'open',
        waitRequestIds: ['wait-1'],
        answers: [],
    };
    const group = createGroup({
        engine: {
            async checkWorkflowAccess() {
                return {status: 'allowed'};
            },
            async checkAvailability() {
                return {canRun: true};
            },
            async launch(request: WorkflowEngineLaunchRequest) {
                return {
                    workflowName: request.workflowName,
                    workflowConfigId: catalogWorkflow.id,
                    catalogSnapshotId: catalogWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: queuedEnvelope,
                };
            },
        } as unknown as WorkflowEngineLaunchService,
        questionSets: {
            async get() {
                return questionState;
            },
            async submitAnswer() {
                return {
                    ...questionState,
                    status: 'answered',
                    answers: [{waitRequestId: 'wait-1', disposition: 'accepted'}],
                };
            },
        } as unknown as WorkflowQuestionSetService,
    });
    const results: Array<[keyof WorkflowToolGroup, unknown]> = [
        ['listWorkflows', await group.listWorkflows({}, workflowContext())],
        ['getWorkflowInfo', await group.getWorkflowInfo({
            ref: {type: 'catalog', name: catalogWorkflow.name},
            include: ['assistantGuide', 'inputSchema', 'outputSchema'],
        }, workflowContext())],
        ['runWorkflow', await group.runWorkflow({
            ref: {type: 'catalog', name: catalogWorkflow.name},
            inputs: {repository: 'platform/sprout'},
            mode: 'async',
            notifyOnCompletion: false,
        }, workflowContext())],
        ['answerWorkflowQuestions', await group.answerWorkflowQuestions({
            workflowRunId: 'run-waiting',
            questionSetId: 'questions-1',
            questionSetRevision: 3,
            answers: [{waitRequestId: 'wait-1', response: {scope: 'repository'}}],
        }, workflowContext())],
    ];
    for (const [methodName, result] of results) {
        declaredOutputSchema(methodName).parse(result);
    }

    assert.throws(() => declaredOutputSchema('getWorkflowInfo').parse({
        success: true,
        error: 'impossible mixed result',
    }));
    assert.throws(() => declaredOutputSchema('getWorkflowInfo').parse({
        success: false,
        workflow: {name: 'impossible mixed result'},
    }));
});

void test('WorkflowToolGroup preserves active dynamic definitions that cannot be recompiled', async () => {
    const summary = {
        id: dynamicWorkflowId,
        name: 'legacy-dynamic',
        description: 'Created under an older DSL.',
        sourceDslVersion: 1,
    } as const;
    const reason: DynamicWorkflowUnavailableReason = {
        code: 'dsl_version_unsupported',
        message: 'DSL version 1 is no longer supported.',
    };
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [];
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async checkDynamicAvailability() {
                throw new Error('unavailable definitions must not reach launch preflight');
            },
        } as unknown as WorkflowEngineLaunchService,
        dynamicDefinitions: {
            async listActiveOwned() {
                return [{availability: 'unavailable', summary, reason}];
            },
            async getActiveOwned() {
                throw new DynamicWorkflowDefinitionUnavailableError(reason, summary);
            },
        } as unknown as DynamicWorkflowDefinitionService,
        agentConversations: {
            async resolveActiveBinding() {
                return {id: dynamicBindingId, revision: 4};
            },
        } as unknown as AgentConversationSessionService,
    });

    const listed = await group.listWorkflows({}, workflowContext()) as {
        workflows: Array<Record<string, unknown>>;
    };
    const info = await group.getWorkflowInfo(
        {ref: {type: 'dynamic', id: dynamicWorkflowId}},
        workflowContext(),
    );

    const expected = {
        ref: {type: 'dynamic', id: dynamicWorkflowId},
        id: dynamicWorkflowId,
        name: summary.name,
        description: summary.description,
        source: 'dynamic',
        sourceDslVersion: 1,
        canRun: false,
        unavailableReason: reason.code,
        unavailableMessage: reason.message,
    };
    assert.deepEqual(listed.workflows, [expected]);
    assert.deepEqual(info, {success: true, workflow: expected});
});

void test('WorkflowToolGroup hides ACL-denied workflows but describes visible unlaunchable workflows', async () => {
    const metadataAccessRequests: Array<Record<string, unknown>> = [];
    const availabilityRequests: Array<Record<string, unknown>> = [];
    const unlaunchableWorkflow = {
        ...catalogWorkflow,
        id: 'workflow-unlaunchable',
        name: 'catalog-unlaunchable',
    };
    const hiddenWorkflow = {
        ...catalogWorkflow,
        id: 'workflow-hidden',
        name: 'catalog-hidden',
    };
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [catalogWorkflow, unlaunchableWorkflow, hiddenWorkflow];
            },
            async getActiveWorkflow(name: string) {
                if (name === catalogWorkflow.name) return catalogWorkflow;
                if (name === unlaunchableWorkflow.name) return unlaunchableWorkflow;
                if (name === hiddenWorkflow.name) return hiddenWorkflow;
                return null;
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async checkWorkflowAccess(request: Record<string, unknown>) {
                metadataAccessRequests.push(request);
                if (request.workflowName === hiddenWorkflow.name) return {status: 'denied'};
                if (request.workflowName === 'missing') return {status: 'not_found'};
                return {status: 'allowed'};
            },
            async checkAvailability(request: Record<string, unknown>) {
                availabilityRequests.push(request);
                if (request.workflowName === unlaunchableWorkflow.name) {
                    return {
                        canRun: false,
                        reasonCode: 'capability_denied',
                    };
                }
                return {canRun: true};
            },
            async launch() {
                throw new Error('launch was not expected');
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    const listed = await group.listWorkflows({}, workflowContext()) as {
        workflows: Array<Record<string, unknown>>;
    };
    const allowedInfo = await group.getWorkflowInfo(
        {ref: {type: 'catalog', name: catalogWorkflow.name}},
        workflowContext(),
    ) as {success: boolean; workflow: Record<string, unknown>};
    const unlaunchableInfo = await group.getWorkflowInfo(
        {ref: {type: 'catalog', name: unlaunchableWorkflow.name}},
        workflowContext(),
    ) as {success: boolean; workflow: Record<string, unknown>};
    const hiddenInfo = await group.getWorkflowInfo(
        {ref: {type: 'catalog', name: hiddenWorkflow.name}},
        workflowContext(),
    );
    const inputOnlyInfo = await group.getWorkflowInfo(
        {
            ref: {type: 'catalog', name: catalogWorkflow.name},
            include: ['inputSchema'],
        },
        workflowContext(),
    ) as {success: boolean; workflow: Record<string, unknown>};

    assert.deepEqual(
        listed.workflows.map((workflow) => workflow.name),
        [catalogWorkflow.name, unlaunchableWorkflow.name],
    );
    assert.deepEqual(listed.workflows[0], {
        ref: {type: 'catalog', name: catalogWorkflow.name},
        id: catalogWorkflow.id,
        name: catalogWorkflow.name,
        packageName: catalogWorkflow.packageName,
        packageVersion: catalogWorkflow.packageVersion,
        catalogSnapshotHash: catalogWorkflow.catalogSnapshotHash,
        yamlDigest: catalogWorkflow.yamlDigest,
        graphDigest: catalogWorkflow.graphDigest,
        inputSchemaDigest: stableSha256(catalogWorkflow.inputSchema),
        outputSchemaDigest: stableSha256(catalogWorkflow.outputSchema),
        inputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'repository', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        outputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'summary', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        canRun: true,
        integrations: {},
    });
    assert.deepEqual(listed.workflows[1], {
        ref: {type: 'catalog', name: unlaunchableWorkflow.name},
        id: unlaunchableWorkflow.id,
        name: unlaunchableWorkflow.name,
        packageName: unlaunchableWorkflow.packageName,
        packageVersion: unlaunchableWorkflow.packageVersion,
        catalogSnapshotHash: unlaunchableWorkflow.catalogSnapshotHash,
        yamlDigest: unlaunchableWorkflow.yamlDigest,
        graphDigest: unlaunchableWorkflow.graphDigest,
        inputSchemaDigest: stableSha256(unlaunchableWorkflow.inputSchema),
        outputSchemaDigest: stableSha256(unlaunchableWorkflow.outputSchema),
        inputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'repository', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        outputSummary: {
            type: 'object',
            fieldCount: 1,
            fields: [{name: 'summary', type: 'string', required: true}],
            fieldsTruncated: false,
        },
        canRun: false,
        unavailableReason: 'capability_denied',
        integrations: {},
    });
    assert.equal(allowedInfo.success, true);
    assert.equal(allowedInfo.workflow.canRun, true);
    assert.equal(allowedInfo.workflow.sourcePath, catalogWorkflow.sourcePath);
    assert.equal('assistantGuide' in allowedInfo.workflow, false);
    assert.equal('inputSchema' in allowedInfo.workflow, false);
    assert.equal('outputSchema' in allowedInfo.workflow, false);
    assert.equal('steps' in allowedInfo.workflow, false);
    assert.equal('limits' in allowedInfo.workflow, false);
    assert.equal('runtimePolicy' in allowedInfo.workflow, false);
    assert.equal(unlaunchableInfo.success, true);
    assert.equal(unlaunchableInfo.workflow.canRun, false);
    assert.equal(unlaunchableInfo.workflow.unavailableReason, 'capability_denied');
    assert.deepEqual(hiddenInfo, {
        success: false,
        error: `Workflow "${hiddenWorkflow.name}" not found.`,
    });
    assert.equal(inputOnlyInfo.success, true);
    assert.deepEqual(inputOnlyInfo.workflow.inputSchema, catalogWorkflow.inputSchema);
    assert.deepEqual(inputOnlyInfo.workflow.inputSummary, {
        type: 'object',
        fieldCount: 1,
        fields: [{name: 'repository', type: 'string', required: true}],
        fieldsTruncated: false,
    });
    assert.equal('outputSchema' in inputOnlyInfo.workflow, false);
    assert.equal('assistantGuide' in inputOnlyInfo.workflow, false);
    assert.equal('limits' in inputOnlyInfo.workflow, false);
    assert.equal('runtimePolicy' in inputOnlyInfo.workflow, false);
    assert.equal('steps' in inputOnlyInfo.workflow, false);
    assert.deepEqual(await group.getWorkflowInfo(
        {ref: {type: 'catalog', name: 'missing'}},
        workflowContext(),
    ), {
        success: false,
        error: 'Workflow "missing" not found.',
    });
    assert.equal(metadataAccessRequests.length, 8);
    assert.equal(availabilityRequests.length, 5);
    assert.deepEqual(metadataAccessRequests[0], {
        workflowName: catalogWorkflow.name,
        userId: 'U1',
        teamId: 'core',
    });
    assert.deepEqual(availabilityRequests[0], {
        workflowName: catalogWorkflow.name,
        userId: 'U1',
        teamId: 'core',
    });
});

void test('WorkflowToolGroup preflights get_workflow_info with exact personal connections', async () => {
    const availabilityRequests: Array<Record<string, unknown>> = [];
    const group = createGroup({
        engine: {
            async checkWorkflowAccess() {
                return {status: 'allowed'};
            },
            async checkAvailability(request: Record<string, unknown>) {
                availabilityRequests.push(request);
                return {canRun: true};
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    await group.getWorkflowInfo({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }, workflowContext());

    assert.deepEqual(availabilityRequests, [{
        workflowName: catalogWorkflow.name,
        userId: 'U1',
        teamId: 'core',
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }]);
});

void test('WorkflowToolGroup bounds active workflow availability checks', async () => {
    const workflows = Array.from({length: 9}, (_, index) => ({
        ...catalogWorkflow,
        id: `workflow-${index}`,
        name: `catalog-workflow-${index}`,
    }));
    let activeChecks = 0;
    let maxActiveChecks = 0;
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return workflows;
            },
            async getActiveWorkflow() {
                return null;
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async checkWorkflowAccess() {
                return {status: 'allowed'};
            },
            async checkAvailability() {
                activeChecks += 1;
                maxActiveChecks = Math.max(maxActiveChecks, activeChecks);
                await new Promise<void>((resolve) => setImmediate(resolve));
                activeChecks -= 1;
                return {canRun: true};
            },
            async launch() {
                throw new Error('launch was not expected');
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    const listed = await group.listWorkflows({}, workflowContext()) as {
        workflows: Array<Record<string, unknown>>;
    };

    assert.equal(listed.workflows.length, workflows.length);
    assert.equal(maxActiveChecks, 4);
});

void test('WorkflowToolGroup applies reusable field projections to list and detail results', async () => {
    const group = createGroup();

    const listed = await group.listWorkflows({
        fields: [
            'workflows.*.ref',
            'workflows.*.name',
            'workflows.*.canRun',
        ],
    }, workflowContext());
    const info = await group.getWorkflowInfo({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        include: ['inputSchema'],
        fields: ['success', 'workflow.name', 'workflow.inputSchema'],
    }, workflowContext());

    assert.deepEqual(listed, {
        workflows: [{
            ref: {type: 'catalog', name: catalogWorkflow.name},
            name: catalogWorkflow.name,
            canRun: true,
        }],
    });
    assert.deepEqual(info, {
        success: true,
        workflow: {
            name: catalogWorkflow.name,
            inputSchema: catalogWorkflow.inputSchema,
        },
    });
});

void test('WorkflowToolGroup bounds list schema summaries and exposes only schema digests', async () => {
    const properties = Object.fromEntries(Array.from({length: 40}, (_, index) => [
        `field${index}`,
        {
            type: index === 1 ? 'number' : 'string',
            ...(index === 0 ? {description: 'x'.repeat(250)} : {}),
        },
    ]));
    const workflow = {
        ...catalogWorkflow,
        inputSchema: {
            type: 'object',
            properties,
            required: ['field0'],
            additionalProperties: false,
        },
    };
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [workflow];
            },
            async getActiveWorkflow() {
                return workflow;
            },
        } as unknown as WorkflowCatalogRegistryService,
    });

    const result = await group.listWorkflows({}, workflowContext()) as {
        workflows: Array<Record<string, unknown>>;
    };
    const listed = result.workflows[0] as {
        inputSchemaDigest: string;
        inputSummary: {
            fieldCount: number;
            fields: Array<Record<string, unknown>>;
            fieldsTruncated: boolean;
        };
    };

    assert.equal(Object.prototype.hasOwnProperty.call(listed, 'inputSchema'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(listed, 'outputSchema'), false);
    assert.equal(listed.inputSchemaDigest, stableSha256(workflow.inputSchema));
    assert.equal(listed.inputSummary.fieldCount, 40);
    assert.equal(listed.inputSummary.fields.length, 32);
    assert.equal(listed.inputSummary.fieldsTruncated, true);
    assert.deepEqual(listed.inputSummary.fields[0], {
        name: 'field0',
        type: 'string',
        required: true,
        description: 'x'.repeat(200),
        descriptionTruncated: true,
    });
});

void test('WorkflowToolGroup projection keeps an oversized workflow contract below the MCP result limit', async () => {
    const oversizedWorkflow = {
        ...catalogWorkflow,
        outputSchema: {
            type: 'object',
            description: 'x'.repeat(300_000),
        },
    };
    const group = createGroup({
        catalog: {
            async getActiveWorkflow(name: string) {
                return name === oversizedWorkflow.name ? oversizedWorkflow : null;
            },
        } as unknown as WorkflowCatalogRegistryService,
    });

    const outputOnly = await group.getWorkflowInfo(
        {
            ref: {type: 'catalog', name: oversizedWorkflow.name},
            include: ['outputSchema'],
        },
        workflowContext(),
    );
    const projected = await group.getWorkflowInfo(
        {
            ref: {type: 'catalog', name: oversizedWorkflow.name},
            include: ['inputSchema'],
        },
        workflowContext(),
    );

    assert.ok(Buffer.byteLength(JSON.stringify(outputOnly), 'utf8') > 262_144);
    assert.ok(Buffer.byteLength(JSON.stringify(projected), 'utf8') < 262_144);
});

void test('WorkflowToolGroup returns the exact engine envelope without exposing launch identity to workflow context', async () => {
    const engineCalls: WorkflowEngineLaunchRequest[] = [];
    const group = createGroup({
        engine: {
            async launch(request: WorkflowEngineLaunchRequest) {
                engineCalls.push(request);
                return {
                    workflowName: request.workflowName,
                    workflowConfigId: catalogWorkflow.id,
                    catalogSnapshotId: catalogWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: queuedEnvelope,
                };
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    const result = await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        idempotencyKey: 'review-42',
        integrationConnections: {jira: 'jira-connection-ref-1'},
    }, workflowContext());

    assert.strictEqual(result, queuedEnvelope);
    assert.equal(engineCalls.length, 1);
    assert.deepEqual(engineCalls[0], {
        workflowName: catalogWorkflow.name,
        userId: 'U1',
        teamId: 'core',
        inputs: {repository: 'platform/sprout'},
        context: {},
        sourceAgentRunId: 101,
        destination: {
            channel: 'slack',
            context: {
                channel: 'slack',
                channelId: 'C1',
                threadId: '171.1',
                externalUserId: 'U1',
                userId: 'U1',
                tenantId: 'T1',
                isDirectMessage: false,
            },
        },
        resultDelivery: 'none',
        realtimeReport: false,
        integrationConnections: {jira: 'jira-connection-ref-1'},
        idempotencyScope: engineCalls[0]?.idempotencyScope,
        idempotencyKey: 'review-42',
    });
    assert.match(
        engineCalls[0]?.idempotencyScope ?? '',
        /^mcp:user:[a-f0-9]{64}$/u,
    );
});

void test('WorkflowToolGroup launches a dynamic ref directly with the exact delivery and idempotency envelope', async () => {
    const engineCalls: WorkflowEngineDynamicLaunchRequest[] = [];
    let catalogReads = 0;
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [];
            },
            async getActiveWorkflow() {
                catalogReads += 1;
                throw new Error('dynamic launch must not pre-read the catalog');
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async launchDynamic(request: WorkflowEngineDynamicLaunchRequest) {
                engineCalls.push(request);
                return {
                    workflowName: dynamicWorkflow.definition.compiledGraph.name,
                    workflowConfigId: null,
                    catalogSnapshotId: dynamicWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: queuedEnvelope,
                };
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    const result = await group.runWorkflow({
        ref: {type: 'dynamic', id: dynamicWorkflowId},
        inputs: {repository: 'platform/sprout'},
        idempotencyKey: 'dynamic-review-42',
        integrationConnections: {jira: 'jira-connection-ref-2'},
    }, workflowContext());

    assert.strictEqual(result, queuedEnvelope);
    assert.equal(catalogReads, 0);
    assert.equal(engineCalls.length, 1);
    assert.deepEqual(engineCalls[0], {
        dynamicWorkflowDefinitionId: dynamicWorkflowId,
        userId: 'U1',
        teamId: 'core',
        inputs: {repository: 'platform/sprout'},
        context: {},
        sourceAgentRunId: 101,
        destination: {
            channel: 'slack',
            context: {
                channel: 'slack',
                channelId: 'C1',
                threadId: '171.1',
                externalUserId: 'U1',
                userId: 'U1',
                tenantId: 'T1',
                isDirectMessage: false,
            },
        },
        resultDelivery: 'none',
        realtimeReport: false,
        integrationConnections: {jira: 'jira-connection-ref-2'},
        idempotencyScope: engineCalls[0]?.idempotencyScope,
        idempotencyKey: 'dynamic-review-42',
    });
    assert.match(
        engineCalls[0]?.idempotencyScope ?? '',
        /^mcp:user:[a-f0-9]{64}$/u,
    );
});

void test('WorkflowToolGroup sync mode waits for and returns the raw workflow response only to the agent', async () => {
    const completedEnvelope = {
        ...queuedEnvelope,
        status: 'completed' as const,
        output: {summary: 'reviewed'},
        runtimeMetadata: {
            ...queuedEnvelope.runtimeMetadata,
            executionEpoch: 1,
            startedAt: '2026-01-01T00:00:01.000Z',
            finishedAt: '2026-01-01T00:00:02.000Z',
            durationMs: 1_000,
        },
    };
    const engineCalls: WorkflowEngineLaunchRequest[] = [];
    const group = createGroup({
        engine: {
            async launch(request: WorkflowEngineLaunchRequest) {
                engineCalls.push(request);
                return {
                    workflowName: request.workflowName,
                    workflowConfigId: catalogWorkflow.id,
                    catalogSnapshotId: catalogWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: queuedEnvelope,
                };
            },
            async getResultEnvelope() {
                return completedEnvelope;
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    const result = await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        mode: 'sync',
    }, workflowContext());

    assert.strictEqual(result, completedEnvelope);
    assert.equal(engineCalls[0]?.resultDelivery, 'none');
});

void test('WorkflowToolGroup async mode subscribes to the exact run before launch and keeps engine delivery disabled', async () => {
    const order: string[] = [];
    let subscribedRunId = '';
    let launchRunId = '';
    const group = createGroup({
        engine: {
            async launch(
                request: WorkflowEngineLaunchRequest,
                constraints: {presetRunId?: string},
            ) {
                launchRunId = constraints.presetRunId ?? '';
                order.push(`launch:${launchRunId}`);
                assert.equal(request.resultDelivery, 'none');
                return {
                    workflowName: request.workflowName,
                    workflowConfigId: catalogWorkflow.id,
                    catalogSnapshotId: catalogWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: {...queuedEnvelope, runId: launchRunId},
                };
            },
        } as unknown as WorkflowEngineLaunchService,
        scheduledWorkflows: {
            async subscribeToWorkflowCompletion(input: {workflowRunId: string}) {
                subscribedRunId = input.workflowRunId;
                order.push(`subscribe:${subscribedRunId}`);
                return {scheduleId: 'schedule-1', workflowRunId: subscribedRunId};
            },
            async removeWorkflowCompletionSubscription() {
                throw new Error('matching preset subscription must not be removed');
            },
        } as unknown as ScheduledWorkflowService,
    });

    const result = await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        mode: 'async',
    }, workflowContext());

    assert.equal(result.runId, subscribedRunId);
    assert.equal(readToolTurnDirective(result), 'suppress_reply_on_success');
    assert.equal(launchRunId, subscribedRunId);
    assert.deepEqual(order, [`subscribe:${subscribedRunId}`, `launch:${subscribedRunId}`]);
});

void test('WorkflowToolGroup delegates idempotency to the engine', async () => {
    const engineCalls: WorkflowEngineLaunchRequest[] = [];
    const group = createGroup({
        engine: {
            async launch(request: WorkflowEngineLaunchRequest) {
                engineCalls.push(request);
                return {
                    workflowName: request.workflowName,
                    workflowConfigId: catalogWorkflow.id,
                    catalogSnapshotId: catalogWorkflow.catalogSnapshotId,
                    acceptedInputs: request.inputs,
                    runtimePolicy: {},
                    modelDecisions: [],
                    envelope: queuedEnvelope,
                };
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        notifyOnCompletion: false,
        idempotencyKey: 'stable-key',
    }, workflowContext());
    await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        notifyOnCompletion: false,
        idempotencyKey: 'stable-key',
    }, workflowContext());
    const optOutResult = await group.runWorkflow({
        ref: {type: 'catalog', name: catalogWorkflow.name},
        inputs: {repository: 'platform/sprout'},
        notifyOnCompletion: false,
    }, workflowContext());

    assert.equal(engineCalls.length, 3);
    assert.equal(engineCalls[0]?.idempotencyScope, engineCalls[1]?.idempotencyScope);
    assert.equal(engineCalls[0]?.idempotencyKey, 'stable-key');
    assert.equal(engineCalls[1]?.idempotencyKey, 'stable-key');
    assert.equal(engineCalls[2]?.idempotencyScope, undefined);
    assert.equal(engineCalls[2]?.idempotencyKey, undefined);
    assert.equal(engineCalls[0]?.resultDelivery, 'none');
    assert.equal(engineCalls[1]?.resultDelivery, 'none');
    assert.equal(engineCalls[2]?.resultDelivery, 'none');
    assert.equal(readToolTurnDirective(optOutResult), undefined);
    assert.deepEqual(engineCalls[2]?.destination, engineCalls[0]?.destination);
    assert.deepEqual(engineCalls[2]?.context, {});
});

void test('WorkflowToolGroup rejects an unknown active workflow before engine launch', async () => {
    let engineCalls = 0;
    const group = createGroup({
        catalog: {
            async listActiveWorkflows() {
                return [];
            },
            async getActiveWorkflow() {
                return null;
            },
        } as unknown as WorkflowCatalogRegistryService,
        engine: {
            async launch() {
                engineCalls += 1;
                throw new Error('must not launch');
            },
        } as unknown as WorkflowEngineLaunchService,
    });

    await assert.rejects(
        group.runWorkflow({
            ref: {type: 'catalog', name: 'missing'},
            inputs: {},
            notifyOnCompletion: false,
        }, workflowContext()),
        /Workflow "missing" not found/u,
    );
    assert.equal(engineCalls, 0);
});

void test('WorkflowToolGroup rejects a launch without an authenticated external channel identity', async () => {
    let engineCalls = 0;
    const group = createGroup({
        engine: {
            async launch() {
                engineCalls += 1;
                throw new Error('must not launch');
            },
        } as unknown as WorkflowEngineLaunchService,
    });
    const context = workflowContext({
        chat: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '171.1',
            externalUserId: null,
            tenantId: 'T1',
            isDirectMessage: false,
        },
    });

    await assert.rejects(
        group.runWorkflow({
            ref: {type: 'catalog', name: catalogWorkflow.name},
            inputs: {repository: 'platform/sprout'},
        }, context),
        /authenticated external user identity/u,
    );
    assert.equal(engineCalls, 0);
});

// An @Optional() constructor dependency whose class arrives through a type-only
// import emits Object as its design:paramtypes entry, so Nest resolves it to
// undefined instead of failing — the tool then reports the capability as missing
// on every call. Every injected position must therefore name a real class token.
void test('WorkflowToolGroup injects a resolvable class token for every constructor position', () => {
    const parameterTypes = Reflect.getMetadata(
        'design:paramtypes',
        WorkflowToolGroup,
    ) as unknown[];

    assert.ok(Array.isArray(parameterTypes) && parameterTypes.length > 0);
    const unresolvable = parameterTypes
        .map((type, index) => ({
            index,
            name: typeof type === 'function' ? type.name : String(type),
        }))
        .filter(({name}) => name === 'Object' || name === 'undefined');
    assert.deepEqual(unresolvable, []);
    assert.equal(
        parameterTypes.some((type) =>
            typeof type === 'function' && type.name === 'ScheduledWorkflowService'
        ),
        true,
    );
});

void test('WorkflowToolGroup submits the exact authenticated question tuple with deterministic answer identity', async () => {
    const submissions: Array<Record<string, unknown>> = [];
    const state = {
        id: 'questions-1',
        workflowRunId: 'run-waiting',
        revision: 3,
        status: 'open',
        waitRequestIds: ['wait-1'],
        answers: [],
    };
    const questionSets = {
        async get() {
            return state;
        },
        async submitAnswer(input: Record<string, unknown>) {
            submissions.push(input);
            return {
                ...state,
                status: 'answered',
                answers: [{
                    waitRequestId: 'wait-1',
                    disposition: 'accepted',
                }],
            };
        },
    } as unknown as WorkflowQuestionSetService;
    const group = createGroup({questionSets});
    const request = {
        workflowRunId: 'run-waiting',
        questionSetId: 'questions-1',
        questionSetRevision: 3,
        answers: [{waitRequestId: 'wait-1', response: {scope: 'repository'}}],
    };

    const first = await group.answerWorkflowQuestions(request, workflowContext());
    const second = await group.answerWorkflowQuestions(request, workflowContext());

    assert.deepEqual(first, {
        success: true,
        workflowRunId: 'run-waiting',
        questionSetId: 'questions-1',
        questionSetRevision: 3,
        status: 'answered',
        answeredWaitRequestIds: ['wait-1'],
    });
    assert.deepEqual(second, first);
    assert.equal(submissions.length, 2);
    assert.equal(submissions[0]?.actorUserId, 'U1');
    assert.equal(submissions[0]?.ownerUserId, 'U1');
    assert.equal(submissions[0]?.teamId, 'core');
    assert.equal(submissions[0]?.waitRequestId, 'wait-1');
    assert.equal(submissions[0]?.answerId, submissions[1]?.answerId);
});

type GroupOverrides = {
    users?: UserService;
    catalog?: WorkflowCatalogRegistryService;
    engine?: WorkflowEngineLaunchService;
    questionSets?: WorkflowQuestionSetService;
    dynamicDefinitions?: DynamicWorkflowDefinitionService;
    agentConversations?: AgentConversationSessionService;
    scheduledWorkflows?: ScheduledWorkflowService;
};

function createGroup(overrides: GroupOverrides = {}): WorkflowToolGroup {
    const users = overrides.users ?? {
        async getOrCreateCanonical(userId: string) {
            return {
                userId: userId,
                teamId: 'core',
                role: 'user',
            } as UserEntity;
        },
    } as unknown as UserService;
    const catalog = overrides.catalog ?? {
        async listActiveWorkflows() {
            return [catalogWorkflow];
        },
        async getActiveWorkflow(name: string) {
            return name === catalogWorkflow.name ? catalogWorkflow : null;
        },
    } as unknown as WorkflowCatalogRegistryService;
    const engine = overrides.engine ?? {
        async checkWorkflowAccess() {
            return {status: 'allowed'};
        },
        async checkAvailability() {
            return {canRun: true};
        },
        async launch() {
            throw new Error('Workflow engine launch was not expected.');
        },
    } as unknown as WorkflowEngineLaunchService;
    const questionSets = overrides.questionSets ?? {
        async get() {
            throw new Error('Question-set read was not expected.');
        },
        async submitAnswer() {
            throw new Error('Question-set answer was not expected.');
        },
    } as unknown as WorkflowQuestionSetService;
    const scheduledWorkflows = overrides.scheduledWorkflows ?? {
        async subscribeToWorkflowCompletion(input: {workflowRunId: string}) {
            return {scheduleId: `schedule-${input.workflowRunId}`, workflowRunId: input.workflowRunId};
        },
        async removeWorkflowCompletionSubscription() {},
    } as unknown as ScheduledWorkflowService;

    return new WorkflowToolGroup(
        users,
        catalog,
        engine,
        questionSets,
        overrides.dynamicDefinitions,
        overrides.agentConversations,
        scheduledWorkflows,
    );
}

function workflowContext(overrides: Partial<McpToolContext> = {}): McpToolContext {
    return {
        agentName: 'assistant',
        userId: 'U1',
        parentRunId: 101,
        chat: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '171.1',
            externalUserId: 'U1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
        ...overrides,
    };
}

function declaredOutputSchema(methodName: keyof WorkflowToolGroup) {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        WorkflowToolGroup.prototype,
        methodName,
    ) as ToolMetadata | undefined;
    assert.ok(metadata?.output, `Expected ${String(methodName)} to declare an output schema.`);
    return metadata.output;
}
