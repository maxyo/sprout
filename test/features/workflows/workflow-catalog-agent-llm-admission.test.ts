import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {dump as dumpYaml, JSON_SCHEMA} from 'js-yaml';
import {z} from 'zod';
import {AgentConfigSchema} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    buildWorkflowCatalog as buildRawWorkflowCatalog,
    WorkflowCatalogBuildError,
} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {discoverWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';

const INPUT_CONTRACT = 'sprout://contracts/agent-admission-input';
const OUTPUT_CONTRACT = 'sprout://contracts/agent-admission-output';
const AGENT_NAME = 'catalog-agent';

function buildWorkflowCatalog(
    packages: readonly ReturnType<typeof discoverWorkflowPackage>[],
    options: Parameters<typeof buildRawWorkflowCatalog>[1] = {},
): ReturnType<typeof buildRawWorkflowCatalog> {
    if (options.zodContracts !== undefined) {
        return buildRawWorkflowCatalog(packages, options);
    }
    const zodContracts = new ZodContractRegistry();
    for (const current of packages) {
        for (const contract of current.contracts) {
            zodContracts.register({
                contractId: contract.contractId,
                schemaDigest: stableSha256(contract.schema),
            }, z.object({}).strict());
        }
    }
    return buildRawWorkflowCatalog(packages, {...options, zodContracts});
}

void test('catalog build requires an immutable resolver for every agent step', () => {
    withPackage(agentWorkflow(), (discovered) => {
        const error = requireBuildError(
            () => buildWorkflowCatalog([discovered]),
            'agent_config_resolver_unavailable',
        );
        assert.match(error.message, /immutable agent configuration resolver/u);
    });
});

void test('catalog build rejects unknown agents and a missing step and agent LLM selection', () => {
    withPackage(agentWorkflow(), (discovered) => {
        const unknown = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => undefined,
            }),
            'agent_not_found',
        );
        assert.match(unknown.message, /unknown agent "catalog-agent"/u);

        const missing = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig(),
            }),
            'agent_llm_unresolvable',
        );
        assert.match(missing.message, /both omit an LLM selection/u);
    });
});

void test('catalog build resolves agent profiles to ordered immutable candidates', () => {
    withPackage(agentWorkflow(), (discovered) => {
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart'}),
        });
        const workflow = catalog.workflows[0];
        assert.ok(workflow);
        assert.deepEqual(
            workflow.agentBindings[0]?.candidates.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                reasoningEffort: 'reasoningEffort' in candidate
                    ? candidate.reasoningEffort
                    : undefined,
            })),
            [
                {
                    provider: 'openai',
                    model: 'gpt-6.1-sol',
                    reasoningEffort: 'medium',
                },
                {
                    provider: 'anthropic',
                    model: 'claude-opus-5-5',
                    reasoningEffort: undefined,
                },
            ],
        );
        assert.equal(
            workflow.agentBindingsDigest,
            stableSha256(workflow.agentBindings),
        );
        assert.equal(
            workflow.agentBindings[0]?.agentConfigDigest,
            stableSha256(agentConfig({profile: 'smart'})),
        );
        assert.deepEqual(workflow.agents, [agentConfig({profile: 'smart'})]);
        assert.equal(workflow.agentsDigest, stableSha256(workflow.agents));
    });
});

void test('step LLM selection fully replaces an omitted agent selection and preserves candidate order', () => {
    withPackage(agentWorkflow(`provider: openai
model: gpt-5.6
reasoningEffort: high
parameters:
  temperature: 0.2
  maxOutputTokens: 12000`), (discovered) => {
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig(),
        });
        assert.deepEqual(
            catalog.workflows[0]?.agentBindings[0]?.candidates,
            [{
                provider: 'openai',
                model: 'gpt-5.6',
                reasoningEffort: 'high',
                parameters: {
                    temperature: 0.2,
                    maxOutputTokens: 12000,
                },
            }],
        );
    });

    withPackage(agentWorkflow(`candidates:
  - provider: anthropic
    model: claude-opus
    parameters:
      maxTokens: 12000
  - provider: openai
    model: gpt-5.6
    reasoningEffort: high
    parameters:
      temperature: 0.2
      maxOutputTokens: 12000`), (discovered) => {
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig(),
        });
        assert.deepEqual(
            catalog.workflows[0]?.agentBindings[0]?.candidates,
            [
                {
                    provider: 'anthropic',
                    model: 'claude-opus',
                    parameters: {maxTokens: 12000},
                },
                {
                    provider: 'openai',
                    model: 'gpt-5.6',
                    reasoningEffort: 'high',
                    parameters: {
                        temperature: 0.2,
                        maxOutputTokens: 12000,
                    },
                },
            ],
        );
    });
});

