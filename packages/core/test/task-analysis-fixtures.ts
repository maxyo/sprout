import type {
    TaskAnalysisDiagramDraft,
    TaskAnalysisDiagramKind,
    TaskAnalysisDiagramProposal,
    TaskAnalysisPlanDraft,
} from '../src/contracts';

export type DraftOption = TaskAnalysisPlanDraft['options'][number];
export type DraftWorkItem = TaskAnalysisPlanDraft['workItems'][number];

export function analysisOption(title: string, overrides: Partial<DraftOption> = {}): DraftOption {
    return {
        title,
        approach: `Implement the change via ${title}.`,
        pros: ['Small surface'],
        cons: ['Needs a migration'],
        effort: 'medium',
        risks: [{
            description: 'Stale cache entries survive the rollout.',
            likelihood: 'low',
            impact: 'medium',
            mitigation: 'Version cache keys.',
        }],
        components: [
            {
                name: 'billing-service',
                type: 'service',
                change: 'changed',
                repository: 'group/billing',
                responsibility: 'Creates invoices from webhooks.',
            },
            {
                name: 'invoices-db',
                type: 'datastore',
                change: 'unchanged',
                repository: null,
                responsibility: 'Stores invoices.',
            },
        ],
        dataChanges: [],
        ...overrides,
    };
}

export function analysisWorkItem(title: string, dependsOnIndices: number[]): DraftWorkItem {
    return {
        title,
        description: `Do ${title}.`,
        repository: 'group/billing',
        acceptanceCriteria: [
            {description: 'Invoices are idempotent.', verification: 'Replay the webhook twice.'},
            {description: 'Metrics are exported.', verification: null},
        ],
        requirements: ['Keep the public API stable.'],
        constraints: ['No new runtime dependencies.'],
        dependsOnIndices,
        steps: ['Add the table', 'Wire the handler'],
    };
}

export function analysisDraft(overrides: Partial<TaskAnalysisPlanDraft> = {}): TaskAnalysisPlanDraft {
    return {
        summary: 'Make invoice creation idempotent.',
        goal: 'Duplicate webhooks never create duplicate invoices.',
        landscape: {
            system: {name: 'Billing', description: 'Invoicing platform.'},
            actors: [{name: 'Accountant', description: 'Reviews invoices.'}],
            externalSystems: [{name: 'Payment gateway', description: 'Sends payment webhooks.'}],
        },
        context: [{statement: 'The handler inserts without a unique key.', citationIndices: [0, 1]}],
        citations: [
            {kind: 'repository', title: 'src/invoices/handler.ts', url: null, locator: 'src/invoices/handler.ts:42'},
            {kind: 'jira', title: 'BILL-12 Duplicate invoices', url: 'https://jira.example.com/browse/BILL-12', locator: null},
            {kind: 'confluence', title: 'Billing design', url: 'http://wiki.internal/pages/1', locator: 'Webhooks'},
        ],
        assumptions: ['Webhook ids are globally unique.'],
        openQuestions: [{text: 'Do we backfill?', context: 'Old duplicates exist.', blocking: false}],
        decisions: [{question: 'Scope?', decision: 'Only new invoices.', rationale: 'Backfill is a separate task.'}],
        options: [analysisOption('Unique index'), analysisOption('Dedup table')],
        recommendedOptionIndex: 0,
        recommendationRationale: 'Smallest change with database-enforced guarantees.',
        workItems: [analysisWorkItem('Add unique index', []), analysisWorkItem('Use upsert', [0])],
        ...overrides,
    };
}

export function richAnalysisDraft(): TaskAnalysisPlanDraft {
    const base = analysisOption('Unique index');
    return analysisDraft({
        options: [
            analysisOption('Unique index', {
                components: [
                    ...base.components,
                    {
                        name: 'dedup-worker',
                        type: 'job',
                        change: 'added',
                        repository: 'group/billing',
                        responsibility: 'Deduplicates webhook events.',
                    },
                ],
                dataChanges: [
                    {entity: 'Invoice', change: 'changed', description: 'Gains a unique external id.'},
                    {entity: 'WebhookEvent', change: 'added', description: 'Stores processed event ids.'},
                ],
            }),
            analysisOption('Dedup table'),
        ],
        workItems: [
            analysisWorkItem('Add unique index', []),
            analysisWorkItem('Use upsert', [0]),
            analysisWorkItem('Enable', [1]),
            analysisWorkItem('Backfill', [0]),
        ],
    });
}

