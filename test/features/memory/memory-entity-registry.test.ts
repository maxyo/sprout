import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {z} from 'zod';
import {defineEntity, defineRelation, type SproutEntity, type SproutRelation} from '@sprout/sdk';
import {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import {MemorySchemaError} from '../../../src/features/memory/memory-graph-schema';
import {
    PackageModuleLoadError,
    materializePackageModules,
} from '../../../src/features/workflows/catalog/package-module-loader';
import type {
    LoadedPackageDescriptor,
    PackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {loadWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';

const NOTE_SCHEMA = z.object({
    title: z.string().min(1),
    body: z.string().min(1),
}).strict();

const PERSON_SCHEMA = z.object({
    name: z.string().min(1),
}).strict();

const AUTHOR_RELATION_SCHEMA = z.object({
    confidence: z.number().min(0).max(1),
}).strict();

type PackageFixture = Readonly<{
    root: string;
    discovered: ReturnType<typeof loadWorkflowPackage>;
    cleanup(): void;
}>;

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const PKG_VERSION = '1.0.0';
const PKG_A = '@sprout/memory-runtime-a';
const PKG_B = '@sprout/memory-runtime-b';
const SDK_IMPORT = `
const {Injectable, Module} = require('@nestjs/common');
const {
  SproutPackage,
  SproutPackageProvider,
  SproutPackageRuntimeService,
  defineSproutPackage,
  z
} = require('@sprout/sdk/package');
`;

void test('collect is empty before package activation', () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);

    const definitions = registry.collect();

    assert.equal(definitions.activationDigest, '');
    assert.equal(definitions.entities.size, 0);
    assert.equal(definitions.relations.size, 0);
});

void test('collect exposes active package entities and relations with exact descriptor payloads', () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);

    const activated = buildRegistry(SHA_A, [
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/note',
            name: 'Note',
            description: 'A persisted memory entity.',
            schema: NOTE_SCHEMA,
        })),
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'A memory actor entity.',
            schema: PERSON_SCHEMA,
        })),
    ], [
        makeRelationDescriptor(PKG_A, SHA_A, defineRelation({
            id: 'sprout://relations/authors',
            name: 'authors',
            description: 'A person authors a note.',
            from: ['Person'],
            to: ['Note'],
            schema: AUTHOR_RELATION_SCHEMA,
        })),
    ]);
    runtime.activate(activated);

    const definitions = registry.collect();

    assert.equal(definitions.activationDigest, SHA_A);

    const note = definitions.entities.get('Note');
    assert.ok(note);
    assert.equal(note.packageName, PKG_A);
    assert.equal(note.descriptor.id, 'sprout://entities/note');
    assert.equal(note.payloadSchema.safeParse({title: 't', body: 'b'}).success, true);
    assert.equal(note.payloadSchema.safeParse({title: 't'}).success, false);
    assert.equal(note.payloadSchema.safeParse({title: 't', body: 'b', extra: 'x'}).success, false);

    const relation = definitions.relations.get('authors');
    assert.ok(relation);
    assert.equal(relation.packageName, PKG_A);
    assert.equal(relation.descriptor.id, 'sprout://relations/authors');
    assert.deepEqual(relation.from, ['Person']);
    assert.deepEqual(relation.to, ['Note']);
    assert.equal(relation.payloadSchema.safeParse({confidence: 0.75}).success, true);
    assert.equal(relation.payloadSchema.safeParse({confidence: 1.5}).success, false);
});

void test('replacement activation removes retired declarations from collected definitions', () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);

    const first = buildRegistry(SHA_A, [
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/note',
            name: 'Note',
            description: 'A retired entity.',
            schema: NOTE_SCHEMA,
        })),
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'A retained entity.',
            schema: PERSON_SCHEMA,
        })),
    ], [
        makeRelationDescriptor(PKG_A, SHA_A, defineRelation({
            id: 'sprout://relations/authors',
            name: 'authors',
            description: 'A person authors a note.',
            from: ['Person'],
            to: ['Note'],
            schema: AUTHOR_RELATION_SCHEMA,
        })),
    ]);

    const replacement = buildRegistry(SHA_B, [
        makeEntityDescriptor(PKG_A, SHA_B, defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'Only retained entity after replacement.',
            schema: PERSON_SCHEMA,
        })),
    ], []);

    runtime.activate(first);
    assert.equal(registry.collect().entities.has('Note'), true);
    assert.equal(registry.collect().relations.has('authors'), true);

    runtime.activate(replacement);
    const current = registry.collect();

    assert.equal(current.activationDigest, SHA_B);
    assert.equal(current.entities.has('Note'), false);
    assert.equal(current.entities.has('Person'), true);
    assert.equal(current.relations.size, 0);
});