void test('catalog build rejects unknown profiles and provider parameters before activation', () => {
    withPackage(agentWorkflow('profile: missing-profile'), (discovered) => {
        const error = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig(),
            }),
            'agent_llm_unresolvable',
        );
        assert.match(error.message, /profile "missing-profile".*not registered/u);
    });

    withPackage(agentWorkflow(`provider: openai
model: gpt-5.6
parameters:
  unsupportedValue: forbidden`), (discovered) => {
        const error = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig(),
            }),
            'workflow_compilation_failed',
        );
        assert.match(error.message, /unsupportedValue/u);
    });
});

void test('catalog build applies the executor mode admission contract to every candidate', () => {
    withPackage(agentWorkflow(`provider: openai
model: gpt-5.6
parameters:
  stop: END`), (discovered) => {
        const direct = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig(),
            }),
            'agent_llm_unresolvable',
        );
        assert.match(direct.message, /unsupported in "direct" runtime mode/u);
        assert.match(
            errorMessage(errorCause(direct.cause)),
            /does not support workflow parameter.*stop/u,
        );
    });

    withPackage(agentWorkflow(`provider: openai
model: gpt-5.6
parameters:
  temperature: 0.2`), (discovered) => {
        const isolated = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig(undefined, 'agent'),
            }),
            'agent_llm_unresolvable',
        );
        assert.match(isolated.message, /unsupported in "agent" runtime mode/u);
    });
});

void test('catalog admits dynamic mounts only for managed agents', () => {
    withPackage(agentWorkflowWithMounts(), (discovered) => {
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart'}, 'agent'),
        });
        const definition = catalog.workflows[0]?.graph.nodes[0]?.definition;
        assert.ok(definition !== undefined && 'agent' in definition);
        assert.equal(definition.mounts, '${[]}');

        const direct = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig({profile: 'smart'}, 'direct'),
            }),
            'agent_runtime_mounts_invalid',
        );
        assert.match(direct.message, /dynamic mounts for direct agent/u);

        const staticReadOnly = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => AgentConfigSchema.parse({
                ...agentConfig({profile: 'smart'}, 'agent'),
                runtime: {
                    mode: 'agent',
                    cwd: '/workspace',
                    mounts: [{
                        name: 'static-workspace',
                        target: '/workspace',
                        access: 'readOnly',
                    }],
                },
            }),
        });
        assert.equal(staticReadOnly.workflows.length, 1);

        const staticWriter = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => AgentConfigSchema.parse({
                ...agentConfig({profile: 'smart'}, 'agent'),
                runtime: {
                    mode: 'agent',
                    cwd: '/workspace',
                    mounts: [{
                        name: 'static-workspace',
                        target: '/workspace',
                        access: 'readWrite',
                    }],
                },
            }),
        });
        assert.equal(staticWriter.workflows.length, 1);
    });
});

void test('catalog snapshot changes when the immutable agent config changes', () => {
    withPackage(agentWorkflow(), (discovered) => {
        const review = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart'}),
        });
        const write = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart', reasoningEffort: 'high'}),
        });
        assert.notEqual(review.catalogSnapshotHash, write.catalogSnapshotHash);
        assert.notEqual(
            review.workflows[0]?.agentBindingsDigest,
            write.workflows[0]?.agentBindingsDigest,
        );
    });
});

