import assert from 'node:assert/strict';
import {test} from 'node:test';
import Ajv2020 from 'ajv/dist/2020';
import {defineEntity, defineRelation} from '@sprout/sdk';
import {z} from 'zod';
import {
    compileMemoryCandidateContract,
    computeMemoryDefinitionDigest,
    selectContractEntities,
    MEMORY_CONTRACT_BYTE_SHARE,
} from '../../../src/features/memory/memory-candidate-compiler';
import {MemoryCandidateBatchEnvelopeSchema} from '../../../src/features/memory/memory-candidate';
import {normalizeAndFilterMemoryCandidates} from '../../../src/features/memory/formation/memory-formation-candidates';
import type {MemoryGraphDefinitions} from '../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../packages/core/src/entities/core-entities';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../../../packages/core/src/domain/core-package-contracts';
import type {SproutSchema} from '@sprout/sdk';

/** The default `mcp.toolResultMaxBytes`, and the contract's half of it. */
const DEFAULT_TOOL_RESULT_BUDGET = 262_144;
const CONTRACT_BUDGET = DEFAULT_TOOL_RESULT_BUDGET / MEMORY_CONTRACT_BYTE_SHARE;

function resolveCoreContract(contractId: string): SproutSchema | undefined {
    return CORE_PACKAGE_CONTRACT_SCHEMAS[contractId] as SproutSchema | undefined;
}

const PersonSchema = z.object({
    name: z.string().min(1),
    role: z.string().default('person'),
}).strict();
const NoteSchema = z.object({title: z.string().min(1)}).strict();
const AuthoredPayloadSchema = z.object({confidence: z.number().min(0).max(1)}).strict();

function definitions(
    activationDigest = 'activation-one',
    personSchema: z.ZodObject = PersonSchema,
): MemoryGraphDefinitions {
    const person = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'A person.',
            schema: personSchema,
        }),
        () => undefined,
    );
    const note = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/note',
            name: 'Note',
            description: 'A note.',
            schema: NoteSchema,
        }),
        () => undefined,
    );
    const entities = new Map([
        [person.name, person],
        [note.name, note],
    ]);
    const authored = buildRelationDefinition(
        '@sprout/test',
        defineRelation({
            id: 'sprout://relations/authored',
            name: 'authored',
            description: 'A person authored a note.',
            from: ['Person'],
            to: ['Note'],
            schema: AuthoredPayloadSchema,
        }),
        entities,
    );
    const relatedTo = buildRelationDefinition(
        '@sprout/test',
        defineRelation({
            id: 'sprout://relations/related-to',
            name: 'relatedTo',
            description: 'Any entry relates to any other entry.',
            from: [],
            to: [],
        }),
        entities,
    );
    return {
        activationDigest,
        entities,
        relations: new Map([
            [authored.name, authored],
            [relatedTo.name, relatedTo],
        ]),
    };
}

void test('the raw candidate envelope is open by name but strict by wire shape', () => {
    assert.equal(MemoryCandidateBatchEnvelopeSchema.safeParse({
        candidates: [{
            ref: 'local',
            entity: 'PackageOwnedEntity',
            data: {value: true},
            relations: [{
                relation: 'packageOwnedRelation',
                direction: 'out',
                target: {entity: 'OtherEntity', id: 'stored-id'},
            }],
        }],
    }).success, true);
    assert.equal(MemoryCandidateBatchEnvelopeSchema.safeParse({
        candidates: [{
            ref: 'local',
            entity: 'Entity',
            data: {},
            relations: [],
            unexpected: true,
        }],
    }).success, false);
    assert.equal(MemoryCandidateBatchEnvelopeSchema.safeParse({
        candidates: [{
            ref: 'local',
            entity: 'Entity',
            data: {},
            relations: [{
                relation: 'linkedTo',
                direction: 'out',
                target: {candidateRef: 'other', entity: 'Entity', id: 'id'},
            }],
        }],
    }).success, false);
});

