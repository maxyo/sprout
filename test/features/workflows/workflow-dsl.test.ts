import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    CompiledWorkflowGraphSchema,
    compileWorkflowDsl,
    COMPILED_WORKFLOW_GRAPH_VERSION,
    isCompiledWorkflowEntrypoint,
    isCurrentCompiledWorkflowGraph,
    WorkflowCompilationError,
} from '../../../src/features/workflows/engine/compiler';
import {
    stableSha256,
    stableJson,
} from '../../../src/features/workflows/engine/common';
import {
    materializeWorkflowDsl,
    parseWorkflowDslYaml,
    WorkflowBranchConfigSchema,
    WorkflowDslSchema,
    WorkflowDslSourceSchema,
    WorkflowToolStepSchema,
} from '../../../src/features/workflows/engine/dsl';
import {WorkflowDslJsonSchema} from '../../../src/features/workflows/engine/json-schema';
import {resolveWorkflowValueAsync} from '../../../src/features/workflows/engine/data-transfer';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {collectWorkflowStepEvaluables, workflowStepEvaluableSources} from '../../../src/features/workflows/workflow-step-expressions';
import {resolveWorkflowGraphReachability} from '../../../src/features/workflows/engine/reachability';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const INPUT_SCHEMA = 'sprout://contracts/example-input';
const OUTPUT_SCHEMA = 'sprout://contracts/example-result';

function testScriptEnvironment() {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'context', type: '{}'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{finding: string; task: {id: string}; otherTask: {id: string}; publish: boolean; targetVersion: number; mode: string; result: unknown; outer: boolean; inner: boolean; prepare: boolean; responders: string[]}'},
            {name: 'item', type: '{id: string}'},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: `{
                seed: {output: {finding: string}};
                prepare: {output: {name: string}};
                remap: {output: {projectProfile: {name: string}}};
                research: {output: {blockingQuestions: {id: string; prompt: string}[]; findings: {id: string}[]; mode: string}};
                checkFindings: {output: {completed: {key: string; output: unknown}[]}};
                directChild: {output: {report: string}};
                clarify: {output: unknown};
                publish: {output: unknown};
                finalize: {output: {report: string}};
                run: {output: unknown};
                value: {output: unknown};
                intake: {output: {question: string}};
                clarification: {output: unknown};
                source: {output: {sessionRef: string}};
                binding: {output: {name: string}};
                forked: {output: unknown};
                workspace: {output: {mounts: unknown[]}};
                inspect: {output: unknown};
                audit: {output: unknown};
                warmup: {output: unknown; sessionRef: string};
                "warm-up": {output: unknown; sessionRef: string};
                classify: {output: unknown};
            }`},
        ],
    });
}

function actionDescriptor(
    operation: string,
    revision = 1,
    requiredApproval: 'none' | 'normal' | 'critical' = 'normal',
) {
    const contract = (usage: 'request' | 'inspection' | 'result') => {
        const contractId = `sprout://contracts/${operation}-${usage}`;
        const schemaDigest = stableSha256({operation, revision, usage});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        descriptorDigest: stableSha256({operation, revision}),
        requiredApproval,
        packageRuntimeBinding: null,
        request: contract('request'),
        inspection: contract('inspection'),
        result: contract('result'),
    };
}

function resolvedToolDescriptor(toolId: string, revision = 1) {
    const mutation = toolId === 'example_publish_report' || toolId === 'example_publish';
    const descriptor = actionDescriptor(
        toolId,
        revision,
        mutation ? 'normal' : 'none',
    );
    return {
        effect: mutation ? 'mutation' as const : 'read' as const,
        idempotent: true,
        surfaces: ['workflow'] as const,
        descriptorDigest: descriptor.descriptorDigest,
        requiredApproval: mutation ? descriptor.requiredApproval : null,
        packageRuntimeBinding: null,
        integrationIds: [],
        input: descriptor.request,
        inspection: mutation ? descriptor.inspection : null,
        output: {
            ...descriptor.result,
            contractId: toolId === 'workflow_inspect_project'
                ? 'sprout://contracts/project-profile'
                : descriptor.result.contractId,
            effectiveSchemaId: toolId === 'workflow_inspect_project'
                ? `sprout://contracts/project-profile#sha256=`
                    + descriptor.result.schemaDigest.slice('sha256:'.length)
                : descriptor.result.effectiveSchemaId,
        },
    };
}

function compileTestWorkflow(input: unknown) {
    return compileWorkflowDsl(input, {
        resolveToolDescriptor: ({toolId}) => resolvedToolDescriptor(toolId),
        resolveZodEnvironment: testScriptEnvironment,
    });
}

function workflowDefinition(): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'engine-contract-example',
        description: 'Exercises the workflow DSL compiler contract.',
        goal: 'Compile a representative workflow graph for tests.',
        assistantGuide: {
            summary: 'Compile the representative workflow test graph.',
            useWhen: ['A compiler test needs a representative entrypoint workflow.'],
            doNotUseWhen: ['A child workflow fixture is required.'],
            sideEffects: ['Does not perform external side effects.'],
            launchConditions: ['The fixture inputs satisfy its declared contract.'],
        },
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            seed: {
                value: {finding: '${inputs.finding}'},
            },
            prepare: {
                tool: 'workflow_inspect_project',
                with: {
                    task: '${inputs.task}',
                    finding: '${steps.seed.output.finding}',
                    session: null,
                },
            },
            remap: {
                tool: 'example_remap',
                with: {
                    projectProfile: '${steps.prepare.output}',
                    explicitNull: null,
                },
            },
            research: {
                agent: 'repository-researcher',
                llm: {
                    provider: 'openai',
                    model: 'gpt-5.6',
                    reasoningEffort: 'high',
                    parameters: {temperature: 0.1, maxOutputTokens: 8_000},
                },
                session: {
                    strategy: 'fresh',
                    bindTo: '${steps.remap.output.projectProfile}',
                },
                with: {
                    task: '${inputs.task}',
                    projectProfile: '${steps.remap.output.projectProfile}',
                },
                outputSchema: 'sprout://contracts/research-result',
            },
            clarify: {
                questionSet: {
                    when: "${(size(steps.research.output.blockingQuestions) > 0)}",
                    idempotencyKey: '${inputs.task.id}',
                    policy: 'first',
                    timeoutMs: 120_000,
                    questions: '${steps.research.output.blockingQuestions}',
                },
            },
            checkFindings: {
                forEach: {
                    items: '${steps.research.output.findings}',
                    key: '${item.id}',
                    maxItems: 20,
                    maxConcurrency: 2,
                    execution: 'persistedChild',
                    workflow: 'check-finding',
                    with: {
                        finding: '${item}',
                        task: '${inputs.task}',
                    },
                    ordering: 'input',
                    onFailure: 'retainCompleted',
                },
            },
            directChild: {
                workflow: 'summarize-findings',
                execution: 'nested',
                with: {
                    findings: '${steps.checkFindings.output.completed}',
                },
            },
            choose: {
                branch: {
                    value: '${steps.research.output.mode}',
                    allowedValues: ['publish', 'skip'],
                    cases: [
                        {
                            value: 'publish',
                            target: {step: 'publish'},
                        },
                        {
                            value: 'skip',
                            target: {
                                workflow: 'record-skip',
                                with: {taskId: '${inputs.task.id}'},
                            },
                        },
                    ],
                },
            },
            publish: {
                tool: 'example_publish_report',
                when: '${inputs.publish}',
                approval: 'critical',
                with: {
                    taskId: '${inputs.task.id}',
                    report: '${steps.directChild.output}',
                    expectedVersion: '${inputs.targetVersion}',
                },
            },
            finalize: {
                value: {
                    report: '${steps.directChild.output}',
                    answers: '${steps.clarify.output}',
                    publication: '${steps.publish.output}',
                },
            },
        },
        returns: {
            outcome: 'complete',
            report: '${steps.finalize.output.report}',
        },
    };
}

