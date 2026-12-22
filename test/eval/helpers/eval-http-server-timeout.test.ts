import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import type {HttpAdapterHost} from '@nestjs/core';
import {
    configureEvalHttpServerRequestTimeout,
    EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS,
    EvalHttpServerBootstrap,
} from '../overlay/src/eval/eval-http-server-timeout';

void test('configureEvalHttpServerRequestTimeout raises Node requestTimeout to the eval budget', () => {
    const server = createServer();
    server.requestTimeout = 300_000;

    const configured = configureEvalHttpServerRequestTimeout(server);

    assert.equal(configured, true);
    assert.equal(server.requestTimeout, EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS);
    server.close();
});

void test('configureEvalHttpServerRequestTimeout preserves a stricter larger timeout', () => {
    const server = createServer();
    server.requestTimeout = EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS + 60_000;

    const configured = configureEvalHttpServerRequestTimeout(server);

    assert.equal(configured, true);
    assert.equal(
        server.requestTimeout,
        EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS + 60_000,
    );
    server.close();
});

void test('EvalHttpServerBootstrap configures the adapter-backed server on startup', () => {
    const server = createServer();
    server.requestTimeout = 1;
    const host = {
        httpAdapter: {
            getHttpServer: () => server,
        },
    } as unknown as HttpAdapterHost;

    new EvalHttpServerBootstrap(host).onApplicationBootstrap();

    assert.equal(server.requestTimeout, EVAL_HTTP_SERVER_REQUEST_TIMEOUT_MS);
    server.close();
});

void test('configureEvalHttpServerRequestTimeout ignores non-Node servers', () => {
    assert.equal(configureEvalHttpServerRequestTimeout({}), false);
});
