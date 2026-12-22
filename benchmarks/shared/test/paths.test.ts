import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ensureDirectory, makeStateDirectory, resolveContainedPath} from '../src/paths';
import {loadCodexCredentialSeed} from '../src/credentials';

const ROOT = path.join(os.tmpdir(), 'sprout-shared-paths-root');

test('resolveContainedPath resolves a nested relative path', () => {
    assert.equal(
        resolveContainedPath(ROOT, path.join('a', 'b.json')),
        path.join(ROOT, 'a', 'b.json'),
    );
    assert.equal(resolveContainedPath(ROOT, '.'), ROOT);
});

test('resolveContainedPath rejects absolute paths', () => {
    assert.throws(
        () => resolveContainedPath(ROOT, '/etc/passwd'),
        /must be relative/u,
    );
});

test('resolveContainedPath rejects parent escapes', () => {
    assert.throws(() => resolveContainedPath(ROOT, '../outside'), /must stay under/u);
    assert.throws(() => resolveContainedPath(ROOT, 'a/../../outside'), /must stay under/u);
});

test('ensureDirectory and makeStateDirectory create usable directories', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-shared-state-'));
    try {
        const nested = path.join(base, 'x', 'y');
        ensureDirectory(nested);
        assert.equal(fs.statSync(nested).isDirectory(), true);
        const state = makeStateDirectory(path.join(nested, 'managed-'));
        assert.equal(fs.statSync(state).isDirectory(), true);
        assert.equal(path.dirname(state), nested);
        assert.notEqual(state, makeStateDirectory(path.join(nested, 'managed-')));
    } finally {
        fs.rmSync(base, {recursive: true, force: true});
    }
});

test('loadCodexCredentialSeed trims the OpenAI API key from the environment', () => {
    assert.deepEqual(
        loadCodexCredentialSeed({OPENAI_API_KEY: '  sk-proj-value  '}),
        {kind: 'codex', accessToken: 'sk-proj-value'},
    );
});

test('loadCodexCredentialSeed names the variable without echoing a rejected value', () => {
    for (const value of [undefined, '', 'sk-ant-api03-sensitive', 'header.sensitive.signature']) {
        assert.throws(
            () => loadCodexCredentialSeed({OPENAI_API_KEY: value}),
            (error: unknown) => error instanceof Error
                && error.message.includes('OPENAI_API_KEY')
                && !error.message.includes('sensitive'),
        );
    }
});