void test('dslVersion 3 accepts the foundational step, with, session, and result forms', () => {
    const workflow = WorkflowDslSourceSchema.parse(workflowDefinition());
    assert.equal(workflow.dslVersion, 3);
    assert.equal(workflow.entrypoint, true);
    assert.deepEqual(workflow.steps[1], {
        id: 'prepare',
        tool: 'workflow_inspect_project',
        with: {
            task: '${inputs.task}',
            finding: '${steps.seed.output.finding}',
            session: null,
        },
        onFailure: 'fail',
        report: 'visible',
    });
    assert.deepEqual(workflow.returns, {
        outcome: 'complete',
        report: '${steps.finalize.output.report}',
    });
    const publish = workflow.steps.find((step) => step.id === 'publish');
    assert.ok(publish !== undefined && 'tool' in publish);
    assert.equal(publish.onFailure, 'fail');
});

void test('mutation Tool owns a strict fail-or-return ambiguous outcome policy', () => {
    const base = {
        id: 'publish',
        tool: 'example_publish',
        with: {reportId: 'report-1'},
    };
    assert.equal(WorkflowToolStepSchema.parse(base).onFailure, 'fail');
    assert.equal(WorkflowToolStepSchema.parse({
        ...base,
        onFailure: 'return',
    }).onFailure, 'return');
    assert.equal(WorkflowToolStepSchema.safeParse({
        ...base,
        onFailure: 'continue',
    }).success, false);
});

void test('Tool approval accepts none, preserves defaults, and stays strict', () => {
    const parsed = WorkflowToolStepSchema.parse({
        id: 'publish',
        tool: 'example_publish',
        approval: 'none',
        with: {reportId: 'report-1'},
    });
    assert.equal(parsed.approval, 'none');
    assert.equal(parsed.onFailure, 'fail');
    assert.equal(WorkflowToolStepSchema.safeParse({
        ...parsed,
        unexpected: true,
    }).success, false);
});

void test('workflow metadata is preserved in the compiled graph', () => {
    const compiled = compileTestWorkflow(workflowDefinition());
    assert.equal(compiled.description, 'Exercises the workflow DSL compiler contract.');
    assert.equal(compiled.goal, 'Compile a representative workflow graph for tests.');
    assert.deepEqual(compiled.assistantGuide, {
        summary: 'Compile the representative workflow test graph.',
        useWhen: ['A compiler test needs a representative entrypoint workflow.'],
        doNotUseWhen: ['A child workflow fixture is required.'],
        sideEffects: ['Does not perform external side effects.'],
        launchConditions: ['The fixture inputs satisfy its declared contract.'],
    });
});

void test('branch validates allowed values even when a default target exists', () => {
    const duplicateAllowed = WorkflowBranchConfigSchema.safeParse({
        value: '${inputs.mode}',
        allowedValues: ['first', 'first'],
        cases: [{value: 'first', target: {step: 'result'}}],
        default: {step: 'result'},
    });
    assert.equal(duplicateAllowed.success, false);
    if (!duplicateAllowed.success) {
        assert.match(duplicateAllowed.error.message, /allowedValues must be unique/u);
    }

    const undeclaredCase = WorkflowBranchConfigSchema.safeParse({
        value: '${inputs.mode}',
        allowedValues: ['first'],
        cases: [{value: 'second', target: {step: 'result'}}],
        default: {step: 'result'},
    });
    assert.equal(undeclaredCase.success, false);
    if (!undeclaredCase.success) {
        assert.match(undeclaredCase.error.message, /case value is not declared/u);
    }
});

void test('dslVersion 3 YAML parser accepts literal workflow names and direct LLM configuration', () => {
    const workflow = parseWorkflowDslYaml(`
dslVersion: 3
name: yaml-contract
inputSchema: sprout://contracts/yaml-input
outputSchema: sprout://contracts/yaml-output
runtimePolicy:
  exhaustion: fail
steps:
  run:
    agent: reviewer
    llm:
      candidates:
        - provider: openai
          model: gpt-5.6
          reasoningEffort: high
        - provider: anthropic
          model: claude-opus
          parameters:
            maxTokens: 12000
    session:
      strategy: fresh
      bindTo: \${inputs}
    with:
      task: \${inputs.task}
    outputSchema: sprout://contracts/yaml-output
returns: \${steps.run.output}
`);
    assert.equal(workflow.name, 'yaml-contract');
    assert.equal(workflow.steps.length, 1);
});

