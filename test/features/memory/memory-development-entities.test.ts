import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import type {SproutEntity, SproutRelation, SproutSchema} from '@sprout/sdk';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../packages/core/src/entities/core-entities';
import {
    DEVELOPMENT_ENTITIES,
    DEVELOPMENT_RELATIONS,
    PROJECT_RULE_ENTITY_ID,
    PROJECT_RULE_SOURCES,
    ProjectRuleSchema,
    REVIEW_FINDING_DISPOSITIONS,
    REVIEW_FINDING_ENTITY_ID,
    REVIEW_FINDING_SEVERITIES,
    REVIEW_FINDING_STANDARD_DOMAINS,
    ReviewFindingSchema,
    SCM_PROVIDERS,
} from '../../../packages/core/src/entities/development-entities';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../../../packages/core/src/domain/core-package-contracts';
import {
    SCM_MEMORY_ENTITIES,
    SCM_MEMORY_RELATIONS,
} from '../../../packages/scm/src/entities';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import {compileMemoryCandidateContract} from '../../../src/features/memory/memory-candidate-compiler';
import {
    compileMemoryFormationWireContract,
    MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES,
} from '../../../src/features/memory/formation/memory-formation-wire-contract';
import {entityMemoryGuidanceDescription} from '../../../src/features/memory/memory-entity-guidance';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';

const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const LOCK_PATH = path.join(PROJECT_ROOT, 'packages/entities.lock.json');

type LockEntry = Readonly<{
    id: string;
    kind: 'entity' | 'relation';
    name: string;
    packageName: string;
}>;

function resolveContract(contractId: string): SproutSchema | undefined {
    return CORE_PACKAGE_CONTRACT_SCHEMAS[contractId] as SproutSchema | undefined;
}

/**
 * The whole declared graph, not just the core half: `findingOf` and `ruleOf`
 * cross the package boundary, so nothing about them can be checked against one
 * package's entity map alone.
 */
function fullGraph(): Readonly<{
    entities: Map<string, MemoryEntityDefinition>;
    relations: Map<string, MemoryRelationDefinition>;
}> {
    const entities = new Map<string, MemoryEntityDefinition>();
    const declare = (packageName: string, descriptors: readonly SproutEntity[]): void => {
        for (const descriptor of descriptors) {
            entities.set(
                descriptor.name,
                buildEntityDefinition(packageName, descriptor, resolveContract),
            );
        }
    };
    declare('@sprout/core', CORE_ENTITIES);
    declare('@sprout/scm', SCM_MEMORY_ENTITIES as readonly SproutEntity[]);

    const relations = new Map<string, MemoryRelationDefinition>();
    const declareRelations = (
        packageName: string,
        descriptors: readonly SproutRelation[],
    ): void => {
        for (const descriptor of descriptors) {
            relations.set(
                descriptor.name,
                buildRelationDefinition(packageName, descriptor, entities),
            );
        }
    };
    declareRelations('@sprout/core', CORE_RELATIONS);
    declareRelations('@sprout/scm', SCM_MEMORY_RELATIONS as readonly SproutRelation[]);

    return {entities, relations};
}

const FINDING = {
    fingerprint: 'a'.repeat(64),
    provider: 'gitlab',
    repository: 'demo/typescript-fulfillment-service',
    changeNumber: 7,
    headSha: 'b'.repeat(40),
    domain: 'tests',
    severity: 'high',
    disposition: 'raised',
    title: 'ReservationResult arms are untested',
    summary: 'The out_of_stock arm of reserveInventory has no test covering it.',
    path: 'test/reserve-inventory.test.ts',
    occurrences: 1,
    firstSeenAt: '2026-09-03T10:00:00.000Z',
    lastSeenAt: '2026-09-03T10:00:00.000Z',
} as const;

const RULE = {
    provider: 'gitlab',
    repository: 'demo/typescript-fulfillment-service',
    ruleKey: 'every-reservationresult-arm-needs-a-focused-test',
    text: 'Every ReservationResult arm needs a focused test.',
    rationale: 'Untested arms of the reservation union have shipped broken twice.',
    source: 'review_promotion',
    sourceFindingFingerprint: 'a'.repeat(64),
    domain: 'tests',
    paths: ['test/**'],
    active: true,
} as const;

