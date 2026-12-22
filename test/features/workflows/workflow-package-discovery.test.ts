import assert from 'node:assert/strict';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    discoverContractSchemas,
    discoverIntegrationProviders,
    discoverWorkflowDefinitions,
    discoverWorkflowPackage,
    loadWorkflowPackage,
    WorkflowPackageDiscoveryError,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {
    PACKAGE_JSON_FILE,
    PackageManifestSchema,
    type PackageManifest,
} from '../../../src/features/workflows/catalog/package-manifest';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

type PackageFixture = {
    baseDir: string;
    packageRoot: string;
};

function createFixture(files: Readonly<Record<string, string>>): PackageFixture {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-package-discovery-'));
    const packageRoot = path.join(baseDir, 'package');
    mkdirSync(packageRoot, {recursive: true});
    for (const [relativePath, content] of Object.entries(files)) {
        const sourcePath = path.join(packageRoot, relativePath);
        mkdirSync(path.dirname(sourcePath), {recursive: true});
        writeFileSync(sourcePath, content, 'utf8');
    }
    return {baseDir, packageRoot};
}

function cleanupFixture(fixture: PackageFixture): void {
    rmSync(fixture.baseDir, {recursive: true, force: true});
}

function manifest(
    overrides: Partial<PackageManifest> = {},
): PackageManifest {
    return {
        name: '@sprout/workflows-example',
        version: '1.0.0',
        engineRange: '^3.0.0',
        dependencies: [],
        ...overrides,
    };
}

function workflowAgentYaml(
    name: string,
    extra = '',
    includeDefaultRuntime = true,
): string {
    return [
        `name: ${name}`,
        'identity:',
        '  description: Workflow-local test agent.',
        '  task: Return the requested structured output.',
        ...(extra.length === 0 ? [] : extra.split('\n')),
        ...(includeDefaultRuntime ? ['runtime:', '  mode: direct'] : []),
        'delegation:',
        '  delegable: false',
        '',
    ].join('\n');
}

function workflowWithAgentSources(sources: readonly string[]): string {
    return [
        'dslVersion: 3',
        'name: classify-task',
        'agents:',
        '  include:',
        ...sources.map((source) => `    - ${source}`),
        '',
    ].join('\n');
}

void test('package manifest is strict and accepts only universal directory fields', () => {
    assert.equal(PackageManifestSchema.safeParse(manifest()).success, true);
    for (const field of ['internal', 'public', 'visibility', 'workflowExports', 'evals']) {
        const result = PackageManifestSchema.safeParse({
            ...manifest(),
            [field]: field === 'visibility' ? 'public' : true,
        });
        assert.equal(result.success, false, `${field} must be rejected`);
    }
    assert.equal(PackageManifestSchema.safeParse({
        ...manifest(),
        workflows: '/absolute',
    }).success, false);
    assert.equal(PackageManifestSchema.safeParse({
        ...manifest(),
        contracts: '../outside',
    }).success, false);
    for (const field of ['workflows', 'contracts', 'integrations']) {
        assert.equal(PackageManifestSchema.safeParse({
            ...manifest(),
            [field]: ['./directory'],
        }).success, false, `${field} arrays must be rejected`);
    }
});

