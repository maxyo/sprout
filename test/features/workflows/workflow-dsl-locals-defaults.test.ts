import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    WorkflowCompilationError,
} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    materializeWorkflowDsl,
    materializeWorkflowSchemaReferences,
    WorkflowDslSourceSchema,
} from '../../../src/features/workflows/engine/dsl';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const INPUT_SCHEMA = 'sprout://contracts/example-input';
const OUTPUT_SCHEMA = 'sprout://contracts/example-result';

function testScriptEnvironment() {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'accumulator', type: '{stop: boolean}'},
            {name: 'context', type: '{}'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{approvers: string[]; a: string; enabled: boolean; items: string[]; name: string; number: number; repository: string; task: string}'},
            {name: 'item', type: '{id: string}'},
            {name: 'iteration', type: 'number'},
            {name: 'run', type: '{id: string}'},
            {name: 'session', type: '{id: string}'},
            {name: 'steps', type: '{observe: {output: {approvers: string[]; headSha: string; observation: {headSha: string; "source-branch": string}}}; child: {output: unknown}; inherited: {output: unknown}; inner: {output: unknown}; maybe: {output: unknown} | null; publish: {output: unknown}; review: {output: unknown}; second: {output: unknown}; seed: {output: unknown}}'},
        ],
    });
}

function resolvedToolDescriptor(toolId: string) {
    const mutation = toolId === 'example_publish';
    const contract = (usage: 'request' | 'inspection' | 'result') => {
        const contractId = `sprout://contracts/${toolId}-${usage}`;
        const schemaDigest = stableSha256({toolId, usage});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: mutation ? 'mutation' as const : 'read' as const,
        idempotent: true,
        surfaces: ['workflow'] as const,
        descriptorDigest: stableSha256({toolId}),
        requiredApproval: mutation ? 'normal' as const : null,
        packageRuntimeBinding: null,
        integrationIds: [],
        input: contract('request'),
        inspection: mutation ? contract('inspection') : null,
        output: contract('result'),
    };
}

function compileTestWorkflow(input: unknown) {
    return compileWorkflowDsl(input, {
        resolveToolDescriptor: ({toolId}) => resolvedToolDescriptor(toolId),
        resolveZodEnvironment: testScriptEnvironment,
    });
}

function workflowDefinition(
    overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'locals-and-defaults-example',
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            observe: {
                tool: 'example_read',
                with: {repository: '${inputs.repository}'},
            },
        },
        returns: '${steps.observe.output}',
        ...overrides,
    };
}

void test('a local is spliced into every use site rather than evaluated once', () => {
    const source = workflowDefinition({
        locals: {
            change_ref: {
                repository: '${inputs.repository}',
                number: '${inputs.number}',
            },
            observed_ref: {
                repository: '${locals.change_ref.repository}',
                number: '${locals.change_ref["number"]}',
                headSha: '${steps.observe.output.headSha}',
            },
        },
        steps: {
            observe: {
                tool: 'example_read',
                with: {repository: '${locals.change_ref.repository}'},
            },
            publish: {
                tool: 'example_publish',
                with: '${locals.observed_ref}',
            },
            resolve: {
                tool: 'example_publish',
                with: '${locals.observed_ref}',
            },
            echo: {
                value: '${locals.change_ref}',
            },
        },
        returns: '${steps.publish.output}',
    });

    const {workflow} = materializeWorkflowDsl(source);
    assert.equal(
        Object.prototype.hasOwnProperty.call(workflow, 'locals'),
        false,
        'locals never reach the parsed workflow',
    );
    const publish = workflow.steps.find((step) => step.id === 'publish');
    assert.ok(publish && 'tool' in publish);
    assert.deepEqual(publish.with, {
        repository: '${inputs.repository}',
        number: '${inputs.number}',
        headSha: '${steps.observe.output.headSha}',
    });
    const echo = workflow.steps.find((step) => step.id === 'echo');
    assert.ok(echo && 'value' in echo);
    assert.deepEqual(echo.value, {
        repository: '${inputs.repository}',
        number: '${inputs.number}',
    });

    const graph = compileTestWorkflow(source);
    const dataEdges = graph.edges
        .filter(({kind}) => kind === 'data')
        .map(({from, to}) => `${from}->${to}`)
        .sort();
    assert.deepEqual(
        dataEdges,
        ['observe->publish', 'observe->resolve'],
        'a step read through a local creates the same edge as a direct read',
    );
    assert.deepEqual(
        graph.nodes.find(({id}) => id === 'echo')?.dependencies,
        [],
        'a local that reads no step adds no dependency at its use site',
    );
});

