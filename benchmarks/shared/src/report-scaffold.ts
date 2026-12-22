export function escapeHtml(value: string): string {
    return value
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&#39;');
}

const BASE_STYLE = `
:root {
    color-scheme: light dark;
    --bg: #ffffff;
    --fg: #1b1b1f;
    --muted: #5b5b66;
    --line: #d8d8e0;
    --accent: #2b5fd9;
}
@media (prefers-color-scheme: dark) {
    :root {
        --bg: #16161a;
        --fg: #e9e9ef;
        --muted: #a0a0ad;
        --line: #33333d;
        --accent: #7aa2ff;
    }
}
body {
    margin: 0;
    padding: 24px;
    background: var(--bg);
    color: var(--fg);
    font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
}
h1, h2, h3 { line-height: 1.25; }
a { color: var(--accent); }
.muted { color: var(--muted); }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td {
    border-bottom: 1px solid var(--line);
    padding: 6px 10px;
    text-align: left;
    vertical-align: top;
}
th { font-weight: 600; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
pre { overflow-x: auto; }
`.trim();

export function renderHtmlDocument(input: {
    title: string;
    style?: string;
    body: string;
}): string {
    return [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>${escapeHtml(input.title)}</title>`,
        `<style>${BASE_STYLE}${input.style === undefined ? '' : `\n${input.style}`}</style>`,
        '</head>',
        '<body>',
        input.body,
        '</body>',
        '</html>',
        '',
    ].join('\n');
}

export function renderTable(input: {
    columns: readonly string[];
    rows: readonly (readonly string[])[];
}): string {
    const head = input.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('');
    const body = input.rows
        .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
        .join('\n');
    return [
        '<div class="table-wrap">',
        '<table>',
        `<thead><tr>${head}</tr></thead>`,
        `<tbody>${body === '' ? '' : `\n${body}\n`}</tbody>`,
        '</table>',
        '</div>',
    ].join('\n');
}

export function paginateRecords<T>(
    records: readonly T[],
    perPage: number,
): readonly (readonly T[])[] {
    if (!Number.isInteger(perPage) || perPage <= 0) {
        throw new Error(`perPage must be a positive integer, got ${String(perPage)}`);
    }
    if (records.length === 0) return [];
    const pages: T[][] = [];
    for (let index = 0; index < records.length; index += perPage) {
        pages.push(records.slice(index, index + perPage));
    }
    return pages;
}
