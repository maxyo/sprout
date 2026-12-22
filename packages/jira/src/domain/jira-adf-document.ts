import {type JsonRecord} from '../contracts/common';
import {asRecord, buildAdfDocument, extractAdfText} from './jira-value.utils';

/**
 * Atlassian Document Format beyond a plain paragraph.
 *
 * The node shapes here follow `@atlaskit/adf-schema`, which is stricter than
 * the prose documentation: `expand.attrs` allows only `title` and `localId`
 * and rejects anything else, `text.text` must be non-empty, and `expand`,
 * every list and every list item must carry at least one child. A document
 * that breaks any of those is refused by Jira with an opaque 400, so the
 * builders below drop empty content rather than emit it.
 */

const SPROUT_PLAN_MARKER = '[sprout:technical-plan]';
const SPROUT_PLAN_LOCAL_ID = 'sprout-technical-plan';
const SPROUT_PLAN_TITLE = 'Sprout: technical plan';
const SPROUT_PROGRESS_MARKER = '[sprout:development-progress]';
const SPROUT_PROGRESS_LOCAL_ID = 'sprout-development-progress';

type AdfTextRun = Readonly<{text: string; strong?: boolean}>;

type AdfBlock =
    | Readonly<{kind: 'heading'; level: number; text: string}>
    | Readonly<{kind: 'paragraph'; runs: readonly AdfTextRun[]}>
    | Readonly<{kind: 'bulletList'; items: readonly (readonly AdfTextRun[])[]}>
    | Readonly<{kind: 'orderedList'; items: readonly (readonly AdfTextRun[])[]}>;

function textNode(run: AdfTextRun): JsonRecord {
    return run.strong
        ? {type: 'text', text: run.text, marks: [{type: 'strong'}]}
        : {type: 'text', text: run.text};
}

/**
 * Text nodes may not be empty, so blank runs are dropped rather than rendered.
 * Whitespace inside a run that says something is kept; a run that says nothing
 * at all carries no spacing worth an invalid document. A run set that reduces
 * to nothing yields no inline content, which is the one place ADF allows
 * emptiness — an empty paragraph.
 */
function inlineContent(runs: readonly AdfTextRun[]): JsonRecord[] {
    return runs
        .map((run) => ({...run, text: run.text.replace(/\r/gu, '')}))
        .filter((run) => run.text.trim().length > 0)
        .map(textNode);
}

function paragraphNode(runs: readonly AdfTextRun[]): JsonRecord {
    return {type: 'paragraph', content: inlineContent(runs)};
}

function listNode(
    type: 'bulletList' | 'orderedList',
    items: readonly (readonly AdfTextRun[])[],
): JsonRecord | null {
    const listItems = items
        .map((item) => inlineContent(item))
        .filter((content) => content.length > 0)
        .map((content) => ({
            type: 'listItem',
            content: [{type: 'paragraph', content}],
        }));
    return listItems.length === 0 ? null : {type, content: listItems};
}

function headingNode(level: number, text: string): JsonRecord | null {
    const content = inlineContent([{text}]);
    if (content.length === 0) return null;
    return {
        type: 'heading',
        attrs: {level: Math.min(6, Math.max(1, Math.trunc(level)))},
        content,
    };
}

function renderBlock(block: AdfBlock): JsonRecord | null {
    switch (block.kind) {
        case 'heading':
            return headingNode(block.level, block.text);
        case 'paragraph':
            return paragraphNode(block.runs);
        case 'bulletList':
            return listNode('bulletList', block.items);
        case 'orderedList':
            return listNode('orderedList', block.items);
    }
}

function renderBlocks(blocks: readonly AdfBlock[]): JsonRecord[] {
    return blocks
        .map(renderBlock)
        .filter((node): node is JsonRecord => node !== null);
}

/**
 * The collapsible block Sprout owns inside an issue description.
 *
 * It carries two independent identities. `attrs.localId` is the machine key,
 * but nothing guarantees Jira preserves a client-supplied one across an editor
 * round trip; the trailing marker paragraph survives that, and in turn a human
 * editing inside the block can delete it. Either one is enough to recognise the
 * block, and inventing a third attribute is not an option — the schema rejects
 * unknown `expand` attrs outright.
 */
