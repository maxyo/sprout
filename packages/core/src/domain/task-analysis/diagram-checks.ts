import {
    TaskAnalysisDiagramCheckResultSchema,
    type TaskAnalysisDiagramCheckError,
    type TaskAnalysisDiagramCheckResult,
    type TaskAnalysisDiagramDraft,
    type TaskAnalysisDiagramElement,
    type TaskAnalysisDiagramRequest,
    type TaskAnalysisVocabularyEntry,
} from '../../contracts/task-analysis-diagrams';
import {
    TASK_ANALYSIS_DIAGRAM_CLASS_DEFS,
    TASK_ANALYSIS_ENTITY_CHANGE_SUFFIXES,
} from './diagram-catalog';
import {
    MERMAID_STATE_TERMINAL,
    outlineMermaid,
    type MermaidOutline,
    type MermaidOutlineNode,
} from './mermaid-outline';
import {taskAnalysisVocabularyRef} from './diagram-planning';

export interface TaskAnalysisDiagramSyntax {
    readonly ok: boolean | null;
    readonly error: string | null;
}

export interface TaskAnalysisDiagramCheckInput {
    readonly request: TaskAnalysisDiagramRequest;
    readonly draft: TaskAnalysisDiagramDraft;
    readonly syntax: TaskAnalysisDiagramSyntax;
}

/** Element id that names the entity or component a state diagram describes; it is not drawn. */
export const TASK_ANALYSIS_STATE_SUBJECT_ELEMENT_ID = 'subject';

const CHANGE_CLASSES = ['added', 'changed', 'removed'] as const;
const NON_BLOCKING_STYLE = new Set(['label_too_long', 'unparsed_line']);
const MAX_FINDINGS = 64;
const MARKING_KINDS: ReadonlySet<string> = new Set(['component', 'data']);

interface CheckState {
    readonly request: TaskAnalysisDiagramRequest;
    readonly draft: TaskAnalysisDiagramDraft;
    readonly outline: MermaidOutline;
    readonly vocabulary: ReadonlyMap<string, TaskAnalysisVocabularyEntry>;
    readonly elementsById: ReadonlyMap<string, TaskAnalysisDiagramElement>;
    readonly nodesById: ReadonlyMap<string, MermaidOutlineNode>;
    readonly errors: TaskAnalysisDiagramCheckError[];
    readonly warnings: string[];
    readonly notes: string[];
}

/**
 * Checks one drawn diagram against its request: syntax verdict, Mermaid
 * subset and style, limits, element mapping, vocabulary refs and the
 * kind-specific semantics from the catalog. Errors carry hints addressed to
 * the drawing agent.
 */
export function checkTaskAnalysisDiagram(input: TaskAnalysisDiagramCheckInput): TaskAnalysisDiagramCheckResult {
    const {request, draft, syntax} = input;
    const outline = outlineMermaid(draft.mermaid);
    const state: CheckState = {
        request,
        draft,
        outline,
        vocabulary: new Map(request.context.vocabulary.map((entry) => [entry.ref, entry])),
        elementsById: new Map(draft.elements.map((element) => [element.id, element])),
        nodesById: new Map(outline.nodes.map((node) => [node.id, node])),
        errors: [],
        warnings: [],
        notes: [],
    };
    checkSyntax(state, syntax);
    if (checkDialect(state)) {
        checkStyle(state);
        checkLimits(state);
        checkElements(state);
        checkRefs(state);
        checkChangeClasses(state);
        KIND_CHECKS[request.spec.kind](state);
    }
    const errors = state.errors.slice(0, MAX_FINDINGS);
    const warnings = state.warnings.slice(0, MAX_FINDINGS).map((warning) => truncate(warning));
    return TaskAnalysisDiagramCheckResultSchema.parse({
        ok: errors.length === 0,
        errors,
        warnings,
        diagram: {
            id: request.spec.id,
            kind: request.spec.kind,
            scope: request.spec.scope,
            optionIndex: request.spec.optionIndex,
            title: draft.title,
            purpose: request.spec.purpose,
            mermaid: draft.mermaid,
            status: syntax.ok === true ? 'rendered' : 'code_only',
            warnings: [...new Set(state.notes)].slice(0, MAX_FINDINGS),
        },
    });
}

