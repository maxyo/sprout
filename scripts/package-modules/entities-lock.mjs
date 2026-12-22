/**
 * The entity/relation manifest check.
 *
 * Memory kinds are materialized: the graph store creates a table per declared
 * entity and an edge table per declared relation. Once a kind holds rows the
 * store refuses to drop it, so a declaration that quietly disappears from a
 * package does not merely stop being used — it fails the next migration and
 * takes the whole memory subsystem down at boot. A runtime safeguard cannot
 * help, because the damage is done before anything is running.
 *
 * `packages/entities.lock.json` is the durable half of that protection: every
 * entity and relation ever declared is written down, and this check fails when a
 * recorded declaration is gone or has been renamed. Adding a declaration is
 * free — the lock file grows on the next build. Removing one requires editing
 * the lock file by hand, which is exactly the deliberate act the situation
 * deserves.
 */
import {createRequire} from 'node:module';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);

export const PROJECT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
);
export const PACKAGE_ROOT = path.join(PROJECT_ROOT, 'packages');
export const ENTITIES_LOCK_PATH = path.join(PACKAGE_ROOT, 'entities.lock.json');

const SDK_PACKAGE_NAME = '@sprout/sdk';
const LOCK_VERSION = 1;
const LOCK_COMMENT =
    'Every memory entity and relation ever declared. A materialized kind that holds rows '
    + 'cannot be dropped, so a declaration removed from the code fails the next migration and '
    + 'takes memory down at boot. Adding an entry is automatic; removing one is a deliberate '
    + 'edit to this file.';

function readJson(filePath) {
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

/** The built package artifacts a declaration can reach the runtime through. */
export function discoverBuiltPackages() {
    return readdirSync(PACKAGE_ROOT, {withFileTypes: true})
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
            const packagePath = path.join(PACKAGE_ROOT, entry.name);
            const packageJsonPath = path.join(packagePath, 'package.json');
            if (!existsSync(packageJsonPath)) return null;
            const packageJson = readJson(packageJsonPath);
            if (packageJson.name === SDK_PACKAGE_NAME) return null;
            if (typeof packageJson.main !== 'string') {
                throw new Error(`${packageJsonPath} must declare a main entry point`);
            }
            return {
                entryPoint: path.resolve(packagePath, packageJson.main),
                name: packageJson.name,
                packagePath,
            };
        })
        .filter((entry) => entry !== null)
        .sort((left, right) => left.name.localeCompare(right.name));
}

function compareDeclarations(left, right) {
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    return 0;
}

/**
 * Reads every declared entity and relation out of the built package artifacts.
 *
 * Uses the SDK's artifact-only collector, which walks the Nest module metadata
 * without instantiating a provider, so this stays a build-time check rather than
 * a partial application boot.
 */
export function collectDeclaredGraph(packages = discoverBuiltPackages()) {
    const {collectSproutPackageModuleArtifactContribution} = require('@sprout/sdk/package');
    const declarations = [];

    for (const packageDefinition of packages) {
        if (!existsSync(packageDefinition.entryPoint)) {
            throw new Error(
                `${packageDefinition.name} is not built: ${packageDefinition.entryPoint} is `
                + 'missing. Run "npm run workflow:packages:build" first.',
            );
        }
        const loaded = require(packageDefinition.entryPoint);
        const moduleClass = loaded.SproutPackageModule;
        if (typeof moduleClass !== 'function') {
            throw new Error(
                `${packageDefinition.name} does not export a SproutPackageModule class`,
            );
        }
        const contribution =
            collectSproutPackageModuleArtifactContribution(moduleClass).contribution;
        for (const entity of contribution.entities) {
            declarations.push({
                id: entity.id,
                kind: 'entity',
                name: entity.name,
                packageName: packageDefinition.name,
            });
        }
        for (const relation of contribution.relations) {
            declarations.push({
                id: relation.id,
                kind: 'relation',
                name: relation.name,
                packageName: packageDefinition.name,
            });
        }
    }

    declarations.sort(compareDeclarations);
    const seen = new Set();
    for (const declaration of declarations) {
        const identity = `${declaration.kind} ${declaration.id}`;
        if (seen.has(identity)) {
            throw new Error(`Duplicate ${declaration.kind} id "${declaration.id}"`);
        }
        seen.add(identity);
    }
    return declarations;
}

