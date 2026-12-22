import {spawnSync} from 'node:child_process';
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {enforceEntitiesLock} from './entities-lock.mjs';
import {withPackageBuildLock} from './package-build-lock.mjs';

const PROJECT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
);
const PACKAGE_ROOT = path.join(PROJECT_ROOT, 'packages');
const SDK_PACKAGE_NAME = '@sprout/sdk';
const PACKAGE_BUILD_SCRIPT = path.join(
    PROJECT_ROOT,
    'scripts/package-modules/build-nest-package.mjs',
);

function parseArguments() {
    const args = process.argv.slice(2);
    let check = false;
    let prepareRuntime = null;

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--check') {
            check = true;
            continue;
        }
        if (argument === '--prepare-runtime') {
            const value = args[index + 1];
            if (value === undefined) {
                throw new Error('--prepare-runtime requires a node_modules path');
            }
            prepareRuntime = path.resolve(PROJECT_ROOT, value);
            index += 1;
            continue;
        }
        throw new Error(`Unsupported package build argument: ${argument}`);
    }
    if (check && prepareRuntime !== null) {
        throw new Error('--check and --prepare-runtime cannot be combined');
    }
    return {check, prepareRuntime};
}

function readJson(filePath) {
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

function discoverPackages() {
    const packages = readdirSync(PACKAGE_ROOT, {withFileTypes: true})
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
            const packagePath = path.join(PACKAGE_ROOT, entry.name);
            const packageJsonPath = path.join(packagePath, 'package.json');
            if (!existsSync(packageJsonPath)) {
                return null;
            }
            if (existsSync(path.join(packagePath, 'manifest.json'))) {
                throw new Error(
                    `${packagePath} must not contain legacy manifest.json`,
                );
            }
            const packageJson = readJson(packageJsonPath);
            if (packageJson.name === SDK_PACKAGE_NAME) {
                return null;
            }
            if (
                typeof packageJson.name !== 'string'
                || !packageJson.name.startsWith('@sprout/')
                || typeof packageJson.version !== 'string'
            ) {
                throw new Error(
                    `${packageJsonPath} must define an @sprout/* name and version`,
                );
            }
            return {
                dependencies:
                    packageJson.dependencies !== null
                    && typeof packageJson.dependencies === 'object'
                        ? packageJson.dependencies
                        : {},
                name: packageJson.name,
                packageJson,
                packagePath,
                version: packageJson.version,
            };
        })
        .filter((entry) => entry !== null);
    if (packages.length === 0) {
        throw new Error(`No npm packages found below ${PACKAGE_ROOT}`);
    }
    return packages;
}

function sortPackages(packages) {
    const byName = new Map(packages.map((entry) => [entry.name, entry]));
    if (byName.size !== packages.length) {
        throw new Error('Duplicate workflow package name in packages workspace');
    }
    const remainingDependencies = new Map(
        packages.map((entry) => [
            entry.name,
            new Set(
                Object.keys(entry.dependencies).filter((name) => byName.has(name)),
            ),
        ]),
    );
    const ordered = [];
    while (ordered.length < packages.length) {
        const ready = packages
            .filter(
                (entry) =>
                    !ordered.includes(entry)
                    && remainingDependencies.get(entry.name)?.size === 0,
            )
            .sort((left, right) => left.name.localeCompare(right.name));
        if (ready.length === 0) {
            const blocked = packages
                .filter((entry) => !ordered.includes(entry))
                .map((entry) => entry.name);
            throw new Error(
                `Sprout package dependency cycle: ${blocked.join(', ')}`,
            );
        }
        for (const entry of ready) {
            ordered.push(entry);
            for (const dependencies of remainingDependencies.values()) {
                dependencies.delete(entry.name);
            }
        }
    }
    return ordered;
}