function fail(state: CheckState, code: string, message: string, hint: string, subject: string | null = null): void {
    state.errors.push({code, message: truncate(message), hint: truncate(hint)});
    const note = READER_NOTES[code]?.(subject === null ? '' : `«${subject}»`);
    if (note !== undefined) state.notes.push(truncate(note));
}

const LIMIT_NOTE = (): string => 'Схема перегружена: элементов больше рекомендуемого.';

/** Reader-facing notes for the page; codes about the agent's bookkeeping have none. */
const READER_NOTES: Readonly<Record<string, (subject: string) => string>> = {
    dialect: () => 'Схема нарисована не тем типом диаграммы.',
    limit_nodes: LIMIT_NOTE,
    limit_participants: LIMIT_NOTE,
    limit_edges: LIMIT_NOTE,
    limit_messages: LIMIT_NOTE,
    limit_groups: () => 'На схеме слишком много фаз.',
    change_mismatch: (subject) => `Пометка изменения у ${subject} может быть неточной.`,
    class_mismatch: (subject) => `Цветовая пометка у ${subject} может быть неточной.`,
    missing_coverage: (subject) => `На схеме не показан: ${subject}.`,
    system_once: () => 'Система показана не одним блоком.',
    unconnected_party: (subject) => `${subject} не связан с системой.`,
    unlabelled_edge: () => 'Не все связи подписаны.',
    no_change: () => 'На схеме не отмечено, что меняет вариант.',
    no_changed_message: () => 'Не показан ни один вызов затронутого компонента.',
    unlabelled_message: () => 'Не все сообщения подписаны.',
    missing_subject: () => 'Не указано, чей жизненный цикл показан.',
    missing_start: () => 'Не показано начальное состояние.',
    unreachable_state: (subject) => `Состояние ${subject} недостижимо из начального.`,
    dead_end_state: (subject) => `Из состояния ${subject} нет перехода.`,
    unlabelled_transition: () => 'Не у всех переходов указано событие.',
    entity_suffix: (subject) => `Пометка изменения у сущности ${subject} может быть неточной.`,
    no_relations: () => 'Не показаны связи между сущностями.',
    flow_start: () => 'У процесса не одна точка старта.',
    flow_end: () => 'Не показано завершение процесса.',
    decision_branches: (subject) => `Не все ветки развилки ${subject} подписаны.`,
    orphan_node: (subject) => `${subject} не связан с остальной схемой.`,
    unreachable_node: (subject) => `Шаг ${subject} недостижим от старта.`,
    work_item_coverage: (subject) => `Работа ${subject} показана не ровно один раз.`,
    reversed_dependency: (subject) => `Порядок работ ${subject} показан наоборот.`,
    missing_dependency: (subject) => `Не показана зависимость работ ${subject}.`,
};

function nodeLabel(state: CheckState, id: string): string {
    return state.elementsById.get(id)?.label ?? state.nodesById.get(id)?.label ?? id;
}

function checkSyntax(state: CheckState, syntax: TaskAnalysisDiagramSyntax): void {
    if (syntax.ok === false) {
        fail(
            state,
            'syntax',
            `the renderer rejected the diagram: ${syntax.error ?? 'unknown error'}`,
            'fix the Mermaid syntax at the reported position and keep to the subset from your guide',
        );
    } else if (syntax.ok === null) {
        state.warnings.push('syntax was not checked: no diagram renderer is available');
    }
}

function checkDialect(state: CheckState): boolean {
    const {outline, request} = state;
    if (outline.dialect === null) {
        fail(
            state,
            'dialect',
            outline.structureErrors.join('; ') || 'the diagram has no supported header',
            `start the source with one of: ${request.spec.dialects.join(', ')}`,
        );
        return false;
    }
    if (!request.spec.dialects.includes(outline.dialect)) {
        fail(
            state,
            'dialect',
            `${outline.dialect} is not allowed for a ${request.spec.kind} diagram`,
            `redraw it as ${request.spec.dialects.join(' or ')}`,
        );
        return false;
    }
    return true;
}

