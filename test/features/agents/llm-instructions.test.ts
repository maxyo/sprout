import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  resolveLlmInstructionBundle,
} from '../../../src/features/agents/llm/internal/llm-instructions';
import {getResponseContract, STRUCTURED_RESPONSE_DELIVERY_CONTRACT} from '../../../src/shared/schemas/response-schema';
import {PlanReviewDraftSchema} from '../../../packages/core/src/contracts/plan-review';
import {validateJsonValueAgainstSchema} from '../../../src/shared/schemas/agent-response.schemas';
import {z} from '@sprout/sdk/package';

void test('resolveLlmInstructionBundle compiles normalized identity with the default conversation contract', () => {
  const bundle = resolveLlmInstructionBundle({
    systemPrompt: '  You are the assistant.\n',
    responseSchemaType: 'conversation',
  });

  assert.deepEqual(bundle, {
    systemPrompt: 'You are the assistant.',
    responseContract: getResponseContract('conversation'),
    responseContractSource: 'default-conversation',
    compiledInstructions: `You are the assistant.\n\nResponse contract:\n${getResponseContract('conversation')}`,
  });
});

void test('resolveLlmInstructionBundle distinguishes an explicit contract from the default worker contract', () => {
  const explicit = resolveLlmInstructionBundle({
    systemPrompt: '   ',
    responseContract: '  Return one custom object.  ',
    responseSchemaType: 'worker',
  });
  const fallback = resolveLlmInstructionBundle({
    responseContract: '\n',
    responseSchemaType: 'worker',
  });

  assert.deepEqual(explicit, {
    systemPrompt: null,
    responseContract: 'Return one custom object.',
    responseContractSource: 'explicit',
    compiledInstructions: 'Response contract:\nReturn one custom object.',
  });
  assert.equal(fallback.responseContractSource, 'default-worker');
  assert.equal(fallback.responseContract, getResponseContract('worker'));
});

void test('MCP discovery guidance is conditional and scoped to Codex CLI instruction composition', () => {
  const input = {systemPrompt: 'Use only tools needed for the task.', responseSchemaType: 'worker' as const};
  const cli = resolveLlmInstructionBundle({...input, runtime: {provider: 'codex', mode: 'agent'}});
  assert.match(cli.systemPrompt ?? '', /^Use only tools needed for the task\.\n\nMCP tool discovery:/u);
  assert.match(cli.compiledInstructions, /not currently callable and tool_search is available/u);
  assert.match(cli.compiledInstructions, /search using "sprout" plus the exact tool name/u);
  assert.match(cli.compiledInstructions, /call the exact function returned by discovery with its declared argument schema/u);
  assert.match(cli.compiledInstructions, /Use an already callable tool directly/u);
  assert.match(cli.compiledInstructions, /never list_mcp_resources or list_mcp_resource_templates/u);
  assert.match(cli.compiledInstructions, /If discovery fails, report the actual discovery failure honestly/u);
  assert.equal(cli.compiledInstructions.split('MCP tool discovery:').length, 2);
  const baseline = resolveLlmInstructionBundle(input);
  for (const runtime of [
    {provider: 'codex', mode: 'direct'},
    {provider: 'claude', mode: 'agent'},
    {provider: 'claude', mode: 'direct'},
    {mode: 'agent'},
  ] as const) {
    assert.deepEqual(resolveLlmInstructionBundle({...input, runtime}), baseline);
  }
  assert.equal(cli.responseContract, baseline.responseContract);
  assert.equal(cli.responseContractSource, baseline.responseContractSource);
});

