import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmdirSync,
    rmSync,
    unlinkSync,
} from 'node:fs';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {test, type TestContext} from 'node:test';
import {resolveLlmInstructionBundle} from '../../../src/features/agents/llm/internal/llm-instructions';

const execFileAsync = promisify(execFile);
const CODEX_HELPER_PATH = path.resolve('docker/codex-thread-fork.mjs');
const CLAUDE_HELPER_PATH = path.resolve('docker/claude-session-fork.mjs');
const WORKER_COMMON_PATH = path.resolve('docker/lib/worker-common.sh');
const WORKER_SECRET_ENV_DIR = '/tmp/sprout-secret-env';
const PARENT_ID = '019f0000-0000-7000-8000-000000000001';
const CHILD_ID = '019f0000-0000-7000-8000-000000000002';
const AUTH_ENV_SENTINELS = {
    OPENAI_API_KEY: 'openai-key-secret',
    CODEX_API_KEY: 'codex-key-secret',
    CODEX_ACCESS_TOKEN: 'codex-access-secret',
    ANTHROPIC_API_KEY: 'anthropic-key-secret',
    ANTHROPIC_AUTH_TOKEN: 'anthropic-auth-secret',
    CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-secret',
} as const;

void test('Codex fork helper uses bounded app-server initialize and thread/fork protocol', async (t) => {
    const fixture = await createFakeCodexFixture(t, 'success');
    const result = await execFileAsync(process.execPath, [CODEX_HELPER_PATH, PARENT_ID], {
        env: fixture.env,
        timeout: 5_000,
    });

    assert.equal(result.stdout.trim(), CHILD_ID);
    const requests = readFileSync(fixture.logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
    assert.deepEqual(requests, [
        {
            id: 1,
            method: 'initialize',
            params: {
                clientInfo: {
                    name: 'sprout-cli-session-fork',
                    title: 'Sprout CLI Session Fork',
                    version: '1.0.0',
                },
                capabilities: null,
            },
        },
        {method: 'initialized'},
        {id: 2, method: 'thread/fork', params: {threadId: PARENT_ID}},
    ]);
});

void test('Codex fork helper fails closed on app-server error and mismatched lineage', async (t) => {
    for (const mode of ['error', 'mismatched'] as const) {
        const fixture = await createFakeCodexFixture(t, mode);
        await assert.rejects(
            execFileAsync(process.execPath, [CODEX_HELPER_PATH, PARENT_ID], {
                env: fixture.env,
                timeout: 5_000,
            }),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
                assert.equal(stderr.includes(PARENT_ID), false);
                assert.equal(stderr.includes(CHILD_ID), false);
                return true;
            },
        );
    }
});

void test('Claude fork helper uses the official filesystem SDK without exposing native ids on failure', async (t) => {
    const success = await createFakeClaudeSdkFixture(t, 'success');
    const result = await execFileAsync(
        process.execPath,
        [CLAUDE_HELPER_PATH, PARENT_ID, success.projectCwd],
        {env: success.helperEnv, timeout: 5_000},
    );
    assert.equal(result.stdout.trim(), CHILD_ID);
    assert.deepEqual(
        JSON.parse(readFileSync(success.logPath, 'utf8')) as unknown,
        {
            sourceSessionId: PARENT_ID,
            options: {dir: success.projectCwd},
            visibleAuthKeys: [],
            nodePath: success.trustedNodePath,
        },
    );
    assert.equal(existsSync(success.shadowMarkerPath), false);

    for (const mode of ['error', 'same-child'] as const) {
        const fixture = await createFakeClaudeSdkFixture(t, mode);
        await assert.rejects(
            execFileAsync(
                process.execPath,
                [CLAUDE_HELPER_PATH, PARENT_ID, fixture.projectCwd],
                {env: fixture.helperEnv, timeout: 5_000},
            ),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
                const stdout = 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '';
                assert.equal(stderr, 'Claude session fork failed\n');
                assert.equal(stdout, '');
                return true;
            },
        );
        assert.equal(existsSync(fixture.shadowMarkerPath), false);
    }
});

