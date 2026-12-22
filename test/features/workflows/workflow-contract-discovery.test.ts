import assert from 'node:assert/strict';
import {
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {discoverContractSchemas} from '../../../src/features/workflows/catalog/workflow-package-discovery';

type PackageFixture = {
    baseDir: string;
    packageRoot: string;
};

function createFixture(files: Readonly<Record<string, string>>): PackageFixture {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-contract-discovery-'));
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

function schema(contractId: string, valueType = 'string'): string {
    return [
        `$id: ${contractId}`,
        'type: object',
        'additionalProperties: false',
        'properties:',
        '  value:',
        `    type: ${valueType}`,
        '',
    ].join('\n');
}

void test('contract discovery recursively parses schema YAML in stable path order', () => {
    const fixture = createFixture({
        'contracts/z.schema.yaml': schema('sprout://contracts/z'),
        'contracts/nested/a.schema.yml': schema('sprout://contracts/a'),
        'contracts/ignored.schema.json': JSON.stringify({
            $id: 'sprout://contracts/ignored-json',
            type: 'object',
        }),
        'contracts/ignored.yaml': schema('sprout://contracts/ignored-name'),
        'contracts/ignored.SCHEMA.YAML': schema('sprout://contracts/ignored-case'),
    });
    try {
        const discovered = discoverContractSchemas(fixture.packageRoot, './contracts');

        assert.deepEqual(
            discovered.map(({relativePath}) => relativePath),
            [
                'contracts/nested/a.schema.yml',
                'contracts/z.schema.yaml',
            ],
        );
        assert.deepEqual(
            discovered.map(({contractId}) => contractId),
            [
                'sprout://contracts/a',
                'sprout://contracts/z',
            ],
        );
        assert.equal(
            discovered[0]?.schema.$id,
            'sprout://contracts/a',
        );
        assert.equal(discovered[0]?.schema.$schema, undefined);
        assert.equal(
            discovered[0]?.schema.properties !== null
            && typeof discovered[0]?.schema.properties === 'object',
            true,
        );
        assert.equal(discovered[0]?.schemaYaml, schema('sprout://contracts/a'));
        assert.ok(discovered.every(
            ({schemaSha256}) => /^[a-f0-9]{64}$/u.test(schemaSha256),
        ));
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery permits a package without a contracts directory', () => {
    const fixture = createFixture({});
    try {
        assert.deepEqual(discoverContractSchemas(fixture.packageRoot, undefined), []);
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery rejects missing paths, empty directories, and individual files', () => {
    const fixture = createFixture({
        'empty/not-a-schema.yaml': '{}',
        'manual/manual-result.schema.yaml': schema('sprout://contracts/manual'),
    });
    try {
        assert.throws(
            () => discoverContractSchemas(fixture.packageRoot, './missing'),
            /does not exist/u,
        );
        assert.throws(
            () => discoverContractSchemas(fixture.packageRoot, './empty'),
            /contains no matching files/u,
        );
        assert.throws(
            () => discoverContractSchemas(
                fixture.packageRoot,
                './manual/manual-result.schema.yaml',
            ),
            /path must be a directory/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery rejects arrays instead of treating them as directory entries', () => {
    const fixture = createFixture({
        'contracts/value.schema.yaml': schema('sprout://contracts/value'),
    });
    try {
        assert.throws(
            () => discoverContractSchemas(
                fixture.packageRoot,
                ['./contracts'] as unknown as string,
            ),
            /Contract path must be a non-empty relative directory/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery rejects malformed or non-object YAML', () => {
    const malformed = createFixture({
        'contracts/broken.schema.yaml': 'type: [object\n',
    });
    try {
        assert.throws(
            () => discoverContractSchemas(malformed.packageRoot, './contracts'),
            /is not valid YAML/u,
        );
    } finally {
        cleanupFixture(malformed);
    }

    const scalar = createFixture({
        'contracts/scalar.schema.yml': 'a string\n',
    });
    try {
        assert.throws(
            () => discoverContractSchemas(scalar.packageRoot, './contracts'),
            /must contain a YAML object/u,
        );
    } finally {
        cleanupFixture(scalar);
    }
});

void test('contract discovery requires unique normalized non-empty $id values', () => {
    const missingId = createFixture({
        'contracts/missing.schema.yaml': 'type: object\n',
    });
    try {
        assert.throws(
            () => discoverContractSchemas(missingId.packageRoot, './contracts'),
            /must contain a non-empty \$id/u,
        );
    } finally {
        cleanupFixture(missingId);
    }

    const paddedId = createFixture({
        'contracts/padded.schema.yaml': [
            '$id: " sprout://contracts/padded "',
            'type: object',
            '',
        ].join('\n'),
    });
    try {
        assert.throws(
            () => discoverContractSchemas(paddedId.packageRoot, './contracts'),
            /\$id must not have surrounding whitespace/u,
        );
    } finally {
        cleanupFixture(paddedId);
    }

    const duplicateId = createFixture({
        'contracts/one.schema.yaml': schema('sprout://contracts/repeated'),
        'contracts/two.schema.yml': schema('sprout://contracts/repeated'),
    });
    try {
        assert.throws(
            () => discoverContractSchemas(duplicateId.packageRoot, './contracts'),
            /Duplicate contract \$id "sprout:\/\/contracts\/repeated"/u,
        );
    } finally {
        cleanupFixture(duplicateId);
    }
});

void test('contract discovery reserves engine-owned inline contract identifiers', () => {
    const fixture = createFixture({
        'contracts/forged.schema.yaml': schema(
            'sprout://inline-contracts/0123456789abcdef',
        ),
    });
    try {
        assert.throws(
            () => discoverContractSchemas(fixture.packageRoot, './contracts'),
            /cannot use engine-owned inline contract namespace/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery rejects duplicate physical files reached through symlinks', () => {
    const fixture = createFixture({
        'contracts/one.schema.yaml': schema('sprout://contracts/one'),
    });
    symlinkSync(
        './one.schema.yaml',
        path.join(fixture.packageRoot, 'contracts/alias.schema.yml'),
    );
    try {
        assert.throws(
            () => discoverContractSchemas(fixture.packageRoot, './contracts'),
            /Duplicate physical contract file/u,
        );
    } finally {
        cleanupFixture(fixture);
    }
});

void test('contract discovery follows contained directory symlinks and rejects escapes', () => {
    const contained = createFixture({
        'targets/nested/inside.schema.yaml': schema('sprout://contracts/inside'),
    });
    symlinkSync(
        './targets',
        path.join(contained.packageRoot, 'contracts'),
    );
    try {
        const discovered = discoverContractSchemas(contained.packageRoot, './contracts');
        assert.deepEqual(
            discovered.map(({contractId}) => contractId),
            ['sprout://contracts/inside'],
        );
    } finally {
        cleanupFixture(contained);
    }

    const escaping = createFixture({});
    const outsideDirectory = path.join(escaping.baseDir, 'outside-contracts');
    mkdirSync(outsideDirectory, {recursive: true});
    writeFileSync(
        path.join(outsideDirectory, 'outside.schema.yaml'),
        schema('sprout://contracts/outside'),
        'utf8',
    );
    symlinkSync(outsideDirectory, path.join(escaping.packageRoot, 'contracts'));
    try {
        assert.throws(
            () => discoverContractSchemas(escaping.packageRoot, './contracts'),
            /escapes the package root/u,
        );
    } finally {
        cleanupFixture(escaping);
    }
});

void test('contract source changes its digest and parsed schema', () => {
    const fixture = createFixture({
        'contracts/value.schema.yaml': schema('sprout://contracts/value'),
    });
    try {
        const before = discoverContractSchemas(fixture.packageRoot, './contracts');
        writeFileSync(
            path.join(fixture.packageRoot, 'contracts/value.schema.yaml'),
            schema('sprout://contracts/value', 'integer'),
            'utf8',
        );
        const after = discoverContractSchemas(fixture.packageRoot, './contracts');

        assert.notEqual(before[0]?.schemaSha256, after[0]?.schemaSha256);
        assert.equal(
            (
                after[0]?.schema.properties as
                    | Readonly<Record<string, Readonly<Record<string, unknown>>>>
                    | undefined
            )?.value?.type,
            'integer',
        );
    } finally {
        cleanupFixture(fixture);
    }
});
