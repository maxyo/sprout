import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    writeFileSync,
} from 'node:fs';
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
const SDK_ROOT = path.join(PACKAGE_ROOT, 'sdk');
const BUILD_SDK_SCRIPT = path.join(
    PROJECT_ROOT,
    'scripts/package-modules/build-sdk-package.mjs',
);
const BUILD_PACKAGE_SCRIPT = path.join(
    PROJECT_ROOT,
    'scripts/package-modules/build-nest-package.mjs',
);
const ENTITIES_LOCK_PATH = path.join(PACKAGE_ROOT, 'entities.lock.json');
const CACHE_VERSION = 1;
const CACHE_PATH = path.join(
    PROJECT_ROOT,
    'node_modules/.cache/sprout/dev-package-build.json',
);
const BUILD_INPUTS = [
    path.join(PROJECT_ROOT, 'package.json'),
    path.join(PROJECT_ROOT, 'package-lock.json'),
    path.join(PROJECT_ROOT, 'tsconfig.json'),
    path.join(PROJECT_ROOT, 'scripts/package-modules'),
    path.join(PROJECT_ROOT, 'node_modules/typescript/package.json'),
    path.join(PROJECT_ROOT, 'node_modules/esbuild-wasm/package.json'),
];

function compareText(left, right) {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function updateHash(hash, value) {
    const bytes = typeof value === 'string' ? Buffer.from(value) : value;
    hash.update(String(bytes.byteLength));
    hash.update(':');
    hash.update(bytes);
}

function parseArguments(argv) {
    let force = false;
    for (const argument of argv) {
        if (argument === '--force') {
            force = true;
            continue;
        }
        throw new Error(`Unsupported incremental package build argument: ${argument}`);
    }
    return {force};
}

function readJson(filePath) {
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

function run(command, args) {
    const result = spawnSync(command, args, {
        cwd: PROJECT_ROOT,
        env: process.env,
        shell: false,
        stdio: 'inherit',
    });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(' ')} failed with status ${result.status}`,
        );
    }
}

function collectFileRecords(targets) {
    const records = [];
    const visit = (target) => {
        const absolutePath = path.resolve(target);
        if (!existsSync(absolutePath)) {
            records.push({
                absolutePath,
                relativePath: path.relative(PROJECT_ROOT, absolutePath),
                missing: true,
            });
            return;
        }
        const stats = lstatSync(absolutePath);
        if (stats.isSymbolicLink()) {
            throw new Error(`Incremental build input cannot be a symlink: ${absolutePath}`);
        }
        if (stats.isDirectory()) {
            for (const entry of readdirSync(absolutePath, {withFileTypes: true})
                .sort((left, right) => compareText(left.name, right.name))) {
                visit(path.join(absolutePath, entry.name));
            }
            return;
        }
        if (!stats.isFile()) {
            throw new Error(
                `Incremental build input must be a regular file: ${absolutePath}`,
            );
        }
        records.push({
            absolutePath,
            relativePath: path.relative(PROJECT_ROOT, absolutePath),
            missing: false,
        });
    };
    for (const target of targets) visit(target);
    return records.sort((left, right) =>
        compareText(left.relativePath, right.relativePath)
    );
}

function inspectInputs(targets) {
    const hash = createHash('sha256');
    for (const record of collectFileRecords(targets)) {
        updateHash(hash, record.relativePath);
        if (record.missing) {
            updateHash(hash, 'missing');
        } else {
            updateHash(hash, 'file');
            updateHash(hash, readFileSync(record.absolutePath));
        }
    }
    return {digest: `sha256:${hash.digest('hex')}`};
}

export function inspectOutput(directory, requiredPaths) {
    if (!existsSync(directory) || lstatSync(directory).isSymbolicLink()) {
        return null;
    }
    for (const requiredPath of requiredPaths) {
        if (!existsSync(requiredPath)) return null;
        const stats = lstatSync(requiredPath);
        if (!stats.isFile() || stats.isSymbolicLink()) return null;
    }
    let records;
    try {
        records = collectFileRecords([directory]);
    } catch {
        return null;
    }
    if (records.length === 0 || records.some(({missing}) => missing)) return null;
    const hash = createHash('sha256');
    for (const record of records) {
        updateHash(hash, path.relative(directory, record.absolutePath));
        updateHash(hash, readFileSync(record.absolutePath));
    }
    return {digest: `sha256:${hash.digest('hex')}`};
}

export function combineBuildSignature(
    inputDigest,
    dependencyOutputs = {},
    buildContextDigest = '',
) {
    const hash = createHash('sha256');
    updateHash(hash, inputDigest);
    updateHash(hash, buildContextDigest);
    for (const [name, digest] of Object.entries(dependencyOutputs)
        .sort(([left], [right]) => compareText(left, right))) {
        updateHash(hash, name);
        updateHash(hash, digest);
    }
    return `sha256:${hash.digest('hex')}`;
}

export function combinePackageArtifactDigest(outputDigest, packageJsonDigest) {
    const hash = createHash('sha256');
    updateHash(hash, 'package-artifact-v1');
    updateHash(hash, outputDigest);
    updateHash(hash, packageJsonDigest);
    return `sha256:${hash.digest('hex')}`;
}

export function decideIncrementalBuild(input) {
    if (input.force || input.outputDigest === null) return 'build';
    if (
        input.previous !== undefined
        && input.previous.signature === input.signature
        && input.previous.outputDigest === input.outputDigest
    ) {
        return 'reuse';
    }
    return 'build';
}

export function collectPublishedOutputPaths(packageRoot, packageJson) {
    const targets = new Set();
    const visit = (value) => {
        if (typeof value === 'string') {
            if (value.startsWith('./dist/')) targets.add(value.slice('./'.length));
            return;
        }
        if (value === null || typeof value !== 'object') return;
        for (const child of Object.values(value)) visit(child);
    };
    visit(packageJson.main);
    visit(packageJson.types);
    visit(packageJson.exports);
    return [...targets]
        .sort()
        .map((relativePath) => path.join(packageRoot, relativePath));
}

function discoverPackages() {
    return readdirSync(PACKAGE_ROOT, {withFileTypes: true})
        .filter((entry) => entry.isDirectory() && entry.name !== 'sdk')
        .map((entry) => {
            const packageRoot = path.join(PACKAGE_ROOT, entry.name);
            const packageJsonPath = path.join(packageRoot, 'package.json');
            if (!existsSync(packageJsonPath)) return null;
            const packageJson = readJson(packageJsonPath);
            if (
                typeof packageJson.name !== 'string'
                || !packageJson.name.startsWith('@sprout/')
            ) {
                throw new Error(`${packageJsonPath} must define an @sprout/* name`);
            }
            if (
                packageJson.dependencies !== undefined
                && (
                    packageJson.dependencies === null
                    || typeof packageJson.dependencies !== 'object'
                    || Array.isArray(packageJson.dependencies)
                )
            ) {
                throw new Error(`${packageJsonPath} dependencies must be an object`);
            }
            return {
                name: packageJson.name,
                dependencies: packageJson.dependencies ?? {},
                packageJson,
                packageJsonPath,
                packageRoot,
            };
        })
        .filter((entry) => entry !== null);
}

function sortPackages(packages) {
    const byName = new Map(packages.map((entry) => [entry.name, entry]));
    if (byName.size !== packages.length) {
        throw new Error('Duplicate workflow package name in packages workspace');
    }
    const remaining = new Map(packages.map((entry) => [
        entry.name,
        new Set(Object.keys(entry.dependencies).filter((name) => byName.has(name))),
    ]));
    const ordered = [];
    while (ordered.length < packages.length) {
        const ready = packages
            .filter((entry) =>
                !ordered.includes(entry)
                && remaining.get(entry.name)?.size === 0
            )
            .sort((left, right) => compareText(left.name, right.name));
        if (ready.length === 0) {
            const blocked = packages
                .filter((entry) => !ordered.includes(entry))
                .map(({name}) => name)
                .sort();
            throw new Error(`Sprout package dependency cycle: ${blocked.join(', ')}`);
        }
        for (const entry of ready) {
            ordered.push(entry);
            for (const dependencies of remaining.values()) {
                dependencies.delete(entry.name);
            }
        }
    }
    return {byName, ordered};
}

function readState() {
    if (!existsSync(CACHE_PATH)) return null;
    try {
        const value = readJson(CACHE_PATH);
        if (
            value?.version !== CACHE_VERSION
            || value.components === null
            || typeof value.components !== 'object'
            || Array.isArray(value.components)
        ) {
            return null;
        }
        for (const component of Object.values(value.components)) {
            if (
                component === null
                || typeof component !== 'object'
                || Array.isArray(component)
                || typeof component.signature !== 'string'
                || typeof component.outputDigest !== 'string'
            ) {
                return null;
            }
        }
        return value;
    } catch {
        return null;
    }
}

function writeState(state) {
    const cacheDirectory = path.dirname(CACHE_PATH);
    mkdirSync(cacheDirectory, {recursive: true});
    const temporaryPath = `${CACHE_PATH}.tmp-${process.pid}`;
    writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(temporaryPath, CACHE_PATH);
}

function packageInputs(packageDefinition) {
    return inspectInputs([
        path.join(packageDefinition.packageRoot, 'src'),
        packageDefinition.packageJsonPath,
        path.join(packageDefinition.packageRoot, 'tsconfig.build.json'),
    ]);
}

function inspectBuildContext() {
    const files = inspectInputs(BUILD_INPUTS);
    const hash = createHash('sha256');
    updateHash(hash, files.digest);
    updateHash(hash, process.version);
    updateHash(hash, process.platform);
    updateHash(hash, process.arch);
    return {digest: `sha256:${hash.digest('hex')}`};
}

function ensureComponent(input) {
    const before = inspectOutput(input.outputDirectory, input.requiredOutputPaths);
    const action = decideIncrementalBuild({
        force: input.force,
        signature: input.signature,
        outputDigest: before?.digest ?? null,
        previous: input.previous,
    });
    if (action === 'build') input.build();
    const after = action === 'build'
        ? inspectOutput(input.outputDirectory, input.requiredOutputPaths)
        : before;
    if (after === null) {
        throw new Error(`${input.name} incremental build produced incomplete output`);
    }
    return {
        action,
        output: after,
        state: {
            signature: input.signature,
            outputDigest: after.digest,
        },
    };
}

async function runIncrementalBuild(force) {
    const previousState = readState();
    const components = {};
    const actions = [];
    const buildContext = inspectBuildContext();

    const sdkPackageJsonPath = path.join(SDK_ROOT, 'package.json');
    const sdkPackageJson = readJson(sdkPackageJsonPath);
    const sdkInputs = inspectInputs([
        path.join(SDK_ROOT, 'src'),
        sdkPackageJsonPath,
        path.join(SDK_ROOT, 'tsconfig.json'),
    ]);
    const sdkSignature = combineBuildSignature(
        sdkInputs.digest,
        {},
        buildContext.digest,
    );
    const sdk = ensureComponent({
        name: SDK_PACKAGE_NAME,
        force,
        signature: sdkSignature,
        outputDirectory: path.join(SDK_ROOT, 'dist'),
        requiredOutputPaths: collectPublishedOutputPaths(SDK_ROOT, sdkPackageJson),
        previous: previousState?.components?.[SDK_PACKAGE_NAME],
        build: () => run(process.execPath, [BUILD_SDK_SCRIPT]),
    });
    components[SDK_PACKAGE_NAME] = sdk.state;
    actions.push({name: SDK_PACKAGE_NAME, action: sdk.action});

    const packages = discoverPackages();
    const {byName, ordered} = sortPackages(packages);
    const sdkArtifactDigest = combinePackageArtifactDigest(
        sdk.output.digest,
        inspectInputs([sdkPackageJsonPath]).digest,
    );
    const builtArtifacts = new Map([[
        SDK_PACKAGE_NAME,
        sdkArtifactDigest,
    ]]);
    for (const packageDefinition of ordered) {
        const localDependencies = Object.keys(packageDefinition.dependencies)
            .filter((name) => byName.has(name))
            .sort();
        const dependencyOutputs = Object.fromEntries([
            [SDK_PACKAGE_NAME, sdkArtifactDigest],
            ...localDependencies.map((name) => {
                const artifact = builtArtifacts.get(name);
                if (artifact === undefined) {
                    throw new Error(`Missing incremental dependency artifact for ${name}`);
                }
                return [name, artifact];
            }),
        ]);
        const ownInputs = packageInputs(packageDefinition);
        const signature = combineBuildSignature(
            ownInputs.digest,
            dependencyOutputs,
            buildContext.digest,
        );
        const result = ensureComponent({
            name: packageDefinition.name,
            force,
            signature,
            outputDirectory: path.join(packageDefinition.packageRoot, 'dist'),
            requiredOutputPaths: collectPublishedOutputPaths(
                packageDefinition.packageRoot,
                packageDefinition.packageJson,
            ),
            previous: previousState?.components?.[packageDefinition.name],
            build: () => run(process.execPath, [
                BUILD_PACKAGE_SCRIPT,
                '--package',
                packageDefinition.packageRoot,
            ]),
        });
        components[packageDefinition.name] = result.state;
        builtArtifacts.set(
            packageDefinition.name,
            combinePackageArtifactDigest(
                result.output.digest,
                inspectInputs([packageDefinition.packageJsonPath]).digest,
            ),
        );
        actions.push({name: packageDefinition.name, action: result.action});
    }

    enforceEntitiesLock();
    const entitiesLockDigest = inspectInputs([ENTITIES_LOCK_PATH]).digest;
    writeState({
        version: CACHE_VERSION,
        components,
        entitiesLockDigest,
    });

    const built = actions.filter(({action}) => action === 'build').map(({name}) => name);
    if (built.length > 0) {
        process.stdout.write(`[packages:dev] built ${built.join(', ')}\n`);
    }
    process.stdout.write(
        `[packages:dev] ready: ${actions.length - built.length} reused`
        + `${built.length > 0 ? `, ${built.length} built` : ''}\n`,
    );
}

async function main() {
    const {force} = parseArguments(process.argv.slice(2));
    await withPackageBuildLock(() => runIncrementalBuild(force));
}

if (
    process.argv[1] !== undefined
    && import.meta.url === pathToFileURL(process.argv[1]).href
) {
    await main();
}
