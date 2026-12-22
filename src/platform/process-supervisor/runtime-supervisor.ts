import {fork} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {z} from 'zod';
import {RuntimeHeartbeatSchema} from './runtime-heartbeat';

const SupervisorOptionsSchema = z.object({
    startupTimeoutMs: z.number().int().positive().default(180_000),
    heartbeatTimeoutMs: z.number().int().positive().default(30_000),
    shutdownGraceMs: z.number().int().positive().default(15_000),
    checkIntervalMs: z.number().int().positive().default(1_000),
});

type SupervisorOptions = z.input<typeof SupervisorOptionsSchema>;
export type RuntimeSupervisorOutcome = Readonly<{
    exitCode: number;
    reason: 'child_exit' | 'child_error' | 'startup_timeout' | 'heartbeat_timeout' | 'shutdown';
    forced: boolean;
}>;

export function superviseRuntime(
    entrypoint: string,
    options: SupervisorOptions = {},
    onEvent: (event: string) => void = () => undefined,
): Readonly<{completion: Promise<RuntimeSupervisorOutcome>; stop: (signal: NodeJS.Signals) => void}> {
    const config = SupervisorOptionsSchema.parse(options);
    const child = fork(entrypoint, [], {stdio: ['inherit', 'inherit', 'inherit', 'ipc']});
    let lastHeartbeat = performance.now();
    let ready = false;
    let stopping: RuntimeSupervisorOutcome['reason'] | null = null;
    let forced = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let resolveCompletion: (outcome: RuntimeSupervisorOutcome) => void = () => undefined;
    const completion = new Promise<RuntimeSupervisorOutcome>((resolve) => { resolveCompletion = resolve; });

    const finish = (exitCode: number, reason: RuntimeSupervisorOutcome['reason']): void => {
        if (settled) return;
        settled = true;
        clearInterval(checkTimer);
        clearTimeout(killTimer);
        resolveCompletion({exitCode, reason, forced});
    };
    const stop = (signal: NodeJS.Signals, reason: RuntimeSupervisorOutcome['reason']): void => {
        if (settled || stopping !== null) return;
        stopping = reason;
        clearInterval(checkTimer);
        onEvent(`runtime_supervisor_stop reason=${reason} signal=${signal}`);
        child.kill(signal);
        killTimer = setTimeout(() => {
            if (settled) return;
            forced = true;
            onEvent(`runtime_supervisor_kill reason=${reason}`);
            child.kill('SIGKILL');
        }, config.shutdownGraceMs);
    };
    const checkTimer = setInterval(() => {
        const timeout = ready ? config.heartbeatTimeoutMs : config.startupTimeoutMs;
        if (performance.now() - lastHeartbeat >= timeout) {
            stop('SIGTERM', ready ? 'heartbeat_timeout' : 'startup_timeout');
        }
    }, config.checkIntervalMs);
    child.on('message', (message: unknown) => {
        if (stopping !== null || !RuntimeHeartbeatSchema.safeParse(message).success) return;
        lastHeartbeat = performance.now();
        if (!ready) onEvent('runtime_supervisor_ready');
        ready = true;
    });
    child.once('error', () => {
        onEvent('runtime_supervisor_child_error');
        finish(1, 'child_error');
    });
    child.once('exit', (code) => {
        const reason = stopping ?? 'child_exit';
        onEvent(`runtime_supervisor_exit reason=${reason} code=${code ?? 'signal'}`);
        finish(reason === 'shutdown' ? 0 : (code === 0 && reason === 'child_exit' ? 0 : code || 1), reason);
    });
    return {completion, stop: (signal) => { stop(signal, 'shutdown'); }};
}