void test('compiler emits deterministic digests, descriptor contracts, and literal children', () => {
    const firstDefinition = workflowDefinition();
    const secondDefinition = workflowDefinition();
    const prepare = (
        secondDefinition.steps as Record<string, Record<string, unknown>>
    ).prepare;
    prepare.with = {
        session: null,
        task: '${inputs.task}',
        finding: '${steps.seed.output.finding}',
    };

    const first = compileTestWorkflow(firstDefinition);
    const second = compileTestWorkflow(secondDefinition);
    assert.equal(first.definitionDigest, second.definitionDigest);
    assert.equal(first.graphDigest, second.graphDigest);
    assert.equal(isCompiledWorkflowEntrypoint(first), true);
    assert.match(first.graphDigest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.limits.agentCalls, 0);
    assert.equal(first.limits.parallelSteps, 0);
    const prepareNode = first.nodes.find(({id}) => id === 'prepare');
    assert.ok(prepareNode !== undefined && 'tool' in prepareNode.definition);
    assert.equal(
        prepareNode.definition.outputSchema,
        'sprout://contracts/project-profile',
    );
    assert.deepEqual(first.literalChildWorkflowNames, [
        'check-finding',
        'record-skip',
        'summarize-findings',
    ]);
    assert.equal(first.edges.some((edge) =>
        edge.from === 'seed' && edge.to === 'prepare' && edge.kind === 'data'
    ), true);
    assert.equal(first.edges.some((edge) =>
        edge.from === 'choose' && edge.to === 'publish' && edge.kind === 'branch'
    ), true);
    assert.equal(first.effects.some((effect) =>
        effect.stepId === 'research' && effect.kind === 'model_call'
    ), true);
    assert.equal(first.effects.some((effect) =>
        effect.actionId === 'invoke'
        && effect.declaredEffect === 'external_mutation'
    ), true);
    const publishNode = first.nodes.find(({id}) => id === 'publish');
    assert.equal(publishNode?.toolDescriptor?.inspection?.contractId, actionDescriptor(
        'example_publish_report',
    ).inspection.contractId);
    assert.ok(publishNode !== undefined && 'tool' in publishNode.definition);
    assert.deepEqual(publishNode.definition.mutation, {
        actionId: 'invoke',
        executionApproval: 'critical',
        onFailure: 'fail',
        maxApprovalSetStages: 1,
        maxKnownContinuationAttemptsPerStage: 1,
    });

    const changed = workflowDefinition();
    const changedPrepare = (
        changed.steps as Record<string, Record<string, unknown>>
    ).prepare;
    changedPrepare.with = {
        task: '${inputs.otherTask}',
        session: null,
    };
    assert.notEqual(compileTestWorkflow(changed).graphDigest, first.graphDigest);
});

void test('compiler derives action contracts from the registered descriptor and hashes them', () => {
    const definition = workflowDefinition();
    const first = compileTestWorkflow(definition);
    const changedDescriptor = compileWorkflowDsl(definition, {
        resolveToolDescriptor: ({toolId}) => resolvedToolDescriptor(toolId, 2),
        resolveZodEnvironment: testScriptEnvironment,
    });
    assert.equal(first.definitionDigest, changedDescriptor.definitionDigest);
    assert.notEqual(first.graphDigest, changedDescriptor.graphDigest);

    assert.throws(
        () => compileWorkflowDsl(definition, {
            resolveToolDescriptor: ({toolId}) =>
                toolId === 'example_publish_report'
                    ? undefined
                    : resolvedToolDescriptor(toolId),
            resolveZodEnvironment: testScriptEnvironment,
        }),
        /requires an available workflow Tool "example_publish_report"/u,
    );

    const sourceOwnedDescriptor = workflowDefinition();
    const publish = (
        sourceOwnedDescriptor.steps as Record<string, Record<string, unknown>>
    ).publish;
    assert.ok(publish !== undefined && 'tool' in publish);
    publish.outputSchema = 'sprout://contracts/source-owned-result';
    assert.equal(WorkflowDslSourceSchema.safeParse(sourceOwnedDescriptor).success, false);
});

void test('compiler fails closed when a Tool descriptor is unavailable or invalid', () => {
    assert.throws(
        () => compileWorkflowDsl(workflowDefinition()),
        /requires an available workflow Tool "workflow_inspect_project"/u,
    );
    assert.throws(
        () => compileWorkflowDsl(workflowDefinition(), {
            resolveToolDescriptor: ({toolId}) => ({
                ...resolvedToolDescriptor(toolId),
                output: {
                    ...resolvedToolDescriptor(toolId).output,
                    contractId: 'not-a-contract-id',
                },
            }),
        }),
        /descriptor for "workflow_inspect_project" is invalid/u,
    );
});

void test('root input validator is literal, persisted in the graph, and covered by digests', () => {
    const omitted = compileTestWorkflow(workflowDefinition());
    assert.equal(omitted.inputValidator, null);
    assert.equal(
        Object.prototype.hasOwnProperty.call(omitted, 'inputValidator'),
        true,
    );

    const definition = workflowDefinition();
    definition.inputValidator = 'classification.classifyTaskInputBinding';
    const parsed = WorkflowDslSourceSchema.parse(definition);
    const compiled = compileTestWorkflow(definition);

    assert.equal(
        parsed.inputValidator,
        'classification.classifyTaskInputBinding',
    );
    assert.equal(
        compiled.inputValidator,
        'classification.classifyTaskInputBinding',
    );
    assert.notEqual(compiled.definitionDigest, omitted.definitionDigest);
    assert.notEqual(compiled.graphDigest, omitted.graphDigest);
    assert.equal(WorkflowDslSchema.safeParse({
        ...workflowDefinition(),
        inputValidator: '${inputs.validator}',
    }).success, false);

    assert.equal(
        Object.prototype.hasOwnProperty.call(omitted, 'expressionAsts'),
        false,
    );
    assert.equal(omitted.expressionPrograms.length > 0, true);
    assert.equal(
        omitted.expressionPrograms.every((program) =>
            !Object.prototype.hasOwnProperty.call(program, 'ast')
        ),
        true,
    );

    assert.equal(omitted.compiledVersion, COMPILED_WORKFLOW_GRAPH_VERSION);
    assert.equal(isCurrentCompiledWorkflowGraph(omitted), true);

    for (const missingField of [
        'compiledVersion',
        'entrypoint',
        'description',
        'goal',
        'assistantGuide',
        'inputValidator',
        'preflight',
        'expressionPrograms',
    ] as const) {
        const malformedCurrentGraph: Record<string, unknown> = {...omitted};
        delete malformedCurrentGraph[missingField];
        assert.equal(
            CompiledWorkflowGraphSchema.safeParse(malformedCurrentGraph).success,
            false,
        );
    }
    const malformedToolGraph = structuredClone(omitted);
    const toolNode = malformedToolGraph.nodes.find(
        ({definition}) => 'tool' in definition,
    );
    assert.ok(toolNode !== undefined && 'tool' in toolNode.definition);
    delete (toolNode.definition as {outputSchema?: unknown}).outputSchema;
    assert.equal(
        CompiledWorkflowGraphSchema.safeParse(malformedToolGraph).success,
        false,
    );
});