void test('the compiled contract validates exact entities, relations, payloads and targets', () => {
    const contract = compileMemoryCandidateContract(definitions());
    const parsed = contract.parse({
        candidates: [
            {
                ref: 'author',
                entity: 'Person',
                data: {name: 'Ada'},
                relations: [{
                    relation: 'authored',
                    direction: 'out',
                    target: {candidateRef: 'note'},
                    data: {confidence: 0.9},
                }],
            },
            {
                ref: 'note',
                entity: 'Note',
                data: {title: 'Compiler notes'},
                relations: [{
                    relation: 'authored',
                    direction: 'in',
                    target: {entity: 'Person', id: 'existing-author'},
                    data: {confidence: 1},
                }],
            },
        ],
    });

    assert.deepEqual(parsed.candidates[0]?.data, {name: 'Ada', role: 'person'});
    assert.deepEqual(parsed.candidates[0]?.relations[0]?.data, {confidence: 0.9});
    assert.match(contract.memoryDefinitionDigest, /^sha256:[a-f0-9]{64}$/u);
    const jsonSchema = JSON.stringify(contract.jsonSchema);
    assert.match(jsonSchema, /"Person"/u);
    assert.match(jsonSchema, /"authored"/u);
    assert.match(jsonSchema, /"additionalProperties":false/u);

    assert.throws(
        () => contract.parse({
            candidates: [{ref: 'x', entity: 'Unknown', data: {}, relations: []}],
        }),
        z.ZodError,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'x',
                entity: 'Person',
                data: {name: 'Ada', extra: true},
                relations: [],
            }],
        }),
        z.ZodError,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'x',
                entity: 'Person',
                data: {name: 'Ada'},
                relations: [{
                    relation: 'authored',
                    direction: 'out',
                    target: {entity: 'Person', id: 'wrong-kind'},
                    data: {confidence: 1},
                }],
            }],
        }),
        z.ZodError,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'x',
                entity: 'Person',
                data: {name: 'Ada'},
                relations: [{
                    relation: 'authored',
                    direction: 'out',
                    target: {entity: 'Note', id: 'note-id'},
                }],
            }],
        }),
        z.ZodError,
    );
});

void test('batch validation resolves refs before enforcing relation endpoints', () => {
    const contract = compileMemoryCandidateContract(definitions());

    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'author',
                entity: 'Person',
                data: {name: 'Ada'},
                relations: [{
                    relation: 'authored',
                    direction: 'out',
                    target: {candidateRef: 'missing'},
                    data: {confidence: 1},
                }],
            }],
        }),
        /does not exist in this batch/u,
    );
    assert.throws(
        () => contract.parse({
            candidates: [
                {
                    ref: 'author',
                    entity: 'Person',
                    data: {name: 'Ada'},
                    relations: [{
                        relation: 'authored',
                        direction: 'out',
                        target: {candidateRef: 'other-person'},
                        data: {confidence: 1},
                    }],
                },
                {
                    ref: 'other-person',
                    entity: 'Person',
                    data: {name: 'Grace'},
                    relations: [],
                },
            ],
        }),
        /does not allow Person -> Person/u,
    );
    assert.throws(
        () => contract.parse({
            candidates: [
                {ref: 'same', entity: 'Person', data: {name: 'Ada'}, relations: []},
                {ref: 'same', entity: 'Note', data: {title: 'Duplicate'}, relations: []},
            ],
        }),
        /duplicates candidates\[0\]\.ref/u,
    );
});

void test('the compiled contract bounds candidate count and serialized size', () => {
    const contract = compileMemoryCandidateContract(definitions(), {
        maxCandidates: 1,
        maxSerializedBytes: 256,
    });
    assert.throws(
        () => contract.parse({
            candidates: [
                {ref: 'one', entity: 'Note', data: {title: 'one'}, relations: []},
                {ref: 'two', entity: 'Note', data: {title: 'two'}, relations: []},
            ],
        }),
        z.ZodError,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'large',
                entity: 'Note',
                data: {title: 'x'.repeat(512)},
                relations: [],
            }],
        }),
        /exceeds 256 bytes/u,
    );
    assert.throws(
        () => compileMemoryCandidateContract(definitions(), {maxCandidates: 0}),
        RangeError,
    );
});

