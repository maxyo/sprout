import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {createServer as createHttpsServer} from 'node:https';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {AppConfig} from '../../../src/platform/config/app.config';
import {populateConfig} from '../../../src/platform/config/config-loader';
import {
    IntegrationHttpHostCapabilityService,
} from '../../../src/features/workflows/runtime/integration-http-host-capability.service';
import {
    PackageHostCapabilityError,
    PackageHostCapabilityRegistry,
} from '../../../src/features/workflows/runtime/package-host-capability-registry.service';

void test('integration.http trusts a configured CA only for the bound connection', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sprout-http-ca-'));
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1'], {stdio: 'ignore'});
    const certificate = readFileSync(cert, 'utf8');
    const server = createHttpsServer({key: readFileSync(key), cert: certificate}, (_request, response) => {
        response.writeHead(200, {'content-type': 'application/json'});
        response.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const origin = `https://127.0.0.1:${address.port}`;
    const registry = new PackageHostCapabilityRegistry();
    new IntegrationHttpHostCapabilityService(registry, populateConfig(new AppConfig(), {}, {})).onModuleInit();
    const invoke = (httpCaCertificate?: string) => registry.invoke({
        packageName: '@sprout/test', packageVersion: '1.0.0', capability: 'integration.http', operation: 'request',
        input: {method: 'GET', url: `${origin}/api`, headers: {}, timeoutMs: 5000},
        signal: new AbortController().signal,
        integration: {provider: 'test', config: {url: origin, ...(httpCaCertificate === undefined ? {} : {httpCaCertificate})}},
    });
    try {
        await assert.rejects(invoke(), (error: unknown) => error instanceof PackageHostCapabilityError);
        assert.equal((await invoke(certificate) as {status: number}).status, 200);
        await assert.rejects(invoke(), (error: unknown) => error instanceof PackageHostCapabilityError);
        await assert.rejects(invoke('invalid CA'), (error: unknown) => error instanceof PackageHostCapabilityError && error.code === 'invocation_invalid');
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, {recursive: true, force: true});
    }
});

void test('integration.http enforces validated origin and returns the strict SDK envelope', async () => {
    const server = createServer((request, response) => {
        assert.equal(request.headers.authorization, 'Bearer invocation-secret');
        response.writeHead(200, {'content-type': 'application/json'});
        response.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    const registry = new PackageHostCapabilityRegistry();
    const adapter = new IntegrationHttpHostCapabilityService(
        registry,
        populateConfig(new AppConfig(), {}, {}),
    );
    adapter.onModuleInit();

    try {
        const result = await registry.invoke({
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            capability: 'integration.http',
            operation: 'request',
            input: {
                method: 'GET',
                url: `${origin}/api?value=1`,
                headers: {authorization: 'Bearer invocation-secret'},
                timeoutMs: 5_000,
            },
            signal: new AbortController().signal,
            integration: {
                provider: 'test',
                config: {apiBaseUrl: origin},
            },
        });

        assert.equal((result as {status: number}).status, 200);
        assert.equal(
            (result as {headers: Record<string, string>}).headers['content-type'],
            'application/json',
        );
        assert.equal((result as {body: string}).body, '{"ok":true}');
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) =>
            error ? reject(error) : resolve()
        ));
    }
});

void test('integration.http rejects non-allowlisted origins without echoing request secrets', async () => {
    const secret = 'must-not-appear-in-errors';
    const registry = new PackageHostCapabilityRegistry();
    const adapter = new IntegrationHttpHostCapabilityService(
        registry,
        populateConfig(new AppConfig(), {}, {}),
    );
    adapter.onModuleInit();

    await assert.rejects(
        registry.invoke({
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            capability: 'integration.http',
            operation: 'request',
            input: {
                method: 'GET',
                url: 'https://not-allowed.example.test/path',
                headers: {authorization: `Bearer ${secret}`},
                timeoutMs: 5_000,
            },
            signal: new AbortController().signal,
            integration: {
                provider: 'test',
                config: {apiBaseUrl: 'https://allowed.example.test'},
            },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PackageHostCapabilityError);
            assert.equal(error.code, 'invocation_invalid');
            assert.doesNotMatch(error.message, new RegExp(secret, 'u'));
            assert.doesNotMatch(error.message, /not-allowed/u);
            return true;
        },
    );
});

void test('integration.http accepts only the strict exported SDK request shape', async () => {
    const registry = new PackageHostCapabilityRegistry();
    const adapter = new IntegrationHttpHostCapabilityService(
        registry,
        populateConfig(new AppConfig(), {}, {}),
    );
    adapter.onModuleInit();

    await assert.rejects(
        registry.invoke({
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            capability: 'integration.http',
            operation: 'request',
            input: {
                method: 'GET',
                url: 'https://allowed.example.test/path',
                headers: {},
                timeoutMs: 5_000,
                retry: {maxAttempts: 3},
            },
            signal: new AbortController().signal,
            integration: {
                provider: 'test',
                config: {apiBaseUrl: 'https://allowed.example.test'},
            },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PackageHostCapabilityError);
            assert.equal(error.code, 'invocation_invalid');
            assert.match(error.message, /Unrecognized key/u);
            return true;
        },
    );
});
