import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    AGENT_CONFIG_SCHEMA_VERSION,
    AgentConfigSchema,
    agentToolNames,
    agentToolPolicies,
    parseAgentConfigs,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';

const validDirectAgent = {
    schemaVersion: AGENT_CONFIG_SCHEMA_VERSION,
    name: 'jira-reviewer',
    identity: {
        description: 'Reviews Jira tickets',
        task: 'You are a Jira reviewer.',
    },
    inputs: {ticket: {type: 'string'}},
    outputs: {review: {type: 'string'}, score: {type: 'number'}},
    llm: {
        candidates: [{provider: 'codex', model: 'gpt-5.5'}],
    },
    runtime: {mode: 'direct'},
    tools: ['jira.getIssue', 'jira.addComment'],
    requiredIntegrations: ['jira'],
    approvalOverrides: {'jira.addComment': 'critical'},
    sharedFields: ['userDirection'],
};

const validAgentRuntime = {
    schemaVersion: AGENT_CONFIG_SCHEMA_VERSION,
    name: '@sprout/scm/code-researcher',
    identity: {description: 'Explores a repo', task: 'You are a researcher.'},
    inputs: {question: {type: 'string'}},
    outputs: {findings: {type: 'string'}},
    llm: {profile: 'fast', reasoningEffort: 'low'},
    runtime: {
        mode: 'agent',
        cwd: '/workspace/repo',
        mcplsEnabled: true,
        mounts: [{
            name: 'developer-workspace',
            target: '/workspace',
            access: 'readWrite',
        }],
    },
    tools: ['fs.read', 'shell.run'],
};

void test('AgentConfigSchema accepts a minimal direct agent', () => {
    const parsed = AgentConfigSchema.parse(validDirectAgent);
    assert.equal(parsed.name, 'jira-reviewer');
    assert.equal(parsed.runtime.mode, 'direct');
});

void test('AgentConfigSchema defaults and bounds memory maxImportance', () => {
    const defaulted = AgentConfigSchema.parse({
        ...validDirectAgent,
        memory: {read: true},
    });
    assert.equal(defaulted.memory?.maxImportance, 1);

    const bounded = AgentConfigSchema.parse({
        ...validDirectAgent,
        memory: {read: true, write: true, maxImportance: 0.7},
    });
    assert.equal(bounded.memory?.maxImportance, 0.7);

    for (const maxImportance of [-0.01, 1.01]) {
        assert.throws(() => AgentConfigSchema.parse({
            ...validDirectAgent,
            memory: {read: true, maxImportance},
        }));
    }
});

void test('AgentConfigSchema accepts only the entity-backed user preparation fallback', () => {
    const parsed = AgentConfigSchema.parse({
        ...validDirectAgent,
        memory: {
            read: true,
            preparation: {
                query: {source: 'currentMessage'},
                standing: {detail: 'summary'},
                topical: {detail: 'title', fallback: 'user'},
            },
        },
    });
    assert.equal(parsed.memory?.preparation?.topical.fallback, 'user');

    assert.throws(() => AgentConfigSchema.parse({
        ...validDirectAgent,
        memory: {
            read: true,
            preparation: {
                query: {source: 'currentMessage'},
                standing: {detail: 'summary'},
                topical: {detail: 'title', fallback: 'team'},
            },
        },
    }));
});

void test('AgentConfigSchema accepts an agent runtime with explicit mounts, cwd and mcpls', () => {
    const parsed = AgentConfigSchema.parse(validAgentRuntime);
    assert.equal(parsed.runtime.mode, 'agent');
    if (parsed.runtime.mode === 'agent') {
        assert.equal(parsed.runtime.cwd, '/workspace/repo');
        assert.equal(parsed.runtime.mcplsEnabled, true);
        assert.deepEqual(parsed.runtime.mounts, [{
            name: 'developer-workspace',
            target: '/workspace',
            access: 'readWrite',
        }]);
    }
});

void test('AgentConfigSchema accepts per-tool arg policy settings', () => {
    const parsed = AgentConfigSchema.parse({
        ...validDirectAgent,
        tools: [
            'jira.getIssue',
            {
                delegate_run: {
                    args: {
                        agent: {const: '@sprout/scm/code-researcher'},
                        repository: {notRegex: '^platform/sprout$'},
                        filePath: {forbidden: true},
                    },
                },
            },
        ],
    });

    assert.deepEqual(agentToolNames(parsed.tools), ['jira.getIssue', 'delegate_run']);
    assert.deepEqual(agentToolPolicies(parsed.tools), [{
        name: 'delegate_run',
        args: {
            agent: {const: '@sprout/scm/code-researcher'},
            repository: {notRegex: '^platform/sprout$'},
            filePath: {forbidden: true},
        },
    }]);
});