export function maximalDraft(): TaskAnalysisPlanDraft {
    const base = analysisOption('Max');
    const components = Array.from({length: 24}, (_, index) => ({
        ...base.components[0],
        name: `svc-${index}`,
        change: index % 2 === 0 ? 'added' as const : 'changed' as const,
    }));
    const dataChanges = Array.from({length: 16}, (_, index) => ({
        entity: `Entity${index}`,
        change: 'added' as const,
        description: `Entity ${index}.`,
    }));
    return analysisDraft({
        landscape: {
            system: {name: 'Billing', description: 'Invoicing platform.'},
            actors: Array.from({length: 8}, (_, index) => ({name: `Actor ${index}`, description: 'Uses billing.'})),
            externalSystems: Array.from({length: 12}, (_, index) => ({name: `External ${index}`, description: 'Neighbour.'})),
        },
        options: [
            analysisOption('Max A', {components, dataChanges}),
            analysisOption('Max B', {components, dataChanges}),
        ],
        workItems: Array.from({length: 32}, (_, index) => analysisWorkItem(`Work ${index}`, index === 0 ? [] : [index - 1])),
    });
}

export interface DiagramFixture {
    readonly mermaid: string;
    readonly elements: TaskAnalysisDiagramDraft['elements'];
}

const CLASS_DEFS = [
    '  classDef added fill:#e3fcef,stroke:#00875a,stroke-width:2px',
    '  classDef changed fill:#fffae6,stroke:#ff991f,stroke-width:2px',
    '  classDef removed fill:#ffebe6,stroke:#de350b,stroke-dasharray:5 5',
    '  classDef external fill:#f4f5f7,stroke:#6b778c',
];