void test('the development kinds reach the runtime through the core set', () => {
    assert.equal(DEVELOPMENT_ENTITIES.length, 2);
    assert.equal(DEVELOPMENT_RELATIONS.length, 1);

    for (const descriptor of DEVELOPMENT_ENTITIES) {
        assert.ok(
            CORE_ENTITIES.includes(descriptor),
            `entity "${descriptor.name}" must reach the runtime through CORE_ENTITIES`,
        );
    }
    for (const descriptor of DEVELOPMENT_RELATIONS) {
        assert.ok(
            CORE_RELATIONS.includes(descriptor),
            `relation "${descriptor.name}" must reach the runtime through CORE_RELATIONS`,
        );
    }
});

void test('ReviewFinding is identified by provider, repository and fingerprint', () => {
    const descriptor = DEVELOPMENT_ENTITIES.find(({name}) => name === 'ReviewFinding');
    assert.ok(descriptor);

    assert.equal(descriptor.id, REVIEW_FINDING_ENTITY_ID);
    assert.deepEqual(descriptor.identity, ['provider', 'repository', 'fingerprint']);
    assert.deepEqual(descriptor.searchable, ['repository', 'path', 'domain', 'title']);
});

void test('ProjectRule is identified by provider, repository and ruleKey', () => {
    const descriptor = DEVELOPMENT_ENTITIES.find(({name}) => name === 'ProjectRule');
    assert.ok(descriptor);

    assert.equal(descriptor.id, PROJECT_RULE_ENTITY_ID);
    assert.deepEqual(descriptor.identity, ['provider', 'repository', 'ruleKey']);
    assert.deepEqual(descriptor.searchable, ['repository', 'text', 'domain']);
    // A rule is normative and expensive to rediscover; a finding ages out with
    // the change that raised it.
    assert.deepEqual(descriptor.retention, {quarantine: 'protected'});
});

void test('a finding fingerprint must be a bare lowercase sha-256 hex digest', () => {
    assert.equal(ReviewFindingSchema.safeParse(FINDING).success, true);

    // The audit contract spells its own digest "sha256:<hex>"; the prefix has to
    // be stripped before it becomes an identity field here, so that a row is
    // never written under two spellings of the same fingerprint.
    assert.equal(
        ReviewFindingSchema.safeParse({...FINDING, fingerprint: `sha256:${'a'.repeat(64)}`}).success,
        false,
    );
    assert.equal(
        ReviewFindingSchema.safeParse({...FINDING, fingerprint: 'A'.repeat(64)}).success,
        false,
    );
    assert.equal(
        ReviewFindingSchema.safeParse({...FINDING, fingerprint: 'a'.repeat(63)}).success,
        false,
    );
});

void test('a finding with no single location omits path rather than nulling it', () => {
    const {path: _omitted, ...withoutPath} = FINDING;

    assert.equal(ReviewFindingSchema.safeParse(withoutPath).success, true);
    // A searchable field cannot be nullable: the full-text index refuses the
    // column outright, so `null` here would be a schema build failure at boot.
    assert.equal(ReviewFindingSchema.safeParse({...FINDING, path: null}).success, false);
});

void test('a finding counts at least one occurrence and rejects unknown properties', () => {
    assert.equal(ReviewFindingSchema.safeParse({...FINDING, occurrences: 1}).success, true);
    assert.equal(ReviewFindingSchema.safeParse({...FINDING, occurrences: 0}).success, false);
    assert.equal(ReviewFindingSchema.safeParse({...FINDING, occurrences: 1.5}).success, false);
    assert.equal(ReviewFindingSchema.safeParse({...FINDING, trustTier: 'asserted'}).success, false);
});

void test('every documented vocabulary member parses, and the vocabularies stay strings', () => {
    for (const disposition of REVIEW_FINDING_DISPOSITIONS) {
        assert.equal(ReviewFindingSchema.safeParse({...FINDING, disposition}).success, true);
    }
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        assert.equal(ReviewFindingSchema.safeParse({...FINDING, severity}).success, true);
    }
    for (const domain of REVIEW_FINDING_STANDARD_DOMAINS) {
        assert.equal(ReviewFindingSchema.safeParse({...FINDING, domain}).success, true);
    }
    for (const provider of SCM_PROVIDERS) {
        assert.equal(ReviewFindingSchema.safeParse({...FINDING, provider}).success, true);
    }
    for (const source of PROJECT_RULE_SOURCES) {
        assert.equal(ProjectRuleSchema.safeParse({...RULE, source}).success, true);
    }

    // Stored as strings on purpose: adding a member to a z.enum changes the
    // serialized property type, and a property type change on a kind that
    // already holds rows is a migration the store refuses to apply. A
    // registered review domain is "<namespace>:<name>" and was never in the
    // standard twelve, so this vocabulary could not have been an enum at all.
    assert.equal(
        ReviewFindingSchema.safeParse({...FINDING, domain: 'acme:threat-model'}).success,
        true,
    );
    assert.equal(
        ReviewFindingSchema.safeParse({...FINDING, disposition: 'accepted'}).success,
        true,
    );
});

