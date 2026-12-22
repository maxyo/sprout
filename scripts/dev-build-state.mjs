import {createHash, randomUUID} from 'node:crypto';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const STATE_VERSION = 1;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const COMPILER_OUTPUT_SUFFIXES = [
    '.d.cts.map',
    '.d.mts.map',
    '.d.ts.map',
    '.cjs.map',
    '.mjs.map',
    '.jsx.map',
    '.js.map',
    '.d.cts',
    '.d.mts',
    '.d.ts',
    '.cjs',
    '.mjs',
    '.jsx',
    '.js',
];

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256File(filePath) {
    return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function formatDiagnostics(diagnostics, currentDirectory) {
    return ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => currentDirectory,
        getNewLine: () => '\n',
    });
}

function isBelow(directory, candidate) {
    const relative = path.relative(directory, candidate);
    return (
        relative !== ''
        && !relative.startsWith(`..${path.sep}`)
        && relative !== '..'
        && !path.isAbsolute(relative)
    );
}

function toPortablePath(relativePath) {
    return relativePath.split(path.sep).join('/');
}

function fromPortablePath(relativePath) {
    return path.join(...relativePath.split('/'));
}

function readBuildLayout(input) {
    const tsconfigPath = path.resolve(input.tsconfigPath);
    const buildInfoPath = path.resolve(input.buildInfoPath);
    const configResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (configResult.error !== undefined) {
        throw new Error(formatDiagnostics([configResult.error], path.dirname(tsconfigPath)));
    }
    const parsed = ts.parseJsonConfigFileContent(
        configResult.config,
        ts.sys,
        path.dirname(tsconfigPath),
        {
            incremental: true,
            tsBuildInfoFile: buildInfoPath,
        },
        tsconfigPath,
    );
    if (parsed.errors.length > 0) {
        throw new Error(formatDiagnostics(parsed.errors, path.dirname(tsconfigPath)));
    }
    if (parsed.options.noEmit) {
        throw new Error(`Dev TypeScript config must emit server outputs: ${tsconfigPath}`);
    }
    if (parsed.options.outDir === undefined) {
        throw new Error(`Dev TypeScript config must define outDir: ${tsconfigPath}`);
    }
    const outputDirectory = path.resolve(parsed.options.outDir);
    const outputPaths = new Set();
    for (const fileName of parsed.fileNames) {
        for (const outputPath of ts.getOutputFileNames(
            parsed,
            fileName,
            !ts.sys.useCaseSensitiveFileNames,
        )) {
            const absolutePath = path.resolve(outputPath);
            if (absolutePath === buildInfoPath) continue;
            if (!isBelow(outputDirectory, absolutePath)) {
                throw new Error(
                    `Dev TypeScript output escapes outDir: ${absolutePath}`,
                );
            }
            outputPaths.add(absolutePath);
        }
    }
    if (outputPaths.size === 0) {
        throw new Error(`Dev TypeScript config has no emitted server outputs: ${tsconfigPath}`);
    }
    return Object.freeze({
        buildInfoPath,
        outputDirectory,
        outputPaths: Object.freeze([...outputPaths].sort()),
        statePath: path.resolve(input.statePath),
        tsconfigPath,
    });
}

function resolvePreservedDirectories(input, outputDirectory) {
    const configured = input.preservedOutputDirectories
        ?? [path.join(outputDirectory, 'panel')];
    const resolved = configured.map((directory) => path.resolve(directory)).sort();
    for (const directory of resolved) {
        if (!isBelow(outputDirectory, directory)) {
            throw new Error(
                `Preserved dev output must be below outDir: ${directory}`,
            );
        }
    }
    return Object.freeze([...new Set(resolved)]);
}

function isPreserved(candidate, preservedDirectories) {
    return preservedDirectories.some(
        (directory) => candidate === directory || isBelow(directory, candidate),
    );
}

function hasCompilerOutputSuffix(filePath) {
    return COMPILER_OUTPUT_SUFFIXES.some((suffix) => filePath.endsWith(suffix));
}

function collectCompilerOutputPaths(outputDirectory, preservedDirectories) {
    if (!existsSync(outputDirectory)) return [];
    const rootStats = lstatSync(outputDirectory);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
        throw new Error(
            `Dev TypeScript outDir must be a regular directory: ${outputDirectory}`,
        );
    }
    const outputs = [];
    const visit = (directory) => {
        for (const entry of readdirSync(directory, {withFileTypes: true})) {
            const entryPath = path.join(directory, entry.name);
            if (isPreserved(entryPath, preservedDirectories)) continue;
            if (entry.isDirectory()) {
                visit(entryPath);
                continue;
            }
            if (
                (entry.isFile() || entry.isSymbolicLink())
                && hasCompilerOutputSuffix(entryPath)
            ) {
                outputs.push(entryPath);
            }
        }
    };
    visit(outputDirectory);
    return outputs.sort();
}

