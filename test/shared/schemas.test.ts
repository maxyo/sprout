import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  parseFirstJsonObject,
  parseRetryPolicy,
  parseSingleWrappedJsonObject,
  parseWorkerResult,
} from '../../src/shared/schemas/agent-response.schemas';
import {
  getResponseContract,
  getResponseSchemaJson,
  parseWorkerResult as parseWorkerEnvelope,
} from '../../src/shared/schemas/response-schema';

void test('parseFirstJsonObject extracts embedded JSON payload', () => {
  const parsed = parseFirstJsonObject('prefix {"a":1,"b":"x"} suffix');
  assert.deepEqual(parsed, {a: 1, b: 'x'});
});

void test('parseFirstJsonObject returns first valid object when response has multiple objects', () => {
  const parsed = parseFirstJsonObject('before {"first":1} middle {"second":2} after');
  assert.deepEqual(parsed, {first: 1});
});

void test('parseFirstJsonObject skips invalid brace blocks and finds next valid object', () => {
  const parsed = parseFirstJsonObject('noise {not-json} gap {"ok":true}');
  assert.deepEqual(parsed, {ok: true});
});

void test('parseFirstJsonObject supports braces inside JSON strings', () => {
  const parsed = parseFirstJsonObject('text {"message":"hello } world","ok":true} tail');
  assert.deepEqual(parsed, {message: 'hello } world', ok: true});
});

void test('parseFirstJsonObject finds valid object after malformed object with nested brace', () => {
  const parsed = parseFirstJsonObject('noise {"bad": {oops} tail {"ok":true}');
  assert.deepEqual(parsed, {ok: true});
});

void test('parseSingleWrappedJsonObject accepts one fenced object with surrounding prose', () => {
  const parsed = parseSingleWrappedJsonObject('Result follows:\n```json\n{"summary":"checked"}\n```\nDone.');
  assert.deepEqual(parsed, {summary: 'checked'});
});

void test('parseSingleWrappedJsonObject preserves nested fences inside JSON strings', () => {
  const report = 'Use this check:\n```typescript\nconst valid = true;\n```';
  const payload = JSON.stringify({summary: 'checked', report});
  const parsed = parseSingleWrappedJsonObject(`Result follows:\n\`\`\`json\n${payload}\n\`\`\`\nDone.`);
  assert.deepEqual(parsed, {summary: 'checked', report});
});

void test('parseSingleWrappedJsonObject rejects ambiguous and trailing objects', () => {
  assert.equal(parseSingleWrappedJsonObject('```json\n{"first":1}\n```\n```json\n{"second":2}\n```'), null);
  assert.equal(parseSingleWrappedJsonObject('```json\n{"first":1}\n``` trailing {"second":2}'), null);
});

void test('parseSingleWrappedJsonObject rejects malformed and oversized wrappers', () => {
  assert.equal(parseSingleWrappedJsonObject('Result: ```json\n{"summary":}\n```'), null);
  assert.equal(
    parseSingleWrappedJsonObject(`${'x'.repeat(1024 * 1024)}\n\`\`\`json\n{"summary":"checked"}\n\`\`\``),
    null,
  );
});

void test('parseWorkerResult validates schema and trims optional strings', () => {
  const parsed = parseWorkerResult(
    '{"success":true,"result":" implemented ","nextStatus":" Done "}',
  );

  assert.deepEqual(parsed, {
    result: 'implemented',
    nextStatus: 'Done',
  });
});

void test('parseWorkerResult serializes object result payloads', () => {
  const parsed = parseWorkerResult(
    '{"success":true,"result":{"summary":"context","acceptanceCriteria":["works"],"openQuestions":[]}}',
  );

  assert.deepEqual(parsed, {
    result: '{"summary":"context","acceptanceCriteria":["works"],"openQuestions":[]}',
  });
});

void test('parseWorkerResult parses optional pullRequest payload', () => {
  const parsed = parseWorkerResult(
    '{"success":true,"pullRequest":{"title":" Feature ","description":" body ","sourceBranch":" feat-1 ","targetBranch":" main ","draft":true,"labels":[" backend "," api "]}}',
  );

  assert.deepEqual(parsed, {
    pullRequest: {
      title: 'Feature',
      description: 'body',
      sourceBranch: 'feat-1',
      targetBranch: 'main',
      draft: true,
      labels: ['backend', 'api'],
    },
  });
});

void test('parseWorkerResult preserves suggested prompts', () => {
  const parsed = parseWorkerResult(
    '{"success":true,"result":"Done","threadTitle":" Production incident ","suggestedPrompts":[{"title":" Inspect ","message":" Open the result "}]}',
  );

  assert.deepEqual(parsed, {
    result: 'Done',
    threadTitle: 'Production incident',
    suggestedPrompts: [
      {
        title: 'Inspect',
        message: 'Open the result',
      },
    ],
  });
});

void test('parseWorkerResult returns null for invalid payload', () => {
  const parsed = parseWorkerResult('{"success":"yes"}');
  assert.equal(parsed, null);
});

