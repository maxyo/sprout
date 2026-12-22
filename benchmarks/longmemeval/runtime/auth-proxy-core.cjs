const {timingSafeEqual} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;

function consumeControlToken(tokenFile) {
    const stat = fs.lstatSync(tokenFile);
    if (
        !stat.isFile()
        || stat.isSymbolicLink()
        || stat.nlink !== 1
        || (stat.mode & 0o777) !== 0o600
    ) {
        throw new Error('LongMemEval control token must be a private single-link file');
    }
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!TOKEN_PATTERN.test(token)) {
        throw new Error('LongMemEval control token file is invalid');
    }
    fs.rmSync(tokenFile);
    return token;
}

function createAuthenticatedProxy(options) {
    if (!TOKEN_PATTERN.test(options.token)) {
        throw new Error('LongMemEval proxy token is invalid');
    }
    if (
        !Number.isInteger(options.upstreamPort)
        || options.upstreamPort < 1
        || options.upstreamPort > 65_535
    ) {
        throw new Error('LongMemEval proxy upstream port is invalid');
    }
    const expectedAuthorization = `Bearer ${options.token}`;
    const server = http.createServer((request, response) => {
        const supplied = request.headers.authorization;
        if (typeof supplied !== 'string' || !equalSecret(supplied, expectedAuthorization)) {
            request.resume();
            response.writeHead(401, {'content-type': 'text/plain', 'www-authenticate': 'Bearer'});
            response.end('Unauthorized');
            return;
        }
        const headers = {...request.headers};
        delete headers.authorization;
        delete headers['proxy-authorization'];
        delete headers.connection;
        headers.host = `127.0.0.1:${String(options.upstreamPort)}`;
        const upstream = http.request({
            host: '127.0.0.1',
            port: options.upstreamPort,
            method: request.method,
            path: request.url,
            headers,
        }, (upstreamResponse) => {
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
            upstreamResponse.pipe(response);
        });
        upstream.once('error', () => {
            if (!response.headersSent) response.writeHead(502, {'content-type': 'text/plain'});
            response.end('Upstream unavailable');
        });
        request.pipe(upstream);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    return server;
}

function equalSecret(left, right) {
    const leftBytes = Buffer.from(left);
    const rightBytes = Buffer.from(right);
    return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

module.exports = {consumeControlToken, createAuthenticatedProxy};