function inspectRegularFile(filePath, boundaryDirectory) {
    if (boundaryDirectory !== undefined) {
        let current = path.dirname(filePath);
        while (current !== boundaryDirectory) {
            if (!isBelow(boundaryDirectory, current)) return null;
            if (existsSync(current)) {
                const stats = lstatSync(current);
                if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
            }
            current = path.dirname(current);
        }
        if (existsSync(boundaryDirectory)) {
            const rootStats = lstatSync(boundaryDirectory);
            if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return null;
        }
    }
    if (!existsSync(filePath)) return null;
    const stats = lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return null;
    return {digest: sha256File(filePath)};
}

function parseState(statePath, layout) {
    const inspected = inspectRegularFile(statePath);
    if (inspected === null) return null;
    let value;
    try {
        value = JSON.parse(readFileSync(statePath, 'utf8'));
    } catch {
        return null;
    }
    if (
        !isRecord(value)
        || value.version !== STATE_VERSION
        || value.tsconfigPath !== layout.tsconfigPath
        || value.buildInfoPath !== layout.buildInfoPath
        || value.outputDirectory !== layout.outputDirectory
        || typeof value.buildInfoDigest !== 'string'
        || !DIGEST_PATTERN.test(value.buildInfoDigest)
        || !Array.isArray(value.outputs)
    ) {
        return null;
    }
    const outputs = [];
    const seen = new Set();
    for (const output of value.outputs) {
        if (
            !isRecord(output)
            || typeof output.path !== 'string'
            || output.path === ''
            || path.posix.isAbsolute(output.path)
            || path.posix.normalize(output.path) !== output.path
            || output.path === '..'
            || output.path.startsWith('../')
            || typeof output.digest !== 'string'
            || !DIGEST_PATTERN.test(output.digest)
            || seen.has(output.path)
        ) {
            return null;
        }
        const absolutePath = path.resolve(
            layout.outputDirectory,
            fromPortablePath(output.path),
        );
        if (!isBelow(layout.outputDirectory, absolutePath)) return null;
        seen.add(output.path);
        outputs.push(Object.freeze({
            absolutePath,
            digest: output.digest,
            path: output.path,
        }));
    }
    outputs.sort((left, right) => left.path.localeCompare(right.path));
    return Object.freeze({
        buildInfoDigest: value.buildInfoDigest,
        outputs: Object.freeze(outputs),
    });
}

function samePaths(left, right) {
    return (
        left.length === right.length
        && left.every((value, index) => value === right[index])
    );
}

function stateCanBeReused(state, layout, preservedDirectories) {
    if (state === null) return false;
    const expected = layout.outputPaths.map((outputPath) =>
        toPortablePath(path.relative(layout.outputDirectory, outputPath))
    );
    if (!samePaths(state.outputs.map((output) => output.path), expected)) {
        return false;
    }
    const actualInventory = collectCompilerOutputPaths(
        layout.outputDirectory,
        preservedDirectories,
    );
    if (!samePaths(actualInventory, layout.outputPaths)) return false;
    const buildInfo = inspectRegularFile(layout.buildInfoPath);
    if (
        buildInfo === null
        || buildInfo.digest !== state.buildInfoDigest
    ) {
        return false;
    }
    return state.outputs.every((output) => {
        const inspected = inspectRegularFile(
            output.absolutePath,
            layout.outputDirectory,
        );
        return inspected !== null && inspected.digest === output.digest;
    });
}

function removeStandalonePath(targetPath) {
    if (!existsSync(targetPath)) return;
    const stats = lstatSync(targetPath);
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
        throw new Error(`Refusing to remove directory at file path: ${targetPath}`);
    }
    rmSync(targetPath, {force: true});
}

function removeCompilerOutput(outputPath, outputDirectory) {
    if (!isBelow(outputDirectory, outputPath)) {
        throw new Error(`Refusing to remove output outside outDir: ${outputPath}`);
    }
    let current = path.dirname(outputPath);
    while (current !== outputDirectory) {
        if (!isBelow(outputDirectory, current)) {
            throw new Error(`Invalid compiler output path: ${outputPath}`);
        }
        if (existsSync(current)) {
            const stats = lstatSync(current);
            if (stats.isSymbolicLink()) {
                rmSync(current, {force: true});
                return;
            }
            if (!stats.isDirectory()) {
                throw new Error(
                    `Compiler output parent must be a directory: ${current}`,
                );
            }
        }
        current = path.dirname(current);
    }
    if (!existsSync(outputPath)) return;
    const stats = lstatSync(outputPath);
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
        throw new Error(`Compiler output must not be a directory: ${outputPath}`);
    }
    rmSync(outputPath, {force: true});
}

