import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {type Type} from '@nestjs/common';
import {Test, type TestingModule} from '@nestjs/testing';
import {
    getContractId,
    type DefinedSproutPackage,
    type SproutMutationToolContext,
} from '@sprout/sdk';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type SproutCollectedPackageModule,
} from '@sprout/sdk/package';
import {
    materializePackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    loadWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {calculateCanonicalTaskHash} from '../src/domain/classification/classification-semantics';
import {
    calculateCanonicalPreparedTaskContextHash,
} from '../src/domain/hashing/prepared-task-context-hash';
import {
    generateClassificationContractJsonSchemas,
} from '../src/domain/schema-generation/classification-contract-schemas';
import {TaskSchema} from '../src/contracts/task-definition';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const FIXTURE_PATH = path.join(
    PACKAGE_ROOT,
    'test/fixtures/classification/input.valid.json',
);

const TOOL_OUTPUT_CONTRACTS = Object.freeze({
    classification_prepare: 'sprout://contracts/classify-task-input',
    plan_task_analysis_diagrams: 'sprout://contracts/task-analysis-diagram-plan',
    check_task_analysis_diagram: 'sprout://contracts/task-analysis-diagram-check-result',
});

let testingModule: TestingModule | undefined;

before(async () => {
    await initializeCorePackage();
});

after(async () => {
    await testingModule?.close();
});

void test('generated classification schemas use provider-compatible patterns', () => {
    for (const contract of generateClassificationContractJsonSchemas()) {
        assert.doesNotMatch(JSON.stringify(contract.jsonSchema), /\(\?[=!<]/u);
    }
});

void test('classification fixture task snapshot hash stays derived from the current task contract', () => {
    const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
        task: unknown;
        context: {
            taskSnapshotHash: unknown;
            snapshotHash: unknown;
        };
    };
    assert.deepEqual(
        fixture.context.taskSnapshotHash,
        calculateCanonicalTaskHash(fixture.task),
    );
    assert.deepEqual(
        fixture.context.snapshotHash,
        calculateCanonicalPreparedTaskContextHash(fixture.context),
    );
});

void test('Task contract rejects the retired provenance field', () => {
    const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {task: Record<string, unknown>};
    const result = TaskSchema.safeParse({...fixture.task, provenance: {}});
    assert.equal(result.success, false);
});

void test('core Nest module collects descriptors from concrete services and module values', () => {
    const loaded = loadCorePackage();
    assert.deepEqual(loaded.packageJson, {
        name: '@sprout/core',
        version: '3.0.0',
        main: './dist/main.cjs',
    });
    const descriptorOwners =
        readSproutPackageModuleDescriptorProviders(loaded.moduleClass);
    assert.deepEqual(
        descriptorOwners.map(({name}) => name),
        ['CoreClassificationToolService', 'CoreTaskAnalysisToolService'],
    );
    assert.equal(
        descriptorOwners.some(({name}) => name.includes('DescriptorProvider')),
        false,
    );
    assert.deepEqual(readSproutNestPackage(loaded.moduleClass)?.metadata, {
        apiVersion: 1,
        name: '@sprout/core',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        workflows: {
            directory: 'workflows',
        },
    });
    assert.deepEqual(loaded.artifact.workflows, {directory: 'workflows'});

    const definition = loaded.artifact.contribution;
    const toolIds = definition.tools.map(({id}) => id);

    // 31 before task analysis: plan-approval went away when the decision moved inside the plan, and
    // task-classification-context arrived when the classifier started taking the
    // Task whole. Entities are counted separately, so the memory knowledge kinds
    // do not move this number. The three task-analysis contracts make it 34, and
    // the eight task-analysis diagram contracts make it 42.
    assert.equal(definition.contracts.length, 42);
    assert.deepEqual(toolIds, Object.keys(TOOL_OUTPUT_CONTRACTS));
    assert.equal(definition.tools.every(({idempotent}) => idempotent), true);
    assert.equal(definition.tools.every(({effect}) => effect === 'read'), true);
    assert.deepEqual(
        Object.fromEntries(definition.tools.map(({id, surfaces}) => [id, [...surfaces]])),
        {
            classification_prepare: ['agent', 'workflow'],
            plan_task_analysis_diagrams: ['workflow'],
            check_task_analysis_diagram: ['workflow'],
        },
    );
    assert.equal(definition.tools.every(({integrationIds}) => integrationIds === undefined || integrationIds.length === 0), true);
    assert.deepEqual(definition.validators, []);
    assert.deepEqual(definition.requiredHostCapabilities, []);

    for (const descriptor of definition.tools) {
        const expectedContractId =
            TOOL_OUTPUT_CONTRACTS[
                descriptor.id as keyof typeof TOOL_OUTPUT_CONTRACTS
            ];
        assert.ok(expectedContractId, descriptor.id);
        assert.equal(getContractId(descriptor.output), expectedContractId, descriptor.id);
        assert.equal(
            definition.contracts.some(({id}) => id === expectedContractId),
            true,
            descriptor.id,
        );
    }

    const artifact = readFileSync(loaded.modulePath, 'utf8');
    for (const forbidden of [
        'typeorm',
        'StorageService',
        'StorageWorkflowProcessorService',
        'TokenCipherService',
        'storage.workspace',
        'require("zod")',
        "require('zod')",
    ]) {
        assert.equal(artifact.includes(forbidden), false, forbidden);
    }
});

void test('core Nest module binds decorated handlers to live providers', () => {
    const loaded = loadCorePackage();
    const artifact = loaded.artifact.contribution;
    const live = loaded.contribution;
    assert.notEqual(live, artifact);
    assert.deepEqual(
        live.tools.map(({id}) => id),
        artifact.tools.map(({id}) => id),
    );
    assert.equal(
        live.tools.every((descriptor, index) => (
            descriptor.handler !== artifact.tools[index]?.handler
        )),
        true,
    );
});

void test('core public contracts expose schemas while runtime semantics use separate surfaces', () => {
    const contracts = require('@sprout/core/contracts') as unknown;
    const domain = require('@sprout/core/domain') as unknown;
    const classification = require('@sprout/core/classification') as unknown;
    assert.ok(isRecord(contracts));
    assert.ok(isRecord(domain));
    assert.ok(isRecord(classification));
    assert.ok(contracts.ClassifyTaskInputSchema);
    assert.ok(contracts.DebateInputSchema);
    assert.ok(contracts.DebateOutputSchema);
    for (const runtimeExport of [
        'calculateCanonicalPreparedTaskContextHash',
        'canonicalizeRfc8785',
        'sameHashIdentity',
        'calculateCanonicalTaskHash',
        'hashContractNormalizedValue',
    ]) {
        assert.equal(runtimeExport in contracts, false, runtimeExport);
    }
    assert.equal(
        typeof domain.calculateCanonicalPreparedTaskContextHash,
        'function',
    );
    assert.equal(typeof domain.canonicalizeRfc8785, 'function');
    assert.equal(typeof domain.sameHashIdentity, 'function');
    assert.equal(
        typeof classification.calculateCanonicalTaskHash,
        'function',
    );
    assert.equal(
        typeof classification.hashContractNormalizedValue,
        'function',
    );
});

void test('core Nest module materializes through the package loader', () => {
    const discovered = loadWorkflowPackage(PACKAGE_ROOT);
    const registries = materializePackageModuleRegistries([discovered]);
    const core = registries.modules.find(({packageName}) =>
        packageName === '@sprout/core'
    );

    assert.ok(core);
    assert.equal(registries.contracts.size, 42);
    assert.equal(registries.tools.size, 3);
    assert.equal(registries.validators.size, 0);
    assert.deepEqual(core.definition.requiredHostCapabilities, []);
    assert.match(registries.activationDigest, /^sha256:[a-f0-9]{64}$/u);
});

void test('core module classifies through package handlers without host persistence', async () => {
    const definition = loadDefinition();
    const input = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
    const prepare = definition.tools.find(({id}) => id === 'classification_prepare');
    assert.ok(prepare);
    assert.ok(prepare.input);
    const context = handlerContext();
    const prepared = await prepare.handler(prepare.input.parse(input), context);
    assert.ok(isRecord(prepared));
    assert.ok(isRecord(prepared.task));
    assert.equal(prepared.task.key, input.task && isRecord(input.task) ? input.task.key : undefined);
    assert.ok(isRecord(prepared.context));
    assert.ok(Array.isArray(prepared.evidences));
    assert.deepEqual(
        prepared.evidences.map((evidence) => isRecord(evidence) ? evidence.id : undefined),
        [firstEvidenceId(input)],
    );
    const classifyInput = definition.contracts.find(({id}) =>
        id === 'sprout://contracts/classify-task-input'
    );
    assert.ok(classifyInput);
    assert.equal(classifyInput.schema.safeParse(prepared).success, true);
    // Evidence only exists as an index into the prepared context's catalog, so
    // dropping the context has to drop the evidence with it.
    assert.equal(classifyInput.schema.safeParse({
        ...prepared,
        context: null,
    }).success, false);
});

let cachedDefinition: DefinedSproutPackage | undefined;

function loadDefinition(): DefinedSproutPackage {
    cachedDefinition ??= loadCorePackage().contribution;
    return cachedDefinition;
}

type LoadedCorePackage = Readonly<{
    packageJson: Readonly<{name: string; version: string; main: string}>;
    modulePath: string;
    moduleClass: Type<object>;
    artifact: SproutCollectedPackageModule;
    contribution: DefinedSproutPackage;
}>;

let cachedCorePackage: LoadedCorePackage | undefined;

function loadCorePackage(): LoadedCorePackage {
    assert.ok(cachedCorePackage, 'Core package TestingModule is not initialized.');
    return cachedCorePackage;
}

async function initializeCorePackage(): Promise<void> {
    const packageJson = readCorePackageJson();
    const modulePath = path.resolve(PACKAGE_ROOT, packageJson.main);
    assert.equal(existsSync(modulePath), true, modulePath);
    delete require.cache[require.resolve(modulePath)];
    const runtimeExports = require(modulePath) as unknown;
    assert.ok(isRecord(runtimeExports));
    const moduleClass = runtimeExports.SproutPackageModule;
    assert.equal(typeof moduleClass, 'function');

    const typedModuleClass = moduleClass as Type<object>;
    const moduleRef = await Test.createTestingModule({
        imports: [typedModuleClass],
    }).compile();
    await moduleRef.init();
    testingModule = moduleRef;
    const providerInstances = readSproutPackageModuleDescriptorProviders(
        typedModuleClass,
    ).map((providerClass) => moduleRef.get(providerClass, {strict: false}));
    cachedCorePackage = {
        packageJson,
        modulePath,
        moduleClass: typedModuleClass,
        artifact: collectSproutPackageModuleArtifactContribution(typedModuleClass),
        contribution: collectSproutPackageModuleContribution(
            typedModuleClass,
            providerInstances,
        ).contribution,
    };
}

function readCorePackageJson(): Readonly<{
    name: string;
    version: string;
    main: string;
}> {
    const packageJson = JSON.parse(
        readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as unknown;
    if (
        !isRecord(packageJson)
        || typeof packageJson.name !== 'string'
        || typeof packageJson.version !== 'string'
        || typeof packageJson.main !== 'string'
    ) {
        throw new TypeError('Core package.json transport metadata is invalid.');
    }
    return {
        name: packageJson.name,
        version: packageJson.version,
        main: packageJson.main,
    };
}

function handlerContext(workflowName = 'classify-task'): SproutMutationToolContext {
    const workflow = {
        name: workflowName,
        catalogSnapshotId: '22222222-2222-4222-8222-222222222222',
        stepAttemptId: '1',
        runStartedAt: null,
    };
    return {
        signal: new AbortController().signal,
        host: {
            invoke: async () => {
                throw new Error('Unexpected host invocation.');
            },
        },
        package: {
            name: '@sprout/core',
            version: '1.0.0',
            configRevision: 'test',
        },
        origin: {
            kind: 'workflow',
            runId: '11111111-1111-4111-8111-111111111111',
            stepId: 'classification',
            workflow,
        },
        caller: {},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/core',
            version: '1.0.0',
            artifactDigest: `sha256:${'0'.repeat(64)}`,
            configRevision: 'test',
        },
        action: {
            idempotencyKey: 'test-idempotency-key',
            actionSetId: 'test-action-set',
            actionId: 'classification-prepare',
            approvalLevel: 'none',
        },
    };
}

function firstEvidenceId(input: Record<string, unknown>): string {
    assert.ok(isRecord(input.context));
    assert.ok(Array.isArray(input.context.evidences));
    const first = input.context.evidences[0];
    assert.ok(isRecord(first));
    const id = first.id;
    if (typeof id !== 'string') throw new TypeError('Fixture evidence ID is missing.');
    return id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