void test('workflow-local agents resolve without global registration and shadow globals exactly', () => {
    withPackage(localAgentWorkflow(), (discovered) => {
        let globalResolutionCalls = 0;
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => {
                globalResolutionCalls += 1;
                return agentConfig({profile: 'smart'});
            },
        });
        const workflow = catalog.workflows[0];
        assert.ok(workflow);
        assert.equal(globalResolutionCalls, 0);
        assert.equal(workflow.agents.length, 1);
        assert.equal(workflow.agents[0]?.schemaVersion, 2);
        assert.deepEqual(workflow.agents[0]?.delegation, {
            delegable: false,
            dedupePerParentRun: false,
        });
        assert.equal(workflow.agents[0]?.llm, undefined);
        assert.equal(workflow.agentsDigest, stableSha256(workflow.agents));
        assert.equal(
            workflow.agentBindings[0]?.agentConfigDigest,
            stableSha256(workflow.agents[0]),
        );
        assert.deepEqual(workflow.agentBindings[0]?.candidates, [{
            provider: 'openai',
            model: 'gpt-5.6-mini',
            parameters: {temperature: 0},
        }]);
    });
});

void test('step LLM selection fully replaces workflow-local agent selection', () => {
    withPackage(localAgentWorkflow(`profile: smart`), (discovered) => {
        const workflow = buildWorkflowCatalog([discovered]).workflows[0];
        assert.deepEqual(workflow?.agentBindings[0]?.candidates, [
            {
                provider: 'openai',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'medium',
            },
            {
                provider: 'anthropic',
                model: 'claude-opus-5-5',
            },
        ]);
    });
});

void test('workflow-local agent step defaults materialize before compilation and explicit step config wins', () => {
    const source = `
dslVersion: 3
name: agent-admission
agents:
  definitions:
    - name: ${AGENT_NAME}
      identity:
        description: Workflow-local catalog agent with step defaults.
        task: Return a structured result.
      llm:
        provider: openai
        model: gpt-5.6-mini
        parameters:
          temperature: 0
      defaults:
        session:
          policy: disabled
        outputSchema:
          type: object
          additionalProperties: false
          title: Agent-owned output
      runtime:
        mode: direct
      delegation:
        delegable: false
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  inherited:
    agent: ${AGENT_NAME}
    with: {}
  overridden:
    agent: ${AGENT_NAME}
    with: {}
    llm:
      profile: smart
    session:
      policy: prefer
      strategy: fresh
      bindTo: \${inputs}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.overridden.output}
`;
    withPackage(source, (discovered) => {
        const catalog = buildWorkflowCatalog([discovered]);
        const workflow = catalog.workflows[0];
        assert.ok(workflow);
        const inherited = workflow.graph.nodes.find(({id}) => id === 'inherited');
        const overridden = workflow.graph.nodes.find(({id}) => id === 'overridden');
        assert.ok(inherited && 'agent' in inherited.definition);
        assert.ok(overridden && 'agent' in overridden.definition);
        assert.deepEqual(inherited.definition.session, {policy: 'disabled'});
        assert.match(
            inherited.definition.outputSchema,
            /^sprout:\/\/inline-contracts\/[a-f0-9]{64}$/u,
        );
        assert.deepEqual(overridden.definition.session, {
            bindTo: '${inputs}',
            policy: 'prefer',
            strategy: 'fresh',
        });
        assert.equal(overridden.definition.outputSchema, OUTPUT_CONTRACT);
        assert.deepEqual(workflow.agentBindings[0]?.candidates, [{
            provider: 'openai',
            model: 'gpt-5.6-mini',
            parameters: {temperature: 0},
        }]);
        assert.deepEqual(
            workflow.agentBindings[1]?.candidates.map(({provider, model}) => ({
                provider,
                model,
            })),
            [
                {provider: 'openai', model: 'gpt-6.1-sol'},
                {provider: 'anthropic', model: 'claude-opus-5-5'},
            ],
        );
        const inlineBinding = workflow.contractBindings.find(({stepId, usage}) =>
            stepId === 'inherited' && usage === 'step_output'
        );
        assert.ok(inlineBinding);
        assert.equal(
            catalog.contracts.find(({contractId}) =>
                contractId === inlineBinding.contractId
            )?.schema.title,
            'Agent-owned output',
        );
    });
});

