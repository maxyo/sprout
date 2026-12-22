import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {
    materializePackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    loadWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {
    discoverWorkflowPackageCatalog,
} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {
    loadSproutNestPackage,
    readSproutNpmPackageJson,
} from './sprout-package-test-helpers';

const CATALOG_ROOT = path.resolve('packages');

const PACKAGE_TO_DIRECTORY = {
    '@sprout/analysis': 'analysis',
    '@sprout/calendar': 'calendar',
    '@sprout/confluence': 'confluence',
    '@sprout/core': 'core',
    '@sprout/database': 'database',
    '@sprout/jira': 'jira',
    '@sprout/qa': 'qa',
    '@sprout/rabbitmq': 'rabbitmq',
    '@sprout/scm': 'scm',
} as const;

const PACKAGE_DEPENDENCIES: Record<
    keyof typeof PACKAGE_TO_DIRECTORY,
    readonly Readonly<{name: string; range: string}>[]
> = {
    '@sprout/analysis': [
        {name: '@sprout/core', range: '^3.0.0'},
        {name: '@sprout/confluence', range: '^3.0.0'},
        {name: '@sprout/jira', range: '^3.0.0'},
        {name: '@sprout/scm', range: '^3.0.0'},
    ],
    '@sprout/calendar': [],
    '@sprout/confluence': [{name: '@sprout/core', range: '^3.0.0'}],
    '@sprout/core': [],
    '@sprout/database': [],
    '@sprout/jira': [
        {name: '@sprout/core', range: '^3.0.0'},
        {name: '@sprout/confluence', range: '^3.0.0'},
        {name: '@sprout/scm', range: '^3.0.0'},
    ],
    '@sprout/qa': [
        {name: '@sprout/core', range: '^3.0.0'},
        {name: '@sprout/scm', range: '^3.0.0'},
    ],
    '@sprout/scm': [{name: '@sprout/core', range: '^3.0.0'}],
    '@sprout/rabbitmq': [],
} as const;

const PACKAGE_DIRECTORIES = [
    'analysis',
    'calendar',
    'confluence',
    'core',
    'database',
    'jira',
    'qa',
    'rabbitmq',
    'scm',
] as const;

const PACKAGE_VERSIONS: Record<(typeof PACKAGE_DIRECTORIES)[number], string> = {
    analysis: '1.0.0',
    calendar: '2.0.0',
    confluence: '3.0.0',
    core: '3.0.0',
    database: '2.0.0',
    jira: '3.0.0',
    qa: '3.0.0',
    rabbitmq: '1.0.0',
    scm: '3.0.0',
};

void test('generated package dist is ignored and every workflow package owns build and pack scripts', () => {
    const gitignore = readFileSync('.gitignore', 'utf8');
    assert.match(gitignore, /^\/packages\/\*\/dist\/$/mu);

    const packageJson = readJsonRecord('package.json');
    const scripts = packageJson.scripts;
    assert.ok(typeof scripts === 'object' && scripts !== null && !Array.isArray(scripts));
    const rootScripts = scripts as Record<string, unknown>;
    assert.match(
        String(rootScripts['build:sdk']),
        /scripts\/package-modules\/build-sdk-package\.mjs/u,
    );
    assert.match(String(rootScripts['workflow:packages:build']), /build:sdk/u);
    assert.match(
        String(rootScripts['workflow:packages:build']),
        /scripts\/package-modules\/build-all-packages\.mjs/u,
    );
    assert.doesNotMatch(
        String(rootScripts['workflow:packages:build']),
        /materialize-all-packages/u,
    );
    assert.match(
        String(rootScripts['workflow:packages:check']),
        /scripts\/package-modules\/build-all-packages\.mjs --check/u,
    );
    // `build` fans out to the server and the panel SPA; the package build still
    // has to run first, and `build:web` has to run after `build:server` wipes dist.
    assert.match(
        String(rootScripts.build),
        /npm run build:server && npm run build:web/u,
    );
    assert.match(
        String(rootScripts['build:server']),
        /npm run workflow:packages:build/u,
    );
    assert.match(
        String(rootScripts['build:server']),
        /rm -rf dist/u,
    );
    const sdkPackage = readJsonRecord(path.join('packages', 'sdk', 'package.json'));
    assert.equal(sdkPackage.version, '1.0.0');
    const sdkScripts = sdkPackage.scripts;
    assert.ok(
        typeof sdkScripts === 'object'
        && sdkScripts !== null
        && !Array.isArray(sdkScripts),
    );
    assert.match(
        String((sdkScripts as Record<string, unknown>).build),
        /scripts\/package-modules\/build-sdk-package\.mjs/u,
    );
    assert.match(
        String((sdkScripts as Record<string, unknown>).clean),
        /scripts\/package-modules\/build-sdk-package\.mjs clean/u,
    );

    assert.deepEqual(packageJson.workspaces, ['packages/*']);
    const rootDependencies = packageJson.dependencies;
    assert.ok(
        typeof rootDependencies === 'object'
        && rootDependencies !== null
        && !Array.isArray(rootDependencies),
    );
    for (const directory of PACKAGE_DIRECTORIES) {
        const packageRoot = path.join(CATALOG_ROOT, directory);
        const npmPackage = readSproutNpmPackageJson(packageRoot);
        assert.equal(npmPackage.version, PACKAGE_VERSIONS[directory]);
        assert.equal(
            (rootDependencies as Record<string, unknown>)[npmPackage.name],
            PACKAGE_VERSIONS[directory],
        );
        const tsconfig = readJsonRecord(path.join(packageRoot, 'tsconfig.build.json'));
        const compilerOptions = tsconfig.compilerOptions;
        assert.ok(
            typeof compilerOptions === 'object'
            && compilerOptions !== null
            && !Array.isArray(compilerOptions),
        );
        assert.equal(
            (compilerOptions as Record<string, unknown>).rootDir,
            'src',
        );
        assert.match(npmPackage.main, /^\.\/dist\/main\.cjs$/u);
        assert.match(npmPackage.types, /^\.\/dist\/main\.d\.ts$/u);
        assert.equal(existsSync(path.join(packageRoot, 'src', 'main.ts')), true);
        assert.equal(
            existsSync(path.join(packageRoot, 'src', 'contracts', 'index.ts')),
            true,
        );
        assert.equal(existsSync(path.join(packageRoot, 'main.ts')), false);
        assert.equal(existsSync(path.join(packageRoot, 'contracts')), false);
        assert.equal(existsSync(path.join(packageRoot, 'integrations')), false);
        assert.deepEqual(
            [...npmPackage.files].sort(),
            (directory === 'rabbitmq' ? ['agents', 'dist']
                : existsSync(path.join(packageRoot, 'agents'))
                    ? ['agents', 'dist', 'workflows']
                    : ['dist', 'workflows']),
        );
        assert.match(npmPackage.scripts.clean, /build-nest-package\.mjs.+--clean/u);
        assert.match(npmPackage.scripts.typecheck, /^tsc -p tsconfig\.build\.json --noEmit$/u);
        assert.match(npmPackage.scripts.build, /build-nest-package\.mjs/u);
        assert.equal(npmPackage.scripts.prepack, 'npm run build');
        assert.match(npmPackage.scripts['pack:check'] ?? '', /pack-dry-run/u);
        const commonPeerDependencies = {
            '@nestjs/common': '^11.1.19',
            '@sprout/sdk': '^1.0.0',
            'reflect-metadata': '^0.2.2',
            rxjs: '^7.8.2',
        };
        assert.deepEqual(
            npmPackage.peerDependencies,
            directory === 'database'
                ? {
                    ...commonPeerDependencies,
                    '@sap/hana-client': '^2.14.22',
                    'libpg-query': '18.1.5',
                    mssql: '^9.1.1 || ^10.0.0 || ^11.0.0 || ^12.0.0',
                    mysql2: '^2.2.5 || ^3.0.1',
                    oracledb: '^6.3.0',
                    pg: '^8.5.1',
                    typeorm: '^0.3.28',
                }
                : commonPeerDependencies,
        );
    }
});

void test('packages exposes the intended workflow package DAG without a storage package', () => {
    const definitions = Object.values(PACKAGE_TO_DIRECTORY).map((directory) =>
        loadSproutNestPackage(path.join(CATALOG_ROOT, directory)).definition
    );
    const dependencies = Object.fromEntries(definitions.map(({metadata}) => [
        metadata.name,
        metadata.dependencies,
    ]));

    assert.deepEqual(dependencies, PACKAGE_DEPENDENCIES);
    assert.equal(existsSync(path.join(CATALOG_ROOT, 'storage')), false);

    for (const directory of PACKAGE_DIRECTORIES) {
        const packageRoot = path.join(CATALOG_ROOT, directory);
        assert.equal(existsSync(path.join(packageRoot, 'manifest.json')), false);
        const loaded = loadSproutNestPackage(packageRoot);
        assert.equal(
            loaded.definition.metadata.engineRange,
            directory === 'scm' ? '^5.1.0' : '^5.0.0',
        );
        const hasWorkflows = existsSync(path.join(packageRoot, 'workflows'));
        assert.deepEqual(
            loaded.definition.metadata.workflows,
            hasWorkflows ? {directory: 'workflows'} : undefined,
            directory,
        );
        assert.deepEqual(
            Object.fromEntries(Object.entries(loaded.packageJson.dependencies)
                .filter(([name]) => name.startsWith('@sprout/'))),
            Object.fromEntries(
                loaded.definition.metadata.dependencies.map(({name, range}) => [name, range]),
            ),
            directory,
        );
    }
});

void test('catalog discovery ignores the colocated SDK workspace', () => {
    const discovered = discoverWorkflowPackageCatalog(CATALOG_ROOT);

    assert.deepEqual(
        discovered.discoveredPackages.map(({manifest}) => manifest.name).sort(),
        Object.keys(PACKAGE_TO_DIRECTORY).sort(),
    );
    assert.equal(
        discovered.packageRoots.some((packageRoot) => path.basename(packageRoot) === 'sdk'),
        false,
    );
});

void test('provider packages expose root-module-owned metadata and strict connection schemas', () => {
    const discovered = loadAllPackages();
    const registries = loadAllRegistries();
    const expectedMetadata = {
        confluence: {
            packageName: '@sprout/confluence',
            id: 'confluence',
            label: 'Confluence',
            order: 30,
            capabilities: {pat: true},
        },
        database: {
            packageName: '@sprout/database',
            id: 'database',
            label: 'Database',
            order: 70,
            capabilities: {usernamePassword: true},
        },
        google: {
            packageName: '@sprout/calendar',
            id: 'google',
            label: 'Google Calendar',
            order: 40,
            capabilities: {oauth: true},
        },
        jira: {
            packageName: '@sprout/jira',
            id: 'jira',
            label: 'Jira',
            order: 20,
            capabilities: {oauth: true, pat: true},
        },
    } as const;

    for (const [provider, metadata] of Object.entries(expectedMetadata)) {
        const loadedIntegration = registries.integrations.get(provider);
        assert.ok(loadedIntegration);
        const descriptor = loadedIntegration.descriptor;
        assert.deepEqual({
            id: descriptor.id,
            label: descriptor.label,
            order: descriptor.order,
            capabilities: descriptor.capabilities,
        }, {
            id: metadata.id,
            label: metadata.label,
            order: metadata.order,
            capabilities: metadata.capabilities,
        });
        assert.equal(descriptor.credentialSchemaVersion, 1);
        if ('usernamePassword' in metadata.capabilities
            && metadata.capabilities.usernamePassword === true) {
            assert.deepEqual(descriptor.credentialSecretFields, ['username', 'password']);
        } else {
            assert.ok(descriptor.credentialSecretFields.includes('accessToken'));
        }
        assert.equal(descriptor.credential.safeParse({}).success, false);

        const loadedOwner = registries.modules.find((candidate) =>
            candidate.packageName === metadata.packageName
        );
        assert.ok(loadedOwner);
        assert.deepEqual(loadedOwner.definition.integrations.map(({id}) => id), [provider]);
        const discoveredOwner = discovered.find((candidate) =>
            candidate.manifest.name === metadata.packageName
        );
        assert.ok(discoveredOwner);
        assert.deepEqual(discoveredOwner.integrations, []);
    }

    assert.equal(registries.integrations.get('jira')?.descriptor.config.safeParse({
        url: 'https://example.atlassian.net',
    }).success, true);
    assert.equal(registries.integrations.get('jira')?.descriptor.config.safeParse({
        url: 'https://user:secret@example.atlassian.net',
    }).success, false);
    assert.equal(registries.integrations.get('confluence')?.descriptor.credential.safeParse({
        authType: 'pat_basic',
        accessToken: 'email@example.com:token',
        refreshToken: null,
        expiresAt: null,
        accountId: 'email@example.com',
        scopes: null,
    }).success, true);
    assert.equal(registries.integrations.get('google')?.descriptor.credential.safeParse({
        authType: 'oauth',
        accessToken: 'access',
        refreshToken: 'refresh',
        expiresAt: '2026-07-29T00:00:00.000Z',
        accountId: 'user@example.com',
        scopes: 'https://www.googleapis.com/auth/calendar',
    }).success, true);
});

void test('every package integration class explicitly implements the connector interface', () => {
    const expectedProviders = {
        'packages/calendar/src/integrations/google/google-integration.provider.ts':
            'export class GoogleIntegrationProvider implements SproutIntegrationConnector<',
        'packages/confluence/src/integrations/integration.ts':
            'export class ConfluenceIntegrationProvider implements SproutIntegrationConnector<',
        'packages/database/src/integrations/database-integration.provider.ts':
            'export class DatabaseIntegrationProvider implements SproutIntegrationConnector<',
        'packages/jira/src/integrations/jira-integration.service.ts':
            'export class JiraIntegrationService implements SproutIntegrationConnector<',
        'packages/scm/src/integrations/gitlab/integration.provider.ts':
            'export class GitLabIntegrationProvider implements SproutIntegrationConnector<',
    } as const;

    for (const [filePath, expectedSnippet] of Object.entries(expectedProviders)) {
        const source = readFileSync(filePath, 'utf8');
        assert.equal(source.includes('@PackageIntegration('), true, filePath);
        assert.equal(source.includes(expectedSnippet), true, filePath);
    }
});

function readJsonRecord(filePath: string): Record<string, unknown> {
    const value = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
    return value as Record<string, unknown>;
}

function loadAllPackages(): DiscoveredWorkflowPackage[] {
    cachedPackages ??= PACKAGE_DIRECTORIES.map(loadPackage);
    return cachedPackages;
}

let cachedPackages: DiscoveredWorkflowPackage[] | undefined;
let cachedRegistries:
    ReturnType<typeof materializePackageModuleRegistries>
    | undefined;

function loadAllRegistries(): ReturnType<typeof materializePackageModuleRegistries> {
    cachedRegistries ??= materializePackageModuleRegistries(loadAllPackages());
    return cachedRegistries;
}

function loadPackage(directory: string): DiscoveredWorkflowPackage {
    return loadWorkflowPackage(path.join(CATALOG_ROOT, directory));
}
