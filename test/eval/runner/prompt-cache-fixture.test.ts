import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {JSON_SCHEMA, load} from 'js-yaml';
import {z} from 'zod';
import {TaskClassificationDraftSchema} from '../../../packages/core/src/contracts/classification-contracts';
import {materializePackageZodSchema} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {bundleWorkflowContractSchema} from '../../../src/features/workflows/engine/json-schema-validation';
import {resolveLlmInstructionBundle} from '../../../src/features/agents/llm/internal/llm-instructions';
import {buildRunPromptMetadata} from '../../../src/features/agents/llm/run-prompt-metadata';
import {parseEvalCase} from './case-schema';

const AgentPromptSchema = z.object({
    name: z.string(),
    identity: z.object({task: z.string().min(1)}),
    defaults: z.object({outputSchema: z.string().min(1)}),
});
const WORKFLOW_DIRECTORY = path.resolve(__dirname, '../../../packages/core/workflows/shared/classify-task');

void test('classify-task cache pins match the current canonical runtime instruction bundle offline', () => {
    const agent = AgentPromptSchema.parse(load(
        fs.readFileSync(path.join(WORKFLOW_DIRECTORY, 'agents/task-classifier.yaml'), 'utf8'),
        {schema: JSON_SCHEMA},
    ));
    const evalCase = parseEvalCase(load(
        fs.readFileSync(path.join(WORKFLOW_DIRECTORY, 'evals/classify-task-prompt-cache.case.yaml'), 'utf8'),
        {schema: JSON_SCHEMA},
    ), {
        workflowOwnerName: 'classify-task',
        loadCaseFile: (relativePath) => {
            assert.equal(relativePath, './fixtures/input.valid.json');
            return JSON.parse(fs.readFileSync(path.join(WORKFLOW_DIRECTORY, 'evals', relativePath), 'utf8')) as unknown;
        },
    });
    assert.equal(evalCase.type, 'workflow');
    assert.ok(evalCase.type === 'workflow');
    const check = evalCase.checks.find((candidate) => candidate.kind === 'prompt_cache');
    assert.ok(check);
    assert.equal(check.agent, agent.name);
    assert.equal(check.minCachedInputTokens, 1_024);
    assert.equal(check.fromTrial, 1);
    assert.equal(evalCase.trials, 2);
    assert.equal(evalCase.passThreshold, 1);
    const contractId = agent.defaults.outputSchema;
    assert.equal(contractId, 'sprout://contracts/task-classification-draft');
    const material = materializePackageZodSchema(TaskClassificationDraftSchema, contractId, 'output');
    const responseSchema = bundleWorkflowContractSchema(contractId, {[contractId]: material.jsonSchema});
    const bundle = resolveLlmInstructionBundle({
        systemPrompt: agent.identity.task,
        responseSchema,
        responseSchemaType: 'worker',
    });
    const actual = buildRunPromptMetadata(bundle, null);
    assert.deepEqual({
        systemPrompt: actual.systemPrompt,
        compiledInstructions: actual.compiledInstructions,
        responseContract: actual.responseContract,
    }, {
        systemPrompt: {
            sha256: check.expectedSystemPromptSha256,
            charCount: check.expectedSystemPromptCharCount,
        },
        compiledInstructions: {
            sha256: check.expectedCompiledInstructionsSha256,
            charCount: check.expectedCompiledInstructionsCharCount,
        },
        responseContract: {
            sha256: check.expectedResponseContractSha256,
            charCount: check.expectedResponseContractCharCount,
            source: 'generated-schema',
        },
    }, 'Prompt or response schema changed: review the canonical actual fingerprints before updating case pins.');
});