void test('reading a path into an expression local composes the read', () => {
    const source = workflowDefinition({
        locals: {
            observation: '${steps.observe.output.observation}',
            reported: {sha: '${locals.observation.headSha}'},
        },
        steps: {
            observe: {tool: 'example_read', with: {repository: '${inputs.repository}'}},
            publish: {
                tool: 'example_publish',
                with: {
                    sha: '${locals.observation.headSha}',
                    branch: '${locals.observation["source-branch"]}',
                    nested: '${locals.reported.sha}',
                },
            },
        },
        returns: '${steps.publish.output}',
    });
    const {workflow} = materializeWorkflowDsl(source);
    const publish = workflow.steps.find((step) => step.id === 'publish');
    assert.ok(publish && 'tool' in publish);
    assert.deepEqual(publish.with, {
        sha: "${(steps.observe.output.observation).headSha}",
        branch: "${(steps.observe.output.observation)[\"source-branch\"]}",
        nested: "${(steps.observe.output.observation).headSha}",
    });
    assert.deepEqual(
        compileTestWorkflow(source).nodes.find(({id}) => id === 'publish')?.dependencies,
        ['observe'],
    );
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {label: 'plain text'},
            steps: {observe: {tool: 'example_read', with: '${locals.label.field}'}},
        })),
        /which is literal text/u,
    );
});

void test('locals reject cycles, unknown names, and partial references', () => {
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {
                left: {value: '${locals.right}'},
                right: {value: '${locals.left}'},
            },
            steps: {observe: {tool: 'example_read', with: '${locals.left}'}},
        })),
        /is cyclic: left -> right -> left/u,
    );
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {change_ref: {repository: '${inputs.repository}'}},
            steps: {observe: {tool: 'example_read', with: '${locals.missing}'}},
        })),
        /unknown local "missing"[\s\S]*Declared locals: change_ref/u,
    );
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {change_ref: {repository: '${inputs.repository}'}},
            steps: {observe: {tool: 'example_read', with: '${locals.change_ref.missing}'}},
        })),
        /reads "missing", which local "change_ref" does not define/u,
    );
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {items: '${inputs.items}'},
            steps: {
                observe: {
                    tool: 'example_read',
                    with: {count: '${size(locals.items)}'},
                },
            },
        })),
        /may only reference a local as a complete/u,
    );
    assert.throws(
        () => materializeWorkflowDsl(workflowDefinition({
            locals: {name: '${inputs.name}'},
            steps: {
                observe: {
                    tool: 'example_read',
                    with: {label: 'repo ${locals.name}'},
                },
            },
        })),
        /may only reference a local as a complete/u,
    );
    // A quoted "locals" is data, not a reference.
    assert.equal(
        materializeWorkflowDsl(workflowDefinition({
            locals: {name: '${inputs.name}'},
            steps: {
                observe: {
                    tool: 'example_read',
                    with: {label: '${"locals.name"}', name: '${locals.name}'},
                },
            },
        })).workflow.steps.length,
        1,
    );
});

void test('local names are lowercase, unique, and never shadow an expression root', () => {
    for (const locals of [
        {Change: {a: '${inputs.a}'}},
        {'change-ref': {a: '${inputs.a}'}},
        {'1change': {a: '${inputs.a}'}},
        {inputs: {a: '${inputs.a}'}},
        {steps: {a: '${inputs.a}'}},
        {item: {a: '${inputs.a}'}},
        {locals: {a: '${inputs.a}'}},
        {},
    ]) {
        assert.equal(
            WorkflowDslSourceSchema.safeParse(workflowDefinition({locals})).success,
            false,
            JSON.stringify(locals),
        );
    }
    assert.equal(
        WorkflowDslSourceSchema.safeParse(workflowDefinition({
            locals: {change_ref2: {a: '${inputs.a}'}},
        })).success,
        true,
    );
});