function run(command, args, cwd = PROJECT_ROOT, capture = false) {
    const result = spawnSync(command, args, {
        cwd,
        encoding: capture ? 'utf8' : undefined,
        env: {
            ...process.env,
            npm_config_cache:
                process.env.SPROUT_PACKAGE_NPM_CACHE
                ?? path.join(os.tmpdir(), 'sprout-npm-cache'),
        },
        shell: false,
        stdio: capture ? 'pipe' : 'inherit',
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        const stderr = capture ? result.stderr : '';
        throw new Error(
            `${command} ${args.join(' ')} failed with status ${result.status}${stderr ? `\n${stderr}` : ''}`,
        );
    }
    return capture ? result.stdout : '';
}

function runBuilder(packageDefinition, operation) {
    const args = [
        PACKAGE_BUILD_SCRIPT,
        '--package',
        packageDefinition.packagePath,
    ];
    if (operation !== 'build') {
        args.push(operation);
    }
    run(process.execPath, args);
}

function buildPackages(packages) {
    for (const packageDefinition of packages) {
        runBuilder(packageDefinition, 'build');
    }
}

function validatePackages(packages) {
    for (const packageDefinition of packages) {
        runBuilder(packageDefinition, '--check');
        runBuilder(packageDefinition, '--pack-dry-run');
    }
}

function readPackResult(stdout, packageDefinition) {
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed) || parsed.length !== 1) {
        throw new Error(
            `${packageDefinition.name} npm pack returned an unexpected result`,
        );
    }
    return parsed[0];
}

function packageInstallPath(nodeModulesPath, packageName) {
    const segments = packageName.split('/');
    if (
        segments.length !== 2
        || segments[0] !== '@sprout'
        || segments[1] === ''
    ) {
        throw new Error(`Invalid Sprout package name: ${packageName}`);
    }
    return path.join(nodeModulesPath, ...segments);
}

function copyPackageLocalNodeModules(packageDefinition, installPath) {
    const sourceNodeModulesPath = path.join(
        packageDefinition.packagePath,
        'node_modules',
    );
    if (!existsSync(sourceNodeModulesPath)) return;
    if (lstatSync(sourceNodeModulesPath).isSymbolicLink()) {
        throw new Error(
            `${packageDefinition.name} local node_modules must not be a symlink`,
        );
    }

    const targetNodeModulesPath = path.join(installPath, 'node_modules');
    mkdirSync(targetNodeModulesPath, {recursive: true});
    for (const entry of readdirSync(sourceNodeModulesPath, {withFileTypes: true})) {
        const sourcePath = path.join(sourceNodeModulesPath, entry.name);
        const targetPath = path.join(targetNodeModulesPath, entry.name);
        const stat = lstatSync(sourcePath);
        if (stat.isSymbolicLink()) {
            throw new Error(
                `${packageDefinition.name} runtime dependency "${entry.name}" must not be a symlink`,
            );
        }
        rmSync(targetPath, {force: true, recursive: true});
        cpSync(sourcePath, targetPath, {recursive: true});
    }
}

function prepareRuntime(packages, nodeModulesPath) {
    const projectRelative = path.relative(PROJECT_ROOT, nodeModulesPath);
    const temporaryRelative = path.relative(os.tmpdir(), nodeModulesPath);
    const isBelowProject =
        projectRelative !== ''
        && !projectRelative.startsWith('..')
        && !path.isAbsolute(projectRelative);
    const isBelowTemporaryDirectory =
        temporaryRelative !== ''
        && !temporaryRelative.startsWith('..')
        && !path.isAbsolute(temporaryRelative);
    if (
        (!isBelowProject && !isBelowTemporaryDirectory)
        || path.basename(nodeModulesPath) !== 'node_modules'
    ) {
        throw new Error(
            'Runtime package target must be an explicit node_modules directory '
            + `below ${PROJECT_ROOT} or ${os.tmpdir()}`,
        );
    }
    if (!existsSync(nodeModulesPath)) {
        throw new Error(`Missing runtime node_modules: ${nodeModulesPath}`);
    }

    const temporaryDirectory = mkdtempSync(
        path.join(os.tmpdir(), 'sprout-package-tarballs-'),
    );
    try {
        const tarballs = packages.map((packageDefinition) => {
            const stdout = run(
                'npm',
                [
                    'pack',
                    '--ignore-scripts',
                    '--json',
                    '--pack-destination',
                    temporaryDirectory,
                ],
                packageDefinition.packagePath,
                true,
            );
            const result = readPackResult(stdout, packageDefinition);
            const files = Array.isArray(result.files)
                ? result.files.map((entry) => entry.path)
                : [];
            const mainPath = packageDefinition.packageJson.main?.replace(
                /^\.\//u,
                '',
            );
            if (
                typeof mainPath !== 'string'
                || !files.includes('package.json')
                || !files.includes(mainPath)
                || files.some(
                    (filePath) =>
                        path.posix.basename(filePath) === 'manifest.json',
                )
            ) {
                throw new Error(
                    `${packageDefinition.name} produced an invalid runtime tarball`,
                );
            }
            return {
                packageDefinition,
                tarballPath: path.join(temporaryDirectory, result.filename),
            };
        });

        for (const {packageDefinition, tarballPath} of tarballs) {
            const installPath = packageInstallPath(
                nodeModulesPath,
                packageDefinition.name,
            );
            rmSync(installPath, {force: true, recursive: true});
            mkdirSync(installPath, {recursive: true});
            run(
                'tar',
                [
                    '-xzf',
                    tarballPath,
                    '--strip-components=1',
                    '-C',
                    installPath,
                ],
            );
            copyPackageLocalNodeModules(packageDefinition, installPath);
            if (lstatSync(installPath).isSymbolicLink()) {
                throw new Error(
                    `${packageDefinition.name} remained a workspace symlink`,
                );
            }
            const installedPackageJson = readJson(
                path.join(installPath, 'package.json'),
            );
            if (
                installedPackageJson.name !== packageDefinition.name
                || installedPackageJson.version !== packageDefinition.version
            ) {
                throw new Error(
                    `${packageDefinition.name} runtime artifact identity mismatch`,
                );
            }
        }
    } finally {
        rmSync(temporaryDirectory, {force: true, recursive: true});
    }
}