function checkStyle(state: CheckState): void {
    for (const message of state.outline.structureErrors) {
        fail(state, 'structure', message, 'close every block with "end" and keep blocks properly nested');
    }
    for (const violation of state.outline.styleViolations) {
        const located = violation.line === null ? violation.message : `line ${violation.line}: ${violation.message}`;
        if (NON_BLOCKING_STYLE.has(violation.code)) {
            state.warnings.push(located);
            continue;
        }
        fail(state, `style_${violation.code}`, located, STYLE_HINTS[violation.code] ?? 'follow the style rules from your guide');
    }
}

const STYLE_HINTS: Readonly<Record<string, string>> = {
    init_directive: 'remove the %%{init}%% directive',
    click: 'remove click statements',
    html_label: 'use plain text labels without HTML tags such as <br>',
    unquoted_label: 'declare the element on its own line as id["Label"]',
    inline_declaration: 'declare every node on its own line and use bare ids in edges',
    undeclared_id: 'declare the id on its own line with a quoted label before using it',
    invalid_id: 'use ids that match [a-z][a-z0-9_]*',
    duplicate_declaration: 'declare each id exactly once',
    unsupported_construct: 'use only the constructs listed in your guide',
};

function checkLimits(state: CheckState): void {
    const {limits, kind} = state.request.spec;
    const {outline} = state;
    const realEdges = outline.edges.length;
    if (outline.nodes.length > limits.maxNodes) {
        fail(
            state,
            'limit_nodes',
            `${outline.nodes.length} elements exceed the limit of ${limits.maxNodes}`,
            'drop elements outside the focus or merge minor ones; do not exceed the limit',
        );
    }
    if (limits.maxParticipants !== null && kind === 'sequence' && outline.nodes.length > limits.maxParticipants) {
        fail(
            state,
            'limit_participants',
            `${outline.nodes.length} participants exceed the limit of ${limits.maxParticipants}`,
            'keep only participants the focus needs',
        );
    }
    const edgeLimit = kind === 'sequence' ? limits.maxMessages : limits.maxEdges;
    if (edgeLimit !== null && realEdges > edgeLimit) {
        fail(
            state,
            kind === 'sequence' ? 'limit_messages' : 'limit_edges',
            `${realEdges} ${kind === 'sequence' ? 'messages' : 'edges'} exceed the limit of ${edgeLimit}`,
            'show only the interactions the focus needs',
        );
    }
    if (limits.maxGroups !== null && outline.groups.length > limits.maxGroups) {
        fail(
            state,
            'limit_groups',
            `${outline.groups.length} subgraphs exceed the limit of ${limits.maxGroups}`,
            'merge phases so there are fewer subgraphs',
        );
    }
}

function checkElements(state: CheckState): void {
    const seen = new Set<string>();
    for (const element of state.draft.elements) {
        if (seen.has(element.id)) {
            fail(state, 'element_duplicate', `element "${element.id}" is listed twice`, 'list every drawn id once in elements');
        }
        seen.add(element.id);
        if (isStateSubject(state, element.id)) continue;
        if (!state.nodesById.has(element.id)) {
            fail(
                state,
                'element_not_drawn',
                `element "${element.id}" is not declared in the diagram`,
                `declare "${element.id}" in the Mermaid source or remove it from elements`,
            );
        }
    }
    for (const node of state.outline.nodes) {
        if (!state.elementsById.has(node.id)) {
            fail(
                state,
                'element_missing',
                `"${node.id}" is drawn but missing from elements`,
                `add {id: "${node.id}", label, ref, change} to elements`,
            );
        }
    }
}

function checkRefs(state: CheckState): void {
    for (const element of state.draft.elements) {
        if (element.ref === null) continue;
        const entry = state.vocabulary.get(element.ref);
        if (entry === undefined) {
            fail(
                state,
                'unknown_ref',
                `element "${element.id}" references unknown "${element.ref}"`,
                'copy a ref verbatim from the vocabulary or set ref to null',
            );
            continue;
        }
        const marked = element.change !== null || MARKING_KINDS.has(state.request.spec.kind);
        if (entry.change !== null && marked && element.change !== entry.change) {
            fail(
                state,
                'change_mismatch',
                `element "${element.id}" marks ${element.ref} as ${element.change ?? 'null'} but it is ${entry.change}`,
                `set change to "${entry.change}" and draw the matching marking`,
                entry.label,
            );
        }
    }
}

