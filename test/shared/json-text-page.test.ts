import assert from 'node:assert/strict';
import {test} from 'node:test';
import {boundedJsonText, jsonTextPage, JsonTextPageSchema} from '../../src/shared/contracts/json-text-page';

void test('byte pages reassemble exact multilingual JSON without broken code points or invalid envelopes', () => {
    const value = {message: 'Привет 🌱\n\t"'.repeat(2_000)};
    const first = JsonTextPageSchema.parse((JSON.parse(boundedJsonText(value, 257)) as {$sproutJsonPage: unknown}).$sproutJsonPage);
    const pages = [first];
    while (pages.at(-1)?.nextOffset !== null) {
        const previous = pages.at(-1)!;
        pages.push(jsonTextPage(value, {offset: previous.nextOffset!, digest: first.digest, limitBytes: 257}));
    }
    for (const page of pages) {
        assert.ok(Buffer.byteLength(page.text) <= 257);
        assert.equal(page.text.includes('\ufffd'), false);
        assert.deepEqual(JSON.parse(JSON.stringify(page)), page);
    }
    assert.deepEqual(JSON.parse(pages.map(page => page.text).join('')), value);
    assert.equal(first.totalBytes, Buffer.byteLength(JSON.stringify(value, null, 2)));
});

void test('range integrity rejects changed results and invalid UTF-8 boundaries; pointers cannot read prototypes', () => {
    const value = {'a/b': {'~name': ['🌱']} };
    const page = jsonTextPage(value, {pointer: '/a~1b/~0name/0'});
    assert.equal(JSON.parse(page.text), '🌱');
    assert.throws(() => jsonTextPage(value, {pointer: '/toString'}), /existing value/u);
    assert.throws(() => jsonTextPage(value, {pointer: '/a~2b'}), /escape/u);
    assert.throws(() => jsonTextPage('🌱', {offset: 2}), /UTF-8/u);
    assert.throws(() => jsonTextPage('changed', {digest: page.digest}), /changed/u);
    assert.throws(() => jsonTextPage(value, {offset: 100_000}), /UTF-8/u);
});