void test('the memory definition digest ignores activation and compiler options', () => {
    const first = definitions('activation-one');
    const second = definitions('activation-two');
    const changedSchema = definitions(
        'activation-one',
        z.object({name: z.string().min(1), title: z.string()}).strict(),
    );

    assert.equal(computeMemoryDefinitionDigest(first), computeMemoryDefinitionDigest(second));
    assert.equal(
        compileMemoryCandidateContract(first).memoryDefinitionDigest,
        compileMemoryCandidateContract(first, {maxCandidates: 1}).memoryDefinitionDigest,
    );
    assert.notEqual(
        computeMemoryDefinitionDigest(first),
        computeMemoryDefinitionDigest(changedSchema),
    );
});

/**
 * The published contract is what `memory_recall(includeContract: true)` returns, and a tool
 * result over `mcp.toolResultMaxBytes` is replaced by a `tool_result_too_large` error. When
 * the published schema enumerated the legal relation matrix per entity, the shipped core
 * catalogue compiled to 1.5 MB and every agent that read the contract before writing got that
 * error instead — memory looked broken end to end. This is the guard.
 */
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
        relations.set(descriptor.name, buildRelationDefinition('@sprout/core', descriptor, entities));
    }
    return Object.freeze({activationDigest: 'core-catalogue', entities, relations});
}

void test('entity-owned guidance reaches explicit contracts and invalidates their digest', () => {
    const original = coreDefinitions();
    const service = original.entities.get('Service');
    assert.ok(service?.descriptor.memoryGuidance);
    const contract = compileMemoryCandidateContract(original);
    const serialized = JSON.stringify(contract.jsonSchema);
    for (const rules of Object.values(service.descriptor.memoryGuidance)) {
        for (const rule of rules) assert.ok(serialized.includes(rule), rule);
    }
    const changed = buildEntityDefinition(service.packageName, {
        ...service.descriptor,
        memoryGuidance: {...service.descriptor.memoryGuidance, write: ['Use the new package rule.']},
    }, resolveCoreContract);
    const definitionsWithGuidance = {
        ...original, entities: new Map(original.entities).set('Service', changed),
    };
    assert.notEqual(computeMemoryDefinitionDigest(original), computeMemoryDefinitionDigest(definitionsWithGuidance));
    assert.notEqual(compileMemoryCandidateContract(definitionsWithGuidance), contract);
    assert.match(JSON.stringify(compileMemoryCandidateContract(definitionsWithGuidance).jsonSchema), /Use the new package rule/u);
});

void test('explicit evidence references do not enable auto-formation-only fields', () => {
    const definitions = coreDefinitions();
    const contract = compileMemoryCandidateContract(definitions, {evidenceReferences: true});
    const candidate = {
        ref: 'rule', entity: 'OperatingRule', data: {statement: 'Require review.'},
        attribute: 'review', subject: {kind: 'team'}, relations: [], evidenceRefs: ['source:m1'],
    };
    assert.deepEqual(contract.parse({candidates: [candidate]}).candidates[0]?.evidenceRefs, ['source:m1']);
    assert.throws(() => compileMemoryCandidateContract(definitions).parse({candidates: [candidate]}), z.ZodError);
    for (const field of ['externalEvidence', 'personLink', 'observation', 'scalar']) {
        assert.throws(() => contract.parse({candidates: [{...candidate, [field]: null}]}), z.ZodError);
    }
});