void test('collect fails closed when active declarations use duplicate entity names', () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);
    const duplicateNames = buildRegistry(SHA_A, [
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/first-note',
            name: 'Note',
            description: 'First candidate by name.',
            schema: NOTE_SCHEMA,
        })),
        makeEntityDescriptor(PKG_B, SHA_A, defineEntity({
            id: 'sprout://entities/second-note',
            name: 'Note',
            description: 'Second candidate by name.',
            schema: NOTE_SCHEMA,
        })),
    ], []);

    runtime.activate(duplicateNames);

    assert.throws(
        () => registry.collect(),
        (error: unknown) => error instanceof MemorySchemaError
            && /Memory entity name "Note" is declared by both/u.test(error.message),
    );
});

void test('collect fails closed when active declarations use duplicate relation names', () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);
    const duplicateRelations = buildRegistry(SHA_A, [
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/note',
            name: 'Note',
            description: 'A note entity.',
            schema: NOTE_SCHEMA,
        })),
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'A person entity.',
            schema: PERSON_SCHEMA,
        })),
    ], [
        makeRelationDescriptor(PKG_A, SHA_A, defineRelation({
            id: 'sprout://relations/links-one',
            name: 'links',
            description: 'First links.',
            from: ['Person'],
            to: ['Note'],
        })),
        makeRelationDescriptor(PKG_B, SHA_A, defineRelation({
            id: 'sprout://relations/links-two',
            name: 'links',
            description: 'Second links.',
            from: ['Person'],
            to: ['Note'],
        })),
    ]);

    runtime.activate(duplicateRelations);

    assert.throws(
        () => registry.collect(),
        (error: unknown) => error instanceof MemorySchemaError
            && /Memory relation name "links" is declared by both/u.test(error.message),
    );
});

void test('failed catalog publication keeps prior active definitions', async () => {
    const runtime = new PackageRuntimeRegistryService();
    const registry = new MemoryEntityRegistryService(runtime);
    const active = buildRegistry(SHA_A, [
        makeEntityDescriptor(PKG_A, SHA_A, defineEntity({
            id: 'sprout://entities/note',
            name: 'Note',
            description: 'Stable active entity.',
            schema: NOTE_SCHEMA,
        })),
    ], []);
    const replacement = buildRegistry(SHA_B, [
        makeEntityDescriptor(PKG_A, SHA_B, defineEntity({
            id: 'sprout://entities/person',
            name: 'Person',
            description: 'Replacement candidate entity.',
            schema: PERSON_SCHEMA,
        })),
    ], []);

    runtime.activate(active);
    const before = registry.collect();

    const prepared = runtime.prepare(replacement);
    await assert.rejects(
        runtime.publishPrepared(prepared, async () => {
            throw new Error('catalog publication failed');
        }),
        /catalog publication failed/u,
    );

    const after = registry.collect();

    assert.equal(after.activationDigest, before.activationDigest);
    assert.equal(after.entities.size, before.entities.size);
    assert.equal(after.entities.has('Note'), true);
    assert.equal(after.entities.has('Person'), false);
});

void test('duplicate package descriptor ids in package contributions fail before memory collection', () => {
    const duplicateA = entityFixture(
        PKG_A,
        makeEntityPackageModule('sprout://entities/shared', 'Entity'),
    );
    const duplicateB = entityFixture(
        PKG_B,
        makeEntityPackageModule('sprout://entities/shared', 'AnotherEntity'),
    );

    try {
        assert.throws(
            () => materializePackageModules([
                duplicateA.discovered,
                duplicateB.discovered,
            ]),
            (error: unknown) => error instanceof PackageModuleLoadError
                && /Duplicate package descriptor/u.test(error.message),
        );
    } finally {
        cleanupFixture(duplicateA);
        cleanupFixture(duplicateB);
    }
});

