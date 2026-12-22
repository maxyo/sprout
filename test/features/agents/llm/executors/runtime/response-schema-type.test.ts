import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  resolveResponseSchemaType,
} from '../../../../../../src/features/agents/llm/executors/runtime/helpers';
import {
  validateCustomResponseText,
  validateEnvelopeText,
} from '../../../../../../src/features/agents/llm/executors/api/api-executor.helpers';
import type {LlmRunContext} from '../../../../../../src/features/agents/llm/contracts/executor.types';
import type {RunScopeSource} from '../../../../../../src/shared/contracts/app.types';

function ctx(scopeSource: RunScopeSource): LlmRunContext {
  return {agent: 'test', mode: 'agent', scopeSource};
}

void test('resolveResponseSchemaType picks conversation for chat channels', () => {
  for (const source of ['slack', 'telegram', 'schedule'] as RunScopeSource[]) {
    assert.equal(resolveResponseSchemaType(ctx(source)), 'conversation', `${source} must use the conversation schema`);
  }
});

void test('resolveResponseSchemaType picks worker for non-chat sources', () => {
  for (const source of ['jira', 'manual', 'mcp', 'workflow'] as RunScopeSource[]) {
    assert.equal(resolveResponseSchemaType(ctx(source)), 'worker', `${source} must use the worker schema`);
  }
  assert.equal(resolveResponseSchemaType(undefined), 'worker');
});

void test('validateEnvelopeText accepts omitted optional worker fields', () => {
  assert.equal(validateEnvelopeText('worker', '{"success":true,"result":"ok","threadTitle":"Build fix"}'), null);
});

void test('validateEnvelopeText accepts omitted optional conversation fields', () => {
  assert.equal(validateEnvelopeText('conversation', '{"success":true,"result":"hi"}'), null);
});

void test('validateCustomResponseText checks the direct response schema', () => {
  const schema = {
    type: 'object',
    properties: {
      summary: {type: 'string', minLength: 1},
      acceptanceCriteria: {type: 'array', items: {type: 'string'}, minItems: 1},
      openQuestions: {anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'null'}]},
    },
    required: ['summary', 'acceptanceCriteria', 'openQuestions'],
    additionalProperties: false,
  };

  assert.equal(
    validateCustomResponseText(
      '{"summary":"context","acceptanceCriteria":["works"],"openQuestions":[]}',
      schema,
    ),
    null,
  );
  assert.match(
    validateCustomResponseText('{"summary":"context","acceptanceCriteria":["works"]}', schema) ?? '',
    /openQuestions/,
  );
  assert.match(
    validateCustomResponseText(
      '{"summary":"context","acceptanceCriteria":[1],"openQuestions":[]}',
      schema,
    ) ?? '',
    /acceptanceCriteria\[0].*expected string/,
  );
});

void test('validateCustomResponseText honors const, format and multipleOf', () => {
  const schema = {
    type: 'object',
    properties: {
      kind: {const: 'report'},
      ownerEmail: {type: 'string', format: 'email'},
      confidence: {type: 'number', multipleOf: 0.25},
    },
    required: ['kind', 'ownerEmail', 'confidence'],
    additionalProperties: false,
  };

  assert.equal(
    validateCustomResponseText(
      '{"kind":"report","ownerEmail":"owner@example.com","confidence":0.75}',
      schema,
    ),
    null,
  );
  assert.match(
    validateCustomResponseText(
      '{"kind":"note","ownerEmail":"owner@example.com","confidence":0.75}',
      schema,
    ) ?? '',
    /kind/,
  );
  assert.match(
    validateCustomResponseText(
      '{"kind":"report","ownerEmail":"not-an-email","confidence":0.75}',
      schema,
    ) ?? '',
    /ownerEmail/,
  );
  assert.match(
    validateCustomResponseText(
      '{"kind":"report","ownerEmail":"owner@example.com","confidence":0.7}',
      schema,
    ) ?? '',
    /confidence/,
  );
});

void test('validateCustomResponseText honors Draft 2020-12 conditional constraints', () => {
  const schema = {
    type: 'object',
    properties: {
      confidence: {
        type: 'string',
        enum: ['low', 'medium', 'high', 'very_high'],
      },
      evidenceIndices: {
        type: 'array',
        items: {type: 'integer', minimum: 0},
        uniqueItems: true,
      },
    },
    required: ['confidence', 'evidenceIndices'],
    additionalProperties: false,
    allOf: [
      {
        if: {
          properties: {
            confidence: {enum: ['high', 'very_high']},
          },
          required: ['confidence'],
        },
        then: {
          properties: {
            evidenceIndices: {minItems: 1},
          },
        },
      },
    ],
  };

  assert.equal(
    validateCustomResponseText(
      '{"confidence":"high","evidenceIndices":[0]}',
      schema,
    ),
    null,
  );
  assert.equal(
    validateCustomResponseText(
      '{"confidence":"low","evidenceIndices":[]}',
      schema,
    ),
    null,
  );
  assert.match(
    validateCustomResponseText(
      '{"confidence":"very_high","evidenceIndices":[]}',
      schema,
    ) ?? '',
    /evidenceIndices.*fewer than 1 item/,
  );

  const branchSchema = {
    type: 'object',
    properties: {
      detail: {type: 'boolean'},
      rationale: {type: 'string'},
    },
    required: ['detail', 'rationale'],
    additionalProperties: false,
    allOf: [
      {
        if: {
          properties: {detail: {const: true}},
          required: ['detail'],
        },
        then: {
          properties: {rationale: {minLength: 8}},
        },
        else: {
          properties: {rationale: {maxLength: 4}},
        },
      },
    ],
  };

  assert.match(
    validateCustomResponseText(
      '{"detail":false,"rationale":"too long"}',
      branchSchema,
    ) ?? '',
    /rationale.*more than 4 characters/,
  );
});

void test('validateCustomResponseText honors collection, string and object constraints', () => {
  const schema = {
    type: 'object',
    properties: {
      evidenceIndices: {
        type: 'array',
        items: {type: 'integer'},
        uniqueItems: true,
      },
      rationale: {
        type: 'string',
        minLength: 4,
        maxLength: 12,
      },
    },
    required: ['evidenceIndices', 'rationale'],
    additionalProperties: false,
  };

  assert.match(
    validateCustomResponseText(
      '{"evidenceIndices":[1,1],"rationale":"grounded"}',
      schema,
    ) ?? '',
    /evidenceIndices.*duplicate/,
  );
  assert.match(
    validateCustomResponseText(
      '{"evidenceIndices":[1],"rationale":"no"}',
      schema,
    ) ?? '',
    /rationale.*fewer than 4 characters/,
  );
  assert.match(
    validateCustomResponseText(
      '{"evidenceIndices":[1],"rationale":"far too verbose"}',
      schema,
    ) ?? '',
    /rationale.*more than 12 characters/,
  );
  assert.match(
    validateCustomResponseText(
      '{"evidenceIndices":[1],"rationale":"grounded","extra":true}',
      schema,
    ) ?? '',
    /\$\.extra: unexpected property/,
  );
});

void test('validateCustomResponseText rejects invalid schemas with a bounded error', () => {
  const invalidSchema = {
    type: 'object',
    properties: {
      result: {type: 'not-a-json-schema-type'},
    },
  };

  const error = validateCustomResponseText('{"result":"ok"}', invalidSchema);
  assert.match(error ?? '', /^invalid response schema:/);
  assert.ok((error?.length ?? 0) <= 2_048);
});
