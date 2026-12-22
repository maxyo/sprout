import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  inferScopeSource,
  normalizeScopeId,
  resolveDefaultJiraScopeId,
  resolveRunScope,
} from '../../../src/features/agents/runtime/scope.utils';

void test('normalizeScopeId preserves exact Slack conversation scope', () => {
  assert.equal(normalizeScopeId('slack:dm:U123:1731000000.111'), 'slack:dm:U123:1731000000.111');
  assert.equal(normalizeScopeId('  slack:dm:U999  '), 'slack:dm:U999');
  assert.equal(normalizeScopeId('slack:dm'), 'slack:dm');
  assert.equal(normalizeScopeId('slack:C123:1731000000.111'), 'slack:C123:1731000000.111');
  assert.equal(normalizeScopeId('   '), null);
  assert.equal(normalizeScopeId(undefined), null);
});

void test('inferScopeSource maps known prefixes', () => {
  assert.equal(inferScopeSource('jira:ABC-1'), 'jira');
  assert.equal(inferScopeSource('slack:dm:U1'), 'slack');
  assert.equal(inferScopeSource('telegram:42:main'), 'telegram');
  assert.equal(inferScopeSource('tg:42:main'), 'telegram');
  assert.equal(inferScopeSource('mcp:thread:x'), 'mcp');
  assert.equal(inferScopeSource('custom-run'), 'manual');
});

void test('resolveRunScope mirrors base-agent and prompts-builder behaviour', () => {
  assert.deepEqual(resolveRunScope('ABC-10', 'slack:dm:U777:1731000000.111'), {
    scopeId: 'slack:dm:U777:1731000000.111',
    scopeSource: 'slack',
  });
  assert.deepEqual(resolveRunScope('ABC-10'), {
    scopeId: 'jira:ABC-10',
    scopeSource: 'jira',
  });
  assert.deepEqual(resolveRunScope(undefined, 'mcp:thread:abc', 'manual'), {
    scopeId: 'mcp:thread:abc',
    scopeSource: 'manual',
  });
  assert.equal(resolveRunScope(undefined, undefined), null);
});

void test('resolveDefaultJiraScopeId falls back to jira:unknown', () => {
  assert.equal(resolveDefaultJiraScopeId('ABC-10'), 'jira:ABC-10');
  assert.equal(resolveDefaultJiraScopeId('   '), 'jira:unknown');
});
