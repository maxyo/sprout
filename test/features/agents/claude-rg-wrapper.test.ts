import assert from 'node:assert/strict';
import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createConnection, createServer, type Server, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const WRAPPER = path.resolve('docker/claude-rg-wrapper.sh');

/**
 * The wrapper delegates to a real `rg`, which the agent-runtime image installs but a
 * developer machine may not have. Resolving it at module load turned a missing optional
 * tool into a hard suite failure with an opaque `status: 127`; skip with a named reason
 * instead. CI keeps running this because the image provides ripgrep.
 */
function resolveRealRg(): string | null {
  try {
    const found = execFileSync('/usr/bin/env', ['sh', '-c', 'command -v rg'], {
      encoding: 'utf8',
    }).trim();
    return found.length > 0 ? found : null;
  } catch {
    return null;
  }
}

const REAL_RG = resolveRealRg();

/** Non-null inside every test body; the suite skips when ripgrep is absent. */
const RG = (): string => REAL_RG ?? '';

type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

type SocketPair = {
  input: Socket;
  peer: Socket;
  server: Server;
};

void test('Claude rg wrapper searches the cwd instead of waiting on an open socket', {
  skip: REAL_RG === null ? 'ripgrep is not installed on this machine' : false,
}, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'sprout-claude-rg-'));
  writeFileSync(path.join(root, 'sample.ts'), 'if (quantity <= 0) throw new Error();\n');
  const pair = await createSocketPair(root);
  t.after(() => {
    closeSocketPair(pair);
    rmSync(root, {recursive: true, force: true});
  });

  const child = spawn('/bin/sh', [WRAPPER, '-t', 'ts', '< 0|<= 0|> 0|>= 0', '--no-heading', '-n'], {
    cwd: root,
    env: {...process.env, SPROUT_RG_BINARY: RG(), CLAUDECODE: '1'},
    stdio: [pair.input, 'pipe', 'pipe'],
  });
  const result = await collectResult(child);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^sample\.ts:1:/m);
});

void test('Claude rg wrapper preserves a real stdin pipe', {
  skip: REAL_RG === null ? 'ripgrep is not installed on this machine' : false,
}, async () => {
  const child = spawn('/bin/sh', [
    '-c',
    'printf "needle\\nother\\n" | /bin/sh "$1" "$2"',
    'claude-rg-wrapper-test',
    WRAPPER,
    'needle',
  ], {
    env: {...process.env, SPROUT_RG_BINARY: RG(), CLAUDECODE: '1'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await collectResult(child);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'needle\n');
});

void test('rg wrapper leaves non-Claude socket stdin unchanged', {
  skip: REAL_RG === null ? 'ripgrep is not installed on this machine' : false,
}, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'sprout-rg-socket-'));
  const pair = await createSocketPair(root);
  t.after(() => {
    closeSocketPair(pair);
    rmSync(root, {recursive: true, force: true});
  });

  const env = {...process.env};
  delete env.CLAUDECODE;
  env.SPROUT_RG_BINARY = RG();
  const child = spawn('/bin/sh', [WRAPPER, 'needle'], {
    cwd: root,
    env,
    stdio: [pair.input, 'pipe', 'pipe'],
  });
  pair.peer.end('needle\nother\n');
  const result = await collectResult(child);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'needle\n');
});

async function createSocketPair(root: string): Promise<SocketPair> {
  const socketPath = path.join(root, 'stdin.sock');
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  const inputPromise = new Promise<Socket>((resolve) => server.once('connection', resolve));
  const peer = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    peer.once('connect', resolve);
    peer.once('error', reject);
  });
  return {input: await inputPromise, peer, server};
}

function closeSocketPair(pair: SocketPair): void {
  pair.input.destroy();
  pair.peer.destroy();
  pair.server.close();
}

async function collectResult(child: ChildProcess): Promise<CommandResult> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

  return await new Promise<CommandResult>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('rg wrapper command timed out'));
    }, 2_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}
