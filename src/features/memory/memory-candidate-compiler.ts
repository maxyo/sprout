import {Buffer} from 'node:buffer';
import {entityMemoryGuidanceDescription} from './memory-entity-guidance';
import {z} from 'zod';
import {stableSha256} from '../workflows/engine/common';
import type {MemoryGraphDefinitions} from './memory-graph-definitions';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from './memory-graph-schema';
import {
    MEMORY_CANDIDATE_DIRECTIONS,
    MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS,
    MemoryCandidateRefSchema,
    MemoryPersonLinkSchema,
    MemoryCandidateObservationSchema,
    type MemoryCandidate,
    type MemoryCandidateBatch,
    type MemoryCandidateRelation,
    type MemoryCandidateTarget,
} from './memory-candidate';
import {
    MemoryEvidenceRefSchema,
    MemoryExternalEvidenceSchema,
    MemorySubjectRefSchema,
} from '../../shared/contracts/memory-evidence';
import {MemoryClaimScalarSchema} from './memory-scalar';

export const DEFAULT_MEMORY_CANDIDATE_MAX_COUNT = 5;
export const DEFAULT_MEMORY_CANDIDATE_MAX_SERIALIZED_BYTES = 16 * 1_024;

export type MemoryCandidateContractOptions = Readonly<{
    maxCandidates?: number;
    maxSerializedBytes?: number;
    sourceReferences?: boolean;
    evidenceReferences?: boolean;
}>;

export type CompiledMemoryCandidateContract = Readonly<{
    memoryDefinitionDigest: string;
    schema: z.ZodType<MemoryCandidateBatch>;
    jsonSchema: Readonly<Record<string, unknown>>;
    parseCandidateShape?(input: unknown): MemoryCandidate;
    parse(input: unknown): MemoryCandidateBatch;
}>;

export function computeMemoryDefinitionDigest(
    definitions: MemoryGraphDefinitions,
): string {
    return stableSha256({
        entities: [...definitions.entities.values()]
            .sort(compareDefinitions)
            .map((entity) => ({
                packageName: entity.packageName,
                id: entity.descriptor.id,
                name: entity.name,
                description: entity.description,
                memoryGuidance: entity.descriptor.memoryGuidance ?? null,
                contextSubject: entity.descriptor.contextSubject ?? null,
                contractId: entity.descriptor.contractId ?? null,
                searchable: [...entity.searchable],
                identity: [...entity.identity],
                embeddings: [...entity.embeddings]
                    .map(({field, dimensions}) => ({field, dimensions}))
                    .sort((left, right) => left.field.localeCompare(right.field)),
                preview: entity.preview,
                claim: entity.claim,
                review: entity.review,
                retention: entity.retention,
                model: entity.model,
                payloadSchemaDigest: schemaDigest(entity.payloadSchema, entity.name),
            })),
        relations: [...definitions.relations.values()]
            .sort(compareDefinitions)
            .map((relation) => ({
                packageName: relation.packageName,
                id: relation.descriptor.id,
                name: relation.name,
                description: relation.description,
                from: [...relation.from].sort(compareStrings),
                to: [...relation.to].sort(compareStrings),
                cardinality: relation.descriptor.cardinality ?? null,
                expansion: relation.expansion,
                model: relation.model,
                payloadSchemaDigest: schemaDigest(relation.payloadSchema),
            })),
    });
}

/**
 * How much of a tool result the published contract may occupy. A recall carries hits and a
 * context digest alongside it, and `memory-context-render` already clamps that digest to a
 * quarter of the result budget, so the contract takes half and leaves the rest to the answer.
 */
export const MEMORY_CONTRACT_BYTE_SHARE = 2;

export type MemoryContractSelection = Readonly<{
    entities: readonly MemoryEntityDefinition[];
    omitted: readonly string[];
}>;

/**
 * Picks the entity kinds whose published schemas fit `maxBytes`, smallest first.
 *
 * A catalogue can grow past any fixed budget — one `Task` kind on a live contract is already
 * tens of kilobytes — and a contract that does not fit is not truncated by the dispatcher, it
 * is replaced wholesale by a `tool_result_too_large` error. Describing most kinds and naming
 * the rest is strictly better than describing none: the caller still learns every kind that
 * exists and can ask for an omitted one by name.
 */
