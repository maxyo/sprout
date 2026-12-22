#!/usr/bin/env node
// Restricted agent containers run with `--network none`, so they have no route to any proxy.
// Their only channel out is a unix socket bind-mounted from the host, where the application's
// egress gateway enforces the allow list. HTTP_PROXY must name a TCP endpoint, so this splices
// 127.0.0.1:<port> onto that socket. It grants nothing: every byte still passes the gateway.
import {createServer, connect} from 'node:net';
import {accessSync, constants} from 'node:fs';

const socketPath = process.env.SPROUT_EGRESS_SOCKET;
const port = Number(process.env.SPROUT_EGRESS_PORT ?? '3128');

function fail(message) {
    process.stderr.write(`egress forwarder: ${message}\n`);
    process.exit(1);
}

if (!socketPath) fail('SPROUT_EGRESS_SOCKET is not set');
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`invalid SPROUT_EGRESS_PORT "${process.env.SPROUT_EGRESS_PORT}"`);

try {
    accessSync(socketPath, constants.R_OK | constants.W_OK);
} catch {
    fail(`egress socket "${socketPath}" is not reachable; network access denied for this run`);
}

const server = createServer((client) => {
    const upstream = connect(socketPath);
    const teardown = () => {
        client.destroy();
        upstream.destroy();
    };
    client.on('error', teardown);
    upstream.on('error', teardown);
    client.on('close', teardown);
    upstream.on('close', teardown);
    client.pipe(upstream);
    upstream.pipe(client);
});

server.on('error', (error) => fail(`listen failed: ${error.message}`));
server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`egress forwarder: 127.0.0.1:${port} -> ${socketPath}\n`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        server.close(() => process.exit(0));
    });
}
