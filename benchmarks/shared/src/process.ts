import {spawn} from 'node:child_process';

export type RunCommandOptions = {
    cwd?: string;
    env?: Readonly<Record<string, string>>;
    timeoutMs?: number;
    input?: string;
};

export type CommandResult = {
    code: number;
    stdout: string;
    stderr: string;
};

const MAX_CAPTURED_BYTES = 200_000;

export function runCommand(
    file: string,
    args: readonly string[],
    options: RunCommandOptions = {},
): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(file, [...args], {
            ...(options.cwd === undefined ? {} : {cwd: options.cwd}),
            ...(options.env === undefined ? {} : {env: {...options.env}}),
            stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = options.timeoutMs === undefined
            ? null
            : setTimeout(() => {
                child.kill('SIGKILL');
                if (settled) return;
                settled = true;
                reject(new Error(
                    `${file} timed out after ${String(options.timeoutMs)}ms`
                    + `${stderr.length === 0 ? '' : `: ${tail(stderr)}`}`,
                ));
            }, options.timeoutMs);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            stdout = tail(stdout + chunk);
        });
        child.stderr?.on('data', (chunk: string) => {
            stderr = tail(stderr + chunk);
        });
        child.once('error', (error) => {
            if (timer !== null) clearTimeout(timer);
            if (settled) return;
            settled = true;
            reject(error);
        });
        child.once('close', (code, signal) => {
            if (timer !== null) clearTimeout(timer);
            if (settled) return;
            settled = true;
            resolve({
                code: code ?? (signal === null ? 1 : 128),
                stdout,
                stderr,
            });
        });
        if (options.input !== undefined && child.stdin !== null) {
            child.stdin.end(options.input);
        }
    });
}

export async function commandOutput(
    file: string,
    args: readonly string[],
    options: RunCommandOptions = {},
): Promise<string> {
    const result = await runCommand(file, args, options);
    if (result.code !== 0) {
        throw new Error(
            `${file} ${args.join(' ')} failed with code ${String(result.code)}: `
            + tail(result.stderr.length === 0 ? result.stdout : result.stderr),
        );
    }
    return result.stdout;
}

function tail(value: string): string {
    return value.length <= MAX_CAPTURED_BYTES ? value : value.slice(-MAX_CAPTURED_BYTES);
}
