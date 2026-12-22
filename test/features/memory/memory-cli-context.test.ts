import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {loadMemoryCliContext} from '../../../src/features/memory/memory-cli-context';
import {buildMemoryGraphDefinitions} from '../../../src/features/memory/memory-graph-definitions';
import {validateWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';

void test('memory maintenance loads installed package definitions outside the source checkout', () => {
    const originalDirectory = process.cwd();
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-memory-cli-'));
    const originalConfigFile = process.env.CONFIG_FILE;
    try {
        process.env.CONFIG_FILE = path.join(directory, 'config.json');
        writeFileSync(process.env.CONFIG_FILE, JSON.stringify({
            'sprout/integration.encryptionKey': Buffer.alloc(32).toString('base64'),
            'sprout/llm.runtimeDockerImage': 'sprout-runtime:test',
        }));
        const expected = buildMemoryGraphDefinitions(
            validateWorkflowPackageCatalog(path.join(originalDirectory, 'packages')).packageRegistries,
        );
        process.chdir(directory);
        const actual = loadMemoryCliContext().definitions;
        assert.ok(actual.entities.size > 0);
        assert.ok(actual.relations.size > 0);
        assert.equal(actual.activationDigest, expected.activationDigest);
        assert.deepEqual([...actual.entities.keys()].sort(), [...expected.entities.keys()].sort());
        assert.deepEqual([...actual.relations.keys()].sort(), [...expected.relations.keys()].sort());
    } finally {
        if (originalConfigFile === undefined) delete process.env.CONFIG_FILE;
        else process.env.CONFIG_FILE = originalConfigFile;
        process.chdir(originalDirectory);
        rmSync(directory, {recursive: true, force: true});
    }
});