function checkChangeClasses(state: CheckState): void {
    if (state.outline.dialect !== 'flowchart') return;
    const used = new Set<string>();
    for (const element of state.draft.elements) {
        const node = state.nodesById.get(element.id);
        if (node === undefined) continue;
        const drawn = node.classes.filter((name) => isChangeClass(name));
        drawn.forEach((name) => used.add(name));
        const expected = element.change !== null && isChangeClass(element.change) ? [element.change] : [];
        if (drawn.length !== expected.length || drawn.some((name, index) => name !== expected[index])) {
            fail(
                state,
                'class_mismatch',
                `"${element.id}" is drawn with class ${drawn.join(', ') || 'none'} but its change is ${element.change ?? 'null'}`,
                expected.length === 0
                    ? `remove the added/changed/removed class from "${element.id}"`
                    : `apply exactly class ${expected[0]} to "${element.id}"`,
                element.label,
            );
        }
    }
    for (const node of state.outline.nodes) {
        node.classes.filter((name) => name === 'external').forEach((name) => used.add(name));
    }
    for (const name of used) {
        if (!state.outline.classDefs.includes(name)) {
            fail(
                state,
                'missing_class_def',
                `class ${name} is used without its classDef`,
                `copy the line verbatim: ${TASK_ANALYSIS_DIAGRAM_CLASS_DEFS.find((line) => line.startsWith(`classDef ${name} `)) ?? ''}`,
            );
        }
    }
}

function isChangeClass(name: string): name is typeof CHANGE_CLASSES[number] {
    return (CHANGE_CLASSES as readonly string[]).includes(name);
}

function isStateSubject(state: CheckState, id: string): boolean {
    return state.request.spec.kind === 'state' && id === TASK_ANALYSIS_STATE_SUBJECT_ELEMENT_ID;
}

function drawnRefs(state: CheckState): string[] {
    return state.draft.elements
        .filter((element) => state.nodesById.has(element.id))
        .map(({ref}) => ref)
        .filter((ref): ref is string => ref !== null);
}

function requireCoverage(state: CheckState, prefix: string, describe: string, hint: (ref: string) => string): void {
    const drawn = new Set(drawnRefs(state));
    for (const entry of state.request.context.vocabulary) {
        if (!entry.ref.startsWith(prefix)) continue;
        if (entry.change === 'unchanged') continue;
        if (!drawn.has(entry.ref)) {
            fail(state, 'missing_coverage', `${describe} ${entry.ref} is not drawn`, hint(entry.ref), entry.label);
        }
    }
}

const KIND_CHECKS: Readonly<Record<TaskAnalysisDiagramRequest['spec']['kind'], (state: CheckState) => void>> = {
    context: checkContext,
    component: checkComponent,
    sequence: checkSequence,
    state: checkStateDiagram,
    data: checkData,
    flow: checkFlow,
    rollout: checkRollout,
};

function checkContext(state: CheckState): void {
    requireCoverage(state, 'actor:', 'actor', (ref) => `add a node for ${ref} and connect it to the system`);
    requireCoverage(state, 'external:', 'external system', (ref) => `add a node for ${ref} with class external and connect it`);
    const systemRef = state.request.context.vocabulary.find(({ref}) => ref.startsWith('system:'))?.ref;
    if (systemRef !== undefined) {
        const count = drawnRefs(state).filter((ref) => ref === systemRef).length;
        if (count !== 1) {
            fail(
                state,
                'system_once',
                `${systemRef} is drawn ${count} times`,
                `draw ${systemRef} exactly once as a single node inside the system boundary subgraph`,
            );
        }
    }
    if (state.outline.groups.length === 0) {
        state.warnings.push('the system boundary is not drawn as a subgraph');
    }
    const systemEnds = systemEndpoints(state, systemRef);
    for (const element of state.draft.elements) {
        if (element.ref === null || !/^(actor|external):/.test(element.ref) || !state.nodesById.has(element.id)) continue;
        const connected = state.outline.edges.some(({from, to}) =>
            (from === element.id && systemEnds.has(to)) || (to === element.id && systemEnds.has(from)));
        if (!connected) {
            fail(
                state,
                'unconnected_party',
                `"${element.id}" (${element.ref}) has no edge to or from the system`,
                `add a labelled edge between "${element.id}" and the system node saying what they exchange`,
                element.label,
            );
        }
    }
    requireLabelledEdges(state, 'unlabelled_edge', 'edge', 'label every edge with what is exchanged: «Оплачивает заказ», «REST: статус»');
}

