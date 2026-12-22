import assert from 'node:assert/strict';
import {
    mkdtempSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

type PublishBuiltDirectory = (
    stagedDirectory: string,
    destinationDirectory: string,
    hooks?: {
        afterOverlay?(destinationDirectory: string): void;
    },
) => void;

function writeFixtureFile(root: string, relativePath: string, contents: string) {
    const absolutePath = path.join(root, relativePath);
    mkdirSync(path.dirname(absolutePath), {recursive: true});
    writeFileSync(absolutePath, contents);
}

async function loadPublishBuiltDirectory() {
    const moduleUrl = pathToFileURL(
        path.resolve('scripts/package-modules/build-nest-package.mjs'),
    ).href;
    const nativeImport = new Function(
        'specifier',
        'return import(specifier);',
    ) as (specifier: string) => Promise<{
        publishBuiltDirectory: PublishBuiltDirectory;
    }>;
    const module = await nativeImport(moduleUrl);
    return module.publishBuiltDirectory;
}

void test('publishBuiltDirectory overlays staged exports before pruning stale files', async () => {
    const publishBuiltDirectory = await loadPublishBuiltDirectory();
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-publish-'));
    const destination = path.join(tempRoot, 'dist');
    const staged = path.join(tempRoot, 'staged');
    mkdirSync(destination, {recursive: true});
    mkdirSync(staged, {recursive: true});

    try {
        writeFixtureFile(destination, 'main.d.ts', 'old-main');
        writeFixtureFile(destination, 'domain/index.cjs', 'old-domain');
        writeFixtureFile(destination, 'stale/only-old.cjs', 'stale');

        writeFixtureFile(staged, 'main.d.ts', 'new-main');
        writeFixtureFile(staged, 'domain/index.cjs', 'new-domain');
        writeFixtureFile(staged, 'contracts/index.cjs', 'new-contracts');

        let observedDuringOverlay: Record<string, string | null> | null = null;
        publishBuiltDirectory(staged, destination, {
            afterOverlay(publishedDirectory: string) {
                observedDuringOverlay = {
                    main: readFileSync(
                        path.join(publishedDirectory, 'main.d.ts'),
                        'utf8',
                    ),
                    domain: readFileSync(
                        path.join(publishedDirectory, 'domain', 'index.cjs'),
                        'utf8',
                    ),
                    contracts: readFileSync(
                        path.join(publishedDirectory, 'contracts', 'index.cjs'),
                        'utf8',
                    ),
                    stale: readFileSync(
                        path.join(publishedDirectory, 'stale', 'only-old.cjs'),
                        'utf8',
                    ),
                };
            },
        });

        assert.deepEqual(observedDuringOverlay, {
            main: 'new-main',
            domain: 'new-domain',
            contracts: 'new-contracts',
            stale: 'stale',
        });
        assert.equal(
            readFileSync(path.join(destination, 'main.d.ts'), 'utf8'),
            'new-main',
        );
        assert.equal(
            readFileSync(path.join(destination, 'domain', 'index.cjs'), 'utf8'),
            'new-domain',
        );
        assert.equal(
            readFileSync(path.join(destination, 'contracts', 'index.cjs'), 'utf8'),
            'new-contracts',
        );
        assert.throws(
            () => readFileSync(path.join(destination, 'stale', 'only-old.cjs'), 'utf8'),
            /ENOENT/u,
        );
    } finally {
        rmSync(tempRoot, {force: true, recursive: true});
    }
});

void test('publishBuiltDirectory rejects symlink output roots without mutating them', async () => {
    const publishBuiltDirectory = await loadPublishBuiltDirectory();
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-publish-'));
    const staged = path.join(tempRoot, 'staged');
    const realOutput = path.join(tempRoot, 'real-output');
    const linkedOutput = path.join(tempRoot, 'dist');
    mkdirSync(staged, {recursive: true});
    mkdirSync(realOutput, {recursive: true});

    try {
        writeFixtureFile(staged, 'main.d.ts', 'new-main');
        writeFixtureFile(realOutput, 'main.d.ts', 'old-main');
        symlinkSync(realOutput, linkedOutput, 'dir');

        assert.throws(
            () => publishBuiltDirectory(staged, linkedOutput),
            /Build output directory must be a regular directory/u,
        );
        assert.equal(
            readFileSync(path.join(realOutput, 'main.d.ts'), 'utf8'),
            'old-main',
        );
    } finally {
        rmSync(tempRoot, {force: true, recursive: true});
    }
});

void test('publishBuiltDirectory rejects nested symlink entries inside the output tree', async () => {
    const publishBuiltDirectory = await loadPublishBuiltDirectory();
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-publish-'));
    const staged = path.join(tempRoot, 'staged');
    const destination = path.join(tempRoot, 'dist');
    const externalDirectory = path.join(tempRoot, 'external');
    mkdirSync(staged, {recursive: true});
    mkdirSync(destination, {recursive: true});
    mkdirSync(externalDirectory, {recursive: true});

    try {
        writeFixtureFile(staged, 'domain/index.cjs', 'new-domain');
        symlinkSync(externalDirectory, path.join(destination, 'domain'), 'dir');

        assert.throws(
            () => publishBuiltDirectory(staged, destination),
            /must not contain symbolic links/u,
        );
    } finally {
        rmSync(tempRoot, {force: true, recursive: true});
    }
});