function buildSproutExpandNode(blocks: readonly AdfBlock[]): JsonRecord {
    const content = renderBlocks(blocks);
    content.push(paragraphNode([{text: SPROUT_PLAN_MARKER}]));
    return {
        type: 'expand',
        attrs: {title: SPROUT_PLAN_TITLE, localId: SPROUT_PLAN_LOCAL_ID},
        content,
    };
}

function isSproutExpand(node: unknown): boolean {
    const record = asRecord(node);
    if (record.type !== 'expand') return false;
    return asRecord(record.attrs).localId === SPROUT_PLAN_LOCAL_ID
        || extractAdfText(record).includes(SPROUT_PLAN_MARKER);
}

function buildSproutProgressExpand(text: string, mergeRequestUrl: string | null): JsonRecord {
    const content = text.split('\n').filter(line => line.trim().length > 0)
        .map(line => paragraphNode([{text: line}]));
    if (mergeRequestUrl !== null) {
        content.push({type: 'paragraph', content: [{type: 'text', text: mergeRequestUrl,
            marks: [{type: 'link', attrs: {href: mergeRequestUrl}}]}]});
    }
    content.push(paragraphNode([{text: SPROUT_PROGRESS_MARKER}]));
    return {type: 'expand', attrs: {title: 'Sprout: development progress', localId: SPROUT_PROGRESS_LOCAL_ID}, content};
}

function isSproutProgressExpand(node: unknown): boolean {
    const record = asRecord(node);
    return record.type === 'expand' && (asRecord(record.attrs).localId === SPROUT_PROGRESS_LOCAL_ID
        || extractAdfText(record).includes(SPROUT_PROGRESS_MARKER));
}

function emptyDocument(): JsonRecord {
    return {type: 'doc', version: 1, content: []};
}

/**
 * A description as Jira may actually hand it back: an ADF document, a plain
 * string on older payloads, or nothing at all. Anything that is not a `doc`
 * carries no Sprout block by construction.
 */
function documentContent(description: unknown): JsonRecord[] | null {
    const record = asRecord(description);
    const content = record.content;
    if (record.type !== 'doc' || !Array.isArray(content)) return null;
    return (content as unknown[]).map(asRecord);
}

/**
 * Removes every Sprout block from a description.
 *
 * Total by design: this runs on the read path, where a duplicated or
 * hand-mangled block is a cosmetic problem that must not stop the issue from
 * being read at all.
 */
function stripSproutExpands(description: unknown): Readonly<{doc: JsonRecord; removed: number}> {
    const content = documentContent(description);
    if (content === null) {
        return {doc: emptyDocument(), removed: 0};
    }
    const kept = content.filter((node) => !isSproutExpand(node) && !isSproutProgressExpand(node));
    const source = asRecord(description);
    return {
        doc: {...source, type: 'doc', version: source.version ?? 1, content: kept},
        removed: content.length - kept.length,
    };
}

type SpliceResult =
    | Readonly<{ok: true; doc: JsonRecord; existing: JsonRecord | null}>
    | Readonly<{ok: false; reason: 'multiple_blocks'; matches: number}>;

/**
 * Puts the Sprout block into a description without disturbing anything else.
 *
 * Every foreign top-level node is carried over verbatim, an existing block is
 * replaced where it already stands, and a missing one is appended at the end so
 * the human statement of the task stays first. Two blocks are refused rather
 * than guessed at: picking one would silently orphan the other.
 */
function spliceSproutExpand(description: unknown, expandNode: JsonRecord): SpliceResult {
    return spliceOwnedExpand(description, expandNode, isSproutExpand);
}

function spliceSproutProgressExpand(description: unknown, expandNode: JsonRecord): SpliceResult {
    const document = typeof description === 'string' ? buildAdfDocument(description) : description;
    return spliceOwnedExpand(document, expandNode, isSproutProgressExpand);
}

function spliceOwnedExpand(description: unknown, expandNode: JsonRecord, matchesNode: (node: unknown) => boolean): SpliceResult {
    const content = documentContent(description) ?? [];
    const matches = content.filter(matchesNode);
    if (matches.length > 1) {
        return {ok: false, reason: 'multiple_blocks', matches: matches.length};
    }
    const existing = matches[0] ?? null;
    const source = asRecord(description);
    const next = existing === null
        ? [...content, expandNode]
        : content.map((node) => (node === existing ? expandNode : node));
    return {
        ok: true,
        doc: {...source, type: 'doc', version: source.version ?? 1, content: next},
        existing,
    };
}

