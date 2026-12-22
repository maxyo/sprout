import {spawnSync} from 'node:child_process';
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    unlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build as bundle, stop as stopBundler} from 'esbuild-wasm';

import {withPackageBuildLock} from './package-build-lock.mjs';

const PROJECT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
);
const PACKAGE_ROOT = path.join(PROJECT_ROOT, 'packages');
const SOURCE_MAIN = 'src/main.ts';
const SOURCE_CONTRACTS = 'src/contracts/index.ts';
const PUBLISHED_MAIN = './dist/main.cjs';
const PUBLISHED_MAIN_TYPES = './dist/main.d.ts';
const PUBLISHED_CONTRACTS = './dist/contracts/index.cjs';
const PUBLISHED_CONTRACT_TYPES = './dist/contracts/index.d.ts';
const EXTERNAL_IMPORTS = [
    '@nestjs/*',
    '@sprout/sdk',
    '@sprout/sdk/*',
    'reflect-metadata',
    'rxjs',
    'rxjs/*',
];

function parseArguments() {
    const args = process.argv.slice(2);
    let packagePath = process.cwd();
    let operation = 'build';

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--package') {
            const value = args[index + 1];
            if (value === undefined) {
                throw new Error('--package requires a path');
            }
            packagePath = path.resolve(process.cwd(), value);
            index += 1;
            continue;
        }
        if (argument === '--clean') {
            operation = 'clean';
            continue;
        }
        if (argument === '--check') {
            operation = 'check';
            continue;
        }
        if (argument === '--pack-dry-run') {
            operation = 'pack-dry-run';
            continue;
        }
        throw new Error(`Unsupported package build argument: ${argument}`);
    }

    return {
        operation,
        packagePath: path.resolve(packagePath),
    };
}

