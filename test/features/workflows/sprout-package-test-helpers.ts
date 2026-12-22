import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {
    readSproutNestPackage,
    type DefinedSproutNestPackage,
    type DefinedSproutPackage,
} from '@sprout/sdk/package';

export type SproutNpmPackageJson = Readonly<{
    name: string;
    version: string;
    main: string;
    types: string;
    files: readonly string[];
    scripts: Readonly<Record<string, string>>;
    dependencies: Readonly<Record<string, string>>;
    peerDependencies: Readonly<Record<string, string>>;
}>;

export type LoadedSproutNestPackage = Readonly<{
    packageJson: SproutNpmPackageJson;
    modulePath: string;
    moduleClass: abstract new (...args: never[]) => object;
    definition: DefinedSproutNestPackage;
    contribution: DefinedSproutPackage;
}>;

export function loadSproutNestPackage(packageRoot: string): LoadedSproutNestPackage {
    const packageJson = readSproutNpmPackageJson(packageRoot);
    const modulePath = path.resolve(packageRoot, packageJson.main);
    assert.equal(
        existsSync(path.join(packageRoot, 'manifest.json')),
        false,
        `${packageJson.name} must not contain a custom manifest.json`,
    );
    assert.equal(
        existsSync(modulePath),
        true,
        `${packageJson.name} main does not exist: ${packageJson.main}`,
    );
    assert.match(packageJson.main, /^\.\/dist\/main\.cjs$/u);

    delete require.cache[require.resolve(modulePath)];
    const runtimeExports = require(modulePath) as unknown;
    assert.ok(isRecord(runtimeExports));
    assert.deepEqual(
        Object.keys(runtimeExports).filter((key) => key !== '__esModule'),
        ['SproutPackageModule'],
        `${packageJson.name} must export exactly SproutPackageModule`,
    );
    const moduleClass = runtimeExports.SproutPackageModule;
    assert.equal(typeof moduleClass, 'function');
    assert.equal((moduleClass as {name?: unknown}).name, 'SproutPackageModule');

    const definition = readSproutNestPackage(moduleClass);
    assert.ok(definition, `${packageJson.name} has no attached Sprout package metadata`);
    assert.equal(definition.metadata.apiVersion, 1);
    assert.equal(definition.metadata.name, packageJson.name);
    assert.equal(definition.metadata.version, packageJson.version);
    assert.equal(
        definition.metadata.engineRange,
        packageJson.name === '@sprout/scm' ? '^5.1.0' : '^5.0.0',
    );
    assert.equal(definition.metadata.sdkRange, '^1.0.0');

    return {
        packageJson,
        modulePath,
        moduleClass: moduleClass as abstract new (...args: never[]) => object,
        definition,
        contribution: definition.contribution,
    };
}

export function readSproutNpmPackageJson(packageRoot: string): SproutNpmPackageJson {
    const value = JSON.parse(
        readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
    ) as unknown;
    assert.ok(isRecord(value));
    if (
        typeof value.name !== 'string'
        || typeof value.version !== 'string'
        || typeof value.main !== 'string'
        || typeof value.types !== 'string'
        || !isStringArray(value.files)
    ) {
        throw new TypeError('Sprout package transport fields are invalid.');
    }
    assert.ok(isStringRecord(value.scripts));
    assert.ok(value.dependencies === undefined || isStringRecord(value.dependencies));
    assert.ok(isStringRecord(value.peerDependencies));
    return {
        name: value.name,
        version: value.version,
        main: value.main,
        types: value.types,
        files: value.files,
        scripts: value.scripts,
        dependencies: value.dependencies ?? {},
        peerDependencies: value.peerDependencies,
    };
}

function isStringRecord(value: unknown): value is Record<string, string> {
    return isRecord(value)
        && Object.values(value).every((entry) => typeof entry === 'string');
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value)
        && value.every((entry) => typeof entry === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
