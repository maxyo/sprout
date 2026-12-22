import type {MemoryDeliveryArtifact} from '../../../shared/contracts/memory-delivery';
import type {
    MemoryLifecycleMarker,
    MemoryNode,
    MemorySearchHit,
} from '../memory.contracts';

/**
 * Renders recall into the compact digest three scm workflows paste into an
 * agent prompt.
 *
 * It used to be `stableJson` of the whole result. That spent most of its
 * budget on structure the model does not read — repeated key names and nested
 * metadata objects — and it had no budget at all, so one
 * verbose entry could push out everything below it or blow the tool result
 * cap. The text form keeps the same information density in roughly a third of
 * the bytes and fills greedily by rank, so what survives truncation is what
 * ranked highest rather than whatever happened to serialize first.
 */

export type MemoryContextRelation = Readonly<{
    source: Readonly<{entity: string; id: string}>;
    relation: string;
    direction: 'out' | 'in';
    node: MemoryNode;
}>;

export type MemoryContextRenderRequest = Readonly<{
    hits: readonly MemorySearchHit[];
    relations?: readonly MemoryContextRelation[];
    lifecycleMarkers?: readonly MemoryLifecycleMarker[];
    maxBytes: number;
}>;

const EMPTY_CONTEXT = 'No memory entries matched.';

/**
 * The digest is one of several inputs in a tool result, so it may claim only a
 * quarter of what the whole result is allowed to be.
 */
export function resolveMemoryContextBudget(
    configured: number,
    toolResultMaxBytes: number,
): number {
    return Math.max(0, Math.min(configured, Math.floor(toolResultMaxBytes / 4)));
}

export function renderMemoryContext(request: MemoryContextRenderRequest): string {
    return renderMemoryContextWithReferences(request).text;
}

export function renderMemoryContextWithReferences(request: MemoryContextRenderRequest): MemoryDeliveryArtifact {
    if (
        request.hits.length === 0
        && (request.relations ?? []).length === 0
        && (request.lifecycleMarkers ?? []).length === 0
    ) {
        return {text: truncateUtf8(EMPTY_CONTEXT, request.maxBytes), references: []};
    }

    const blocks = [
        ...groupLifecycleMarkers(request.lifecycleMarkers ?? []),
        ...request.hits.map((hit) => ({text: renderHit(hit), references: [{entity: hit.entity, id: hit.id}]})),
        ...groupRelations(request.relations ?? []),
    ];
    return fillWithinBudget(blocks, request.maxBytes);
}

function groupLifecycleMarkers(markers: readonly MemoryLifecycleMarker[]): readonly MemoryDeliveryArtifact[] {
    if (markers.length === 0) return [];
    return [
        {text: 'lifecycle warnings (related entry details redacted):', references: []},
        ...markers.map(({entry, state}) => ({text: `- ${entry.entity} ${entry.id} state=${state}`, references: [entry]})),
    ];
}

function renderHit(hit: MemorySearchHit): string {
    // `observedAt` earns a place in the header because it is the field that
    // makes a dated observation usable: without it an agent restating a task
    // status has no honest way to say when it was true.
    const observed = hit.system.observedAt === null ? '' : ` observed=${hit.system.observedAt}`;
    const scalar = hit.system.normalizedScalar === null
        ? ''
        : ` normalizedScalar=${hit.system.normalizedScalar.value} ${hit.system.normalizedScalar.unit}`;
    const header = `- ${hit.entity} ${hit.id} `
        + `score=${hit.score.toFixed(3)} updated=${hit.updatedAt}${observed}${scalar}`;
    return [header, ...renderData(hit.data, '  ')].join('\n');
}

function groupRelations(relations: readonly MemoryContextRelation[]): readonly MemoryDeliveryArtifact[] {
    if (relations.length === 0) return [];
    return [
        {text: 'relations:', references: []},
        ...relations.map((relation) => {
            const arrow = relation.direction === 'out' ? '->' : '<-';
            const text = `- ${relation.source.entity} ${relation.source.id} `
                + `${arrow}${relation.relation}${arrow} `
                + `${relation.node.entity} ${relation.node.id}: ${summarize(relation.node.data)}`;
            return {text, references: [relation.source, {entity: relation.node.entity, id: relation.node.id}]};
        }),
    ];
}

function renderData(data: Readonly<Record<string, unknown>>, indent: string): readonly string[] {
    return Object.entries(data)
        .filter(([, value]) => value !== null && value !== undefined && value !== '')
        .map(([key, value]) => `${indent}${key}: ${renderValue(value)}`);
}

function summarize(data: Readonly<Record<string, unknown>>): string {
    return Object.entries(data)
        .filter(([, value]) => value !== null && value !== undefined && value !== '')
        .map(([key, value]) => `${key}=${renderValue(value)}`)
        .join(', ');
}

function renderValue(value: unknown): string {
    if (typeof value === 'string') return value.replace(/\n/gu, ' ');
    if (Array.isArray(value)) return value.map(renderValue).join(', ');
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return String(value);
}

/**
 * Greedy fill by rank. The "omitted" footer is reserved before the first block
 * is placed, because discovering that the note does not fit after the budget
 * is spent is exactly the case where the reader is told nothing was cut.
 */
function fillWithinBudget(blocks: readonly MemoryDeliveryArtifact[], maxBytes: number): MemoryDeliveryArtifact {
    if (maxBytes <= 0) return {text: '', references: []};
    const footerFor = (omitted: number): string =>
        `… ${omitted} more entr${omitted === 1 ? 'y' : 'ies'} omitted.`;
    const reserve = byteLength(footerFor(blocks.length)) + 1;

    const kept: MemoryDeliveryArtifact[] = [];
    let used = 0;
    for (const [index, block] of blocks.entries()) {
        const cost = byteLength(block.text) + (kept.length === 0 ? 0 : 1);
        const remaining = index === blocks.length - 1 ? maxBytes : maxBytes - reserve;
        if (used + cost > remaining) break;
        kept.push(block);
        used += cost;
    }

    const omitted = blocks.length - kept.length;
    const references = [...new Map(kept.flatMap((block) => block.references)
        .map((reference) => [JSON.stringify([reference.entity, reference.id]), reference])).values()];
    const text = omitted === 0 ? kept.map((block) => block.text).join('\n')
        : kept.length === 0 ? truncateUtf8(footerFor(omitted), maxBytes)
            : [...kept.map((block) => block.text), footerFor(omitted)].join('\n');
    return {text, references};
}

function byteLength(value: string): number {
    return Buffer.byteLength(value, 'utf8');
}

function truncateUtf8(value: string, maxBytes: number): string {
    let text = '';
    let size = 0;
    for (const character of value) {
        size += byteLength(character);
        if (size > maxBytes) break;
        text += character;
    }
    return text;
}
