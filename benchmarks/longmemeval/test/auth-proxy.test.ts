import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createServer, type Server} from 'node:http';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {BENCHMARK_ROOT} from '../src/paths';

/* eslint-disable no-unused-vars */
type AuthProxyCore = Readonly<{
    consumeControlToken(tokenFile: string): string;
    createAuthenticatedProxy(options: Readonly<{
        token: string;
        upstreamPort: number;
    }>): Server;
}>;
/* eslint-enable no-unused-vars */

const requireModule = createRequire(__filename);
const proxyCore = requireModule(
    path.join(BENCHMARK_ROOT, 'runtime', 'auth-proxy-core.cjs'),
) as AuthProxyCore;
const CONTROL_TOKEN = 'p'.repeat(43);

void test('auth proxy consumes its token, rejects missing capabilities, and strips auth upstream', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-auth-proxy-'));
    const tokenFile = path.join(root, 'control-token');
    fs.writeFileSync(tokenFile, `${CONTROL_TOKEN}\n`, {mode: 0o600});
    let upstreamRequests = 0;
    let upstreamAuthorization: string | undefined;
    const upstream = createServer((request, response) => {
        upstreamRequests += 1;
        upstreamAuthorization = request.headers.authorization;
        request.resume();
        request.once('end', () => {
            response.writeHead(200, {'content-type': 'application/json'});
            response.end('{"ok":true}');
        });
    });
    let proxy: Server | null = null;
    try {
        const upstreamPort = await listen(upstream);
        const token = proxyCore.consumeControlToken(tokenFile);
        assert.equal(token, CONTROL_TOKEN);
        assert.equal(fs.existsSync(tokenFile), false);
        proxy = proxyCore.createAuthenticatedProxy({token, upstreamPort});
        const proxyPort = await listen(proxy);
        const endpoint = `http://127.0.0.1:${String(proxyPort)}/eval/credentials`;

        const missing = await fetch(endpoint, {method: 'POST', body: '{}'});
        assert.equal(missing.status, 401);
        await missing.text();
        const wrong = await fetch(endpoint, {
            method: 'POST',
            headers: {authorization: `Bearer ${'w'.repeat(43)}`},
            body: '{}',
        });
        assert.equal(wrong.status, 401);
        await wrong.text();
        const accepted = await fetch(endpoint, {
            method: 'POST',
            headers: {authorization: `Bearer ${CONTROL_TOKEN}`},
            body: '{}',
        });
        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), {ok: true});
        assert.equal(upstreamRequests, 1);
        assert.equal(upstreamAuthorization, undefined);
    } finally {
        if (proxy !== null) await close(proxy);
        await close(upstream);
        fs.rmSync(root, {recursive: true, force: true});
    }
});

function listen(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            const address = server.address();
            if (address === null || typeof address === 'string') {
                reject(new Error('test server has no TCP port'));
                return;
            }
            resolve(address.port);
        });
    });
}

function close(server: Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => {
        if (error) reject(error);
        else resolve();
    }));
}
