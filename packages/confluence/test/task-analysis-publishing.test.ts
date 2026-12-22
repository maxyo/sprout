import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import type {SproutHostCapabilityRequest} from '@sprout/sdk';
import {isSproutWorkflowFailureError} from '@sprout/sdk';
import {
    PublishableTaskAnalysisPlanSchema,
    PublishTaskAnalysisPageInputSchema,
} from '../src/contracts/schemas';
import {ConfluenceClientService} from '../src/integrations/client';
import type {ConfluenceMutationContext} from '../src/integrations/context';
import {
    ConfluenceDiagramRendererService,
    selfContainedSvg,
} from '../src/integrations/diagram-renderer';
import {ConfluenceTaskAnalysisPublisher} from '../src/integrations/task-analysis-publisher.service';
import {
    diagramFilenames,
    renderTaskAnalysisStorage,
    type DiagramPublication,
} from '../src/rendering/task-analysis-storage';
import {ConfluenceReadToolProvider} from '../src/tools/tool-read-provider';

const SNAPSHOT_PATH = path.join(__dirname, 'fixtures', 'task-analysis-page.storage.xhtml');
const CLASS_DEFS = [
    '  classDef added fill:#e3fcef,stroke:#00875a,stroke-width:2px',
    '  classDef changed fill:#fffae6,stroke:#ff991f,stroke-width:2px',
].join('\n');
const CONTEXT_DIAGRAM = [
    'flowchart LR',
    '  dev["Разработчик"]',
    '  subgraph system["Events platform"]',
    '    events["Сервис событий"]',
    '  end',
    '  rabbit["RabbitMQ"]:::external',
    '  dev --> events',
    '  events -->|AMQP| rabbit',
    '  classDef external fill:#f4f5f7,stroke:#6b778c',
].join('\n');
const PROCESS_DIAGRAM = [
    'flowchart TD',
    '  start(["Событие создано"])',
    '  saved{"Транзакция закоммичена?"}',
    '  publish["Опубликовать"]',
    '  drop(["Отбросить"])',
    '  start --> saved',
    '  saved -->|да| publish',
    '  saved -->|нет| drop',
].join('\n');
const DATA_DIAGRAM = [
    'erDiagram',
    '  ORDER ||--o{ OUTBOX_EVENT : "порождает"',
    '  OUTBOX_EVENT["outbox_event (новая)"] {',
    '    uuid id',
    '    text payload',
    '  }',
].join('\n');
const ROLLOUT_DIAGRAM = [
    'flowchart LR',
    '  subgraph phase1["Фаза 1"]',
    '    wi0["Таблица outbox"]',
    '  end',
    '  subgraph phase2["Фаза 2"]',
    '    wi1["Воркер"]',
    '    wi2["Флаг и переключение"]',
    '  end',
    '  wi0 --> wi1 --> wi2',
].join('\n');
const COMPONENT_DIAGRAM = [
    'flowchart TB',
    '  subgraph repo["group/events"]',
    '    events["Сервис событий"]:::changed',
    '    relay["Outbox relay"]:::added',
    '  end',
    '  events -->|INSERT| relay',
    CLASS_DEFS,
].join('\n');
const SEQUENCE_DIAGRAM = [
    'sequenceDiagram',
    '  autonumber',
    '  participant events as Сервис событий',
    '  participant relay as Outbox relay',
    '  events->>relay: запись в outbox',
    '  relay->>relay: публикация',
].join('\n');
const STATE_DIAGRAM = [
    'stateDiagram-v2',
    '  [*] --> pending',
    '  pending --> published: relay отправил',
    '  pending --> failed: ошибка брокера',
    '  failed --> pending: повтор',
    '  published --> [*]',
].join('\n');
const VALID_FLOW = 'flowchart LR\n  api[API] --> queue[(Queue)]\n  queue --> worker[Worker]';
const BROKEN_SEQUENCE = 'sequenceDiagram\n  alt INVALID\n  a->>b: c';
const BROKEN_COMPONENT = 'flowchart TB\n  subgraph INVALID["Открыт"]\n    a["Без end"]';
const UNCHECKED_SEQUENCE = [
    'sequenceDiagram',
    '  participant events as Сервис событий',
    '  participant consumers as Потребители',
    '  events->>consumers: событие с ключом',
].join('\n');
const ALL_KINDS = ['context', 'component', 'sequence', 'state', 'data', 'flow', 'rollout'] as const;

type HostInput = Readonly<{
    url: string;
    method: string;
    headers: Readonly<Record<string, string>>;
    body?: string;
    timeoutMs: number;
}>;

type StoredPage = {id: string; title: string; body: string; version: number};

function diagram(
    id: string,
    kind: (typeof ALL_KINDS)[number],
    optionIndex: number | null,
    title: string,
    mermaid: string,
    extra: {status?: 'rendered' | 'code_only'; warnings?: string[]} = {},
) {
    return {
        id,
        kind,
        scope: optionIndex === null ? 'overview' as const : 'option' as const,
        optionIndex,
        title,
        purpose: `Чтобы понять: ${title.toLowerCase()}.`,
        mermaid,
        status: extra.status ?? 'rendered' as const,
        warnings: extra.warnings ?? [],
    };
}

