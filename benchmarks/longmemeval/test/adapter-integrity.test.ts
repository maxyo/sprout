import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    createSubjectAdapterSnapshot,
    currentSubjectAdapterContract,
} from '../src/adapter-integrity';

void test('subject adapter snapshots are content-addressed and verified before reuse', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-adapter-'));
    const source = path.join(root, 'compiled');
    const state = path.join(root, 'state');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'cli.js'), 'export const cli = true;\n');
    fs.writeFileSync(path.join(source, 'worker.js'), 'export const worker = true;\n');
    try {
        const contract = currentSubjectAdapterContract(source);
        const first = createSubjectAdapterSnapshot(source, state);
        const second = createSubjectAdapterSnapshot(source, state);
        assert.deepEqual(first.contract, contract);
        assert.equal(first.cliFile, second.cliFile);
        assert.equal(first.cliFile.includes(contract.sha256), true);
        assert.equal(fs.lstatSync(first.cliFile).mode & 0o777, 0o600);

        fs.writeFileSync(path.join(path.dirname(first.cliFile), 'worker.js'), 'tampered\n');
        assert.throws(
            () => createSubjectAdapterSnapshot(source, state),
            /failed content verification/u,
        );
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
});

void test('subject adapter digest rejects linked bundle inputs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-adapter-link-'));
    const source = path.join(root, 'compiled');
    fs.mkdirSync(source);
    const cli = path.join(source, 'cli.js');
    fs.writeFileSync(cli, 'export {};\n');
    fs.linkSync(cli, path.join(root, 'second-link.js'));
    try {
        assert.throws(
            () => currentSubjectAdapterContract(source),
            /single-link regular file/u,
        );
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
});

void test('subject adapter snapshot rejects unhashed files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-adapter-unhashed-'));
    const source = path.join(root, 'compiled');
    const state = path.join(root, 'state');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'cli.js'), 'export {};\n');
    try {
        const snapshot = createSubjectAdapterSnapshot(source, state);
        fs.writeFileSync(`${snapshot.cliFile}.map`, '{}\n');
        assert.throws(
            () => createSubjectAdapterSnapshot(source, state),
            /contains unhashed files/u,
        );
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
});
