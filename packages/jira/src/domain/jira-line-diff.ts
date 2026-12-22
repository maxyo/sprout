/**
 * A line-level diff between the plan Sprout rendered and the plan block the
 * issue carries now.
 *
 * It exists for one reader: a small agent that has to say what a person changed
 * in the published plan. That makes two properties non-negotiable. It has to be
 * *deterministic*, because the same edit must produce the same prompt on every
 * run, and it has to be *bounded*, because the diff is model input and a plan
 * block can be sixteen kilobytes of prose.
 *
 * Formatting is not an edit. Comparison runs on normalised lines — trimmed,
 * inner whitespace collapsed, blank lines dropped — so re-wrapping a paragraph
 * in the Jira editor does not read as a rewritten plan. Case is kept: changing
 * a word is an edit even when only its capitalisation moved.
 */

/**
 * How much diff the observation may carry.
 *
 * The budget is charged in characters rather than lines because the consumer is
 * a token budget, not a screen. A diff that overruns it is cut with the cut
 * declared: an agent told it is reading a fragment can say so, one handed a
 * silently shortened diff would report the missing half as unchanged.
 */
const DIFF_CHAR_BUDGET = 12_000;

const TRUNCATION_LINE = '…(truncated)';

/**
 * Unchanged lines kept around each change, so a changed step reads as a change
 * to *that* step rather than as an anonymous line.
 */
const DIFF_CONTEXT_LINES = 2;

/**
 * Lines compared per side. The LCS table is quadratic, and the rendered block
 * is already capped at 16 000 characters of ADF, so this bound is never reached
 * by a real plan — it is here so a hand-mangled description cannot turn an
 * observation into a compute problem.
 */
const DIFF_MAX_LINES = 600;

type LineDiff = Readonly<{edited: boolean; diff: string}>;

type DiffOpKind = 'keep' | 'remove' | 'add';

type DiffOp = Readonly<{kind: DiffOpKind; text: string}>;

const NO_EDITS: LineDiff = {edited: false, diff: ''};

function normalizeDiffLines(lines: readonly string[]): string[] {
    return lines
        .map((line) => line.replace(/\s+/gu, ' ').trim())
        .filter((line) => line.length > 0)
        .slice(0, DIFF_MAX_LINES);
}

/**
 * Longest common subsequence of two line lists, as an edit script.
 *
 * A subsequence diff rather than a positional comparison is what makes an
 * inserted step read as one addition instead of shifting every line after it.
 */
function diffLines(before: readonly string[], after: readonly string[]): DiffOp[] {
    const rows = before.length;
    const columns = after.length;
    // One flat table of (rows + 1) × (columns + 1) common-subsequence lengths.
    const lengths = new Uint32Array((rows + 1) * (columns + 1));
    const at = (row: number, column: number): number => row * (columns + 1) + column;
    for (let row = rows - 1; row >= 0; row -= 1) {
        for (let column = columns - 1; column >= 0; column -= 1) {
            lengths[at(row, column)] = before[row] === after[column]
                ? lengths[at(row + 1, column + 1)] + 1
                : Math.max(lengths[at(row + 1, column)], lengths[at(row, column + 1)]);
        }
    }
    const ops: DiffOp[] = [];
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
        if (before[row] === after[column]) {
            ops.push({kind: 'keep', text: before[row]});
            row += 1;
            column += 1;
            continue;
        }
        // Ties are broken towards the removal, so an edit always reads as the
        // old line followed by the new one.
        if (lengths[at(row + 1, column)] >= lengths[at(row, column + 1)]) {
            ops.push({kind: 'remove', text: before[row]});
            row += 1;
            continue;
        }
        ops.push({kind: 'add', text: after[column]});
        column += 1;
    }
    for (; row < rows; row += 1) ops.push({kind: 'remove', text: before[row]});
    for (; column < columns; column += 1) ops.push({kind: 'add', text: after[column]});
    return ops;
}

const OP_PREFIX: Readonly<Record<DiffOpKind, string>> = {
    keep: ' ',
    remove: '-',
    add: '+',
};

type Hunk = Readonly<{beforeStart: number; afterStart: number; ops: readonly DiffOp[]}>;

/**
 * Groups the edit script into hunks: every change plus the context around it,
 * with runs of untouched plan dropped. A plan whose one step was rewritten then
 * produces a diff about that step rather than a diff about the whole plan.
 */
function toHunks(ops: readonly DiffOp[]): Hunk[] {
    const changed = ops.map((op) => op.kind !== 'keep');
    const included = ops.map((_op, index) => changed
        .slice(Math.max(0, index - DIFF_CONTEXT_LINES), index + DIFF_CONTEXT_LINES + 1)
        .some(Boolean));
    const hunks: Hunk[] = [];
    let beforeLine = 1;
    let afterLine = 1;
    let current: {beforeStart: number; afterStart: number; ops: DiffOp[]} | null = null;
    for (const [index, op] of ops.entries()) {
        if (included[index]) {
            current ??= {beforeStart: beforeLine, afterStart: afterLine, ops: []};
            current.ops.push(op);
        } else if (current !== null) {
            hunks.push(current);
            current = null;
        }
        if (op.kind !== 'add') beforeLine += 1;
        if (op.kind !== 'remove') afterLine += 1;
    }
    if (current !== null) hunks.push(current);
    return hunks;
}

function hunkHeader(hunk: Hunk): string {
    const beforeCount = hunk.ops.filter((op) => op.kind !== 'add').length;
    const afterCount = hunk.ops.filter((op) => op.kind !== 'remove').length;
    const beforeStart = beforeCount === 0 ? 0 : hunk.beforeStart;
    const afterStart = afterCount === 0 ? 0 : hunk.afterStart;
    return `@@ -${beforeStart},${beforeCount} +${afterStart},${afterCount} @@`;
}

/**
 * Renders the hunks, stopping at the budget rather than handing back a diff
 * whose size depends on how much prose the plan happened to contain.
 */
function formatUnifiedDiff(ops: readonly DiffOp[]): string {
    const lines: string[] = [];
    for (const hunk of toHunks(ops)) {
        lines.push(hunkHeader(hunk));
        for (const op of hunk.ops) lines.push(`${OP_PREFIX[op.kind]}${op.text}`);
    }
    const kept: string[] = [];
    let size = 0;
    for (const line of lines) {
        const next = size + line.length + (kept.length === 0 ? 0 : 1);
        if (next > DIFF_CHAR_BUDGET) {
            kept.push(TRUNCATION_LINE);
            return kept.join('\n');
        }
        kept.push(line);
        size = next;
    }
    return kept.join('\n');
}

/**
 * Whether the published plan block still says what the stored plan renders to,
 * and what changed when it does not.
 *
 * `published` is the block's text as the description carries it now, and
 * `rendered` is the same plan run through the renderer that wrote it. Both are
 * normalised before anything is compared, so the answer is about the plan and
 * not about the editor's line breaks.
 */
function comparePlanBlockText(
    rendered: readonly string[],
    published: readonly string[],
): LineDiff {
    const before = normalizeDiffLines(rendered);
    const after = normalizeDiffLines(published);
    if (before.length === after.length && before.every((line, index) => line === after[index])) {
        return NO_EDITS;
    }
    return {edited: true, diff: formatUnifiedDiff(diffLines(before, after))};
}

export {
    comparePlanBlockText,
    DIFF_CHAR_BUDGET,
    diffLines,
    formatUnifiedDiff,
    NO_EDITS,
    normalizeDiffLines,
    TRUNCATION_LINE,
};

export type {LineDiff};
