import type {MemoryEntityDefinition} from './memory-graph-schema';

export function entityMemoryGuidanceDescription(
    entity: MemoryEntityDefinition,
    phases: readonly ('write' | 'recall' | 'update')[] = ['write', 'recall', 'update'],
): string {
    const guidance = entity.descriptor.memoryGuidance;
    if (guidance === undefined) return entity.description;
    return [entity.description, ...phases.map((phase) =>
        `${phase}: ${guidance[phase].join(' ')}`)].join('\n');
}