void test('workflow discovery recursively selects only workflow.yaml from one directory', () => {
    const fixture = createFixture({
        'workflows/z/workflow.yaml': 'dslVersion: 3\nname: z-workflow\n',
        'workflows/a/workflow.yaml': 'dslVersion: 3\nname: a-workflow\n',
        'workflows/ignored.yaml': 'dslVersion: 3\nname: ignored\n',
        'manual/manual-check.yml': 'dslVersion: 3\nname: manual-check\n',
    });
    try {
        const discovered = discoverWorkflowPackage(fixture.packageRoot, manifest({
            workflows: './workflows',
        }));

        assert.deepEqual(
            discovered.workflows.map(({relativePath}) => relativePath),
            [
                'workflows/a/workflow.yaml',
                'workflows/z/workflow.yaml',
            ],
        );
        assert.deepEqual(
            discovered.workflows.map(({name}) => name),
            ['a-workflow', 'z-workflow'],
        );
        assert.ok(discovered.workflows.every(
            ({yamlSha256}) => /^[a-f0-9]{64}$/u.test(yamlSha256),
        ));
        assert.equal(discovered.manifest.workflows, './workflows');
        assert.throws(
            () => discoverWorkflowDefinitions(
                fixture.packageRoot,
                './manual/manual-check.yml',
            ),
            /must be a directory/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('workflow discovery rejects missing paths and directories without workflow.yaml', () => {
    const fixture = createFixture({
        'empty/readme.yaml': 'name: not-discovered\n',
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(fixture.packageRoot, './missing'),
            /does not exist/u,
        );
        assert.throws(
            () => discoverWorkflowDefinitions(fixture.packageRoot, './empty'),
            /contains no matching files/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('package loading accepts only root package.json transport', () => {
    const fixture = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: fixture.packageRoot,
            name: '@sprout/root-transport',
        });
        assert.throws(
            () => loadWorkflowPackage(fixture.packageRoot, 'sprout.workflows.json'),
            /must be package\.json at the package root/u,
        );
        assert.throws(
            () => loadWorkflowPackage(fixture.packageRoot, 'nested/manifest.json'),
            /must be package\.json at the package root/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('package transport rejects every non-root module entrypoint', () => {
    for (const main of [
        './dist/integrations/index.cjs',
        './dist/sprout-package.cjs',
        './nested/main.cjs',
    ]) {
        const fixture = createFixture({});
        try {
            writeSproutPackageFixture({
                packageRoot: fixture.packageRoot,
                name: '@sprout/non-root-entrypoint',
                packageJson: {main},
            });
            assert.throws(
                () => loadWorkflowPackage(fixture.packageRoot),
                (error: unknown) => {
                    assert.ok(error instanceof WorkflowPackageDiscoveryError);
                    assert.match(
                        error.message,
                        /Package transport "package\.json" is invalid/u,
                    );
                    assert.match(
                        String(error.cause),
                        /Package main must be the root CommonJS entrypoint \.\/dist\/main\.cjs/u,
                    );
                    return true;
                },
                main,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }
});

void test('active packages combine module engine policy with package transport metadata', () => {
    const fixture = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: fixture.packageRoot,
            name: '@sprout/module-first',
            workflowsDirectory: 'module-workflows',
            dependencies: [{
                name: '@sprout/core',
                range: '^1.0.0',
            }],
            packageJson: {
                engineRange: '>=99.0.0',
                dependencies: {
                    '@sprout/scm': '^2.0.0',
                },
                peerDependencies: {
                    '@sprout/sdk': '^0.4.0',
                },
                exports: {
                    '.': './dist/main.cjs',
                    './contracts': './dist/contracts/index.cjs',
                },
                types: './dist/main.d.ts',
            },
        });
        for (const directory of [
            'module-workflows/sample',
            'src/contracts',
            'src/actions',
            'src/domain',
            'src/integrations/example',
            'src/tools',
            'dist/contracts',
        ]) {
            mkdirSync(path.join(fixture.packageRoot, directory), {recursive: true});
        }
        writeFileSync(
            path.join(fixture.packageRoot, 'module-workflows', 'sample', 'workflow.yaml'),
            'dslVersion: 3\nname: module-first-sample\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'src', 'contracts', 'sample.ts'),
            'export const contractName = "sample";\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'src', 'actions', 'sample.ts'),
            'export const actionName = "sample";\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'src', 'domain', 'sample.ts'),
            'export const domainName = "sample";\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'src', 'integrations', 'example', 'sample.ts'),
            'export const integrationName = "sample";\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'src', 'tools', 'sample.ts'),
            'export const toolName = "sample";\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'dist', 'contracts', 'index.cjs'),
            '"use strict"; module.exports = {};\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'dist', 'main.d.ts'),
            'export declare const packageName: string;\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'dist', 'contracts', 'nested.d.ts'),
            'export declare const contractName: string;\n',
            'utf8',
        );

        const discovered = loadWorkflowPackage(fixture.packageRoot);
        assert.equal(discovered.manifest.name, '@sprout/module-first');
        assert.equal(discovered.manifest.version, '1.0.0');
        assert.equal(discovered.manifest.engineRange, '^5.0.0');
        assert.equal(discovered.manifest.workflows, 'module-workflows');
        assert.equal(discovered.manifest.module?.sdkRange, '^0.4.0');
        assert.deepEqual(discovered.manifest.dependencies, ['@sprout/scm']);
        assert.deepEqual(discovered.manifest.dependencyRanges, {
            '@sprout/scm': '^2.0.0',
        });
        assert.equal(discovered.moduleArtifact?.workflowsDirectory, 'module-workflows');
        assert.equal(
            discovered.moduleArtifact?.definition.metadata.engineRange,
            '^5.0.0',
        );
        assert.equal(
            discovered.moduleArtifact?.definition.metadata.sdkRange,
            '^1.0.0',
        );
        assert.deepEqual(
            discovered.moduleArtifact?.definition.metadata.dependencies,
            [{name: '@sprout/core', range: '^1.0.0'}],
        );
        assert.deepEqual(discovered.moduleArtifact?.contribution.contracts, []);
        assert.equal(discovered.moduleArtifact?.entrypoint, 'dist/main.cjs');
        assert.deepEqual(discovered.workflows.map(({name}) => name), [
            'module-first-sample',
        ]);
        assert.ok(discovered.inventory.some(({relativePath}) =>
            relativePath === 'dist/contracts/index.cjs'
        ));
        assert.ok(discovered.inventory.some(({relativePath}) =>
            relativePath === 'dist/contracts/nested.d.ts'
        ));
        for (const relativePath of [
            'src/main.ts',
            'src/contracts/index.ts',
            'src/contracts/sample.ts',
            'src/actions/sample.ts',
            'src/domain/sample.ts',
            'src/integrations/example/sample.ts',
            'src/tools/sample.ts',
        ]) {
            assert.ok(
                discovered.inventory.some((entry) => entry.relativePath === relativePath),
                relativePath,
            );
        }
        mkdirSync(path.join(fixture.packageRoot, 'nested'), {recursive: true});
        writeFileSync(
            path.join(fixture.packageRoot, 'nested', PACKAGE_JSON_FILE),
            '{}\n',
            'utf8',
        );
        assert.throws(
            () => loadWorkflowPackage(fixture.packageRoot, 'nested/package.json'),
            /package transport must be package\.json at the package root/iu,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('package transport rejects legacy top-level sprout metadata', () => {
    const fixture = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: fixture.packageRoot,
            name: '@sprout/legacy-sprout-key',
            packageJson: {
                sprout: {
                    workflows: 'legacy',
                },
            },
        });
        assert.throws(
            () => loadWorkflowPackage(fixture.packageRoot),
            (error: unknown) => {
                assert.ok(error instanceof WorkflowPackageDiscoveryError);
                assert.match(
                    error.message,
                    /Package transport "package\.json" is invalid/u,
                );
                assert.match(
                    String(error.cause),
                    /must not declare legacy top-level \\"sprout\\" metadata/u,
                );
                return true;
            },
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('active package transport uses module-declared workflows without package.json metadata', () => {
    const fixture = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: fixture.packageRoot,
            name: '@sprout/module-first-fallback',
            workflowsDirectory: 'workflows',
        });
        mkdirSync(path.join(fixture.packageRoot, 'workflows', 'sample'), {recursive: true});
        writeFileSync(
            path.join(fixture.packageRoot, 'workflows', 'sample', 'workflow.yaml'),
            'dslVersion: 3\nname: module-first-fallback\n',
            'utf8',
        );

        const discovered = loadWorkflowPackage(fixture.packageRoot);
        assert.equal(discovered.manifest.workflows, 'workflows');
    } finally {
        cleanupFixture(fixture);
    }
});

void test('package inventory ignores package tests and includes workflow eval assets', () => {
    const fixture = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: fixture.packageRoot,
            name: '@sprout/module-tests',
            workflowsDirectory: 'workflows',
        });
        mkdirSync(path.join(fixture.packageRoot, 'workflows', 'sample'), {recursive: true});
        mkdirSync(path.join(fixture.packageRoot, 'test'), {recursive: true});
        mkdirSync(path.join(fixture.packageRoot, 'node_modules', 'dependency'), {recursive: true});
        writeFileSync(
            path.join(fixture.packageRoot, 'workflows', 'sample', 'workflow.yaml'),
            'dslVersion: 3\nname: module-tests\n',
            'utf8',
        );
        mkdirSync(
            path.join(fixture.packageRoot, 'workflows', 'sample', 'evals'),
            {recursive: true},
        );
        writeFileSync(
            path.join(
                fixture.packageRoot,
                'workflows',
                'sample',
                'evals',
                'module-tests.case.yaml',
            ),
            'name: module-tests\nworkflow: self\ninput: {}\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'test', 'package.test.ts'),
            'export {};\n',
            'utf8',
        );
        writeFileSync(
            path.join(fixture.packageRoot, 'node_modules', 'dependency', 'index.js'),
            'module.exports = {};\n',
            'utf8',
        );

        const discovered = loadWorkflowPackage(fixture.packageRoot);
        assert.equal(
            discovered.inventory.some(({relativePath}) => relativePath.startsWith('test/')),
            false,
        );
        assert.equal(
            discovered.inventory.some(({relativePath}) => relativePath.startsWith('node_modules/')),
            false,
        );
        assert.equal(
            discovered.inventory.some(({relativePath}) =>
                relativePath === 'workflows/sample/evals/module-tests.case.yaml'
            ),
            true,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('module-first source inventory rejects TypeScript outside production src', () => {
    for (const relativePath of [
        'main.ts',
        'contracts/example.ts',
        'integrations/example.ts',
        'src/example.test.ts',
        'src/tests/example.ts',
        'src/types/example.d.ts',
    ]) {
        const fixture = createFixture({});
        try {
            writeSproutPackageFixture({
                packageRoot: fixture.packageRoot,
                name: '@sprout/source-layout',
            });
            const sourcePath = path.join(fixture.packageRoot, relativePath);
            mkdirSync(path.dirname(sourcePath), {recursive: true});
            writeFileSync(sourcePath, 'export {};\n', 'utf8');

            assert.throws(
                () => loadWorkflowPackage(fixture.packageRoot),
                new RegExp(
                    `Executable code is forbidden.*${relativePath.replace(/[./]/gu, '\\$&')}`,
                    'u',
                ),
                relativePath,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }
});

void test('active package transport rejects legacy manifests and undeclared executables', () => {
    const legacy = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: legacy.packageRoot,
            name: '@sprout/module-first-legacy',
        });
        writeFileSync(
            path.join(legacy.packageRoot, 'manifest.json'),
            '{}\n',
            'utf8',
        );
        assert.throws(
            () => loadWorkflowPackage(legacy.packageRoot, PACKAGE_JSON_FILE),
            /must not contain legacy manifest\.json/u,
        );
    } finally {
        cleanupFixture(legacy);
    }

    const executable = createFixture({});
    try {
        writeSproutPackageFixture({
            packageRoot: executable.packageRoot,
            name: '@sprout/module-first-executable',
        });
        writeFileSync(
            path.join(executable.packageRoot, 'dist', 'undeclared.cjs'),
            '"use strict"; module.exports = {};\n',
            'utf8',
        );
        assert.throws(
            () => loadWorkflowPackage(executable.packageRoot),
            /Executable code is forbidden.*dist\/undeclared\.cjs/u,
        );
    } finally {
        cleanupFixture(executable);
    }
});

void test('contract discovery recursively parses only YAML schema files', () => {
    const fixture = createFixture({
        'contracts/a.schema.yaml': [
            '$schema: https://json-schema.org/draft/2020-12/schema',
            '$id: sprout://contracts/a',
            'type: object',
            'additionalProperties: false',
            '',
        ].join('\n'),
        'contracts/nested/b.schema.yml': [
            '$id: sprout://contracts/b',
            'type: string',
            '',
        ].join('\n'),
        'contracts/ignored.schema.json': JSON.stringify({
            $id: 'sprout://contracts/ignored',
            type: 'null',
        }),
    });
    try {
        const contracts = discoverContractSchemas(fixture.packageRoot, './contracts');
        assert.deepEqual(
            contracts.map(({contractId, relativePath}) => ({contractId, relativePath})),
            [
                {
                    contractId: 'sprout://contracts/a',
                    relativePath: 'contracts/a.schema.yaml',
                },
                {
                    contractId: 'sprout://contracts/b',
                    relativePath: 'contracts/nested/b.schema.yml',
                },
            ],
        );
        assert.equal(contracts[0]?.schema.additionalProperties, false);
        assert.match(contracts[0]?.schemaSha256 ?? '', /^[a-f0-9]{64}$/u);
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery requires a non-empty directory with unique contract ids', () => {
    const empty = createFixture({
        'contracts/ignored.schema.json': '{}\n',
    });
    try {
        assert.throws(
            () => discoverContractSchemas(empty.packageRoot, './contracts'),
            /contains no matching files/u,
        );
        assert.throws(
            () => discoverContractSchemas(empty.packageRoot, './contracts/ignored.schema.json'),
            /must be a directory/u,
        );
    } finally {
        cleanupFixture(empty);
    }

    const duplicate = createFixture({
        'contracts/a.schema.yaml': '$id: sprout://contracts/repeated\ntype: object\n',
        'contracts/b.schema.yml': '$id: sprout://contracts/repeated\ntype: object\n',
    });
    try {
        assert.throws(
            () => discoverContractSchemas(duplicate.packageRoot, './contracts'),
            /Duplicate contract \$id "sprout:\/\/contracts\/repeated"/u,
        );
    } finally {
        cleanupFixture(duplicate);
    }
});

void test('integration discovery validates provider metadata and stable ordering', () => {
    const fixture = createFixture({
        'integrations/z/integration.yaml': [
            'id: z-provider',
            'label: Z provider',
            'capabilities:',
            '  pat: true',
            '',
        ].join('\n'),
        'integrations/a/integration.yaml': [
            'id: a-provider',
            'label: A provider',
            'order: 10',
            '',
        ].join('\n'),
        'integrations/ignored.yaml': 'id: ignored\nlabel: Ignored\n',
    });
    try {
        const integrations = discoverIntegrationProviders(
            fixture.packageRoot,
            './integrations',
        );
        assert.deepEqual(
            integrations.map(({id, relativePath}) => ({id, relativePath})),
            [
                {
                    id: 'a-provider',
                    relativePath: 'integrations/a/integration.yaml',
                },
                {
                    id: 'z-provider',
                    relativePath: 'integrations/z/integration.yaml',
                },
            ],
        );
        assert.deepEqual(integrations[1]?.metadata.capabilities, {pat: true});
        assert.match(integrations[0]?.metadataDigest ?? '', /^sha256:[a-f0-9]{64}$/u);
    } finally {
        cleanupFixture(fixture);
    }
});

void test('integration discovery rejects invalid, duplicate, empty, and file paths', () => {
    const invalid = createFixture({
        'integrations/invalid/integration.yaml': 'id: Invalid\nlabel: Invalid\n',
    });
    try {
        assert.throws(
            () => discoverIntegrationProviders(invalid.packageRoot, './integrations'),
            /is invalid/u,
        );
    } finally {
        cleanupFixture(invalid);
    }

    const duplicate = createFixture({
        'integrations/a/integration.yaml': 'id: repeated\nlabel: First\n',
        'integrations/b/integration.yaml': 'id: repeated\nlabel: Second\n',
    });
    try {
        assert.throws(
            () => discoverIntegrationProviders(duplicate.packageRoot, './integrations'),
            /Duplicate integration id "repeated"/u,
        );
    } finally {
        cleanupFixture(duplicate);
    }

    const empty = createFixture({
        'integrations/readme.yaml': 'id: ignored\nlabel: Ignored\n',
    });
    try {
        assert.throws(
            () => discoverIntegrationProviders(empty.packageRoot, './integrations'),
            /contains no matching files/u,
        );
        assert.throws(
            () => discoverIntegrationProviders(
                empty.packageRoot,
                './integrations/readme.yaml',
            ),
            /must be a directory/u,
        );
    } finally {
        cleanupFixture(empty);
    }
});

void test('workflow discovery rejects duplicate physical files and duplicate workflow names', () => {
    const duplicateFile = createFixture({
        'workflows/one/workflow.yaml': 'dslVersion: 3\nname: one\n',
    });
    symlinkSync(
        './one',
        path.join(duplicateFile.packageRoot, 'workflows', 'two'),
    );
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(duplicateFile.packageRoot, './workflows'),
            /Duplicate physical workflow file/u,
        );
    } finally {
        cleanupFixture(duplicateFile);
    }

    const duplicateName = createFixture({
        'workflows/one/workflow.yaml': 'dslVersion: 3\nname: repeated\n',
        'workflows/two/workflow.yaml': 'dslVersion: 3\nname: repeated\n',
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(duplicateName.packageRoot, './workflows'),
            /Duplicate workflow name "repeated"/u,
        );
    } finally {
        cleanupFixture(duplicateName);
    }
});

void test('workflow discovery follows contained symlinks and rejects symlink escapes', () => {
    const fixture = createFixture({
        'targets/inside/workflow.yaml': 'dslVersion: 3\nname: inside\n',
        'workflows/.keep': '',
    });
    const outsidePath = path.join(fixture.baseDir, 'workflow.yaml');
    writeFileSync(outsidePath, 'dslVersion: 3\nname: outside\n', 'utf8');
    mkdirSync(path.join(fixture.packageRoot, 'workflows', 'inside'), {recursive: true});
    mkdirSync(path.join(fixture.packageRoot, 'workflows', 'outside'), {recursive: true});
    symlinkSync(
        '../../targets/inside/workflow.yaml',
        path.join(fixture.packageRoot, 'workflows', 'inside', 'workflow.yaml'),
    );
    symlinkSync(
        outsidePath,
        path.join(fixture.packageRoot, 'workflows', 'outside', 'workflow.yaml'),
    );
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(fixture.packageRoot, './workflows'),
            /escapes the package root/u,
        );
        rmSync(path.join(fixture.packageRoot, 'workflows', 'outside'), {
            recursive: true,
            force: true,
        });
        const contained = discoverWorkflowDefinitions(fixture.packageRoot, './workflows');
        assert.deepEqual(contained.map(({name}) => name), ['inside']);
    } finally {
        cleanupFixture(fixture);
    }
});

void test('workflow YAML accepts only explicit source DSL v3', () => {
    for (const versionLine of [
        '',
        'dslVersion: 1\n',
        'dslVersion: 2\n',
        'dslVersion: 4\n',
    ]) {
        const fixture = createFixture({
            'workflow.yaml': `${versionLine}name: rejected-source-version\n`,
        });
        try {
            assert.throws(
                () => discoverWorkflowDefinitions(fixture.packageRoot, '.'),
                /must declare dslVersion: 3; other source DSL versions are recovery-only/u,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }
});

void test('workflow YAML rejects visibility fields and requires a literal name', () => {
    for (const field of ['internal', 'public', 'visibility']) {
        const fixture = createFixture({
            'workflow.yaml': `dslVersion: 3\nname: rejected\n${field}: true\n`,
        });
        try {
            assert.throws(
                () => discoverWorkflowDefinitions(fixture.packageRoot, '.'),
                new RegExp(`forbidden field "${field}"`, 'u'),
            );
        } finally {
            cleanupFixture(fixture);
        }
    }

    const fixture = createFixture({
        'workflow.yaml': 'dslVersion: 3\nsteps: {}\n',
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(fixture.packageRoot, '.'),
            /non-empty literal name/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('workflow YAML rejects embedded secrets and concrete connection selectors', () => {
    for (const field of [
        'apiKey',
        'client_secret',
        'access-token',
        'connection',
        'connectionId',
        'providerCredentialRef',
        'secretRef',
        'subscriptionId',
        'token',
    ]) {
        const fixture = createFixture({
            'workflow.yaml': [
                'dslVersion: 3',
                'name: rejected',
                'steps:',
                '  unsafe:',
                '    value:',
                `      ${field}: literal-value`,
                'returns: ${steps.unsafe.output}',
                '',
            ].join('\n'),
        });
        try {
            assert.throws(
                () => discoverWorkflowDefinitions(fixture.packageRoot, '.'),
                new RegExp(`forbidden secret or connection selector field "${field}"`, 'u'),
            );
        } finally {
            cleanupFixture(fixture);
        }
    }

    const allowed = createFixture({
        'workflow.yaml': [
            'dslVersion: 3',
            'name: allowed',
            'steps:',
            '  safe:',
            '    value:',
            '      accountId: business-account',
            '      connectionStatus: ready',
            '      sessionRef: ${inputs.sessionRef}',
            'returns: ${steps.safe.output}',
            '',
        ].join('\n'),
    });
    try {
        assert.deepEqual(
            discoverWorkflowDefinitions(allowed.packageRoot, '.')
                .map(({name}) => name),
            ['allowed'],
        );
    } finally {
        cleanupFixture(allowed);
    }
});

void test('workflow discovery permits secret-like property names only inside inline schemas', () => {
    const fixture = createFixture({
        'workflow.yaml': [
            'dslVersion: 3',
            'name: inline-schema-property-names',
            'inputSchema:',
            '  type: object',
            '  properties:',
            '    password:',
            '      type: string',
            '  required:',
            '    - password',
            '  additionalProperties: false',
            'outputSchema: &resultSchema',
            '  type: object',
            '  properties:',
            '    accepted:',
            '      type: boolean',
            '  required:',
            '    - accepted',
            '  additionalProperties: false',
            'steps:',
            '  accept:',
            '    value:',
            '      accepted: true',
            '    outputSchema: *resultSchema',
            'returns: ${steps.accept.output}',
            '',
        ].join('\n'),
    });
    try {
        const [workflow] = discoverWorkflowDefinitions(fixture.packageRoot, '.');
        assert.ok(workflow);
        assert.equal(workflow.inlineContracts.length, 3);
        assert.match(
            String(workflow.definition.inputSchema),
            /^sprout:\/\/inline-contracts\/[a-f0-9]{64}$/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('workflow agent discovery accepts inline, file, and recursive directory sources', () => {
    const fixture = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ./agents',
            '  definitions:',
            '    - name: inline-classifier',
            '      identity:',
            '        description: Inline classifier.',
            '        task: Return a strict classification.',
            '      llm:',
            '        provider: openai',
            '        model: gpt-5.6-mini',
            '        parameters:',
            '          temperature: 0',
            '      runtime:',
            '        mode: direct',
            '      delegation:',
            '        delegable: false',
            '',
        ].join('\n'),
        'workflows/classify/agents/z/secondary.yml': workflowAgentYaml('secondary-agent'),
        'workflows/classify/agents/task-classifier.yaml': workflowAgentYaml('task-classifier'),
    });
    try {
        const [workflow] = discoverWorkflowDefinitions(
            fixture.packageRoot,
            './workflows',
        );
        assert.ok(workflow);
        assert.deepEqual(
            workflow.agents.map(({name}) => name),
            ['inline-classifier', 'secondary-agent', 'task-classifier'],
        );
        const inline = workflow.agents[0];
        assert.equal(inline?.sourceKind, 'inline');
        assert.equal(inline?.config.schemaVersion, 2);
        assert.deepEqual(inline?.config.delegation, {
            delegable: false,
            dedupePerParentRun: false,
        });
        assert.equal(inline?.config.llm, undefined);
        assert.deepEqual(inline?.llmSelection, {
            provider: 'openai',
            model: 'gpt-5.6-mini',
            parameters: {temperature: 0},
        });
        assert.match(workflow.agentsDigest, /^sha256:[a-f0-9]{64}$/u);
    } finally {
        cleanupFixture(fixture);
    }
});

void test('workflow agent discovery rejects unsafe, duplicate, and non-versionless sources', () => {
    const duplicate = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ./agents',
            '    - ./agents/task-classifier.yaml',
            '',
        ].join('\n'),
        'workflows/classify/agents/task-classifier.yaml': workflowAgentYaml('task-classifier'),
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(duplicate.packageRoot, './workflows'),
            /Duplicate physical agent file/u,
        );
    } finally {
        cleanupFixture(duplicate);
    }

    const duplicateName = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ./agents',
            '',
        ].join('\n'),
        'workflows/classify/agents/first.yaml': workflowAgentYaml('task-classifier'),
        'workflows/classify/agents/second.yml': workflowAgentYaml('task-classifier'),
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(duplicateName.packageRoot, './workflows'),
            /Duplicate workflow agent name "task-classifier"/u,
        );
    } finally {
        cleanupFixture(duplicateName);
    }

    for (const [agentPath, extraFiles, pattern] of [
        ['./missing', {}, /does not exist/u],
        ['./agents', {'workflows/classify/agents/readme.md': 'empty\n'}, /contains no matching files/u],
    ] as const) {
        const fixture = createFixture({
            'workflows/classify/workflow.yaml': [
                'dslVersion: 3',
                'name: classify-task',
                'agents:',
                '  include:',
                `    - ${agentPath}`,
                '',
            ].join('\n'),
            ...extraFiles,
        });
        try {
            assert.throws(
                () => discoverWorkflowDefinitions(fixture.packageRoot, './workflows'),
                pattern,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }

    for (const invalidAgent of [
        workflowAgentYaml('task-classifier', 'schemaVersion: 2'),
        workflowAgentYaml('task-classifier', 'connectionId: concrete-connection'),
    ]) {
        const fixture = createFixture({
            'workflows/classify/workflow.yaml': [
                'dslVersion: 3',
                'name: classify-task',
                'agents:',
                '  include:',
                '    - ./agent.yaml',
                '',
            ].join('\n'),
            'workflows/classify/agent.yaml': invalidAgent,
        });
        try {
            assert.throws(
                () => discoverWorkflowDefinitions(fixture.packageRoot, './workflows'),
                /invalid|forbidden secret or connection selector/u,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }

    const sibling = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ../shared-agent.yaml',
            '',
        ].join('\n'),
        'workflows/shared-agent.yaml': workflowAgentYaml('shared-agent'),
    });
    try {
        const discovered = discoverWorkflowDefinitions(sibling.packageRoot, './workflows');
        assert.deepEqual(
            discovered.flatMap(({agents}) => agents.map(({name}) => name)),
            ['shared-agent'],
            'a sibling agent file inside the package is reachable',
        );
    } finally {
        cleanupFixture(sibling);
    }

    const escaping = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ../../../outside-agent.yaml',
            '',
        ].join('\n'),
    });
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(escaping.packageRoot, './workflows'),
            /escapes the package root/u,
        );
    } finally {
        cleanupFixture(escaping);
    }

    const symlinkEscape = createFixture({
        'workflows/classify/workflow.yaml': [
            'dslVersion: 3',
            'name: classify-task',
            'agents:',
            '  include:',
            '    - ./agent.yaml',
            '',
        ].join('\n'),
    });
    const outsideAgent = path.join(symlinkEscape.baseDir, 'outside-agent.yaml');
    writeFileSync(outsideAgent, workflowAgentYaml('outside-agent'), 'utf8');
    symlinkSync(
        outsideAgent,
        path.join(symlinkEscape.packageRoot, 'workflows', 'classify', 'agent.yaml'),
    );
    try {
        assert.throws(
            () => discoverWorkflowDefinitions(symlinkEscape.packageRoot, './workflows'),
            /escapes the package root/u,
        );
    } finally {
        cleanupFixture(symlinkEscape);
    }
});

void test('workflow agent source order does not change the normalized package snapshot', () => {
    const first = createFixture({
        'workflows/classify/workflow.yaml': workflowWithAgentSources([
            './agents/task-classifier.yaml',
            './agents/secondary.yaml',
        ]),
        'workflows/classify/agents/task-classifier.yaml': workflowAgentYaml('task-classifier'),
        'workflows/classify/agents/secondary.yaml': workflowAgentYaml('secondary-agent'),
    });
    const second = createFixture({
        'workflows/classify/workflow.yaml': workflowWithAgentSources([
            './agents/secondary.yaml',
            './agents/task-classifier.yaml',
        ]),
        'workflows/classify/agents/task-classifier.yaml': workflowAgentYaml('task-classifier'),
        'workflows/classify/agents/secondary.yaml': workflowAgentYaml('secondary-agent'),
    });
    try {
        const packageManifest = manifest({workflows: './workflows'});
        const firstPackage = discoverWorkflowPackage(first.packageRoot, packageManifest);
        const secondPackage = discoverWorkflowPackage(second.packageRoot, packageManifest);
        assert.notEqual(firstPackage.inventorySha256, secondPackage.inventorySha256);
        assert.equal(
            firstPackage.normalizedInventorySha256,
            secondPackage.normalizedInventorySha256,
        );
        assert.equal(firstPackage.snapshotSha256, secondPackage.snapshotSha256);
        assert.equal(
            firstPackage.workflows[0]?.definitionSha256,
            secondPackage.workflows[0]?.definitionSha256,
        );
    } finally {
        cleanupFixture(first);
        cleanupFixture(second);
    }
});

void test('package inventory rejects executable code anywhere in the package', () => {
    for (const executablePath of ['helpers/run.js', 'helpers/types.d.ts', 'plugin.mts']) {
        const fixture = createFixture({
            'workflows/one/workflow.yaml': 'dslVersion: 3\nname: one\n',
            [executablePath]: 'export {};\n',
        });
        try {
            assert.throws(
                () => discoverWorkflowPackage(fixture.packageRoot, manifest({
                    workflows: './workflows',
                })),
                /Executable code is forbidden/u,
            );
        } finally {
            cleanupFixture(fixture);
        }
    }

    const executablePermission = createFixture({
        'workflows/one/workflow.yaml': 'dslVersion: 3\nname: one\n',
        'helpers/tool': 'not executable source\n',
    });
    try {
        chmodSync(path.join(executablePermission.packageRoot, 'helpers/tool'), 0o755);
        assert.throws(
            () => discoverWorkflowPackage(executablePermission.packageRoot, manifest({
                workflows: './workflows',
            })),
            /Executable file permissions are forbidden/u,
        );
    } finally {
        cleanupFixture(executablePermission);
    }
});

void test('package inventory ignores transient dist-build staging directories', () => {
    const fixture = createFixture({
        'workflows/one/workflow.yaml': 'dslVersion: 3\nname: one\n',
        'dist-build-AbCdEf/contracts/review-contracts.d.ts': 'export {};\n',
        'dist-build-ZyXwVu/index.js': 'module.exports = {};\n',
    });
    try {
        const discovered = discoverWorkflowPackage(fixture.packageRoot, manifest({
            workflows: './workflows',
        }));
        assert.deepEqual(
            discovered.inventory.map(({relativePath}) => relativePath),
            ['workflows/one/workflow.yaml'],
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('package content digest covers immutable auxiliary files and enforces inventory bounds', () => {
    const fixture = createFixture({
        'workflows/one/workflow.yaml': 'dslVersion: 3\nname: one\n',
        'prompts/review.md': 'first prompt\n',
    });
    try {
        const packageManifest = manifest({workflows: './workflows'});
        const before = discoverWorkflowPackage(fixture.packageRoot, packageManifest);
        writeFileSync(
            path.join(fixture.packageRoot, 'prompts/review.md'),
            'second prompt\n',
            'utf8',
        );
        const after = discoverWorkflowPackage(fixture.packageRoot, packageManifest);
        assert.notEqual(before.inventorySha256, after.inventorySha256);
        assert.notEqual(before.snapshotSha256, after.snapshotSha256);

        assert.throws(
            () => discoverWorkflowPackage(
                fixture.packageRoot,
                packageManifest,
                {limits: {maxFiles: 1}},
            ),
            /exceeds maxFiles/u,
        );
        assert.throws(
            () => discoverWorkflowPackage(
                fixture.packageRoot,
                packageManifest,
                {limits: {maxPackageBytes: 1}},
            ),
            /exceeds maxPackageBytes/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});