void test('compiler defaults exhaustion to fail and requires a partial outcome for explicit partial policy', () => {
    const omitted = workflowDefinition();
    delete omitted.runtimePolicy;
    assert.equal(compileTestWorkflow(omitted).runtimePolicy.exhaustion, 'fail');

    const missingPartialOutcome = workflowDefinition();
    missingPartialOutcome.runtimePolicy = {
        exhaustion: 'partial_if_supported',
    };
    delete missingPartialOutcome.partialOutcome;
    assert.throws(
        () => compileTestWorkflow(missingPartialOutcome),
        /partial_if_supported requires partialOutcome/u,
    );

    const partial = workflowDefinition();
    partial.runtimePolicy = {
        exhaustion: 'partial_if_supported',
    };
    partial.partialOutcome = {
        discriminatorPath: '$.outcome',
        literal: 'partial',
        completedItemIdsPath: '$.completedItemIds',
        missingItemIdsPath: '$.missingItemIds',
    };
    const compiled = compileTestWorkflow(partial);
    assert.equal(compiled.runtimePolicy.exhaustion, 'partial_if_supported');
    assert.equal(compiled.limits.agentCalls, 0);
});

void test('dslVersion 3 rejects visibility, legacy versions, legacy transfers, and dynamic children', () => {
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        dslVersion: 1,
    }).success, false);
    for (const legacyField of [
        {visibility: 'public'},
        {public: true},
        {internal: true},
        {schemaVersion: 3},
        {contractVersion: 1},
    ]) {
        assert.equal(WorkflowDslSourceSchema.safeParse({
            ...workflowDefinition(),
            ...legacyField,
        }).success, false);
    }

    const dynamicChild = workflowDefinition();
    (dynamicChild.steps as Record<string, unknown>).directChild = {
        workflow: '${inputs.workflowName}',
        with: {findings: '${steps.checkFindings.output.completed}'},
    };
    assert.equal(WorkflowDslSourceSchema.safeParse(dynamicChild).success, false);

    const legacyTransfer = workflowDefinition();
    (legacyTransfer.steps as Record<string, unknown>).remap = {
        tool: 'example_remap',
        forward: ['${inputs}'],
        map: {task: '${inputs.task}'},
    };
    assert.equal(WorkflowDslSourceSchema.safeParse(legacyTransfer).success, false);
});

void test('dslVersion 3 admits reducible limits and removes authored Tool output schemas', () => {
    const base = {
        dslVersion: 3 as const,
        name: 'v2-workflow',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            value: {
            value: {
                result: '${has(inputs.result) && inputs.result != null '
                    + '? inputs.result : null}',
            },
            },
        },
        returns: '${steps.value.output}',
    };
    const compiled = compileTestWorkflow(base);
    assert.equal(compiled.compiledVersion, COMPILED_WORKFLOW_GRAPH_VERSION);
    assert.equal(compiled.entrypoint, true);
    assert.equal(compiled.expressionPrograms.length > 0, true);
    assert.equal(
        Object.prototype.hasOwnProperty.call(compiled, 'expressionAsts'),
        false,
    );
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...base,
        runtimePolicy: {limits: {functionCalls: 0}},
    }).success, false);
    assert.equal(
        compileTestWorkflow({
            ...base,
            runtimePolicy: {limits: {toolCalls: 7}},
        }).limits.toolCalls,
        7,
    );
    assert.equal(
        compileTestWorkflow({
            ...base,
            runtimePolicy: {limits: {agentCalls: 1, parallelSteps: 1}},
        }).limits.parallelSteps,
        1,
    );
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...base,
        runtimePolicy: {limits: {parallelSteps: 65}},
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...base,
        runtimePolicy: {limits: {toolCalls: 10_001}},
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...base,
        runtimePolicy: {retry: {agentOutputRetries: 1}},
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...base,
        steps: {
            read: {
            tool: 'example_read',
            outputSchema: OUTPUT_SCHEMA,
            },
        },
    }).success, false);
    const child = compileTestWorkflow({...base, entrypoint: false});
    assert.equal(child.entrypoint, false);
    assert.equal(isCompiledWorkflowEntrypoint(child), false);
});

void test('compiler rejects removed workflow.call in every expression position', () => {
    const definition = workflowDefinition();
    (definition.steps as Record<string, unknown>).seed = {
        value: '${workflow.call("workflow.inspectProject", '
            + '{"task": inputs.task})}',
    };

    assert.throws(
        () => compileTestWorkflow(definition),
        /Unknown JavaScript identifier "workflow"/u,
    );
});

void test('reachability applies outer and durable-set when conditions as one conjunction', () => {
    const outerWhen = '${inputs.outer}';
    const innerWhen = '${inputs.inner}';
    const compiled = compileTestWorkflow({
        dslVersion: 3,
        name: 'durable-set-reachability',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            clarify: {
                when: outerWhen,
                questionSet: {
                    when: innerWhen,
                    idempotencyKey: 'clarify',
                    policy: 'first',
                    timeoutMs: 60_000,
                    questions: [{id: 'scope', prompt: 'Which scope?', required: true}],
                },
            },
            publish: {
                tool: 'example_publish',
                when: "${(inputs.outer && inputs.inner)}",
                approval: 'normal',
                with: {publicationId: 'publication'},
            },
        },
        returns: '${steps.publish.output}',
    });

    const prunedByOuter = resolveWorkflowGraphReachability({
        graph: compiled,
        inputs: {outer: false, inner: true},
    });
    assert.deepEqual(prunedByOuter.prunedStepIds, ['clarify', 'publish']);

    const prunedByInner = resolveWorkflowGraphReachability({
        graph: compiled,
        inputs: {outer: true, inner: false},
    });
    assert.deepEqual(prunedByInner.prunedStepIds, ['clarify', 'publish']);

    const reachable = resolveWorkflowGraphReachability({
        graph: compiled,
        inputs: {outer: true, inner: true},
    });
    assert.deepEqual(reachable.reachableStepIds, ['clarify', 'publish']);
});

void test('after sequences a step without turning its source into a branch selection', () => {
    const compiled = compileTestWorkflow({
        dslVersion: 3,
        name: 'sequenced-reachability',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            prepare: {
                tool: 'example_inspect',
                when: '${inputs.prepare}',
                with: {target: 'prepare'},
            },
            publish: {
                tool: 'example_publish',
                approval: 'normal',
                after: ['prepare'],
                with: {publicationId: 'publication'},
            },
        },
        returns: '${steps.publish.output}',
    });

    assert.equal(
        compiled.edges.some((edge) =>
            edge.from === 'prepare' && edge.to === 'publish' && edge.kind === 'sequence'
        ),
        true,
    );
    assert.equal(
        compiled.edges.some((edge) => edge.kind === 'branch'),
        false,
    );

    const sequencedSource = resolveWorkflowGraphReachability({
        graph: compiled,
        inputs: {prepare: true},
    });
    assert.deepEqual(sequencedSource.reachableStepIds, ['prepare', 'publish']);
    assert.deepEqual(sequencedSource.prunedStepIds, []);

    const prunedSource = resolveWorkflowGraphReachability({
        graph: compiled,
        inputs: {prepare: false},
    });
    assert.deepEqual(prunedSource.reachableStepIds, ['publish']);
    assert.deepEqual(prunedSource.prunedStepIds, ['prepare']);
});

