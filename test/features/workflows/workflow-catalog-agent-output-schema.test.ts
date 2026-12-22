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

const INPUT_CONTRACT = 'sprout://contracts/agent-output-input';
const OUTPUT_CONTRACT = 'sprout://contracts/agent-output-draft';
const AGENT_NAME = 'draft-agent';

const WORKFLOW = `
dslVersion: 3
name: agent-output-schema
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${INPUT_CONTRACT}
steps:
    draft:
      agent: ${AGENT_NAME}
      outputSchema: ${OUTPUT_CONTRACT}
returns: \${inputs}
`;

function agentConfig(): ReturnType<typeof AgentConfigSchema.parse> {
    return AgentConfigSchema.parse({
        schemaVersion: 2,
        name: AGENT_NAME,
        identity: {
            description: 'Agent output schema test agent.',
            task: 'Return a structured draft.',
        },
        llm: {profile: 'smart', reasoningEffort: 'high'},
        runtime: {mode: 'direct'},
    });
}

function withPackage(
    outputSchema: Record<string, unknown>,
    action: (build: () => unknown) => void,
): void {
    const packageRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-agent-output-'));
    try {
        const workflowPath = path.join(packageRoot, 'workflows', 'draft', 'workflow.yaml');
        const schemaRoot = path.join(packageRoot, 'schemas');
        mkdirSync(path.dirname(workflowPath), {recursive: true});
        mkdirSync(schemaRoot, {recursive: true});
        writeFileSync(workflowPath, WORKFLOW, 'utf8');
        writeSchema(path.join(schemaRoot, 'input.schema.yaml'), {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: INPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
        });
        writeSchema(path.join(schemaRoot, 'output.schema.yaml'), {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: OUTPUT_CONTRACT,
            ...outputSchema,
        });
        const discovered = discoverWorkflowPackage(packageRoot, {
            name: '@sprout/workflows-agent-output',
            version: '1.0.0',
            engineRange: '^5.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        });
        const zodContracts = new ZodContractRegistry();
        for (const contract of discovered.contracts) {
            zodContracts.register({
                contractId: contract.contractId,
                schemaDigest: stableSha256(contract.schema),
            }, z.object({}).strict());
        }
        action(() => buildRawWorkflowCatalog([discovered], {
            zodContracts,
            resolveAgentConfig: () => agentConfig(),
        }));
    } finally {
        rmSync(packageRoot, {recursive: true, force: true});
    }
}

function writeSchema(filePath: string, schema: Record<string, unknown>): void {
    writeFileSync(filePath, dumpYaml(schema, {
        schema: JSON_SCHEMA,
        noRefs: true,
        lineWidth: -1,
    }), 'utf8');
}

function requireBuildError(action: () => unknown): WorkflowCatalogBuildError {
    try {
        action();
    } catch (error) {
        assert.ok(error instanceof WorkflowCatalogBuildError);
        assert.equal(error.code, 'agent_output_schema_optional_property');
        return error;
    }
    return assert.fail('Expected an agent_output_schema_optional_property build error');
}

void test('catalog accepts an agent output contract whose properties are all required', () => {
    withPackage({
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'findings'],
        properties: {
            summary: {type: 'string'},
            findings: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['path', 'note'],
                    properties: {
                        path: {type: 'string'},
                        note: {type: ['string', 'null']},
                    },
                },
            },
        },
    }, (build) => {
        assert.doesNotThrow(build);
    });
});

void test('catalog rejects an optional property in an agent output contract', () => {
    withPackage({
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
            summary: {type: 'string'},
            notes: {type: 'string'},
        },
    }, (build) => {
        const error = requireBuildError(build);
        assert.match(error.message, /property "notes" is not required/u);
        assert.match(error.message, /model absence with null/u);
    });
});

void test('catalog rejects an optional property nested inside an agent output contract', () => {
    withPackage({
        type: 'object',
        additionalProperties: false,
        required: ['plan'],
        properties: {
            plan: {
                type: 'object',
                additionalProperties: false,
                required: ['approach'],
                properties: {
                    approach: {type: 'string'},
                    rollback: {type: 'string'},
                },
            },
        },
    }, (build) => {
        const error = requireBuildError(build);
        assert.match(error.message, /property "plan\.rollback" is not required/u);
    });
});

void test('catalog rejects an optional property inside an agent output array item', () => {
    withPackage({
        type: 'object',
        additionalProperties: false,
        required: ['steps'],
        properties: {
            steps: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['title'],
                    properties: {
                        title: {type: 'string'},
                        dependsOn: {type: 'array', items: {type: 'string'}},
                    },
                },
            },
        },
    }, (build) => {
        const error = requireBuildError(build);
        assert.match(error.message, /property "steps\.dependsOn" is not required/u);
    });
});
