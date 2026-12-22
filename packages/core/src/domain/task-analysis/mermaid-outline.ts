import {MAX_MERMAID_LABEL_LENGTH, type MermaidDialect} from './diagram-catalog';

export type MermaidNodeShape =
    | 'rect'
    | 'rounded'
    | 'stadium'
    | 'subroutine'
    | 'cylinder'
    | 'circle'
    | 'decision'
    | 'hexagon'
    | 'parallelogram'
    | 'asymmetric'
    | 'participant'
    | 'actor'
    | 'state'
    | 'choice'
    | 'entity'
    | 'bare';

export interface MermaidOutlineNode {
    readonly id: string;
    readonly label: string;
    readonly shape: MermaidNodeShape;
    readonly classes: readonly string[];
    readonly group: string | null;
}

export interface MermaidOutlineEdge {
    readonly from: string;
    readonly to: string;
    readonly label: string | null;
}

export interface MermaidOutlineGroup {
    readonly id: string;
    readonly label: string;
    readonly parent: string | null;
}

export type MermaidStyleViolationCode =
    | 'init_directive'
    | 'click'
    | 'html_label'
    | 'unquoted_label'
    | 'inline_declaration'
    | 'undeclared_id'
    | 'invalid_id'
    | 'duplicate_declaration'
    | 'label_too_long'
    | 'unparsed_line'
    | 'unsupported_construct';

export interface MermaidStyleViolation {
    readonly code: MermaidStyleViolationCode;
    readonly message: string;
    readonly line: number | null;
}

export interface MermaidOutline {
    readonly dialect: MermaidDialect | null;
    readonly header: string | null;
    /** Flowchart nodes, sequence participants, states or ER/class entities, in declaration order. */
    readonly nodes: readonly MermaidOutlineNode[];
    /** Flowchart edges, sequence messages, state transitions or entity relations. `[*]` marks a state start or end. */
    readonly edges: readonly MermaidOutlineEdge[];
    readonly groups: readonly MermaidOutlineGroup[];
    readonly classDefs: readonly string[];
    readonly structureErrors: readonly string[];
    readonly styleViolations: readonly MermaidStyleViolation[];
}

export const MERMAID_STATE_TERMINAL = '[*]';

const ID_SOURCE = '[A-Za-z_][A-Za-z0-9_]*';
const VALID_ID = /^[a-z][a-z0-9_]*$/;
const HTML_TAG = /<\/?[A-Za-z][^>]*>/;

interface Line {
    readonly number: number;
    readonly text: string;
}

class OutlineBuilder {
    readonly nodes: MermaidOutlineNode[] = [];
    readonly edges: MermaidOutlineEdge[] = [];
    readonly groups: MermaidOutlineGroup[] = [];
    readonly classDefs: string[] = [];
    readonly structureErrors: string[] = [];
    readonly styleViolations: MermaidStyleViolation[] = [];
    private readonly nodeIndex = new Map<string, number>();
    private readonly pendingClasses = new Map<string, string[]>();
    private readonly references: Array<{id: string; line: number}> = [];

    constructor(readonly dialect: MermaidDialect | null, readonly header: string | null) {}

    violation(code: MermaidStyleViolationCode, message: string, line: number | null): void {
        this.styleViolations.push({code, message, line});
    }

    declare(node: MermaidOutlineNode, line: number, quoted: boolean): void {
        if (!VALID_ID.test(node.id)) {
            this.violation('invalid_id', `id "${node.id}" must match [a-z][a-z0-9_]*`, line);
        }
        if (!quoted) {
            this.violation('unquoted_label', `label of "${node.id}" must be quoted`, line);
        }
        this.checkLabel(node.id, node.label, line);
        const existing = this.nodeIndex.get(node.id);
        if (existing !== undefined) {
            this.violation('duplicate_declaration', `"${node.id}" is declared more than once`, line);
            return;
        }
        this.nodeIndex.set(node.id, this.nodes.length);
        this.nodes.push({...node, classes: [...node.classes, ...(this.pendingClasses.get(node.id) ?? [])]});
        this.pendingClasses.delete(node.id);
    }

    checkLabel(id: string, label: string, line: number): void {
        if (HTML_TAG.test(label)) {
            this.violation('html_label', `label of "${id}" contains HTML`, line);
        }
        if (label.length > MAX_MERMAID_LABEL_LENGTH) {
            this.violation('label_too_long', `label of "${id}" is longer than ${MAX_MERMAID_LABEL_LENGTH} characters`, line);
        }
    }

