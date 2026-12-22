import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import type {
    ContinuationOutcome,
    ContinuationRequest,
} from '../../../src/features/agents/llm/continuations/continuation.contracts';
import {
    WorkflowRunEntity,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {
    WorkflowRunRelationEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
    stableJson,
    stableSha256,
    type WorkflowValue,
} from '../../../src/features/workflows/engine/common';
import {
    WorkflowEngineExecutionError,
    WorkflowEngineExecutorService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    WorkflowEngineLaunchError,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowEngineBudgetHooksService} from '../../../src/features/workflows/engine/runtime/workflow-engine-budget-hooks.service';
import {
    WorkflowEngineStateNotFoundError,
    type WorkflowResultOutboxService,
    type WorkflowRunRelationService,
} from '../../../src/features/workflows/engine/state';
import {
    WorkflowSessionCheckpointUnavailableError,
    type WorkflowSessionCheckpoint,
    type WorkflowSessionCheckpointService,
} from '../../../src/features/workflows/engine/state/workflow-session-checkpoint.service';
import type {WorkflowSession} from '../../../src/features/workflows/engine/workflow-agent-step-config';
import {
    WorkflowInputValidatorFailureError,
} from '../../../src/features/workflows/validators/workflow-input-validator.decorator';
import type {
    WorkflowInputValidatorRegistryService,
} from '../../../src/features/workflows/validators/workflow-input-validator-registry.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {ModuleRef} from '@nestjs/core';

type PrivateExecutor = {
    executeChild(
        parentDefinition: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        child: unknown,
        execution: 'nested' | 'persistedChild',
        itemKey: string | null,
        childInputs: Record<string, unknown>,
        parentScope: {
            inputs: WorkflowValue;
            context: Readonly<Record<string, unknown>>;
        },
        context: unknown,
    ): Promise<unknown>;
    executeForEach(
        definition: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        forEach: unknown,
        expressionScope: Readonly<Record<string, unknown>>,
        parentScope: {
            inputs: WorkflowValue;
            context: Readonly<Record<string, unknown>>;
        },
        context: unknown,
        rawItems: unknown,
        evaluateExpression: (
            source: string,
            scope: Readonly<Record<string, unknown>>,
        ) => Promise<unknown>,
    ): Promise<unknown>;
    executePersistedForEach(
        definition: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        forEach: unknown,
        child: unknown,
        items: readonly {
            item: unknown;
            index: number;
            key: string;
            input: Record<string, unknown>;
        }[],
        context: unknown,
    ): Promise<unknown>;
    executeDefinition(
        definition: unknown,
        stateScope: string,
        scope: unknown,
        context: unknown,
    ): Promise<unknown>;
    reserveDynamicUsage(
        definition: unknown,
        context: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        usage: unknown,
        reservationKey: string,
    ): Promise<void>;
    createPersistedChild(
        parentDefinition: unknown,
        child: unknown,
        stateScope: string,
        node: unknown,
        attempt: {id: number; attempt: number},
        itemKey: string | null,
        childInputs: Record<string, unknown>,
        context: unknown,
        maxActiveChildren: number,
    ): Promise<string>;
    persistForEachCheckpoint(
        context: unknown,
        attempt: {id: number; attempt: number},
        node: unknown,
        child: unknown,
        items: readonly {key: string; index: number}[],
        completed: readonly {key: string; index: number; output: unknown}[],
    ): Promise<void>;
    loadForEachCheckpoints(
        runId: string,
        stateScope: string,
        graph: unknown,
        context: unknown,
        result: Map<string, {
            output: unknown;
            sessionRef: string | null;
            selectedTargetStepId: string | null;
        }>,
    ): Promise<void>;
    tryResolveDeclaredPartial(context: unknown): Promise<unknown | null>;
    persistAgentSession(
        stateScope: string,
        node: unknown,
        session: WorkflowSession | null,
        resolved: {
            request: ContinuationRequest;
            parentCheckpointId: string | null;
        },
        outcome: ContinuationOutcome,
        subjectDigest: string | null,
        modelDecision: unknown,
        context: unknown,
    ): Promise<string | null>;
    resolveAgentSession(
        node: unknown,
        session: WorkflowSession | null,
        expressionScope: Readonly<Record<string, unknown>>,
        subjectDigest: string | null,
        modelDecision: unknown,
        context: unknown,
        evaluateExpression: (
            source: string,
            scope: Readonly<Record<string, unknown>>,
        ) => Promise<unknown>,
    ): Promise<{
        request: ContinuationRequest;
        parentCheckpointId: string | null;
    }>;
    resolveAgentSessionSubjectDigest(
        session: WorkflowSession | null,
        expressionScope: Readonly<Record<string, unknown>>,
        node: unknown,
        evaluateExpression: (
            source: string,
            scope: Readonly<Record<string, unknown>>,
        ) => Promise<unknown>,
    ): Promise<string | null>;
};

type PartialFixtureRun = {
    id: string;
    status: string;
    executionEpoch: number;
    leaseToken: string;
    launchExecutableDigest: string;
    launchCapabilityDigest: string;
    inputsJson: string;
    callerContextJson: string;
    startedAt?: Date;
    workflowName?: string;
    outputsJson?: string | null;
    resultEnvelopeJson?: string;
    error?: string | null;
    completionSequence?: number;
    finishedAt?: Date | null;
    updatedAt?: Date;
};

type PartialFixtureRelation = {
    childWorkflowRunId: string;
    parentWorkflowRunId: string;
    stepId: string;
    itemKey: string | null;
    status: string;
    createdAt: Date;
};

type PartialFixtureStep = {
    id: number;
    workflowRunId: string;
    workflowName: string;
    stepId: string;
    status: string;
    executionEpoch: number;
    leaseToken: string;
    metadataJson: string;
};

void test('partial outcome restores a fenced forEach checkpoint after its attempt fails', async () => {
    const fixture = createFixture();
    const executor = createExecutor(fixture.dataSource);
    const privateExecutor = executor as unknown as PrivateExecutor;
    const context = createContext(fixture.run);

    await privateExecutor.persistForEachCheckpoint(
        context,
        {id: fixture.step.id, attempt: 1},
        rootNode(),
        childDefinition(),
        [{key: 'first', index: 0}, {key: 'second', index: 1}],
        [{key: 'first', index: 0, output: {value: 'complete'}}],
    );

    fixture.step.status = 'failed';
    const partial = await privateExecutor.tryResolveDeclaredPartial(context);

    assertWorkflowValueEqual(partial, {
        outcome: 'partial',
        completed: [{key: 'first', output: {value: 'complete'}}],
        missing: ['second'],
    });
    const metadata = JSON.parse(fixture.step.metadataJson) as {
        forEachCheckpoint?: {
            completed: unknown[];
            missing: unknown[];
        };
    };
    assert.deepEqual(metadata.forEachCheckpoint, {
        completed: [{
            key: 'first',
            index: 0,
            completionOrdinal: 0,
            output: {value: 'complete'},
        }],
        missing: [{key: 'second', index: 1}],
    });
});

void test('forEach checkpoint rejects a child output that violates its declared contract', async () => {
    const fixture = createFixture();
    const executor = createExecutor(fixture.dataSource);
    const privateExecutor = executor as unknown as PrivateExecutor;

    await assert.rejects(
        privateExecutor.persistForEachCheckpoint(
            createContext(fixture.run),
            {id: fixture.step.id, attempt: 1},
            rootNode(),
            childDefinition(),
            [{key: 'first', index: 0}],
            [{key: 'first', index: 0, output: {value: 7}}],
        ),
        /does not match its schema/u,
    );
    assert.equal(fixture.step.metadataJson, stableJson({}));
});

void test('forEach checkpoint preserves declared completion ordering across restart', async () => {
    const fixture = createFixture();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;
    const context = createContext(fixture.run);
    const node = rootNode('completion');

    await executor.persistForEachCheckpoint(
        context,
        {id: fixture.step.id, attempt: 1},
        node,
        childDefinition(),
        [{key: 'first', index: 0}, {key: 'second', index: 1}],
        [
            {key: 'second', index: 1, output: {value: 'completed-first'}},
            {key: 'first', index: 0, output: {value: 'completed-second'}},
        ],
    );
    const restored = new Map<string, {
        output: unknown;
        sessionRef: string | null;
        selectedTargetStepId: string | null;
    }>();

    await executor.loadForEachCheckpoints(
        fixture.run.id,
        'partial-root',
        {...rootDefinition().graph, nodes: [node]},
        context,
        restored,
    );

    assert.deepEqual(restored.get('fan')?.output, {
        completed: [
            {key: 'second', output: {value: 'completed-first'}},
            {key: 'first', output: {value: 'completed-second'}},
        ],
        missingKeys: [],
    });
});

void test('runtime child validation enforces Draft 2020-12 keywords', async (testContext) => {
    const cases: ReadonlyArray<{
        name: string;
        schema: Record<string, unknown>;
        output: unknown;
    }> = [
        {
            name: 'dependentRequired',
            schema: {
                type: 'object',
                properties: {
                    value: {type: 'string'},
                    proof: {type: 'string'},
                },
                dependentRequired: {value: ['proof']},
                additionalProperties: false,
            },
            output: {value: 'missing-proof'},
        },
        {
            name: 'if/then',
            schema: {
                type: 'object',
                properties: {
                    value: {type: 'string'},
                    proof: {type: 'string'},
                },
                if: {
                    properties: {value: {const: 'requires-proof'}},
                    required: ['value'],
                },
                then: {required: ['proof']},
                additionalProperties: false,
            },
            output: {value: 'requires-proof'},
        },
        {
            name: 'uniqueItems',
            schema: {
                type: 'object',
                properties: {
                    values: {
                        type: 'array',
                        items: {type: 'string'},
                        uniqueItems: true,
                    },
                },
                required: ['values'],
                additionalProperties: false,
            },
            output: {values: ['duplicate', 'duplicate']},
        },
        {
            name: 'minContains',
            schema: {
                type: 'object',
                properties: {
                    values: {
                        type: 'array',
                        items: {type: 'string'},
                        contains: {const: 'match'},
                        minContains: 2,
                    },
                },
                required: ['values'],
                additionalProperties: false,
            },
            output: {values: ['match', 'other']},
        },
    ];

    for (const testCase of cases) {
        await testContext.test(testCase.name, async () => {
            const fixture = createFixture();
            const executor = createExecutor(fixture.dataSource);
            const privateExecutor = executor as unknown as PrivateExecutor;
            const context = createContext(fixture.run) as {
                contracts: Record<string, Record<string, unknown>>;
            };
            context.contracts['sprout://contracts/child-output'] = testCase.schema;

            await assert.rejects(
                privateExecutor.persistForEachCheckpoint(
                    context,
                    {id: fixture.step.id, attempt: 1},
                    rootNode(),
                    childDefinition(),
                    [{key: 'first', index: 0}],
                    [{key: 'first', index: 0, output: testCase.output}],
                ),
                /does not match its schema/u,
            );
        });
    }
});

void test('nested child input validator rejects before child execution', async () => {
    const fixture = createFixture();
    const child = childDefinition('example.validateChild');
    const validatorCalls: Array<{name: string; input: WorkflowValue}> = [];
    const executor = createExecutor(fixture.dataSource, {
        async validate(name, input) {
            validatorCalls.push({name, input});
            throw new WorkflowInputValidatorFailureError(
                'classify_task.input_binding_invalid',
                'Task and prepared context keys do not match.',
            );
        },
    }) as unknown as PrivateExecutor;
    let childExecutionCalls = 0;
    let reservationCalls = 0;
    executor.executeDefinition = async () => {
        childExecutionCalls++;
        return {value: 'unexpected'};
    };
    executor.reserveDynamicUsage = async () => {
        reservationCalls++;
    };

    await assert.rejects(
        executor.executeChild(
            rootDefinition(),
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            child,
            'nested',
            null,
            {task: 'invalid'},
            {inputs: {}, context: {}},
            createContext(fixture.run, child),
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'classify_task.input_binding_invalid'
            && error.category === 'validation'
            && error.stepId === 'fan',
    );
    assertWorkflowValueEqual(validatorCalls, [{
        name: 'example.validateChild',
        input: {task: 'invalid'},
    }]);
    assert.equal(reservationCalls, 0);
    assert.equal(childExecutionCalls, 0);
});

void test('nested forEach validates every input before executing the first child', async () => {
    const fixture = createFixture();
    const child = childDefinition('example.validateChild');
    const validatorCalls: Array<{name: string; input: WorkflowValue}> = [];
    const executor = createExecutor(fixture.dataSource, {
        async validate(name, input) {
            validatorCalls.push({name, input});
            if (validatorCalls.length === 2) {
                throw new WorkflowInputValidatorFailureError(
                    'classify_task.input_binding_invalid',
                    'Task and prepared context keys do not match.',
                );
            }
            return input;
        },
    }) as unknown as PrivateExecutor;
    let childExecutionCalls = 0;
    let reservationCalls = 0;
    executor.executeDefinition = async () => {
        childExecutionCalls++;
        return {value: 'unexpected'};
    };
    executor.reserveDynamicUsage = async () => {
        reservationCalls++;
    };
    const forEach = {
        items: '${inputs.items}',
        key: '${item.key}',
        maxItems: 2,
        maxConcurrency: 1,
        execution: 'nested',
        workflow: child.name,
        with: {task: '${item.task}'},
        ordering: 'input',
        onFailure: 'failAll',
    } as const;

    await assert.rejects(
        executor.executeForEach(
            rootDefinition(),
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            forEach,
            {
                inputs: {
                    items: [
                        {key: 'first', task: 'valid'},
                        {key: 'second', task: 'invalid'},
                    ],
                },
                steps: {},
                context: {},
            },
            {inputs: {}, context: {}},
            createContext(fixture.run, child),
            [
                {key: 'first', task: 'valid'},
                {key: 'second', task: 'invalid'},
            ],
            async (source, scope) => {
                const item = scope.item as {key: string; task: string};
                if (source === '${item.key}') return item.key;
                if (source === '${item.task}') return item.task;
                throw new Error(`Unexpected test expression ${source}`);
            },
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'classify_task.input_binding_invalid'
            && error.category === 'validation'
            && error.stepId === 'fan',
    );
    assertWorkflowValueEqual(validatorCalls, [
        {
            name: 'example.validateChild',
            input: {task: 'valid'},
        },
        {
            name: 'example.validateChild',
            input: {task: 'invalid'},
        },
    ]);
    assert.equal(reservationCalls, 1);
    assert.equal(childExecutionCalls, 0);
});

void test('nested forEach preserves budget exhaustion and its durable partial checkpoint', async () => {
    const fixture = createFixture();
    const child = childDefinition();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;
    executor.reserveDynamicUsage = async () => undefined;
    executor.executeDefinition = async (_definition, _stateScope, scope) => {
        const index = (scope as {index?: number}).index;
        if (index === 0) return {value: 'complete'};
        throw new WorkflowEngineExecutionError(
            'Nested child exhausted the workflow budget.',
            'workflow.budget_exhausted',
            'budget',
            'child-step',
        );
    };
    const forEach = {
        items: '${inputs.items}',
        key: '${item.key}',
        maxItems: 2,
        maxConcurrency: 1,
        execution: 'nested',
        workflow: child.name,
        with: {},
        ordering: 'input',
        onFailure: 'retainCompleted',
    } as const;
    const items = [{key: 'first'}, {key: 'second'}];
    const context = createContext(fixture.run, child);

    await assert.rejects(
        executor.executeForEach(
            rootDefinition(),
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            forEach,
            {inputs: {items}, steps: {}, context: {}},
            {inputs: {}, context: {}},
            context,
            items,
            async (source, scope) => {
                if (source === '${item.key}') {
                    return (scope.item as {key: string}).key;
                }
                throw new Error(`Unexpected test expression ${source}`);
            },
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.budget_exhausted'
            && error.category === 'budget',
    );

    fixture.step.status = 'failed';
    assertWorkflowValueEqual(
        await executor.tryResolveDeclaredPartial(context),
        {
            outcome: 'partial',
            completed: [{key: 'first', output: {value: 'complete'}}],
            missing: ['second'],
        },
    );
});

void test('concurrent nested forEach drains started workers and stops new work after exhaustion', async () => {
    const fixture = createFixture();
    const child = childDefinition();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;
    executor.reserveDynamicUsage = async () => undefined;
    let markSecondStarted: (() => void) | undefined;
    const secondStarted = new Promise<void>((resolve) => {
        markSecondStarted = resolve;
    });
    const executed: number[] = [];
    executor.executeDefinition = async (_definition, _stateScope, scope) => {
        const index = (scope as {index: number}).index;
        executed.push(index);
        if (index === 0) {
            await secondStarted;
            throw new WorkflowEngineExecutionError(
                'Nested child exhausted the workflow budget.',
                'workflow.budget_exhausted',
                'budget',
                'child-step',
            );
        }
        if (index === 1) {
            markSecondStarted?.();
            await new Promise<void>((resolve) => setImmediate(resolve));
            return {value: 'delayed-success'};
        }
        return {value: 'must-not-start'};
    };
    const forEach = {
        items: '${inputs.items}',
        key: '${item.key}',
        maxItems: 3,
        maxConcurrency: 2,
        execution: 'nested',
        workflow: child.name,
        with: {},
        ordering: 'input',
        onFailure: 'retainCompleted',
    } as const;
    const items = [{key: 'first'}, {key: 'second'}, {key: 'third'}];
    const context = createContext(fixture.run, child) as {
        snapshot: {runtimePolicy: {limits: {parallelSteps: number}}};
    };
    context.snapshot.runtimePolicy.limits.parallelSteps = 2;

    await assert.rejects(
        executor.executeForEach(
            rootDefinition(),
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            forEach,
            {inputs: {items}, steps: {}, context: {}},
            {inputs: {}, context: {}},
            context,
            items,
            async (source, scope) => {
                if (source === '${item.key}') {
                    return (scope.item as {key: string}).key;
                }
                throw new Error(`Unexpected test expression ${source}`);
            },
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.budget_exhausted'
            && error.category === 'budget',
    );

    assert.deepEqual(executed, [0, 1]);
    fixture.step.status = 'failed';
    assertWorkflowValueEqual(
        await executor.tryResolveDeclaredPartial(context),
        {
            outcome: 'partial',
            completed: [{key: 'second', output: {value: 'delayed-success'}}],
            missing: ['first', 'third'],
        },
    );
});

void test('persisted forEach preserves child timeout and its durable partial checkpoint', async () => {
    const now = new Date('2026-08-10T10:00:00.000Z');
    const completedChild: PartialFixtureRun = {
        id: 'child-completed',
        workflowName: 'partial-child',
        status: 'completed',
        executionEpoch: 1,
        leaseToken: 'child-lease-1',
        launchExecutableDigest: stableSha256({child: 'completed'}),
        launchCapabilityDigest: stableSha256({capability: 'child-completed'}),
        inputsJson: '{}',
        callerContextJson: '{}',
        outputsJson: stableJson({value: 'complete'}),
        resultEnvelopeJson: '{}',
        completionSequence: 1,
        finishedAt: now,
        updatedAt: now,
    };
    const timedOutChild: PartialFixtureRun = {
        id: 'child-timeout',
        workflowName: 'partial-child',
        status: 'failed',
        executionEpoch: 1,
        leaseToken: 'child-lease-2',
        launchExecutableDigest: stableSha256({child: 'timeout'}),
        launchCapabilityDigest: stableSha256({capability: 'child-timeout'}),
        inputsJson: '{}',
        callerContextJson: '{}',
        outputsJson: null,
        error: 'Child active wall clock is exhausted.',
        resultEnvelopeJson: stableJson({
            runId: 'child-timeout',
            status: 'failed',
            output: null,
            error: {
                code: 'workflow.active_wall_clock_exhausted',
                category: 'timeout',
                message: 'Child active wall clock is exhausted.',
                stepId: 'child-step',
                actionId: null,
            },
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: stableSha256({catalog: 'child'}),
                workflowGraphHash: stableSha256({graph: 'child'}),
                executionEpoch: 1,
                createdAt: now.toISOString(),
                startedAt: now.toISOString(),
                finishedAt: now.toISOString(),
                durationMs: 0,
            },
        }),
        completionSequence: 2,
        finishedAt: now,
        updatedAt: now,
    };
    const relations: PartialFixtureRelation[] = [
        {
            childWorkflowRunId: completedChild.id,
            parentWorkflowRunId: 'partial-run',
            stepId: 'fan',
            itemKey: 'first',
            status: 'completed',
            createdAt: now,
        },
        {
            childWorkflowRunId: timedOutChild.id,
            parentWorkflowRunId: 'partial-run',
            stepId: 'fan',
            itemKey: 'second',
            status: 'failed',
            createdAt: now,
        },
    ];
    const fixture = createFixture([completedChild, timedOutChild], relations);
    const child = childDefinition();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;
    const context = createContext(fixture.run, child);
    const selected = [
        {item: {}, index: 0, key: 'first', input: {}},
        {item: {}, index: 1, key: 'second', input: {}},
    ];

    await assert.rejects(
        executor.executePersistedForEach(
            rootDefinition(),
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            {
                workflow: child.name,
                maxConcurrency: 1,
                ordering: 'input',
                onFailure: 'retainCompleted',
            },
            child,
            selected,
            context,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.active_wall_clock_exhausted'
            && error.category === 'timeout'
            && error.stepId === 'fan',
    );

    fixture.step.status = 'failed';
    assertWorkflowValueEqual(
        await executor.tryResolveDeclaredPartial(context),
        {
            outcome: 'partial',
            completed: [{key: 'first', output: {value: 'complete'}}],
            missing: ['second'],
        },
    );
});

void test('persisted child launch preserves typed input validator failures', async () => {
    const fixture = createFixture();
    const launcher = {
        async launchPersistedChildFromSnapshot(): Promise<never> {
            throw new WorkflowEngineLaunchError(
                'classify_task.input_binding_invalid',
                'Task and prepared context keys do not match.',
            );
        },
    };
    const moduleRef = {
        get(token: unknown) {
            assert.equal(token, WorkflowEngineLaunchService);
            return launcher;
        },
    } as unknown as ModuleRef;
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        moduleRef,
    ) as unknown as PrivateExecutor;
    const child = childDefinition('example.validateChild');

    await assert.rejects(
        executor.createPersistedChild(
            rootDefinition(),
            child,
            'partial-root',
            rootNode(),
            {id: fixture.step.id, attempt: 1},
            null,
            {task: 'invalid'},
            createContext(fixture.run, child),
            1,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'classify_task.input_binding_invalid'
            && error.category === 'validation'
            && error.stepId === 'fan',
    );
});

void test('every active agent session rejects a missing continuation outcome', async () => {
    const fixture = createFixture();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;

    for (const policy of ['prefer', 'required'] as const) {
        await assert.rejects(
            executor.persistAgentSession(
                'partial-root',
                agentSessionNode(),
                {
                    bindTo: '${inputs.binding}',
                    strategy: 'fresh',
                    policy,
                },
                {
                    request: {kind: 'fresh', policy},
                    parentCheckpointId: null,
                },
                {kind: 'none'},
                sessionSubjectDigest({project: 'project-1'}),
                {provider: 'openai', model: 'test-model'},
                createSessionContext(fixture.run),
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.session_continuation_missing'
                && error.category === 'provider'
                && error.stepId === 'agent-step',
        );
    }
});

void test('preferred fork falls back to fresh for a missing source while required rejects it', async () => {
    const fixture = createFixture();
    let readCalls = 0;
    const sessions = createSessionService({
        fixture,
        onRead() {
            readCalls += 1;
            throw new Error('read must not run without a source checkpoint');
        },
    });
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        {} as ModuleRef,
        sessions,
    ) as unknown as PrivateExecutor;
    const session = {
        bindTo: '${inputs.binding}',
        strategy: 'fork',
        from: '${inputs.sessionRef}',
    } satisfies WorkflowSession;
    const scope = {
        inputs: {},
        steps: {},
        context: {},
    };
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const context = createSessionContext(fixture.run);
    const subjectDigest = sessionSubjectDigest({project: 'project-1'});

    assert.deepEqual(
        await executor.resolveAgentSession(
            agentSessionNode(),
            session,
            scope,
            subjectDigest,
            modelDecision,
            context,
            async () => undefined,
        ),
        {
            request: {kind: 'fresh', policy: 'prefer'},
            parentCheckpointId: null,
        },
    );
    await assert.rejects(
        executor.resolveAgentSession(
            agentSessionNode(),
            {...session, policy: 'required'},
            scope,
            subjectDigest,
            modelDecision,
            context,
            async () => undefined,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.session_source_missing',
    );
    assert.equal(readCalls, 0);
});

void test('an active session never degrades to stateless when checkpoint service is unavailable', async () => {
    const fixture = createFixture();
    const executor = createExecutor(fixture.dataSource) as unknown as PrivateExecutor;

    await assert.rejects(
        executor.resolveAgentSession(
            agentSessionNode(),
            {
                bindTo: '${inputs.binding}',
                strategy: 'fresh',
            },
            {inputs: {}, steps: {}, context: {}},
            sessionSubjectDigest({project: 'project-1'}),
            {provider: 'openai', model: 'test-model'},
            createSessionContext(fixture.run),
            async () => undefined,
        ),
        (error: unknown) =>
            error instanceof WorkflowEngineExecutionError
            && error.code === 'workflow.capability_unavailable'
            && error.category === 'availability',
    );
});

void test('preferred fork preflight falls back only for missing or expired checkpoints', async () => {
    const fixture = createFixture();
    const unavailable = [
        new WorkflowEngineStateNotFoundError('checkpoint is missing'),
        new WorkflowSessionCheckpointUnavailableError('checkpoint has expired', 'expired'),
    ];
    const subjectDigest = sessionSubjectDigest({project: 'project-1'});
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const scope = {inputs: {}, steps: {}, context: {}};

    for (const expectedError of unavailable) {
        let readCalls = 0;
        const sessions = createSessionService({
            fixture,
            onRead() {
                readCalls += 1;
                throw expectedError;
            },
        });
        const executor = createExecutor(
            fixture.dataSource,
            undefined,
            {} as ModuleRef,
            sessions,
        ) as unknown as PrivateExecutor;
        const preferred = {
            bindTo: '${inputs.binding}',
            strategy: 'fork',
            from: '${inputs.sessionRef}',
        } satisfies WorkflowSession;

        assert.deepEqual(
            await executor.resolveAgentSession(
                agentSessionNode(),
                preferred,
                scope,
                subjectDigest,
                modelDecision,
                createSessionContext(fixture.run),
                async () => 'checkpoint-unavailable',
            ),
            {
                request: {kind: 'fresh', policy: 'prefer'},
                parentCheckpointId: null,
            },
        );
        await assert.rejects(
            executor.resolveAgentSession(
                agentSessionNode(),
                {...preferred, policy: 'required'},
                scope,
                subjectDigest,
                modelDecision,
                createSessionContext(fixture.run),
                async () => 'checkpoint-unavailable',
            ),
            (error: unknown) => error === expectedError,
        );
        assert.equal(readCalls, 2);
    }
});

void test('agent session persistence records truthful fresh and branched continuation lineage', async () => {
    const fixture = createFixture();
    const createCalls: Array<Record<string, unknown>> = [];
    const readCalls: Array<Record<string, unknown>> = [];
    const checkpoints = new Map<string, WorkflowSessionCheckpoint>();
    const sessions = createSessionService({
        fixture,
        onCreate(input) {
            createCalls.push(input as unknown as Record<string, unknown>);
            const checkpointId = `checkpoint-${createCalls.length}`;
            const checkpoint = sessionCheckpoint({
                checkpointId,
                fixture,
                strategy: input.strategy,
                parentCheckpointId: input.parentCheckpointId ?? null,
                continuationId: input.continuationId,
                subjectDigest: input.subjectDigest,
            });
            checkpoints.set(checkpointId, checkpoint);
            return checkpoint;
        },
        onRead(input) {
            readCalls.push(input as unknown as Record<string, unknown>);
            const checkpoint = checkpoints.get(input.checkpointId);
            assert.ok(checkpoint);
            return checkpoint;
        },
    });
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        {} as ModuleRef,
        sessions,
    ) as unknown as PrivateExecutor;
    const freshSession = {
        bindTo: '${inputs.binding}',
        strategy: 'fresh',
    } satisfies WorkflowSession;
    const forkSession = {
        bindTo: '${inputs.binding}',
        strategy: 'fork',
        from: '${inputs.sessionRef}',
    } satisfies WorkflowSession;
    const scope = {
        inputs: {
            binding: {project: 'project-1'},
            sessionRef: 'checkpoint-1',
        },
        steps: {},
        context: {},
    };
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const context = createSessionContext(fixture.run);
    let bindingEvaluations = 0;
    const evaluateExpression = async (source: string): Promise<unknown> => {
        if (source === '${inputs.binding}') {
            bindingEvaluations += 1;
            return scope.inputs.binding;
        }
        if (source === '${inputs.sessionRef}') return scope.inputs.sessionRef;
        throw new Error(`Unexpected expression: ${source}`);
    };
    const subjectDigest = await executor.resolveAgentSessionSubjectDigest(
        forkSession,
        scope,
        agentSessionNode(),
        evaluateExpression,
    );

    assert.equal(subjectDigest, sessionSubjectDigest(scope.inputs.binding));
    const freshCheckpointId = await executor.persistAgentSession(
        'partial-root',
        agentSessionNode(),
        freshSession,
        {
            request: {kind: 'fresh', policy: 'prefer'},
            parentCheckpointId: null,
        },
        {kind: 'fresh', continuationId: 'continuation-parent'},
        subjectDigest,
        modelDecision,
        context,
    );
    assert.equal(freshCheckpointId, 'checkpoint-1');
    const restored = await executor.resolveAgentSession(
        agentSessionNode(),
        forkSession,
        scope,
        subjectDigest,
        modelDecision,
        context,
        evaluateExpression,
    );
    assert.deepEqual(restored, {
        request: {
            kind: 'branch',
            sourceContinuationId: 'continuation-parent',
            policy: 'prefer',
        },
        parentCheckpointId: 'checkpoint-1',
    });
    const forkCheckpointId = await executor.persistAgentSession(
        'partial-root',
        agentSessionNode(),
        forkSession,
        restored,
        {
            kind: 'branched',
            sourceContinuationId: 'continuation-parent',
            continuationId: 'continuation-child',
        },
        subjectDigest,
        modelDecision,
        context,
    );

    assert.equal(forkCheckpointId, 'checkpoint-2');
    assert.equal(bindingEvaluations, 1);
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0]?.launchExecutableDigest, fixture.run.launchExecutableDigest);
    assert.equal(createCalls[0]?.executableDigest, fixture.run.launchCapabilityDigest);
    assert.equal(createCalls[0]?.subjectDigest, subjectDigest);
    assert.equal(createCalls[0]?.strategy, 'fresh');
    assert.equal(createCalls[0]?.parentCheckpointId, null);
    assert.equal(createCalls[0]?.continuationId, 'continuation-parent');
    assert.equal(createCalls[1]?.strategy, 'fork');
    assert.equal(createCalls[1]?.parentCheckpointId, 'checkpoint-1');
    assert.equal(createCalls[1]?.continuationId, 'continuation-child');
    assert.equal(readCalls.length, 1);
    assert.equal(readCalls[0]?.launchExecutableDigest, fixture.run.launchExecutableDigest);
    assert.equal(readCalls[0]?.executableDigest, fixture.run.launchCapabilityDigest);
    assert.equal(readCalls[0]?.subjectDigest, subjectDigest);
});

void test('captured inline session forks use the admitted owner capability digest', async () => {
    const fixture = createFixture();
    const ownerCapabilityDigest = fixture.run.launchCapabilityDigest;
    assert.ok(ownerCapabilityDigest);
    let checkpoint: WorkflowSessionCheckpoint | null = null;
    const sessions = createSessionService({
        fixture,
        onCreate(input) {
            assert.equal(input.executableDigest, ownerCapabilityDigest);
            checkpoint = sessionCheckpoint({
                checkpointId: 'checkpoint-inline-owner',
                fixture,
                strategy: input.strategy,
                parentCheckpointId: input.parentCheckpointId ?? null,
                continuationId: input.continuationId,
                subjectDigest: input.subjectDigest,
            });
            return checkpoint;
        },
        onRead(input) {
            if (input.executableDigest !== ownerCapabilityDigest) {
                throw new Error('owner capability digest mismatch');
            }
            assert.ok(checkpoint);
            return checkpoint;
        },
    });
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        {} as ModuleRef,
        sessions,
    ) as unknown as PrivateExecutor;
    const inlineCapabilityDigest = stableSha256({capability: 'inline-child'});
    assert.notEqual(inlineCapabilityDigest, ownerCapabilityDigest);
    const session = {
        bindTo: '${inputs.binding}',
        strategy: 'fork',
        from: '${inputs.sessionRef}',
        policy: 'required',
    } satisfies WorkflowSession;
    const scope = {
        inputs: {
            binding: {scope: 'review'},
            sessionRef: 'checkpoint-inline-owner',
        },
        steps: {},
        context: {},
    };
    const subjectDigest = sessionSubjectDigest(scope.inputs.binding);
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const context = createSessionContext(fixture.run);
    await executor.persistAgentSession(
        'audit',
        agentSessionNode(),
        {bindTo: '${inputs.binding}', strategy: 'fresh'},
        {request: {kind: 'fresh', policy: 'required'}, parentCheckpointId: null},
        {kind: 'fresh', continuationId: 'continuation-warmup'},
        subjectDigest,
        modelDecision,
        context,
    );
    const restored = await executor.resolveAgentSession(
        agentSessionNode(),
        session,
        scope,
        subjectDigest,
        modelDecision,
        context,
        async () => scope.inputs.sessionRef,
    );
    assert.deepEqual(restored, {
        request: {
            kind: 'branch',
            sourceContinuationId: 'continuation-warmup',
            policy: 'required',
        },
        parentCheckpointId: 'checkpoint-inline-owner',
    });

    const contextRecord = context as Record<string, unknown>;
    const changedContext = {
        ...contextRecord,
        acquired: {
            ...(contextRecord.acquired as Record<string, unknown>),
            run: {...fixture.run, launchCapabilityDigest: inlineCapabilityDigest},
        },
    };
    await assert.rejects(
        executor.resolveAgentSession(
            agentSessionNode(),
            session,
            scope,
            subjectDigest,
            modelDecision,
            changedContext,
            async () => scope.inputs.sessionRef,
        ),
        /owner capability digest mismatch/u,
    );
});

void test('required branch rejects fresh fallback and invalid continuation lineage', async () => {
    const fixture = createFixture();
    let createCalls = 0;
    const sessions = createSessionService({
        fixture,
        onCreate() {
            createCalls += 1;
            throw new Error('invalid continuation lineage must not be persisted');
        },
    });
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        {} as ModuleRef,
        sessions,
    ) as unknown as PrivateExecutor;
    const session = {
        bindTo: '${inputs.binding}',
        strategy: 'fork',
        from: '${inputs.sessionRef}',
        policy: 'required',
    } satisfies WorkflowSession;
    const resolved = {
        request: {
            kind: 'branch',
            sourceContinuationId: 'continuation-parent',
            policy: 'required',
        },
        parentCheckpointId: 'checkpoint-parent',
    } satisfies Awaited<ReturnType<PrivateExecutor['resolveAgentSession']>>;
    const subjectDigest = sessionSubjectDigest({project: 'project-1'});
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const context = createSessionContext(fixture.run);

    for (const outcome of [
        {kind: 'fresh', continuationId: 'continuation-child'},
        {
            kind: 'branched',
            sourceContinuationId: 'continuation-other',
            continuationId: 'continuation-child',
        },
        {
            kind: 'branched',
            sourceContinuationId: 'continuation-parent',
            continuationId: 'continuation-parent',
        },
    ] satisfies readonly ContinuationOutcome[]) {
        await assert.rejects(
            executor.persistAgentSession(
                'partial-root',
                agentSessionNode(),
                session,
                resolved,
                outcome,
                subjectDigest,
                modelDecision,
                context,
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineExecutionError
                && error.code === 'workflow.session_outcome_invalid'
                && error.category === 'provider',
        );
    }
    assert.equal(createCalls, 0);
});

void test('agent session persistence and restore use the root launch digest for child workflow runs', async () => {
    const rootLaunchExecutableDigest = stableSha256({executable: 'root-launch'});
    const childLaunchExecutableDigest = stableSha256({executable: 'child-launch'});
    const fixture = createFixture([{
        id: 'root-run',
        status: 'running',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        launchExecutableDigest: rootLaunchExecutableDigest,
        launchCapabilityDigest: stableSha256({capability: 'root-launch'}),
        inputsJson: '{}',
        callerContextJson: '{}',
    }]);
    fixture.run.launchExecutableDigest = childLaunchExecutableDigest;
    const createCalls: Array<Record<string, unknown>> = [];
    const readCalls: Array<Record<string, unknown>> = [];
    let checkpoint: WorkflowSessionCheckpoint | null = null;
    const sessions = createSessionService({
        fixture,
        onCreate(input) {
            createCalls.push(input as unknown as Record<string, unknown>);
            checkpoint = sessionCheckpoint({
                checkpointId: 'checkpoint-child',
                fixture,
                strategy: input.strategy,
                parentCheckpointId: input.parentCheckpointId ?? null,
                continuationId: input.continuationId,
                subjectDigest: input.subjectDigest,
            });
            return checkpoint;
        },
        onRead(input) {
            readCalls.push(input as unknown as Record<string, unknown>);
            assert.ok(checkpoint);
            return checkpoint;
        },
    });
    const relations: Pick<WorkflowRunRelationService, 'requireActiveRunChainWithManager'> = {
        async requireActiveRunChainWithManager(_manager, workflowRunId) {
            assert.equal(workflowRunId, fixture.run.id);
            return [
                {
                    workflowRunId: 'root-run',
                    executionEpoch: 2,
                    status: 'running',
                    runtimePolicyJson: '{}',
                },
                {
                    workflowRunId: fixture.run.id,
                    executionEpoch: fixture.run.executionEpoch,
                    status: 'running',
                    runtimePolicyJson: '{}',
                },
            ];
        },
    };
    const executor = createExecutor(
        fixture.dataSource,
        undefined,
        {} as ModuleRef,
        sessions,
        relations,
    ) as unknown as PrivateExecutor;
    const session = {
        bindTo: '${inputs.binding}',
        strategy: 'fork',
        from: '${inputs.sessionRef}',
    } satisfies WorkflowSession;
    const scope = {inputs: {}, steps: {}, context: {}};
    const modelDecision = {provider: 'openai', model: 'test-model'};
    const context = createSessionContext(fixture.run);
    const subjectDigest = sessionSubjectDigest({project: 'project-1'});

    const persistedCheckpointId = await executor.persistAgentSession(
        'partial-root',
        agentSessionNode(),
        {bindTo: '${inputs.binding}', strategy: 'fresh'},
        {
            request: {kind: 'fresh', policy: 'prefer'},
            parentCheckpointId: null,
        },
        {kind: 'fresh', continuationId: 'continuation-child-run'},
        subjectDigest,
        modelDecision,
        context,
    );
    assert.equal(persistedCheckpointId, 'checkpoint-child');
    const restored = await executor.resolveAgentSession(
        agentSessionNode(),
        session,
        scope,
        subjectDigest,
        modelDecision,
        context,
        async () => 'checkpoint-child',
    );
    assert.deepEqual(restored, {
        request: {
            kind: 'branch',
            sourceContinuationId: 'continuation-child-run',
            policy: 'prefer',
        },
        parentCheckpointId: 'checkpoint-child',
    });
    assert.equal(fixture.run.launchExecutableDigest, childLaunchExecutableDigest);
    assert.equal(createCalls[0]?.launchExecutableDigest, rootLaunchExecutableDigest);
    assert.equal(readCalls[0]?.launchExecutableDigest, rootLaunchExecutableDigest);
    assert.equal(createCalls[0]?.subjectDigest, subjectDigest);
    assert.equal(readCalls[0]?.subjectDigest, subjectDigest);
});

function agentSessionNode() {
    return {
        id: 'agent-step',
        kind: 'agent',
        definition: {id: 'agent-step', agent: 'test-agent'},
    };
}

function sessionSubjectDigest(binding: WorkflowValue): string {
    return stableSha256({
        kind: 'workflow_session_subject',
        version: 1,
        value: binding,
    });
}

function createSessionContext(run: PartialFixtureRun): unknown {
    const context = createContext(run) as Record<string, unknown>;
    return {
        ...context,
        userId: 'user-1',
        snapshot: {
            ...(context.snapshot as Record<string, unknown>),
            catalogSnapshotId: 'snapshot-1',
        },
    };
}

function sessionCheckpoint(input: {
    checkpointId: string;
    fixture: {run: PartialFixtureRun};
    strategy: 'fresh' | 'fork';
    parentCheckpointId: string | null;
    continuationId: string;
    subjectDigest: string;
}): WorkflowSessionCheckpoint {
    return {
        checkpointId: input.checkpointId,
        workflowRunId: input.fixture.run.id,
        stepId: 'agent-step',
        ownerUserId: 'user-1',
        teamId: null,
        executableDigest: input.fixture.run.launchCapabilityDigest,
        subjectDigest: input.subjectDigest,
        bindingDigest: stableSha256({checkpointId: input.checkpointId}),
        strategy: input.strategy,
        provider: 'openai',
        model: 'test-model',
        parentCheckpointId: input.parentCheckpointId,
        continuationId: input.continuationId,
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: new Date('2099-07-28T09:00:00.000Z'),
    };
}

function createSessionService(options: {
    fixture: {run: PartialFixtureRun};
    onCreate?: (
        input: Parameters<WorkflowSessionCheckpointService['create']>[0],
    ) => WorkflowSessionCheckpoint | Promise<WorkflowSessionCheckpoint>;
    onRead?: (
        input: Parameters<WorkflowSessionCheckpointService['read']>[0],
    ) => WorkflowSessionCheckpoint | Promise<WorkflowSessionCheckpoint>;
}): Pick<WorkflowSessionCheckpointService, 'create' | 'read'> {
    return {
        async create(input) {
            if (options.onCreate !== undefined) return options.onCreate(input);
            throw new Error(
                `Unexpected session checkpoint creation for run "${options.fixture.run.id}".`,
            );
        },
        async read(input) {
            if (options.onRead !== undefined) return options.onRead(input);
            throw new Error(
                `Unexpected session checkpoint read for run "${options.fixture.run.id}".`,
            );
        },
    };
}

function createExecutor(
    dataSource: DataSource,
    inputValidators?: Pick<WorkflowInputValidatorRegistryService, 'validate'>,
    moduleRef: ModuleRef = {} as ModuleRef,
    sessions?: Pick<WorkflowSessionCheckpointService, 'create' | 'read'>,
    relations?: Pick<WorkflowRunRelationService, 'requireActiveRunChainWithManager'>,
): WorkflowEngineExecutorService {
    const relationService = relations ?? {
        async requireActiveRunChainWithManager(_manager, workflowRunId: string) {
            return [{
                workflowRunId,
                executionEpoch: 1,
                status: 'running' as const,
                runtimePolicyJson: '{}',
            }];
        },
    };
    return new WorkflowEngineExecutorService(
        dataSource,
        {} as WorkflowResultOutboxService,
        moduleRef,
        relationService as WorkflowRunRelationService,
        {} as AppConfig,
        {} as WorkflowEngineBudgetHooksService,
        undefined,
        undefined,
        undefined,
        undefined,
        sessions as WorkflowSessionCheckpointService | undefined,
        inputValidators as WorkflowInputValidatorRegistryService | undefined,
    );
}

function createFixture(
    additionalRuns: readonly PartialFixtureRun[] = [],
    relations: readonly PartialFixtureRelation[] = [],
): {
    dataSource: DataSource;
    run: PartialFixtureRun;
    step: PartialFixtureStep;
} {
    const run = {
        id: 'partial-run',
        workflowName: 'partial-root',
        status: 'running',
        executionEpoch: 3,
        leaseToken: 'lease-3',
        launchExecutableDigest: stableSha256({executable: 'parent-root'}),
        launchCapabilityDigest: stableSha256({capability: 'owner-capability'}),
        inputsJson: '{}',
        callerContextJson: '{}',
        startedAt: new Date('2026-08-10T09:00:00.000Z'),
    };
    const step = {
        id: 11,
        workflowRunId: run.id,
        workflowName: 'partial-root',
        stepId: 'fan',
        status: 'started',
        executionEpoch: run.executionEpoch,
        leaseToken: run.leaseToken,
        metadataJson: stableJson({}),
    };
    const stepRepository = {
        async find(options: {where?: {status?: string}}) {
            return options.where?.status === 'completed' ? [] : [step];
        },
        async findOneBy({id}: {id: number}) {
            return id === step.id ? step : null;
        },
        createQueryBuilder() {
            const query = {
                update() {
                    return query;
                },
                set(values: {metadataJson: string}) {
                    query.values = values;
                    return query;
                },
                where() {
                    return query;
                },
                andWhere() {
                    return query;
                },
                async execute() {
                    step.metadataJson = query.values.metadataJson;
                    return {affected: 1};
                },
                values: {metadataJson: step.metadataJson},
            };
            return query;
        },
    };
    const runs = [run, ...additionalRuns];
    const runRepository = {
        async findOneBy({id}: {id: string}) {
            return runs.find((candidate) => candidate.id === id) ?? null;
        },
    };
    const relationRepository = {
        async find() {
            return relations;
        },
        async findOneBy({childWorkflowRunId}: {childWorkflowRunId: string}) {
            return relations.find((candidate) =>
                candidate.childWorkflowRunId === childWorkflowRunId
            ) ?? null;
        },
    };
    const manager = {
        getRepository(entity: unknown) {
            if (entity === WorkflowRunEntity) return runRepository;
            if (entity === WorkflowRunRelationEntity) return relationRepository;
            return stepRepository;
        },
    };
    const dataSource = {
        getRepository(entity: unknown) {
            if (entity === WorkflowRunEntity) return runRepository;
            if (entity === WorkflowRunRelationEntity) return relationRepository;
            return stepRepository;
        },
        async transaction<T>(callback: (transactionManager: typeof manager) => Promise<T>) {
            return callback(manager);
        },
    } as unknown as DataSource;
    return {dataSource, run, step};
}

function createContext(
    run: PartialFixtureRun,
    child = childDefinition(),
): unknown {
    const root = rootDefinition();
    const contracts = {
        'sprout://contracts/root-input': root.inputSchema,
        'sprout://contracts/root-output': root.outputSchema,
        'sprout://contracts/child-input': child.inputSchema,
        'sprout://contracts/child-output': child.outputSchema,
    };
    return {
        acquired: {
            run,
            lease: {
                executionEpoch: 3,
                leaseToken: 'lease-3',
            },
        },
        snapshot: {
            graph: root.graph,
            definitions: [root, child],
            runtimePolicy: {
                exhaustion: 'partial_if_supported',
                limits: {parallelSteps: 1},
                dependencyWait: {
                    postTerminalArtifactRetentionMs: 60_000,
                },
            },
        },
        definitions: new Map<string, unknown>([
            [root.name, root],
            [child.name, child],
        ]),
        contracts,
        contractBundles: new Map(),
        zodRegistry: createTestZodRegistry(contracts),
        connectionBindings: {},
        userId: null,
        teamId: null,
        signal: new AbortController().signal,
        budget: {assertWallClock: () => undefined, remainingWallClockMs: () => Number.POSITIVE_INFINITY},
    };
}

function createTestZodRegistry(
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ZodContractRegistry {
    const registry = new ZodContractRegistry();
    for (const [contractId, schema] of Object.entries(contracts)) {
        registry.register({
            contractId,
            schemaDigest: stableSha256(schema),
        }, z.unknown());
    }
    return registry;
}

function assertWorkflowValueEqual(actual: unknown, expected: unknown): void {
    assert.deepEqual(
        JSON.parse(stableJson(actual)),
        JSON.parse(stableJson(expected)),
    );
}

function rootNode(ordering: 'input' | 'completion' = 'input') {
    return {
        id: 'fan',
        kind: 'forEach',
        ordinal: 0,
        dependencies: [],
        childWorkflowNames: ['partial-child'],
        effectKinds: [],
        definition: {
            id: 'fan',
            forEach: {
                workflow: 'partial-child',
                ordering,
            },
        },
    };
}

function rootDefinition() {
    const node = rootNode();
    return {
        name: 'partial-root',
        graphDigest: 'sha256:root',
        graph: {
            name: 'partial-root',
            inputSchema: 'sprout://contracts/root-input',
            outputSchema: 'sprout://contracts/root-output',
            partialOutcome: {
                discriminatorPath: '$.outcome',
                literal: 'partial',
                completedItemIdsPath: '$.completed[*].key',
                missingItemIdsPath: '$.missing',
            },
            returns: {
                outcome: 'partial',
                completed: '${steps.fan.output.completed}',
                missing: '${steps.fan.output.missingKeys}',
            },
            nodes: [node],
        },
        inputSchema: {type: 'object'},
        outputSchema: {
            type: 'object',
            properties: {
                outcome: {const: 'partial'},
                completed: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            key: {type: 'string'},
                            output: {
                                type: 'object',
                                properties: {value: {type: 'string'}},
                                required: ['value'],
                                additionalProperties: false,
                            },
                        },
                        required: ['key', 'output'],
                        additionalProperties: false,
                    },
                },
                missing: {type: 'array', items: {type: 'string'}},
            },
            required: ['outcome', 'completed', 'missing'],
            additionalProperties: false,
        },
    };
}

function childDefinition(inputValidator: string | null = null) {
    return {
        name: 'partial-child',
        graphDigest: 'sha256:child',
        graph: {
            name: 'partial-child',
            inputSchema: 'sprout://contracts/child-input',
            inputValidator,
            outputSchema: 'sprout://contracts/child-output',
            nodes: [],
        },
        inputSchema: {type: 'object'},
        outputSchema: {
            type: 'object',
            properties: {value: {type: 'string'}},
            required: ['value'],
            additionalProperties: false,
        },
    };
}