export function selectContractEntities(
    definitions: MemoryGraphDefinitions,
    maxBytes: number,
    evidenceReferences = false,
): MemoryContractSelection {
    const cacheKey = `${definitionsKey(definitions)}|${maxBytes}|${evidenceReferences ? 'evidence' : ''}`;
    const cached = selectionCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const selection = computeContractSelection(definitions, maxBytes, evidenceReferences);
    putBounded(selectionCache, cacheKey, selection);
    return selection;
}

function computeContractSelection(
    definitions: MemoryGraphDefinitions,
    maxBytes: number,
    evidenceReferences: boolean,
): MemoryContractSelection {
    const all = [...definitions.entities.values()]
        .filter((entity) => entity.model.write === 'allowed')
        .sort(compareDefinitions);
    if (publishedBytes(definitions, all, evidenceReferences) <= maxBytes) {
        return Object.freeze({entities: all, omitted: Object.freeze([])});
    }
    const measured = all
        .map((entity) => ({entity, bytes: publishedBytes(definitions, [entity], evidenceReferences)}))
        .sort((left, right) => left.bytes - right.bytes
            || left.entity.name.localeCompare(right.entity.name));

    const kept: MemoryEntityDefinition[] = [];
    const omitted: string[] = [];
    for (const {entity} of measured) {
        const candidate = [...kept, entity];
        if (publishedBytes(definitions, candidate, evidenceReferences) > maxBytes) {
            omitted.push(entity.name);
            continue;
        }
        kept.push(entity);
    }
    return Object.freeze({
        entities: Object.freeze(kept.sort(compareDefinitions)),
        omitted: Object.freeze(omitted.sort(compareStrings)),
    });
}

function publishedBytes(
    definitions: MemoryGraphDefinitions,
    entities: readonly MemoryEntityDefinition[],
    evidenceReferences: boolean,
): number {
    const referenceableEntities = [...definitions.entities.values()]
        .filter((entity) => entity.model.visibility === 'visible')
        .sort(compareDefinitions);
    const relations = [...definitions.relations.values()]
        .filter((relation) => relation.model.write === 'allowed')
        .sort(compareDefinitions);
    const generated = z.toJSONSchema(
        publishedBatchSchema(
            entities,
            referenceableEntities,
            relations,
            DEFAULT_MEMORY_CANDIDATE_MAX_COUNT,
            false,
            evidenceReferences,
        ),
        {target: 'draft-2020-12', io: 'input', cycles: 'ref', reused: 'inline'},
    );
    applyPublishedMemorySemanticConstraints(generated as Record<string, unknown>);
    return Buffer.byteLength(JSON.stringify(generated), 'utf8');
}

/**
 * Compiling a contract means generating a JSON Schema over every active entity, and over the
 * shipped catalogue that costs hundreds of milliseconds; selecting one against a byte budget
 * costs more, because it measures candidate subsets. Both sit on the write path — a recall
 * that asks for the contract, and every `memory_remember` — so both are memoized.
 */
const CONTRACT_CACHE_LIMIT = 64;
const selectionCache = new Map<string, MemoryContractSelection>();
const contractCache = new Map<string, CompiledMemoryCandidateContract>();

/**
 * Cache identity is the identity of the definition objects themselves, not their names or
 * the activation digest. A compiled contract is a pure function of those objects — their
 * payload schemas included — and a definition rebuilt with a different schema is a
 * different object, so no key can collide across a schema change. Rebuilding the same
 * definitions costs a recompile, which is right: that only happens on reactivation.
 */
const definitionTokens = new WeakMap<object, number>();
let nextDefinitionToken = 0;

function definitionToken(definition: object): number {
    const existing = definitionTokens.get(definition);
    if (existing !== undefined) return existing;
    nextDefinitionToken += 1;
    definitionTokens.set(definition, nextDefinitionToken);
    return nextDefinitionToken;
}

