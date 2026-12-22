import type {IncomingMessage, ServerResponse} from 'node:http';
import {z} from 'zod';

export const EVAL_REQUEST_TIMEOUT_HEADER = 'x-eval-request-timeout-ms';
export const EVAL_REQUEST_SETTLEMENT_GRACE_MS = 10_000;
export const EVAL_REQUEST_TIMEOUT_MAX_MS = 60 * 60 * 1000;

export const EvalRequestTimeoutMsSchema = z.coerce.number()
    .int()
    .positive()
    .max(EVAL_REQUEST_TIMEOUT_MAX_MS);

export class EvalRequestDeadlineExceededError extends Error {
    constructor(timeoutMs: number) {
        super(`Eval request deadline exceeded after ${timeoutMs}ms.`);
        this.name = 'EvalRequestDeadlineExceededError';
    }
}

export class EvalClientDisconnectedError extends Error {
    constructor() {
        super('Eval client disconnected before the request completed.');
        this.name = 'EvalClientDisconnectedError';
    }
}

export type EvalRequestLifetime = {
    signal: AbortSignal;
    dispose(): void;
};

export function calculateEvalRequestServerTimeoutMs(timeoutMs: number): number {
    const settlementGraceMs = Math.min(
        EVAL_REQUEST_SETTLEMENT_GRACE_MS,
        Math.floor(timeoutMs / 10),
    );
    return Math.max(1, timeoutMs - settlementGraceMs);
}

export function bindEvalRequestLifetime(
    request: IncomingMessage,
    response: ServerResponse,
    timeoutMs: number,
): EvalRequestLifetime {
    const validatedTimeoutMs = EvalRequestTimeoutMsSchema.parse(timeoutMs);
    const controller = new AbortController();
    let disposed = false;
    const abort = (reason: Error): void => {
        if (!controller.signal.aborted) controller.abort(reason);
    };
    const onRequestAborted = (): void => abort(new EvalClientDisconnectedError());
    const onResponseClose = (): void => {
        if (!response.writableEnded) abort(new EvalClientDisconnectedError());
    };
    request.once('aborted', onRequestAborted);
    response.once('close', onResponseClose);
    const serverTimeoutMs = calculateEvalRequestServerTimeoutMs(validatedTimeoutMs);
    const timer = setTimeout(() => {
        abort(new EvalRequestDeadlineExceededError(validatedTimeoutMs));
    }, serverTimeoutMs);
    timer.unref();
    if (request.aborted || (response.destroyed && !response.writableEnded)) {
        abort(new EvalClientDisconnectedError());
    }
    return {
        signal: controller.signal,
        dispose(): void {
            if (disposed) return;
            disposed = true;
            clearTimeout(timer);
            request.removeListener('aborted', onRequestAborted);
            response.removeListener('close', onResponseClose);
        },
    };
}
