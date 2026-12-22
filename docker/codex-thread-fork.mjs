#!/usr/bin/env node

import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const INITIALIZE_REQUEST_ID = 1;
const FORK_REQUEST_ID = 2;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

const parentThreadId = process.argv[2] ?? '';
if (!UUID_PATTERN.test(parentThreadId)) {
    fail('Codex source thread id is invalid');
} else {
    runFork(parentThreadId);
}

function runFork(sourceThreadId) {
    const child = spawn('codex', [
        'app-server',
        '--stdio',
        '-c',
        'web_search="disabled"',
        '--disable',
        'image_generation',
    ], {
        stdio: ['pipe', 'pipe', 'pipe'],
    });

    let completedThreadId = null;
    let outputBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stdoutBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');

    const timeout = setTimeout(() => {
        abort('Codex app-server fork timed out');
    }, REQUEST_TIMEOUT_MS);
    timeout.unref();

    child.once('error', () => {
        abort('Codex app-server could not be started');
    });

    child.stderr.on('data', (chunk) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_OUTPUT_BYTES) {
            abort('Codex app-server stderr exceeded the bounded limit');
        }
    });

    child.stdout.on('data', (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
            abort('Codex app-server output exceeded the bounded limit');
            return;
        }
        stdoutBuffer += stdoutDecoder.write(chunk);
        drainLines();
        if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_LINE_BYTES) {
            abort('Codex app-server output exceeded the bounded line limit');
        }
    });
    child.stdout.on('end', () => {
        stdoutBuffer += stdoutDecoder.end();
        drainLines();
        if (stdoutBuffer.trim().length > 0) handleLine(stdoutBuffer);
        stdoutBuffer = '';
    });

    function drainLines() {
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0 && !settled) {
            const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/u, '');
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
            handleLine(line);
            newlineIndex = stdoutBuffer.indexOf('\n');
        }
    }

    function handleLine(line) {
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (lineBytes > MAX_LINE_BYTES) {
            abort('Codex app-server output exceeded the bounded limit');
            return;
        }
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            abort('Codex app-server returned malformed JSONL');
            return;
        }
        if (!isRecord(message) || (message.id !== INITIALIZE_REQUEST_ID && message.id !== FORK_REQUEST_ID)) {
            return;
        }
        if ('error' in message) {
            abort(message.id === INITIALIZE_REQUEST_ID
                ? 'Codex app-server initialization failed'
                : 'Codex app-server thread fork failed');
            return;
        }
        if (message.id === INITIALIZE_REQUEST_ID) {
            writeMessage({method: 'initialized'});
            writeMessage({
                id: FORK_REQUEST_ID,
                method: 'thread/fork',
                params: {
                    threadId: sourceThreadId,
                },
            });
            return;
        }
        const thread = isRecord(message.result) && isRecord(message.result.thread)
            ? message.result.thread
            : null;
        if (!thread
            || typeof thread.id !== 'string'
            || !UUID_PATTERN.test(thread.id)
            || thread.id === sourceThreadId
            || thread.forkedFromId !== sourceThreadId) {
            abort('Codex app-server returned an invalid persisted fork');
            return;
        }
        completedThreadId = thread.id;
        child.stdin.end();
    }

    child.once('close', (code, signal) => {
        clearTimeout(timeout);
        if (settled) return;
        if (code !== 0 || signal !== null || completedThreadId === null) {
            settled = true;
            fail('Codex app-server exited before persisting the fork');
            return;
        }
        settled = true;
        process.stdout.write(`${completedThreadId}\n`);
    });

    writeMessage({
        id: INITIALIZE_REQUEST_ID,
        method: 'initialize',
        params: {
            clientInfo: {
                name: 'sprout-cli-session-fork',
                title: 'Sprout CLI Session Fork',
                version: '1.0.0',
            },
            capabilities: null,
        },
    });

    function writeMessage(message) {
        if (settled || child.stdin.destroyed) return;
        child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function abort(message) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.stdout.destroy();
        child.stdin.destroy();
        child.kill('SIGKILL');
        fail(message);
    }
}

function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