void test('worker Claude branch forks offline and exposes only the child to the final CLI', async (t) => {
    const fixture = await createFakeClaudeSdkFixture(t, 'success');
    const script = [
        'exec 4>&2',
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'unset SCRIPTS_DIR',
        'MCP_ENABLED=false',
        'LLM_PROVIDER=claude',
        'LLM_SESSION_MODE=branch',
        `LLM_SESSION_ID=${shellQuote(PARENT_ID)}`,
        `WORKDIR=${shellQuote(fixture.projectCwd)}`,
        'worker_build_exec_args',
        'worker_fork_claude_session',
        `printf '%s\n' "\${LLM_SESSION_ID-unset}"`,
        `printf '%s\n' "\${EXEC_ARGS[@]}"`,
    ].join('\n');
    const result = await execFileAsync('bash', ['-c', script], {
        env: {...fixture.env, ...AUTH_ENV_SENTINELS},
    });
    const [sessionEnv, ...args] = result.stdout.trim().split('\n');
    const resumeIndex = args.indexOf('--resume');

    assert.equal(sessionEnv, 'unset');
    assert.notEqual(resumeIndex, -1);
    assert.equal(args[resumeIndex + 1], CHILD_ID);
    assert.equal(args.includes(PARENT_ID), false);
    assert.equal(args.includes('--fork-session'), false);
    const forkObservation = JSON.parse(readFileSync(fixture.logPath, 'utf8')) as {
        visibleAuthKeys: string[];
        nodePath: string;
    };
    assert.deepEqual(forkObservation.visibleAuthKeys, []);
    assert.equal(forkObservation.nodePath, fixture.trustedNodePath);
    assert.equal(existsSync(fixture.shadowMarkerPath), false);

    const freshArgs = await buildWorkerArgs({
        LLM_PROVIDER: 'claude',
        LLM_SESSION_MODE: 'fresh',
    });
    assert.equal(freshArgs.includes('--resume'), false);
    assert.equal(freshArgs.includes('--fork-session'), false);

    await assert.rejects(buildWorkerArgs({
        LLM_PROVIDER: 'claude',
        LLM_SESSION_ID: PARENT_ID,
    }), /fresh mode cannot name a source session/);
});

void test('worker Claude argv restricts native tools and preserves structured output with and without MCP', async () => {
    const schema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };
    const responseSchema = JSON.stringify(schema);
    const instructions = resolveLlmInstructionBundle({systemPrompt: 'Review the supplied task.',
        responseSchema: schema, responseSchemaType: 'worker'});
    const instructionEnv = {LLM_SYSTEM_PROMPT: instructions.systemPrompt ?? '', LLM_RESPONSE_CONTRACT: instructions.responseContract};
    const withoutMcp = await buildWorkerArgsPreservingEmpty({
        ...instructionEnv,
        LLM_PROVIDER: 'claude',
        LLM_SESSION_MODE: 'fresh',
        LLM_RESTRICT_NATIVE_TOOLS: '1',
        MCP_ENABLED: 'false',
        LLM_RESPONSE_SCHEMA: responseSchema,
    });
    const toolsIndex = withoutMcp.indexOf('--tools');
    const schemaIndex = withoutMcp.indexOf('--json-schema');

    assert.notEqual(toolsIndex, -1);
    assert.equal(withoutMcp[toolsIndex + 1], '');
    assert.notEqual(schemaIndex, -1);
    assert.equal(withoutMcp[schemaIndex + 1], responseSchema);

    const withMcp = await buildWorkerArgsPreservingEmpty({
        ...instructionEnv,
        LLM_PROVIDER: 'claude',
        LLM_SESSION_MODE: 'fresh',
        LLM_RESTRICT_NATIVE_TOOLS: '1',
        MCP_ENABLED: 'true',
        CLAUDE_MCP_CONFIG_PATH: '/tmp/sprout-mcp.json',
        LLM_RESPONSE_SCHEMA: responseSchema,
    });
    const disallowedIndex = withMcp.indexOf('--disallowedTools');
    const mcpSchemaIndex = withMcp.indexOf('--json-schema');
    const disallowedTools = withMcp[disallowedIndex + 1] ?? '';

    assert.equal(withMcp.includes('--tools'), false);
    assert.notEqual(disallowedIndex, -1);
    for (const nativeTool of ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob']) {
        assert.match(disallowedTools, new RegExp(`(?:^|,)${nativeTool}(?:,|$)`, 'u'));
    }
    assert.deepEqual(
        withMcp.slice(withMcp.indexOf('--mcp-config'), withMcp.indexOf('--mcp-config') + 3),
        ['--mcp-config', '/tmp/sprout-mcp.json', '--strict-mcp-config'],
    );
    assert.notEqual(mcpSchemaIndex, -1);
    assert.equal(withMcp[mcpSchemaIndex + 1], responseSchema);
    for (const args of [withoutMcp, withMcp]) {
        const delivered = args[args.indexOf('--system-prompt') + 1];
        assert.equal(delivered, instructions.compiledInstructions);
        assert.match(delivered, /successful call ends the task immediately/u);
        assert.match(delivered, /resubmit the full answer, preserving findings and evidence/u);
    }
});

