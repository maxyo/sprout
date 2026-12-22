import assert from 'node:assert/strict';
import {test} from 'node:test';
import {salvageResultField} from '../../../src/features/agents/runtime/agent.service';

// Best-effort extractor used when the full JSON envelope is too malformed for
// the schema parser. Goal: surface SOMETHING readable to the user instead of
// dumping the raw `{"success":...}` blob into Slack.

void test('salvageResultField extracts result from valid envelope', () => {
  const out = salvageResultField('{"success":true,"result":"hello world","suggestedPrompts":[]}');
  assert.equal(out, 'hello world');
});

void test('salvageResultField returns the substring up to next JSON token on unescaped inner quote', () => {
  // Real LLM failure: the result text contained an unescaped `"draft"`,
  // which makes the envelope invalid JSON but the user-facing text is still
  // mostly intact. We want the leading portion at minimum.
  const malformed = '{"success":true,"result":"Use the "draft" flag carefully.","suggestedPrompts":[]}';
  const out = salvageResultField(malformed);
  assert.equal(out, 'Use the "draft" flag carefully.');
});

void test('salvageResultField handles escaped quotes in result correctly', () => {
  const out = salvageResultField('{"success":true,"result":"She said \\"hi\\" back."}');
  assert.equal(out, 'She said "hi" back.');
});

void test('salvageResultField interprets common escape sequences', () => {
  const out = salvageResultField('{"success":true,"result":"line1\\nline2\\ttabbed"}');
  assert.equal(out, 'line1\nline2\ttabbed');
});

void test('salvageResultField returns null when result field is absent', () => {
  const out = salvageResultField('{"success":true,"nextStatus":"done"}');
  assert.equal(out, null);
});

void test('salvageResultField returns null on empty result', () => {
  const out = salvageResultField('{"success":true,"result":""}');
  assert.equal(out, null);
});

void test('salvageResultField finds result inside nested envelope shape', () => {
  // Cyrillic + nested structure should not confuse the matcher.
  const envelope = '{"success":false,"result":"Не получилось — попробуй ещё раз.","suggestedPrompts":[{"title":"Повторить","message":"Повтори"}]}';
  const out = salvageResultField(envelope);
  assert.equal(out, 'Не получилось — попробуй ещё раз.');
});
