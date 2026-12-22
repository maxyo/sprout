export const TASK_ANALYSIS_DIAGRAM_KINDS = [
    'context',
    'component',
    'sequence',
    'state',
    'data',
    'flow',
    'rollout',
] as const;

export type TaskAnalysisDiagramKind = typeof TASK_ANALYSIS_DIAGRAM_KINDS[number];

export const TASK_ANALYSIS_DIAGRAM_SCOPES = ['overview', 'option'] as const;

export type TaskAnalysisDiagramScope = typeof TASK_ANALYSIS_DIAGRAM_SCOPES[number];

export const MERMAID_DIALECTS = [
    'flowchart',
    'sequenceDiagram',
    'stateDiagram-v2',
    'erDiagram',
    'classDiagram',
] as const;

export type MermaidDialect = typeof MERMAID_DIALECTS[number];

export const TASK_ANALYSIS_VOCABULARY_KINDS = [
    'system',
    'actor',
    'external',
    'component',
    'entity',
    'work-item',
] as const;

export type TaskAnalysisVocabularyKind = typeof TASK_ANALYSIS_VOCABULARY_KINDS[number];

export const TASK_ANALYSIS_DIAGRAM_PLACEMENTS = [
    'overview_context',
    'overview_process',
    'overview_model',
    'work_plan',
    'option_structure',
    'option_interactions',
    'option_logic',
    'option_model',
] as const;

export type TaskAnalysisDiagramPlacement = typeof TASK_ANALYSIS_DIAGRAM_PLACEMENTS[number];

export type TaskAnalysisDiagramMandatory = 'overview_once' | 'per_option' | 'when_signal' | null;

export type TaskAnalysisDiagramCoverage =
    | 'landscape'
    | 'changed_components'
    | 'changed_entities'
    | 'all_work_items'
    | null;

export interface TaskAnalysisDiagramLimits {
    readonly maxNodes: number;
    readonly maxEdges: number | null;
    readonly maxParticipants: number | null;
    readonly maxMessages: number | null;
    readonly maxGroups: number | null;
}

export interface TaskAnalysisDiagramKindRule {
    readonly kind: TaskAnalysisDiagramKind;
    readonly scopes: readonly TaskAnalysisDiagramScope[];
    readonly mandatory: TaskAnalysisDiagramMandatory;
    readonly maxPerScope: number;
    readonly dialects: readonly MermaidDialect[];
    readonly limits: TaskAnalysisDiagramLimits;
    readonly vocabulary: readonly TaskAnalysisVocabularyKind[];
    readonly requiredCoverage: TaskAnalysisDiagramCoverage;
    readonly coverageSlack: number;
    readonly placement: Readonly<Record<TaskAnalysisDiagramScope, TaskAnalysisDiagramPlacement | null>>;
    readonly order: number;
    readonly defaultTitle: string;
    readonly defaultPurpose: string;
    readonly defaultFocus: string;
}

export const MAX_TASK_ANALYSIS_DIAGRAMS = 12;
export const MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION = 4;
export const MAX_TASK_ANALYSIS_DIAGRAM_ATTEMPTS = 3;
export const MAX_TASK_ANALYSIS_DIAGRAM_PROPOSALS = 16;
export const MAX_TASK_ANALYSIS_DIAGRAM_ELEMENTS = 40;
export const MAX_MERMAID_SOURCE_LENGTH = 8_000;
export const MAX_MERMAID_LABEL_LENGTH = 40;

export const TASK_ANALYSIS_DIAGRAM_CLASS_DEFS = [
    'classDef added fill:#e3fcef,stroke:#00875a,stroke-width:2px',
    'classDef changed fill:#fffae6,stroke:#ff991f,stroke-width:2px',
    'classDef removed fill:#ffebe6,stroke:#de350b,stroke-dasharray:5 5',
    'classDef external fill:#f4f5f7,stroke:#6b778c',
] as const;

export const TASK_ANALYSIS_ENTITY_CHANGE_SUFFIXES = Object.freeze({
    added: '(новая)',
    changed: '(изменена)',
    removed: '(удалена)',
} as const);

