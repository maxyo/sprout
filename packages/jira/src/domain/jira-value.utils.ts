import {
    type JsonRecord,
} from '../contracts/common';

function asRecord(value: unknown): JsonRecord {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function recordArray(value: unknown): JsonRecord[] {
    return Array.isArray(value) ? value.map(asRecord) : [];
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readStringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item) => typeof item === 'string').map((item) => item.trim())
            .filter((item) => item.length > 0)
        : [];
}

function readNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readNumberOrString(value: unknown): number | string | null {
    return readNumber(value) ?? readString(value);
}

function extractAdfText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(extractAdfText).filter(Boolean).join('\n');
    if (!value || typeof value !== 'object') return '';
    const source = asRecord(value);
    const direct = readString(source.text);
    if (direct) return direct;
    return source.content === undefined ? '' : extractAdfText(source.content);
}

type AdfTextNode = Readonly<{
    type: 'text';
    text: string;
}>;

type AdfParagraphNode = Readonly<{
    type: 'paragraph';
    content: readonly AdfTextNode[];
}>;

type AdfDocument = Readonly<{
    type: 'doc';
    version: 1;
    content: readonly AdfParagraphNode[];
}>;

function buildAdfDocument(text: string): AdfDocument {
    const paragraphs = text.split(/\r?\n/u);
    return {
        type: 'doc',
        version: 1,
        content: paragraphs.map((paragraph) => ({
            type: 'paragraph',
            content: paragraph.length === 0 ? [] : [{type: 'text', text: paragraph}],
        })),
    };
}

function normalizeComparableText(value: string): string {
    return value.trim().toLocaleLowerCase().replace(/\s+/gu, ' ');
}

function escapeJql(value: string): string {
    return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
    const seen = new Set();
    const result: string[] = [];
    for (const value of values) {
        const normalized = typeof value === 'string' ? value.trim() : '';
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        result.push(normalized);
    }
    return result;
}

function sameText(left: string, right: string): boolean {
    return normalizeComparableText(left) === normalizeComparableText(right);
}

function normalizedComparableUrl(value: unknown): string {
    try {
        const url = new URL(String(value));
        url.hash = '';
        return url.toString().replace(/\/+$/u, '').toLocaleLowerCase();
    } catch {
        return '';
    }
}

export {
    asRecord,
    buildAdfDocument,
    escapeJql,
    extractAdfText,
    normalizeComparableText,
    normalizedComparableUrl,
    readNumber,
    readNumberOrString,
    readString,
    readStringArray,
    recordArray,
    sameText,
    uniqueStrings,
};

export type {AdfDocument};
