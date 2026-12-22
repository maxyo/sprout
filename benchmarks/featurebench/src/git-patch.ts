import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {GitLabStub} from './client';
import {commandOutput, runCommand} from './process';
import {GITLAB_CA_PATH, REPOSITORY_ROOT} from './paths';

export async function readStubPatch(
    stub: GitLabStub,
    sourceBranch: string,
    targetBranch: string,
    accessToken: string,
): Promise<string> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-fb-patch-'));
    const mirror = path.join(root, 'repository.git');
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSL_CAINFO: GITLAB_CA_PATH,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${accessToken}`).toString('base64')}`,
    };
    const remote = `${stub.baseUrl}/${stub.projectPath}.git`;
    try {
        await runCommand('git', ['clone', '--mirror', remote, mirror], {
            cwd: REPOSITORY_ROOT,
            quiet: true,
            env: environment,
        });
        await runCommand('git', ['check-ref-format', '--branch', sourceBranch], {
            cwd: REPOSITORY_ROOT, quiet: true,
        });
        await runCommand('git', ['check-ref-format', '--branch', targetBranch], {
            cwd: REPOSITORY_ROOT, quiet: true,
        });
        return await commandOutput('git', [
            '--git-dir', mirror,
            'diff', '--binary', '--full-index', '--no-ext-diff',
            `refs/heads/${targetBranch}`, `refs/heads/${sourceBranch}`, '--',
        ], {cwd: REPOSITORY_ROOT, env: environment, maxBytes: 64 * 1024 * 1024});
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
}