void test('a rule key is a readable slug or the digest of a rule too long to slug', () => {
    assert.equal(ProjectRuleSchema.safeParse(RULE).success, true);
    assert.equal(
        ProjectRuleSchema.safeParse({...RULE, ruleKey: 'f'.repeat(64)}).success,
        true,
    );
    assert.equal(ProjectRuleSchema.safeParse({...RULE, ruleKey: 'Mixed-Case'}).success, false);
    assert.equal(ProjectRuleSchema.safeParse({...RULE, ruleKey: 'with spaces'}).success, false);
});

void test('a rule scoped to the whole repository defaults to no paths', () => {
    const {paths: _omitted, domain: _also, sourceFindingFingerprint: _third, ...bare} = RULE;
    const parsed = ProjectRuleSchema.safeParse({...bare, source: 'human'});

    assert.equal(parsed.success, true);
    assert.deepEqual(parsed.data?.paths, []);
    assert.equal(parsed.data?.domain, undefined);
});

void test('a retired rule is kept rather than deleted', () => {
    assert.equal(ProjectRuleSchema.safeParse({...RULE, active: false}).success, true);
    const {active: _omitted, ...withoutActive} = RULE;
    assert.equal(ProjectRuleSchema.safeParse(withoutActive).success, false);
});

type ParsesValues = Readonly<{safeParse: (value: unknown) => {readonly success: boolean}}>;

void test('every identity field of a development kind is required', () => {
    const {entities} = fullGraph();

    for (const name of ['ReviewFinding', 'ProjectRule']) {
        const definition = entities.get(name);
        assert.ok(definition, `entity "${name}" is not declared`);
        const shape = definition.payloadSchema.shape as Readonly<Record<string, ParsesValues>>;
        for (const field of definition.identity) {
            const declared: ParsesValues | undefined = shape[field];
            assert.ok(declared !== undefined, `identity field "${field}" is not declared`);
            // A uniqueness constraint treats NULL as a value, so an optional
            // identity field quietly collapses the kind to a single row.
            assert.equal(declared.safeParse(undefined).success, false);
            assert.equal(declared.safeParse(null).success, false);
        }
    }
});

void test('the repository edges of the development kinds are declared by the scm package', () => {
    const {relations} = fullGraph();

    for (const name of ['findingOf', 'ruleOf']) {
        const definition = relations.get(name);
        assert.ok(definition, `relation "${name}" is not declared`);
        // A relation endpoint resolves against the declaring package's entity
        // map, so an edge onto ScmRepository can only be declared by @sprout/scm
        // even when its source kind lives in @sprout/core.
        assert.equal(definition.packageName, '@sprout/scm');
        assert.deepEqual(definition.to, ['ScmRepository']);
    }
    assert.deepEqual(relations.get('findingOf')?.from, ['ReviewFinding']);
    assert.deepEqual(relations.get('ruleOf')?.from, ['ProjectRule']);

    const findingAbout = relations.get('findingAbout');
    assert.ok(findingAbout);
    assert.equal(findingAbout.packageName, '@sprout/core');
    assert.deepEqual(findingAbout.from, ['ReviewFinding']);
    assert.deepEqual(findingAbout.to, ['Task']);
});

