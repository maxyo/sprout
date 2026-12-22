import {stableSha256} from '../workflows/engine/common';
import type {MemoryNode} from './memory.contracts';

export type MemoryEvidenceStatus = 'current' | 'historical' | 'unbound';

export function memoryEvidenceContentDigest(entity: string, data: Readonly<Record<string, unknown>>): string {
    return stableSha256({entity, data});
}

export function memoryEvidenceStatus(
    node: Pick<MemoryNode, 'entity' | 'data'>,
    edge: Readonly<Record<string, unknown>>,
): MemoryEvidenceStatus {
    if (typeof edge.contentDigest !== 'string') return 'unbound';
    return edge.contentDigest === memoryEvidenceContentDigest(node.entity, node.data) ? 'current' : 'historical';
}
