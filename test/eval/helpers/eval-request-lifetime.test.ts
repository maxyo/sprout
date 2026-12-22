import assert from 'node:assert/strict';
import {createServer, request, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {
    bindEvalRequestLifetime,
    calculateEvalRequestServerTimeoutMs,
    EvalClientDisconnectedError,
    EvalRequestDeadlineExceededError,
    EvalRequestTimeoutMsSchema,
} from '../overlay/src/eval/eval-request-lifetime';

void test('eval request lifetime aborts before the client hard deadline', async () => {
    let resolveReason: (reason: unknown) => void = () => undefined;
    const reason = new Promise<unknown>((resolve) => {
        resolveReason = resolve;
    });
    const server = createServer((req, res) => {
        const lifetime = bindEvalRequestLifetime(req, res, 50);
        lifetime.signal.addEventListener('abort', () => {
            resolveReason(lifetime.signal.reason);
            lifetime.dispose();
            res.statusCode = 408;
            res.end();
        }, {once: true});
    });
    const baseUrl = await listen(server);
    try {
        const response = await fetch(baseUrl);
        assert.equal(response.status, 408);
        assert.ok(await reason instanceof EvalRequestDeadlineExceededError);
    } finally {
        await close(server);
    }
});

void test('eval request lifetime preserves short caller budgets while reserving settlement grace', () => {
    assert.equal(calculateEvalRequestServerTimeoutMs(5_000), 4_500);
    assert.equal(calculateEvalRequestServerTimeoutMs(120_000), 110_000);
    assert.equal(calculateEvalRequestServerTimeoutMs(1), 1);
    assert.equal(calculateEvalRequestServerTimeoutMs(2), 2);
});

void test('eval request lifetime aborts when the client disconnects', async () => {
    let resolveReason: (reason: unknown) => void = () => undefined;
    const reason = new Promise<unknown>((resolve) => {
        resolveReason = resolve;
    });
    let resolveAccepted: () => void = () => undefined;
    const accepted = new Promise<void>((resolve) => {
        resolveAccepted = resolve;
    });
    const server = createServer((req, res) => {
        const lifetime = bindEvalRequestLifetime(req, res, 60_000);
        lifetime.signal.addEventListener('abort', () => {
            resolveReason(lifetime.signal.reason);
            lifetime.dispose();
        }, {once: true});
        resolveAccepted();
    });
    const baseUrl = await listen(server);
    try {
        const client = request(baseUrl);
        client.on('error', () => undefined);
        client.end();
        await accepted;
        client.destroy();
        assert.ok(await reason instanceof EvalClientDisconnectedError);
    } finally {
        await close(server);
    }
});

void test('eval request timeout schema rejects missing, zero and oversized bounds', () => {
    assert.equal(EvalRequestTimeoutMsSchema.safeParse(undefined).success, false);
    assert.equal(EvalRequestTimeoutMsSchema.safeParse('0').success, false);
    assert.equal(EvalRequestTimeoutMsSchema.safeParse('3600001').success, false);
    assert.equal(EvalRequestTimeoutMsSchema.parse('1200000'), 1_200_000);
});

async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    });
}
