import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {test} from 'node:test';
import {decodeStoredPlan, encodeStoredPlan} from '../src/domain/jira-stored-plan-codec';

void test('large Unicode plans round-trip exactly; small legacy properties remain readable', () => {
    const plan = {text: 'Проверить качество фотографий. '.repeat(3_000)};
    const encoded = encodeStoredPlan(JSON.stringify(plan), 32_768);
    assert.notEqual(encoded, null);
    assert.deepEqual(decodeStoredPlan(encoded), plan);
    assert.deepEqual(decodeStoredPlan({version: 2}), {version: 2});
    assert.deepEqual(encodeStoredPlan('{"version":2}', 32_768), {version: 2});
});

void test('corruption, oversized decompression and incompressible plans fail safely', () => {
    const bytes = Buffer.alloc(1_048_577, 65);
    const envelope = {
        encoding: 'gzip-base64',
        digest: createHash('sha256').update(bytes).digest('hex'),
        data: gzipSync(bytes).toString('base64'),
    };
    assert.equal(decodeStoredPlan(envelope), null);
    assert.equal(decodeStoredPlan({...envelope, data: 'AAAA'}), null);
    const valid = {encoding: 'gzip-base64', digest: '0'.repeat(64), data: gzipSync('{}').toString('base64')};
    assert.equal(decodeStoredPlan(valid), null);
    assert.equal(encodeStoredPlan(JSON.stringify({data: randomBytes(40_000).toString('hex')}), 32_768), null);
});