void test('a repository can declare exact links to multiple same-batch services', () => {
    const graph = fullGraph();
    const relation = graph.relations.get('repositoryForService');
    assert.ok(relation);
    assert.equal(relation.packageName, '@sprout/scm');
    assert.deepEqual(relation.from, ['ScmRepository']);
    assert.deepEqual(relation.to, ['Service']);
    assert.equal(SCM_MEMORY_RELATIONS.find(({name}) => name === 'repositoryForService')?.cardinality, 'many');
    const definitions = {...graph, activationDigest: 'repository-service-test'};
    const parsed = compileMemoryCandidateContract(definitions).parse({candidates: [
        {ref: 'repository', entity: 'ScmRepository',
            data: {provider: 'gitlab', repository: 'acme/backend', name: 'backend'},
            relations: ['admin', 'billing'].map((candidateRef) => ({relation: 'repositoryForService',
                direction: 'out', target: {candidateRef}}))},
        ...['admin', 'billing'].map((key) => ({ref: key, entity: 'Service',
            data: {key, name: key, summary: `The ${key} service.`}, relations: []})),
    ]});
    assert.equal(parsed.candidates[0]?.relations.length, 2);
    const wire = compileMemoryFormationWireContract(definitions, {maxCandidates: 15, maxSerializedBytes: 49_152});
    assert.match(wire.entityCatalog, /repositoryForService:ScmRepository>Service/u);
    for (const entity of graph.entities.values()) {
        if (entity.model.visibility === 'hidden') continue;
        assert.ok(entity.descriptor.memoryGuidance, `${entity.name} owns model-facing memory guidance`);
        if (entity.model.write === 'allowed') {
            for (const rule of [...entity.descriptor.memoryGuidance.write, ...entity.descriptor.memoryGuidance.update]) {
                assert.ok(wire.entityCatalog.includes(rule), `${entity.name}: ${rule}`);
            }
        }
    }
});

void test('codebase orientation preserves bounded file evidence and uncertainty while accepting older records', () => {
    const definition = fullGraph().entities.get('CodebaseKnowledge');
    assert.ok(definition);
    const old = {provider: 'gitlab', repository: 'acme/admin-backend', revision: 'abc123',
        summary: 'Administration API.', entryPoints: [], conventions: []};
    assert.equal(definition.payloadSchema.safeParse(old).success, true);
    const observed = {...old, observedAt: '2026-09-17T10:00:00Z',
        evidence: [{path: 'src/main.ts', why: 'Shows the HTTP entry point.'}],
        openQuestions: ['The deployment topology was not inspected.'], caveats: ['Only the source tree was inspected.']};
    assert.deepEqual(definition.payloadSchema.parse(observed), observed);
    for (const invalid of [
        {...observed, observedAt: 'yesterday'},
        {...observed, evidence: [{path: 'src/main.ts', why: ''}]},
        {...observed, evidence: Array.from({length: 41}, () => observed.evidence[0])},
        {...observed, openQuestions: ['x'.repeat(2_001)]},
        {...observed, caveats: Array.from({length: 31}, () => 'Unknown.')},
    ]) assert.equal(definition.payloadSchema.safeParse(invalid).success, false);
});

void test('research entity contracts distinguish engine citations from file evidence within the formation budget', (t) => {
    const definitions = {...fullGraph(), activationDigest: 'research-evidence-guidance'};
    const explicit = compileMemoryCandidateContract(definitions, {evidenceReferences: true});
    const serialized = JSON.stringify(explicit.jsonSchema);
    const formation = compileMemoryFormationWireContract(definitions, {maxCandidates: 15, maxSerializedBytes: 49_152});
    for (const name of ['Service', 'ScmRepository', 'CodebaseKnowledge']) {
        const entity = definitions.entities.get(name);
        assert.ok(entity);
        const guidance = entity.descriptor.memoryGuidance;
        assert.ok(guidance);
        for (const [phase, tool] of [['write', 'memory_remember'], ['update', 'memory_correct']] as const) {
            const rule = guidance[phase].find((entry) => entry.includes(tool));
            assert.ok(rule, `${name} explains explicit ${tool} citations`);
            assert.match(rule, /memory_recall\.contract\.evidenceSources/u);
            assert.match(rule, phase === 'write' ? /candidate\.evidenceRefs/u : /in evidenceRefs/u);
            assert.match(rule, /[Ff]ile.*repository links.*engine evidencedBy/u);
            assert.match(rule, /Never invent handles/u);
            assert.ok(formation.entityCatalog.includes(rule), `${name} guidance reaches formation`);
        }
        const rendered = JSON.stringify(entityMemoryGuidanceDescription(entity)).slice(1, -1);
        assert.ok(serialized.includes(rendered), `${name} guidance reaches the explicit contract`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(formation.jsonSchema), 'utf8')
        + Buffer.byteLength(formation.entityCatalog + formation.responseContract, 'utf8');
    assert.ok(bytes < MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES, `${bytes} bytes must remain below 40 KiB`);
    t.diagnostic(`Core + SCM formation contract: ${bytes}/${MEMORY_FORMATION_WIRE_CONTRACT_MAX_BYTES} bytes`);
});

void test('a core relation cannot name an scm entity', () => {
    // The layering claim above is only worth making if the alternative actually
    // fails, so this asserts the failure rather than describing it.
    const coreOnly = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of CORE_ENTITIES) {
        coreOnly.set(
            descriptor.name,
            buildEntityDefinition('@sprout/core', descriptor, resolveContract),
        );
    }

    assert.throws(
        () => buildRelationDefinition(
            '@sprout/core',
            {
                kind: 'relation',
                id: 'sprout://relations/finding-of-core',
                name: 'findingOfFromCore',
                description: 'An edge core is not allowed to declare.',
                from: ['ReviewFinding'],
                to: ['ScmRepository'],
            },
            coreOnly,
        ),
        /references unknown entity "ScmRepository"/u,
    );
});