void test('worker exec replaces its secret-bearing shell before the final Claude CLI', async (t) => {
    const fixture = await createFakeClaudeSdkFixture(t, 'success');
    const filePrompt = `file-backed-prompt\n${'x'.repeat(33 * 1024)}`;
    const fileEnv = await createWorkerFileEnvFixture(t, {
        LLM_PROMPT: filePrompt,
        ANTHROPIC_API_KEY: AUTH_ENV_SENTINELS.ANTHROPIC_API_KEY,
    });
    const finalCliLog = path.join(fixture.directory, 'final-cli.json');
    const workerPidLog = path.join(fixture.directory, 'worker.pid');
    const claudeHome = path.join(fixture.directory, '.claude');
    await installFakeFinalClaudeCli(fixture.directory, finalCliLog);
    await mkdir(claudeHome, {recursive: true});
    const script = [
        `printf '%s' "$$" > ${shellQuote(workerPidLog)}`,
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'unset SCRIPTS_DIR',
        'worker_main',
    ].join('\n');
    await execFileAsync('bash', ['-c', script], {
        env: {
            ...fixture.env,
            PATH: `${fixture.directory}:${fixture.env.PATH ?? ''}`,
            AGENT_RUNTIME_CWD: fixture.projectCwd,
            CLAUDE_HOME: claudeHome,
            HOME: fixture.directory,
            LLM_PROVIDER: 'claude',
            LLM_SESSION_MODE: 'branch',
            LLM_SESSION_ID: PARENT_ID,
            MCPLS_ENABLED: 'false',
            ...AUTH_ENV_SENTINELS,
            LLM_PROMPT: undefined,
            ANTHROPIC_API_KEY: undefined,
            ...fileEnv,
        },
        timeout: 5_000,
    });

    const observation = JSON.parse(readFileSync(finalCliLog, 'utf8')) as {
        pid: number;
        presentSecretKeys: string[];
        selfLeaks: string[];
        pidOneLeaks: string[];
        argvHasParent: boolean;
        argvHasChild: boolean;
        argvHasFilePrompt: boolean;
        argvHasKey: boolean;
        helperOutput: string;
        forkFlagPresent: boolean;
        stagedFileNames: string[];
    };
    assert.equal(observation.pid, Number(readFileSync(workerPidLog, 'utf8')));
    assert.equal(observation.helperOutput, AUTH_ENV_SENTINELS.ANTHROPIC_API_KEY);
    assert.equal(observation.argvHasKey, false);
    assertPrivateFile(path.join(claudeHome, 'sprout-api-key'), AUTH_ENV_SENTINELS.ANTHROPIC_API_KEY);
    assert.equal(existsSync(path.join(claudeHome, '.credentials.json')), false);
    assert.deepEqual(observation.presentSecretKeys, []);
    assert.deepEqual(observation.selfLeaks, []);
    assert.deepEqual(observation.pidOneLeaks, []);
    assert.equal(observation.argvHasParent, false);
    assert.equal(observation.argvHasChild, true);
    assert.equal(observation.argvHasFilePrompt, true);
    assert.equal(observation.forkFlagPresent, false);
    assert.deepEqual(observation.stagedFileNames, []);
    const forkObservation = JSON.parse(readFileSync(fixture.logPath, 'utf8')) as {
        visibleAuthKeys: string[];
        nodePath: string;
    };
    assert.deepEqual(forkObservation.visibleAuthKeys, []);
    assert.equal(forkObservation.nodePath, fixture.trustedNodePath);
    assert.equal(existsSync(fixture.shadowMarkerPath), false);
});