void test('parseWorkerResult rejects invalid suggested prompt shape', () => {
  const parsed = parseWorkerResult('{"success":true,"suggestedPrompts":[{"title":"Next"}]}');
  assert.equal(parsed, null);
});

// --- Robustness against LLM output shenanigans ---------------------------
// The LLM is supposed to return a bare JSON object, but in production it
// sometimes adds wrappers, prose, or includes a stray unescaped quote inside
// a string field. The parser must recover transparently so the user sees the
// `result` text in Slack instead of the raw envelope.

void test('parseWorkerResult ignores the legacy success flag in a production envelope', () => {
  // Real-world example reported as a Slack regression: the JSON envelope was
  // posted as plain text instead of being unwrapped. The payload itself is
  // strictly valid — this test pins the happy-path so the multi-stage parser
  // never regresses on Cyrillic + nested suggestedPrompts.
  const payload = '{"success": false, "result": "Не получилось — выполнение перехода было отклонено (видимо, не подтвердил approval-кнопку в треде). Транзишн Resolved для INC-40309 доступен, готов повторить — подтверди подсказку, когда её увидишь.", "suggestedPrompts": [{"title": "Повторить резолв", "message": "Попробуй ещё раз зарезолвить INC-40309"}, {"title": "Показать детали", "message": "Покажи детали и комменты по INC-40309"}, {"title": "Перевесить инцидент", "message": "Перевесь INC-40309 на дежурного DevOps"}], "threadTitle": "Резолв инцидента INC-40309"}';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed, 'production envelope must parse');
  assert.equal('success' in parsed, false);
  assert.ok(parsed?.result?.startsWith('Не получилось'));
  assert.equal(parsed?.suggestedPrompts?.length, 3);
  assert.equal(parsed?.threadTitle, 'Резолв инцидента INC-40309');
});

void test('parseWorkerResult accepts the Claude CLI envelope with explicit nulls on optional fields', () => {
  // The Claude Code CLI emits every optional field as explicit `null` rather
  // than omitting it. `pullRequest: null` must not reject the envelope —
  // otherwise the conversation result is dropped as "malformed".
  const payload = '{"success":true,"result":"Привет!","nextStatus":null,"pullRequest":null,"suggestedPrompts":null}';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed, 'Claude envelope with null pullRequest must parse');
  assert.equal('success' in parsed, false);
  assert.equal(parsed?.result, 'Привет!');
});

void test('parseWorkerResult normalizes explicit nulls in pull request fields', () => {
  const parsed = parseWorkerResult(
    '{"success":true,"pullRequest":{"repository":null,"title":"Feature","description":null,"sourceBranch":"feature","targetBranch":"main","draft":null,"squash":null,"removeSourceBranch":null,"labels":null}}',
  );

  assert.deepEqual(parsed, {
    pullRequest: {
      title: 'Feature',
      sourceBranch: 'feature',
      targetBranch: 'main',
    },
  });
});

void test('parseWorkerEnvelope accepts omitted optional worker fields', () => {
  const parsed = parseWorkerEnvelope({success: true, result: 'Done'});
  assert.deepEqual(parsed, {result: 'Done'});
});

void test('parseWorkerResult unwraps markdown json code fence', () => {
  const payload = '```json\n{"success":true,"result":"hello"}\n```';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed);
  assert.equal(parsed?.result, 'hello');
});

void test('parseWorkerResult unwraps bare code fence without language tag', () => {
  const payload = '```\n{"success":true,"result":"hello"}\n```';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed);
  assert.equal(parsed?.result, 'hello');
});

void test('parseWorkerResult tolerates a leading BOM', () => {
  const payload = '﻿{"success":true,"result":"hi"}';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed);
  assert.equal(parsed?.result, 'hi');
});

void test('parseWorkerResult returns null on unescaped quote inside string (documented limit)', () => {
  // LLMs sometimes emit raw " inside the `result` text, breaking JSON syntax
  // irrecoverably. Schema-level recovery isn't possible here — what matters
  // is that we DON'T silently return a wrong value. Salvage of the `result`
  // text in this case is handled downstream in AgentService.formatAgentResult.
  const malformed = '{"success":true,"result":"Use the "draft" flag carefully.","suggestedPrompts":[]}';
  const parsed = parseWorkerResult(malformed);
  assert.equal(parsed, null);
});

void test('parseWorkerResult skips prose before the JSON envelope', () => {
  const payload = 'Here is your result:\n\n{"success":true,"result":"hello"}\n\nLet me know if you need anything else.';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed);
  assert.equal(parsed?.result, 'hello');
});

void test('parseWorkerResult tolerates trailing whitespace and newlines', () => {
  const payload = '{"success":true,"result":"hello"}\n\n\n   ';
  const parsed = parseWorkerResult(payload);
  assert.ok(parsed);
  assert.equal(parsed?.result, 'hello');
});