function entityFixture(name: string, packageSource: string): PackageFixture {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-memory-entity-registry-'));
    const entrypoint = 'dist/main.cjs';
    const packageJson = {
        name,
        version: PKG_VERSION,
        type: 'commonjs',
        main: `./${entrypoint}`,
        types: './dist/main.d.ts',
        files: ['dist'],
        dependencies: Object.freeze({}),
        peerDependencies: {
            '@nestjs/common': '^11.1.19',
            '@sprout/sdk': '^1.0.0',
        },
    } as const;

    writeFixtureFile(root, entrypoint, wrapSproutNestPackageModule(name, PKG_VERSION, packageSource));
    writeFixtureFile(root, 'dist/main.d.ts', 'export declare class SproutPackageModule {}\n');
    writeFixtureFile(root, 'src/contracts/index.ts', 'export {};\n');
    writeFixtureFile(root, 'src/main.ts', 'export class SproutPackageModule {}\n');
    writeFixtureFile(root, 'package.json', JSON.stringify(packageJson));

    return {
        root,
        discovered: loadWorkflowPackage(root),
        cleanup() {
            cleanupFixture({root} as PackageFixture);
        },
    };
}

function cleanupFixture(fixture: PackageFixture): void {
    rmSync(fixture.root, {force: true, recursive: true});
}

function makeEntityPackageModule(entityId: string, entityName: string): string {
    return `${SDK_IMPORT}
module.exports = defineSproutPackage({
  entities: [
    {
      kind: 'entity',
      id: ${JSON.stringify(entityId)},
      name: ${JSON.stringify(entityName)},
      description: 'Duplicate-id smoke fixture.',
      schema: z.object({value: z.string()}).strict(),
    },
  ],
});
`;
}

function wrapSproutNestPackageModule(
    _name: string,
    _version: string,
    source: string,
): string {
    const contributionSource = source.replace(
        'module.exports = defineSproutPackage(',
        'const contribution = defineSproutPackage(',
    );
    if (contributionSource === source) return source;
    return `${contributionSource}
class SproutPackageRuntimeProvider extends SproutPackageRuntimeService {
  constructor() {
    super(contribution);
  }
}
Injectable()(SproutPackageRuntimeProvider);
SproutPackageProvider()(SproutPackageRuntimeProvider);
class SproutPackageModule {}
Module({
  providers: [SproutPackageRuntimeProvider],
  exports: [SproutPackageRuntimeProvider],
})(SproutPackageModule);
SproutPackage({
  metadata: {
    apiVersion: 1,
    name: ${JSON.stringify(_name)},
    version: ${JSON.stringify(_version)},
    engineRange: '^4.0.0',
    sdkRange: '^1.0.0',
    dependencies: []
  },
  contribution,
  runtimeProvider: SproutPackageRuntimeProvider
})(SproutPackageModule);
module.exports = {SproutPackageModule};
`;
}

function buildRegistry(
    activationDigest: string,
    entities: readonly LoadedPackageDescriptor<SproutEntity>[],
    relations: readonly LoadedPackageDescriptor<SproutRelation>[],
): PackageModuleRegistries {
    return Object.freeze({
        modules: [],
        contracts: new Map(),
        entities: new Map(entities.map((entity) => [entity.descriptor.id, entity])),
        relations: new Map(relations.map((relation) => [relation.descriptor.id, relation])),
        functions: new Map(),
        validators: new Map(),
        integrations: new Map(),
        tools: new Map(),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: new ZodContractRegistry(),
        activationDigest,
    });
}

function makeEntityDescriptor(
    packageName: string,
    digest: string,
    descriptor: SproutEntity,
): LoadedPackageDescriptor<SproutEntity> {
    return {
        packageName,
        packageVersion: PKG_VERSION,
        artifactDigest: digest,
        descriptorDigest: SHA_A,
        handlerDigest: SHA_B,
        binding: {
            packageName,
            packageVersion: PKG_VERSION,
            artifactDigest: digest,
            kind: 'entity',
            id: descriptor.id,
            descriptorDigest: SHA_A,
            handlerDigest: SHA_B,
        },
        descriptor,
        schemas: {},
    };
}

function makeRelationDescriptor(
    packageName: string,
    digest: string,
    descriptor: SproutRelation,
): LoadedPackageDescriptor<SproutRelation> {
    return {
        packageName,
        packageVersion: PKG_VERSION,
        artifactDigest: digest,
        descriptorDigest: SHA_A,
        handlerDigest: SHA_B,
        binding: {
            packageName,
            packageVersion: PKG_VERSION,
            artifactDigest: digest,
            kind: 'relation',
            id: descriptor.id,
            descriptorDigest: SHA_A,
            handlerDigest: SHA_B,
        },
        descriptor,
        schemas: {},
    };
}

function writeFixtureFile(root: string, relativePath: string, contents: string): void {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, contents, 'utf8');
}