export function readEntitiesLock(lockPath = ENTITIES_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return {version: LOCK_VERSION, declarations: []};
    }
    const parsed = readJson(lockPath);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${lockPath} must contain an object`);
    }
    if (parsed.version !== LOCK_VERSION) {
        throw new Error(`${lockPath} has unsupported version ${String(parsed.version)}`);
    }
    if (!Array.isArray(parsed.declarations)) {
        throw new Error(`${lockPath} must contain a "declarations" array`);
    }
    for (const entry of parsed.declarations) {
        if (
            entry === null
            || typeof entry !== 'object'
            || typeof entry.id !== 'string'
            || typeof entry.name !== 'string'
            || typeof entry.packageName !== 'string'
            || (entry.kind !== 'entity' && entry.kind !== 'relation')
        ) {
            throw new Error(`${lockPath} contains a malformed declaration entry`);
        }
    }
    return {version: LOCK_VERSION, declarations: parsed.declarations};
}

function serializeLock(declarations) {
    const document = {
        $comment: LOCK_COMMENT,
        version: LOCK_VERSION,
        declarations: [...declarations].sort(compareDeclarations).map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            packageName: entry.packageName,
        })),
    };
    return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Compares a manifest against the declared set.
 *
 * `missing` is the failure this file exists for: a recorded declaration with no
 * declaration behind it any more. `mismatched` is the same failure wearing a
 * disguise — the graph keys a node table by entity *name*, so a rename retires
 * the old kind exactly as a deletion would. `added` is benign.
 */
export function reconcileEntitiesLock(declared, manifest) {
    const declaredByIdentity = new Map(
        declared.map((entry) => [`${entry.kind} ${entry.id}`, entry]),
    );
    const lockedIdentities = new Set();
    const missing = [];
    const mismatched = [];

    for (const entry of manifest.declarations) {
        const identity = `${entry.kind} ${entry.id}`;
        lockedIdentities.add(identity);
        const match = declaredByIdentity.get(identity);
        if (match === undefined) {
            missing.push(entry);
            continue;
        }
        if (match.name !== entry.name || match.packageName !== entry.packageName) {
            mismatched.push({expected: entry, actual: match});
        }
    }

    const added = declared.filter(
        (entry) => !lockedIdentities.has(`${entry.kind} ${entry.id}`),
    );

    return {added, missing, mismatched, next: [...manifest.declarations, ...added]};
}

function describeFailures({missing, mismatched}, lockPath) {
    const lines = [];
    for (const entry of missing) {
        lines.push(
            `  - ${entry.kind} "${entry.id}" (${entry.name}, ${entry.packageName}) is recorded `
            + 'in the lock file but no longer declared',
        );
    }
    for (const {expected, actual} of mismatched) {
        lines.push(
            `  - ${expected.kind} "${expected.id}" changed from `
            + `${expected.name}/${expected.packageName} to ${actual.name}/${actual.packageName}`,
        );
    }
    return [
        `Entity manifest ${path.relative(PROJECT_ROOT, lockPath)} no longer matches the code:`,
        ...lines,
        '',
        'A materialized memory kind that holds rows cannot be dropped or renamed: the next',
        'migration fails and memory is unavailable from boot. Restore the declaration, or, if',
        'the removal is intended and the kind is known to be empty everywhere it is deployed,',
        'delete the entry from the lock file in the same change.',
    ].join('\n');
}

/**
 * Enforces the manifest. Returns the reconciliation so a caller can report it.
 *
 * In `check` mode nothing is written and a pending addition is a failure, so a
 * verification run cannot mutate the tree it is verifying.
 */
export function enforceEntitiesLock({check = false, lockPath = ENTITIES_LOCK_PATH} = {}) {
    const declared = collectDeclaredGraph();
    const manifest = readEntitiesLock(lockPath);
    const result = reconcileEntitiesLock(declared, manifest);

    if (result.missing.length > 0 || result.mismatched.length > 0) {
        throw new Error(describeFailures(result, lockPath));
    }

    if (result.added.length === 0) return result;

    if (check) {
        const names = result.added.map((entry) => `${entry.kind} "${entry.id}"`).join(', ');
        throw new Error(
            `Entity manifest ${path.relative(PROJECT_ROOT, lockPath)} is out of date: `
            + `${names} declared but not recorded. `
            + 'Run "npm run workflow:packages:build" and commit the lock file.',
        );
    }

    writeFileSync(lockPath, serializeLock(result.next), 'utf8');
    return result;
}

function parseArguments(argv) {
    let check = false;
    let lockPath = ENTITIES_LOCK_PATH;
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--check') {
            check = true;
            continue;
        }
        if (argument === '--lock') {
            const value = argv[index + 1];
            if (value === undefined) {
                throw new Error('--lock requires a path');
            }
            lockPath = path.resolve(PROJECT_ROOT, value);
            index += 1;
            continue;
        }
        throw new Error(`Unsupported entities lock argument: ${argument}`);
    }
    return {check, lockPath};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        const {check, lockPath} = parseArguments(process.argv.slice(2));
        const result = enforceEntitiesLock({check, lockPath});
        if (result.added.length > 0) {
            process.stdout.write(
                `Recorded ${result.added.length} new declaration(s) in `
                + `${path.relative(PROJECT_ROOT, lockPath)}\n`,
            );
        }
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
    }
}
