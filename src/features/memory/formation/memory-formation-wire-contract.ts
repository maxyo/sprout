import {Buffer} from 'node:buffer';
import {z} from 'zod';
import type {MemoryGraphDefinitions} from '../memory-graph-definitions';
import type {MemoryEntityDefinition} from '../memory-graph-schema';
import type {
    MemoryCandidate,
    MemoryCandidateBatch,
    MemoryCandidateRelation,
} from '../memory-candidate';
import {MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS, MemoryCandidateObservationSchema} from '../memory-candidate';
import {MemorySubjectRefSchema} from '../../../shared/contracts/memory-evidence';

export const MEMORY_FORMATION_WIRE_CONTRACT_VERSION = 3;
export const MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES = 5 * 1_024;
export const MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES = 40 * 1_024;

const MEMORY_FORMATION_WIRE_MAX_EVIDENCE_REFS = 32;
const MEMORY_FORMATION_WIRE_MAX_EXTERNAL_EVIDENCE = 16;
const MEMORY_FORMATION_WIRE_MAX_SUBJECT_REFS = 16;

export const MEMORY_FORMATION_WIRE_RESPONSE_CONTRACT = [
    'Return exactly one JSON object, with no markdown or prose.',
    'Every key shown below is required and no other keys are allowed.',
    'Shape: {candidates:[C]}.',
    'C={ref:string,entity:catalog-entity,dataJson:string,attribute:string|null,subject:S|null,'
    + 'relations:[R],evidenceRefs:[string],externalEvidence:[E],personLink:P|null,'
    + 'scalar:N|null,observation:"current"|"historical"|"recalled"|null}.',
    'S={kind:"team"}|{kind:"refs",refs:[string|{entity:string,id:string}|{candidateRef:string}]}.',
    'Subject strings are only "current_user" or an exact registered author token matching subject:a[1-9][0-9]{0,4}; never a source:mN evidence ref, name, or raw user ID. Use a concrete existing node as {entity,id}, or {candidateRef} for a subject created in this batch.',
    'R={relation:catalog-relation,direction:"out"|"in",target:T,'
    + 'relationDataJson:string|null}.',
    'T is exactly one of {candidateRef:string} or {entity:string,id:string}.',
    'E={kind:string,locator:string,externalId:string|null,label:string|null}.',
    'P={subjectRef:string,basis:"exact_identifier"|"explicit_confirmation",'
    + 'identifier:string|null}.',
    'P.subjectRef is an exact registered subject:aN author token.',
    'N={operation:"aggregate"|"increment",value:number,unit:string}.',
    'dataJson is one JSON-encoded object matching the selected entity payload in the catalog.',
    'relationDataJson is null for an empty relation payload, otherwise one JSON-encoded object.',
    'Use null for every inapplicable nullable field and [] for every empty list.',
].join(' ');

export type MemoryFormationWireContractOptions = Readonly<{
    maxCandidates: number;
    maxSerializedBytes: number;
}>;

export type CompiledMemoryFormationWireContract = Readonly<{
    jsonSchema: Readonly<Record<string, unknown>>;
    responseContract: string;
    entityCatalog: string;
    parse(input: unknown): MemoryCandidateBatch;
}>;

export type MemoryFormationWireContractPath =
    | readonly ['candidates']
    | readonly ['candidates', number, 'dataJson']
    | readonly ['candidates', number, 'relations', number, 'relationDataJson'];

export class MemoryFormationWireContractError extends Error {
    constructor(
        readonly code:
            | 'batch_too_large'
            | 'catalog_too_large'
            | 'duplicate_payload_key'
            | 'empty_catalog'
            | 'invalid_payload_json'
            | 'payload_not_object'
            | 'payload_too_large'
            | 'schema_too_large'
            | 'unsupported_catalog',
        message: string,
        readonly path: MemoryFormationWireContractPath = ['candidates'],
    ) {
        super(message);
        this.name = 'MemoryFormationWireContractError';
    }
}

type MemoryFormationWireTarget =
    | Readonly<{candidateRef: string}>
    | Readonly<{entity: string; id: string}>;

type MemoryFormationWireSubject =
    | Readonly<{kind: 'team'}>
    | Readonly<{
        kind: 'refs';
        refs: readonly (string | MemoryFormationWireTarget)[];
    }>;

