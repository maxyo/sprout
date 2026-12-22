import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Injectable, Module, Scope} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {Tool} from '@sprout/sdk';
import {
    attachSproutNestPackage,
    defineSproutNestPackage,
    defineSproutPackage,
    SproutPackage,
    SproutPackageProvider,
    SproutPackageRuntimeService,
    z,
} from '@sprout/sdk/package';
import {
    INSTALLED_SPROUT_PACKAGE_IMPORTS,
    InstalledSproutPackageRegistry,
    type InstalledSproutPackageMetadata,
    type InstalledSproutNestModuleType,
    type InstalledSproutPackageImport,
} from '../../../src/features/integrations/packages/installed-sprout-package-registry.service';

function attachStaticOnlyTestPackage(
    moduleType: InstalledSproutNestModuleType,
    name: string,
    version = '1.0.0',
): void {
    attachSproutNestPackage(moduleType, defineSproutNestPackage({
        metadata: {
            apiVersion: 1,
            name,
            version,
            engineRange: '^1.0.0',
            sdkRange: '^0.4.0',
            dependencies: [],
        },
        contribution: defineSproutPackage({}),
    }));
}

function testPackageImport(
    packageSpecifier: string,
    moduleType: InstalledSproutNestModuleType,
    version = '1.0.0',
): InstalledSproutPackageImport {
    const packageRoot = `/test-packages/${packageSpecifier.slice('@sprout/'.length)}`;
    return Object.freeze({
        packageSpecifier,
        packageRoot,
        packageJsonPath: `${packageRoot}/package.json`,
        mainPath: `${packageRoot}/dist/main.cjs`,
        metadata: Object.freeze({
            name: packageSpecifier,
            version,
            engineRange: '^1.0.0',
            sdkRange: '^0.4.0',
            dependencies: Object.freeze([]),
        } satisfies InstalledSproutPackageMetadata),
        moduleType,
    });
}

const EMPTY_PACKAGE_CONTRIBUTION = defineSproutPackage({});

@Injectable()
@SproutPackageProvider()
class AlphaRuntimeProvider extends SproutPackageRuntimeService {
    public constructor() {
        super(EMPTY_PACKAGE_CONTRIBUTION);
    }
}

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/alpha',
        version: '1.0.0',
        engineRange: '^1.0.0',
        sdkRange: '^0.4.0',
        dependencies: [],
    },
    contribution: EMPTY_PACKAGE_CONTRIBUTION,
    runtimeProvider: AlphaRuntimeProvider,
})
@Module({providers: [AlphaRuntimeProvider]})
class AlphaPackageModule {}

@Injectable()
@SproutPackageProvider()
class BetaRuntimeProvider extends SproutPackageRuntimeService {
    public constructor() {
        super(EMPTY_PACKAGE_CONTRIBUTION);
    }
}

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/beta',
        version: '2.0.0',
        engineRange: '^1.0.0',
        sdkRange: '^0.4.0',
        dependencies: [],
    },
    contribution: EMPTY_PACKAGE_CONTRIBUTION,
    runtimeProvider: BetaRuntimeProvider,
})
@Module({providers: [BetaRuntimeProvider]})
class BetaPackageModule {}

@Module({
    imports: [AlphaPackageModule, BetaPackageModule],
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: Object.freeze([
                testPackageImport('@sprout/alpha', AlphaPackageModule),
                testPackageImport('@sprout/beta', BetaPackageModule, '2.0.0'),
            ]),
        },
        InstalledSproutPackageRegistry,
    ],
})
class InstalledPackagesTestModule {}

void test('InstalledSproutPackageRegistry discovers an immutable package snapshot', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [InstalledPackagesTestModule],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get(InstalledSproutPackageRegistry);
    const snapshot = registry.getSnapshot();

    assert.deepEqual(
        snapshot.map((installed) => installed.identity),
        ['@sprout/alpha@1.0.0', '@sprout/beta@2.0.0'],
    );
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot[0]), true);
    assert.equal(Object.isFrozen(snapshot[0]?.metadata), true);
    assert.equal(Object.isFrozen(snapshot[0]?.contribution), true);
    assert.equal(snapshot[0]?.packageRoot, '/test-packages/alpha');
    assert.equal(
        snapshot[0]?.packageJsonPath,
        '/test-packages/alpha/package.json',
    );
    assert.equal(
        snapshot[0]?.mainPath,
        '/test-packages/alpha/dist/main.cjs',
    );
    assert.equal(registry.getByName('@sprout/alpha')?.moduleType, AlphaPackageModule);
    assert.equal(registry.require('@sprout/beta', '2.0.0').moduleType, BetaPackageModule);
    assert.throws(
        () => registry.require('@sprout/beta', '3.0.0'),
        /imported at version "2\.0\.0", not "3\.0\.0"/u,
    );
    assert.throws(
        () => registry.require('@sprout/missing', '1.0.0'),
        /is not imported into the Nest graph/u,
    );

    await moduleRef.close();
});

