import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph, defineNode, searchable} from '@nicia-ai/typegraph/core';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {z} from 'zod';
import {
    expandMemoryQuery,
    expandMemoryToken,
    quoteFts5Literal,
    tokenizeMemoryQuery,
} from '../../../../src/features/memory/retrieval/memory-query-expansion';

void test('every emitted literal is quoted and inner quotes are doubled', () => {
    assert.equal(quoteFts5Literal('plain'), '"plain"');
    assert.equal(quoteFts5Literal('say "hi"'), '"say ""hi"""');
});

void test('tokenization splits on everything that is not a letter, digit or underscore', () => {
    // This is what turns `agent-system` from `no such column: system` into two
    // ordinary terms.
    assert.deepEqual(tokenizeMemoryQuery('agent-system'), ['agent', 'system']);
    assert.deepEqual(tokenizeMemoryQuery('C++ / C#'), ['c', 'c']);
    assert.deepEqual(tokenizeMemoryQuery('  ...  '), []);
    assert.deepEqual(tokenizeMemoryQuery('*'), []);
    assert.deepEqual(tokenizeMemoryQuery('"'), []);
    assert.deepEqual(tokenizeMemoryQuery('SQLITE_BUSY'), ['sqlite_busy']);
});

void test('Latin tokens stay exact and Cyrillic tokens gain a length-based prefix', () => {
    // porter already stems Latin, so a prefix on top only adds false positives.
    assert.deepEqual(expandMemoryToken('caching'), ['"caching"']);
    // Short Cyrillic words stay exact: `база` must not swallow `базар`.
    assert.deepEqual(expandMemoryToken('база'), ['"база"']);
    assert.deepEqual(expandMemoryToken('кэша'), ['"кэша"']);
    // 5-6 characters lose one, 7 and up lose two.
    assert.deepEqual(expandMemoryToken('деплой'), ['"депло"*']);
    assert.deepEqual(expandMemoryToken('кэшировании'), ['"кэширован"*']);
});

void test('a token with ё also yields the е variant, never the reverse', () => {
    // `porter unicode61 remove_diacritics 2` does not fold ё to е, so `учёт`
    // and `учет` are two different terms in the index.
    assert.deepEqual(expandMemoryToken('учёт'), ['"учёт"', '"учет"']);
    assert.deepEqual(expandMemoryToken('учет'), ['"учет"']);
});

void test('stopwords are dropped unless they are all the query has', () => {
    assert.deepEqual(expandMemoryQuery('как деплоить кэш').tokens, ['деплоить', 'кэш']);
    assert.deepEqual(expandMemoryQuery('the and of').tokens, ['the', 'and', 'of']);
});

void test('a query with no tokens yields no expression at all', () => {
    for (const query of ['', '   ', '...', '*', '"', '-']) {
        const expansion = expandMemoryQuery(query);
        assert.deepEqual(expansion.tokens, []);
        assert.equal(expansion.strict, null, query);
        assert.equal(expansion.loose, null, query);
    }
});

void test('strict is the phrase or the conjunction, loose is the disjunction', () => {
    const expansion = expandMemoryQuery('деплой кэша');
    assert.equal(expansion.strict, '("деплой кэша") OR ("депло"* AND "кэша")');
    assert.equal(expansion.loose, '("депло"*) OR ("кэша")');
});

void test('a single-term query does not emit a redundant loose pass', () => {
    const expansion = expandMemoryQuery('sqlite');
    assert.equal(expansion.strict, '("sqlite")');
    assert.equal(expansion.loose, null);
});

const NoteNode = defineNode('Note', {
    schema: z.object({title: searchable(), body: searchable()}),
    description: 'A note.',
});

const CORPUS: readonly (readonly [string, string])[] = Object.freeze([
    ['Кэширование артефактов', 'Мы кэшируем артефакты сборки в общем томе, чтобы деплой был быстрее.'],
    ['Учёт рабочего времени', 'Учёт ведётся в таблице, отчёт формируется раз в неделю.'],
    ['Deploy pipeline', 'The agent-system deploy pipeline caches npm artifacts between runs.'],
    ['База данных', 'База данных SQLite открывается в режиме WAL.'],
    ['Развёртывание сервиса', 'Развёртывание выполняется скриптом deploy.sh на удалённом хосте.'],
    ['Регламент учета расходов', 'Учет расходов ведется бухгалтерией без буквы ё в тексте.'],
]);

/**
 * Realistic queries, including the ones measured to break `raw` outright:
 * `agent-system` (`no such column: system`), `*` (`unknown special query`),
 * `"` (`unterminated string`) and the empty query (`fts5: syntax error`).
 */
