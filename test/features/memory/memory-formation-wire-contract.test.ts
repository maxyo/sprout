import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {defineEntity, defineRelation, type SproutSchema} from '@sprout/sdk';
import {z} from 'zod';
import Ajv2020 from 'ajv/dist/2020';
import {isOpenAiStrictResponseSchemaSupported} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {loadBuiltInAgents} from '../../../src/features/agent-configs/built-in';
import {
    compileMemoryCandidateContract,
} from '../../../src/features/memory/memory-candidate-compiler';
import {
    restrictMemoryGraphDefinitions,
    type MemoryGraphDefinitions,
} from '../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import {
    compileMemoryFormationWireContract,
    MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES,
    MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES,
    MemoryFormationWireContractError,
} from '../../../src/features/memory/formation/memory-formation-wire-contract';
import {
    assertMemoryCandidateBodiesMatchContract,
    normalizeAndFilterMemoryCandidates,
} from '../../../src/features/memory/formation/memory-formation-candidates';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../../../packages/core/src/domain/core-package-contracts';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../packages/core/src/entities/core-entities';

const MAX_CANDIDATES = 15;
const MAX_SERIALIZED_BYTES = 48 * 1_024;

void test('the full shipped memory catalogue has a bounded native-strict wire contract', () => {
    const definitions = coreDefinitions();
    const wire = wireContract(definitions);
    const schemaBytes = Buffer.byteLength(JSON.stringify(wire.jsonSchema), 'utf8');
    const totalBytes = schemaBytes + Buffer.byteLength(
        wire.entityCatalog + wire.responseContract,
        'utf8',
    );

    assert.equal(isOpenAiStrictResponseSchemaSupported(wire.jsonSchema), true);
    assert.ok(schemaBytes < MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES, `${schemaBytes} schema bytes`);
    assert.ok(totalBytes < MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES, `${totalBytes} contract bytes`);
    for (const entity of definitions.entities.values()) {
        assert.equal(
            wire.entityCatalog.includes(`${entity.name} —`),
            entity.model.write === 'allowed',
            `catalog visibility for ${entity.name}`,
        );
    }
    assert.match(wire.entityCatalog, /Fact —[^\n]*\nclaim=true attribute=required subject=required scalar=optional personLink=null/u);
    assert.match(wire.entityCatalog, /Person —[^\n]*\nclaim=false attribute=null subject=null scalar=null personLink=optional/u);
    assert.match(wire.entityCatalog, /Fact[^]*validAt and relativeAnchor are mutually exclusive/u);
    assert.match(wire.entityCatalog, /Task[^]*candidateRef to a supported Task created in the same batch/u);
    assert.match(wire.entityCatalog, /Fact[^]*reporting observer belongs in evidenceRefs, not in the claim subject/u);
    assert.match(
        wire.entityCatalog,
        /Episode[^]*unresolved occurrence with timeDescription only[^]*timePrecision requires occurredAt/u,
    );
    assert.doesNotMatch(wire.entityCatalog, /ConversationSource —/u);
    assert.doesNotMatch(wire.entityCatalog, /PrincipalIdentity —/u);
    assert.doesNotMatch(wire.entityCatalog, /payload=payload=/u);
    for (const name of ['Service', 'OperatingRule']) {
        const entity = definitions.entities.get(name);
        assert.ok(entity?.descriptor.memoryGuidance);
        for (const rules of [entity.descriptor.memoryGuidance.write, entity.descriptor.memoryGuidance.update]) {
            for (const rule of rules) assert.ok(wire.entityCatalog.includes(rule), rule);
        }
    }
    for (const field of [
        'candidates', 'ref', 'entity', 'dataJson', 'attribute', 'subject',
        'relations', 'evidenceRefs', 'externalEvidence', 'personLink', 'scalar',
        'relation', 'direction', 'target', 'relationDataJson', 'candidateRef',
        'kind', 'locator', 'externalId', 'label', 'subjectRef', 'basis',
        'identifier', 'operation', 'value', 'unit',
    ]) {
        assert.match(wire.responseContract, new RegExp(`\\b${field}\\b`, 'u'));
    }
    assert.match(wire.responseContract, /Every key shown below is required/u);
    assert.match(wire.responseContract, /no other keys are allowed/u);

    const reversed: MemoryGraphDefinitions = {
        activationDigest: 'different-container',
        entities: new Map([...definitions.entities].reverse()),
        relations: new Map([...definitions.relations].reverse()),
    };
    assert.equal(wireContract(reversed), wire);
});