    has(id: string): boolean {
        return this.nodeIndex.has(id);
    }

    reference(id: string, line: number): void {
        if (id !== MERMAID_STATE_TERMINAL) this.references.push({id, line});
    }

    addClasses(id: string, classes: readonly string[]): void {
        const index = this.nodeIndex.get(id);
        if (index === undefined) {
            this.pendingClasses.set(id, [...(this.pendingClasses.get(id) ?? []), ...classes]);
            return;
        }
        const node = this.nodes[index];
        this.nodes[index] = {...node, classes: [...node.classes, ...classes]};
    }

    build(): MermaidOutline {
        const groupIds = new Set(this.groups.map(({id}) => id));
        const reported = new Set<string>();
        for (const {id, line} of this.references) {
            if (this.nodeIndex.has(id) || groupIds.has(id) || reported.has(id)) continue;
            reported.add(id);
            this.violation('undeclared_id', `"${id}" is used without a declaration line`, line);
        }
        for (const id of this.pendingClasses.keys()) {
            if (groupIds.has(id) || reported.has(id)) continue;
            this.violation('undeclared_id', `class is applied to undeclared "${id}"`, null);
        }
        return {
            dialect: this.dialect,
            header: this.header,
            nodes: this.nodes,
            edges: this.edges,
            groups: this.groups,
            classDefs: this.classDefs,
            structureErrors: this.structureErrors,
            styleViolations: this.styleViolations,
        };
    }
}

/**
 * Extracts the declared structure of the Mermaid subset the task-analysis
 * diagram catalog mandates. It is not a Mermaid parser: anything outside the
 * subset is reported instead of interpreted.
 */
export function outlineMermaid(source: string): MermaidOutline {
    const lines: Line[] = [];
    const raw = source.replace(/\r\n?/g, '\n').split('\n');
    let initDirective: number | null = null;
    for (const [index, text] of raw.entries()) {
        const trimmed = text.trim();
        if (trimmed.startsWith('%%{')) {
            initDirective ??= index + 1;
            continue;
        }
        if (trimmed.length === 0 || trimmed.startsWith('%%')) continue;
        lines.push({number: index + 1, text: trimmed.replace(/;+$/, '').trim()});
    }
    const [first, ...body] = lines;
    const parsedHeader = first === undefined ? null : parseHeader(first.text);
    const builder = new OutlineBuilder(parsedHeader?.dialect ?? null, first?.text ?? null);
    if (initDirective !== null) {
        builder.violation('init_directive', '%%{init}%% directives are not allowed', initDirective);
    }
    if (parsedHeader === null) {
        builder.structureErrors.push(
            `unsupported diagram header "${first?.text ?? ''}"; use flowchart, sequenceDiagram, stateDiagram-v2, erDiagram or classDiagram`,
        );
        return builder.build();
    }
    const parse = {
        flowchart: parseFlowchart,
        sequenceDiagram: parseSequence,
        'stateDiagram-v2': parseState,
        erDiagram: parseEr,
        classDiagram: parseClassDiagram,
    }[parsedHeader.dialect];
    parse(body, builder);
    return builder.build();
}

function parseHeader(text: string): {dialect: MermaidDialect} | null {
    if (/^(flowchart|graph)(\s+(TB|TD|BT|LR|RL))?$/.test(text)) return {dialect: 'flowchart'};
    if (text === 'sequenceDiagram') return {dialect: 'sequenceDiagram'};
    if (text === 'stateDiagram-v2') return {dialect: 'stateDiagram-v2'};
    if (text === 'erDiagram') return {dialect: 'erDiagram'};
    if (text === 'classDiagram') return {dialect: 'classDiagram'};
    return null;
}

function rejectCommon(line: Line, builder: OutlineBuilder): boolean {
    if (/^click\s/.test(line.text)) {
        builder.violation('click', 'click handlers are not allowed', line.number);
        return true;
    }
    return false;
}

function isIgnoredStatement(text: string, builder: OutlineBuilder): boolean {
    const classDef = /^classDef\s+([A-Za-z_][\w-]*)\s/.exec(text);
    if (classDef !== null) {
        builder.classDefs.push(classDef[1]);
        return true;
    }
    return /^(style|linkStyle|direction|accTitle|accDescr|title)\b/.test(text);
}