function definitionsKey(definitions: MemoryGraphDefinitions): string {
    const entities = [...definitions.entities.values()].map(definitionToken).sort(compareNumbers);
    const relations = [...definitions.relations.values()].map(definitionToken).sort(compareNumbers);
    return `${entities.join(',')}|${relations.join(',')}`;
}

function compareNumbers(left: number, right: number): number {
    return left - right;
}

function putBounded<T>(cache: Map<string, T>, key: string, value: T): void {
    if (cache.size >= CONTRACT_CACHE_LIMIT) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, value);
}

export function compileMemoryCandidateContract(
    definitions: MemoryGraphDefinitions,
    options: MemoryCandidateContractOptions = {},
): CompiledMemoryCandidateContract {
    const cacheKey = `${definitionsKey(definitions)}|${options.maxCandidates ?? ''}|${options.maxSerializedBytes ?? ''}|${options.sourceReferences === true ? 'sources' : ''}|${options.evidenceReferences === true ? 'evidence' : ''}`;
    const cached = contractCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const compiled = buildContract(definitions, options);
    putBounded(contractCache, cacheKey, compiled);
    return compiled;
}

function buildContract(
    definitions: MemoryGraphDefinitions,
    options: MemoryCandidateContractOptions,
): CompiledMemoryCandidateContract {
    const maxCandidates = positiveIntegerOption(
        options.maxCandidates,
        DEFAULT_MEMORY_CANDIDATE_MAX_COUNT,
        'maxCandidates',
    );
    const maxSerializedBytes = positiveIntegerOption(
        options.maxSerializedBytes,
        DEFAULT_MEMORY_CANDIDATE_MAX_SERIALIZED_BYTES,
        'maxSerializedBytes',
    );
    const allEntities = [...definitions.entities.values()].sort(compareDefinitions);
    const entities = allEntities.filter((entity) => entity.model.write === 'allowed');
    const referenceableEntities = allEntities.filter(
        (entity) => entity.model.visibility === 'visible',
    );
    const relations = [...definitions.relations.values()]
        .filter((relation) => relation.model.write === 'allowed')
        .sort(compareDefinitions);
    const candidateSchema = discriminatedEntitySchema<MemoryCandidate>(
        entities.map((entity) => buildCandidateSchema(
            entity,
            entities,
            referenceableEntities,
            relations,
            options.sourceReferences === true,
            options.evidenceReferences === true,
        )),
    );
    const schema: z.ZodType<MemoryCandidateBatch> = z.object({
        candidates: z.array(candidateSchema).max(maxCandidates),
    }).strict().superRefine((batch, context) => {
        validateBatch(batch, definitions, maxSerializedBytes, context);
    });
    const generated = z.toJSONSchema(publishedBatchSchema(
        entities,
        referenceableEntities,
        relations,
        maxCandidates,
        options.sourceReferences === true,
        options.evidenceReferences === true,
    ), {
        target: 'draft-2020-12',
        io: 'input',
        cycles: 'ref',
        reused: 'inline',
    });
    applyPublishedMemorySemanticConstraints(generated as Record<string, unknown>);
    const jsonSchema = Object.freeze(generated as Readonly<Record<string, unknown>>);

    return Object.freeze({
        memoryDefinitionDigest: computeMemoryDefinitionDigest(definitions),
        schema,
        jsonSchema,
        parseCandidateShape: (input: unknown): MemoryCandidate => candidateSchema.parse(input),
        parse: (input: unknown): MemoryCandidateBatch => schema.parse(input),
    });
}

/**
 * The schema that gets *published* to callers, as opposed to the one that validates them.
 *
 * `buildCandidateSchema` enumerates the legal relation matrix exactly: every entity gets one
 * branch per (relation, direction) it participates in, and each branch inlines a union over
 * every entity name the far endpoint admits. That is right for validation and ruinous to
 * serialize — the published document grows with entities x relations x endpoints, and a
 * 27-kind catalogue rendered 1.5 MB of JSON Schema, which is past both the tool result budget
 * and any provider request limit. The relation matrix alone was 93% of it.
 *
 * So the published document describes relations the same way `memory_remember`'s own tool
 * input already does: a relation name drawn from the kinds this entity actually participates
 * in, a direction, a target, and an open payload. Entity payloads stay exact — those are what
 * a caller reads the contract for. Legality of a specific relation triple is still enforced,
 * by `schema` and `validateBatch`, and a violation names the exact endpoints it rejected.
 */