void test('AgentConfigSchema rejects prototype-manipulating tool arg paths', () => {
    for (const path of [
        '__proto__',
        'filter.__proto__.value',
        'constructor',
        'filter.constructor.value',
        'prototype',
        'filter.prototype.value',
    ]) {
        assert.throws(
            () => AgentConfigSchema.parse({
                ...validDirectAgent,
                tools: [{
                    delegate_run: {
                        args: Object.fromEntries([[path, {forbidden: true}]]),
                    },
                }],
            }),
            /must not contain __proto__, prototype or constructor path segments/u,
        );
    }
});

void test('AgentConfigSchema rejects contradictory forbidden arg policies', () => {
    for (const rule of [
        {forbidden: true, const: 'main'},
        {forbidden: true, regex: '^main$'},
        {forbidden: true, notRegex: '^main$'},
        {forbidden: true, required: true},
    ]) {
        assert.throws(
            () => AgentConfigSchema.parse({
                ...validDirectAgent,
                tools: [{delegate_run: {args: {ref: rule}}}],
            }),
            /forbidden cannot be combined/u,
        );
    }
    assert.throws(
        () => AgentConfigSchema.parse({
            ...validDirectAgent,
            tools: [{delegate_run: {args: {ref: {}}}}],
        }),
        /tool arg rule must define/u,
    );
});

void test('AgentConfigSchema accepts workflow catalog allowlist', () => {
    const parsed = AgentConfigSchema.parse({
        ...validDirectAgent,
        workflowCatalog: {
            visible: ['audit-repository-comprehensive', 'implement-jira-work-item'],
        },
    });

    assert.deepEqual(parsed.workflowCatalog?.visible, ['audit-repository-comprehensive', 'implement-jira-work-item']);
});

void test('AgentConfigSchema rejects invalid workflow catalog names', () => {
    assert.throws(
        () => AgentConfigSchema.parse({
            ...validDirectAgent,
            workflowCatalog: {visible: ['BadWorkflow']},
        }),
        /workflow kebab-case/,
    );
});

void test('AgentConfigSchema rejects invalid static regex policy settings', () => {
    assert.throws(
        () => AgentConfigSchema.parse({
            ...validDirectAgent,
            tools: [{delegate_run: {args: {repository: {regex: '['}}}}],
        }),
        /valid regular expression/,
    );
});

void test('AgentConfigSchema rejects wrong schemaVersion', () => {
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, schemaVersion: 999}),
        /schemaVersion/,
    );
});

void test('AgentConfigSchema rejects non-kebab-case names', () => {
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, name: 'JiraReviewer'}),
        /kebab/,
    );
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, name: 'a'}),
        /kebab/,
    );
});

void test('AgentConfigSchema fills agent runtime defaults', () => {
    const parsed = AgentConfigSchema.parse({
        ...validAgentRuntime,
        runtime: {mode: 'agent'},
    });
    assert.deepEqual(parsed.runtime, {
        mode: 'agent',
        cwd: '/workspace',
        mcplsEnabled: false,
        mounts: [],
    });
});

void test('AgentConfigSchema rejects agent infrastructure overrides', () => {
    for (const override of [
        {image: 'custom-worker:latest'},
        {runtimeFlags: ['--privileged']},
        {privileged: true},
        {pidNamespace: 'host'},
        {resources: {memory: '99g'}},
    ]) {
        assert.throws(
            () => AgentConfigSchema.parse({
                ...validAgentRuntime,
                runtime: {...validAgentRuntime.runtime, ...override},
            }),
            /Unrecognized key/,
        );
    }
});

// `network` is a declared field now, so a raw docker network mode is rejected by the union
// rather than by strict-mode key checking. It must still be impossible to request.
void test('AgentConfigSchema rejects raw docker network modes on the agent runtime', () => {
    for (const network of ['host', 'bridge', 'none', {mode: 'host'}, {mode: 'open', allow: []}]) {
        assert.throws(
            () => AgentConfigSchema.parse({
                ...validAgentRuntime,
                runtime: {...validAgentRuntime.runtime, network},
            }),
        );
    }
});