export const GOOD_DIAGRAMS: Readonly<Record<TaskAnalysisDiagramKind, DiagramFixture>> = {
    context: {
        mermaid: [
            'flowchart LR',
            '  accountant["Бухгалтер"]',
            '  gateway["Платёжный шлюз"]:::external',
            '  subgraph boundary["Граница системы"]',
            '    billing["Биллинг"]',
            '  end',
            '  accountant -->|"Проверяет счета"| billing',
            '  gateway -->|"Вебхуки оплаты"| billing',
            ...CLASS_DEFS,
        ].join('\n'),
        elements: [
            {id: 'accountant', label: 'Бухгалтер', ref: 'actor:Accountant', change: null},
            {id: 'gateway', label: 'Платёжный шлюз', ref: 'external:Payment gateway', change: null},
            {id: 'billing', label: 'Биллинг', ref: 'system:Billing', change: null},
        ],
    },
    component: {
        mermaid: [
            'flowchart LR',
            '  subgraph billing_repo["group/billing"]',
            '    billing_service["billing-service"]',
            '    dedup_worker["dedup-worker"]',
            '  end',
            '  invoices_db[("invoices-db")]',
            '  gateway["Платёжный шлюз"]:::external',
            '  gateway -->|"вебхук"| billing_service',
            '  billing_service -- "событие" --> dedup_worker',
            '  dedup_worker -->|"upsert"| invoices_db',
            '  class billing_service changed',
            '  class dedup_worker added',
            ...CLASS_DEFS,
        ].join('\n'),
        elements: [
            {id: 'billing_service', label: 'billing-service', ref: 'component:billing-service', change: 'changed'},
            {id: 'dedup_worker', label: 'dedup-worker', ref: 'component:dedup-worker', change: 'added'},
            {id: 'invoices_db', label: 'invoices-db', ref: 'component:invoices-db', change: 'unchanged'},
            {id: 'gateway', label: 'Платёжный шлюз', ref: 'external:Payment gateway', change: null},
        ],
    },
    sequence: {
        mermaid: [
            'sequenceDiagram',
            '  autonumber',
            '  participant gateway as Платёжный шлюз',
            '  participant billing as billing-service',
            '  participant worker as dedup-worker',
            '  gateway->>billing: POST /webhook {eventId}',
            '  billing->>+worker: enqueue(eventId)',
            '  alt дубликат',
            '    worker-->>billing: skipped',
            '  else новый',
            '    worker-->>-billing: created',
            '  end',
        ].join('\n'),
        elements: [
            {id: 'gateway', label: 'Платёжный шлюз', ref: 'external:Payment gateway', change: null},
            {id: 'billing', label: 'billing-service', ref: 'component:billing-service', change: 'changed'},
            {id: 'worker', label: 'dedup-worker', ref: 'component:dedup-worker', change: 'added'},
        ],
    },
    state: {
        mermaid: [
            'stateDiagram-v2',
            '  state "Получен" as received',
            '  state "Обработан" as processed',
            '  state "Отклонён" as rejected',
            '  [*] --> received',
            '  received --> processed : вебхук обработан',
            '  received --> rejected : дубликат',
            '  processed --> [*]',
            '  rejected --> [*]',
        ].join('\n'),
        elements: [
            {id: 'subject', label: 'WebhookEvent', ref: 'entity:WebhookEvent', change: 'added'},
            {id: 'received', label: 'Получен', ref: null, change: null},
            {id: 'processed', label: 'Обработан', ref: null, change: null},
            {id: 'rejected', label: 'Отклонён', ref: null, change: null},
        ],
    },
    data: {
        mermaid: [
            'erDiagram',
            '  invoice["Invoice (изменена)"] {',
            '    string external_id UK',
            '  }',
            '  webhook_event["WebhookEvent (новая)"]',
            '  webhook_event ||--o| invoice : "создаёт"',
        ].join('\n'),
        elements: [
            {id: 'invoice', label: 'Invoice (изменена)', ref: 'entity:Invoice', change: 'changed'},
            {id: 'webhook_event', label: 'WebhookEvent (новая)', ref: 'entity:WebhookEvent', change: 'added'},
        ],
    },
    flow: {
        mermaid: [
            'flowchart TD',
            '  start(["Вебхук получен"])',
            '  check{"Событие уже было?"}',
            '  skip(["Пропустить"])',
            '  create["Создать счёт"]',
            '  done(["Готово"])',
            '  start --> check',
            '  check -->|"Да"| skip',
            '  check -->|"Нет"| create',
            '  create --> done',
        ].join('\n'),
        elements: [
            {id: 'start', label: 'Вебхук получен', ref: null, change: null},
            {id: 'check', label: 'Событие уже было?', ref: null, change: null},
            {id: 'skip', label: 'Пропустить', ref: null, change: null},
            {id: 'create', label: 'Создать счёт', ref: 'component:billing-service', change: null},
            {id: 'done', label: 'Готово', ref: null, change: null},
        ],
    },
    rollout: {
        mermaid: [
            'flowchart LR',
            '  subgraph phase1["Фаза 1"]',
            '    w0["Add unique index"]',
            '  end',
            '  subgraph phase2["Фаза 2"]',
            '    w1["Use upsert"]',
            '    w3["Backfill"]',
            '  end',
            '  subgraph phase3["Фаза 3"]',
            '    w2["Enable"]',
            '  end',
            '  w0 --> w1',
            '  w1 --> w2',
        ].join('\n'),
        elements: [
            {id: 'w0', label: 'Add unique index', ref: 'work-item:0', change: null},
            {id: 'w1', label: 'Use upsert', ref: 'work-item:1', change: null},
            {id: 'w3', label: 'Backfill', ref: 'work-item:3', change: null},
            {id: 'w2', label: 'Enable', ref: 'work-item:2', change: null},
        ],
    },
};

export const RICH_PROPOSAL: TaskAnalysisDiagramProposal = {
    diagrams: [
        {kind: 'sequence', scope: 'option', optionIndex: 0, purpose: 'Как обрабатывается повторный вебхук.', focus: 'Шлюз, сервис, воркер.'},
        {kind: 'state', scope: 'option', optionIndex: 0, purpose: 'Статусы события вебхука.', focus: 'Все статусы.'},
        {kind: 'flow', scope: 'overview', optionIndex: null, purpose: 'Правило дедупликации.', focus: 'Развилка дубликата.'},
    ],
    rationale: 'Интеграция и новый жизненный цикл.',
};
