import {MemoryRequestError} from '../memory.contracts';
import type {z} from 'zod';
import {MemoryFilterSchema, MemoryFilterValueSchema, type MemoryFilter} from '../memory-dimensions';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from '../memory-graph-schema';
import type {MemoryAccessPolicy} from '../memory-policy';

export type MemoryFilteredRequest = Readonly<{filter?: MemoryFilter}>;

export function allowedEntities(
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    policy: MemoryAccessPolicy,
): ReadonlyMap<string, MemoryEntityDefinition> {
    if (policy.entities === null) return entities;
    const allowed = new Map<string, MemoryEntityDefinition>();
    for (const name of policy.entities) {
        const entity = entities.get(name);
        if (entity !== undefined) allowed.set(name, entity);
    }
    return allowed;
}

export function allowedRelations(
    relations: ReadonlyMap<string, MemoryRelationDefinition>,
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): ReadonlyMap<string, MemoryRelationDefinition> {
    const usable = new Map<string, MemoryRelationDefinition>();
    if (entities.size === 0) return usable;
    for (const [name, relation] of relations) {
        const reachable = [...relation.from, ...relation.to]
            .every((endpoint) => entities.has(endpoint));
        if (reachable) usable.set(name, relation);
    }
    return usable;
}

export function requireEntity(
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    name: string,
): MemoryEntityDefinition {
    const entity = entities.get(name);
    if (entity !== undefined) return entity;
    throw new MemoryRequestError(
        `Unknown memory entity "${name}". `
        + `Known entities: ${[...entities.keys()].join(', ') || 'none'}.`,
    );
}

export function resolveSearchEntities(
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    requested: readonly string[] | undefined,
): readonly MemoryEntityDefinition[] {
    if (requested === undefined) return [...entities.values()];
    return [...new Set(requested)].map((name) => requireEntity(entities, name));
}

export function resolveLimit(requested: number | undefined, max: number): number {
    if (requested === undefined) return max;
    return Math.max(1, Math.min(requested, max));
}

export function resolveFilter(
    request: MemoryFilteredRequest,
    entities: readonly MemoryEntityDefinition[] = [],
): Readonly<MemoryFilter> {
    const filter = MemoryFilterSchema.parse(request.filter ?? {});
    const forbidden = new Set(['userId', 'teamId', 'sessionId', 'projectId', 'scopeId', 'principal', 'owner', 'system', '__proto__', 'constructor', 'prototype']);
    const unsupported = Object.keys(filter).filter((field) => forbidden.has(field)
        || entities.length === 0
        || entities.some((entity) => !entity.identity.includes(field)
            || !Object.prototype.hasOwnProperty.call(entity.payloadSchema.shape, field)));
    if (unsupported.length > 0) {
        throw new MemoryRequestError(
            `Memory filter does not support ${unsupported.join(', ')}. `
            + 'Use payload identity fields shared by every selected entity; ownership is fixed by the team graph.',
        );
    }
    const resolved: MemoryFilter = {};
    for (const [field, value] of Object.entries(filter)) {
        let storedField: string | undefined;
        let normalizedValue: MemoryFilter[string] | undefined;
        for (const entity of entities) {
            const fieldSchema = (entity.payloadSchema.shape as Readonly<Record<string, z.ZodType>>)[field];
            const parsed = fieldSchema.safeParse(value);
            const primitive = parsed.success ? MemoryFilterValueSchema.safeParse(parsed.data) : null;
            const stored = entity.propertyAliases.get(field) ?? field;
            if (!primitive?.success
                || (storedField !== undefined && storedField !== stored)
                || (normalizedValue !== undefined && normalizedValue !== primitive.data)) {
                throw new MemoryRequestError(`Memory filter field "${field}" is invalid for the selected entity schemas.`);
            }
            storedField = stored;
            normalizedValue = primitive.data;
        }
        if (storedField !== undefined && normalizedValue !== undefined) resolved[storedField] = normalizedValue;
    }
    return Object.freeze(resolved);
}
