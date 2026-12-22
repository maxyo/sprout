import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity, MEMORY_EMBEDDING_FIELD} from '@sprout/sdk';
import {z} from 'zod';
import type {EmbeddingProvider} from '../../../../src/features/memory/embedding/embedding-provider';
import {context, createHarness} from '../memory-harness';

type LexicalBaseline = Readonly<{
    id: string;
    query: string;
    document: string;
    found: boolean;
}>;

const LEXICAL_BASELINE: readonly LexicalBaseline[] = Object.freeze([
    {id: 'ru-01', query: 'схеме данных', document: 'Схемы данных проходят проверку.', found: true},
    {id: 'ru-02', query: 'правила релиза', document: 'Правила релизы описывают отдельно.', found: true},
    {id: 'ru-03', query: 'проверками конфигурации', document: 'Проверка конфигурации обязательна.', found: true},
    {id: 'ru-04', query: 'ошибки в сборках', document: 'Ошибки в сборками анализирует дежурный.', found: true},
    {id: 'ru-05', query: 'приоритеты в задачах', document: 'Приоритеты задачами задаёт владелец.', found: true},
    {id: 'ru-06', query: 'работа с серверами', document: 'Работа на серверах требует доступа.', found: true},
    {id: 'ru-07', query: 'всё процессы', document: 'Все процессы описаны в регламенте.', found: true},
    {id: 'ru-08', query: 'все готово', document: 'Всё готово к запуску.', found: true},
    {id: 'ru-09', query: 'как проверить схемы', document: 'Схемы данных нужно проверить заранее.', found: true},
    {id: 'ru-10', query: 'как и где', document: 'Как и где запускается задача.', found: true},
    {id: 'ru-11', query: 'как оркестратор', document: 'Исполнитель запускает локальную задачу.', found: false},
    {id: 'ru-12', query: 'kafka топиках', document: 'Kafka топиками управляет платформа.', found: true},
    {id: 'ru-13', query: 'CI пайплайны', document: 'CI пайплайнами владеет команда релизов.', found: true},
    {id: 'ru-14', query: 'gitlab раннеры', document: 'GitLab раннерами управляет инфраструктура.', found: true},
    {id: 'ru-15', query: 'база', document: 'Базар открыт по выходным.', found: false},
    {id: 'ru-16', query: 'кэш', document: 'Очистка кэша выполняется ночью.', found: false},
    {id: 'ru-17', query: 'S3-бакетах', document: 'S3 бакеты разделены по окружениям.', found: true},
    {id: 'ru-18', query: 'deploying сервис', document: 'Deployed сервисы проверяются автоматически.', found: true},
]);

void test('Russian lexical retrieval preserves the measured query-document baseline', async () => {
    const harness = await createHarness();
    const caller = context({teamId: 'T1', userId: 'U1'});
    try {
        const ids = new Map<string, string>();
        for (const pair of LEXICAL_BASELINE) {
            const saved = await harness.seed.save({
                entity: 'Note',
                data: {title: pair.id, body: pair.document, tags: []},
            }, caller);
            ids.set(pair.id, saved.id);
        }

        for (const pair of LEXICAL_BASELINE) {
            const targetId = ids.get(pair.id);
            assert.ok(targetId);
            const hits = await harness.memory.search({query: pair.query}, caller);
            assert.equal(
                hits.some(({id}) => id === targetId),
                pair.found,
                `${pair.id}: ${pair.query} ↔ ${pair.document}`,
            );
        }
    } finally {
        harness.close();
    }
});

const VECTOR_RUSSIAN_NOTE = defineEntity({
    id: 'sprout://entities/test-vector-russian-note',
    name: 'VectorRussianNote',
    description: 'A Russian retrieval baseline entry with a deterministic vector slot.',
    schema: z.object({title: z.string(), body: z.string()}).strict(),
    searchable: ['title', 'body'],
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: 4}],
});

function semanticVector(text: string): readonly number[] {
    const normalized = text.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е');
    if (/(?:почин|ремонт|очеред|брокер)/u.test(normalized)) return [1, 0, 0, 0];
    if (/(?:емкост|архив|хранилищ|заполн)/u.test(normalized)) return [0, 1, 0, 0];
    return [0, 0, 1, 0];
}

const VECTOR_PROVIDER: EmbeddingProvider = {
    model: 'russian-baseline',
    dimensions: 4,
    embed: (texts) => Promise.resolve(texts.map(semanticVector)),
};

const VECTOR_ONLY_BASELINE = Object.freeze([
    {
        id: 'ru-19',
        query: 'ремонт брокера',
        document: 'Починка очереди завершилась после перезапуска.',
    },
    {
        id: 'ru-20',
        query: 'размер хранилища',
        document: 'Архив почти заполнен после ночной загрузки.',
    },
]);

void test('Russian semantic pairs remain found only when the vector leg is enabled', async () => {
    const caller = context({teamId: 'T1', userId: 'U1'});
    for (const pair of VECTOR_ONLY_BASELINE) {
        const lexical = await createHarness(undefined, {entities: [VECTOR_RUSSIAN_NOTE]});
        try {
            const saved = await lexical.memory.remember({
                candidates: [{
                    ref: pair.id,
                    entity: 'VectorRussianNote',
                    data: {title: pair.id, body: pair.document},
                    relations: [],
                }],
            }, caller);
            const hits = await lexical.memory.recall({query: pair.query}, caller);
            assert.equal(
                hits.hits.some(({id}) => id === saved.entries[0]?.id),
                false,
                `${pair.id} unexpectedly matched lexically`,
            );
        } finally {
            lexical.close();
        }

        const hybrid = await createHarness(undefined, {
            entities: [VECTOR_RUSSIAN_NOTE],
            embeddingProvider: VECTOR_PROVIDER,
        });
        try {
            const saved = await hybrid.memory.remember({
                candidates: [{
                    ref: pair.id,
                    entity: 'VectorRussianNote',
                    data: {title: pair.id, body: pair.document},
                    relations: [],
                }],
            }, caller);
            const hits = await hybrid.memory.recall({query: pair.query}, caller);
            assert.equal(
                hits.hits.some(({id}) => id === saved.entries[0]?.id),
                true,
                `${pair.id} was not recovered by the vector leg`,
            );
        } finally {
            hybrid.close();
        }
    }
});