void test('the shipped assistant formation policy stays below the production contract budget', () => {
    const assistant = loadBuiltInAgents(resolve('agents'))
        .find((agent) => agent.name === 'assistant');
    assert.ok(assistant?.memory?.formation);
    const definitions = restrictMemoryGraphDefinitions(
        coreDefinitions(),
        assistant.memory.entities,
    );
    const wire = wireContract(definitions);
    const schemaBytes = Buffer.byteLength(JSON.stringify(wire.jsonSchema), 'utf8');
    const totalBytes = schemaBytes + Buffer.byteLength(
        wire.entityCatalog + wire.responseContract,
        'utf8',
    );

    assert.equal(isOpenAiStrictResponseSchemaSupported(wire.jsonSchema), true);
    assert.ok(schemaBytes < MEMORY_FORMATION_WIRE_SCHEMA_MAX_BYTES, `${schemaBytes} schema bytes`);
    assert.ok(totalBytes < MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES, `${totalBytes} contract bytes`);
});

void test('the catalog describes relation endpoints, directions and required payload fields once', () => {
    const definitions = relationDefinitions();
    const catalog = wireContract(definitions).entityCatalog;

    assert.match(catalog, /authored:Person>Record payload=- confidence! number/u);
    assert.match(catalog, /Use out at from and in at to/u);
    assert.equal(catalog.match(/authored:Person>Record/gu)?.length, 1);
    assert.match(catalog, /Record —[^]*- title! string — Short durable title\./u);
    assert.doesNotMatch(catalog, /payload=payload=/u);
});

void test('wire candidates decode nullable sentinels before the canonical contract validates them', () => {
    const definitions = coreDefinitions();
    const wire = wireContract(definitions);
    const decoded = wire.parse({
        candidates: [{
            ref: 'fact-1',
            entity: 'Fact',
            dataJson: JSON.stringify({statement: 'Atlas timeout is 45 seconds.'}),
            attribute: 'timeout',
            subject: {kind: 'team'},
            relations: [{
                relation: 'relatesTo',
                direction: 'out',
                target: {entity: 'Person', id: 'person-existing'},
                relationDataJson: JSON.stringify({reason: 'Reported by the owner.'}),
            }],
            evidenceRefs: ['source:m1'],
            externalEvidence: [{
                kind: 'confluence',
                locator: 'https://confluence.example/atlas',
                externalId: null,
                label: null,
            }],
            personLink: null,
            scalar: {operation: 'aggregate', value: 45, unit: 's'},
            observation: 'current',
        }, {
            ref: 'person-1',
            entity: 'Person',
            dataJson: JSON.stringify({
                key: 'ada-lovelace',
                fullName: 'Ada Lovelace',
                summary: 'Owner of Atlas.',
            }),
            attribute: null,
            subject: null,
            relations: [],
            evidenceRefs: ['source:m1'],
            externalEvidence: [],
            personLink: {
                subjectRef: 'subject:a1',
                basis: 'exact_identifier',
                identifier: '@ada',
            },
            scalar: null, observation: null,
        }],
    });

    assert.deepEqual(decoded.candidates[0]?.externalEvidence, [{
        kind: 'confluence',
        locator: 'https://confluence.example/atlas',
    }]);
    assert.equal('personLink' in (decoded.candidates[0] ?? {}), false);
    assert.equal(decoded.candidates[0]?.observation, 'current');
    assert.equal('attribute' in (decoded.candidates[1] ?? {}), false);
    assert.equal('subject' in (decoded.candidates[1] ?? {}), false);
    assert.equal('scalar' in (decoded.candidates[1] ?? {}), false);
    const relation = decoded.candidates[0]?.relations[0];
    assert.deepEqual(relation?.data, {reason: 'Reported by the owner.'});

    const canonical = compileMemoryCandidateContract(definitions, {
        maxCandidates: MAX_CANDIDATES,
        maxSerializedBytes: MAX_SERIALIZED_BYTES,
        sourceReferences: true,
    }).parse(decoded);
    assert.deepEqual(canonical.candidates[1]?.data, {
        key: 'ada-lovelace',
        fullName: 'Ada Lovelace',
        aliases: [],
        summary: 'Owner of Atlas.',
        tags: [],
    });
});