function readJson(filePath) {
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

function requireString(value, field, packagePath) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${packagePath}/package.json must define ${field}`);
    }
    return value;
}

function resolvePackage(packagePath) {
    const relative = path.relative(PACKAGE_ROOT, packagePath);
    if (
        relative === ''
        || relative.startsWith('..')
        || path.isAbsolute(relative)
        || relative.includes(path.sep)
    ) {
        throw new Error(
            `Package path must be a direct child of ${PACKAGE_ROOT}: ${packagePath}`,
        );
    }

    const packageJsonPath = path.join(packagePath, 'package.json');
    const tsconfigPath = path.join(packagePath, 'tsconfig.build.json');
    if (!existsSync(packageJsonPath)) {
        throw new Error(`Missing package.json: ${packageJsonPath}`);
    }
    if (!existsSync(tsconfigPath)) {
        throw new Error(`Missing tsconfig.build.json: ${tsconfigPath}`);
    }
    if (existsSync(path.join(packagePath, 'manifest.json'))) {
        throw new Error(
            `${packagePath} must declare Sprout metadata through its Nest module, not manifest.json`,
        );
    }

    const packageJson = readJson(packageJsonPath);
    const tsconfig = readJson(tsconfigPath);
    const name = requireString(packageJson.name, 'name', packagePath);
    const main = requireString(packageJson.main, 'main', packagePath);
    const types = requireString(packageJson.types, 'types', packagePath);
    if (!name.startsWith('@sprout/')) {
        throw new Error(`${packagePath} must use the @sprout/* package scope`);
    }
    if (
        tsconfig === null
        || typeof tsconfig !== 'object'
        || Array.isArray(tsconfig)
        || tsconfig.compilerOptions === null
        || typeof tsconfig.compilerOptions !== 'object'
        || Array.isArray(tsconfig.compilerOptions)
        || tsconfig.compilerOptions.rootDir !== 'src'
    ) {
        throw new Error(
            `${name} tsconfig.build.json compilerOptions.rootDir must be src`,
        );
    }
    if (main !== PUBLISHED_MAIN) {
        throw new Error(
            `${name} main must be the root package entrypoint ${PUBLISHED_MAIN}`,
        );
    }
    if (types !== PUBLISHED_MAIN_TYPES) {
        throw new Error(
            `${name} types must be the root package declaration ${PUBLISHED_MAIN_TYPES}`,
        );
    }
    assertConditionalExport(packageJson.exports, '.', name, {
        types: PUBLISHED_MAIN_TYPES,
        require: PUBLISHED_MAIN,
        default: PUBLISHED_MAIN,
    });
    assertConditionalExport(packageJson.exports, './contracts', name, {
        types: PUBLISHED_CONTRACT_TYPES,
        require: PUBLISHED_CONTRACTS,
        default: PUBLISHED_CONTRACTS,
    });

    const sourceEntry = requireSourceFile(packagePath, SOURCE_MAIN, name);
    const sourceContractsEntry = requireSourceFile(
        packagePath,
        SOURCE_CONTRACTS,
        name,
    );

    return {
        name,
        main,
        packageJson,
        packageJsonPath,
        packagePath,
        sourceContractsEntry,
        sourceEntry,
        tsconfigPath,
        types,
    };
}

function requireSourceFile(packagePath, relativePath, packageName) {
    const sourcePath = path.join(packagePath, relativePath);
    if (!existsSync(sourcePath)) {
        throw new Error(`${packageName} source entry does not exist: ${sourcePath}`);
    }
    const stats = lstatSync(sourcePath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error(
            `${packageName} source entry must be a regular file: ${sourcePath}`,
        );
    }
    return sourcePath;
}

function assertConditionalExport(exports, subpath, packageName, expected) {
    const definition = exports?.[subpath];
    if (
        definition === null
        || typeof definition !== 'object'
        || Array.isArray(definition)
    ) {
        throw new Error(
            `${packageName} must define a conditional ${subpath} export`,
        );
    }
    for (const [condition, target] of Object.entries(expected)) {
        if (definition[condition] !== target) {
            throw new Error(
                `${packageName} ${subpath} export ${condition} must publish ${target}`,
            );
        }
    }
}

function run(command, args, cwd, capture = false) {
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

function clean(packageDefinition) {
    rmSync(path.join(packageDefinition.packagePath, 'dist'), {
        force: true,
        recursive: true,
    });
}

async function buildPackage(packageDefinition, outputDirectory) {
    rmSync(outputDirectory, {force: true, recursive: true});
    mkdirSync(outputDirectory, {recursive: true});

    const tscPath = path.join(
        PROJECT_ROOT,
        'node_modules/typescript/bin/tsc',
    );
    run(
        process.execPath,
        [
            tscPath,
            '-p',
            packageDefinition.tsconfigPath,
            '--outDir',
            outputDirectory,
            '--noEmit',
            'false',
            '--declaration',
            'true',
            '--declarationMap',
            'false',
            '--sourceMap',
            'false',
            '--incremental',
            'false',
        ],
        PROJECT_ROOT,
    );

    const bundleOutputs = collectCommonJsExports(
        packageDefinition.packageJson,
    );
    if (!bundleOutputs.includes(packageDefinition.main)) {
        bundleOutputs.unshift(packageDefinition.main);
    }
    const entryPoints = {};
    for (const bundleOutput of bundleOutputs) {
        const outputRelativePath = bundleOutput.slice('./dist/'.length);
        const emittedRelativePath = outputRelativePath.replace(
            /\.cjs$/u,
            '.js',
        );
        const emittedEntry = path.join(outputDirectory, emittedRelativePath);
        if (!existsSync(emittedEntry)) {
            throw new Error(
                `${packageDefinition.name} did not emit ${emittedEntry}`,
            );
        }
        entryPoints[outputRelativePath.replace(/\.cjs$/u, '')] =
            emittedRelativePath;
    }
    await bundle({
        absWorkingDir: outputDirectory,
        bundle: true,
        charset: 'utf8',
        entryPoints,
        external: packageExternalImports(packageDefinition.packageJson),
        format: 'cjs',
        keepNames: true,
        legalComments: 'none',
        logLevel: 'warning',
        nodePaths: [path.join(PROJECT_ROOT, 'node_modules')],
        outdir: outputDirectory,
        outExtension: {'.js': '.cjs'},
        platform: 'node',
        sourcemap: false,
        target: ['node22'],
        treeShaking: true,
    });
    removeEmittedJavaScript(outputDirectory);

    const declarationPath = path.join(
        outputDirectory,
        packageDefinition.types.slice('./dist/'.length),
    );
    if (!existsSync(declarationPath)) {
        throw new Error(
            `${packageDefinition.name} did not emit its main declaration: ${declarationPath}`,
        );
    }
}

function packageExternalImports(packageJson) {
    const imports = new Set(EXTERNAL_IMPORTS);
    const peerDependencies = packageJson.peerDependencies;
    if (
        peerDependencies !== null
        && typeof peerDependencies === 'object'
        && !Array.isArray(peerDependencies)
    ) {
        for (const name of Object.keys(peerDependencies)) {
            imports.add(name);
            imports.add(`${name}/*`);
        }
    }
    return [...imports].sort();
}

function collectCommonJsExports(packageJson) {
    const outputs = new Set();
    const visit = (value) => {
        if (typeof value === 'string') {
            if (value.startsWith('./dist/') && value.endsWith('.cjs')) {
                outputs.add(value);
            }
            return;
        }
        if (value === null || typeof value !== 'object') {
            return;
        }
        for (const child of Object.values(value)) {
            visit(child);
        }
    };
    visit(packageJson.exports);
    return [...outputs].sort();
}

function collectPublishedExportPaths(packageDefinition) {
    const paths = new Set([
        packageDefinition.main,
        packageDefinition.types,
    ]);
    const visit = (value) => {
        if (typeof value === 'string') {
            if (value.startsWith('./dist/')) {
                paths.add(value);
            }
            return;
        }
        if (value === null || typeof value !== 'object') {
            return;
        }
        for (const child of Object.values(value)) {
            visit(child);
        }
    };
    visit(packageDefinition.packageJson.exports);
    return [...paths]
        .map((filePath) => filePath.replace(/^\.\//u, ''))
        .sort();
}

function removeEmittedJavaScript(directory) {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            removeEmittedJavaScript(entryPath);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            unlinkSync(entryPath);
        }
    }
}

function collectFiles(directory, prefix = '') {
    const files = new Map();
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const relativePath = path.posix.join(prefix, entry.name);
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            for (const [childPath, contents] of collectFiles(
                absolutePath,
                relativePath,
            )) {
                files.set(childPath, contents);
            }
            continue;
        }
        if (entry.isFile()) {
            files.set(relativePath, readFileSync(absolutePath));
        }
    }
    return files;
}

function assertRegularDirectory(directory, label) {
    if (!existsSync(directory)) {
        return;
    }
    const stats = lstatSync(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error(`${label} must be a regular directory: ${directory}`);
    }
}

function assertSafeDirectoryTree(directory, label, prefix = '') {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const relativePath = path.posix.join(prefix, entry.name);
        const absolutePath = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
            throw new Error(`${label} must not contain symbolic links: ${absolutePath}`);
        }
        if (entry.isDirectory()) {
            assertSafeDirectoryTree(absolutePath, label, relativePath);
            continue;
        }
        if (!entry.isFile()) {
            throw new Error(
                `${label} must contain only regular files and directories: ${absolutePath}`,
            );
        }
    }
}

function writePublishedFile(sourcePath, destinationPath) {
    mkdirSync(path.dirname(destinationPath), {recursive: true});
    const temporaryPath = `${destinationPath}.publish-${process.pid}-${Math.random().toString(16).slice(2)}`;
    copyFileSync(sourcePath, temporaryPath);
    renameSync(temporaryPath, destinationPath);
}

function prunePublishedEntries(directory, publishedFiles, publishedDirectories, prefix = '') {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const relativePath = path.posix.join(prefix, entry.name);
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            prunePublishedEntries(
                absolutePath,
                publishedFiles,
                publishedDirectories,
                relativePath,
            );
            if (
                !publishedDirectories.has(relativePath)
                && readdirSync(absolutePath).length === 0
            ) {
                rmSync(absolutePath, {force: true, recursive: true});
            }
            continue;
        }
        if (entry.isFile() && !publishedFiles.has(relativePath)) {
            unlinkSync(absolutePath);
        }
    }
}

export function publishBuiltDirectory(
    stagedDirectory,
    destinationDirectory,
    hooks = {},
) {
    assertRegularDirectory(stagedDirectory, 'Build staging directory');
    assertRegularDirectory(destinationDirectory, 'Build output directory');
    mkdirSync(destinationDirectory, {recursive: true});
    assertSafeDirectoryTree(stagedDirectory, 'Build staging directory');
    assertSafeDirectoryTree(destinationDirectory, 'Build output directory');

    const stagedFiles = collectFiles(stagedDirectory);
    const publishedFiles = new Set(stagedFiles.keys());
    const publishedDirectories = new Set(['']);
    for (const relativePath of publishedFiles) {
        const segments = relativePath.split('/');
        let directory = '';
        for (let index = 0; index < segments.length - 1; index += 1) {
            directory =
                directory === ''
                    ? segments[index]
                    : `${directory}/${segments[index]}`;
            publishedDirectories.add(directory);
        }
        writePublishedFile(
            path.join(stagedDirectory, relativePath),
            path.join(destinationDirectory, relativePath),
        );
    }

    hooks.afterOverlay?.(destinationDirectory);
    prunePublishedEntries(
        destinationDirectory,
        publishedFiles,
        publishedDirectories,
    );
}

function assertDirectoriesEqual(expectedDirectory, actualDirectory, label) {
    const expected = collectFiles(expectedDirectory);
    const actual = collectFiles(actualDirectory);
    const paths = new Set([...expected.keys(), ...actual.keys()]);
    const differences = [...paths].filter((filePath) => {
        const expectedContents = expected.get(filePath);
        const actualContents = actual.get(filePath);
        return (
            expectedContents === undefined
            || actualContents === undefined
            || !expectedContents.equals(actualContents)
        );
    });
    if (differences.length > 0) {
        throw new Error(
            `${label} is not reproducible; different files: ${differences.join(', ')}`,
        );
    }
}

function readPackResult(stdout, packageDefinition) {
    let parsed;
    try {
        parsed = JSON.parse(stdout);
    } catch {
        throw new Error(
            `${packageDefinition.name} npm pack did not return JSON: ${stdout}`,
        );
    }
    if (!Array.isArray(parsed) || parsed.length !== 1) {
        throw new Error(
            `${packageDefinition.name} npm pack returned an unexpected result`,
        );
    }
    return parsed[0];
}

function validatePackResult(result, packageDefinition) {
    if (!Array.isArray(result.files)) {
        throw new Error(
            `${packageDefinition.name} npm pack result has no file inventory`,
        );
    }
    const files = result.files.map((entry) => entry.path);
    for (const requiredPath of [
        'package.json',
        ...collectPublishedExportPaths(packageDefinition),
    ]) {
        if (!files.includes(requiredPath)) {
            throw new Error(
                `${packageDefinition.name} tarball is missing ${requiredPath}`,
            );
        }
    }
    if (files.some((filePath) => path.posix.basename(filePath) === 'manifest.json')) {
        throw new Error(
            `${packageDefinition.name} tarball must not contain manifest.json`,
        );
    }
    if (files.some((filePath) => filePath.startsWith('src/'))) {
        throw new Error(
            `${packageDefinition.name} tarball must contain compiled package code, not TypeScript sources`,
        );
    }
    if (files.some((filePath) => filePath.startsWith('test/'))) {
        throw new Error(
            `${packageDefinition.name} tarball must not contain package test sources`,
        );
    }
    const workflowsPath = path.join(packageDefinition.packagePath, 'workflows');
    if (
        existsSync(workflowsPath)
        && collectFiles(workflowsPath).size > 0
        && !files.some((filePath) => filePath.startsWith('workflows/'))
    ) {
        throw new Error(
            `${packageDefinition.name} tarball is missing workflow assets`,
        );
    }
    const agentsPath = path.join(packageDefinition.packagePath, 'agents');
    if (
        existsSync(agentsPath)
        && collectFiles(agentsPath).size > 0
        && !files.some((filePath) => filePath.startsWith('agents/'))
    ) {
        throw new Error(
            `${packageDefinition.name} tarball is missing agent assets`,
        );
    }
}

function packDryRun(packageDefinition) {
    const stdout = run(
        'npm',
        ['pack', '--dry-run', '--ignore-scripts', '--json'],
        packageDefinition.packagePath,
        true,
    );
    const result = readPackResult(stdout, packageDefinition);
    validatePackResult(result, packageDefinition);
}

async function buildAndPublishPackage(packageDefinition, distDirectory) {
    const stagingDirectory = mkdtempSync(
        path.join(packageDefinition.packagePath, 'dist-build-'),
    );
    try {
        await buildPackage(packageDefinition, stagingDirectory);
        publishBuiltDirectory(stagingDirectory, distDirectory);
    } finally {
        rmSync(stagingDirectory, {force: true, recursive: true});
    }
}

async function main() {
    const {operation, packagePath} = parseArguments();
    const packageDefinition = resolvePackage(packagePath);
    const distDirectory = path.join(packageDefinition.packagePath, 'dist');

    if (operation === 'clean') {
        clean(packageDefinition);
        return;
    }
    if (operation === 'pack-dry-run') {
        packDryRun(packageDefinition);
        return;
    }
    if (operation === 'check') {
        if (!existsSync(distDirectory) || lstatSync(distDirectory).isSymbolicLink()) {
            throw new Error(
                `${packageDefinition.name} must be built before reproducibility check`,
            );
        }
        // The bundle embeds module paths relative to its own output directory,
        // so the reproducibility copy must sit at the same depth as ./dist.
        const temporaryDist = mkdtempSync(
            path.join(packageDefinition.packagePath, "dist-reproducibility-check-"),
        );
        try {
            await buildPackage(packageDefinition, temporaryDist);
            assertDirectoriesEqual(
                distDirectory,
                temporaryDist,
                packageDefinition.name,
            );
        } finally {
            rmSync(temporaryDist, {force: true, recursive: true});
        }
        return;
    }

    await buildAndPublishPackage(packageDefinition, distDirectory);
}

if (
    process.argv[1] !== undefined
    && import.meta.url === pathToFileURL(process.argv[1]).href
) {
    try {
        await withPackageBuildLock(main);
    } finally {
        stopBundler();
    }
}
