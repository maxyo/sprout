import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {load} from 'js-yaml';
import {z} from 'zod';

const AgentManifestSchema = z.object({
    name: z.string(),
    tools: z.array(z.string()).default([]),
});
const EVAL_AGENTS_PATH = path.resolve(__dirname, '..', 'overlay', 'agents');
const REQUIRED_TOOL_ATTEMPT_RULE =
    'If the request requires a tool listed above, you MUST attempt that tool before the final answer.';
const REQUIRED_TOOL_FAILURE_RULE =
    'Never claim a required tool is unavailable or failed unless you actually called it and the call returned that status or error.';

void test('tool-enabled eval identities require an actual tool attempt before the final answer', () => {
    const toolEnabledAgents = readdirSync(EVAL_AGENTS_PATH)
        .filter((fileName) => fileName.endsWith('.yaml'))
        .map((fileName) => AgentManifestSchema.parse(
            load(readFileSync(path.join(EVAL_AGENTS_PATH, fileName), 'utf8')),
        ))
        .filter((agent) => agent.tools.length > 0);

    assert.ok(toolEnabledAgents.length > 0);
    for (const agent of toolEnabledAgents) {
        const identity = readFileSync(path.join(EVAL_AGENTS_PATH, `${agent.name}.md`), 'utf8');
        assert.ok(identity.includes(REQUIRED_TOOL_ATTEMPT_RULE), agent.name);
        assert.ok(identity.includes(REQUIRED_TOOL_FAILURE_RULE), agent.name);
    }
});