void test('question responders are bounded literal users with strict all and quorum rules', () => {
    const questionWorkflow = (
        policy: 'first' | 'all' | 'quorum',
        responders?: string[],
        quorum?: number,
    ) => ({
        dslVersion: 3,
        name: 'question-contract',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: [{
            id: 'clarify',
            questionSet: {
                idempotencyKey: 'question-1',
                policy,
                ...(responders === undefined ? {} : {responders}),
                ...(quorum === undefined ? {} : {quorum}),
                timeoutMs: 60_000,
                questions: [{id: 'scope', prompt: 'Which scope?', required: true}],
            },
        }],
        returns: '${steps.clarify.output}',
    });

    assert.equal(WorkflowDslSchema.safeParse(questionWorkflow('first')).success, true);
    assert.equal(WorkflowDslSchema.safeParse(questionWorkflow('all')).success, false);
    assert.equal(
        WorkflowDslSchema.safeParse(questionWorkflow('all', ['user-1', ' user-1 ']))
            .success,
        false,
    );
    assert.equal(
        WorkflowDslSchema.safeParse({
            ...questionWorkflow('all', ['user-1']),
            steps: [{
                id: 'clarify',
                questionSet: {
                    idempotencyKey: 'question-1',
                    policy: 'all',
                    responders: '${steps.lookup.output.responders}',
                    timeoutMs: 60_000,
                    questions: [{id: 'scope', prompt: 'Which scope?', required: true}],
                },
            }],
        })
            .success,
        false,
    );
    const inputExpression = questionWorkflow('all', ['user-1']);
    (inputExpression.steps[0]?.questionSet as Record<string, unknown>).responders =
        '${inputs.responders}';
    assert.equal(WorkflowDslSchema.safeParse(inputExpression).success, true);
    assert.equal(
        WorkflowDslSchema.safeParse(questionWorkflow(
            'quorum',
            ['user-1', 'user-2'],
            3,
        )).success,
        false,
    );
    const valid = WorkflowDslSchema.parse(questionWorkflow(
        'quorum',
        [' user-1 ', 'user-2'],
        2,
    ));
    const question = valid.steps[0];
    assert.ok(question !== undefined && 'questionSet' in question);
    assert.deepEqual(question.questionSet.responders, ['user-1', 'user-2']);
});

void test('compiler rejects invalid references, duplicate step ids, and cycles', () => {
    const duplicate = WorkflowDslSourceSchema.parse(workflowDefinition());
    (duplicate.steps[1] as {id: string}).id = 'seed';
    assert.equal(WorkflowDslSchema.safeParse(duplicate).success, false);

    const unknown = workflowDefinition();
    (unknown.steps as Record<string, unknown>).finalize = {
        value: {report: '${steps.missing.output}'},
    };
    assert.throws(
        () => compileTestWorkflow(unknown),
        (error: unknown) => error instanceof WorkflowCompilationError
            && /unknown step "missing"/.test(error.message),
    );

    const cycle = {
        dslVersion: 3,
        name: 'cycle',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        runtimePolicy: {exhaustion: 'fail'},
        steps: {
            first: {value: '${steps.second.output}'},
            second: {value: '${steps.first.output}'},
        },
        returns: '${steps.second.output}',
    };
    assert.throws(() => compileTestWorkflow(cycle), /contains a cycle/);

    const excessiveFanOut = workflowDefinition();
    const forEach = (
        excessiveFanOut.steps as Record<string, {forEach: Record<string, unknown>}>
    ).checkFindings.forEach;
    forEach.maxConcurrency = 5;
    assert.equal(compileTestWorkflow(excessiveFanOut).limits.parallelSteps, 0);

    const excessiveIterations = workflowDefinition();
    const iterationForEach = (
        excessiveIterations.steps as Record<string, {forEach: Record<string, unknown>}>
    ).checkFindings.forEach;
    iterationForEach.maxItems = 65;
    assert.equal(compileTestWorkflow(excessiveIterations).limits.loopIterations, 0);
});

void test('compiler rejects unsafe or malformed workflow expressions', () => {
    for (const expression of [
        '${process.env}',
        "${task(inputs)}",
        "${workflowIndex(steps, inputs.step)}",
        '${inputs.unclosed',
    ]) {
        const definition = workflowDefinition();
        definition.steps = {value: {value: expression}};
        definition.returns = '${steps.value.output}';
        assert.throws(
            () => compileTestWorkflow(definition),
            /workflow expression|Unsupported|Unterminated|token|literal step|Expected eof|JavaScript identifier|unavailable in workflow scripts/i,
        );
    }
});

void test('DSL JSON Schema uses the engine Draft 2020-12 dialect without legacy fields', () => {
    assert.equal(WorkflowDslJsonSchema.jsonSchema.$schema, undefined);
    assert.equal(WorkflowDslJsonSchema.jsonSchema.$id, 'sprout://contracts/workflow-dsl');
    assert.equal(WorkflowDslJsonSchema.jsonSchema.additionalProperties, false);
    const stepsSchema = (
        WorkflowDslJsonSchema.jsonSchema.properties as Readonly<Record<string, unknown>>
    ).steps as Readonly<Record<string, unknown>>;
    assert.equal(stepsSchema.type, 'object');
    assert.equal(stepsSchema.minProperties, 1);
    assert.deepEqual(stepsSchema.propertyNames, {
        type: 'string',
        pattern: '^[A-Za-z][A-Za-z0-9_-]{0,127}$',
    });
    assert.equal(typeof stepsSchema.additionalProperties, 'object');
    assert.equal(Object.prototype.hasOwnProperty.call(stepsSchema, 'items'), false);
    const sourceStepAlternatives = (
        stepsSchema.additionalProperties as Readonly<{
            anyOf: readonly Readonly<Record<string, unknown>>[];
        }>
    ).anyOf.flatMap((alternative) => {
        const nested = alternative.anyOf;
        return Array.isArray(nested)
            ? nested as readonly Readonly<Record<string, unknown>>[]
            : [alternative];
    });
    for (const alternative of sourceStepAlternatives) {
        const properties = alternative.properties;
        assert.ok(properties !== undefined && typeof properties === 'object');
        assert.equal(Object.prototype.hasOwnProperty.call(properties, 'id'), false);
    }
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        steps: [{id: 'legacy', value: null}],
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        steps: {value: {id: 'value', value: null}},
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        steps: {},
    }).success, false);
    assert.doesNotMatch(
        JSON.stringify(WorkflowDslJsonSchema.jsonSchema),
        /schemaVersion|contractVersion|agentOutputRetries|\/v[0-9]+/,
    );
    const runtimePolicySchema = JSON.stringify((
        WorkflowDslJsonSchema.jsonSchema.properties as
            Readonly<Record<string, unknown>>
    ).runtimePolicy);
    assert.match(runtimePolicySchema, /"limits"/u);
    assert.doesNotMatch(runtimePolicySchema, /"functionCalls"/u);
    assert.match(runtimePolicySchema, /"parallelSteps"/u);
    assert.doesNotMatch(
        runtimePolicySchema,
        /"agentOutputRetries"/u,
    );
});