type MemoryFormationWireRelation = Readonly<{
    relation: string;
    direction: 'out' | 'in';
    target: MemoryFormationWireTarget;
    relationDataJson: string | null;
}>;

type MemoryFormationWireExternalEvidence = Readonly<{
    kind: string;
    locator: string;
    externalId: string | null;
    label: string | null;
}>;

type MemoryFormationWirePersonLink = Readonly<{
    subjectRef: string;
    basis: 'exact_identifier' | 'explicit_confirmation';
    identifier: string | null;
}>;

type MemoryFormationWireScalar = Readonly<{
    operation: 'aggregate' | 'increment';
    value: number;
    unit: string;
}>;

type MemoryFormationWireCandidate = Readonly<{
    ref: string;
    entity: string;
    dataJson: string;
    attribute: string | null;
    subject: MemoryFormationWireSubject | null;
    relations: readonly MemoryFormationWireRelation[];
    evidenceRefs: readonly string[];
    externalEvidence: readonly MemoryFormationWireExternalEvidence[];
    personLink: MemoryFormationWirePersonLink | null;
    scalar: MemoryFormationWireScalar | null;
    observation: MemoryCandidate['observation'] | null;
}>;

type MemoryFormationWireBatch = Readonly<{
    candidates: readonly MemoryFormationWireCandidate[];
}>;

const contractCache = new Map<string, CompiledMemoryFormationWireContract>();
const CONTRACT_CACHE_LIMIT = 64;
const definitionTokens = new WeakMap<object, number>();
let nextDefinitionToken = 0;

export function compileMemoryFormationWireContract(
    definitions: MemoryGraphDefinitions,
    options: MemoryFormationWireContractOptions,
): CompiledMemoryFormationWireContract {
    assertPositiveInteger(options.maxCandidates, 'maxCandidates');
    assertPositiveInteger(options.maxSerializedBytes, 'maxSerializedBytes');
    const cacheKey = [
        definitionsKey(definitions),
        options.maxCandidates,
        options.maxSerializedBytes,
    ].join('|');
    const cached = contractCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const writableEntities = [...definitions.entities.values()]
        .filter((entity) => entity.model.write === 'allowed')
        .sort(compareByName);
    if (writableEntities.length === 0) {
        throw new MemoryFormationWireContractError(
            'empty_catalog',
            'Memory formation requires at least one model-writable entity.',
        );
    }
    const referenceableEntityNames = [...definitions.entities.values()]
        .filter((entity) => entity.model.visibility === 'visible')
        .map(({name}) => name)
        .sort(compareStrings);
    const writableRelationNames = [...definitions.relations.values()]
        .filter((relation) => relation.model.write === 'allowed')
        .map(({name}) => name)
        .sort(compareStrings);
    const schema = buildWireSchema(
        writableEntities.map(({name}) => name),
        referenceableEntityNames,
        writableRelationNames,
        options.maxCandidates,
    );
    const generated = toCatalogJsonSchema(schema);
    const schemaBytes = Buffer.byteLength(JSON.stringify(generated), 'utf8');
    if (schemaBytes >= MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES) {
        throw new MemoryFormationWireContractError(
            'schema_too_large',
            `Memory formation wire schema is ${schemaBytes} bytes; it must stay below `
            + `${MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES} bytes.`,
        );
    }
    const entityCatalog = buildEntityCatalog(writableEntities, definitions);
    const contractBytes = schemaBytes + Buffer.byteLength(
        entityCatalog + MEMORY_FORMATION_WIRE_RESPONSE_CONTRACT,
        'utf8',
    );
    if (contractBytes >= MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES) {
        throw new MemoryFormationWireContractError(
            'catalog_too_large',
            `Memory formation model contract is ${contractBytes} bytes; it must stay below `
            + `${MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES} bytes.`,
        );
    }

    const compiled: CompiledMemoryFormationWireContract = Object.freeze({
        jsonSchema: Object.freeze(generated),
        responseContract: MEMORY_FORMATION_WIRE_RESPONSE_CONTRACT,
        entityCatalog,
        parse: (input: unknown): MemoryCandidateBatch => decodeWireBatch(
            schema.parse(input),
            options.maxSerializedBytes,
        ),
    });
    putBounded(contractCache, cacheKey, compiled);
    return compiled;
}

