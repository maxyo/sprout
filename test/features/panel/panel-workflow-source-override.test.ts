import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {discoverWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';

void test('package editor source override preserves files and discovers exact local agents', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'panel-source-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const directory = path.join(root, 'workflows', 'example');
    mkdirSync(directory, {recursive: true});
    const source = 'dslVersion: 3\nname: example\nagents:\n  include: [helper.yaml]\n';
    writeFileSync(path.join(directory, 'workflow.yaml'), source);
    writeFileSync(path.join(directory, 'helper.yaml'), 'name: helper\nidentity:\n  description: Test helper\n  task: Return a result\nruntime:\n  mode: direct\ndelegation:\n  delegable: false\n');
    writeFileSync(path.join(directory, 'helper.md'), 'Return the requested output.');
    const manifest = {name: '@sprout/example', version: '1.0.0', engineRange: '^5.0.0', dependencies: [], workflows: 'workflows'};
    const initial = discoverWorkflowPackage(root, manifest);
    const updated = discoverWorkflowPackage(root, manifest, {workflowSourceOverrides: new Map([
        ['workflows/example/workflow.yaml', `${source}description: Edited in panel\n`],
    ])});
    assert.equal(readFileSync(path.join(directory, 'workflow.yaml'), 'utf8'), source);
    assert.equal(updated.workflows[0]?.definition.description, 'Edited in panel');
    assert.deepEqual(updated.workflows[0]?.agents, initial.workflows[0]?.agents);
    assert.notEqual(updated.inventorySha256, initial.inventorySha256);
    assert.notEqual(updated.workflows[0]?.yamlSha256, initial.workflows[0]?.yamlSha256);
    assert.throws(() => discoverWorkflowPackage(root, manifest, {workflowSourceOverrides: new Map([
        ['workflows/example/helper.yaml', 'name: changed'],
    ])}), /existing workflow YAML/);
});