function systemEndpoints(state: CheckState, systemRef: string | undefined): Set<string> {
    const ends = new Set<string>();
    if (systemRef === undefined) return ends;
    const parents = new Map(state.outline.groups.map(({id, parent}) => [id, parent]));
    for (const element of state.draft.elements) {
        if (element.ref !== systemRef) continue;
        const node = state.nodesById.get(element.id);
        if (node === undefined) continue;
        ends.add(node.id);
        for (let group = node.group; group !== null; group = parents.get(group) ?? null) ends.add(group);
    }
    return ends;
}

function requireLabelledEdges(state: CheckState, code: string, noun: string, hint: string): void {
    const unlabelled = state.outline.edges.filter(({label}) => label === null).length;
    if (unlabelled > 0) fail(state, code, `${unlabelled} ${noun}(s) have no label`, hint);
}

function requireConnectedNodes(state: CheckState): void {
    if (state.outline.nodes.length <= 1) return;
    const connected = new Set(state.outline.edges.flatMap(({from, to}) => [from, to]));
    for (const node of state.outline.nodes) {
        if (connected.has(node.id)) continue;
        fail(
            state,
            'orphan_node',
            `node "${node.id}" is not connected`,
            `connect "${node.id}" with a labelled edge to the component it talks to, or remove it`,
            nodeLabel(state, node.id),
        );
    }
}

function checkComponent(state: CheckState): void {
    requireCoverage(state, 'component:', 'changed component', (ref) => {
        const change = state.vocabulary.get(ref)?.change ?? 'changed';
        return `add node for ${ref} with class ${change}`;
    });
    const marked = state.draft.elements.some((element) =>
        state.nodesById.has(element.id) && element.change !== null && element.change !== 'unchanged');
    if (!marked) {
        fail(
            state,
            'no_change',
            'no element is marked as added, changed or removed',
            'mark the components the option changes with classes added, changed or removed',
        );
    }
    requireConnectedNodes(state);
    const unlabelled = state.outline.edges.filter(({label}) => label === null).length;
    if (unlabelled > 0) state.warnings.push(`${unlabelled} edge(s) have no label naming the protocol or data`);
}

function checkSequence(state: CheckState): void {
    let changed = false;
    const changedParticipants = new Set<string>();
    for (const node of state.outline.nodes) {
        const element = state.elementsById.get(node.id);
        if (element === undefined) continue;
        if (element.ref === null) {
            fail(
                state,
                'participant_without_ref',
                `participant "${node.id}" has no vocabulary ref`,
                'every participant must be a component, actor or external system from the vocabulary',
            );
            continue;
        }
        const change = state.vocabulary.get(element.ref)?.change ?? null;
        if (change !== null && change !== 'unchanged') {
            changed = true;
            changedParticipants.add(node.id);
        }
    }
    if (!changed) {
        fail(
            state,
            'no_change',
            'no participant is a component the option adds, changes or removes',
            'include at least one changed or added component as a participant',
        );
    } else if (!state.outline.edges.some(({from, to}) => changedParticipants.has(from) || changedParticipants.has(to))) {
        fail(
            state,
            'no_changed_message',
            'no message is sent or received by a participant the option changes',
            'show the calls the changed component sends and receives in the main scenario',
        );
    }
    requireLabelledEdges(state, 'unlabelled_message', 'message', 'label every message with a verb and its payload');
}