void test('a local is admitted exactly where the read it expands to is admitted', () => {
    const questionSet = (responders: string) => workflowDefinition({
        locals: {approvers: responders},
        steps: {
            observe: {tool: 'example_read', with: {repository: '${inputs.repository}'}},
            ask: {
                questionSet: {
                    idempotencyKey: '${inputs.repository}',
                    policy: 'all',
                    responders: '${locals.approvers}',
                    timeoutMs: 60_000,
                    questions: [{id: 'proceed', prompt: 'Proceed?'}],
                },
            },
        },
        returns: '${steps.observe.output}',
    });
    assert.equal(
        WorkflowDslSourceSchema.safeParse(
            materializeWorkflowSchemaReferences(questionSet('${inputs.approvers}')).document,
        ).success,
        true,
    );
    assert.throws(
        () => materializeWorkflowDsl(questionSet('${steps.observe.output.approvers}')),
        /responder expressions may read only validated workflow inputs/u,
    );
});

void test('an inline workflow body keeps its own locals boundary', () => {
    const inlineBody = {
        inputSchema: INPUT_SCHEMA,
        outputSchema: OUTPUT_SCHEMA,
        steps: {
            inner: {value: {repository: '${locals.change_ref}'}},
        },
        returns: '${steps.inner.output}',
    };
    const {document} = materializeWorkflowSchemaReferences(workflowDefinition({
        locals: {change_ref: '${inputs.repository}'},
        steps: {
            child: {
                workflow: inlineBody,
                with: '${locals.change_ref}',
            },
        },
        returns: '${steps.child.output}',
    }));
    const steps = document.steps as Record<string, Record<string, unknown>>;
    assert.equal(steps.child.with, '${inputs.repository}');
    assert.deepEqual(
        (steps.child.workflow as Record<string, Record<string, Record<string, unknown>>>)
            .steps.inner.value,
        {repository: '${locals.change_ref}'},
        'the owner never rewrites the inline body',
    );
    assert.throws(
        () => materializeWorkflowSchemaReferences({
            dslVersion: 3,
            name: 'locals-and-defaults-example/inline/child',
            ...inlineBody,
        }),
        /unknown local "change_ref"[\s\S]*declares no locals/u,
    );
});

void test('root defaults fill omitted behavioural fields per step kind', () => {
    const source = workflowDefinition({
        defaults: {
            agent: {llm: {profile: 'smart', reasoningEffort: 'medium'}},
            value: {report: 'internal'},
        },
        steps: {
            seed: {value: {task: '${inputs.task}'}},
            loud: {value: {task: '${inputs.task}'}, report: 'visible'},
            first: {
                agent: 'reviewer',
                with: '${steps.seed.output}',
                outputSchema: OUTPUT_SCHEMA,
            },
            second: {
                agent: 'reviewer',
                llm: {profile: 'smart', reasoningEffort: 'high'},
                with: '${steps.seed.output}',
                outputSchema: OUTPUT_SCHEMA,
            },
        },
        returns: '${steps.second.output}',
    });
    const {workflow} = materializeWorkflowDsl(source);
    assert.equal(
        Object.prototype.hasOwnProperty.call(workflow, 'defaults'),
        false,
        'defaults never reach the parsed workflow',
    );
    const byId = new Map(workflow.steps.map((step) => [step.id, step]));
    const first = byId.get('first');
    const second = byId.get('second');
    assert.ok(first && 'agent' in first && second && 'agent' in second);
    assert.deepEqual(first.llm, {profile: 'smart', reasoningEffort: 'medium'});
    assert.deepEqual(
        second.llm,
        {profile: 'smart', reasoningEffort: 'high'},
        'an explicit step value always wins',
    );
    assert.equal(byId.get('seed')?.report, 'internal');
    assert.equal(byId.get('loud')?.report, 'visible');
    assert.equal(
        byId.get('first')?.report,
        'visible',
        'a default is scoped to the step kind that declares it',
    );
});

