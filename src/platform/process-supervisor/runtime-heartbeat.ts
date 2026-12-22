import {z} from 'zod';

export const RuntimeHeartbeatSchema = z.object({type: z.literal('sprout.runtime.heartbeat')});
export const RUNTIME_HEARTBEAT_INTERVAL_MS = 5_000;

export function startRuntimeHeartbeat(): void {
    if (!process.send) return;
    const send = (): void => {
        if (process.connected) process.send?.({type: 'sprout.runtime.heartbeat'}, () => undefined);
    };
    send();
    const timer = setInterval(send, RUNTIME_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    process.once('disconnect', () => {
        clearInterval(timer);
        process.exit(1);
    });
}
