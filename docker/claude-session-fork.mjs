#!/usr/bin/env node

import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const sourceSessionId = process.argv[2] ?? '';
const projectCwd = process.argv[3] ?? process.cwd();

if (!UUID_PATTERN.test(sourceSessionId)) {
    fail('Claude source session id is invalid');
} else if (!path.isAbsolute(projectCwd) || path.resolve(projectCwd) !== projectCwd) {
    fail('Claude session project directory is invalid');
} else {
    try {
        const require = createRequire(import.meta.url);
        const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
        const sdk = await import(pathToFileURL(sdkEntry).href);
        if (typeof sdk.forkSession !== 'function') {
            throw new Error('forkSession export is unavailable');
        }
        const result = await sdk.forkSession(sourceSessionId, {dir: projectCwd});
        const childSessionId = result?.sessionId;
        if (typeof childSessionId !== 'string'
            || !UUID_PATTERN.test(childSessionId)
            || childSessionId === sourceSessionId) {
            throw new Error('forkSession returned an invalid child');
        }
        process.stdout.write(`${childSessionId}\n`);
    } catch {
        fail('Claude session fork failed');
    }
}

function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
}