void test('a claim can name a same-batch subject but not a missing or self subject', () => {
    const contract = compileMemoryCandidateContract(coreDefinitions());
    const service = {
        ref: 'service', entity: 'Service', data: {key: 'admin-backend', name: 'admin-backend',
            summary: 'Administration service.'}, relations: [],
    };
    const rule = {
        ref: 'rule', entity: 'OperatingRule', data: {statement: 'Require ABAC policy review.'},
        attribute: 'abac_policy', subject: {kind: 'refs', refs: [{candidateRef: 'service'}]}, relations: [],
    };
    assert.equal(contract.parse({candidates: [rule, service]}).candidates.length, 2);
    assert.equal(normalizeAndFilterMemoryCandidates(contract, {candidates: [rule, service]}, [])
        .batch.candidates.length, 2, 'formation body repair must retain same-batch subjects');
    const secret = 'private-api-token-exact-value';
    const filtered = normalizeAndFilterMemoryCandidates(contract, {candidates: [rule,
        {...service, data: {...service.data, summary: `Contains ${secret}`}},
    ]}, [secret]);
    assert.deepEqual(filtered.batch.candidates, [], 'removing a secret-bearing subject removes its dependent rule');
    for (const candidateRef of ['missing', 'rule']) {
        assert.throws(() => contract.parse({candidates: [
            {...rule, subject: {kind: 'refs', refs: [{candidateRef}]}}, service,
        ]}), /subject candidateRef must resolve/u);
    }
});

void test('the shipped catalogue publishes a contract that fits a tool result', () => {
    const definitions = coreDefinitions();
    const selection = selectContractEntities(definitions, CONTRACT_BUDGET);
    const contract = compileMemoryCandidateContract(Object.freeze({
        activationDigest: definitions.activationDigest,
        entities: new Map(selection.entities.map((entity) => [entity.name, entity])),
        relations: definitions.relations,
    }));
    const bytes = Buffer.byteLength(JSON.stringify(contract.jsonSchema), 'utf8');
    assert.ok(
        bytes <= CONTRACT_BUDGET,
        `the core catalogue publishes ${bytes} bytes of JSON Schema, over the ${CONTRACT_BUDGET} budget`,
    );
    // Every model-writable kind is still accounted for: described, or named as omitted.
    // Engine-owned kinds are neither writable nor disclosed as budget omissions.
    assert.deepEqual(
        new Set([...selection.entities.map((entity) => entity.name), ...selection.omitted]),
        new Set([...definitions.entities.values()]
            .filter((entity) => entity.model.write === 'allowed')
            .map((entity) => entity.name)),
    );
});

void test('assertion and event candidates do not require or accept synthetic keys', () => {
    const core = coreDefinitions();
    const keylessKinds = [
        'Decision',
        'Episode',
        'Fact',
        'OperatingRule',
        'Preference',
    ] as const;
    const entities = new Map(keylessKinds.map((kind) => {
        const entity = core.entities.get(kind);
        assert.ok(entity, `missing core entity ${kind}`);
        return [kind, entity] as const;
    }));
    const contract = compileMemoryCandidateContract(Object.freeze({
        activationDigest: 'keyless-assertions',
        entities,
        relations: new Map(),
    }));
    const candidates = [{
        ref: 'decision',
        entity: 'Decision',
        data: {statement: 'The team decided to use SQLite.'},
        attribute: 'database choice',
        subject: {kind: 'team'},
        relations: [],
    }, {
        ref: 'episode',
        entity: 'Episode',
        data: {
            title: 'Bike repair',
            summary: 'The bicycle gears were repaired in mid-February 2023.',
            occurredAt: '2023-02-15T00:00:00.000Z',
            timePrecision: 'approximate',
            timeDescription: 'mid-February 2023',
        },
        relations: [],
    }, {
        ref: 'fact',
        entity: 'Fact',
        data: {
            statement: 'The next team meeting is scheduled for January 17, 2023.',
            validAt: '2023-01-17T00:00:00.000Z',
        },
        attribute: 'next team meeting',
        subject: {kind: 'team'},
        relations: [],
    }, {
        ref: 'rule',
        entity: 'OperatingRule',
        data: {statement: 'Every release must be reviewed.'},
        attribute: 'release review gate',
        subject: {kind: 'team'},
        relations: [],
    }, {
        ref: 'preference',
        entity: 'Preference',
        data: {
            statement: 'The user prefers concise reports.',
            category: 'formatting',
        },
        attribute: 'report length',
        subject: {kind: 'refs', refs: ['current_user']},
        relations: [],
    }];

    const parsed = contract.parse({candidates});
    assert.equal(parsed.candidates.length, keylessKinds.length);
    assert.ok(parsed.candidates.every((candidate) => (
        !Object.prototype.hasOwnProperty.call(candidate.data, 'key')
    )));
    assert.throws(
        () => contract.parse({
            candidates: [{
                ...candidates[2],
                data: {...candidates[2]?.data, key: 'team-meeting'},
            }],
        }),
        /[Uu]nrecognized key/u,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'subjectless-fact',
                entity: 'Fact',
                data: {statement: 'Atlas uses PostgreSQL.'},
                attribute: 'database',
                relations: [],
            }],
        }),
        /subject/u,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'payload-subject',
                entity: 'Fact',
                data: {statement: 'Atlas uses PostgreSQL.', subject: 'Atlas'},
                attribute: 'database',
                subject: {kind: 'team'},
                relations: [],
            }],
        }),
        /[Uu]nrecognized key/u,
    );
});