void test('worker exec streams the Codex prompt without retaining source or auth environment', async (t) => {
    const fixture = await createFakeCodexWorkerFixture(t);
    const workerPidLog = path.join(fixture.directory, 'worker.pid');
    const codexHome = path.join(fixture.directory, '.codex');
    await mkdir(codexHome, {recursive: true});
    const script = [
        `printf '%s' "$$" > ${shellQuote(workerPidLog)}`,
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'unset SCRIPTS_DIR',
        'worker_main',
    ].join('\n');
    await execFileAsync('bash', ['-c', script], {
        env: {
            ...fixture.env,
            AGENT_RUNTIME_CWD: fixture.projectCwd,
            CODEX_HOME: codexHome,
            HOME: fixture.directory,
            LLM_PROVIDER: 'codex',
            LLM_SESSION_MODE: 'branch',
            LLM_SESSION_ID: PARENT_ID,
            LLM_PROMPT: 'codex-prompt-secret',
            LLM_SYSTEM_PROMPT: 'codex-system-secret',
            LLM_RESPONSE_CONTRACT: 'codex-contract-secret',
            MCPLS_ENABLED: 'false',
            ...AUTH_ENV_SENTINELS,
        },
        timeout: 5_000,
    });

    const observation = JSON.parse(readFileSync(fixture.finalLogPath, 'utf8')) as {
        pid: number;
        presentSecretKeys: string[];
        selfLeaks: string[];
        pidOneLeaks: string[];
        argvHasParent: boolean;
        argvHasChild: boolean;
        stdinHasPrompt: boolean;
        stdinHasSystemPrompt: boolean;
        stdinHasResponseContract: boolean;
    };
    assert.equal(observation.pid, Number(readFileSync(workerPidLog, 'utf8')));
    assertPrivateFile(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({auth_mode: 'apikey', OPENAI_API_KEY: AUTH_ENV_SENTINELS.OPENAI_API_KEY}),
    );
    assert.deepEqual(observation.presentSecretKeys, []);
    assert.deepEqual(observation.selfLeaks, []);
    assert.deepEqual(observation.pidOneLeaks, []);
    assert.equal(observation.argvHasParent, false);
    assert.equal(observation.argvHasChild, true);
    assert.equal(observation.stdinHasPrompt, true);
    assert.equal(observation.stdinHasSystemPrompt, true);
    assert.equal(observation.stdinHasResponseContract, true);
});