const QUERIES: readonly string[] = Object.freeze([
    'кэшировании', 'кэширование', 'кэшировать', 'деплой кэша', 'кэш артефактов',
    'учет времени', 'учёт времени', 'отчёт', 'развертывание сервиса', 'развёртывание',
    'база данных sqlite', 'базар', 'agent-system', 'agent-system deploy',
    'caching artifacts', 'the and of', 'SQLITE_BUSY', 'C++ / C#', '1234',
    'тест — тире', 'NEAR(x y)', 'a AND b OR NOT c', 'foo* bar', '*', '"', '',
    '   ', '...', '-', 'как мне задеплоить кэш в общем томе',
]);

async function withCorpus<T>(
    run: (search: (expression: string) => Promise<readonly string[]>) => Promise<T>,
): Promise<T> {
    const graph = defineGraph({
        id: 'sprout_memory_expansion_test',
        nodes: {Note: {type: NoteNode}},
        edges: {},
    });
    const database = new Database(':memory:');
    try {
        const [store] = await createStoreWithSchema(graph, createSqliteBackend(drizzle(database)));
        for (const [title, body] of CORPUS) await store.nodes.Note.create({title, body});
        return await run(async (expression: string) => {
            const hits = await store.search.fulltext('Note', {
                query: expression,
                limit: 10,
                mode: 'raw',
            });
            return hits.map((hit) => hit.node.title);
        });
    } finally {
        database.close();
    }
}

/**
 * The real guard on `mode: 'raw'`. Unit assertions on the emitted string only
 * prove the string is what this module meant to emit; only FTS5 can say
 * whether it is a legal expression, and a raw `SqliteError` reaching a caller
 * is the failure this whole module exists to make impossible.
 */
void test('no expansion of a realistic query is rejected by FTS5', async () => {
    await withCorpus(async (search) => {
        for (const query of QUERIES) {
            const expansion = expandMemoryQuery(query);
            for (const expression of [expansion.strict, expansion.loose]) {
                if (expression === null) continue;
                await assert.doesNotReject(
                    () => search(expression),
                    `FTS5 rejected the expansion of ${JSON.stringify(query)}: ${expression}`,
                );
            }
        }
    });
});

void test('Russian inflections that websearch misses are recalled through the expansion', async () => {
    await withCorpus(async (search) => {
        // Measured before this batch: `websearch` for `кэшировании` over this
        // corpus returns nothing, because porter does not stem Cyrillic and
        // the document says `кэшируем`.
        const inflected = expandMemoryQuery('кэшировании');
        assert.ok(inflected.strict !== null);
        assert.deepEqual(await search(inflected.strict), ['Кэширование артефактов']);

        const infinitive = expandMemoryQuery('кэшировать');
        assert.ok(infinitive.strict !== null);
        assert.deepEqual(await search(infinitive.strict), ['Кэширование артефактов']);

        // Prefix expansion also carries inflection across a compound query.
        const deployment = expandMemoryQuery('развёртывания сервиса');
        assert.ok(deployment.strict !== null);
        assert.deepEqual(await search(deployment.strict), ['Развёртывание сервиса']);
    });
});

void test('the ё variant folds a query onto an е document, and only that way', async () => {
    await withCorpus(async (search) => {
        // A query written with ё also searches the е spelling, so it reaches
        // both the document that keeps the letter and the one that omits it.
        const withYo = expandMemoryQuery('учёта');
        assert.ok(withYo.strict !== null);
        assert.deepEqual(
            [...await search(withYo.strict)].sort(),
            ['Регламент учета расходов', 'Учёт рабочего времени'],
        );

        // The reverse does not hold, and this test records that rather than
        // hiding it: `porter unicode61 remove_diacritics 2` does not fold ё to
        // е, the tokenizer is fixed when the FTS5 table is created, and
        // folding е to ё in a query would invent words. A query spelled
        // without ё cannot reach a document spelled with it. This is the
        // permanent hole in the lexical leg; the vector leg is what closes it.
        const withoutYo = expandMemoryQuery('учета');
        assert.ok(withoutYo.strict !== null);
        assert.deepEqual(await search(withoutYo.strict), ['Регламент учета расходов']);
        assert.ok(!(await search(withoutYo.strict)).includes('Учёт рабочего времени'));
    });
});

void test('a multi-word query the strict pass misses is still found by the loose pass', async () => {
    await withCorpus(async (search) => {
        const expansion = expandMemoryQuery('деплой кэша');
        assert.ok(expansion.strict !== null && expansion.loose !== null);
        assert.deepEqual(await search(expansion.strict), []);
        assert.deepEqual(await search(expansion.loose), ['Кэширование артефактов']);
    });
});

void test('a hyphenated identifier reaches the index as ordinary terms', async () => {
    await withCorpus(async (search) => {
        const expansion = expandMemoryQuery('agent-system');
        assert.ok(expansion.strict !== null);
        assert.deepEqual(await search(expansion.strict), ['Deploy pipeline']);
    });
});
