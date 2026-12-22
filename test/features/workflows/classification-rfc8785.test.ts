import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    canonicalizeRfc8785,
    sha256Rfc8785,
} from '../../../src/features/workflows/classification';

void test('RFC 8785 canonicalization follows the official value and property-order vectors', () => {
    const value = {
        numbers: [Number('333333333.33333329'), 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
        string: '€$\u000f\nA\'B"\\\\\\"/',
        literals: [null, true, false],
    };

    assert.equal(
        canonicalizeRfc8785(value),
        '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],'
        + '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\\\\\"/"}',
    );

    assert.equal(
        canonicalizeRfc8785({
            '\u20ac': 'Euro Sign',
            '\r': 'Carriage Return',
            '\ufb33': 'Hebrew Letter Dalet With Dagesh',
            '1': 'One',
            '\ud83d\ude00': 'Emoji: Grinning Face',
            '\u0080': 'Control',
            '\u00f6': 'Latin Small Letter O With Diaeresis',
        }),
        '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis",'
        + '"€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
});

void test('RFC 8785 preserves Unicode code points without normalization and uses ECMAScript numbers', () => {
    assert.equal(canonicalizeRfc8785(-0), '0');
    assert.equal(canonicalizeRfc8785(1e30), '1e+30');
    assert.equal(canonicalizeRfc8785(1e-7), '1e-7');
    assert.notEqual(canonicalizeRfc8785('\u00e9'), canonicalizeRfc8785('e\u0301'));
    assert.match(sha256Rfc8785({a: 1}), /^sha256:[0-9a-f]{64}$/);
});

void test('RFC 8785 rejects non-I-JSON values and object extensions', () => {
    const sparse = new Array<unknown>(2);
    sparse[1] = 'present';
    const cyclic: {self?: unknown} = {};
    cyclic.self = cyclic;
    const symbolObject: Record<string, unknown> = {visible: true};
    Object.defineProperty(symbolObject, Symbol('secret'), {
        value: 'hidden',
        enumerable: true,
    });
    const extendedArray: unknown[] = [1];
    Object.defineProperty(extendedArray, 'extra', {value: 2, enumerable: true});
    const accessorObject: Record<string, unknown> = {};
    Object.defineProperty(accessorObject, 'value', {get: () => 1, enumerable: true});

    for (const invalid of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        undefined,
        BigInt(1),
        Symbol('value'),
        new Date(),
        Buffer.from('value'),
        sparse,
        cyclic,
        symbolObject,
        extendedArray,
        accessorObject,
        '\ud800',
        '\udc00',
    ]) {
        assert.throws(() => canonicalizeRfc8785(invalid));
    }
});

void test('RFC 8785 enforces configured structural and byte bounds', () => {
    assert.throws(() => canonicalizeRfc8785([[['too deep']]], {maxDepth: 1}));
    assert.throws(() => canonicalizeRfc8785([1, 2], {maxArrayItems: 1}));
    assert.throws(() => canonicalizeRfc8785({a: 1, b: 2}, {maxObjectKeys: 1}));
    assert.throws(() => canonicalizeRfc8785('1234', {maxBytes: 3}));
    assert.throws(() => canonicalizeRfc8785(null, {maxBytes: -1}));
});