void test('canonical validation reports the selected entity field instead of a union collapse', () => {
    const contract = compileMemoryCandidateContract(coreDefinitions(), {
        sourceReferences: true,
    });
    const validNote = {
        ref: 'mba-recommendations',
        entity: 'Note',
        data: {
            title: 'MBA programs to research',
            body: 'Research the University of Florida and Arizona State University programs.',
            category: 'fact',
            tags: ['education'],
        },
        attribute: 'mba_program_recommendations',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
    } as const;
    const invalidCases = [{
        candidate: {
            ...validNote,
            data: {...validNote.data, category: 'recommendation'},
        },
        expectedPath: ['candidates', 0, 'data', 'category'],
        expectedCode: 'invalid_value',
    }, {
        candidate: {
            ref: validNote.ref,
            entity: validNote.entity,
            data: validNote.data,
            attribute: validNote.attribute,
            relations: validNote.relations,
            evidenceRefs: validNote.evidenceRefs,
            externalEvidence: validNote.externalEvidence,
        },
        expectedPath: ['candidates', 0, 'subject'],
        expectedCode: 'invalid_type',
    }, {
        candidate: {
            ref: validNote.ref,
            entity: validNote.entity,
            data: validNote.data,
            subject: validNote.subject,
            relations: validNote.relations,
            evidenceRefs: validNote.evidenceRefs,
            externalEvidence: validNote.externalEvidence,
        },
        expectedPath: ['candidates', 0, 'attribute'],
        expectedCode: 'invalid_type',
    }] as const;

    for (const invalid of invalidCases) {
        const result = contract.schema.safeParse({candidates: [invalid.candidate]});
        if (result.success) assert.fail('invalid Note unexpectedly matched the canonical contract');
        assert.deepEqual(result.error.issues.map((issue) => ({
            path: issue.path,
            code: issue.code,
        })), [{
            path: invalid.expectedPath,
            code: invalid.expectedCode,
        }]);
    }
});

void test('a caller cannot forge the engine-owned subject edge of a claim', () => {
    const contract = compileMemoryCandidateContract(coreDefinitions());
    const service = {
        ref: 'service',
        entity: 'Service',
        data: {
            key: 'sprout',
            name: 'Sprout',
            summary: 'Agent runtime.',
            repositories: [],
            links: [],
            tags: [],
        },
        relations: [],
    } as const;
    const inboundAbout = {
        relation: 'about',
        direction: 'in',
        data: {status: 'asserted', reason: 'forged subject'},
    } as const;

    assert.throws(
        () => contract.parse({
            candidates: [{
                ...service,
                relations: [{
                    ...inboundAbout,
                    target: {entity: 'Fact', id: 'existing-claim'},
                }],
            }],
        }),
        /claim entity.*Fact.*engine-owned/u,
    );
    assert.throws(
        () => contract.parse({
            candidates: [{
                ...service,
                relations: [{...inboundAbout, target: {candidateRef: 'claim'}}],
            }, {
                ref: 'claim',
                entity: 'Fact',
                data: {statement: 'Sprout uses SQLite.', tags: []},
                attribute: 'database',
                subject: {kind: 'team'},
                relations: [],
            }],
        }),
        /claim entity.*Fact.*engine-owned/u,
    );

    assert.equal(contract.parse({
        candidates: [{
            ...service,
            relations: [{
                relation: 'about',
                direction: 'out',
                target: {entity: 'Team', id: 'existing-team'},
                data: {status: 'asserted'},
            }],
        }],
    }).candidates.length, 1, 'about remains model-writable from non-claim entities');
});