function cleanCompilerOutputs(layout, preservedDirectories, previousOutputPaths) {
    const paths = new Set([
        ...collectCompilerOutputPaths(layout.outputDirectory, preservedDirectories),
        ...layout.outputPaths,
        ...previousOutputPaths,
    ]);
    for (const outputPath of [...paths].sort()) {
        if (isPreserved(outputPath, preservedDirectories)) continue;
        removeCompilerOutput(outputPath, layout.outputDirectory);
    }
}

function stateDocument(layout, outputs, buildInfoDigest) {
    return {
        version: STATE_VERSION,
        tsconfigPath: layout.tsconfigPath,
        buildInfoPath: layout.buildInfoPath,
        outputDirectory: layout.outputDirectory,
        buildInfoDigest,
        outputs: outputs.map((output) => ({
            path: toPortablePath(
                path.relative(layout.outputDirectory, output.path),
            ),
            digest: output.digest,
        })),
    };
}

function writeStateAtomically(statePath, document) {
    mkdirSync(path.dirname(statePath), {recursive: true});
    const temporaryPath = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
        writeFileSync(
            temporaryPath,
            `${JSON.stringify(document, null, 2)}\n`,
            {encoding: 'utf8', flag: 'wx', mode: 0o600},
        );
        renameSync(temporaryPath, statePath);
    } finally {
        rmSync(temporaryPath, {force: true});
    }
}

export function prepareDevBuildState(input) {
    const layout = readBuildLayout(input);
    const preservedOutputDirectories = resolvePreservedDirectories(
        input,
        layout.outputDirectory,
    );
    for (const outputPath of layout.outputPaths) {
        if (isPreserved(outputPath, preservedOutputDirectories)) {
            throw new Error(
                `Compiler output overlaps a preserved directory: ${outputPath}`,
            );
        }
    }
    const previousState = parseState(layout.statePath, layout);
    const previousOutputPaths = previousState?.outputs.map(
        (output) => output.absolutePath,
    ) ?? [];
    const reuseBuildInfo = stateCanBeReused(
        previousState,
        layout,
        preservedOutputDirectories,
    );
    if (!reuseBuildInfo) {
        cleanCompilerOutputs(
            layout,
            preservedOutputDirectories,
            previousOutputPaths,
        );
        removeStandalonePath(layout.buildInfoPath);
        removeStandalonePath(layout.statePath);
    }
    return Object.freeze({
        buildInfoPath: layout.buildInfoPath,
        expectedOutputPaths: layout.outputPaths,
        outputDirectory: layout.outputDirectory,
        preservedOutputDirectories,
        previousOutputPaths: Object.freeze(previousOutputPaths),
        reuseBuildInfo,
        statePath: layout.statePath,
        tsconfigPath: layout.tsconfigPath,
    });
}

export function recordSuccessfulDevBuild(preparation) {
    const layout = readBuildLayout(preparation);
    const preservedOutputDirectories = resolvePreservedDirectories(
        preparation,
        layout.outputDirectory,
    );
    const currentState = parseState(layout.statePath, layout);
    const previousOutputPaths = new Set([
        ...preparation.previousOutputPaths,
        ...(currentState?.outputs.map((output) => output.absolutePath) ?? []),
    ]);
    const expected = new Set(layout.outputPaths);
    for (const outputPath of previousOutputPaths) {
        if (!expected.has(outputPath)) {
            removeCompilerOutput(outputPath, layout.outputDirectory);
        }
    }
    for (const outputPath of collectCompilerOutputPaths(
        layout.outputDirectory,
        preservedOutputDirectories,
    )) {
        if (!expected.has(outputPath)) {
            removeCompilerOutput(outputPath, layout.outputDirectory);
        }
    }
    const outputs = layout.outputPaths.map((outputPath) => {
        const inspected = inspectRegularFile(
            outputPath,
            layout.outputDirectory,
        );
        if (inspected === null) {
            throw new Error(
                `Successful TypeScript compilation is missing a regular output: ${outputPath}`,
            );
        }
        return Object.freeze({digest: inspected.digest, path: outputPath});
    });
    const actualInventory = collectCompilerOutputPaths(
        layout.outputDirectory,
        preservedOutputDirectories,
    );
    if (!samePaths(actualInventory, layout.outputPaths)) {
        throw new Error('Successful TypeScript compilation produced an unexpected output inventory.');
    }
    const buildInfo = inspectRegularFile(layout.buildInfoPath);
    if (buildInfo === null) {
        throw new Error(
            `Successful TypeScript compilation is missing a regular build-info file: ${layout.buildInfoPath}`,
        );
    }
    writeStateAtomically(
        layout.statePath,
        stateDocument(layout, outputs, buildInfo.digest),
    );
    return Object.freeze({
        expectedOutputPaths: layout.outputPaths,
        outputDirectory: layout.outputDirectory,
        statePath: layout.statePath,
    });
}