void test('root defaults reject unknown, empty, and non-behavioural fields', () => {
    for (const defaults of [
        {},
        {agent: {}},
        {agent: {with: {task: '${inputs.task}'}}},
        {agent: {when: '${inputs.enabled}'}},
        {agent: {after: ['seed']}},
        {agent: {approval: 'critical'}},
        {agent: {onFailure: 'return'}},
        {agent: {outputSchema: OUTPUT_SCHEMA}},
        {tool: {tool: 'example_read'}},
        {tool: {llm: {profile: 'smart'}}},
        {value: {report: 'quiet'}},
        {unknownKind: {report: 'internal'}},
    ]) {
        assert.equal(
            WorkflowDslSourceSchema.safeParse(workflowDefinition({defaults})).success,
            false,
            JSON.stringify(defaults),
        );
        assert.throws(() => materializeWorkflowDsl(workflowDefinition({defaults})));
    }
});

void test('a default cannot hide a step an explicit value could not hide', () => {
    assert.throws(
        () => compileTestWorkflow(workflowDefinition({
            defaults: {agent: {report: 'internal'}},
            steps: {
                review: {
                    agent: 'reviewer',
                    llm: {profile: 'smart'},
                    with: '${inputs}',
                    outputSchema: OUTPUT_SCHEMA,
                },
            },
            returns: '${steps.review.output}',
        })),
        (error: unknown) => error instanceof WorkflowCompilationError
            && /cannot use report: internal because it has runtime effects/u.test(error.message),
    );
});

void test('a local agent default outranks the root default and loses to the step', () => {
    const localAgent = {
        name: 'reviewer',
        identity: {
            description: 'Reviews one bounded change.',
            task: 'Return only the requested structured review.',
        },
        runtime: {mode: 'direct'},
        tools: [],
        requiredIntegrations: [],
        delegation: {delegable: false},
        defaults: {
            session: {policy: 'disabled'},
            outputSchema: OUTPUT_SCHEMA,
        },
    };
    const source = workflowDefinition({
        agents: {definitions: [localAgent]},
        defaults: {
            agent: {
                llm: {profile: 'smart'},
                session: {
                    policy: 'prefer',
                    strategy: 'fresh',
                    bindTo: '${inputs.repository}',
                },
            },
        },
        steps: {
            inherited: {agent: 'reviewer', with: '${inputs}'},
            explicit: {
                agent: 'reviewer',
                with: '${inputs}',
                session: {policy: 'disabled'},
                llm: {profile: 'fast'},
            },
        },
        returns: '${steps.inherited.output}',
    });
    const {workflow} = materializeWorkflowDsl(source);
    const byId = new Map(workflow.steps.map((step) => [step.id, step]));
    const inherited = byId.get('inherited');
    const explicit = byId.get('explicit');
    assert.ok(inherited && 'agent' in inherited && explicit && 'agent' in explicit);
    assert.deepEqual(
        inherited.session,
        {policy: 'disabled'},
        'the agent default is applied before the root default is considered',
    );
    assert.deepEqual(inherited.llm, {profile: 'smart'});
    assert.equal(inherited.outputSchema, OUTPUT_SCHEMA);
    assert.deepEqual(explicit.llm, {profile: 'fast'});
});

void test('a default is expanded against the workflow locals', () => {
    const {workflow} = materializeWorkflowDsl(workflowDefinition({
        locals: {subject: '${inputs.repository}'},
        defaults: {
            agent: {
                llm: {profile: 'smart'},
                session: {policy: 'required', strategy: 'fresh', bindTo: '${locals.subject}'},
            },
        },
        steps: {
            review: {agent: 'reviewer', with: '${inputs}', outputSchema: OUTPUT_SCHEMA},
        },
        returns: '${steps.review.output}',
    }));
    const review = workflow.steps[0];
    assert.ok(review && 'agent' in review);
    assert.deepEqual(review.session, {
        policy: 'required',
        strategy: 'fresh',
        bindTo: '${inputs.repository}',
    });
});
