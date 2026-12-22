import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {loadBuiltInAgents} from '../../../src/features/agent-configs/built-in';

const BUILT_IN_DIR = path.resolve('agents');

void test('diagnostics-master is a direct diagnostics agent with approval-gated storage tools', () => {
    const agents = loadBuiltInAgents(BUILT_IN_DIR);
    const diagnostics = agents.find((agent) => agent.name === 'diagnostics-master');

    assert.ok(diagnostics);
    assert.deepEqual(diagnostics.llm, {profile: 'smart'});
    assert.deepEqual(diagnostics.runtime, {mode: 'direct'});
    assert.deepEqual(diagnostics.tools, [
        'get_application_status',
        'get_application_logs',
        'get_runtime_resources',
        'get_application_metrics',
        'create_storage',
        'list_storages',
        'update_storage',
        'delete_storage',
        'change_storage_owner',
    ]);
    assert.equal(diagnostics.delegation?.delegable, undefined);
    assert.match(diagnostics.identity.task, /process and its container\/cgroup/i);
    assert.match(diagnostics.identity.task, /distinguish confirmed evidence from hypotheses/i);
    assert.match(diagnostics.identity.task, /Use `update_storage` for renames and description changes/i);
    assert.doesNotMatch(diagnostics.identity.task, /`rename_storage`/i);
});

void test('assistant delegates self-diagnostics to a specialized agent', () => {
    const agents = loadBuiltInAgents(BUILT_IN_DIR);
    const assistant = agents.find((agent) => agent.name === 'assistant');
    const diagnostics = agents.find((agent) => agent.name === 'diagnostics-master');

    assert.ok(assistant);
    assert.ok(diagnostics);
    assert.match(
        assistant.identity.task,
        /Delegate a request that clearly belongs to an available specialized agent/u,
    );
});
