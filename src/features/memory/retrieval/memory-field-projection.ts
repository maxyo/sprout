import type {MemoryNode, MemorySearchHit} from '../memory.contracts';
import type {MemoryRecallRelation} from '../memory.service';

export function projectMemoryHits(
    hits: readonly MemorySearchHit[],
    fields: readonly string[] | undefined,
): readonly MemorySearchHit[] {
    if (fields === undefined) return hits;
    return Object.freeze(hits.map((hit) => {
        const {snippet: _snippet, ...withoutSnippet} = hit;
        return Object.freeze({
            ...withoutSnippet,
            data: projectMemoryData(hit.data, fields),
        });
    }));
}

export function projectMemoryRelations(
    relations: readonly MemoryRecallRelation[] | undefined,
    fields: readonly string[] | undefined,
): readonly MemoryRecallRelation[] | undefined {
    if (relations === undefined || fields === undefined) return relations;
    return Object.freeze(relations.map((relation) => Object.freeze({
        ...relation,
        node: projectMemoryNode(relation.node, fields),
    })));
}

export function projectMemoryData(
    data: MemoryNode['data'],
    fields: readonly string[],
): MemoryNode['data'] {
    const projected: MemoryNode['data'] = {};
    for (const field of fields) {
        if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
        projected[field] = data[field];
    }
    return Object.freeze(projected);
}

function projectMemoryNode(node: MemoryNode, fields: readonly string[]): MemoryNode {
    return Object.freeze({
        ...node,
        data: projectMemoryData(node.data, fields),
    });
}