function smokePackedArtifacts(packages) {
    const temporaryRoot = mkdtempSync(
        path.join(os.tmpdir(), 'sprout-package-smoke-'),
    );
    try {
        const nodeModulesPath = path.join(temporaryRoot, 'node_modules');
        mkdirSync(nodeModulesPath, {recursive: true});
        prepareRuntime(packages, nodeModulesPath);
        const installedPackages = packages.map((packageDefinition) => ({
            expectedName: packageDefinition.name,
            expectedVersion: packageDefinition.version,
            packagePath: packageInstallPath(
                nodeModulesPath,
                packageDefinition.name,
            ),
        }));
        const smokeScript = [
            "const assert = require('node:assert/strict');",
            "const {readSproutNestPackage} = require('@sprout/sdk/package');",
            'const packages = JSON.parse(process.env.SPROUT_PACKED_PACKAGE_SMOKE);',
            'for (const entry of packages) {',
            '  const loaded = require(entry.packagePath);',
            "  assert.deepEqual(Object.keys(loaded).sort(), ['SproutPackageModule']);",
            '  const definition = readSproutNestPackage(loaded.SproutPackageModule);',
            '  assert.ok(definition, `${entry.expectedName} has no Sprout metadata`);',
            '  assert.equal(definition.metadata.name, entry.expectedName);',
            '  assert.equal(definition.metadata.version, entry.expectedVersion);',
            '}',
        ].join('\n');
        const result = spawnSync(process.execPath, ['-e', smokeScript], {
            cwd: temporaryRoot,
            encoding: 'utf8',
            env: {
                ...process.env,
                NODE_PATH: [
                    nodeModulesPath,
                    path.join(PROJECT_ROOT, 'node_modules'),
                ].join(path.delimiter),
                SPROUT_PACKED_PACKAGE_SMOKE:
                    JSON.stringify(installedPackages),
            },
            shell: false,
            stdio: 'pipe',
        });
        if (result.error !== undefined) {
            throw result.error;
        }
        if (result.status !== 0) {
            throw new Error(
                `Packed package import smoke failed with status ${result.status}`
                + `${result.stdout ? `\n${result.stdout}` : ''}`
                + `${result.stderr ? `\n${result.stderr}` : ''}`,
            );
        }
    } finally {
        rmSync(temporaryRoot, {force: true, recursive: true});
    }
}

async function main() {
    const {check, prepareRuntime: runtimeTarget} = parseArguments();
    const packages = sortPackages(discoverPackages());

    if (runtimeTarget !== null) {
        prepareRuntime(packages, runtimeTarget);
    } else {
        buildPackages(packages);
        // A memory kind that ever held a row cannot be dropped, so a declaration
        // that silently disappears is a boot failure rather than dead code. The
        // manifest is what survives a restart; see entities-lock.mjs.
        const lock = enforceEntitiesLock({check});
        if (lock.added.length > 0) {
            process.stdout.write(
                `Recorded ${lock.added.length} new entity/relation declaration(s) `
                + 'in packages/entities.lock.json\n',
            );
        }
        if (check) {
            validatePackages(packages);
            smokePackedArtifacts(packages);
        }
    }
}

if (
    process.argv[1] !== undefined
    && import.meta.url === pathToFileURL(process.argv[1]).href
) {
    await withPackageBuildLock(main);
}
