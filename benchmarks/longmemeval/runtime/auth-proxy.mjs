import {spawn} from 'node:child_process';
import proxyCore from './auth-proxy-core.cjs';

const {consumeControlToken, createAuthenticatedProxy} = proxyCore;

const upstreamPort = integerEnvironment('LONGMEMEVAL_UPSTREAM_PORT');
const proxyPort = integerEnvironment('LONGMEMEVAL_PROXY_PORT');
const tokenFile = requiredEnvironment('LONGMEMEVAL_CONTROL_TOKEN_FILE');
const token = consumeControlToken(tokenFile);

const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: '/opt/sprout',
    env: {...process.env, APP_HTTP_PORT: String(upstreamPort)},
    stdio: 'inherit',
});

const server = createAuthenticatedProxy({token, upstreamPort});
server.listen(proxyPort, '0.0.0.0');

let shuttingDown = false;
const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    child.kill(signal);
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
child.once('error', (error) => {
    process.stderr.write(`Sprout child failed to start: ${error.message}\n`);
    server.close(() => process.exit(1));
});
child.once('exit', (code, signal) => {
    server.close(() => process.exit(code ?? (signal === null ? 1 : 128)));
});

function requiredEnvironment(name) {
    const value = process.env[name];
    if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
    return value;
}

function integerEnvironment(name) {
    const value = Number(requiredEnvironment(name));
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error(`${name} must be a valid port`);
    }
    return value;
}