function buildWireSchema(
    writableEntityNames: readonly string[],
    referenceableEntityNames: readonly string[],
    writableRelationNames: readonly string[],
    maxCandidates: number,
): z.ZodType<MemoryFormationWireBatch> {
    const candidateEntity = exactStringSchema(writableEntityNames);
    const referenceableEntity = exactStringSchema(referenceableEntityNames);
    const relationName = exactStringSchema(writableRelationNames);
    const nodeRef = z.object({
        entity: referenceableEntity,
        id: z.string().regex(/^[\s\S]{1,256}$/u),
    }).strict();
    const target: z.ZodType<MemoryFormationWireTarget> = z.union([
        z.object({candidateRef: z.string()}).strict(),
        nodeRef,
    ]);
    const subject: z.ZodType<MemoryFormationWireSubject> = z.union([
        z.object({kind: z.literal('team')}).strict(),
        z.object({
            kind: z.literal('refs'),
            refs: z.array(z.union([
                z.object({candidateRef: z.string().regex(/^[\s\S]{1,128}$/u)}).strict(),
                nodeRef,
                z.enum(MEMORY_CLAIM_SUBJECT_CONTEXT_TOKENS),
                MemorySubjectRefSchema,
            ])).min(1).max(MEMORY_FORMATION_WIRE_MAX_SUBJECT_REFS),
        }).strict(),
    ]);
    const relation: z.ZodType<MemoryFormationWireRelation> = z.object({
        relation: relationName,
        direction: z.enum(['out', 'in']),
        target,
        relationDataJson: z.string().nullable(),
    }).strict();
    const externalEvidence: z.ZodType<MemoryFormationWireExternalEvidence> = z.object({
        kind: z.string(),
        locator: z.string(),
        externalId: z.string().nullable(),
        label: z.string().nullable(),
    }).strict();
    const personLink: z.ZodType<MemoryFormationWirePersonLink> = z.object({
        subjectRef: MemorySubjectRefSchema,
        basis: z.enum(['exact_identifier', 'explicit_confirmation']),
        identifier: z.string().nullable(),
    }).strict();
    const scalar: z.ZodType<MemoryFormationWireScalar> = z.object({
        operation: z.enum(['aggregate', 'increment']),
        value: z.number(),
        unit: z.string(),
    }).strict();
    const candidate: z.ZodType<MemoryFormationWireCandidate> = z.object({
        ref: z.string(),
        entity: candidateEntity,
        dataJson: z.string(),
        attribute: z.string().nullable(),
        subject: subject.nullable(),
        relations: z.array(relation),
        evidenceRefs: z.array(z.string()).max(MEMORY_FORMATION_WIRE_MAX_EVIDENCE_REFS),
        externalEvidence: z.array(externalEvidence)
            .max(MEMORY_FORMATION_WIRE_MAX_EXTERNAL_EVIDENCE),
        personLink: personLink.nullable(),
        scalar: scalar.nullable(),
        observation: MemoryCandidateObservationSchema.nullable(),
    }).strict();
    return z.object({
        candidates: z.array(candidate).max(maxCandidates),
    }).strict();
}

function decodeWireBatch(
    input: MemoryFormationWireBatch,
    maxSerializedBytes: number,
): MemoryCandidateBatch {
    const candidates = input.candidates.map((candidate, candidateIndex): MemoryCandidate => ({
        ref: candidate.ref,
        entity: candidate.entity,
        ...(candidate.observation === null ? {} : {observation: candidate.observation}),
        data: parsePayloadObject(
            candidate.dataJson,
            maxSerializedBytes,
            ['candidates', candidateIndex, 'dataJson'],
        ),
        relations: candidate.relations.map((relation, relationIndex): MemoryCandidateRelation => ({
            relation: relation.relation,
            direction: relation.direction,
            target: relation.target,
            ...(relation.relationDataJson === null
                ? {}
                : {data: parsePayloadObject(
                    relation.relationDataJson,
                    maxSerializedBytes,
                    [
                        'candidates',
                        candidateIndex,
                        'relations',
                        relationIndex,
                        'relationDataJson',
                    ],
                )}),
        })),
        ...(candidate.attribute === null ? {} : {attribute: candidate.attribute}),
        ...(candidate.subject === null ? {} : {subject: candidate.subject}),
        evidenceRefs: candidate.evidenceRefs,
        externalEvidence: candidate.externalEvidence.map((evidence) => ({
            kind: evidence.kind,
            locator: evidence.locator,
            ...(evidence.externalId === null ? {} : {externalId: evidence.externalId}),
            ...(evidence.label === null ? {} : {label: evidence.label}),
        })),
        ...(candidate.personLink === null ? {} : {
            personLink: {
                subjectRef: candidate.personLink.subjectRef,
                basis: candidate.personLink.basis,
                ...(candidate.personLink.identifier === null
                    ? {}
                    : {identifier: candidate.personLink.identifier}),
            },
        }),
        ...(candidate.scalar === null ? {} : {scalar: candidate.scalar}),
    }));
    const batch: MemoryCandidateBatch = {candidates};
    const bytes = Buffer.byteLength(JSON.stringify(batch), 'utf8');
    if (bytes > maxSerializedBytes) {
        throw new MemoryFormationWireContractError(
            'batch_too_large',
            `Decoded memory formation batch exceeds ${maxSerializedBytes} bytes.`,
        );
    }
    return batch;
}