void test('workflow-local agents are versionless and source-order invariant', () => {
    const localAgent = {
        name: 'task-classifier',
        identity: {
            description: 'Classifies a bounded task.',
            task: 'Return only the requested structured classification.',
        },
        llm: {
            provider: 'openai',
            model: 'gpt-5.6-mini',
            parameters: {temperature: 0},
        },
        runtime: {mode: 'direct'},
        tools: [],
        requiredIntegrations: [],
        delegation: {delegable: false},
    };
    const first = {
        ...workflowDefinition(),
        agents: {
            include: ['./agents'],
            definitions: [localAgent],
        },
    };
    const second = {
        ...workflowDefinition(),
        agents: {
            definitions: [localAgent],
            include: ['./agents'],
        },
    };
    assert.deepEqual(
        WorkflowDslSourceSchema.parse(first).agents,
        WorkflowDslSourceSchema.parse(second).agents,
    );
    assert.equal(
        compileTestWorkflow(first).definitionDigest,
        compileTestWorkflow(second).definitionDigest,
    );
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        agents: {
            definitions: [{
                ...localAgent,
                defaults: {
                    session: {policy: 'disabled'},
                    outputSchema: 'sprout://contracts/agent-default-output',
                },
            }],
        },
    }).success, true);
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        agents: {include: ['../agents']},
    }).success, true, 'a sibling agent directory inside the package is admissible');

    for (const invalidAgents of [
        {definitions: [{...localAgent, schemaVersion: 2}]},
        {definitions: [{...localAgent, runtime: {mode: 'direct', limits: {maxAttempts: 0}}}]},
        {definitions: [{...localAgent, runtime: {mode: 'unsupported'}}]},
        {definitions: [{...localAgent, delegation: {delegable: true}}]},
        {definitions: [{...localAgent, defaults: {}}]},
        {definitions: [{
            ...localAgent,
            defaults: {session: {policy: 'disabled', strategy: 'fresh'}},
        }]},
        {definitions: [{
            ...localAgent,
            defaults: {outputSchema: {$id: 'sprout://contracts/not-inline'}},
        }]},
        {include: ['${inputs.agentPath}']},
        ['./agents'],
    ]) {
        assert.equal(WorkflowDslSourceSchema.safeParse({
            ...workflowDefinition(),
            agents: invalidAgents,
        }).success, false);
    }
    const legacyAgentsKey = ['local', 'Agents'].join('');
    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...workflowDefinition(),
        [legacyAgentsKey]: [],
    }).success, false);
});

void test('workflow-local agents compile host-forbidden tool arg policies', () => {
    const source = {
        ...workflowDefinition(),
        agents: {
            definitions: [{
                name: 'commit-reader',
                identity: {
                    description: 'Reads recent commits without broadening filters.',
                    task: 'Read only the commit slice requested by the workflow.',
                },
                runtime: {mode: 'direct'},
                tools: [{
                    list_commits: {
                        args: {
                            since: {forbidden: true},
                            until: {forbidden: true},
                            author: {forbidden: true},
                        },
                    },
                }],
                requiredIntegrations: ['gitlab'],
                delegation: {delegable: false},
            }],
        },
    };

    const parsed = WorkflowDslSourceSchema.parse(source);
    assert.deepEqual(parsed.agents.definitions[0]?.tools, [{
        list_commits: {
            args: {
                since: {forbidden: true},
                until: {forbidden: true},
                author: {forbidden: true},
            },
        },
    }]);
    assert.doesNotThrow(() => compileTestWorkflow(source));
});

void test('static workflow and local-agent metadata do not become JavaScript programs', () => {
    const compiled = compileTestWorkflow({
        dslVersion: 3,
        name: 'literal-agent-template',
        description: 'Keep ${this is documentation, not JavaScript} literal.',
        agents: {
            definitions: [{
                name: 'template-author',
                identity: {
                    description: 'Writes templates containing ${literal placeholders}.',
                    task: 'Preserve ${this is not valid JavaScript} exactly as written.',
                },
                runtime: {mode: 'direct'},
                tools: [],
                requiredIntegrations: [],
                delegation: {delegable: false},
            }],
        },
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {result: {value: {status: 'ok'}}},
        returns: {status: 'ok'},
    });

    assert.deepEqual(compiled.expressionPrograms, []);
});

void test('question prompts in a literal list compile JavaScript programs and step dependencies', async () => {
    const prompt = "${(\"Clarify: \" + steps.intake.output.question)}";
    const workflow = {
        dslVersion: 3,
        name: 'question-prompt-reference',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            intake: {value: {question: 'Which repository?'}},
            clarification: {
                questionSet: {
                    idempotencyKey: 'clarification',
                    policy: 'first',
                    timeoutMs: 60_000,
                    questions: [{id: 'requirements', prompt}],
                },
            },
        },
        returns: '${steps.clarification.output}',
    };
    const compiled = compileTestWorkflow(workflow);
    assert.equal(compiled.expressionPrograms.filter(({source}) => source === prompt).length, 1);
    assert.ok(compiled.edges.some(({from, to}) => from === 'intake' && to === 'clarification'));
    const node = compiled.nodes.find(({id}) => id === 'clarification');
    assert.ok(node && 'questionSet' in node.definition);
    assert.ok(collectWorkflowStepEvaluables(node).flatMap(workflowStepEvaluableSources).includes(prompt));
    const resolved = await resolveWorkflowValueAsync(node.definition.questionSet.questions, {
        inputs: {}, context: {}, steps: {intake: {output: {question: 'Which repository?'}}},
    }, async (source, scope) => {
        const programs = compiled.expressionPrograms.filter((program) => program.source === source);
        assert.equal(programs.length, 1);
        return evaluateWorkflowExpression(programs[0].source, scope);
    });
    assert.equal(stableJson(resolved), stableJson([{id: 'requirements', prompt: 'Clarify: Which repository?', required: true}]));
    const missing = structuredClone(workflow);
    missing.steps.clarification.questionSet.questions[0].prompt = '${steps.missing.output.question}';
    assert.throws(() => compileTestWorkflow(missing), /references unknown step "missing"/u);
});