function publishedBatchSchema(
    entities: readonly MemoryEntityDefinition[],
    referenceableEntities: readonly MemoryEntityDefinition[],
    relations: readonly MemoryRelationDefinition[],
    maxCandidates: number,
    sourceReferences = false,
    evidenceReferences = false,
): z.ZodType {
    const targetSchema = z.union([
        z.object({candidateRef: MemoryCandidateRefSchema}).strict(),
        z.object({
            entity: exactStringSchema(referenceableEntities.map((entity) => entity.name)),
            id: z.string().min(1).max(256),
        }).strict(),
    ]);
    const published = entities.map((entity) => {
        const names = relations
            .filter((relation) => MEMORY_CANDIDATE_DIRECTIONS.some((direction) => allowsEntity(
                direction === 'out' ? relation.from : relation.to,
                entity.name,
            )) && (entity.claim === null || relation.name !== 'about'))
            .map((relation) => relation.name);
        return z.object({
            ref: MemoryCandidateRefSchema,
            entity: z.literal(entity.name),
            data: entity.payloadSchema,
            ...(entity.claim === null ? {} : {attribute: claimAttributeSchema()}),
            relations: z.array(z.object({
                relation: exactStringSchema(names).describe(
                    `Relation kinds ${entity.name} can take part in.`,
                ),
                direction: z.enum(MEMORY_CANDIDATE_DIRECTIONS),
                target: targetSchema,
                data: z.record(z.string(), z.json()).optional().describe(
                    'Relation payload, validated against the active relation contract.',
                ),
            }).strict()),
            ...sourceReferenceShape(sourceReferences, evidenceReferences),
            ...claimSubjectShape(entity, referenceableEntities, sourceReferences),
            ...personLinkShape(entity, sourceReferences),
            ...claimScalarShape(entity, sourceReferences),
        }).strict().describe(entityMemoryGuidanceDescription(entity));
    });
    return z.object({
        candidates: z.array(unionSchema(published)).max(maxCandidates),
    }).strict();
}

function buildCandidateSchema(
    entity: MemoryEntityDefinition,
    candidateEntities: readonly MemoryEntityDefinition[],
    referenceableEntities: readonly MemoryEntityDefinition[],
    relations: readonly MemoryRelationDefinition[],
    sourceReferences: boolean,
    evidenceReferences = false,
): z.ZodObject {
    const relationSchemas: z.ZodType<MemoryCandidateRelation>[] = [];
    for (const relation of relations) {
        if (entity.claim !== null && relation.name === 'about') continue;
        for (const direction of MEMORY_CANDIDATE_DIRECTIONS) {
            const candidateEndpoint = direction === 'out' ? relation.from : relation.to;
            if (!allowsEntity(candidateEndpoint, entity.name)) continue;
            const targetEndpoint = direction === 'out' ? relation.to : relation.from;
            const candidateTargetEntities = candidateEntities
                .filter((target) => allowsEntity(targetEndpoint, target.name))
                .map((target) => target.name);
            const existingTargetEntities = referenceableEntities
                .filter((target) => allowsEntity(targetEndpoint, target.name))
                .map((target) => target.name);
            const targetSchema = z.union([
                candidateTargetEntities.length === 0
                    ? z.never()
                    : z.object({candidateRef: MemoryCandidateRefSchema}).strict(),
                z.object({
                    entity: exactStringSchema(existingTargetEntities),
                    id: z.string().min(1).max(256),
                }).strict(),
            ]) as z.ZodType<MemoryCandidateTarget>;
            relationSchemas.push(z.object({
                relation: z.literal(relation.name),
                direction: z.literal(direction),
                target: targetSchema,
                data: z.preprocess(
                    (value) => value ?? {},
                    relation.payloadSchema,
                ),
            }).strict() as z.ZodType<MemoryCandidateRelation>);
        }
    }

    return z.object({
        ref: MemoryCandidateRefSchema,
        entity: z.literal(entity.name),
        data: entity.payloadSchema,
        ...(entity.claim === null ? {} : {attribute: claimAttributeSchema()}),
        relations: z.array(unionSchema(relationSchemas)),
        ...sourceReferenceShape(sourceReferences, evidenceReferences),
        ...claimSubjectShape(entity, referenceableEntities, sourceReferences),
        ...personLinkShape(entity, sourceReferences),
        ...claimScalarShape(entity, sourceReferences),
    }).strict().describe(entityMemoryGuidanceDescription(entity));
}

