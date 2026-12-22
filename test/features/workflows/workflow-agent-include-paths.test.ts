import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {dump as dumpYaml, JSON_SCHEMA} from 'js-yaml';
import {
    WorkflowLocalAgentPathSchema,
} from '../../../src/features/workflows/engine/agent-llm-resolution';
import {
    discoverWorkflowPackage,
    WorkflowPackageDiscoveryError,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';

const INPUT_CONTRACT = 'sprout://contracts/agent-include-input';
const OUTPUT_CONTRACT = 'sprout://contracts/agent-include-output';

void test('an agent include path may reach a sibling directory inside the package', () => {
    assert.equal(WorkflowLocalAgentPathSchema.parse('../agents'), '../agents');
    assert.equal(WorkflowLocalAgentPathSchema.parse('./agents'), './agents');
});

void test('an agent include path is never absolute', () => {
    for (const value of ['/etc/agents', 'C:/agents']) {
        assert.equal(WorkflowLocalAgentPathSchema.safeParse(value).success, false, value);
    }
});

void test('discovery loads a shared agent directory from a sibling workflow', () => {
    withPackage('../shared-agents', (root) => {
        const discovered = discoverWorkflowPackage(root, manifest());
        const workflow = discovered.workflows.find(({name}) => name === 'child-workflow');
        assert.ok(workflow);
        assert.deepEqual(workflow.agents.map(({name}) => name), ['shared-agent']);
        assert.equal(workflow.agents[0]?.sourceKind, 'file');
    });
});

void test('discovery rejects an agent include path that escapes the package root', () => {
    withPackage('../../../../outside-agents', (root) => {
        assert.throws(
            () => discoverWorkflowPackage(root, manifest()),
            (error: unknown) => error instanceof WorkflowPackageDiscoveryError
                && /escapes the package root/u.test(error.message),
        );
    });
});

function manifest(): Record<string, unknown> {
    return {
        name: '@sprout/workflows-agent-include',
        version: '1.0.0',
        engineRange: '^3.0.0',
        workflows: './workflows',
        contracts: './schemas',
        dependencies: [],
    };
}

function withPackage(includePath: string, action: (root: string) => void): void {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-agent-include-'));
    try {
        const parentDir = path.join(root, 'workflows', 'parent');
        const childDir = path.join(parentDir, 'child');
        const agentsDir = path.join(parentDir, 'shared-agents');
        mkdirSync(childDir, {recursive: true});
        mkdirSync(agentsDir, {recursive: true});
        mkdirSync(path.join(root, 'schemas'), {recursive: true});

        writeFileSync(
            path.join(parentDir, 'workflow.yaml'),
            workflowYaml('parent-workflow', null),
            'utf8',
        );
        writeFileSync(
            path.join(childDir, 'workflow.yaml'),
            workflowYaml('child-workflow', includePath),
            'utf8',
        );
        writeFileSync(path.join(agentsDir, 'shared-agent.yaml'), dumpYaml({
            name: 'shared-agent',
            identity: {
                description: 'Shared agent reused by sibling workflows.',
                task: 'Return a structured result.',
            },
            llm: {provider: 'openai', model: 'gpt-5.6-mini'},
            defaults: {outputSchema: OUTPUT_CONTRACT},
            runtime: {mode: 'direct'},
            tools: [],
            requiredIntegrations: [],
        }, {schema: JSON_SCHEMA, noRefs: true, lineWidth: -1}), 'utf8');

        for (const [file, contractId] of [
            ['input.schema.yaml', INPUT_CONTRACT],
            ['output.schema.yaml', OUTPUT_CONTRACT],
        ] as const) {
            writeFileSync(path.join(root, 'schemas', file), dumpYaml({
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                $id: contractId,
                type: 'object',
                additionalProperties: false,
            }, {schema: JSON_SCHEMA, noRefs: true, lineWidth: -1}), 'utf8');
        }
        action(root);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

function workflowYaml(name: string, includePath: string | null): string {
    const agents = includePath === null
        ? ''
        : `agents:\n  include:\n    - ${includePath}\n`;
    const step = includePath === null
        ? '  - id: only\n    value: null\n'
        : `  - id: only\n    agent: shared-agent\n    with: {}\n    outputSchema: ${OUTPUT_CONTRACT}\n`;
    return `
dslVersion: 3
name: ${name}
entrypoint: false
${agents}inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
${step}returns: \${steps.only.output}
`;
}