export const TASK_ANALYSIS_DIAGRAM_CATALOG: Readonly<Record<TaskAnalysisDiagramKind, TaskAnalysisDiagramKindRule>> =
    Object.freeze({
        context: {
            kind: 'context',
            scopes: ['overview'],
            mandatory: 'overview_once',
            maxPerScope: 1,
            dialects: ['flowchart'],
            limits: {maxNodes: 12, maxEdges: null, maxParticipants: null, maxMessages: null, maxGroups: null},
            vocabulary: ['system', 'actor', 'external'],
            requiredCoverage: 'landscape',
            coverageSlack: 2,
            placement: {overview: 'overview_context', option: null},
            order: 0,
            defaultTitle: 'Контекст системы',
            defaultPurpose: 'Кто пользуется системой и с какими соседними системами она взаимодействует.',
            defaultFocus: 'Система одним узлом внутри границы, все акторы и внешние системы с подписанными связями.',
        },
        component: {
            kind: 'component',
            scopes: ['option'],
            mandatory: 'per_option',
            maxPerScope: 1,
            dialects: ['flowchart'],
            limits: {maxNodes: 20, maxEdges: 30, maxParticipants: null, maxMessages: null, maxGroups: null},
            vocabulary: ['system', 'actor', 'external', 'component'],
            requiredCoverage: 'changed_components',
            coverageSlack: 4,
            placement: {overview: null, option: 'option_structure'},
            order: 1,
            defaultTitle: 'Структура варианта',
            defaultPurpose: 'Какие компоненты вариант добавляет, меняет или удаляет и как они связаны.',
            defaultFocus: 'Все затронутые компоненты с пометкой изменения и один шаг окружения вокруг них.',
        },
        sequence: {
            kind: 'sequence',
            scopes: ['option'],
            mandatory: null,
            maxPerScope: 2,
            dialects: ['sequenceDiagram'],
            limits: {maxNodes: 8, maxEdges: null, maxParticipants: 8, maxMessages: 25, maxGroups: null},
            vocabulary: ['actor', 'external', 'component'],
            requiredCoverage: null,
            coverageSlack: 0,
            placement: {overview: null, option: 'option_interactions'},
            order: 2,
            defaultTitle: 'Взаимодействие',
            defaultPurpose: 'В каком порядке компоненты обмениваются вызовами и что происходит при сбое.',
            defaultFocus: 'Основной сценарий, затем ветка отказа через alt.',
        },
        state: {
            kind: 'state',
            scopes: ['overview', 'option'],
            mandatory: null,
            maxPerScope: 1,
            dialects: ['stateDiagram-v2'],
            limits: {maxNodes: 15, maxEdges: 30, maxParticipants: null, maxMessages: null, maxGroups: null},
            vocabulary: ['component', 'entity'],
            requiredCoverage: null,
            coverageSlack: 0,
            placement: {overview: 'overview_model', option: 'option_model'},
            order: 3,
            defaultTitle: 'Жизненный цикл',
            defaultPurpose: 'Через какие статусы проходит сущность и какие события её переводят.',
            defaultFocus: 'Все статусы, переходы с событиями, начальное и конечные состояния.',
        },
        data: {
            kind: 'data',
            scopes: ['overview', 'option'],
            mandatory: 'when_signal',
            maxPerScope: 1,
            dialects: ['erDiagram', 'classDiagram'],
            limits: {maxNodes: 12, maxEdges: null, maxParticipants: null, maxMessages: null, maxGroups: null},
            vocabulary: ['entity'],
            requiredCoverage: 'changed_entities',
            coverageSlack: 2,
            placement: {overview: 'overview_model', option: 'option_model'},
            order: 4,
            defaultTitle: 'Изменения модели данных',
            defaultPurpose: 'Какие сущности и связи появляются, меняются или удаляются.',
            defaultFocus: 'Все изменяемые сущности с ключевыми полями и связями с кардинальностью.',
        },
        flow: {
            kind: 'flow',
            scopes: ['overview', 'option'],
            mandatory: null,
            maxPerScope: 1,
            dialects: ['flowchart'],
            limits: {maxNodes: 25, maxEdges: null, maxParticipants: null, maxMessages: null, maxGroups: null},
            vocabulary: ['actor', 'external', 'component'],
            requiredCoverage: null,
            coverageSlack: 0,
            placement: {overview: 'overview_process', option: 'option_logic'},
            order: 5,
            defaultTitle: 'Бизнес-логика',
            defaultPurpose: 'По каким правилам и развилкам проходит процесс.',
            defaultFocus: 'Один старт, решения с подписанными ветками, все исходы.',
        },
        rollout: {
            kind: 'rollout',
            scopes: ['overview'],
            mandatory: 'when_signal',
            maxPerScope: 1,
            dialects: ['flowchart'],
            limits: {maxNodes: 24, maxEdges: null, maxParticipants: null, maxMessages: null, maxGroups: 6},
            vocabulary: ['work-item'],
            requiredCoverage: 'all_work_items',
            coverageSlack: 4,
            placement: {overview: 'work_plan', option: null},
            order: 6,
            defaultTitle: 'План выкатки',
            defaultPurpose: 'В каком порядке выполнять и выкатывать работы с учётом зависимостей.',
            defaultFocus: 'Каждая работа одним узлом, фазы подграфами, зависимости рёбрами.',
        },
    });

export const TASK_ANALYSIS_DIAGRAM_ELIGIBILITY = Object.freeze({
    minDataChanges: 1,
    minSequenceParticipants: 2,
    minRolloutWorkItems: 3,
    mandatoryDataChanges: 2,
    mandatoryRolloutWorkItems: 4,
} as const);

export function taskAnalysisDiagramPlacement(
    kind: TaskAnalysisDiagramKind,
    scope: TaskAnalysisDiagramScope,
): TaskAnalysisDiagramPlacement {
    const placement = TASK_ANALYSIS_DIAGRAM_CATALOG[kind].placement[scope];
    if (placement === null) {
        throw new RangeError(`diagram kind "${kind}" has no ${scope} placement`);
    }
    return placement;
}

export function taskAnalysisDiagramAllowsScope(
    kind: TaskAnalysisDiagramKind,
    scope: TaskAnalysisDiagramScope,
): boolean {
    return TASK_ANALYSIS_DIAGRAM_CATALOG[kind].scopes.includes(scope);
}

interface OrderableDiagram {
    readonly id: string;
    readonly kind: TaskAnalysisDiagramKind;
    readonly scope: TaskAnalysisDiagramScope;
    readonly optionIndex: number | null;
}

export function compareTaskAnalysisDiagrams(left: OrderableDiagram, right: OrderableDiagram): number {
    return scopeRank(left) - scopeRank(right)
        || TASK_ANALYSIS_DIAGRAM_CATALOG[left.kind].order - TASK_ANALYSIS_DIAGRAM_CATALOG[right.kind].order
        || compareStrings(left.id, right.id);
}

export function orderTaskAnalysisDiagrams<T extends OrderableDiagram>(diagrams: readonly T[]): T[] {
    return [...diagrams].sort(compareTaskAnalysisDiagrams);
}

function scopeRank(diagram: OrderableDiagram): number {
    return diagram.scope === 'overview' ? -1 : diagram.optionIndex ?? 0;
}

function compareStrings(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}
