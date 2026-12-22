import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {z} from 'zod';

import {
    parseTeamModuleConfig,
    TeamModulePolicyService,
} from '../../../src/features/modules/team-module-policy.service';

const EvalConfigSchema = z.record(z.string(), z.unknown());
const EVAL_CONFIG_PATH = path.resolve(__dirname, '..', 'config.eval.json');

void test('eval config relies on the engine default for module approval bypass', () => {
    const configSource = EvalConfigSchema.parse(
        JSON.parse(readFileSync(EVAL_CONFIG_PATH, 'utf8')) as unknown,
    );
    const config = parseTeamModuleConfig(configSource, {
        APP_NAME: 'sprout',
    });
    const mcpTools = config.defaults.find((policy) => policy.id === 'mcp-tools');

    assert.equal(mcpTools, undefined);

    const policy = new TeamModulePolicyService();
    policy.reload(configSource);
    assert.equal(policy.checkAccess({
        moduleId: 'mcp-tools',
        kind: 'tool',
        teamId: 'eval-team-without-an-override',
        approval: {bypass: true},
    }).ok, true);
});