/**
 * Node types that are one line of text each.
 *
 * A list item is a line even though it contains a paragraph, so it is listed
 * here and its children are not walked again — otherwise every bullet would be
 * counted twice.
 */
const ADF_LINE_NODE_TYPES = new Set([
    'blockquote',
    'codeBlock',
    'decisionItem',
    'heading',
    'listItem',
    'paragraph',
    'taskItem',
]);

/**
 * Every text descendant of one node, concatenated in document order.
 *
 * Marks are ignored on purpose: emphasis is not content. A run pair such as
 * "**Title** — description" therefore reads back as the single line the
 * renderer wrote.
 */
function nodeText(node: unknown): string {
    const record = asRecord(node);
    if (record.type === 'text') return typeof record.text === 'string' ? record.text : '';
    const content = record.content;
    if (!Array.isArray(content)) return '';
    return (content as unknown[]).map(nodeText).join('');
}

/**
 * One ADF subtree as plain text lines, one line per block.
 *
 * This is the read side of `renderBlocks`: what a person now sees in the issue,
 * reduced to the same shape `blockTextLines` produces from a plan, so the two
 * can be compared line by line.
 */
function adfTextLines(node: unknown): string[] {
    const record = asRecord(node);
    const type = typeof record.type === 'string' ? record.type : '';
    if (type === 'text') return [typeof record.text === 'string' ? record.text : ''];
    if (ADF_LINE_NODE_TYPES.has(type)) return [nodeText(record)];
    const content = record.content;
    if (!Array.isArray(content)) return [];
    return (content as unknown[]).flatMap(adfTextLines);
}

/**
 * The blocks a renderer produced, as the same plain text lines a published
 * block reads back as. Headings, paragraphs and list items are one line each.
 */
function blockTextLines(blocks: readonly AdfBlock[]): string[] {
    return blocks.flatMap((block) => {
        switch (block.kind) {
            case 'heading':
                return [block.text];
            case 'paragraph':
                return [block.runs.map((run) => run.text).join('')];
            case 'bulletList':
            case 'orderedList':
                return block.items.map((item) => item.map((run) => run.text).join(''));
        }
    });
}

/**
 * The Sprout block's own text as the description carries it now, or `null` when
 * the description carries no such block.
 *
 * `null` is not "the block is empty": nothing can be said about a plan whose
 * block is not in the document, and treating an absent block as an emptied one
 * would report a deleted block as a request to drop every step of the plan.
 *
 * The trailing marker paragraph is dropped — it is Sprout's own recognition
 * token, not a statement of the work, and it appears in no rendering of a plan.
 */
function sproutExpandTextLines(description: unknown): string[] | null {
    const content = documentContent(description);
    if (content === null) return null;
    const block = content.find(isSproutExpand);
    if (block === undefined) return null;
    return adfTextLines(block).filter((line) => !line.includes(SPROUT_PLAN_MARKER));
}

/**
 * Identity of the block's content, ignoring the one attribute Jira may rewrite.
 * Comparing whole documents instead would never match once Jira normalises
 * anything, and the publication would rewrite the description on every run.
 */
function sproutExpandIdentity(node: unknown): string {
    const record = asRecord(node);
    const attrs = asRecord(record.attrs);
    const {localId: _localId, ...comparableAttrs} = attrs;
    return JSON.stringify({...record, attrs: comparableAttrs});
}

function adfJsonSize(node: unknown): number {
    return JSON.stringify(node).length;
}

export {
    adfJsonSize,
    adfTextLines,
    blockTextLines,
    buildSproutExpandNode,
    buildSproutProgressExpand,
    isSproutExpand,
    isSproutProgressExpand,
    renderBlocks,
    SPROUT_PLAN_LOCAL_ID,
    SPROUT_PLAN_MARKER,
    SPROUT_PLAN_TITLE,
    SPROUT_PROGRESS_MARKER,
    SPROUT_PROGRESS_LOCAL_ID,
    spliceSproutExpand,
    spliceSproutProgressExpand,
    sproutExpandIdentity,
    sproutExpandTextLines,
    stripSproutExpands,
};

export type {AdfBlock, AdfTextRun, SpliceResult};