function checkStateDiagram(state: CheckState): void {
    const subject = state.elementsById.get(TASK_ANALYSIS_STATE_SUBJECT_ELEMENT_ID);
    if (subject === undefined || subject.ref === null || !/^(entity|component):/.test(subject.ref)) {
        fail(
            state,
            'missing_subject',
            'the diagram does not name the entity or component whose lifecycle it shows',
            `add {id: "${TASK_ANALYSIS_STATE_SUBJECT_ELEMENT_ID}", ref: <entity: or component: ref>} to elements`,
        );
    }
    const {edges, nodes} = state.outline;
    const starts = edges.filter(({from}) => from === MERMAID_STATE_TERMINAL).map(({to}) => to);
    if (starts.length === 0) {
        fail(state, 'missing_start', 'there is no [*] start transition', 'add [*] --> <initial state>');
        return;
    }
    const reachable = reach(starts, edges.filter(({from}) => from !== MERMAID_STATE_TERMINAL));
    for (const node of nodes) {
        if (!reachable.has(node.id)) {
            fail(
                state,
                'unreachable_state',
                `state "${node.id}" is unreachable from [*]`,
                `add a transition into "${node.id}" or remove it`,
                nodeLabel(state, node.id),
            );
        }
        if (!edges.some(({from}) => from === node.id)) {
            fail(
                state,
                'dead_end_state',
                `state "${node.id}" has no outgoing transition`,
                `add a transition out of "${node.id}" or mark it final with ${node.id} --> [*]`,
                nodeLabel(state, node.id),
            );
        }
    }
    for (const edge of edges) {
        if (edge.from === MERMAID_STATE_TERMINAL || edge.to === MERMAID_STATE_TERMINAL) continue;
        if (edge.label === null) {
            fail(
                state,
                'unlabelled_transition',
                `transition ${edge.from} --> ${edge.to} has no event`,
                `write it as ${edge.from} --> ${edge.to} : <event>`,
            );
        }
    }
}

function checkData(state: CheckState): void {
    requireCoverage(state, 'entity:', 'changed entity', (ref) => `add entity for ${ref} with the change suffix in its alias`);
    const {nodes, edges} = state.outline;
    if (nodes.length >= 2) {
        if (edges.length === 0) {
            fail(
                state,
                'no_relations',
                `${nodes.length} entities are drawn without any relation`,
                'draw the relations between the entities with their cardinality and a verb label',
            );
        } else {
            const related = new Set(edges.flatMap(({from, to}) => [from, to]));
            for (const node of nodes) {
                if (!related.has(node.id)) state.warnings.push(`entity "${node.id}" takes part in no relation`);
            }
        }
    }
    for (const element of state.draft.elements) {
        const node = state.nodesById.get(element.id);
        if (node === undefined) continue;
        const expected = element.change !== null && isChangeClass(element.change)
            ? TASK_ANALYSIS_ENTITY_CHANGE_SUFFIXES[element.change]
            : null;
        const actual = Object.values(TASK_ANALYSIS_ENTITY_CHANGE_SUFFIXES).find((suffix) => node.label.trim().endsWith(suffix)) ?? null;
        if (actual !== expected) {
            fail(
                state,
                'entity_suffix',
                `entity "${node.id}" label "${node.label}" does not match change ${element.change ?? 'null'}`,
                expected === null
                    ? `remove the change suffix from the alias of "${node.id}"`
                    : `end the alias of "${node.id}" with ${expected}`,
                element.label,
            );
        }
    }
}

function checkFlow(state: CheckState): void {
    const {nodes, edges} = state.outline;
    const incoming = new Set(edges.map(({to}) => to));
    const outgoing = new Set(edges.map(({from}) => from));
    const starts = nodes.filter((node) => node.shape === 'stadium' && !incoming.has(node.id));
    if (starts.length !== 1) {
        fail(
            state,
            'flow_start',
            `the flow has ${starts.length} starts`,
            'draw exactly one start as a stadium node id(["…"]) with no incoming edges',
        );
    }
    if (!nodes.some((node) => !outgoing.has(node.id) && incoming.has(node.id))) {
        fail(state, 'flow_end', 'the flow has no end', 'finish every path in an end node with no outgoing edges');
    }
    for (const node of nodes) {
        if (node.shape !== 'decision') continue;
        const branches = edges.filter(({from}) => from === node.id);
        if (branches.length < 2 || branches.some(({label}) => label === null)) {
            fail(
                state,
                'decision_branches',
                `decision "${node.id}" needs at least two labelled outgoing edges`,
                `write ${node.id} -->|Да| … and ${node.id} -->|Нет| …`,
                nodeLabel(state, node.id),
            );
        }
    }
    const reachable = starts.length === 1 ? reach([starts[0].id], edges) : null;
    for (const node of nodes) {
        if (!incoming.has(node.id) && !outgoing.has(node.id)) {
            fail(state, 'orphan_node', `node "${node.id}" is not connected`, `connect "${node.id}" or remove it`, nodeLabel(state, node.id));
        } else if (reachable !== null && !reachable.has(node.id)) {
            fail(
                state,
                'unreachable_node',
                `node "${node.id}" is unreachable from the start`,
                `connect "${node.id}" to the flow`,
                nodeLabel(state, node.id),
            );
        }
    }
}