function applyClassStatement(text: string, builder: OutlineBuilder): boolean {
    const match = /^class\s+([A-Za-z0-9_,\s]+?)\s+([A-Za-z_][\w-]*)$/.exec(text);
    if (match === null) return false;
    for (const id of match[1].split(',').map((part) => part.trim()).filter((part) => part.length > 0)) {
        builder.addClasses(id, [match[2]]);
    }
    return true;
}

interface ShapeSpec {
    readonly open: string;
    readonly close: string;
    readonly shape: MermaidNodeShape;
}

const SHAPES: readonly ShapeSpec[] = [
    {open: '(((', close: ')))', shape: 'circle'},
    {open: '([', close: '])', shape: 'stadium'},
    {open: '((', close: '))', shape: 'circle'},
    {open: '[(', close: ')]', shape: 'cylinder'},
    {open: '[[', close: ']]', shape: 'subroutine'},
    {open: '[/', close: '/]', shape: 'parallelogram'},
    {open: '[\\', close: '\\]', shape: 'parallelogram'},
    {open: '{{', close: '}}', shape: 'hexagon'},
    {open: '(', close: ')', shape: 'rounded'},
    {open: '[', close: ']', shape: 'rect'},
    {open: '{', close: '}', shape: 'decision'},
    {open: '>', close: ']', shape: 'asymmetric'},
];

interface NodeToken {
    readonly id: string;
    readonly label: string | null;
    readonly quoted: boolean;
    readonly shape: MermaidNodeShape;
    readonly classes: readonly string[];
}

interface Cursor {
    readonly text: string;
    position: number;
}

function skipSpaces(cursor: Cursor): void {
    while (cursor.position < cursor.text.length && /\s/.test(cursor.text[cursor.position])) cursor.position += 1;
}

function readNode(cursor: Cursor): NodeToken | null {
    skipSpaces(cursor);
    const idMatch = new RegExp(`^${ID_SOURCE}`).exec(cursor.text.slice(cursor.position));
    if (idMatch === null) return null;
    cursor.position += idMatch[0].length;
    let label: string | null = null;
    let quoted = false;
    let shape: MermaidNodeShape = 'bare';
    const rest = cursor.text.slice(cursor.position);
    const spec = SHAPES.find(({open}) => rest.startsWith(open));
    if (spec !== undefined) {
        const afterOpen = cursor.position + spec.open.length;
        let labelEnd: number;
        if (cursor.text[afterOpen] === '"') {
            const closingQuote = cursor.text.indexOf('"', afterOpen + 1);
            if (closingQuote < 0) return null;
            label = cursor.text.slice(afterOpen + 1, closingQuote);
            quoted = true;
            labelEnd = closingQuote + 1;
        } else {
            const close = cursor.text.indexOf(spec.close, afterOpen);
            if (close < 0) return null;
            label = cursor.text.slice(afterOpen, close).trim();
            labelEnd = close;
        }
        if (!cursor.text.startsWith(spec.close, labelEnd)) return null;
        cursor.position = labelEnd + spec.close.length;
        shape = spec.shape;
    }
    const classes: string[] = [];
    let classMatch: RegExpExecArray | null;
    while ((classMatch = /^:::([A-Za-z_][\w-]*)/.exec(cursor.text.slice(cursor.position))) !== null) {
        classes.push(classMatch[1]);
        cursor.position += classMatch[0].length;
    }
    return {id: idMatch[0], label, quoted, shape, classes};
}

function readNodeGroup(cursor: Cursor): NodeToken[] | null {
    const nodes: NodeToken[] = [];
    for (;;) {
        const node = readNode(cursor);
        if (node === null) return null;
        nodes.push(node);
        skipSpaces(cursor);
        if (cursor.text[cursor.position] !== '&') return nodes;
        cursor.position += 1;
    }
}

const FLOW_ARROW_WITH_TEXT = /^(?:--|==|-\.)\s*([^\s|>-][^|]*?)\s*(?:-{2,}[->ox]|={2,}[=>ox]|\.-[>ox]?)/;
const FLOW_ARROW = /^<?(?:-{2,}[->ox]|={2,}[=>ox]|-\.+-[>ox]?|~~~)/;