void test('the same local agent name may have different immutable configs in different workflows', () => {
    const packageRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-scoped-agents-'));
    try {
        const schemaRoot = path.join(packageRoot, 'schemas');
        mkdirSync(schemaRoot, {recursive: true});
        writeContract(path.join(schemaRoot, 'input.schema.yaml'), INPUT_CONTRACT);
        writeContract(path.join(schemaRoot, 'output.schema.yaml'), OUTPUT_CONTRACT);
        for (const [workflowName, description] of [
            ['first-workflow', 'First scoped agent.'],
            ['second-workflow', 'Second scoped agent.'],
        ] as const) {
            const workflowPath = path.join(
                packageRoot,
                'workflows',
                workflowName,
                'workflow.yaml',
            );
            mkdirSync(path.dirname(workflowPath), {recursive: true});
            writeFileSync(
                workflowPath,
                localAgentWorkflow(undefined, workflowName, description),
                'utf8',
            );
        }
        const discovered = discoverWorkflowPackage(packageRoot, {
            name: '@sprout/workflows-scoped-agents',
            version: '1.0.0',
            engineRange: '^3.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        });
        const catalog = buildWorkflowCatalog([discovered]);
        assert.equal(catalog.workflows.length, 2);
        assert.notEqual(
            catalog.workflows[0]?.agentsDigest,
            catalog.workflows[1]?.agentsDigest,
        );
        assert.equal(catalog.workflows[0]?.agents[0]?.name, AGENT_NAME);
        assert.equal(catalog.workflows[1]?.agents[0]?.name, AGENT_NAME);
    } finally {
        rmSync(packageRoot, {recursive: true, force: true});
    }
});

void test('workflow-local agent source order does not change the catalog snapshot', () => {
    const firstRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-agent-order-first-'));
    const secondRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-agent-order-second-'));
    try {
        writeAgentSourceOrderPackage(firstRoot, [
            './agents/task-classifier.yaml',
            './agents/helper-agent.yaml',
        ]);
        writeAgentSourceOrderPackage(secondRoot, [
            './agents/helper-agent.yaml',
            './agents/task-classifier.yaml',
        ]);
        const packageManifest = {
            name: '@sprout/workflows-agent-order',
            version: '1.0.0',
            engineRange: '^3.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        };
        const firstPackage = discoverWorkflowPackage(firstRoot, packageManifest);
        const secondPackage = discoverWorkflowPackage(secondRoot, packageManifest);
        const firstCatalog = buildWorkflowCatalog([firstPackage]);
        const secondCatalog = buildWorkflowCatalog([secondPackage]);
        assert.notEqual(firstPackage.inventorySha256, secondPackage.inventorySha256);
        assert.equal(firstPackage.snapshotSha256, secondPackage.snapshotSha256);
        assert.equal(firstCatalog.catalogSnapshotHash, secondCatalog.catalogSnapshotHash);
    } finally {
        rmSync(firstRoot, {recursive: true, force: true});
        rmSync(secondRoot, {recursive: true, force: true});
    }
});

void test('catalog statically accepts required session chains and rejects nullable sources', () => {
    const requiredSource = `
dslVersion: 3
name: agent-admission
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  source:
    agent: ${AGENT_NAME}
    with: {}
    session:
      policy: required
      strategy: fresh
      bindTo: \${inputs}
    outputSchema: ${OUTPUT_CONTRACT}
  fork:
    agent: ${AGENT_NAME}
    with: {}
    session:
      policy: required
      strategy: fork
      from: \${steps.source.sessionRef}
      bindTo: \${inputs}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.fork.output}
`;
    withPackage(requiredSource, (discovered) => {
        assert.equal(buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart'}),
        }).workflows.length, 1);
    });

    withPackage(
        requiredSource.replace(/ {6}policy: required\n/gu, ''),
        (discovered) => {
            assert.equal(buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig({profile: 'smart'}),
            }).workflows.length, 1);
        },
    );

    withPackage(
        requiredSource.replace('policy: required\n      strategy: fresh', [
            'policy: prefer',
            '      strategy: fresh',
        ].join('\n')),
        (discovered) => {
            const error = requireBuildError(
                () => buildWorkflowCatalog([discovered], {
                    resolveAgentConfig: () => agentConfig({profile: 'smart'}),
                }),
                'workflow_contract_incompatible',
            );
            assert.match(error.message, /session\.from/u);
            assert.match(error.message, /may be null/u);
        },
    );
});