function checkRollout(state: CheckState): void {
    const workItems = state.request.context.workItems ?? [];
    const nodeByItem = new Map<number, string>();
    const itemByNode = new Map<string, number>();
    for (const item of workItems) {
        const ref = taskAnalysisVocabularyRef('work-item', item.index);
        const drawn = state.draft.elements.filter((element) => element.ref === ref && state.nodesById.has(element.id));
        if (drawn.length !== 1) {
            fail(
                state,
                'work_item_coverage',
                `${ref} is drawn ${drawn.length} times`,
                `draw ${ref} ("${item.title}") as exactly one node`,
                item.title,
            );
        }
        if (drawn.length > 0) {
            nodeByItem.set(item.index, drawn[0].id);
            itemByNode.set(drawn[0].id, item.index);
        }
    }
    const dependsOn = new Map(workItems.map((item) => [item.index, new Set(item.dependsOnIndices)]));
    for (const edge of state.outline.edges) {
        const from = itemByNode.get(edge.from);
        const to = itemByNode.get(edge.to);
        if (from === undefined || to === undefined) continue;
        if (dependsOn.get(from)?.has(to) === true) {
            fail(
                state,
                'reversed_dependency',
                `edge ${edge.from} --> ${edge.to} contradicts the dependency of work-item:${from} on work-item:${to}`,
                `reverse it: ${edge.to} --> ${edge.from}`,
                `${nodeLabel(state, edge.from)} и ${nodeLabel(state, edge.to)}`,
            );
        }
    }
    const phaseOf = (nodeId: string): number | null => {
        let group = state.nodesById.get(nodeId)?.group ?? null;
        const parents = new Map(state.outline.groups.map(({id, parent}) => [id, parent]));
        while (group !== null && (parents.get(group) ?? null) !== null) group = parents.get(group) ?? null;
        if (group === null) return null;
        return state.outline.groups.filter(({parent}) => parent === null).findIndex(({id}) => id === group);
    };
    for (const item of workItems) {
        const target = nodeByItem.get(item.index);
        if (target === undefined) continue;
        for (const dependency of item.dependsOnIndices) {
            const source = nodeByItem.get(dependency);
            if (source === undefined) continue;
            const reached = reach([source], state.outline.edges).has(target);
            const sourcePhase = phaseOf(source);
            const targetPhase = phaseOf(target);
            const phased = sourcePhase !== null && targetPhase !== null && sourcePhase < targetPhase;
            if (!reached && !phased) {
                fail(
                    state,
                    'missing_dependency',
                    `work-item:${item.index} depends on work-item:${dependency} but the diagram does not show it`,
                    `add ${source} --> ${target} or put ${source} in an earlier phase than ${target}`,
                    `${nodeLabel(state, target)} от ${nodeLabel(state, source)}`,
                );
            }
        }
    }
}

function reach(starts: readonly string[], edges: MermaidOutline['edges']): Set<string> {
    const seen = new Set<string>(starts);
    const queue = [...starts];
    while (queue.length > 0) {
        const current = queue.shift();
        for (const edge of edges) {
            if (edge.from === current && !seen.has(edge.to)) {
                seen.add(edge.to);
                queue.push(edge.to);
            }
        }
    }
    return seen;
}

function truncate(value: string): string {
    return value.length <= 2_000 ? value : `${value.slice(0, 1_999)}…`;
}