void test('resolveLlmInstructionBundle derives a deterministic contract from a custom response schema', () => {
  const responseSchema = {
    type: 'object',
    properties: {
      rationale: {maxLength: 120, type: 'string', minLength: 1},
      confidence: {enum: ['low', 'high'], type: 'string'},
    },
    required: ['confidence', 'rationale'],
    additionalProperties: false,
  };
  const reorderedSchema = {
    required: ['confidence', 'rationale'],
    properties: {
      confidence: {type: 'string', enum: ['low', 'high']},
      rationale: {type: 'string', minLength: 1, maxLength: 120},
    },
    additionalProperties: false,
    type: 'object',
  };

  const bundle = resolveLlmInstructionBundle({
    systemPrompt: 'Classify the task.',
    responseSchema,
    responseSchemaType: 'worker',
  });
  const reorderedBundle = resolveLlmInstructionBundle({
    systemPrompt: 'Classify the task.',
    responseSchema: reorderedSchema,
    responseSchemaType: 'worker',
  });

  assert.equal(bundle.responseContractSource, 'generated-schema');
  assert.equal(bundle.responseContract, reorderedBundle.responseContract);
  assert.equal(bundle.compiledInstructions, reorderedBundle.compiledInstructions);
  assert.match(bundle.responseContract, /The object must match this JSON Schema:/u);
  assert.match(bundle.responseContract, /"confidence":\{"enum":\["low","high"\],"type":"string"\}/u);
  assert.equal(
    bundle.compiledInstructions,
    `Classify the task.\n\nResponse contract:\n${bundle.responseContract}`,
  );
});

void test('resolveLlmInstructionBundle keeps an explicit contract authoritative over a custom schema', () => {
  const bundle = resolveLlmInstructionBundle({
    responseContract: 'Return the documented custom object.',
    responseSchema: {
      type: 'object',
      properties: {value: {type: 'string'}},
      required: ['value'],
      additionalProperties: false,
    },
    responseSchemaType: 'worker',
  });

  assert.equal(bundle.responseContractSource, 'explicit');
  assert.equal(bundle.responseContract, 'Return the documented custom object.');
  assert.doesNotMatch(bundle.compiledInstructions, /"properties"/u);
});

void test('structured contracts make native submission terminal while preserving raw JSON and format-repair content', () => {
  const generated = resolveLlmInstructionBundle({responseSchema: {type: 'object'}, responseSchemaType: 'worker'});
  for (const contract of [generated.responseContract, getResponseContract('worker'), getResponseContract('conversation')]) {
    assert.equal(contract.split(STRUCTURED_RESPONSE_DELIVERY_CONTRACT).length, 2);
    assert.match(contract, /If a dedicated final-output tool such as StructuredOutput is available/u);
    assert.match(contract, /successful call ends the task immediately/u);
    assert.match(contract, /Otherwise, return exactly one JSON object/u);
    assert.match(contract, /Never encode sibling fields as XML or JSON inside a string/u);
    assert.match(contract, /resubmit the full answer, preserving findings and evidence/u);
  }
  assert.equal(generated.responseContract.split('"type":"object"').length, 2, 'schema is rendered once');
});

void test('plan-review output rejects the observed collapsed XML arguments and accepts a complete content-preserving correction', () => {
  const corrected = {
    summary: 'Source changes are executable, but the required Android tests lack their runtime dependencies.',
    approvable: false,
    findings: [{category: 'testing', severity: 'blocking',
      summary: 'Required unit tests cannot run without Robolectric or a SharedPreferences seam.',
      detail: 'The planned JVM tests use Android framework classes; module dependencies currently contain only JUnit.',
      remediation: 'Add the required test dependencies and configuration or a pure JVM test seam in the plan.',
      stepIndices: [1, 4]}],
    uncoveredAcceptanceCriterionIds: [], missingAuditDomainRefs: [], assessedComplexityLevel: 'medium', coverageComplete: true,
  };
  const schema = z.toJSONSchema(PlanReviewDraftSchema, {target: 'draft-2020-12', io: 'input'});
  const collapsed = {summary: corrected.summary + '</summary>\n<approvable>false</approvable>\n<findings>'
    + JSON.stringify(corrected.findings) + '</findings>\n<coverageComplete>true</coverageComplete>'};
  assert.equal(PlanReviewDraftSchema.safeParse(collapsed).success, false);
  assert.match(validateJsonValueAgainstSchema(collapsed, schema) ?? '', /approvable/u);
  assert.match(validateJsonValueAgainstSchema({...corrected, findings: JSON.stringify(corrected.findings)}, schema) ?? '', /findings/u);
  assert.equal(validateJsonValueAgainstSchema(corrected, schema), null);
  assert.deepEqual(PlanReviewDraftSchema.parse(corrected), corrected);
  assert.equal(corrected.approvable, false);
  assert.equal(corrected.findings[0]?.severity, 'blocking');
  assert.equal(validateJsonValueAgainstSchema({...corrected, summary: 'The XML parser handles literal </summary> tags.'}, schema), null);
});