void test('fork session.from is compiled as an expression dependency', () => {
    const workflow = {
        dslVersion: 3,
        name: 'fork-session-reference',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            source: {value: {sessionRef: 'session-1'}},
            binding: {value: {revision: 'revision-1'}},
            forked: {
                agent: 'reviewer',
                session: {
                    strategy: 'fork',
                    from: '${steps.source.output.sessionRef}',
                    bindTo: '${steps.binding.output}',
                },
                outputSchema: OUTPUT_SCHEMA,
            },
        },
        returns: '${steps.forked.output}',
    };
    const compiled = compileTestWorkflow(workflow);

    assert.deepEqual(
        compiled.edges.filter(({to}) => to === 'forked'),
        [
            {from: 'binding', to: 'forked', kind: 'data'},
            {from: 'source', to: 'forked', kind: 'data'},
        ],
    );
    assert.ok(compiled.expressionPrograms.some(
        ({source}) => source === '${steps.source.output.sessionRef}',
    ));

    const missing = structuredClone(workflow);
    const forked = missing.steps.forked;
    assert.ok(forked.session.strategy === 'fork');
    forked.session.from = '${steps.missing.output.sessionRef}';
    assert.throws(
        () => compileTestWorkflow(missing),
        /references unknown step "missing"/u,
    );

    const missingBinding = structuredClone(workflow);
    const missingBindingFork = missingBinding.steps.forked;
    assert.equal(missingBindingFork.session.strategy, 'fork');
    missingBindingFork.session.bindTo = '${steps.missing.output}';
    assert.throws(
        () => compileTestWorkflow(missingBinding),
        /references unknown step "missing"/u,
    );
});

void test('agent mounts are compiled as an expression dependency', () => {
    const compiled = compileTestWorkflow({
        dslVersion: 3,
        name: 'dynamic-agent-mounts',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            workspace: {value: {mounts: []}},
            inspect: {
                agent: 'repository-researcher',
                mounts: '${steps.workspace.output.mounts}',
                outputSchema: OUTPUT_SCHEMA,
            },
        },
        returns: '${steps.inspect.output}',
    });

    assert.ok(compiled.expressionPrograms.some(
        ({source}) => source === '${steps.workspace.output.mounts}',
    ));
    assert.deepEqual(
        compiled.edges.filter(({to}) => to === 'inspect'),
        [{from: 'workspace', to: 'inspect', kind: 'data'}],
    );
});

void test('an omitted step integration mapping binds the one alias of each required provider', () => {
    const workflow = (integrations: Record<string, string>) => ({
        dslVersion: 3,
        name: 'integration-inference',
        integrations,
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            audit: {
                agent: 'reviewer',
                outputSchema: OUTPUT_SCHEMA,
                with: {task: '${inputs.task}'},
            },
        },
        returns: '${steps.audit.output}',
    });
    const compile = (integrations: Record<string, string>) => compileWorkflowDsl(
        workflow(integrations),
        {
            resolveToolDescriptor: ({toolId}) => resolvedToolDescriptor(toolId),
            resolveZodEnvironment: testScriptEnvironment,
            resolveIntegrationRequirements: (request): Record<string, string> =>
                request.kind === 'agent' ? {gitlab: 'gitlab'} : {},
        },
    );

    const bound = compile({source: 'gitlab', tracker: 'jira'}).nodes
        .find(({id}) => id === 'audit')?.definition;
    assert.deepEqual(
        bound !== undefined && 'agent' in bound ? bound.integrations : undefined,
        {gitlab: 'source'},
    );

    assert.throws(
        () => compile({tracker: 'jira'}),
        /agent step "audit" needs integration provider "gitlab", which no workflow alias declares/u,
    );
    assert.throws(
        () => compile({mirror: 'gitlab', source: 'gitlab'}),
        /matches workflow aliases \[mirror, source\]/u,
    );
});

void test('an empty step integration mapping is rejected in favour of omitting the field', () => {
    assert.equal(WorkflowDslSchema.safeParse({
        ...workflowDefinition(),
        steps: [{
            id: 'observe',
            agent: 'reviewer',
            integrations: {},
            outputSchema: OUTPUT_SCHEMA,
        }],
        returns: '${steps.observe.output}',
    }).success, false);

    assert.equal(WorkflowDslSchema.safeParse({
        ...workflowDefinition(),
        steps: [{
            id: 'observe',
            agent: 'reviewer',
            outputSchema: OUTPUT_SCHEMA,
        }],
        returns: '${steps.observe.output}',
    }).success, true);
});

void test('session forkOf names the agent step whose session is forked', () => {
    const workflow = {
        dslVersion: 3,
        name: 'fork-session-sugar',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            warmup: {
                agent: 'reviewer',
                session: {policy: 'required', strategy: 'fresh', bindTo: '${inputs}'},
                outputSchema: OUTPUT_SCHEMA,
            },
            forked: {
                agent: 'reviewer',
                session: {policy: 'required', strategy: 'fork', forkOf: 'warmup', bindTo: '${inputs}'},
                outputSchema: OUTPUT_SCHEMA,
            },
        },
        returns: '${steps.forked.output}',
    };
    const compiled = compileTestWorkflow(workflow);

    assert.deepEqual(
        compiled.edges.filter(({to}) => to === 'forked'),
        [{from: 'warmup', to: 'forked', kind: 'data'}],
    );
    const forked = compiled.nodes.find(({id}) => id === 'forked')?.definition;
    assert.deepEqual(
        forked !== undefined && 'agent' in forked ? forked.session : undefined,
        {
            policy: 'required',
            strategy: 'fork',
            from: '${steps.warmup.sessionRef}',
            bindTo: '${inputs}',
        },
    );

    const quoted = structuredClone(workflow);
    const quotedSteps: Record<string, unknown> = quoted.steps;
    quotedSteps['warm-up'] = quotedSteps.warmup;
    delete quotedSteps.warmup;
    quoted.steps.forked.session.forkOf = 'warm-up';
    const quotedForked = compileTestWorkflow(quoted).nodes
        .find(({id}) => id === 'forked')?.definition;
    const quotedSession = quotedForked !== undefined && 'agent' in quotedForked
        ? quotedForked.session
        : undefined;
    assert.equal(
        quotedSession !== undefined && 'from' in quotedSession
            ? quotedSession.from
            : undefined,
        '${steps["warm-up"].sessionRef}',
    );

    const withFrom = structuredClone(workflow);
    Object.assign(withFrom.steps.forked.session, {from: '${steps.warmup.sessionRef}'});
    assert.throws(
        () => compileTestWorkflow(withFrom),
        /must declare either forkOf or from, not both/u,
    );

    const unknownSource = structuredClone(workflow);
    unknownSource.steps.forked.session.forkOf = 'missing';
    assert.throws(
        () => compileTestWorkflow(unknownSource),
        /forkOf names unknown step "missing"/u,
    );

    const valueSource = structuredClone(workflow);
    Object.assign(valueSource.steps, {warmup: {value: {sessionRef: 'session-1'}}});
    assert.throws(
        () => compileTestWorkflow(valueSource),
        /which is not an agent step/u,
    );
});