function parsePayloadObject(
    serialized: string,
    maxSerializedBytes: number,
    path: MemoryFormationWireContractPath,
): Readonly<Record<string, unknown>> {
    if (Buffer.byteLength(serialized, 'utf8') > maxSerializedBytes) {
        throw new MemoryFormationWireContractError(
            'payload_too_large',
            `Memory formation payload exceeds ${maxSerializedBytes} bytes.`,
            path,
        );
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(serialized) as unknown;
    } catch {
        throw new MemoryFormationWireContractError(
            'invalid_payload_json',
            'Memory formation payload is not valid JSON.',
            path,
        );
    }
    assertNoDuplicateJsonObjectKeys(serialized, path);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new MemoryFormationWireContractError(
            'payload_not_object',
            'Memory formation payload must be a JSON object.',
            path,
        );
    }
    assertSafePayloadKeys(parsed, path);
    return parsed as Readonly<Record<string, unknown>>;
}

function buildEntityCatalog(
    entities: readonly MemoryEntityDefinition[],
    definitions: MemoryGraphDefinitions,
): string {
    const visibleNames = new Set(
        [...definitions.entities.values()]
            .filter((entity) => entity.model.visibility === 'visible')
            .map(({name}) => name),
    );
    const relationMatrix = [...definitions.relations.values()]
        .filter((relation) => relation.model.write === 'allowed')
        .sort(compareByName)
        .map((relation) => {
            const generated = toCatalogJsonSchema(relation.payloadSchema);
            const renderedPayload = renderPayloadFields(generated, false).replace(/\n/gu, ';');
            const payload = renderedPayload.startsWith('payload=')
                ? renderedPayload
                : `payload=${renderedPayload}`;
            return `${relation.name}:${catalogEndpoints(relation.from, visibleNames)}`
                + `>${catalogEndpoints(relation.to, visibleNames)} `
                + payload;
        });
    const entityEntries = entities.map((entity) => {
        const generated = toCatalogJsonSchema(entity.payloadSchema);
        const claim = entity.claim !== null;
        const requirements = `claim=${String(claim)} `
            + `attribute=${claim ? 'required' : 'null'} `
            + `subject=${claim ? 'required' : 'null'} `
            + `scalar=${claim ? 'optional' : 'null'} `
            + `personLink=${entity.name === 'Person' ? 'optional' : 'null'}`;
        const guidance = entity.descriptor.memoryGuidance;
        const rules = guidance === undefined ? '' : `\nwrite: ${guidance.write.join(' ')}\nupdate: ${guidance.update.join(' ')}`;
        return `${entity.name} — ${normalizeDescription(entity.description)}\n`
            + requirements
            + rules
            + '\n'
            + renderPayloadFields(generated);
    });
    return [
        'Payloads use exactly the listed fields; ! means required and ? means optional.',
        'Relation matrix is name:from>to; * means any visible entity. Use out at from and in at to. Claims express about through subject, never a manual about relation.',
        `RELATION MATRIX\n${relationMatrix.join('\n') || '(none)'}`,
        `ENTITIES\n${entityEntries.join('\n') || '(none)'}`,
    ].join('\n');
}