function samplePlan() {
    return PublishableTaskAnalysisPlanSchema.parse({
        id: '6f1c2b0e-4d1a-4c3b-9a55-0e7b1f6d2a10',
        revision: 1,
        summary: 'Перевести публикацию событий на outbox.\n\nДубликаты уходят.',
        goal: 'Ни одного потерянного события при рестарте.',
        landscape: {
            system: {name: 'Events platform', description: 'Публикация доменных событий.'},
            actors: [{name: 'Разработчик', description: 'Пишет продюсеров событий.'}],
            externalSystems: [{name: 'RabbitMQ', description: 'Брокер сообщений.'}],
        },
        context: [
            {statement: 'События пишутся после коммита.', citationIndices: [0]},
            {statement: 'Нагрузка — 200 rps.', citationIndices: [1]},
        ],
        citations: [
            {kind: 'confluence', title: 'Design doc', url: 'https://wiki.example.com/pages/1', locator: null},
            {kind: 'repository', title: 'group/events', url: null, locator: 'src/publisher.ts:42'},
        ],
        assumptions: ['Postgres остаётся основной БД.'],
        openQuestions: [
            {text: 'Нужен ли exactly-once для биллинга?', context: 'Влияет на дедупликацию.', blocking: true},
        ],
        decisions: [{question: 'Брокер?', decision: 'RabbitMQ', rationale: 'Уже в эксплуатации.'}],
        options: [
            {
                title: 'Transactional outbox',
                approach: 'Писать события в таблицу outbox в той же транзакции.',
                pros: ['Атомарность'],
                cons: ['Ещё один воркер'],
                effort: 'medium',
                risks: [{
                    description: 'Рост таблицы',
                    likelihood: 'medium',
                    impact: 'medium',
                    mitigation: 'Чистка по TTL',
                }],
                components: [
                    {
                        name: 'events-service',
                        type: 'service',
                        change: 'changed',
                        repository: 'group/events',
                        responsibility: 'Пишет события в outbox.',
                    },
                    {
                        name: 'outbox-relay',
                        type: 'job',
                        change: 'added',
                        repository: 'group/events',
                        responsibility: 'Публикует события из outbox.',
                    },
                ],
                dataChanges: [
                    {entity: 'outbox_event', change: 'added', description: 'Новая таблица outbox.'},
                    {entity: 'order', change: 'changed', description: 'Ссылка на событие.'},
                ],
            },
            {
                title: 'Дедупликация',
                approach: 'Публиковать до коммита и дедуплицировать.',
                pros: ['Без новых таблиц'],
                cons: ['Сложная дедупликация'],
                effort: 'high',
                risks: [],
                components: [
                    {
                        name: 'events-service',
                        type: 'service',
                        change: 'changed',
                        repository: 'group/events',
                        responsibility: 'Публикует до коммита.',
                    },
                    {
                        name: 'consumers',
                        type: 'service',
                        change: 'changed',
                        repository: null,
                        responsibility: 'Дедуплицируют события.',
                    },
                ],
                dataChanges: [],
            },
        ],
        recommendedOptionIndex: 0,
        recommendationRationale: 'Единственный вариант без потерь.',
        workItems: [
            {
                title: 'Таблица outbox',
                description: 'Миграция и запись в транзакции.',
                repository: 'group/events',
                acceptanceCriteria: [
                    {description: 'Событие и запись коммитятся атомарно', verification: 'Интеграционный тест'},
                ],
                requirements: [],
                constraints: ['Без даунтайма'],
                dependsOnIndices: [],
                steps: ['Миграция', 'Запись в репозитории'],
            },
            {
                title: 'Воркер',
                description: 'Читает outbox и публикует.',
                repository: 'group/events',
                acceptanceCriteria: [{description: 'Событие публикуется', verification: null}],
                requirements: [],
                constraints: [],
                dependsOnIndices: [0],
                steps: ['Воркер'],
            },
            {
                title: 'Флаг и переключение',
                description: 'Включить outbox под флагом.',
                repository: 'group/events',
                acceptanceCriteria: [{description: 'Флаг переключает публикацию', verification: null}],
                requirements: [],
                constraints: [],
                dependsOnIndices: [1],
                steps: ['Флаг'],
            },
        ],
        diagrams: [
            diagram('context-overview', 'context', null, 'Контекст системы', CONTEXT_DIAGRAM),
            diagram('flow-overview', 'flow', null, 'Публикация события', PROCESS_DIAGRAM),
            diagram('data-overview', 'data', null, 'Модель outbox', DATA_DIAGRAM),
            diagram('rollout-overview', 'rollout', null, 'Порядок выката', ROLLOUT_DIAGRAM),
            diagram('component-option-0', 'component', 0, 'Компоненты outbox', COMPONENT_DIAGRAM),
            diagram('sequence-option-0', 'sequence', 0, 'Запись и публикация', SEQUENCE_DIAGRAM),
            diagram('state-option-0', 'state', 0, 'Жизненный цикл записи', STATE_DIAGRAM, {
                warnings: ['Состояние failed не имеет выхода в конечное.'],
            }),
            diagram('component-option-1', 'component', 1, 'Компоненты дедупликации', BROKEN_COMPONENT),
            diagram('sequence-option-1', 'sequence', 1, 'Доставка потребителям', UNCHECKED_SEQUENCE, {
                status: 'code_only',
            }),
        ],
        diagramGaps: [
            {
                id: 'state-option-1',
                kind: 'state',
                scope: 'option',
                optionIndex: 1,
                reason: 'Агент не уложился в 3 попытки.',
            },
        ],
    });
}