function claimAttributeSchema(): z.ZodType<string> {
    return z.string().trim().min(1).max(128).describe(
        'Stable name of the subject attribute this scalar claim sets. Do not include the value.',
    );
}

function sourceReferenceShape(enabled: boolean, evidenceReferences = false): Readonly<Record<string, z.ZodType>> {
    const evidence: Readonly<Record<string, z.ZodType>> = !enabled && !evidenceReferences ? {} : {
        evidenceRefs: z.array(MemoryEvidenceRefSchema).max(32).default([])
            .describe('Exact source tokens from the supplied source registry that support this claim.'),
    };
    if (!enabled) return evidence;
    return {
        ...evidence,
        externalEvidence: z.array(MemoryExternalEvidenceSchema).max(16).default([])
            .describe('Structured external sources such as a Confluence URL or issue identifier.'),
        observation: MemoryCandidateObservationSchema.optional().describe(
            'current is mutable state requiring live expiry; historical is an explicitly dated '
            + 'observation; recalled repeats existing memory and is not independent evidence.',
        ),
    };
}

function personLinkShape(
    entity: MemoryEntityDefinition,
    sourceReferences: boolean,
): Readonly<Record<string, z.ZodType>> {
    if (!sourceReferences || entity.name !== 'Person') return {};
    return {
        personLink: MemoryPersonLinkSchema.optional().describe(
            'Bind this mentioned Person to a source author only when the source states the '
            + 'same exact handle/email or the exact user command /memory identify <identifier> '
            + 'confirms they are the same person. '
            + 'Display-name similarity is never sufficient.',
        ),
    };
}

function claimScalarShape(
    entity: MemoryEntityDefinition,
    sourceReferences: boolean,
): Readonly<Record<string, z.ZodType>> {
    if (!sourceReferences || entity.claim === null) return {};
    return {
        scalar: MemoryClaimScalarSchema.optional().describe(
            'Language-neutral numeric meaning of this claim. aggregate means value is the '
            + 'complete current value; increment means value is a signed delta from the latest '
            + 'compatible aggregate. Normalize number words and unit scales before emitting it. '
            + 'Use a stable lowercase machine unit: durations use s, dimensionless item totals '
            + 'use count, and version components may use a domain unit such as node-major.',
        ),
    };
}

function claimSubjectShape(
    entity: MemoryEntityDefinition,
    referenceableEntities: readonly MemoryEntityDefinition[],
    sourceReferences: boolean,
): Readonly<Record<string, z.ZodType>> {
    if (entity.claim === null) return {};
    const nodeRef = z.object({
        entity: exactStringSchema(referenceableEntities.map((candidate) => candidate.name)),
        id: z.string().min(1).max(256),
    }).strict();
    const contextToken = sourceReferences
        ? z.union([z.enum(MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS), MemorySubjectRefSchema])
        : z.enum(MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS);
    return {
        subject: z.discriminatedUnion('kind', [
            z.object({kind: z.literal('team')}).strict(),
            z.object({
                kind: z.literal('refs'),
                refs: z.array(z.union([nodeRef, contextToken, z.object({candidateRef: MemoryCandidateRefSchema}).strict()])).min(1).max(16),
            }).strict(),
        ]).describe(
            'Concrete subject of this claim, separate from the team storage boundary. Use team only '
            + 'for genuinely team-wide knowledge; otherwise use exact existing refs, same-batch '
            + 'candidateRef, or supplied context tokens. Follow the selected entity memory guidance.',
        ),
    };
}