function readArrow(cursor: Cursor): {label: string | null} | null {
    skipSpaces(cursor);
    const rest = cursor.text.slice(cursor.position);
    const plain = FLOW_ARROW.exec(rest);
    if (plain !== null) {
        cursor.position += plain[0].length;
        const pipe = /^\s*\|([^|]*)\|/.exec(cursor.text.slice(cursor.position));
        if (pipe === null) return {label: null};
        cursor.position += pipe[0].length;
        return {label: unquote(pipe[1].trim())};
    }
    const withText = FLOW_ARROW_WITH_TEXT.exec(rest);
    if (withText !== null) {
        cursor.position += withText[0].length;
        return {label: unquote(withText[1].trim())};
    }
    return null;
}

function unquote(value: string): string {
    return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

function parseFlowchart(body: readonly Line[], builder: OutlineBuilder): void {
    const groupStack: string[] = [];
    for (const line of body) {
        if (rejectCommon(line, builder) || isIgnoredStatement(line.text, builder)) continue;
        if (applyClassStatement(line.text, builder)) continue;
        const subgraph = new RegExp(`^subgraph\\s+(${ID_SOURCE})\\s*(?:\\[\\s*("?)([^\\]"]*)\\2\\s*\\])?$`).exec(line.text);
        if (subgraph !== null) {
            const label = subgraph[3] ?? subgraph[1];
            if (subgraph[3] !== undefined) builder.checkLabel(subgraph[1], label, line.number);
            builder.groups.push({id: subgraph[1], label, parent: groupStack.at(-1) ?? null});
            groupStack.push(subgraph[1]);
            continue;
        }
        if (/^subgraph\b/.test(line.text)) {
            builder.violation('invalid_id', 'subgraph must be declared as subgraph id["Label"]', line.number);
            groupStack.push(`#${line.number}`);
            continue;
        }
        if (line.text === 'end') {
            if (groupStack.pop() === undefined) builder.structureErrors.push(`line ${line.number}: "end" without subgraph`);
            continue;
        }
        parseFlowStatement(line, builder, groupStack.at(-1) ?? null);
    }
    if (groupStack.length > 0) builder.structureErrors.push(`${groupStack.length} subgraph block(s) are not closed`);
}

function parseFlowStatement(line: Line, builder: OutlineBuilder, group: string | null): void {
    const cursor: Cursor = {text: line.text, position: 0};
    const first = readNodeGroup(cursor);
    if (first === null) {
        builder.violation('unparsed_line', `line is outside the supported flowchart subset: ${line.text}`, line.number);
        return;
    }
    const chain: Array<{nodes: NodeToken[]; label: string | null}> = [{nodes: first, label: null}];
    for (;;) {
        skipSpaces(cursor);
        if (cursor.position >= cursor.text.length) break;
        const arrow = readArrow(cursor);
        const next = arrow === null ? null : readNodeGroup(cursor);
        if (arrow === null || next === null) {
            builder.violation('unparsed_line', `line is outside the supported flowchart subset: ${line.text}`, line.number);
            return;
        }
        chain.push({nodes: next, label: arrow.label});
    }
    if (chain.length === 1 && first.length === 1) {
        const [node] = first;
        if (node.label === null) {
            if (node.classes.length > 0) {
                builder.addClasses(node.id, node.classes);
                builder.reference(node.id, line.number);
            } else {
                builder.violation('unquoted_label', `node "${node.id}" is declared without a label`, line.number);
            }
            return;
        }
        builder.declare({id: node.id, label: node.label, shape: node.shape, classes: node.classes, group}, line.number, node.quoted);
        return;
    }
    for (const {nodes} of chain) {
        for (const node of nodes) {
            if (node.label !== null) {
                builder.violation('inline_declaration', `declare "${node.id}" on its own line instead of inside an edge`, line.number);
                if (!builder.has(node.id)) {
                    builder.declare({id: node.id, label: node.label, shape: node.shape, classes: node.classes, group}, line.number, node.quoted);
                }
            } else {
                if (node.classes.length > 0) builder.addClasses(node.id, node.classes);
                builder.reference(node.id, line.number);
            }
        }
    }
    for (let index = 1; index < chain.length; index += 1) {
        for (const from of chain[index - 1].nodes) {
            for (const to of chain[index].nodes) {
                builder.edges.push({from: from.id, to: to.id, label: chain[index].label});
            }
        }
    }
}

const SEQUENCE_OPENERS = new Set(['alt', 'opt', 'loop', 'par', 'critical', 'break', 'rect', 'box']);
const SEQUENCE_MIDDLES: Readonly<Record<string, readonly string[]>> = {
    else: ['alt'],
    and: ['par'],
    option: ['critical'],
};

function parseSequence(body: readonly Line[], builder: OutlineBuilder): void {
    const blocks: string[] = [];
    const participant = new RegExp(`^(participant|actor)\\s+(${ID_SOURCE})(?:\\s+as\\s+(.+))?$`);
    const message = new RegExp(`^(${ID_SOURCE})\\s*(-{1,2}>>|-{1,2}>|-{1,2}x|-{1,2}\\))\\s*[+-]?\\s*(${ID_SOURCE})\\s*:(.*)$`);
    for (const line of body) {
        if (rejectCommon(line, builder) || isIgnoredStatement(line.text, builder) || line.text === 'autonumber') continue;
        const declared = participant.exec(line.text);
        if (declared !== null) {
            const label = declared[3] === undefined ? declared[2] : unquote(declared[3].trim());
            builder.declare({
                id: declared[2],
                label,
                shape: declared[1] === 'actor' ? 'actor' : 'participant',
                classes: [],
                group: null,
            }, line.number, true);
            continue;
        }
        const sent = message.exec(line.text);
        if (sent !== null) {
            builder.reference(sent[1], line.number);
            builder.reference(sent[3], line.number);
            const label = sent[4].trim();
            builder.edges.push({from: sent[1], to: sent[3], label: label.length > 0 ? label : null});
            if (HTML_TAG.test(label)) builder.violation('html_label', 'message label contains HTML', line.number);
            continue;
        }
        const keyword = /^([a-z]+)\b/.exec(line.text)?.[1] ?? '';
        if (SEQUENCE_OPENERS.has(keyword)) {
            blocks.push(keyword);
            continue;
        }
        if (keyword in SEQUENCE_MIDDLES) {
            if (!SEQUENCE_MIDDLES[keyword].includes(blocks.at(-1) ?? '')) {
                builder.structureErrors.push(`line ${line.number}: "${keyword}" outside a matching block`);
            }
            continue;
        }
        if (line.text === 'end') {
            if (blocks.pop() === undefined) builder.structureErrors.push(`line ${line.number}: "end" without an open block`);
            continue;
        }
        const activation = new RegExp(`^(?:activate|deactivate)\\s+(${ID_SOURCE})$`).exec(line.text);
        if (activation !== null) {
            builder.reference(activation[1], line.number);
            continue;
        }
        const note = new RegExp(`^[Nn]ote\\s+(?:over|left of|right of)\\s+(${ID_SOURCE})(?:\\s*,\\s*(${ID_SOURCE}))?\\s*:`).exec(line.text);
        if (note !== null) {
            builder.reference(note[1], line.number);
            if (note[2] !== undefined) builder.reference(note[2], line.number);
            continue;
        }
        builder.violation('unparsed_line', `line is outside the supported sequenceDiagram subset: ${line.text}`, line.number);
    }
    if (blocks.length > 0) builder.structureErrors.push(`${blocks.length} block(s) (${blocks.join(', ')}) are not closed with "end"`);
}

function parseState(body: readonly Line[], builder: OutlineBuilder): void {
    const stateRef = `(\\[\\*\\]|${ID_SOURCE})`;
    const transition = new RegExp(`^${stateRef}\\s*-->\\s*${stateRef}(?:\\s*:\\s*(.*))?$`);
    const declaration = new RegExp(`^state\\s+"([^"]*)"\\s+as\\s+(${ID_SOURCE})(?:\\s*:::\\s*([A-Za-z_][\\w-]*))?$`);
    const special = new RegExp(`^state\\s+(${ID_SOURCE})\\s+<<(choice|fork|join)>>$`);
    for (const line of body) {
        if (rejectCommon(line, builder) || isIgnoredStatement(line.text, builder)) continue;
        if (applyClassStatement(line.text, builder)) continue;
        const declared = declaration.exec(line.text);
        if (declared !== null) {
            builder.declare({
                id: declared[2],
                label: declared[1],
                shape: 'state',
                classes: declared[3] === undefined ? [] : [declared[3]],
                group: null,
            }, line.number, true);
            continue;
        }
        const pseudo = special.exec(line.text);
        if (pseudo !== null) {
            builder.declare({id: pseudo[1], label: pseudo[2], shape: 'choice', classes: [], group: null}, line.number, true);
            continue;
        }
        const moved = transition.exec(line.text);
        if (moved !== null) {
            builder.reference(moved[1], line.number);
            builder.reference(moved[2], line.number);
            const label = moved[3]?.trim() ?? '';
            if (HTML_TAG.test(label)) builder.violation('html_label', 'transition label contains HTML', line.number);
            builder.edges.push({from: moved[1], to: moved[2], label: label.length > 0 ? label : null});
            continue;
        }
        if (/^state\s.*\{$/.test(line.text) || line.text === '}') {
            builder.violation('unsupported_construct', 'composite states are not supported; flatten the lifecycle', line.number);
            continue;
        }
        if (/^note\b/.test(line.text) || /^end note$/.test(line.text)) continue;
        builder.violation('unparsed_line', `line is outside the supported stateDiagram-v2 subset: ${line.text}`, line.number);
    }
}

function parseEr(body: readonly Line[], builder: OutlineBuilder): void {
    const entity = new RegExp(`^(${ID_SOURCE})(?:\\s*\\[\\s*("?)([^\\]"]*)\\2\\s*\\])?\\s*(\\{)?$`);
    const relation = new RegExp(`^(${ID_SOURCE})\\s+([|}o]{2}(?:--|\\.\\.)[|{o]{2})\\s+(${ID_SOURCE})\\s*:\\s*(.+)$`);
    let inBlock = false;
    for (const line of body) {
        if (inBlock) {
            if (line.text === '}') inBlock = false;
            continue;
        }
        if (rejectCommon(line, builder) || isIgnoredStatement(line.text, builder)) continue;
        const related = relation.exec(line.text);
        if (related !== null) {
            builder.reference(related[1], line.number);
            builder.reference(related[3], line.number);
            builder.edges.push({from: related[1], to: related[3], label: unquote(related[4].trim())});
            continue;
        }
        const declared = entity.exec(line.text);
        if (declared !== null) {
            builder.declare({
                id: declared[1],
                label: declared[3] ?? declared[1],
                shape: 'entity',
                classes: [],
                group: null,
            }, line.number, declared[2] === '"');
            inBlock = declared[4] === '{';
            continue;
        }
        builder.violation('unparsed_line', `line is outside the supported erDiagram subset: ${line.text}`, line.number);
    }
    if (inBlock) builder.structureErrors.push('an entity attribute block is not closed');
}

function parseClassDiagram(body: readonly Line[], builder: OutlineBuilder): void {
    const declaration = new RegExp(`^class\\s+(${ID_SOURCE})(?:\\s*\\[\\s*("?)([^\\]"]*)\\2\\s*\\])?\\s*(\\{)?$`);
    const relation = new RegExp(
        `^(${ID_SOURCE})\\s*(?:"[^"]*"\\s*)?(<\\|--|\\*--|o--|<--|--\\|>|--\\*|--o|-->|--|\\.\\.\\|>|<\\|\\.\\.|\\.\\.>|<\\.\\.|\\.\\.)\\s*(?:"[^"]*"\\s*)?(${ID_SOURCE})(?:\\s*:\\s*(.*))?$`,
    );
    const member = new RegExp(`^(${ID_SOURCE})\\s*:\\s*.+$`);
    let inBlock = false;
    for (const line of body) {
        if (inBlock) {
            if (line.text === '}') inBlock = false;
            continue;
        }
        if (rejectCommon(line, builder) || isIgnoredStatement(line.text, builder)) continue;
        const declared = declaration.exec(line.text);
        if (declared !== null) {
            builder.declare({
                id: declared[1],
                label: declared[3] ?? declared[1],
                shape: 'entity',
                classes: [],
                group: null,
            }, line.number, declared[2] === '"');
            inBlock = declared[4] === '{';
            continue;
        }
        const related = relation.exec(line.text);
        if (related !== null) {
            builder.reference(related[1], line.number);
            builder.reference(related[3], line.number);
            const label = related[4]?.trim() ?? '';
            builder.edges.push({from: related[1], to: related[3], label: label.length > 0 ? label : null});
            continue;
        }
        const field = member.exec(line.text);
        if (field !== null) {
            builder.reference(field[1], line.number);
            continue;
        }
        builder.violation('unparsed_line', `line is outside the supported classDiagram subset: ${line.text}`, line.number);
    }
    if (inBlock) builder.structureErrors.push('a class body is not closed');
}
