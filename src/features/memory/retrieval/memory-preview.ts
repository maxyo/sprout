import type {MemoryNode, MemorySearchHit} from '../memory.contracts';
import type {MemoryEntityDefinition} from '../memory-graph-schema';

export const MEMORY_PREVIEW_DETAILS = ['title', 'summary'] as const;

export type MemoryPreviewDetail = typeof MEMORY_PREVIEW_DETAILS[number];

const MAX_PREVIEW_TITLE_CHARS = 240;
const MAX_PREVIEW_SUMMARY_CHARS = 800;

export function projectMemoryPreviewHits(
    hits: readonly MemorySearchHit[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    detail: MemoryPreviewDetail,
): readonly MemorySearchHit[] {
    return Object.freeze(hits.flatMap((hit) => {
        const entity = entities.get(hit.entity);
        if (entity === undefined) return [];
        const data = previewData(hit, entity, detail);
        if (data === null) return [];
        const {snippet: _snippet, ...withoutSnippet} = hit;
        return [Object.freeze({...withoutSnippet, data})];
    }));
}

export function projectMemoryPreviewNodes(
    nodes: readonly MemoryNode[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    detail: MemoryPreviewDetail,
): readonly MemoryNode[] {
    return Object.freeze(nodes.flatMap((node) => {
        const entity = entities.get(node.entity);
        if (entity === undefined) return [];
        const data = previewData(node, entity, detail);
        return data === null ? [] : [Object.freeze({...node, data})];
    }));
}

export function memoryPreviewTraceFields(detail: MemoryPreviewDetail): readonly string[] {
    return detail === 'title'
        ? Object.freeze(['title'])
        : Object.freeze(['title', 'summary']);
}

function previewData(
    node: MemoryNode,
    entity: MemoryEntityDefinition,
    detail: MemoryPreviewDetail,
): Record<string, string> | null {
    const preview = entity.preview;
    if (preview === null) return null;
    const title = preview.title.kind === 'claim'
        ? boundedText(node.system.claimTitle, MAX_PREVIEW_TITLE_CHARS)
        : boundedText(node.data[preview.title.field], MAX_PREVIEW_TITLE_CHARS);
    if (title === null) return null;
    if (detail === 'title' || preview.summaryField === undefined) {
        return Object.freeze({title});
    }
    const summary = boundedText(node.data[preview.summaryField], MAX_PREVIEW_SUMMARY_CHARS);
    return summary === null
        ? Object.freeze({title})
        : Object.freeze({title, summary});
}

function boundedText(value: unknown, maxChars: number): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.replace(/\s+/gu, ' ').trim();
    if (normalized.length === 0) return null;
    return normalized.length <= maxChars
        ? normalized
        : `${normalized.slice(0, maxChars - 1)}…`;
}