void test('native wire schema and decoder accept only canonical subject references', () => {
    const wire = wireContract(coreDefinitions());
    const validate = new Ajv2020({strict: false}).compile(wire.jsonSchema);
    const batchFor = (refs: readonly unknown[]) => ({
        candidates: [{...wireCandidate(), subject: {kind: 'refs', refs}}],
    });
    for (const ref of ['current_user', 'subject:a1', 'subject:a99999', {entity: 'Team', id: 'known-team'},
        {candidateRef: 'service-created-in-this-batch'}]) {
        const batch = batchFor([ref]);
        assert.equal(validate(batch), true, JSON.stringify(validate.errors));
        assert.deepEqual(wire.parse(batch).candidates[0]?.subject, {kind: 'refs', refs: [ref]});
    }
    for (const refs of [[], ['source:m1'], ['subject:a0'], ['subject:a100000'], ['subject:a1 '],
        ['user-123'], ['Alice'], [{entity: 'Team', id: ''}]]) {
        const batch = batchFor(refs);
        assert.equal(validate(batch), false, JSON.stringify(refs));
        assert.throws(() => wire.parse(batch), z.ZodError);
    }
    assert.match(wire.responseContract, /never a source:mN evidence ref, name, or raw user ID/u);
});

void test('wire decoding fails closed on malformed, ambiguous, unsafe and oversized payloads', () => {
    const wire = wireContract(coreDefinitions(), 2, 512);
    const base = wireCandidate();
    const invalidPayloads = [
        '{',
        'null',
        '[]',
        '42',
        '"text"',
        '{"statement":"first","statement":"second"}',
        '{"nested":{"constructor":{}}}',
        JSON.stringify({statement: 'x'.repeat(600)}),
    ];
    for (const dataJson of invalidPayloads) {
        assert.throws(
            () => wire.parse({candidates: [{...base, dataJson}]}),
            (error: unknown) => error instanceof MemoryFormationWireContractError,
            dataJson.slice(0, 30),
        );
    }
    for (const relationDataJson of ['{', '[]', '{"reason":"a","reason":"b"}']) {
        assert.throws(
            () => wire.parse({
                candidates: [{
                    ...base,
                    relations: [{
                        relation: 'relatesTo',
                        direction: 'out',
                        target: {candidateRef: 'fact-1'},
                        relationDataJson,
                    }],
                }],
            }),
            (error: unknown) => error instanceof MemoryFormationWireContractError,
        );
    }
    const {scalar: _scalar, ...missingSentinel} = base;
    assert.throws(() => wire.parse({candidates: [missingSentinel]}), z.ZodError);
    assert.throws(
        () => wire.parse({candidates: [{...base, unexpected: true}]}),
        z.ZodError,
    );
    assert.throws(
        () => wire.parse({unexpected: true, candidates: []}),
        z.ZodError,
    );
    assert.throws(
        () => wire.parse({candidates: [base, {...base, ref: 'fact-2'}, {...base, ref: 'fact-3'}]}),
        z.ZodError,
    );

    const batchLimited = wireContract(coreDefinitions(), 2, 300);
    const medium = JSON.stringify({statement: 'x'.repeat(110)});
    assert.throws(
        () => batchLimited.parse({
            candidates: [
                {...base, dataJson: medium},
                {...base, ref: 'fact-2', dataJson: medium},
            ],
        }),
        (error: unknown) => error instanceof MemoryFormationWireContractError
            && error.code === 'batch_too_large',
    );
});