/**
 * A fork opens the source step's own provider-side session, so the runtime
 * refuses one taken under a different model. Catching that at build keeps the
 * failure off the far side of an already-executed source step.
 */
function forkChain(forkStepLlm: string): string {
    return `
dslVersion: 3
name: agent-admission
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  source:
    agent: ${AGENT_NAME}
    with: {}
    session:
      policy: required
      strategy: fresh
      bindTo: \${inputs}
    outputSchema: ${OUTPUT_CONTRACT}
  fork:
    agent: ${AGENT_NAME}
    with: {}
${forkStepLlm}    session:
      policy: required
      strategy: fork
      from: \${steps.source.sessionRef}
      bindTo: \${inputs}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.fork.output}
`;
}

void test('catalog build rejects a fork whose models differ from its session source', () => {
    withPackage(forkChain('    llm:\n      profile: fast\n'), (discovered) => {
        const error = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                resolveAgentConfig: () => agentConfig({profile: 'smart'}),
            }),
            'agent_session_fork_mismatch',
        );
        assert.match(error.message, /step "fork" forks the session of step "source"/u);
        assert.match(error.message, /differ at position 0/u);
        assert.match(error.message, /openai\/gpt-6\.1-sol/u);
        assert.match(error.message, /openai\/gpt-6-luna/u);
    });
});

void test('catalog build accepts a fork that only lowers reasoning', () => {
    withPackage(forkChain('    llm:\n      profile: smart\n      reasoningEffort: low\n'), (discovered) => {
        const catalog = buildWorkflowCatalog([discovered], {
            resolveAgentConfig: () => agentConfig({profile: 'smart', reasoningEffort: 'high'}),
        });
        const bindings = catalog.workflows[0]?.agentBindings ?? [];
        assert.deepEqual(
            bindings.map(({stepId, candidates}) => {
                const firstCandidate = candidates[0];
                return [
                    stepId,
                    firstCandidate && 'reasoningEffort' in firstCandidate
                        ? firstCandidate.reasoningEffort
                        : undefined,
                ];
            }),
            [['source', 'high'], ['fork', 'low']],
        );
        assert.deepEqual(
            bindings.map(({candidates}) => candidates.map(({provider, model}) => `${provider}/${model}`)),
            [
                ['openai/gpt-6.1-sol', 'anthropic/claude-opus-5-5'],
                ['openai/gpt-6.1-sol', 'anthropic/claude-opus-5-5'],
            ],
        );
    });
});