void test('active workflow sessions require bindTo and disabled sessions forbid it', () => {
    assert.equal(WorkflowDslSchema.safeParse({
        ...workflowDefinition(),
        steps: [{
            id: 'agent',
            agent: 'reviewer',
            session: {strategy: 'fresh'},
            outputSchema: OUTPUT_SCHEMA,
        }],
        returns: '${steps.agent.output}',
    }).success, false);

    assert.equal(WorkflowDslSchema.safeParse({
        ...workflowDefinition(),
        steps: [{
            id: 'agent',
            agent: 'reviewer',
            session: {policy: 'disabled', bindTo: '${inputs}'},
            outputSchema: OUTPUT_SCHEMA,
        }],
        returns: '${steps.agent.output}',
    }).success, false);
});

void test('direct DSL materialization resolves inline local-agent step defaults', () => {
    const localAgent = {
        name: 'task-classifier',
        identity: {
            description: 'Classifies a bounded task.',
            task: 'Return only the requested structured classification.',
        },
        defaults: {
            session: {policy: 'disabled'},
            outputSchema: {
                type: 'object',
                additionalProperties: false,
                title: 'Agent-owned output',
            },
        },
        runtime: {mode: 'direct'},
        delegation: {delegable: false},
    };
    const source = {
        dslVersion: 3,
        name: 'inline-agent-defaults',
        agents: {definitions: [localAgent]},
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            classify: {
            agent: 'task-classifier',
            with: '${inputs}',
            },
        },
        returns: '${steps.classify.output}',
    };
    assert.equal(WorkflowDslSourceSchema.safeParse(source).success, true);
    const materialized = materializeWorkflowDsl(source);
    const classify = materialized.workflow.steps[0];
    assert.ok(classify && 'agent' in classify);
    assert.deepEqual(classify.session, {policy: 'disabled'});
    assert.match(classify.outputSchema, /^sprout:\/\/inline-contracts\/[a-f0-9]{64}$/u);
    assert.equal(
        materialized.inlineContracts.find(({stepId}) => stepId === 'classify')
            ?.schema.title,
        'Agent-owned output',
    );
    const graph = compileTestWorkflow(source);
    const node = graph.nodes[0];
    assert.ok(node && 'agent' in node.definition);
    assert.equal(node.definition.outputSchema, classify.outputSchema);

    const unresolved = {
        ...source,
        agents: {
            definitions: [{
                ...localAgent,
                defaults: undefined,
            }],
        },
    };
    assert.equal(WorkflowDslSourceSchema.safeParse(unresolved).success, true);
    assert.throws(
        () => materializeWorkflowDsl(unresolved),
        /outputSchema/u,
    );
});

void test('inline schemas materialize to stable engine-owned contract identifiers', () => {
    const source = {
        ...workflowDefinition(),
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                password: {type: 'string'},
            },
            required: ['password'],
        },
        outputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                result: {type: 'string'},
            },
            required: ['result'],
        },
        steps: {
            value: {
            value: {result: '${inputs.password}'},
            outputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    result: {type: 'string'},
                },
                required: ['result'],
            },
            },
        },
        returns: '${steps.value.output}',
    };
    assert.equal(WorkflowDslSourceSchema.safeParse(source).success, true);
    const first = materializeWorkflowDsl(source);
    const second = materializeWorkflowDsl(source);
    assert.deepEqual(first, second);
    assert.equal(first.inlineContracts.length, 3);
    assert.match(first.workflow.inputSchema, /^sprout:\/\/inline-contracts\/[a-f0-9]{64}$/u);
    const inputContract = first.inlineContracts.find(
        (contract) => contract.usage === 'workflow_input',
    );
    assert.equal(inputContract?.schema.$id, first.workflow.inputSchema);
    assert.equal(inputContract?.schema.$schema, undefined);

    for (const invalidSchema of [
        {$id: 'sprout://contracts/author-owned', type: 'object'},
        {$schema: 'http://json-schema.org/draft-07/schema#', type: 'object'},
        {$ref: first.workflow.inputSchema},
    ]) {
        assert.equal(WorkflowDslSourceSchema.safeParse({
            ...source,
            inputSchema: invalidSchema,
        }).success, false);
    }
});

void test('agent memory delivery participates in dependencies, snapshots and explain/eval expressions', () => {
    const memoryDelivery = '${[{text: steps.seed.output.finding, references: [{entity: "Note", id: "note-1"}]}]}';
    const source = {
        dslVersion: 3, name: 'agent-memory-delivery', inputSchema: INPUT_SCHEMA, outputSchema: OUTPUT_SCHEMA,
        steps: {
            seed: {value: {finding: 'Retained memory text'}},
            run: {agent: 'reviewer', memoryDelivery, with: {task: 'Review'}, outputSchema: OUTPUT_SCHEMA},
        },
        returns: '${steps.run.output}',
    };
    const graph = compileTestWorkflow(source);
    const node = graph.nodes.find(({id}) => id === 'run');
    assert.ok(node && 'agent' in node.definition);
    assert.deepEqual(node.dependencies, ['seed']);
    assert.ok(graph.edges.some(({from, to}) => from === 'seed' && to === 'run'));
    assert.equal(graph.expressionPrograms.filter(({source: expression}) => expression === memoryDelivery).length, 1);
    assert.ok(collectWorkflowStepEvaluables(node).some(slot => slot.slot === 'memoryDelivery' && workflowStepEvaluableSources(slot).includes(memoryDelivery)));
    const restored = CompiledWorkflowGraphSchema.parse(JSON.parse(JSON.stringify(graph)) as unknown).nodes.find(({id}) => id === 'run');
    assert.ok(restored && 'agent' in restored.definition);
    assert.equal(restored.definition.memoryDelivery, memoryDelivery);
    assert.throws(() => compileTestWorkflow({...source, steps: {...source.steps, run: {...source.steps.run, memoryDelivery: '${[steps.missing.output]}'}}}), /references unknown step "missing"/u);
});
