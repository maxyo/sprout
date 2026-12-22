import assert from 'node:assert/strict';
import test from 'node:test';
import {
    escapeHtml,
    paginateRecords,
    renderHtmlDocument,
    renderTable,
} from '../src/report-scaffold';

test('escapeHtml neutralises markup and quotes', () => {
    assert.equal(
        escapeHtml('<script>alert("x") & \'y\'</script>'),
        '&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;',
    );
});

test('renderHtmlDocument escapes the title and embeds extra style', () => {
    const html = renderHtmlDocument({
        title: 'Run <1>',
        style: '.custom{color:red}',
        body: '<p>ok</p>',
    });
    assert.match(html, /<title>Run &lt;1&gt;<\/title>/u);
    assert.match(html, /\.custom\{color:red\}/u);
    assert.match(html, /prefers-color-scheme: dark/u);
    assert.match(html, /<p>ok<\/p>/u);
});

test('renderTable escapes cells and keeps wide content scrollable', () => {
    const html = renderTable({
        columns: ['case', 'status'],
        rows: [['<11>', 'passed']],
    });
    assert.match(html, /class="table-wrap"/u);
    assert.match(html, /<th>case<\/th><th>status<\/th>/u);
    assert.match(html, /<td>&lt;11&gt;<\/td>/u);
});

test('renderTable renders an empty body without rows', () => {
    const html = renderTable({columns: ['case'], rows: []});
    assert.match(html, /<tbody><\/tbody>/u);
});

test('paginateRecords splits exactly at perPage boundaries', () => {
    assert.deepEqual(paginateRecords([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
    assert.deepEqual(paginateRecords([1, 2], 2), [[1, 2]]);
    assert.deepEqual(paginateRecords([1, 2, 3], 2), [[1, 2], [3]]);
    assert.deepEqual(paginateRecords([], 2), []);
});

test('paginateRecords rejects a non-positive page size', () => {
    assert.throws(() => paginateRecords([1], 0), /positive integer/u);
    assert.throws(() => paginateRecords([1], 1.5), /positive integer/u);
});