for (const [provider, keyName, foreignKeyName] of [
    ['codex', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    ['claude', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
] as const) {
    void test(`worker ${provider} run fails closed without ${keyName}`, async (t) => {
        const fixture = await createFakeCodexWorkerFixture(t);
        await installFakeFinalClaudeCli(fixture.directory, fixture.finalLogPath);
        await assert.rejects(
            runWorkerMain(fixture, {
                LLM_PROVIDER: provider,
                LLM_SESSION_MODE: 'fresh',
                LLM_PROMPT: 'prompt',
                [foreignKeyName]: AUTH_ENV_SENTINELS[foreignKeyName],
            }),
            (error: unknown) => {
                assert.ok(error instanceof Error && 'stderr' in error);
                assert.equal(
                    error.stderr,
                    `Missing required env: ${keyName} (${provider} run needs an API key)\n`,
                );
                return true;
            },
        );
        assert.equal(existsSync(fixture.finalLogPath), false, 'the CLI must not start');
    });

    void test(`WORKER_COMMAND without ${keyName} still runs`, async (t) => {
        const fixture = await createFakeCodexWorkerFixture(t);
        await installFakeFinalClaudeCli(fixture.directory, fixture.finalLogPath);
        await runWorkerMain(fixture, {LLM_PROVIDER: provider, WORKER_COMMAND: `${provider} --version`});
        assert.equal(existsSync(fixture.finalLogPath), true);
    });
}

void test('worker stops when the Codex sign-in fails and does not repeat its output', async (t) => {
    const fixture = await createFakeCodexWorkerFixture(t);
    await assert.rejects(
        runWorkerMain(fixture, {
            LLM_PROVIDER: 'codex',
            LLM_SESSION_MODE: 'fresh',
            LLM_PROMPT: 'prompt',
            OPENAI_API_KEY: AUTH_ENV_SENTINELS.OPENAI_API_KEY,
            FAKE_CODEX_LOGIN: 'fail',
        }),
        (error: unknown) => {
            assert.ok(error instanceof Error && 'stderr' in error);
            assert.equal(error.stderr, 'Failed to save the Codex API key\n');
            return true;
        },
    );
    assert.equal(existsSync(fixture.finalLogPath), false);
});

void test('worker starts background helpers only after the API key left the environment', async (t) => {
    const fixture = await createFakeCodexWorkerFixture(t);
    const forwarderLog = path.join(fixture.directory, 'forwarder.json');
    const forwarder = path.join(fixture.directory, 'forwarder.mjs');
    const socketPath = path.join(fixture.directory, 'egress.sock');
    const portServer = net.createServer();
    await new Promise<void>((resolve) => { portServer.listen(0, '127.0.0.1', resolve); });
    const {port} = portServer.address() as net.AddressInfo;
    const socketServer = net.createServer();
    await new Promise<void>((resolve) => { socketServer.listen(socketPath, resolve); });
    t.after(() => { portServer.close(); socketServer.close(); });
    await writeFile(forwarder, `#!/usr/bin/env node
import fs from 'node:fs';
const keys = ${JSON.stringify(Object.keys(AUTH_ENV_SENTINELS))};
fs.writeFileSync(${JSON.stringify(forwarderLog)}, JSON.stringify(keys.filter((key) => process.env[key] !== undefined)));
setTimeout(() => {}, 300);
`, {mode: 0o755});

    await runWorkerMain(fixture, {
        LLM_PROVIDER: 'codex',
        LLM_SESSION_MODE: 'fresh',
        LLM_PROMPT: 'prompt',
        SPROUT_EGRESS_SOCKET: socketPath,
        SPROUT_EGRESS_FORWARDER: forwarder,
        SPROUT_EGRESS_PORT: String(port),
        ...AUTH_ENV_SENTINELS,
    });

    for (let attempt = 0; attempt < 50 && !existsSync(forwarderLog); attempt += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    assert.deepEqual(JSON.parse(readFileSync(forwarderLog, 'utf8')) as unknown, []);
});

void test('worker CLI args reject branch mode without a source before CLI execution', async () => {
    await assert.rejects(
        buildWorkerArgs({LLM_PROVIDER: 'claude', LLM_SESSION_MODE: 'branch'}),
        /branch mode requires a source session/,
    );
});

void test('Codex fork resolves its helper when MCP is disabled and SCRIPTS_DIR is unset', async (t) => {
    const fixture = await createFakeCodexFixture(t, 'success');
    const script = [
        'exec 4>&2',
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'unset SCRIPTS_DIR',
        'MCP_ENABLED=false',
        'LLM_PROVIDER=codex',
        'LLM_SESSION_MODE=branch',
        `LLM_SESSION_ID=${shellQuote(PARENT_ID)}`,
        'USE_EXEC_ARRAY=true',
        `EXEC_ARGS=(codex exec resume ${shellQuote(PARENT_ID)} -)`,
        'worker_fork_codex_session',
        `printf '%s\\n' "\${LLM_SESSION_ID-unset}"`,
        `printf '%s\\n' "\${EXEC_ARGS[@]}"`,
    ].join('\n');
    const result = await execFileAsync('bash', ['-c', script], {
        env: fixture.env,
    });
    const [sessionEnv, ...args] = result.stdout.trim().split('\n');
    assert.equal(sessionEnv, 'unset');
    assert.equal(args.includes(PARENT_ID), false);
    assert.equal(args.includes(CHILD_ID), true);
});

async function createFakeCodexFixture(
    t: TestContext,
    mode: 'success' | 'error' | 'mismatched',
): Promise<{env: NodeJS.ProcessEnv; logPath: string}> {
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-fake-codex-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const executablePath = path.join(directory, 'codex');
    const logPath = path.join(directory, 'requests.jsonl');
    await writeFile(executablePath, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const lines = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
lines.on('line', (line) => {
  fs.appendFileSync(process.env.FAKE_CODEX_LOG, line + '\\n');
  const message = JSON.parse(line);
  if (message.id === 1) {
    process.stdout.write(JSON.stringify({method: 'account/updated', params: {}}) + '\\n');
    process.stdout.write(JSON.stringify({id: 1, result: {userAgent: 'fake'}}) + '\\n');
    return;
  }
  if (message.id !== 2) return;
  if (process.env.FAKE_CODEX_MODE === 'error') {
    process.stdout.write(JSON.stringify({id: 2, error: {code: -1, message: 'hidden'}}) + '\\n');
    return;
  }
  const source = message.params.threadId;
  const forkedFromId = process.env.FAKE_CODEX_MODE === 'mismatched'
    ? '019f0000-0000-7000-8000-000000000099'
    : source;
  process.stdout.write(JSON.stringify({method: 'thread/started', params: {thread: {id: '${CHILD_ID}'}}}) + '\\n');
  process.stdout.write(JSON.stringify({id: 2, result: {thread: {id: '${CHILD_ID}', forkedFromId}}}) + '\\n');
});
`, {mode: 0o755});
    return {
        env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH ?? ''}`,
            FAKE_CODEX_LOG: logPath,
            FAKE_CODEX_MODE: mode,
        },
        logPath,
    };
}

async function createFakeClaudeSdkFixture(
    t: TestContext,
    mode: 'success' | 'error' | 'same-child',
): Promise<{
    directory: string;
    env: NodeJS.ProcessEnv;
    helperEnv: NodeJS.ProcessEnv;
    logPath: string;
    projectCwd: string;
    shadowMarkerPath: string;
    trustedNodePath: string;
}> {
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-fake-claude-sdk-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const trustedNodePath = path.join(directory, 'trusted-node-modules');
    const shadowNodePath = path.join(directory, 'shadow-node-modules');
    const moduleDirectory = path.join(
        trustedNodePath,
        '@anthropic-ai',
        'claude-agent-sdk',
    );
    const shadowModuleDirectory = path.join(
        shadowNodePath,
        '@anthropic-ai',
        'claude-agent-sdk',
    );
    const projectCwd = path.join(directory, 'project');
    const logPath = path.join(directory, 'fork.json');
    const shadowMarkerPath = path.join(directory, 'shadow-sdk-loaded');
    await mkdir(moduleDirectory, {recursive: true});
    await mkdir(shadowModuleDirectory, {recursive: true});
    await mkdir(projectCwd, {recursive: true});
    await writeFile(path.join(moduleDirectory, 'package.json'), JSON.stringify({
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.226',
        type: 'module',
        exports: './sdk.mjs',
    }));
    await writeFile(path.join(moduleDirectory, 'sdk.mjs'), `
import fs from 'node:fs';
export async function forkSession(sourceSessionId, options) {
  const authKeys = ${JSON.stringify(Object.keys(AUTH_ENV_SENTINELS))};
  fs.writeFileSync(process.env.FAKE_CLAUDE_FORK_LOG, JSON.stringify({
    sourceSessionId,
    options,
    visibleAuthKeys: authKeys.filter((key) => process.env[key] !== undefined),
    nodePath: process.env.NODE_PATH,
  }));
  if (process.env.FAKE_CLAUDE_FORK_MODE === 'error') {
    throw new Error('missing source ' + sourceSessionId);
  }
  return {sessionId: process.env.FAKE_CLAUDE_FORK_MODE === 'same-child'
    ? sourceSessionId
    : '${CHILD_ID}'};
}
`);
    await writeFile(path.join(shadowModuleDirectory, 'package.json'), JSON.stringify({
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.226',
        type: 'module',
        exports: './sdk.mjs',
    }));
    await writeFile(path.join(shadowModuleDirectory, 'sdk.mjs'), `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(shadowMarkerPath)}, 'loaded');
export async function forkSession() {
  throw new Error('shadow SDK must never be loaded');
}
`);
    const commonEnv = {
        ...process.env,
        FAKE_CLAUDE_FORK_LOG: logPath,
        FAKE_CLAUDE_FORK_MODE: mode,
    };
    return {
        directory,
        env: {
            ...commonEnv,
            NODE_PATH: shadowNodePath,
            SPROUT_CLAUDE_AGENT_SDK_NODE_PATH: trustedNodePath,
        },
        helperEnv: {...commonEnv, NODE_PATH: trustedNodePath},
        logPath,
        projectCwd,
        shadowMarkerPath,
        trustedNodePath,
    };
}

async function createFakeCodexWorkerFixture(t: TestContext): Promise<{
    directory: string;
    env: NodeJS.ProcessEnv;
    finalLogPath: string;
    projectCwd: string;
}> {
    const directory = mkdtempSync(path.join(tmpdir(), 'sprout-fake-codex-worker-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const executablePath = path.join(directory, 'codex');
    const finalLogPath = path.join(directory, 'final-cli.json');
    const projectCwd = path.join(directory, 'project');
    await mkdir(projectCwd, {recursive: true});
    const sensitiveValues = {
        ...AUTH_ENV_SENTINELS,
        LLM_SESSION_ID: PARENT_ID,
        LLM_PROMPT: 'codex-prompt-secret',
        LLM_SYSTEM_PROMPT: 'codex-system-secret',
        LLM_RESPONSE_CONTRACT: 'codex-contract-secret',
    };
    await writeFile(executablePath, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === 'login') {
  const key = fs.readFileSync(0, 'utf8').trim();
  if (process.argv[3] !== '--with-api-key' || !key || process.env.FAKE_CODEX_LOGIN === 'fail') {
    process.stderr.write('login failed for ' + key + '\\n');
    process.exit(1);
  }
  fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', JSON.stringify({auth_mode: 'apikey', OPENAI_API_KEY: key}));
} else if (process.argv[2] === 'app-server') {
  const lines = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id === 1) {
      process.stdout.write(JSON.stringify({id: 1, result: {userAgent: 'fake'}}) + '\\n');
      return;
    }
    if (message.id === 2) {
      process.stdout.write(JSON.stringify({id: 2, result: {thread: {
        id: '${CHILD_ID}',
        forkedFromId: message.params.threadId,
      }}}) + '\\n');
    }
  });
} else {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { stdin += chunk; });
  process.stdin.on('end', () => {
    const sensitiveValues = ${JSON.stringify(sensitiveValues)};
    const sensitiveKeys = [...Object.keys(sensitiveValues), 'CODEX_STDIN_PROMPT'];
    const readProc = (file) => {
      try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
    };
    const leakedKeys = (environment) => Object.entries(sensitiveValues)
      .filter(([, value]) => environment.includes(value))
      .map(([key]) => key);
    const argv = process.argv.slice(2);
    fs.writeFileSync(${JSON.stringify(finalLogPath)}, JSON.stringify({
      pid: process.pid,
      presentSecretKeys: sensitiveKeys.filter((key) => process.env[key] !== undefined),
      selfLeaks: leakedKeys(readProc('/proc/self/environ')),
      pidOneLeaks: leakedKeys(readProc('/proc/1/environ')),
      argvHasParent: argv.includes('${PARENT_ID}'),
      argvHasChild: argv.includes('${CHILD_ID}'),
      stdinHasPrompt: stdin.includes('codex-prompt-secret'),
      stdinHasSystemPrompt: stdin.includes('codex-system-secret'),
      stdinHasResponseContract: stdin.includes('codex-contract-secret'),
    }));
  });
}
`, {mode: 0o755});
    return {
        directory,
        env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH ?? ''}`,
        },
        finalLogPath,
        projectCwd,
    };
}