void test('ScmReviewRecord indexes a textual change handle, since changeNumber is numeric', () => {
    const descriptor = SCM_MEMORY_ENTITIES.find(({name}) => name === 'ScmReviewRecord');
    assert.ok(descriptor);
    assert.ok(descriptor.schema);

    assert.deepEqual(descriptor.searchable, ['repository', 'headSha', 'changeRef']);
    assert.deepEqual(
        descriptor.identity,
        ['provider', 'repository', 'changeNumber', 'headSha'],
    );

    const record = {
        provider: 'gitlab',
        repository: 'demo/typescript-fulfillment-service',
        changeNumber: 7,
        headSha: 'b'.repeat(40),
        changeRef: 'demo/typescript-fulfillment-service!7',
        reviewedAt: '2026-09-03T10:00:00.000Z',
        status: 'changes_requested',
    };
    assert.equal(descriptor.schema.safeParse(record).success, true);
    // Additive: rows written before the handle existed stay valid.
    const {changeRef: _omitted, ...withoutHandle} = record;
    assert.equal(descriptor.schema.safeParse(withoutHandle).success, true);

    // The index accepts only non-nullable string properties, which is why the
    // numeric changeNumber could not simply be added to `searchable`.
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/scm',
            {...descriptor, searchable: [...(descriptor.searchable ?? []), 'changeNumber']},
            resolveContract,
        ),
        /searchable field "changeNumber" must be a string property/u,
    );
});

void test('every development declaration is recorded in the entity manifest', () => {
    const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as Readonly<{
        declarations: readonly LockEntry[];
    }>;
    const recorded = new Map(
        lock.declarations.map((entry) => [`${entry.kind} ${entry.id}`, entry]),
    );

    const expected: readonly LockEntry[] = [
        {
            id: REVIEW_FINDING_ENTITY_ID,
            kind: 'entity',
            name: 'ReviewFinding',
            packageName: '@sprout/core',
        },
        {
            id: PROJECT_RULE_ENTITY_ID,
            kind: 'entity',
            name: 'ProjectRule',
            packageName: '@sprout/core',
        },
        {
            id: 'sprout://relations/finding-about',
            kind: 'relation',
            name: 'findingAbout',
            packageName: '@sprout/core',
        },
        {
            id: 'sprout://relations/finding-of',
            kind: 'relation',
            name: 'findingOf',
            packageName: '@sprout/scm',
        },
        {
            id: 'sprout://relations/rule-of',
            kind: 'relation',
            name: 'ruleOf',
            packageName: '@sprout/scm',
        },
    ];

    for (const entry of expected) {
        assert.deepEqual(
            recorded.get(`${entry.kind} ${entry.id}`),
            entry,
            `${entry.kind} "${entry.id}" must be recorded in packages/entities.lock.json`,
        );
    }
});

void test('the core and scm graph together initialize over an empty store', async () => {
    const {entities, relations} = fullGraph();
    const database = new Database(':memory:');
    try {
        const [, result] = await createStoreWithSchema(
            defineGraph({
                id: 'sprout_memory_development',
                ...buildMemoryGraphConfig({
                    activationDigest: 'test',
                    entities,
                    relations,
                }),
            }),
            createSqliteBackend(drizzle(database)),
        );

        assert.equal(result.status, 'initialized');
    } finally {
        database.close();
    }
});