function validateBatch(
    batch: MemoryCandidateBatch,
    definitions: MemoryGraphDefinitions,
    maxSerializedBytes: number,
    context: z.RefinementCtx,
): void {
    const byRef = new Map<string, Readonly<{candidate: MemoryCandidate; index: number}>>();
    for (const [index, candidate] of batch.candidates.entries()) {
        const existing = byRef.get(candidate.ref);
        if (existing !== undefined) {
            context.addIssue({
                code: 'custom',
                path: ['candidates', index, 'ref'],
                message: `Candidate ref "${candidate.ref}" duplicates candidates[${existing.index}].ref.`,
            });
            continue;
        }
        byRef.set(candidate.ref, {candidate, index});
    }

    for (const [candidateIndex, candidate] of batch.candidates.entries()) {
        if (candidate.subject?.kind === 'refs') {
            for (const [refIndex, ref] of candidate.subject.refs.entries()) {
                if (typeof ref !== 'string' && 'candidateRef' in ref
                    && (ref.candidateRef === candidate.ref || !byRef.has(ref.candidateRef))) {
                    context.addIssue({code: 'custom', path: ['candidates', candidateIndex, 'subject', 'refs', refIndex],
                        message: 'A subject candidateRef must resolve to another candidate in this batch.'});
                }
            }
        }
        for (const [relationIndex, candidateRelation] of candidate.relations.entries()) {
            const targetPath = [
                'candidates',
                candidateIndex,
                'relations',
                relationIndex,
                'target',
            ];
            let targetEntity: string;
            if ('candidateRef' in candidateRelation.target) {
                const target = byRef.get(candidateRelation.target.candidateRef);
                if (target === undefined) {
                    context.addIssue({
                        code: 'custom',
                        path: [...targetPath, 'candidateRef'],
                        message: `Candidate ref "${candidateRelation.target.candidateRef}" does not exist in this batch.`,
                    });
                    continue;
                }
                targetEntity = target.candidate.entity;
            } else {
                targetEntity = candidateRelation.target.entity;
            }
            const relation = definitions.relations.get(candidateRelation.relation);
            if (relation === undefined) continue;
            const fromEntity = candidateRelation.direction === 'out'
                ? candidate.entity
                : targetEntity;
            const toEntity = candidateRelation.direction === 'out'
                ? targetEntity
                : candidate.entity;
            if (!allowsEntity(relation.from, fromEntity) || !allowsEntity(relation.to, toEntity)) {
                context.addIssue({
                    code: 'custom',
                    path: targetPath,
                    message: `Relation "${relation.name}" does not allow ${fromEntity} -> ${toEntity}.`,
                });
            }
            const fromDefinition = definitions.entities.get(fromEntity);
            if (
                relation.name === 'about'
                && fromDefinition !== undefined
                && fromDefinition.claim !== null
            ) {
                context.addIssue({
                    code: 'custom',
                    path: ['candidates', candidateIndex, 'relations', relationIndex],
                    message: `Relation "about" from claim entity "${fromEntity}" is engine-owned; declare the claim subject instead.`,
                });
            }
        }
    }

    let serialized: string;
    try {
        serialized = JSON.stringify(batch);
    } catch {
        context.addIssue({
            code: 'custom',
            path: ['candidates'],
            message: 'Memory candidate batch must be JSON serializable.',
        });
        return;
    }
    if (Buffer.byteLength(serialized, 'utf8') > maxSerializedBytes) {
        context.addIssue({
            code: 'custom',
            path: ['candidates'],
            message: `Serialized memory candidate batch exceeds ${maxSerializedBytes} bytes.`,
        });
    }
}

function exactStringSchema(values: readonly string[]): z.ZodType<string> {
    if (values.length === 0) return z.never();
    const [first, ...rest] = values;
    if (rest.length === 0) return z.literal(first);
    return z.enum([first, ...rest]);
}