function withPackage(
    workflowYaml: string,
    action: (discovered: ReturnType<typeof discoverWorkflowPackage>) => void,
): void {
    const packageRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-agent-admission-'));
    try {
        const workflowPath = path.join(packageRoot, 'workflows', 'agent', 'workflow.yaml');
        const schemaRoot = path.join(packageRoot, 'schemas');
        mkdirSync(path.dirname(workflowPath), {recursive: true});
        mkdirSync(schemaRoot, {recursive: true});
        writeFileSync(workflowPath, workflowYaml, 'utf8');
        writeContract(path.join(schemaRoot, 'input.schema.yaml'), INPUT_CONTRACT);
        writeContract(path.join(schemaRoot, 'output.schema.yaml'), OUTPUT_CONTRACT);
        action(discoverWorkflowPackage(packageRoot, {
            name: '@sprout/workflows-agent-admission',
            version: '1.0.0',
            engineRange: '^3.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        }));
    } finally {
        rmSync(packageRoot, {recursive: true, force: true});
    }
}

function agentWorkflow(llm = ''): string {
    const selection = llm.length === 0
        ? ''
        : `\n    llm:\n${llm.split('\n').map((line) => `      ${line}`).join('\n')}`;
    return `
dslVersion: 3
name: agent-admission
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  invoke:
    agent: ${AGENT_NAME}${selection}
    with: {}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.invoke.output}
`;
}

function agentWorkflowWithMounts(): string {
    return `
dslVersion: 3
name: agent-admission
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  invoke:
    agent: ${AGENT_NAME}
    llm:
      profile: smart
    mounts: \${[]}
    with: {}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.invoke.output}
`;
}

function localAgentWorkflow(
    stepLlm?: string,
    workflowName = 'agent-admission',
    description = 'Workflow-local catalog agent.',
): string {
    const selection = stepLlm === undefined
        ? ''
        : `\n    llm:\n${stepLlm.split('\n').map((line) => `      ${line}`).join('\n')}`;
    return `
dslVersion: 3
name: ${workflowName}
agents:
  definitions:
    - name: ${AGENT_NAME}
      identity:
        description: ${description}
        task: Return a structured result.
      llm:
        provider: openai
        model: gpt-5.6-mini
        parameters:
          temperature: 0
      runtime:
        mode: direct
      tools: []
      requiredIntegrations: []
      delegation:
        delegable: false
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  invoke:
    agent: ${AGENT_NAME}${selection}
    with: {}
    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.invoke.output}
`;
}

function writeAgentSourceOrderPackage(
    packageRoot: string,
    sources: readonly string[],
): void {
    const workflowRoot = path.join(packageRoot, 'workflows', 'agent-order');
    const schemaRoot = path.join(packageRoot, 'schemas');
    mkdirSync(path.join(workflowRoot, 'agents'), {recursive: true});
    mkdirSync(schemaRoot, {recursive: true});
    writeFileSync(
        path.join(workflowRoot, 'workflow.yaml'),
        [
            'dslVersion: 3',
            'name: agent-order',
            'agents:',
            '  include:',
            ...sources.map((source) => `    - ${source}`),
            `inputSchema: ${INPUT_CONTRACT}`,
            `outputSchema: ${OUTPUT_CONTRACT}`,
            'steps:',
            '  invoke:',
            `    agent: ${AGENT_NAME}`,
            '    with: {}',
            '    llm:',
            '      profile: fast',
            `    outputSchema: ${OUTPUT_CONTRACT}`,
            'returns: ${steps.invoke.output}',
            '',
        ].join('\n'),
        'utf8',
    );
    for (const [fileName, agentName] of [
        ['task-classifier.yaml', AGENT_NAME],
        ['helper-agent.yaml', 'helper-agent'],
    ] as const) {
        writeFileSync(
            path.join(workflowRoot, 'agents', fileName),
            [
                `name: ${agentName}`,
                'identity:',
                '  description: Scoped source-order agent.',
                '  task: Return a structured result.',
                'runtime:',
                '  mode: direct',
                'delegation:',
                '  delegable: false',
                '',
            ].join('\n'),
            'utf8',
        );
    }
    writeContract(path.join(schemaRoot, 'input.schema.yaml'), INPUT_CONTRACT);
    writeContract(path.join(schemaRoot, 'output.schema.yaml'), OUTPUT_CONTRACT);
}

function agentConfig(
    llm?: {profile: 'smart'; reasoningEffort?: string},
    runtimeMode: 'direct' | 'agent' = 'direct',
): ReturnType<typeof AgentConfigSchema.parse> {
    return AgentConfigSchema.parse({
        schemaVersion: 2,
        name: AGENT_NAME,
        identity: {
            description: 'Catalog admission test agent.',
            task: 'Return a structured result.',
        },
        ...(llm === undefined ? {} : {llm}),
        runtime: runtimeMode === 'direct'
            ? {mode: 'direct'}
            : {mode: 'agent'},
    });
}

function writeContract(filePath: string, contractId: string): void {
    writeFileSync(filePath, dumpYaml({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: contractId,
        type: 'object',
        additionalProperties: false,
    }, {
        schema: JSON_SCHEMA,
        noRefs: true,
        lineWidth: -1,
    }), 'utf8');
}

function requireBuildError(
    action: () => unknown,
    code: WorkflowCatalogBuildError['code'],
): WorkflowCatalogBuildError {
    try {
        action();
    } catch (error) {
        assert.ok(error instanceof WorkflowCatalogBuildError);
        assert.equal(error.code, code);
        return error;
    }
    return assert.fail(`Expected WorkflowCatalogBuildError with code ${code}`);
}

function errorCause(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || !('cause' in value)) {
        return undefined;
    }
    return (value as {cause?: unknown}).cause;
}

function errorMessage(value: unknown): string {
    return value instanceof Error ? value.message : '';
}