function publications(plan = samplePlan()): Map<string, DiagramPublication> {
    return new Map(plan.diagrams.map((entry): [string, DiagramPublication] => {
        const files = diagramFilenames(entry.mermaid);
        if (entry.mermaid === BROKEN_COMPONENT) {
            return [entry.id, {
                sourceFilename: files.source,
                imageFilename: null,
                failure: 'Mermaid не разобрался: Syntax error in text',
            }];
        }
        if (entry.status === 'code_only') {
            return [entry.id, {sourceFilename: files.source, imageFilename: null, failure: null}];
        }
        return [entry.id, {sourceFilename: files.source, imageFilename: files.image, failure: null}];
    }));
}

function assertInOrder(body: string, markers: readonly string[]): void {
    let cursor = -1;
    for (const marker of markers) {
        const position = body.indexOf(marker, cursor + 1);
        assert.ok(position > cursor, `"${marker}" must follow position ${cursor}`);
        cursor = position;
    }
}

/**
 * Enough of an XML well-formedness check for storage format: every tag is
 * balanced, CDATA sections and comments are closed, and no raw `<` or bare
 * `&` survives in text.
 */
function assertWellFormed(xhtml: string): void {
    const withoutCdata = xhtml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '');
    assert.equal(withoutCdata.includes('<![CDATA['), false, 'unterminated CDATA');
    const withoutComments = withoutCdata.replace(/<!--[\s\S]*?-->/gu, '');
    const stack: string[] = [];
    const tagPattern = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/gu;
    let cursor = 0;
    for (const match of withoutComments.matchAll(tagPattern)) {
        const text = withoutComments.slice(cursor, match.index);
        assert.equal(/[<>]/u.test(text), false, `raw angle bracket in text: ${text}`);
        assert.equal(/&(?!(?:amp|lt|gt|quot|#39);)/u.test(text), false, `bare ampersand: ${text}`);
        cursor = match.index + match[0].length;
        const [, closing, name, , selfClosing] = match;
        if (selfClosing === '/') continue;
        if (closing === '/') {
            assert.equal(stack.pop(), name, `unbalanced </${name ?? ''}>`);
        } else if (name !== undefined) {
            stack.push(name);
        }
    }
    const tail = withoutComments.slice(cursor);
    assert.equal(/[<>]/u.test(tail), false, `raw angle bracket in tail: ${tail}`);
    assert.deepEqual(stack, []);
}

class FakeConfluence {
    public readonly pages = new Map<string, StoredPage>();
    public readonly attachments = new Map<string, Map<string, string>>();
    public readonly uploads: Array<{pageId: string; filename: string; headers: Record<string, string>}> = [];
    public readonly pageWrites: string[] = [];
    public readonly createdParents: Array<string | null> = [];
    private nextId = 5000;

    public readonly invoke = (request: SproutHostCapabilityRequest): Promise<unknown> => {
        const input = request.input as HostInput;
        return Promise.resolve(this.confluence(input, new URL(input.url)));
    };

    private confluence(input: HostInput, url: URL): unknown {
        const attachmentPath = /^\/wiki\/rest\/api\/content\/(\d+)\/child\/attachment$/u
            .exec(url.pathname);
        if (attachmentPath?.[1] !== undefined) {
            return this.attachment(attachmentPath[1], input, url);
        }
        if (url.pathname === '/wiki/api/v2/spaces') {
            return json(200, {results: [{id: '10', key: 'ENG'}]});
        }
        if (url.pathname === '/wiki/api/v2/pages' && input.method === 'GET') {
            const title = url.searchParams.get('title');
            return json(200, {
                results: [...this.pages.values()]
                    .filter((page) => page.title === title)
                    .map((page) => this.pageJson(page)),
            });
        }
        if (url.pathname === '/wiki/api/v2/pages' && input.method === 'POST') {
            const body = JSON.parse(input.body ?? '{}') as {
                title: string;
                body: {value: string};
                parentId?: string;
            };
            this.createdParents.push(body.parentId ?? null);
            const page = {
                id: String(this.nextId++),
                title: body.title,
                body: body.body.value,
                version: 1,
            };
            this.pages.set(page.id, page);
            this.pageWrites.push(`create:${page.id}`);
            return json(200, this.pageJson(page));
        }
        const pagePath = /^\/wiki\/api\/v2\/pages\/(\d+)$/u.exec(url.pathname);
        const page = pagePath?.[1] === undefined ? undefined : this.pages.get(pagePath[1]);
        if (page === undefined) return json(404, {message: 'not found'});
        if (input.method === 'GET') return json(200, this.pageJson(page));
        if (input.method === 'PUT') {
            const body = JSON.parse(input.body ?? '{}') as {
                title: string;
                body: {value: string};
                version: {number: number};
            };
            if (body.version.number !== page.version + 1) return json(409, {message: 'stale'});
            page.title = body.title;
            page.body = body.body.value;
            page.version = body.version.number;
            this.pageWrites.push(`update:${page.id}:${page.version}`);
            return json(200, this.pageJson(page));
        }
        return json(405, {message: 'unsupported'});
    }

    private attachment(pageId: string, input: HostInput, url: URL): unknown {
        const files = this.attachments.get(pageId) ?? new Map<string, string>();
        this.attachments.set(pageId, files);
        if (input.method === 'GET') {
            const filename = url.searchParams.get('filename');
            return json(200, {
                results: [...files.keys()]
                    .filter((name) => name === filename)
                    .map((name) => ({id: `att-${name}`, title: name})),
            });
        }
        const boundary = /boundary=(\S+)$/u.exec(input.headers['Content-Type'] ?? '')?.[1];
        assert.ok(boundary, 'multipart boundary');
        const part = new RegExp(
            `--${boundary}\\r\\nContent-Disposition: form-data; name="file"; filename="([^"]+)"`
            + `\\r\\nContent-Type: [^\\r]+\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--${boundary}`,
            'u',
        ).exec(input.body ?? '');
        assert.ok(part?.[1] !== undefined && part[2] !== undefined, 'multipart file part');
        files.set(part[1], part[2]);
        this.uploads.push({pageId, filename: part[1], headers: {...input.headers}});
        return json(200, {results: [{id: `att-${part[1]}`, title: part[1]}]});
    }

    private pageJson(page: StoredPage) {
        return {
            id: page.id,
            title: page.title,
            body: {storage: {value: page.body}},
            version: {number: page.version},
            _links: {webui: `/spaces/ENG/pages/${page.id}`},
        };
    }
}

function json(status: number, body: unknown) {
    return {status, headers: {'content-type': 'application/json'}, body: JSON.stringify(body)};
}

function context(
    fake: Pick<FakeConfluence, 'invoke'>,
    options: {idempotencyKey?: string} = {},
): ConfluenceMutationContext {
    const integration = {
        provider: 'confluence',
        config: {
            baseUrl: 'https://example.atlassian.net',
            httpTimeoutMs: 30_000,
        },
        credential: {
            authType: 'pat_basic',
            accessToken: 'user@example.com:api-token',
            refreshToken: null,
            expiresAt: null,
            accountId: 'user@example.com',
            scopes: null,
        },
        connection: {
            ref: 'connection-1',
            packageName: '@sprout/confluence',
            packageVersion: '3.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'config-1',
        },
    } as const;
    return {
        signal: new AbortController().signal,
        host: {invoke: fake.invoke},
        package: {name: '@sprout/confluence', version: '3.0.0', configRevision: 'config-1'},
        integration,
        origin: {
            kind: 'workflow',
            runId: 'run-1',
            stepId: 'publish',
            workflow: {
                name: 'task-analysis',
                catalogSnapshotId: 'catalog-1',
                stepAttemptId: 'attempt-1',
                runStartedAt: null,
            },
        },
        caller: {},
        integrations: new Map([['confluence', {id: 'confluence', invocation: integration}]]),
        packageSnapshot: {
            name: '@sprout/confluence',
            version: '3.0.0',
            artifactDigest: 'artifact-1',
            configRevision: 'config-1',
        },
        action: {
            idempotencyKey: options.idempotencyKey ?? 'publish-key-1',
            actionSetId: 'action-set-1',
            actionId: 'action-1',
            approvalLevel: 'normal',
        },
    } as unknown as ConfluenceMutationContext;
}

function publisher(): ConfluenceTaskAnalysisPublisher {
    return new ConfluenceTaskAnalysisPublisher(
        new ConfluenceClientService(),
        new ConfluenceDiagramRendererService(),
    );
}

function publishInput(
    existingPage: {id: string; version: number} | null = null,
    parentPageId: string | null = '42',
) {
    return PublishTaskAnalysisPageInputSchema.parse({
        plan: samplePlan(),
        title: 'Анализ: outbox',
        spaceKey: 'ENG',
        parentPageId,
        existingPage,
    });
}

void test('task-analysis storage rendering is deterministic and matches the snapshot', () => {
    const plan = samplePlan();
    assert.deepEqual([...new Set(plan.diagrams.map(({kind}) => kind))].sort(), [...ALL_KINDS].sort());
    const body = renderTaskAnalysisStorage(plan, publications());
    assert.equal(renderTaskAnalysisStorage(samplePlan(), publications()), body);
    if (process.env.UPDATE_SNAPSHOTS === '1' || !existsSync(SNAPSHOT_PATH)) {
        mkdirSync(path.dirname(SNAPSHOT_PATH), {recursive: true});
        writeFileSync(SNAPSHOT_PATH, `${body}\n`);
    }
    assert.equal(`${body}\n`, readFileSync(SNAPSHOT_PATH, 'utf8'));
    assertWellFormed(body);
    assert.match(body, /<a href="https:\/\/wiki\.example\.com\/pages\/1">Design doc<\/a>/u);
    assert.match(body, /<ri:attachment ri:filename="task-analysis-[0-9a-f]{20}\.svg" \/>/u);
});

void test('task-analysis storage places each diagram kind in its section', () => {
    const body = renderTaskAnalysisStorage(samplePlan(), publications());
    assertInOrder(body, [
        'ac:name="info"',
        '<h2>Контекст</h2>',
        'Обозначения на схемах',
        '<h3>Контекст системы</h3>',
        '<h2>Бизнес-процесс</h2>',
        '<h3>Публикация события</h3>',
        '<h2>Изменения модели</h2>',
        '<h3>Модель outbox</h3>',
        '<h2>Сравнение вариантов</h2>',
        '<th>Модель данных</th>',
        '<h2>Вариант 1: Transactional outbox',
        '<h3>Структура</h3>',
        '<h4>Компоненты outbox</h4>',
        '<h3>Взаимодействия</h3>',
        '<h4>Запись и публикация</h4>',
        '<h3>Изменения модели</h3>',
        '<h4>Жизненный цикл записи</h4>',
        'ac:name="warning"',
        '<h3>Риски</h3>',
        '<h2>Вариант 2: Дедупликация',
        '<h3>Структура</h3>',
        '<h4>Компоненты дедупликации</h4>',
        '<h3>Взаимодействия</h3>',
        '<h4>Доставка потребителям</h4>',
        '<h3>Изменения модели</h3>',
        'Схема не построена: Агент не уложился в 3 попытки.',
        '<h2>Принятые решения</h2>',
        '<h2>План работ</h2>',
        '<h3>Порядок выката</h3>',
        '<h3>1. Таблица outbox</h3>',
        '<h2>Открытые вопросы</h2>',
        '<h2>Источники</h2>',
    ]);
    assert.equal(body.includes('<h3>Бизнес-логика</h3>'), false);
    assert.match(body, /<td><ul><li>events-service<\/li><li>outbox-relay<\/li><\/ul><\/td><td>2 сущности<\/td>/u);
    assert.match(body, /<td><ul><li>events-service<\/li><li>consumers<\/li><\/ul><\/td><td>—<\/td>/u);
    assert.equal(body.match(/<p><em>Зачем: /gu)?.length, samplePlan().diagrams.length);
    assert.equal(body.match(/Обозначения на схемах/gu)?.length, 1);
    for (const [title, colour] of [['Новое', 'Green'], ['Изменяется', 'Yellow'], ['Удаляется', 'Red'], ['Внешняя система', 'Grey']]) {
        assert.ok(body.includes(`<ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${title}</ac:parameter>`), title);
    }
});

void test('task-analysis storage omits the legend when no diagram is rendered', () => {
    const base = samplePlan();
    const plan = PublishableTaskAnalysisPlanSchema.parse({
        ...base,
        diagrams: base.diagrams.map((diagram) => ({...diagram, status: 'code_only'})),
    });
    assert.equal(renderTaskAnalysisStorage(plan, publications(plan)).includes('Обозначения на схемах'), false);
});

void test('task-analysis storage omits empty diagram sections and the data-model column', () => {
    const base = samplePlan();
    const plan = PublishableTaskAnalysisPlanSchema.parse({
        ...base,
        options: base.options.map((option) => ({...option, dataChanges: []})),
        diagrams: base.diagrams.filter(({kind}) => kind === 'context' || kind === 'component'),
        diagramGaps: [],
    });
    const body = renderTaskAnalysisStorage(plan, publications(plan));
    assertWellFormed(body);
    for (const absent of [
        '<h2>Бизнес-процесс</h2>',
        '<h2>Изменения модели</h2>',
        '<h3>Взаимодействия</h3>',
        '<h3>Изменения модели</h3>',
        '<th>Модель данных</th>',
        'Схема не построена',
        'ac:name="warning"',
    ]) {
        assert.equal(body.includes(absent), false, absent);
    }
    assertInOrder(body, ['<h2>План работ</h2>', '<h3>1. Таблица outbox</h3>']);
});

void test('code_only diagrams and gaps render as notes with source', () => {
    const plan = samplePlan();
    const body = renderTaskAnalysisStorage(plan, publications(plan));
    const option2 = body.slice(body.indexOf('<h2>Вариант 2'), body.indexOf('<h2>Принятые решения</h2>'));
    assert.equal(option2.includes('<ac:image'), false);
    assert.match(option2, /Mermaid не разобрался: Syntax error in text/u);
    assert.match(option2, /Схема не прошла проверку синтаксиса Mermaid или не была проверена рендерером\./u);
    assert.ok(option2.includes(`<![CDATA[${UNCHECKED_SEQUENCE}]]>`));
    assert.equal(option2.match(/ac:name="note"/gu)?.length, 3);
    assert.match(
        option2,
        /<ac:parameter ac:name="title">Схема не построена<\/ac:parameter><ac:rich-text-body><p><strong>[^<]+:<\/strong> Схема не построена: Агент не уложился в 3 попытки\.<\/p>/u,
    );

    const codeOnlyWithImage = new Map(publications(plan));
    const files = diagramFilenames(UNCHECKED_SEQUENCE);
    codeOnlyWithImage.set('sequence-option-1', {
        sourceFilename: files.source,
        imageFilename: files.image,
        failure: null,
    });
    assert.equal(
        renderTaskAnalysisStorage(plan, codeOnlyWithImage).includes(`ri:filename="${files.image}"`),
        false,
    );
});

void test('task-analysis storage escapes hostile plan text into well-formed XHTML', () => {
    const base = samplePlan();
    const plan = {...PublishableTaskAnalysisPlanSchema.parse({
        ...base,
        summary: '<script>alert("x")</script> & co\u0001',
        goal: 'Tom\'s "goal" > 1 < 2',
        citations: [
            {kind: 'other', title: 'ok', url: 'https://example.com/?a=1&b="2"', locator: '<line>'},
            base.citations[1],
        ],
        options: [
            {...base.options[0], title: ']]> </ac:plain-text-body>', approach: 'a & b'},
            base.options[1],
        ],
        diagrams: base.diagrams.map((entry) => entry.id === 'component-option-0'
            ? {
                ...entry,
                title: '"t"',
                purpose: 'Показать <b>границу</b> & "почему"',
                mermaid: 'flowchart LR\n a-->b %% ]]> <x>',
                warnings: ['<img src=x>'],
            }
            : entry),
        diagramGaps: [{...base.diagramGaps[0], reason: '</ac:rich-text-body> & <oops>'}],
        openQuestions: [{text: '\uD800lone surrogate?', context: 'x', blocking: false}],
    })};
    plan.citations = [
        {kind: 'other', title: '<b>evil</b>', url: 'javascript:alert(1)', locator: null},
        ...plan.citations,
    ];
    const body = renderTaskAnalysisStorage(plan, publications(plan));
    assertWellFormed(body);
    assert.equal(body.includes('<script>'), false);
    assert.match(body, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; co</u);
    assert.equal(body.includes('\u0001'), false);
    assert.equal(body.includes('\uD800'), false);
    assert.equal(body.includes('javascript:'), false);
    assert.match(body, /<\/ac:structured-macro> &lt;b&gt;evil&lt;\/b&gt;<\/li>/u);
    assert.match(body, /<code>&lt;line&gt;<\/code>/u);
    assert.match(body, /href="https:\/\/example\.com\/\?a=1&amp;b=%222%22"/u);
    assert.ok(body.includes('<![CDATA[flowchart LR\n a-->b %% ]]]]><![CDATA[> <x>]]>'));
    assert.ok(body.includes(
        '<p><em>Зачем: Показать &lt;b&gt;границу&lt;/b&gt; &amp; &quot;почему&quot;</em></p>',
    ));
    assert.ok(body.includes('<li>&lt;img src=x&gt;</li>'));
    assert.ok(body.includes('Схема не построена: &lt;/ac:rich-text-body&gt; &amp; &lt;oops&gt;'));
});

void test('publishable plan rejects duplicate diagram ids and unresolved option indices', () => {
    const base = samplePlan();
    assert.throws(
        () => PublishableTaskAnalysisPlanSchema.parse({
            ...base,
            diagramGaps: [{...base.diagramGaps[0], id: 'component-option-0', kind: 'component', optionIndex: 0}],
        }),
        /duplicate value \\"component-option-0\\"/u,
    );
    assert.throws(
        () => PublishableTaskAnalysisPlanSchema.parse({
            ...base,
            diagrams: base.diagrams.map((entry) =>
                entry.id === 'sequence-option-1'
                    ? {...entry, id: 'sequence-option-3', optionIndex: 3}
                    : entry),
        }),
        /option index 3 does not resolve to an option/u,
    );
});

void test('mermaid validation renders in process and rejects unsupported or malformed sources', async () => {
    const fake = new FakeConfluence();
    const provider = new ConfluenceReadToolProvider(
        new ConfluenceClientService(),
        new ConfluenceDiagramRendererService(),
    );
    const result = await provider.validateMermaidDiagrams({
        diagrams: [
            {key: 'ok', mermaid: VALID_FLOW, asciiPreview: true},
            {key: 'broken', mermaid: BROKEN_SEQUENCE},
            {key: 'gantt', mermaid: 'gantt\n  title План', asciiPreview: true},
            {key: 'quiet', mermaid: SEQUENCE_DIAGRAM},
        ],
    }, context(fake));
    assert.equal(result.renderer, 'beautiful-mermaid');
    assert.deepEqual(result.results.map(({key, ok, error}) => ({key, ok, error})), [
        {key: 'ok', ok: true, error: null},
        {key: 'broken', ok: false, error: '1 block(s) (alt) are not closed with "end"'},
        {
            key: 'gantt',
            ok: false,
            error: 'unsupported diagram header "gantt"; use flowchart, sequenceDiagram, '
                + 'stateDiagram-v2, erDiagram or classDiagram',
        },
        {key: 'quiet', ok: true, error: null},
    ]);
    const preview = result.results[0]?.asciiPreview ?? '';
    for (const label of ['API', 'Queue', 'Worker']) assert.ok(preview.includes(label), label);
    assert.deepEqual(result.results.slice(1).map(({asciiPreview}) => asciiPreview), [null, null, null]);
    assert.equal(fake.pageWrites.length, 0);

    await assert.rejects(
        provider.validateMermaidDiagrams({
            diagrams: [{key: 'a', mermaid: VALID_FLOW}, {key: 'a', mermaid: VALID_FLOW}],
        }, context(fake)),
        /Duplicate diagram key/u,
    );
});

void test('rendered SVG is self-contained for every catalog dialect', async () => {
    const renderer = new ConfluenceDiagramRendererService();
    for (const source of [
        CONTEXT_DIAGRAM,
        COMPONENT_DIAGRAM,
        SEQUENCE_DIAGRAM,
        STATE_DIAGRAM,
        DATA_DIAGRAM,
        'classDiagram\n  class Outbox {\n    +publish()\n  }\n  Outbox <|-- Relay',
    ]) {
        const rendered = await renderer.renderMermaidSvg(source);
        assert.equal(rendered.ok, true, source);
        if (!rendered.ok) continue;
        assert.match(rendered.svg, /^<svg[\s>]/u);
        assert.doesNotMatch(rendered.svg, /var\(|color-mix|@import|https?:\/\/(?!www\.w3\.org)/u);
    }
    const component = await renderer.renderMermaidSvg(COMPONENT_DIAGRAM);
    assert.ok(component.ok && component.svg.includes('#e3fcef'), 'classDef fill survives');
});

void test('CSS variables resolve through fallbacks and colour mixes', () => {
    const svg = selfContainedSvg([
        '<svg xmlns="http://www.w3.org/2000/svg" style="--bg:#FFFFFF;--fg:#000;background:var(--bg)">',
        '<style>',
        "  @import url('https://fonts.example.com/inter.css');",
        '  svg {',
        '    /* derived */',
        '    --_line: var(--line, color-mix(in srgb, var(--fg) 50%, var(--bg)));',
        '  }',
        '</style>',
        '<line stroke="var(--_line)" fill="var(--accent, #123456)" />',
        '</svg>',
    ].join('\n'));
    assert.equal(svg, [
        '<svg xmlns="http://www.w3.org/2000/svg" style="background:#FFFFFF">',
        '<style>',
        '</style>',
        '<line stroke="#808080" fill="#123456" />',
        '</svg>',
    ].join('\n'));
    assert.throws(() => selfContainedSvg('<svg><line stroke="var(--missing)" /></svg>'), /--missing/u);
    assert.throws(() => selfContainedSvg('<html></html>'), /not SVG/u);
});

void test('publishing creates the page once and uploads content-addressed attachments once', async () => {
    const fake = new FakeConfluence();
    const service = publisher();
    const plan = samplePlan();
    const result = await service.publish(publishInput(), context(fake));
    const [pageId] = [...fake.pages.keys()];
    assert.ok(pageId);
    assert.equal(result.pageId, pageId);
    assert.equal(result.version, 1);
    assert.equal(result.url, `https://example.atlassian.net/wiki/spaces/ENG/pages/${pageId}`);
    assert.deepEqual(result.warnings, [
        'Diagram "Компоненты дедупликации" (component-option-1) was published as Mermaid source only '
        + '(syntax): 1 subgraph block(s) are not closed',
        'Diagram "Доставка потребителям" (sequence-option-1) was published as Mermaid source only: '
        + 'it did not pass syntax validation during generation.',
        'Diagram state-option-1 was not generated: Агент не уложился в 3 попытки.',
    ]);

    const expected = plan.diagrams.flatMap((entry) => {
        const files = diagramFilenames(entry.mermaid);
        return entry.status === 'code_only' || entry.mermaid === BROKEN_COMPONENT
            ? [files.source]
            : [files.source, files.image];
    });
    assert.deepEqual(fake.uploads.map(({filename}) => filename).sort(), [...expected].sort());
    for (const upload of fake.uploads) {
        assert.equal(upload.headers['X-Atlassian-Token'], 'no-check');
        assert.match(upload.headers['Content-Type'] ?? '', /^multipart\/form-data; boundary=sprout-/u);
        assert.match(upload.filename, /^task-analysis-[0-9a-f]{20}\.(?:mmd|svg)$/u);
    }
    const broken = diagramFilenames(BROKEN_COMPONENT);
    const component = diagramFilenames(COMPONENT_DIAGRAM);
    assert.equal(fake.attachments.get(pageId)?.get(broken.source), BROKEN_COMPONENT);
    const image = fake.attachments.get(pageId)?.get(component.image) ?? '';
    assert.match(image, /^<svg[\s>]/u);
    assert.doesNotMatch(image, /var\(|@import/u);
    const page = fake.pages.get(pageId);
    assert.ok(page);
    assertWellFormed(page.body);
    assert.ok(page.body.includes(`ri:filename="${component.image}"`));
    assert.equal(page.body.includes(`ri:filename="${broken.image}"`), false);
    assert.match(page.body, /<!-- sprout:task-analysis=[0-9a-f]{64} -->/u);

    const replay = await service.publish(publishInput(), context(fake));
    assert.deepEqual(replay, result);
    assert.equal(fake.pages.size, 1);
    assert.equal(fake.uploads.length, expected.length);
    assert.deepEqual(fake.pageWrites, [`create:${pageId}`]);
});

void test('publishing under a Confluence Cloud folder passes the folder id as the V2 parentId', async () => {
    const fake = new FakeConfluence();
    await publisher().publish(publishInput(null, '1234567890'), context(fake));
    await publisher().publish(publishInput(null, null), context(fake, {idempotencyKey: 'publish-key-2'}));
    assert.deepEqual(fake.createdParents, ['1234567890', null]);
});

void test('publication keys are diagram ids accepted by validate_mermaid_diagrams', async () => {
    const plan = samplePlan();
    const provider = new ConfluenceReadToolProvider(
        new ConfluenceClientService(),
        new ConfluenceDiagramRendererService(),
    );
    const result = await provider.validateMermaidDiagrams({
        diagrams: plan.diagrams.map(({id, mermaid}) => ({key: id, mermaid})),
    }, context(new FakeConfluence()));
    assert.deepEqual(result.results.map(({key}) => key), plan.diagrams.map(({id}) => id));
    assert.deepEqual([...publications(plan).keys()], plan.diagrams.map(({id}) => id));
});

void test('publishing an existing page writes version + 1 once and rejects a stale version', async () => {
    const fake = new FakeConfluence();
    const service = publisher();
    const created = await service.publish(publishInput(), context(fake));
    const uploadsAfterCreate = fake.uploads.length;

    const revisedSequence = `${SEQUENCE_DIAGRAM}\n  relay-->>events: подтверждение`;
    const revised = PublishTaskAnalysisPageInputSchema.parse({
        ...publishInput({id: created.pageId, version: created.version}),
        plan: {
            ...samplePlan(),
            summary: 'Пересмотренный план.',
            diagrams: samplePlan().diagrams.map((entry) => entry.id === 'sequence-option-0'
                ? {...entry, mermaid: revisedSequence}
                : entry),
        },
    });
    const updated = await service.publish(revised, context(fake, {idempotencyKey: 'publish-key-2'}));
    assert.equal(updated.pageId, created.pageId);
    assert.equal(updated.version, 2);
    assert.equal(fake.pages.get(created.pageId)?.version, 2);
    assert.deepEqual(
        fake.uploads.slice(uploadsAfterCreate).map(({filename}) => filename).sort(),
        [diagramFilenames(revisedSequence).image, diagramFilenames(revisedSequence).source].sort(),
    );
    assert.match(fake.pages.get(created.pageId)?.body ?? '', /Пересмотренный план\./u);

    const replay = await service.publish(revised, context(fake, {idempotencyKey: 'publish-key-2'}));
    assert.deepEqual(replay, updated);
    assert.deepEqual(fake.pageWrites, [`create:${created.pageId}`, `update:${created.pageId}:2`]);

    await assert.rejects(
        service.publish(
            PublishTaskAnalysisPageInputSchema.parse({
                ...revised,
                plan: {...revised.plan, summary: 'Третья версия.'},
            }),
            context(fake, {idempotencyKey: 'publish-key-3'}),
        ),
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), true);
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.equal(error.workflowFailure.code, 'confluence.page_version_conflict');
            assert.equal(error.workflowFailure.sideEffectState, 'none');
            return true;
        },
    );
    assert.equal(fake.pages.get(created.pageId)?.version, 2);
});

void test('inline comments carry the page text they are anchored to', async () => {
    const requests: string[] = [];
    const invoke = (request: SproutHostCapabilityRequest): Promise<unknown> => {
        const input = request.input as HostInput;
        requests.push(new URL(input.url).pathname);
        return Promise.resolve(json(200, {
            results: [
                {
                    id: '71',
                    status: 'current',
                    resolutionStatus: 'open',
                    body: {storage: {value: '<p>Тут лучше Kafka</p>'}},
                    properties: {inlineOriginalSelection: ' RabbitMQ как шина событий '},
                },
                {id: '72', status: 'current', body: {storage: {value: '<p>Без якоря</p>'}}, properties: {}},
            ],
        }));
    };
    const provider = new ConfluenceReadToolProvider(
        new ConfluenceClientService(),
        new ConfluenceDiagramRendererService(),
    );
    const result = await provider.getPageInlineComments({pageId: '5000'}, context({invoke}));
    assert.deepEqual(requests, ['/wiki/api/v2/pages/5000/inline-comments']);
    assert.deepEqual(result.comments.map(({id, anchorText, resolved}) => ({id, anchorText, resolved})), [
        {id: '71', anchorText: 'RabbitMQ как шина событий', resolved: false},
        {id: '72', anchorText: null, resolved: null},
    ]);
});