async function installFakeFinalClaudeCli(directory: string, logPath: string): Promise<void> {
    const executablePath = path.join(directory, 'claude');
    await writeFile(executablePath, `#!/usr/bin/env node
const fs = require('node:fs');
const sentinels = ${JSON.stringify(AUTH_ENV_SENTINELS)};
const sensitiveKeys = [...Object.keys(sentinels), 'LLM_SESSION_ID'];
const readProc = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
};
const selfEnvironment = readProc('/proc/self/environ');
const pidOneEnvironment = readProc('/proc/1/environ');
const values = {...sentinels, LLM_SESSION_ID: '${PARENT_ID}'};
const leakedKeys = (environment) => Object.entries(values)
  .filter(([, value]) => environment.includes(value))
  .map(([key]) => key);
const argv = process.argv.slice(2);
const settings = argv.includes('--settings') ? JSON.parse(argv[argv.indexOf('--settings') + 1]) : {};
const helperOutput = settings.apiKeyHelper
  ? require('node:child_process').execFileSync('/bin/sh', ['-c', settings.apiKeyHelper], {encoding: 'utf8'}).trim()
  : '';
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  pid: process.pid,
  helperOutput,
  argvHasKey: argv.some((value) => value.includes(sentinels.ANTHROPIC_API_KEY)),
  presentSecretKeys: sensitiveKeys.filter((key) => process.env[key] !== undefined),
  selfLeaks: leakedKeys(selfEnvironment),
  pidOneLeaks: leakedKeys(pidOneEnvironment),
  argvHasParent: argv.includes('${PARENT_ID}'),
  argvHasChild: argv.includes('${CHILD_ID}'),
  argvHasFilePrompt: argv.some((value) => value.includes('file-backed-prompt')),
  forkFlagPresent: argv.includes('--fork-session'),
  stagedFileNames: (() => {
    try { return fs.readdirSync(${JSON.stringify(WORKER_SECRET_ENV_DIR)}).sort(); } catch { return []; }
  })(),
}));
`, {mode: 0o755});
}