function renderPayloadFields(
    schema: Readonly<Record<string, unknown>>,
    includeDescriptions = true,
): string {
    const properties = asRecord(schema.properties);
    if (properties === null) return `payload=${renderCatalogType(schema, schema, 0)}`;
    const required = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((entry): entry is string => typeof entry === 'string')
            : [],
    );
    const fields = Object.entries(properties).map(([name, value]) => {
        const field = asRecord(value);
        if (field === null) return `- ${name}${required.has(name) ? '!' : '?'} unknown`;
        const description = includeDescriptions && typeof field.description === 'string'
            ? ` — ${normalizeDescription(field.description)}`
            : '';
        return `- ${name}${required.has(name) ? '!' : '?'} `
            + `${renderCatalogType(field, schema, 0)}${description}`;
    });
    return fields.length === 0 ? 'payload={}' : fields.join('\n');
}

function toCatalogJsonSchema(schema: z.ZodType): Record<string, unknown> {
    try {
        return z.toJSONSchema(schema, {
            target: 'draft-2020-12',
            io: 'input',
            cycles: 'ref',
            reused: 'inline',
        }) as Record<string, unknown>;
    } catch {
        throw new MemoryFormationWireContractError(
            'unsupported_catalog',
            'Memory formation contains a payload schema that cannot be described to the model.',
        );
    }
}

function renderCatalogType(
    schema: Readonly<Record<string, unknown>>,
    root: Readonly<Record<string, unknown>>,
    depth: number,
    ancestors: ReadonlySet<object> = new Set(),
): string {
    if (ancestors.has(schema)) return 'recursive';
    const nestedAncestors = new Set(ancestors).add(schema);
    const referenced = resolveCatalogRef(schema, root);
    if (referenced !== null && referenced !== schema) {
        return renderCatalogType(referenced, root, depth, nestedAncestors);
    }
    if (Array.isArray(schema.enum)) {
        return `enum(${schema.enum.map(renderCatalogLiteral).join('|')})`;
    }
    if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
        return `literal(${renderCatalogLiteral(schema.const)})`;
    }
    const alternatives = Array.isArray(schema.anyOf)
        ? schema.anyOf
        : Array.isArray(schema.oneOf) ? schema.oneOf : null;
    if (alternatives !== null) {
        return alternatives.map((entry) => {
            const alternative = asRecord(entry);
            return alternative === null
                ? 'unknown'
                : renderCatalogType(alternative, root, depth + 1, nestedAncestors);
        }).join('|');
    }
    if (schema.type === 'array') {
        const items = asRecord(schema.items);
        return items === null
            ? 'array<unknown>'
            : `array<${renderCatalogType(items, root, depth + 1, nestedAncestors)}>`;
    }
    if (schema.type === 'object') {
        const properties = asRecord(schema.properties);
        if (properties === null || depth >= 3) return 'object';
        const required = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((entry): entry is string => typeof entry === 'string')
                : [],
        );
        const fields = Object.entries(properties).map(([name, value]) => {
            const field = asRecord(value);
            return `${name}${required.has(name) ? '!' : '?'}:`
                + (field === null
                    ? 'unknown'
                    : renderCatalogType(field, root, depth + 1, nestedAncestors));
        });
        return `{${fields.join(',')}}`;
    }
    const type = typeof schema.type === 'string'
        ? schema.type
        : Array.isArray(schema.type)
            ? schema.type.filter((entry): entry is string => typeof entry === 'string').join('|')
            : 'unknown';
    const format = typeof schema.format === 'string' ? `(${schema.format})` : '';
    return `${type}${format}`;
}

function resolveCatalogRef(
    schema: Readonly<Record<string, unknown>>,
    root: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
    if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/$defs/')) return schema;
    const definitions = asRecord(root.$defs);
    if (definitions === null) return null;
    return asRecord(definitions[schema.$ref.slice('#/$defs/'.length)]);
}

function renderCatalogLiteral(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Readonly<Record<string, unknown>>
        : null;
}

function normalizeDescription(value: string): string {
    const normalized = value.trim().replace(/\s+/gu, ' ');
    const sentenceEnd = normalized.search(/[.!?](?:\s|$)/u);
    const firstSentence = sentenceEnd < 0 ? normalized : normalized.slice(0, sentenceEnd + 1);
    const maxCharacters = 80;
    return firstSentence.length <= maxCharacters
        ? firstSentence
        : `${firstSentence.slice(0, maxCharacters - 1).trimEnd()}…`;
}