function unionSchema<T>(schemas: readonly z.ZodType<T>[]): z.ZodType<T> {
    if (schemas.length === 0) return z.never();
    const [first, second, ...rest] = schemas;
    if (schemas.length === 1) return first;
    return z.union([first, second, ...rest]) as z.ZodType<T>;
}

function discriminatedEntitySchema<T>(schemas: readonly z.ZodObject[]): z.ZodType<T> {
    if (schemas.length === 0) return z.never();
    const [first, ...rest] = schemas;
    return z.discriminatedUnion('entity', [first, ...rest]) as z.ZodType<T>;
}

function allowsEntity(endpoints: readonly string[], entity: string): boolean {
    return endpoints.length === 0 || endpoints.includes(entity);
}

function schemaDigest(schema: z.ZodType, entityName?: string): string {
    return stableSha256({
        schema: z.toJSONSchema(schema, {
            target: 'draft-2020-12',
            io: 'input',
            cycles: 'ref',
            reused: 'inline',
        }),
        semanticConstraints: entityName === undefined
            ? null
            : memoryPayloadSemanticConstraints(entityName),
    });
}

function applyPublishedMemorySemanticConstraints(schema: Record<string, unknown>): void {
    visitJsonSchema(schema, (candidate) => {
        const properties = jsonObject(candidate.properties);
        if (properties === null) return;
        const entitySchema = jsonObject(properties.entity);
        const dataSchema = jsonObject(properties.data);
        if (entitySchema === null || dataSchema === null) return;
        const entityName = literalSchemaValue(entitySchema);
        if (entityName === null) return;
        const constraint = memoryPayloadSemanticConstraints(entityName);
        if (constraint === null) return;
        const current: readonly unknown[] = Array.isArray(dataSchema.allOf)
            ? dataSchema.allOf as unknown[]
            : [];
        dataSchema.allOf = current.concat(constraint);
    });
}

function visitJsonSchema(
    value: unknown,
    visitor: (schema: Record<string, unknown>) => void,
): void {
    if (Array.isArray(value)) {
        for (const entry of value) visitJsonSchema(entry, visitor);
        return;
    }
    const object = jsonObject(value);
    if (object === null) return;
    visitor(object);
    for (const nested of Object.values(object)) visitJsonSchema(nested, visitor);
}

function jsonObject(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function literalSchemaValue(schema: Readonly<Record<string, unknown>>): string | null {
    if (typeof schema.const === 'string') return schema.const;
    if (
        Array.isArray(schema.enum)
        && schema.enum.length === 1
        && typeof schema.enum[0] === 'string'
    ) return schema.enum[0];
    return null;
}

function memoryPayloadSemanticConstraints(entityName: string): Record<string, unknown> | null {
    if (entityName === 'Fact') {
        return {
            not: {required: ['validAt', 'relativeAnchor']},
        };
    }
    if (entityName !== 'Episode') return null;
    return {
        oneOf: [{
            required: ['occurredAt'],
            not: {required: ['recurrence']},
        }, {
            required: ['timeDescription'],
            not: {
                anyOf: [
                    {required: ['occurredAt']},
                    {required: ['recurrence']},
                    {required: ['timePrecision']},
                ],
            },
        }, {
            required: ['recurrence'],
            not: {
                anyOf: [
                    {required: ['occurredAt']},
                    {required: ['timePrecision']},
                    {required: ['timeDescription']},
                ],
            },
        }],
    };
}

function positiveIntegerOption(
    value: number | undefined,
    defaultValue: number,
    name: string,
): number {
    const resolved = value ?? defaultValue;
    if (!Number.isSafeInteger(resolved) || resolved < 1) {
        throw new RangeError(`${name} must be a positive safe integer.`);
    }
    return resolved;
}

function compareDefinitions(
    left: Readonly<{name: string}>,
    right: Readonly<{name: string}>,
): number {
    return left.name.localeCompare(right.name);
}

function compareStrings(left: string, right: string): number {
    return left.localeCompare(right);
}
