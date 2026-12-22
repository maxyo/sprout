import {spawn} from 'node:child_process';

export function runCommand(
    command: string,
    args: string[],
    options: {cwd: string; quiet?: boolean; env?: NodeJS.ProcessEnv},
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: options.cwd,
            stdio: options.quiet ? 'ignore' : 'inherit',
            env: options.env,
        });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`${command} failed with code=${String(code)} signal=${String(signal)}`));
        });
    });
}

export function commandOutput(
    command: string,
    args: string[],
    options: {cwd: string; env?: NodeJS.ProcessEnv; maxBytes?: number},
): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe']});
        let output = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { output += chunk; });
        child.stderr.on('data', (chunk: string) => { output += chunk; });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
            if (Buffer.byteLength(output) > maxBytes) {
                reject(new Error(`${command} output exceeded ${maxBytes} bytes`));
            } else if (code === 0) {
                resolve(output);
            } else {
                reject(new Error(
                    `${command} failed with code=${String(code)} signal=${String(signal)}: ${output.slice(-4_000)}`,
                ));
            }
        });
    });
}

export async function commandSucceeds(command: string, args: string[], cwd: string): Promise<boolean> {
    try {
        await runCommand(command, args, {cwd, quiet: true});
        return true;
    } catch {
        return false;
    }
}