const UNSAFE_PAYLOAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertNoDuplicateJsonObjectKeys(
    serialized: string,
    path: MemoryFormationWireContractPath,
): void {
    let index = 0;
    const skipWhitespace = (): void => {
        while (/\s/u.test(serialized[index] ?? '')) index += 1;
    };
    const readString = (): string => {
        const start = index;
        index += 1;
        while (index < serialized.length) {
            const character = serialized[index];
            if (character === '\\') {
                index += serialized[index + 1] === 'u' ? 6 : 2;
                continue;
            }
            index += 1;
            if (character === '"') break;
        }
        return JSON.parse(serialized.slice(start, index)) as string;
    };
    const readValue = (): void => {
        skipWhitespace();
        const character = serialized[index];
        if (character === '{') {
            readObject();
            return;
        }
        if (character === '[') {
            index += 1;
            skipWhitespace();
            if (serialized[index] === ']') {
                index += 1;
                return;
            }
            while (index < serialized.length) {
                readValue();
                skipWhitespace();
                if (serialized[index] === ']') {
                    index += 1;
                    return;
                }
                index += 1;
            }
            return;
        }
        if (character === '"') {
            readString();
            return;
        }
        while (index < serialized.length && !/[\s,}\]]/u.test(serialized[index] ?? '')) {
            index += 1;
        }
    };
    const readObject = (): void => {
        const keys = new Set<string>();
        index += 1;
        skipWhitespace();
        if (serialized[index] === '}') {
            index += 1;
            return;
        }
        while (index < serialized.length) {
            skipWhitespace();
            const key = readString();
            if (keys.has(key)) {
                throw new MemoryFormationWireContractError(
                    'duplicate_payload_key',
                    'Memory formation payload contains a duplicate object key.',
                    path,
                );
            }
            keys.add(key);
            skipWhitespace();
            index += 1;
            readValue();
            skipWhitespace();
            if (serialized[index] === '}') {
                index += 1;
                return;
            }
            index += 1;
        }
    };
    readValue();
}

function assertSafePayloadKeys(value: unknown, path: MemoryFormationWireContractPath): void {
    if (Array.isArray(value)) {
        for (const entry of value) assertSafePayloadKeys(entry, path);
        return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
        if (UNSAFE_PAYLOAD_KEYS.has(key)) {
            throw new MemoryFormationWireContractError(
                'invalid_payload_json',
                'Memory formation payload contains an unsafe object key.',
                path,
            );
        }
        assertSafePayloadKeys(nested, path);
    }
}



function catalogEndpoints(
    endpoints: readonly string[],
    visibleNames: ReadonlySet<string>,
): string {
    if (endpoints.length === 0) return '*';
    const visible = endpoints.filter((name) => visibleNames.has(name)).sort(compareStrings);
    return visible.join('|') || '(unavailable)';
}

function exactStringSchema(values: readonly string[]): z.ZodType<string> {
    if (values.length === 0) return z.string();
    const [first, ...rest] = values;
    if (rest.length === 0) return z.literal(first);
    return z.enum([first, ...rest]);
}

function assertPositiveInteger(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive safe integer.`);
    }
}

function putBounded(
    cache: Map<string, CompiledMemoryFormationWireContract>,
    key: string,
    value: CompiledMemoryFormationWireContract,
): void {
    if (cache.size >= CONTRACT_CACHE_LIMIT) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, value);
}

function definitionsKey(definitions: MemoryGraphDefinitions): string {
    const entities = [...definitions.entities.values()]
        .map(definitionToken)
        .sort(compareNumbers);
    const relations = [...definitions.relations.values()]
        .map(definitionToken)
        .sort(compareNumbers);
    return `${entities.join(',')}|${relations.join(',')}`;
}

function definitionToken(definition: object): number {
    const existing = definitionTokens.get(definition);
    if (existing !== undefined) return existing;
    nextDefinitionToken += 1;
    definitionTokens.set(definition, nextDefinitionToken);
    return nextDefinitionToken;
}

function compareNumbers(left: number, right: number): number {
    return left - right;
}

function compareByName(
    left: Readonly<{name: string}>,
    right: Readonly<{name: string}>,
): number {
    return left.name.localeCompare(right.name);
}

function compareStrings(left: string, right: string): number {
    return left.localeCompare(right);
}