void test('worker response schema exports optional metadata contract', () => {
  const schema: unknown = JSON.parse(getResponseSchemaJson('worker'));
  assert.equal(isJsonRecord(schema), true);
  if (!isJsonRecord(schema)) return;

  const properties = schema.properties;
  assert.equal(isJsonRecord(properties), true);
  if (!isJsonRecord(properties)) return;

  assert.equal(properties.success, undefined);
  assert.equal(isJsonRecord(properties.suggestedPrompts), true);
  assert.equal(isJsonRecord(properties.threadTitle), true);
  assert.equal(isStringArray(schema.required), true);
  if (!isStringArray(schema.required)) return;
  assert.deepEqual(schema.required, [
    'result',
    'nextStatus',
    'pullRequest',
    'suggestedPrompts',
    'threadTitle',
  ]);
  assert.equal(isNullableJsonSchema(properties.result), true);
  assert.equal(isNullableJsonSchema(properties.nextStatus), true);
  assert.equal(isNullableJsonSchema(properties.pullRequest), true);
  assert.equal(isNullableJsonSchema(properties.suggestedPrompts), true);
  assert.equal(isNullableJsonSchema(properties.threadTitle), true);
});

void test('worker response schema exports strict nullable pull request fields', () => {
  const schema: unknown = JSON.parse(getResponseSchemaJson('worker'));
  assert.equal(isJsonRecord(schema), true);
  if (!isJsonRecord(schema)) return;

  const properties = schema.properties;
  assert.equal(isJsonRecord(properties), true);
  if (!isJsonRecord(properties)) return;

  const pullRequestSchema = findObjectAlternative(properties.pullRequest);
  assert.ok(pullRequestSchema);
  const pullRequestProperties = pullRequestSchema.properties;
  assert.equal(isJsonRecord(pullRequestProperties), true);
  assert.equal(isStringArray(pullRequestSchema.required), true);
  if (!isJsonRecord(pullRequestProperties) || !isStringArray(pullRequestSchema.required)) return;

  assert.deepEqual(pullRequestSchema.required, [
    'repository',
    'title',
    'description',
    'sourceBranch',
    'targetBranch',
    'draft',
    'squash',
    'removeSourceBranch',
    'labels',
  ]);
  assert.equal(isNullableJsonSchema(pullRequestProperties.repository), true);
  assert.equal(isNullableJsonSchema(pullRequestProperties.description), true);
  assert.equal(isNullableJsonSchema(pullRequestProperties.draft), true);
  assert.equal(isNullableJsonSchema(pullRequestProperties.labels), true);
});

void test('worker response contract documents thread title', () => {
  const contract = getResponseContract('worker');
  assert.match(contract, /threadTitle/);
  assert.doesNotMatch(contract, /\bsuccess\b/u);
});

void test('conversation response schema exports thread title contract', () => {
  const schema: unknown = JSON.parse(getResponseSchemaJson('conversation'));
  assert.equal(isJsonRecord(schema), true);
  if (!isJsonRecord(schema)) return;

  const properties = schema.properties;
  assert.equal(isJsonRecord(properties), true);
  if (!isJsonRecord(properties)) return;

  assert.equal(properties.success, undefined);
  assert.equal(isJsonRecord(properties.threadTitle), true);
  assert.equal(isStringArray(schema.required), true);
  if (!isStringArray(schema.required)) return;
  assert.deepEqual(schema.required, ['result', 'suggestedPrompts', 'threadTitle']);
  assert.equal(isNullableJsonSchema(properties.result), true);
  assert.equal(isNullableJsonSchema(properties.suggestedPrompts), true);
  assert.equal(isNullableJsonSchema(properties.threadTitle), true);
  assert.doesNotMatch(getResponseContract('conversation'), /\bsuccess\b/u);
});

void test('parseRetryPolicy merges defaults and overrides', () => {
  const policy = parseRetryPolicy({maxAttempts: '5', jitterRatio: '0.3'}, {initialDelayMs: 10});
  assert.equal(policy.maxAttempts, 5);
  assert.equal(policy.initialDelayMs, 10);
  assert.equal(policy.jitterRatio, 0.3);
  assert.equal(policy.backoffMultiplier, 2);
});

void test('parseRetryPolicy keeps defaults for blank string values', () => {
  const policy = parseRetryPolicy({maxAttempts: ' ', initialDelayMs: ''});
  assert.equal(policy.maxAttempts, 3);
  assert.equal(policy.initialDelayMs, 250);
});

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNullableJsonSchema(value: unknown): boolean {
  if (!isJsonRecord(value)) return false;
  if (value.type === 'null') return true;
  if (Array.isArray(value.type) && value.type.includes('null')) return true;
  return Array.isArray(value.anyOf) && value.anyOf.some((entry) => isNullableJsonSchema(entry));
}

function findObjectAlternative(value: unknown): Record<string, unknown> | null {
  if (!isJsonRecord(value)) return null;
  if (value.type === 'object') return value;
  if (!Array.isArray(value.anyOf)) return null;
  return value.anyOf.find((entry): entry is Record<string, unknown> =>
    isJsonRecord(entry) && entry.type === 'object',
  ) ?? null;
}
