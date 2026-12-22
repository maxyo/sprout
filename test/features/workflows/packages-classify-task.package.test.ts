import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {validateWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {
    bundleWorkflowContractSchema,
    compileWorkflowJsonSchema,
} from '../../../src/features/workflows/engine/json-schema-validation';
import {
    COMPILED_WORKFLOW_GRAPH_VERSION,
} from '../../../src/features/workflows/engine/compiler';
import {
    evaluateWorkflowExpression,
} from '../../../src/features/workflows/engine/expression';
import {
    ClassifyTaskInputSchema,
    ClassifyTaskOutputSchema,
    TaskClassificationDraftSchema,
} from '../../../src/features/workflows/classification';

const CATALOG_ROOT = path.resolve('packages/core');
const WORKFLOW_PATH = path.join(
    CATALOG_ROOT,
    'workflows',
    'shared',
    'classify-task',
    'workflow.yaml',
);
const FIXTURE_DIR = path.join(
    CATALOG_ROOT,
    'workflows',
    'shared',
    'classify-task',
    'evals',
    'fixtures',
);
const FIXTURE_PATH = path.join(FIXTURE_DIR, 'input.valid.json');
const INVALID_FIXTURE_NAME = 'input.catalog-mismatch.json';
const PERMUTATION_BASE_FIXTURE_PATH = path.join(FIXTURE_DIR, 'input.permutation-base.json');
const PERMUTATION_SHUFFLED_FIXTURE_PATH = path.join(
    FIXTURE_DIR,
    'input.permutation-shuffled.json',
);
const CANONICAL_EVIDENCE_EXPRESSION =
    '${(inputs.context?.evidenceCatalog ?? []).filter((entry) => '
    + '(steps.classify.output.evidenceIndices.some((index) => '
    + '(workflowEqual(index, entry.evidenceIndex))))).map((entry) => '
    + '(workflowIndex(inputs.evidences, entry.evidenceIndex)))}';
const CANONICAL_CONFIDENCE_EXPRESSION =
    '${((inputs.context?.contradictions ?? []).some((contradiction) => '
    + '(contradiction.blocking)) ? "low" : (((!(inputs.context?.coverage?.complete ?? true))'
    + ' && (steps.classify.output.confidence !== "low")) ? "medium" : '
    + '((((steps.classify.output.confidence === "high") || '
    + '(steps.classify.output.confidence === "very_high")) && '
    + '(size(steps.classify.output.evidenceIndices) === 0)) ? "medium" : '
    + 'steps.classify.output.confidence)))}';

void test('core package classifies prepared input through a bounded two-stage JavaScript flow', () => {
    const validated = validateWorkflowPackageCatalog(CATALOG_ROOT, {
        resolveAgentConfig: () => undefined,
    });

    assert.ok(validated.catalog.packages.some(({name}) =>
        name === '@sprout/core'
    ));
    // The baseline protects against accidentally dropping the core contracts while
    // allowing additive domain contracts to evolve independently.
    assert.ok(validated.catalog.contracts.length >= 67);

    const workflow = validated.catalog.workflows.find(({name}) =>
        name === 'classify-task'
    );
    assert.ok(workflow);
    assert.equal(workflow.graph.inputValidator, null);
    assert.deepEqual(workflow.graph.nodes.map((node) => [node.id, node.kind]), [
        ['classify', 'agent'],
        ['finalize', 'value'],
    ]);
    assert.equal(
        workflow.graph.compiledVersion,
        COMPILED_WORKFLOW_GRAPH_VERSION,
    );
    assert.deepEqual(workflow.graph.runtimePolicy.limits, {
        agentCalls: 0,
        toolCalls: 0,
        wallClockMs: 0,
        contextBytes: 0,
        outputBytes: 0,
        payloadReadBytesPerItem: 0,
        totalPayloadReadBytes: 0,
        evidenceItems: 0,
        parallelSteps: 0,
        loopIterations: 0,
        selectedItems: 0,
    });
    assert.equal(workflow.graph.runtimePolicy.retry.readOnlyRetries, 0);
    assert.equal(workflow.graph.runtimePolicy.retry.agentOutputRetries, 0);
    assert.equal(workflow.graph.runtimePolicy.exhaustion, 'fail');
    assert.equal(workflow.graph.returns, '${steps.finalize.output}');
    assert.deepEqual(workflow.graph.preflight, {assert: []});

    const discoveredWorkflow = validated.discoveredPackages
        .flatMap(({workflows}) => workflows)
        .find(({name}) => name === 'classify-task');
    const localAgentSource = discoveredWorkflow
        ?.agents.find(({name}) => name === 'task-classifier');
    const localAgent = localAgentSource?.config;
    assert.equal(localAgent?.name, 'task-classifier');
    assert.equal(localAgentSource?.llmSelection, undefined);
    assert.deepEqual(localAgentSource?.defaults?.session, {policy: 'disabled'});
    assert.equal(
        localAgentSource?.defaults?.outputSchema,
        'sprout://contracts/task-classification-draft',
    );
    assert.deepEqual(localAgent?.runtime, {
        mode: 'direct',
        limits: {maxAttempts: 2},
    });
    assert.match(
        localAgent?.identity.task ?? '',
        /very_high requires explicit outcome\/scope\/consequence signals,\s+complete coverage, and no meaningful contradiction\./u,
    );
    assert.match(
        localAgent?.identity.task ?? '',
        /If any prepared contradiction is marked blocking and it could change the affected\s+surface, blast radius, or evidence interpretation, keep confidence at low/u,
    );
    assert.match(
        localAgent?.identity.task ?? '',
        /Within UI tasks, one bounded screen or panel is\s+component\. Use local for an isolated control, style rule, or helper only when its\s+requested behavior does not involve the containing screen or panel state/u,
    );
    assert.deepEqual(localAgent?.tools, []);
    assert.deepEqual(localAgent?.requiredIntegrations, []);
    assert.equal(localAgent?.delegation?.delegable, false);

    const workflowSource = readFileSync(WORKFLOW_PATH, 'utf8');
    assert.match(workflowSource, /^agents:\n\s{2}include:\n\s{4}- \.\/agents$/mu);
    const workflowDocument = loadYaml(workflowSource, {schema: JSON_SCHEMA});
    assert.ok(isRecord(workflowDocument));
    const classifyStep = workflowStep(workflowDocument, 'classify');
    const finalizeStep = workflowStep(workflowDocument, 'finalize');
    assert.equal(classifyStep.agent, 'task-classifier');
    assert.deepEqual(classifyStep.with, {
        task: '${inputs.task}',
        context: '${inputs.context}',
    });
    assert.equal('map' in classifyStep, false);
    assert.deepEqual(classifyStep.llm, {profile: 'balanced'});
    assert.equal('session' in classifyStep, false);
    assert.equal('outputSchema' in classifyStep, false);
    const compiledClassifyStep = workflow.graph.nodes.find(({id}) => id === 'classify');
    assert.ok(compiledClassifyStep && 'agent' in compiledClassifyStep.definition);
    assert.deepEqual(compiledClassifyStep.definition.session, {policy: 'disabled'});
    assert.equal(
        compiledClassifyStep.definition.outputSchema,
        'sprout://contracts/task-classification-draft',
    );

    assert.equal('fn' in finalizeStep, false);
    assert.deepEqual(finalizeStep.assert, [{
        message: 'The classifier selected an evidence index outside the supplied catalog.',
        items: [
            "${steps.classify.output.evidenceIndices.every((index) => (((index >= 0) && (index < size(inputs.evidences)))))}",
        ],
    }]);
    assert.deepEqual(finalizeStep.value, {
        profile: {
            taskKey: '${inputs.task.key}',
            kind: '${steps.classify.output.kind}',
            scope: '${steps.classify.output.scope}',
            criticality: '${steps.classify.output.criticality}',
            confidence: CANONICAL_CONFIDENCE_EXPRESSION,
            evidences: CANONICAL_EVIDENCE_EXPRESSION,
        },
    });
    assert.deepEqual(
        evaluateWorkflowExpression(
            CANONICAL_EVIDENCE_EXPRESSION,
            {
                inputs: {
                    context: {
                        evidenceCatalog: [
                            {evidenceIndex: 0},
                            {evidenceIndex: 1},
                        ],
                    },
                    evidences: ['evidence-zero', 'evidence-one'],
                },
                steps: {
                    classify: {
                        output: {evidenceIndices: [1, 0]},
                    },
                },
                context: {},
            },
        ),
        ['evidence-zero', 'evidence-one'],
    );
    assert.equal(
        finalizeStep.outputSchema,
        'sprout://contracts/classify-task-output',
    );

    const expectedBindings = [
        ['workflow_input', null, 'sprout://contracts/classify-task-input'],
        ['workflow_output', null, 'sprout://contracts/classify-task-output'],
        ['step_output', 'classify', 'sprout://contracts/task-classification-draft'],
        ['step_output', 'finalize', 'sprout://contracts/classify-task-output'],
    ];
    assert.deepEqual(
        workflow.contractBindings
            .map(({usage, stepId, contractId}) => [usage, stepId, contractId])
            .sort(compareBindings),
        expectedBindings.sort(compareBindings),
    );

    const contracts = Object.fromEntries(validated.catalog.contracts.map((contract) => [
        contract.contractId,
        contract.schema,
    ]));
    const input = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as unknown;
    const inputValidator = compileWorkflowJsonSchema(bundleWorkflowContractSchema(
        workflow.graph.inputSchema,
        contracts,
    ));
    assert.equal(inputValidator.safeParse(input).success, true);
    assert.equal(ClassifyTaskInputSchema.safeParse(input).success, true);
    assert.ok(isRecord(input));
    // The task travels whole rather than as a flattened copy: a caller that
    // already holds a Task passes it straight through.
    assert.ok(isRecord(input.task));
    assert.equal(typeof input.task.key, 'string');
    assert.ok(isRecord(input.context));
    assert.ok(Array.isArray(input.evidences));
    assert.equal('modelInput' in input, false);
    assert.equal('taskKey' in input, false);
    const firstEvidence = input.evidences[0];
    assert.ok(isRecord(firstEvidence));

    const outputBinding = workflow.contractBindings.find((binding) =>
        binding.usage === 'workflow_output' && binding.stepId === null
    );
    assert.ok(outputBinding);
    const outputValidator = compileWorkflowJsonSchema(bundleWorkflowContractSchema(
        outputBinding.contractId,
        contracts,
    ));
    const profile = {
        taskKey: input.task.key,
        kind: 'feature',
        scope: 'component',
        criticality: 'low',
        confidence: 'high',
        evidences: [firstEvidence],
    };
    assert.equal(outputValidator.safeParse({profile}).success, true);
    assert.equal(ClassifyTaskOutputSchema.safeParse({profile: {
        ...profile,
        evidences: [],
    }}).success, false);
    assert.equal(outputValidator.safeParse({profile: {
        ...profile,
        rationale: 'Model-only rationale must not escape JavaScript finalization.',
    }}).success, false);

    const draftBinding = workflow.contractBindings.find((binding) =>
        binding.usage === 'step_output' && binding.stepId === 'classify'
    );
    assert.ok(draftBinding);
    const draftValidator = compileWorkflowJsonSchema(bundleWorkflowContractSchema(
        draftBinding.contractId,
        contracts,
    ));
    const draft = {
        kind: 'feature',
        scope: 'component',
        criticality: 'low',
        confidence: 'high',
        evidenceIndices: [0],
        rationale: 'The requested outcome adds one bounded capability.',
    };
    assert.equal(draftValidator.safeParse(draft).success, true);
    assert.equal(TaskClassificationDraftSchema.safeParse({
        ...draft,
        evidenceIndices: [0, 0],
    }).success, false);
    assert.equal(TaskClassificationDraftSchema.safeParse({
        ...draft,
        evidenceIndices: [],
    }).success, false);
    assert.equal(draftValidator.safeParse({
        ...draft,
        confidence: 'medium',
        evidenceIndices: [],
    }).success, true);
    assert.equal(draftValidator.safeParse({
        ...draft,
        rationale: '',
    }).success, false);
    assert.equal(draftValidator.safeParse({
        ...draft,
        taskKey: input.task.key,
    }).success, false);
});

void test('classification permutation fixtures preserve meaning while changing visible order', () => {
    const base = ClassifyTaskInputSchema.parse(
        JSON.parse(readFileSync(PERMUTATION_BASE_FIXTURE_PATH, 'utf8')) as unknown,
    );
    const shuffled = ClassifyTaskInputSchema.parse(
        JSON.parse(readFileSync(PERMUTATION_SHUFFLED_FIXTURE_PATH, 'utf8')) as unknown,
    );

    assert.notDeepEqual(shuffled, base);
    assert.deepEqual(
        shuffled.task.acceptanceCriteria,
        [...base.task.acceptanceCriteria].reverse(),
    );
    assert.deepEqual(
        shuffled.task.requirements,
        [...base.task.requirements].reverse(),
    );
    assert.deepEqual(
        shuffled.task.constraints,
        [...base.task.constraints].reverse(),
    );
    assert.deepEqual({
        ...shuffled,
        task: {
            ...shuffled.task,
            acceptanceCriteria: base.task.acceptanceCriteria,
            requirements: base.task.requirements,
            constraints: base.task.constraints,
        },
    }, base);
});

void test('all successful classify-task eval fixtures use the prepared input contract', () => {
    for (const fileName of readdirSync(FIXTURE_DIR).filter((candidate) =>
        candidate.startsWith('input.') && candidate.endsWith('.json') && candidate !== INVALID_FIXTURE_NAME
    ).sort()) {
        const input = JSON.parse(
            readFileSync(path.join(FIXTURE_DIR, fileName), 'utf8'),
        ) as unknown;
        const result = ClassifyTaskInputSchema.safeParse(input);
        assert.equal(result.success, true, fileName);
        if (!result.success) continue;
        assert.deepEqual(Object.keys(result.data).sort(), [
            'context',
            'evidences',
            'task',
        ]);
        const context = result.data.context;
        assert.ok(context !== null, fileName);
        assert.equal(
            context.evidenceCatalog.length,
            result.data.evidences.length,
            fileName,
        );
        for (const [index, evidence] of result.data.evidences.entries()) {
            const catalogEntry: (typeof context.evidenceCatalog)[number] | undefined =
                context.evidenceCatalog[index];
            assert.ok(catalogEntry, fileName);
            assert.equal(catalogEntry.evidenceIndex, index, fileName);
            assert.equal(catalogEntry.summary, evidence.summary, fileName);
            assert.equal(catalogEntry.sourceKind, evidence.source.kind, fileName);
        }
    }
});

void test('classify-task rejects a current-shape evidence catalog mismatch', () => {
    const input = JSON.parse(
        readFileSync(path.join(FIXTURE_DIR, INVALID_FIXTURE_NAME), 'utf8'),
    ) as unknown;
    assert.ok(isRecord(input));
    assert.deepEqual(Object.keys(input).sort(), [
        'context',
        'evidences',
        'task',
    ]);
    assert.equal(ClassifyTaskInputSchema.safeParse(input).success, false);

    const evalCase = readFileSync(
        path.join(
            CATALOG_ROOT,
            'workflows',
            'shared',
            'classify-task',
            'evals',
            'classify-task-input-validation.case.yaml',
        ),
        'utf8',
    );
    assert.match(evalCase, /^inputsFile: \.\/fixtures\/input\.catalog-mismatch\.json$/mu);
    assert.match(evalCase, /^\s{4}errorCode: input_validation_failed$/mu);
    assert.doesNotMatch(evalCase, /classify_task\.input_binding_invalid/u);
});

function workflowStep(
    workflow: Readonly<Record<string, unknown>>,
    stepId: string,
): Readonly<Record<string, unknown>> {
    const steps = workflow.steps;
    assert.ok(isRecord(steps));
    const step = steps[stepId];
    assert.ok(isRecord(step));
    return step;
}

function compareBindings(
    left: readonly unknown[],
    right: readonly unknown[],
): number {
    return JSON.stringify(left).localeCompare(JSON.stringify(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