@Injectable()
@SproutPackageProvider()
class DuplicateAlphaRuntimeProvider extends SproutPackageRuntimeService {
    public constructor() {
        super(EMPTY_PACKAGE_CONTRIBUTION);
    }
}

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/alpha',
        version: '1.0.0',
        engineRange: '^1.0.0',
        sdkRange: '^0.4.0',
        dependencies: [],
    },
    contribution: EMPTY_PACKAGE_CONTRIBUTION,
    runtimeProvider: DuplicateAlphaRuntimeProvider,
})
@Module({providers: [DuplicateAlphaRuntimeProvider]})
class DuplicateAlphaPackageModule {}

@Module({
    imports: [AlphaPackageModule, DuplicateAlphaPackageModule],
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: Object.freeze([
                testPackageImport('@sprout/alpha', AlphaPackageModule),
                testPackageImport('@sprout/alpha', DuplicateAlphaPackageModule),
            ]),
        },
        InstalledSproutPackageRegistry,
    ],
})
class DuplicatePackagesTestModule {}

void test('InstalledSproutPackageRegistry rejects duplicate package identities', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [DuplicatePackagesTestModule],
    }).compile();

    await assert.rejects(
        async () => {
            await moduleRef.init();
        },
        /Duplicate imported Sprout package "@sprout\/alpha"/u,
    );
});

@Module({providers: []})
class StaticOnlyPackageModule {}
attachStaticOnlyTestPackage(StaticOnlyPackageModule, '@sprout/static-only');

@Module({
    imports: [StaticOnlyPackageModule],
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: Object.freeze([
                testPackageImport('@sprout/static-only', StaticOnlyPackageModule),
            ]),
        },
        InstalledSproutPackageRegistry,
    ],
})
class StaticOnlyPackagesTestModule {}

void test('InstalledSproutPackageRegistry ignores attach-only metadata fallback', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [StaticOnlyPackagesTestModule],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get(InstalledSproutPackageRegistry);
    const installed = registry.require('@sprout/static-only', '1.0.0');
    assert.deepEqual(installed.contribution.tools, []);

    await moduleRef.close();
});

@Injectable()
class OwnedRuntimeDependency {
    public readonly prefix = 'nest';
}

@Injectable()
class OwnedDescriptorProvider {
    public constructor(
        private readonly dependency: OwnedRuntimeDependency,
    ) {}

    @Tool({
        name: 'owned_read',
        description: 'Read an injected value.',
        input: z.object({value: z.string()}).strict(),
        output: z.object({value: z.string()}).strict(),
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
    })
    public read(input: {value: string}): {value: string} {
        return {value: `${this.dependency.prefix}:${input.value}`};
    }
}

@Module({
    providers: [OwnedRuntimeDependency, OwnedDescriptorProvider],
})
class OwnedRuntimeFeatureModule {}

@Module({
    imports: [OwnedRuntimeFeatureModule],
})
class OwnedRuntimePackageModule {}

@Module({
    imports: [OwnedRuntimePackageModule],
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: Object.freeze([
                testPackageImport(
                    '@sprout/owned-runtime',
                    OwnedRuntimePackageModule,
                ),
            ]),
        },
        InstalledSproutPackageRegistry,
    ],
})
class OwnedRuntimePackagesTestModule {}

void test('InstalledSproutPackageRegistry resolves live contribution from exact descriptor providers', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [OwnedRuntimePackagesTestModule],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get(InstalledSproutPackageRegistry);
    const installed = registry.require('@sprout/owned-runtime', '1.0.0');
    const liveTool = installed.contribution.tools[0];
    assert.ok(liveTool);
    assert.deepEqual(
        await Reflect.apply(
            liveTool.handler,
            undefined,
            [{value: 'value'}, undefined],
        ),
        {value: 'nest:value'},
    );

    await moduleRef.close();
});

@Injectable({scope: Scope.TRANSIENT})
class TransientDescriptorProvider {
    @Tool({
        name: 'transient_read',
        description: 'Read from a transient provider.',
        input: z.object({}).strict(),
        output: z.object({ok: z.literal(true)}).strict(),
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
    })
    public read(): {ok: true} {
        return {ok: true};
    }
}

@Module({
    providers: [TransientDescriptorProvider],
})
class TransientRuntimePackageModule {}

@Module({
    imports: [TransientRuntimePackageModule],
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: Object.freeze([
                testPackageImport(
                    '@sprout/transient-runtime',
                    TransientRuntimePackageModule,
                ),
            ]),
        },
        InstalledSproutPackageRegistry,
    ],
})
class TransientRuntimePackagesTestModule {}

void test('InstalledSproutPackageRegistry rejects transient descriptor providers', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [TransientRuntimePackagesTestModule],
    }).compile();

    await assert.rejects(
        async () => {
            await moduleRef.init();
        },
        /must be an exact direct singleton class provider in its owning Nest feature module providers map/u,
    );
});
