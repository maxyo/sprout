import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {z} from 'zod';

import {BUILT_IN_LLM_PROFILES} from '../../../src/features/agent-configs/llm-profiles';
import {
    findApiTokenPrice,
    parseApiTokenPricing,
} from '../../../src/features/agents/llm/internal/api-token-pricing';

const EvalConfigSchema = z.record(z.string(), z.unknown());
const EVAL_CONFIG_PATH = path.resolve(__dirname, '..', 'config.eval.json');

void test('eval pricing covers every built-in LLM profile candidate', () => {
    const prices = loadEvalPricing();

    for (const [profileName, profile] of Object.entries(BUILT_IN_LLM_PROFILES)) {
        for (const candidate of profile.candidates) {
            assert.ok(
                findApiTokenPrice(
                    prices,
                    candidate.provider,
                    candidate.model,
                    candidate.reasoningEffort ?? null,
                ),
                `missing eval pricing for profile ${profileName}: ${candidate.provider}/${candidate.model}/${candidate.reasoningEffort ?? 'default'}`,
            );
        }
    }
});

function loadEvalPricing() {
    const config = EvalConfigSchema.parse(JSON.parse(readFileSync(EVAL_CONFIG_PATH, 'utf8')) as unknown);
    const rawPricing = z.string().parse(config['sprout/llm.apiTokenPricing']);
    return parseApiTokenPricing(rawPricing);
}