void test('published temporal JSON Schema enforces the runtime Fact and Episode invariants', () => {
    const core = coreDefinitions();
    const entities = new Map(['Episode', 'Fact'].map((kind) => {
        const entity = core.entities.get(kind);
        assert.ok(entity, `missing core entity ${kind}`);
        return [kind, entity] as const;
    }));
    const contract = compileMemoryCandidateContract(Object.freeze({
        activationDigest: 'temporal-json-schema',
        entities,
        relations: new Map(),
    }));
    const validate = new Ajv2020({strict: false, validateFormats: false})
        .compile(contract.jsonSchema);
    const fact = {
        ref: 'deadline',
        entity: 'Fact',
        data: {statement: 'The release is due next sprint.', relativeAnchor: 'next sprint'},
        attribute: 'release deadline',
        subject: {kind: 'team'},
        relations: [],
    };
    const recurrence = {
        ref: 'standup',
        entity: 'Episode',
        data: {
            title: 'Team standup',
            summary: 'The team meets every weekday.',
            recurrence: 'Every weekday at 10:00 Europe/Moscow',
            participants: [],
            tags: [],
        },
        relations: [],
    };
    const unresolvedOccurrence = {
        ref: 'certification',
        entity: 'Episode',
        data: {
            title: 'Completed certification',
            summary: 'A participant completed a certification last month.',
            timeDescription: 'last month',
            participants: ['participant'],
            tags: [],
        },
        relations: [],
    };

    assert.equal(
        validate({candidates: [fact, recurrence, unresolvedOccurrence]}),
        true,
        JSON.stringify(validate.errors),
    );
    assert.equal(validate({
        candidates: [{
            ...unresolvedOccurrence,
            data: {
                ...unresolvedOccurrence.data,
                occurredAt: '2026-08-01T00:00:00.000Z',
                timePrecision: 'month',
            },
        }],
    }), true, JSON.stringify(validate.errors));
    assert.equal(validate({
        candidates: [{
            ...fact,
            data: {...fact.data, validAt: '2026-09-14T00:00:00.000Z'},
        }],
    }), false);
    assert.equal(validate({
        candidates: [{
            ...recurrence,
            data: {...recurrence.data, occurredAt: '2026-09-07T07:00:00.000Z'},
        }],
    }), false);
    assert.equal(validate({
        candidates: [{
            ...unresolvedOccurrence,
            data: {...unresolvedOccurrence.data, timePrecision: 'month'},
        }],
    }), false);
    assert.equal(validate({
        candidates: [{
            ...recurrence,
            data: {...recurrence.data, timePrecision: 'exact'},
        }],
    }), false);
    assert.equal(validate({
        candidates: [{
            ...recurrence,
            data: {
                title: recurrence.data.title,
                summary: recurrence.data.summary,
                participants: [],
                tags: [],
            },
        }],
    }), false);
});

void test('numeric scalar semantics are formation-only and strictly validated', () => {
    const definitions = coreDefinitions();
    const candidate = {
        ref: 'timeout',
        entity: 'Fact',
        data: {statement: 'Timeout is 45000 ms.'},
        attribute: 'timeout',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
        scalar: {operation: 'aggregate', value: 45, unit: 's'},
    } as const;
    const formationContract = compileMemoryCandidateContract(definitions, {
        sourceReferences: true,
    });
    assert.deepEqual(
        formationContract.parse({candidates: [candidate]}).candidates[0]?.scalar,
        {operation: 'aggregate', value: 45, unit: 's'},
    );
    assert.throws(
        () => compileMemoryCandidateContract(definitions).parse({candidates: [candidate]}),
        /[Uu]nrecognized key/u,
    );
    assert.throws(
        () => formationContract.parse({
            candidates: [{
                ...candidate,
                scalar: {operation: 'increment', value: 45, unit: 'SECONDS'},
            }],
        }),
        /invalid string/iu,
    );
});

