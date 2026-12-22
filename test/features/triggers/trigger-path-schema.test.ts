import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TriggerPathSchema} from '../../../src/features/triggers/contracts/trigger-config.schema';

void test('trigger paths export a Unicode-compatible JSON Schema regex and preserve supported characters', () => {
    const schema = TriggerPathSchema.toJSONSchema();
    assert.equal(typeof schema.pattern, 'string');
    const pattern = new RegExp(schema.pattern as string, 'u');
    for (const path of ['payload.issue.key', 'payload.items[0].id', 'event.some-key', 'a_b', '[0]']) {
        assert.equal(TriggerPathSchema.safeParse(path).success, true, path);
        assert.equal(pattern.test(path), true, path);
    }
    for (const path of ['', 'payload value', 'payload/secret', 'a\\b', 'a(b)', 'a$b']) {
        assert.equal(TriggerPathSchema.safeParse(path).success, false, path);
        assert.equal(pattern.test(path), false, path);
    }
});
