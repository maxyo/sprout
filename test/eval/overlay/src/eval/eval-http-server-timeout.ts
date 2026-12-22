import {Injectable, Logger, type OnApplicationBootstrap} from '@nestjs/common';
import {HttpAdapterHost} from '@nestjs/core';
import {
    EVAL_REQUEST_SETTLEMENT_GRACE_MS,
    EVAL_REQUEST_TIMEOUT_MAX_MS,
} from './eval-request-lifetime';

export const EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS =
    EVAL_REQUEST_TIMEOUT_MAX_MS + EVAL_REQUEST_SETTLEMENT_GRACE_MS;

type HttpServerWithRequestTimeout = {
    requestTimeout: number;
};

export function configureEvalHttpServerRequestTimeout(server: unknown): boolean {
    if (!isHttpServerWithRequestTimeout(server)) return false;
    server.requestTimeout = Math.max(
        server.requestTimeout,
        EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS,
    );
    return true;
}

function isHttpServerWithRequestTimeout(
    server: unknown,
): server is HttpServerWithRequestTimeout {
    if (typeof server !== 'object' || server === null) return false;
    const candidate = server as Partial<HttpServerWithRequestTimeout>;
    return typeof candidate.requestTimeout === 'number';
}

@Injectable()
export class EvalHttpServerBootstrap implements OnApplicationBootstrap {
    private readonly logger = new Logger(EvalHttpServerBootstrap.name);

    constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

    onApplicationBootstrap(): void {
        const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
        if (!configureEvalHttpServerRequestTimeout(httpServer)) {
            this.logger.warn('Eval HTTP server timeout bootstrap skipped: no Node requestTimeout found.');
            return;
        }
        this.logger.log(
            `Configured eval HTTP requestTimeout=${EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS}ms.`,
        );
    }
}