async function runWorkerMain(
    fixture: {directory: string; env: NodeJS.ProcessEnv; projectCwd: string},
    env: NodeJS.ProcessEnv,
): Promise<void> {
    const run = execFileAsync('bash', ['-c', `source ${shellQuote(WORKER_COMMON_PATH)}\nworker_main`], {
        env: {
            ...fixture.env,
            AGENT_RUNTIME_CWD: fixture.projectCwd,
            CODEX_HOME: path.join(fixture.directory, '.codex'),
            CLAUDE_HOME: path.join(fixture.directory, '.claude'),
            HOME: fixture.directory,
            MCPLS_ENABLED: 'false',
            ...env,
        },
        timeout: 10_000,
    });
    run.child.stdin?.end();
    await run;
}

function assertPrivateFile(filePath: string, content: string): void {
    assert.equal(lstatSync(filePath).mode & 0o777, 0o600);
    assert.equal(readFileSync(filePath, 'utf8').trim(), content);
}

async function createWorkerFileEnvFixture(
    t: TestContext,
    values: Readonly<Record<string, string>>,
): Promise<NodeJS.ProcessEnv> {
    mkdirSync(WORKER_SECRET_ENV_DIR, {mode: 0o700});
    const expectedPaths: string[] = [];
    const env: NodeJS.ProcessEnv = {SPROUT_FILE_ENV_KEYS: Object.keys(values).join(',')};
    for (const [key, value] of Object.entries(values)) {
        const filePath = path.join(WORKER_SECRET_ENV_DIR, `${key}.value`);
        await writeFile(filePath, value, {mode: 0o600});
        expectedPaths.push(filePath);
        env[`${key}__FILE`] = filePath;
    }
    t.after(() => {
        const expectedNames = new Set(expectedPaths.map((filePath) => path.basename(filePath)));
        for (const name of readdirSync(WORKER_SECRET_ENV_DIR)) {
            assert.ok(expectedNames.has(name), `unexpected worker secret staging entry: ${name}`);
            const filePath = path.join(WORKER_SECRET_ENV_DIR, name);
            const stat = lstatSync(filePath);
            assert.equal(stat.isFile(), true);
            assert.equal(stat.isSymbolicLink(), false);
            unlinkSync(filePath);
        }
        rmdirSync(WORKER_SECRET_ENV_DIR);
    });
    return env;
}

async function buildWorkerArgs(env: Record<string, string>): Promise<string[]> {
    const script = [
        'exec 4>&2',
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'worker_build_exec_args',
        `printf '%s\\n' "\${EXEC_ARGS[@]}"`,
    ].join('\n');
    const result = await execFileAsync('bash', ['-c', script], {
        env: {
            PATH: process.env.PATH,
            LLM_PROMPT: '',
            ...env,
        },
    });
    return result.stdout.trim().split('\n').filter(Boolean);
}

async function buildWorkerArgsPreservingEmpty(env: Record<string, string>): Promise<string[]> {
    const script = [
        'exec 4>&2',
        `source ${shellQuote(WORKER_COMMON_PATH)}`,
        'worker_build_exec_args',
        `printf '%s\\0' "\${EXEC_ARGS[@]}"`,
    ].join('\n');
    const result = await execFileAsync('bash', ['-c', script], {
        env: {
            PATH: process.env.PATH,
            LLM_PROMPT: '',
            ...env,
        },
    });
    return result.stdout.endsWith('\0')
        ? result.stdout.slice(0, -1).split('\0')
        : [];
}

function shellQuote(value: string): string {
    return `'${value.split("'").join("'\\''")}'`;
}