void test('AgentConfigSchema accepts a narrowing network allow list and omits the key otherwise', () => {
    const parsed = AgentConfigSchema.parse({
        ...validAgentRuntime,
        runtime: {
            ...validAgentRuntime.runtime,
            network: {mode: 'restricted', allow: [{host: '*.gitlab.example.com'}]},
        },
    });
    assert.equal(parsed.runtime.mode, 'agent');
    assert.deepEqual(
        parsed.runtime.mode === 'agent' ? parsed.runtime.network : null,
        {
            mode: 'restricted',
            allow: [{host: '*.gitlab.example.com', ports: [443]}],
            providerEndpoints: true,
            infrastructureEndpoints: true,
            approvalExpandable: false,
            approvalMaxRules: 4,
        },
    );

    // Digest stability: an agent that declares nothing must parse without the key at all.
    const untouched = AgentConfigSchema.parse({...validAgentRuntime});
    assert.equal(untouched.runtime.mode === 'agent' && 'network' in untouched.runtime, false);
});

void test('AgentConfigSchema rejects unsafe or duplicate mount targets', () => {
    for (const target of [
        '/bin',
        '/etc/npmrc',
        '/lib',
        '/lib64',
        '/sbin',
        '/usr/local/bin',
        '/var/lib',
        '/root',
        '/proc/project',
        '/home',
        '/tmp',
    ]) {
        assert.throws(() => AgentConfigSchema.parse({
            ...validAgentRuntime,
            runtime: {
                mode: 'agent',
                mounts: [{name: 'workspace', target, access: 'readOnly'}],
            },
        }), /protected agent runtime path/);
    }

    assert.doesNotThrow(() => AgentConfigSchema.parse({
        ...validAgentRuntime,
        runtime: {
            mode: 'agent',
            mounts: [
                {name: 'workspace', target: '/workspace', access: 'readWrite'},
                {name: 'data', target: '/mnt/data', access: 'readOnly'},
            ],
        },
    }));

    assert.throws(() => AgentConfigSchema.parse({
        ...validAgentRuntime,
        runtime: {
            mode: 'agent',
            mounts: [
                {name: 'first', target: '/workspace', access: 'readOnly'},
                {name: 'second', target: '/workspace', access: 'readWrite'},
            ],
        },
    }), /mount target must be unique/);
});

void test('AgentConfigSchema rejects unknown top-level keys (strict)', () => {
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, foo: 'bar'}),
        /Unrecognized key/,
    );
});

void test('parseAgentConfigs accepts an array of mixed agents', () => {
    const parsed = parseAgentConfigs([validDirectAgent, validAgentRuntime]);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].name, 'jira-reviewer');
    assert.equal(parsed[1].name, '@sprout/scm/code-researcher');
});

void test('AgentConfigSchema fills defaults for omitted arrays', () => {
    const minimal = {
        schemaVersion: AGENT_CONFIG_SCHEMA_VERSION,
        name: 'tiny',
        identity: {description: 'x', task: 'y'},
        llm: {profile: 'balanced'},
        runtime: {mode: 'direct' as const},
    };
    const parsed = AgentConfigSchema.parse(minimal);
    assert.deepEqual(parsed.tools, []);
    assert.deepEqual(parsed.requiredIntegrations, []);
    assert.deepEqual(parsed.approvalOverrides, {});
    assert.deepEqual(parsed.sharedFields, []);
    assert.deepEqual(parsed.inputs, {});
    assert.deepEqual(parsed.outputs, {});
});

void test('AgentConfigSchema rejects legacy provider selection', () => {
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, llm: {provider: '$userSettings.provider'}}),
        /Invalid input|Unrecognized key/,
    );
    assert.throws(
        () => AgentConfigSchema.parse({...validDirectAgent, llm: {provider: 'codex', model: 'gpt-5.5'}}),
        /Invalid input|Unrecognized key/,
    );
});

void test('AgentConfigSchema keeps delegation approval and dedupe policy independent', () => {
    const parsed = AgentConfigSchema.parse({
        ...validDirectAgent,
        delegation: {approval: 'normal'},
    });
    assert.deepEqual(parsed.delegation, {
        delegable: true,
        approval: 'normal',
        dedupePerParentRun: false,
    });

    const deduped = AgentConfigSchema.parse({
        ...validDirectAgent,
        name: 'deduped-agent',
        delegation: {dedupePerParentRun: true},
    });
    assert.equal(deduped.delegation?.dedupePerParentRun, true);
});