void test('dynamic entity, endpoint and temporal semantics remain canonical authority', () => {
    const definitions = coreDefinitions();
    const wire = wireContract(definitions);
    const unresolvedOccurrence = wire.parse({
        candidates: [{
            ref: 'certification',
            entity: 'Episode',
            dataJson: JSON.stringify({
                title: 'Completed certification',
                summary: 'A participant completed a certification last month.',
                timeDescription: 'last month',
                participants: ['participant'],
                tags: [],
            }),
            attribute: null,
            subject: null,
            relations: [],
            evidenceRefs: ['source:m1'],
            externalEvidence: [],
            personLink: null,
            scalar: null, observation: null,
        }],
    });
    const invalidTemporal = wire.parse({
        candidates: [{
            ...wireCandidate(),
            dataJson: JSON.stringify({
                statement: 'Release is due next sprint and at a fixed instant.',
                validAt: '2026-09-14T00:00:00.000Z',
                relativeAnchor: 'next sprint',
            }),
        }],
    });
    const illegalEndpoint = wire.parse({
        candidates: [{
            ...wireCandidate(),
            relations: [{
                relation: 'causedBy',
                direction: 'out',
                target: {entity: 'Person', id: 'person-1'},
                relationDataJson: null,
            }],
        }],
    });
    const canonical = compileMemoryCandidateContract(definitions, {
        maxCandidates: MAX_CANDIDATES,
        maxSerializedBytes: MAX_SERIALIZED_BYTES,
        sourceReferences: true,
    });

    assert.doesNotThrow(() => canonical.parse(unresolvedOccurrence));
    assert.doesNotThrow(
        () => assertMemoryCandidateBodiesMatchContract(canonical, unresolvedOccurrence),
    );
    assert.throws(() => canonical.parse(invalidTemporal), z.ZodError);
    assert.throws(
        () => assertMemoryCandidateBodiesMatchContract(canonical, invalidTemporal),
        z.ZodError,
    );
    assert.doesNotThrow(
        () => assertMemoryCandidateBodiesMatchContract(canonical, illegalEndpoint),
    );
    assert.throws(() => canonical.parse(illegalEndpoint), z.ZodError);
    assert.deepEqual(
        normalizeAndFilterMemoryCandidates(canonical, illegalEndpoint, []).batch
            .candidates[0]?.relations,
        [],
    );
    assert.throws(
        () => wire.parse({candidates: [{...wireCandidate(), entity: 'Unknown'}]}),
        z.ZodError,
    );
});

function wireCandidate(): Readonly<Record<string, unknown>> {
    return {
        ref: 'fact-1',
        entity: 'Fact',
        dataJson: JSON.stringify({statement: 'Atlas uses PostgreSQL.'}),
        attribute: 'database',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
        personLink: null,
        scalar: null, observation: null,
    };
}

function wireContract(
    definitions: MemoryGraphDefinitions,
    maxCandidates = MAX_CANDIDATES,
    maxSerializedBytes = MAX_SERIALIZED_BYTES,
) {
    return compileMemoryFormationWireContract(definitions, {
        maxCandidates,
        maxSerializedBytes,
    });
}

function coreDefinitions(): MemoryGraphDefinitions {
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of CORE_ENTITIES) {
        entities.set(
            descriptor.name,
            buildEntityDefinition('@sprout/core', descriptor, resolveCoreContract),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of CORE_RELATIONS) {
        relations.set(
            descriptor.name,
            buildRelationDefinition('@sprout/core', descriptor, entities),
        );
    }
    return Object.freeze({activationDigest: 'core-catalogue', entities, relations});
}

function relationDefinitions(): MemoryGraphDefinitions {
    const person = buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://test/person',
        name: 'Person',
        description: 'A person.',
        schema: z.object({name: z.string()}).strict(),
    }), () => undefined);
    const record = buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://test/record',
        name: 'Record',
        description: 'A durable record.',
        schema: z.object({
            title: z.string().describe('Short durable title.'),
            detail: z.string().optional(),
        }).strict(),
    }), () => undefined);
    const entities = new Map([
        [person.name, person],
        [record.name, record],
    ]);
    const authored = buildRelationDefinition('@sprout/test', defineRelation({
        id: 'sprout://test/authored',
        name: 'authored',
        description: 'The person authored the record.',
        from: ['Person'],
        to: ['Record'],
        schema: z.object({confidence: z.number()}).strict(),
    }), entities);
    return {
        activationDigest: 'relation-catalogue',
        entities,
        relations: new Map([[authored.name, authored]]),
    };
}

function resolveCoreContract(contractId: string): SproutSchema | undefined {
    return CORE_PACKAGE_CONTRACT_SCHEMAS[contractId] as SproutSchema | undefined;
}