void test('a catalogue that does not fit keeps the kinds it can and names the rest', () => {
    const definitions = coreDefinitions();
    // A budget only a couple of kinds can fit forces the selection to actually choose.
    const selection = selectContractEntities(definitions, 8_192);
    assert.ok(selection.omitted.length > 0, 'a tight budget must omit something');
    assert.ok(selection.entities.length > 0, 'a tight budget must still describe something');
    const contract = compileMemoryCandidateContract(Object.freeze({
        activationDigest: definitions.activationDigest,
        entities: new Map(selection.entities.map((entity) => [entity.name, entity])),
        relations: definitions.relations,
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(contract.jsonSchema), 'utf8') <= 8_192);
});

void test('the published relation shape is the open one, while validation stays exact', () => {
    const contract = compileMemoryCandidateContract(definitions());
    const published = JSON.stringify(contract.jsonSchema);

    // The relation payload is published open — its exact schema is enforced, not advertised.
    assert.doesNotMatch(published, /confidence/u);
    // The relation names an entity can take part in are still published.
    assert.match(published, /"authored"/u);

    // ...and the exact payload is what actually validates.
    assert.throws(
        () => contract.parse({
            candidates: [{
                ref: 'person-1',
                entity: 'Person',
                data: {name: 'Ada'},
                relations: [{
                    relation: 'authored',
                    direction: 'out',
                    target: {candidateRef: 'note-1'},
                    data: {confidence: 42},
                }],
            }, {
                ref: 'note-1',
                entity: 'Note',
                data: {title: 'A note'},
                relations: [],
            }],
        }),
        /confidence/u,
    );
});

void test('contracts are reused for the same definitions, and never across a schema change', () => {
    const definitionSet = definitions();
    const first = compileMemoryCandidateContract(definitionSet);
    assert.equal(
        compileMemoryCandidateContract(definitionSet),
        first,
        'compiling the same definitions again must reuse the compiled contract',
    );
    // A selected view is a fresh container over the same definition objects, which is what
    // every read path builds — it must hit the same entry.
    assert.equal(
        compileMemoryCandidateContract(Object.freeze({
            activationDigest: 'a-different-activation-digest',
            entities: new Map(definitionSet.entities),
            relations: new Map(definitionSet.relations),
        })),
        first,
    );

    // Generating the schema costs hundreds of milliseconds over a real catalogue and sits on
    // the write path, so the reuse above is what makes it affordable. It must never outlive
    // the definitions it was compiled from: a changed payload schema is a different contract
    // even when every name and the activation digest stay identical.
    const changed = compileMemoryCandidateContract(definitions(
        'activation-one',
        z.object({name: z.string().min(1), role: z.string(), rank: z.number()}).strict(),
    ));
    assert.notEqual(changed, first);
    assert.notEqual(changed.memoryDefinitionDigest, first.memoryDefinitionDigest);

    // Options are part of what a contract is: a formation batch allows more candidates than
    // an interactive one, and the two must not share an entry.
    assert.notEqual(
        compileMemoryCandidateContract(definitionSet, {maxCandidates: 25}),
        first,
    );
});

void test('a selection is reused per definitions and budget', () => {
    const definitionSet = definitions();
    const first = selectContractEntities(definitionSet, 65_536);
    assert.equal(
        selectContractEntities(Object.freeze({
            activationDigest: definitionSet.activationDigest,
            entities: new Map(definitionSet.entities),
            relations: new Map(definitionSet.relations),
        }), 65_536),
        first,
    );
    assert.notEqual(selectContractEntities(definitionSet, 8_192), first);
});
