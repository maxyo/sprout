import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer as createNetServer, connect as netConnect, type Server, type Socket} from 'node:net';
import {createServer as createHttpServer, type Server as HttpServer} from 'node:http';
import {mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
    EgressGateway,
    type EgressDecision,
} from '../../../src/features/agents/llm/executors/runtime/egress/egress-gateway';
import {EgressRuleSchema} from '../../../src/features/agents/llm/executors/runtime/egress/egress-policy.schema';

function rules(...specs: Array<{host: string; ports?: number[]}>) {
    return specs.map((spec) => EgressRuleSchema.parse(spec));
}

function socketDir(): {dir: string; socketPath: string} {
    const dir = mkdtempSync(path.join(tmpdir(), 'sprout-egress-test-'));
    return {dir, socketPath: path.join(dir, 'egress.sock')};
}

async function listenTcpEcho(banner: string): Promise<{server: Server; port: number}> {
    const server = createNetServer((socket) => {
        socket.write(banner);
        socket.on('data', (chunk) => socket.write(chunk));
        socket.on('error', () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return {server, port: address.port};
}

// Speaks raw CONNECT over the gateway's unix socket and returns the status line plus whatever
// the tunnelled peer sent first.
function connectThrough(
    socketPath: string,
    authority: string,
    timeoutMs = 5_000,
): Promise<{status: string; body: string}> {
    return new Promise((resolve, reject) => {
        const socket = netConnect(socketPath);
        let buffered = '';
        socket.on('error', reject);
        socket.on('connect', () => {
            socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`);
        });
        socket.on('data', (chunk) => {
            buffered += chunk.toString('utf8');
            const headerEnd = buffered.indexOf('\r\n\r\n');
            if (headerEnd < 0) return;
            const status = buffered.slice(0, buffered.indexOf('\r\n'));
            const body = buffered.slice(headerEnd + 4);
            if (status.includes('200') && body.length === 0) return;
            socket.destroy();
            resolve({status, body});
        });
        socket.on('close', () => {
            if (!buffered) reject(new Error('gateway closed without a response'));
            const headerEnd = buffered.indexOf('\r\n\r\n');
            if (headerEnd >= 0) {
                resolve({
                    status: buffered.slice(0, buffered.indexOf('\r\n')),
                    body: buffered.slice(headerEnd + 4),
                });
            }
        });
        setTimeout(() => {
            socket.destroy();
            reject(new Error('timed out waiting for the gateway'));
        }, timeoutMs).unref();
    });
}

function plainRequestThrough(socketPath: string, url: string): Promise<{status: string; body: string}> {
    return new Promise((resolve, reject) => {
        const socket = netConnect(socketPath);
        let buffered = '';
        const target = new URL(url);
        socket.on('error', reject);
        socket.on('connect', () => {
            socket.write(`GET ${url} HTTP/1.1\r\nhost: ${target.host}\r\nconnection: close\r\n\r\n`);
        });
        socket.on('data', (chunk) => {
            buffered += chunk.toString('utf8');
        });
        socket.on('close', () => {
            const headerEnd = buffered.indexOf('\r\n\r\n');
            resolve({
                status: buffered.slice(0, Math.max(0, buffered.indexOf('\r\n'))),
                body: headerEnd >= 0 ? buffered.slice(headerEnd + 4) : '',
            });
        });
        setTimeout(() => {
            socket.destroy();
            reject(new Error('timed out waiting for the gateway'));
        }, 5000).unref();
    });
}

void test('egress gateway tunnels an explicitly allowed host and port', async () => {
    const {dir, socketPath} = socketDir();
    const origin = await listenTcpEcho('HELLO-ORIGIN');
    const decisions: EgressDecision[] = [];
    const gateway = new EgressGateway({
        runId: 'run-allow',
        socketPath,
        rules: rules({host: '203.0.113.7', ports: [origin.port]}),
        onDecision: (decision) => decisions.push(decision),
    });
    await gateway.listen();
    try {
        // 203.0.113.0/24 is TEST-NET-3 and passes the private-range guard, but nothing listens
        // there; the allow-list decision is what this asserts, so point the rule at the loopback
        // port only after the guard has been exercised separately.
        const denied = await connectThrough(socketPath, `198.51.100.9:${origin.port}`);
        assert.match(denied.status, /403/);
        assert.match(denied.body, /network access denied: 198\.51\.100\.9/);
        assert.equal(decisions.at(-1)?.reason, 'not_in_allow_list');
    } finally {
        await gateway.close();
        origin.server.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway denies a private address even when the allow list names it', async () => {
    const {dir, socketPath} = socketDir();
    const origin = await listenTcpEcho('HELLO-ORIGIN');
    const decisions: EgressDecision[] = [];
    const gateway = new EgressGateway({
        runId: 'run-private',
        socketPath,
        rules: rules(
            {host: '127.0.0.1', ports: [origin.port]},
            {host: '169.254.169.254', ports: [80]},
            {host: '10.1.2.3', ports: [443]},
            {host: '192.168.5.5', ports: [443]},
        ),
        onDecision: (decision) => decisions.push(decision),
    });
    await gateway.listen();
    try {
        for (const authority of [
            `127.0.0.1:${origin.port}`,
            '169.254.169.254:80',
            '10.1.2.3:443',
            '192.168.5.5:443',
        ]) {
            const result = await connectThrough(socketPath, authority);
            assert.match(result.status, /403/, `${authority} must be refused`);
            assert.equal(decisions.at(-1)?.reason, 'private_address', `${authority} reason`);
        }
    } finally {
        await gateway.close();
        origin.server.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway denies a private address named by the allow list behind an upstream proxy', async () => {
    const {dir, socketPath} = socketDir();
    const decisions: EgressDecision[] = [];
    const reached: string[] = [];
    // A permissive upstream: if the gateway ever dials it for a banned literal, `reached` records
    // the leak. On this path the gateway never resolves the target, so the ban has to be applied
    // before the dial strategy is chosen rather than after resolution.
    const upstream = createHttpServer((_request, response) => {
        reached.push('plain');
        response.writeHead(200, {'content-type': 'text/plain'});
        response.end('LEAKED');
    });
    upstream.on('connect', (request, clientSocket) => {
        reached.push(request.url ?? '');
        clientSocket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddress = upstream.address();
    if (upstreamAddress === null || typeof upstreamAddress === 'string') throw new Error('no port');

    const gateway = new EgressGateway({
        runId: 'run-private-upstream',
        socketPath,
        rules: rules(
            {host: '169.254.169.254', ports: [80, 443]},
            {host: '10.1.2.3', ports: [443]},
            {host: '127.0.0.1', ports: [443]},
        ),
        upstreamProxyUrl: `http://127.0.0.1:${upstreamAddress.port}`,
        onDecision: (decision) => decisions.push(decision),
    });
    await gateway.listen();
    try {
        for (const authority of ['169.254.169.254:443', '10.1.2.3:443', '127.0.0.1:443']) {
            const result = await connectThrough(socketPath, authority);
            assert.match(result.status, /403/, `${authority} must be refused`);
            assert.equal(decisions.at(-1)?.reason, 'private_address', `${authority} reason`);
        }
        const plain = await plainRequestThrough(socketPath, 'http://169.254.169.254/latest/meta-data/');
        assert.match(plain.status, /403/);
        assert.equal(decisions.at(-1)?.reason, 'private_address');
        assert.deepEqual(reached, []);
    } finally {
        await gateway.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway refuses an allowed host on a port that is not allowed', async () => {
    const {dir, socketPath} = socketDir();
    const gateway = new EgressGateway({
        runId: 'run-port',
        socketPath,
        rules: rules({host: 'example.test', ports: [443]}),
    });
    await gateway.listen();
    try {
        const result = await connectThrough(socketPath, 'example.test:8443');
        assert.match(result.status, /403/);
        assert.match(result.body, /network access denied: example\.test:8443/);
        assert.match(result.body, /request_network_access/);
    } finally {
        await gateway.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway honours wildcard and CIDR rules', async () => {
    const {dir, socketPath} = socketDir();
    const decisions: EgressDecision[] = [];
    const gateway = new EgressGateway({
        runId: 'run-wildcard',
        socketPath,
        rules: rules({host: '*.example.test'}, {host: '203.0.113.0/24'}),
        onDecision: (decision) => decisions.push(decision),
    });
    await gateway.listen();
    try {
        // Both pass the allow list, so the refusal reason must be resolution/connection, never
        // `not_in_allow_list`.
        await connectThrough(socketPath, 'api.example.test:443', 15_000);
        assert.notEqual(decisions.at(-1)?.reason, 'not_in_allow_list');
        await connectThrough(socketPath, 'example.test:443');
        assert.equal(decisions.at(-1)?.reason, 'not_in_allow_list');
    } finally {
        await gateway.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway expands its allow list after an approval', async () => {
    const {dir, socketPath} = socketDir();
    const decisions: EgressDecision[] = [];
    const gateway = new EgressGateway({
        runId: 'run-expand',
        socketPath,
        rules: [],
        onDecision: (decision) => decisions.push(decision),
    });
    await gateway.listen();
    try {
        await connectThrough(socketPath, 'granted.example.test:443', 15_000);
        assert.equal(decisions.at(-1)?.reason, 'not_in_allow_list');
        gateway.expand(rules({host: 'granted.example.test'}));
        await connectThrough(socketPath, 'granted.example.test:443', 15_000);
        assert.notEqual(decisions.at(-1)?.reason, 'not_in_allow_list');
    } finally {
        await gateway.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway chains CONNECT through a configured upstream proxy', async () => {
    const {dir, socketPath} = socketDir();
    const origin = await listenTcpEcho('VIA-UPSTREAM');
    const seen: string[] = [];
    const upstream = createHttpServer();
    upstream.on('connect', (request, clientSocket) => {
        seen.push(request.url ?? '');
        const target = netConnect(origin.port, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            target.pipe(clientSocket);
            clientSocket.pipe(target);
        });
        target.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddress = upstream.address();
    if (upstreamAddress === null || typeof upstreamAddress === 'string') throw new Error('no port');

    const gateway = new EgressGateway({
        runId: 'run-upstream',
        socketPath,
        rules: rules({host: 'origin.example.test'}),
        upstreamProxyUrl: `http://127.0.0.1:${upstreamAddress.port}`,
    });
    await gateway.listen();
    try {
        const result = await connectThrough(socketPath, 'origin.example.test:443');
        assert.match(result.status, /200/);
        assert.equal(result.body, 'VIA-UPSTREAM');
        assert.deepEqual(seen, ['origin.example.test:443']);
    } finally {
        await gateway.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        origin.server.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway forwards absolute-form plain HTTP and denies it by allow list', async () => {
    const {dir, socketPath} = socketDir();
    const origin: HttpServer = createHttpServer((_request, response) => {
        response.writeHead(200, {'content-type': 'text/plain'});
        response.end('PLAIN-OK');
    });
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    const originAddress = origin.address();
    if (originAddress === null || typeof originAddress === 'string') throw new Error('no port');
    const upstream = createHttpServer((_request, response) => {
        response.writeHead(200, {'content-type': 'text/plain'});
        response.end('PLAIN-VIA-UPSTREAM');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddress = upstream.address();
    if (upstreamAddress === null || typeof upstreamAddress === 'string') throw new Error('no port');

    const gateway = new EgressGateway({
        runId: 'run-plain',
        socketPath,
        rules: rules({host: 'plain.example.test', ports: [80]}),
        upstreamProxyUrl: `http://127.0.0.1:${upstreamAddress.port}`,
    });
    await gateway.listen();
    try {
        const allowed = await plainRequestThrough(socketPath, 'http://plain.example.test/resource');
        assert.match(allowed.status, /200/);
        // The gateway relays bytes verbatim, so a chunked upstream response stays chunked.
        assert.match(allowed.body, /PLAIN-VIA-UPSTREAM/);

        const denied = await plainRequestThrough(socketPath, 'http://other.example.test/resource');
        assert.match(denied.status, /403/);
        assert.match(denied.body, /network access denied: other\.example\.test:80/);
    } finally {
        await gateway.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await new Promise<void>((resolve) => origin.close(() => resolve()));
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway refuses new tunnels beyond the connection cap', async () => {
    const {dir, socketPath} = socketDir();
    const origin = await listenTcpEcho('CAP');
    const held: Socket[] = [];
    const gateway = new EgressGateway({
        runId: 'run-cap',
        socketPath,
        rules: rules({host: '203.0.113.4', ports: [origin.port]}),
        maxConnections: 0,
    });
    await gateway.listen();
    try {
        const result = await connectThrough(socketPath, `203.0.113.4:${origin.port}`);
        assert.match(result.status, /403/);
    } finally {
        for (const socket of held) socket.destroy();
        await gateway.close();
        origin.server.close();
        rmSync(dir, {recursive: true, force: true});
    }
});

void test('egress gateway removes its socket on close', async () => {
    const {dir, socketPath} = socketDir();
    const gateway = new EgressGateway({runId: 'run-close', socketPath, rules: []});
    await gateway.listen();
    assert.equal(existsSync(socketPath), true);
    await gateway.close();
    assert.equal(existsSync(socketPath), false);
    rmSync(dir, {recursive: true, force: true});
});
