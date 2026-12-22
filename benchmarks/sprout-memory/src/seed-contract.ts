import {CORE_ENTITIES, CORE_RELATIONS} from '@sprout/core/entities';
import {z} from 'zod';

export type SeedPayloadValidation = Readonly<
    | {success: true}
    | {success: false; message: string}
>;

export type SeedRelationContract = Readonly<{
    from: readonly string[];
    to: readonly string[];
}>;

const ENTITY_BY_NAME = new Map(CORE_ENTITIES.map((entity) => [entity.name, entity] as const));
const RELATION_BY_NAME = new Map(CORE_RELATIONS.map((relation) => [relation.name, relation] as const));

export function validateSeedEntityPayload(
    entityName: string,
    payload: Readonly<Record<string, unknown>>,
): SeedPayloadValidation {
    const descriptor = ENTITY_BY_NAME.get(entityName);
    if (descriptor === undefined) {
        return {success: false, message: `unknown production entity ${JSON.stringify(entityName)}`};
    }
    const schema = asStrictObjectSchema(descriptor.schema);
    if (schema === null) {
        return {
            success: false,
            message: `entity ${JSON.stringify(entityName)} has no standalone payload schema`,
        };
    }
    return validationResult(schema.safeParse(payload));
}

export function validateSeedRelationPayload(
    relationName: string,
    payload: Readonly<Record<string, unknown>>,
): SeedPayloadValidation {
    const descriptor = RELATION_BY_NAME.get(relationName);
    if (descriptor === undefined) {
        return {success: false, message: `unknown production relation ${JSON.stringify(relationName)}`};
    }
    const schema = descriptor.schema === undefined
        ? z.object({}).strict()
        : asStrictObjectSchema(descriptor.schema);
    if (schema === null) {
        return {
            success: false,
            message: `relation ${JSON.stringify(relationName)} has no object payload schema`,
        };
    }
    return validationResult(schema.safeParse(payload));
}

export function seedRelationContract(relationName: string): SeedRelationContract | null {
    const descriptor = RELATION_BY_NAME.get(relationName);
    if (descriptor === undefined) return null;
    return {from: descriptor.from, to: descriptor.to};
}

export function isSeedClaimEntity(entityName: string): boolean {
    return ENTITY_BY_NAME.get(entityName)?.claim !== undefined;
}

function asStrictObjectSchema(value: unknown): z.ZodObject | null {
    if (typeof value !== 'object' || value === null || !('shape' in value)) return null;
    return (value as z.ZodObject).strict();
}

function validationResult(result: z.ZodSafeParseResult<unknown>): SeedPayloadValidation {
    if (result.success) return {success: true};
    const issue = result.error.issues[0];
    if (issue === undefined) return {success: false, message: 'payload validation failed'};
    const path = issue.path.length === 0 ? '' : ` at ${issue.path.map(String).join('.')}`;
    return {success: false, message: `${issue.message}${path}`};
}
