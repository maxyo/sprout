import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {getWorkerRuntimeConfig, rewriteNpmRegistryReferences} from '../../../src/platform/config/config.helpers';
import {createAppConfig} from '../../helpers/config.helper';

function withNpmrc(contents: string, run: (npmrcPath: string) => void): void {
    const dir = mkdtempSync(path.join(tmpdir(), 'npmrc-test-'));
    const npmrcPath = path.join(dir, '.npmrc');
    writeFileSync(npmrcPath, contents, 'utf8');
    try {
        run(npmrcPath);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
}

void test('getWorkerRuntimeConfig keeps configured no-proxy hosts', () => {
    const config = createAppConfig({
        llmRuntimeNoProxyHosts: ['registry.example.test', '.internal'],
        llmRuntimeNpmrcPath: '',
    });
    const runtime = getWorkerRuntimeConfig(config);
    assert.deepEqual(runtime.noProxyHosts, ['registry.example.test', '.internal']);
});

void test('getWorkerRuntimeConfig maps an explicit managed runtime policy', () => {
    const runtime = getWorkerRuntimeConfig(createAppConfig({
        llmRuntimePolicy: {
            resources: {memoryBytes: 805306368, mcplsMemoryBytes: 1073741824, pidsLimit: 64},
            network: {mode: 'none'},
        },
    }));
    assert.equal(runtime.policy.resources.memoryBytes, 805306368);
    assert.deepEqual(runtime.policy.network, {mode: 'none'});
});

void test('getWorkerRuntimeConfig derives the npm registry host so it bypasses the proxy', () => {
    withNpmrc(
        '@example:registry=https://registry.example.test/npm/shared/\n' +
            'registry=https://registry.example.test/npm/shared/\n',
        (npmrcPath) => {
            const config = createAppConfig({
                llmRuntimeNpmrcPath: npmrcPath,
                llmRuntimeNoProxyHosts: [],
            });
            const runtime = getWorkerRuntimeConfig(config);
            assert.ok(
                runtime.noProxyHosts.includes('registry.example.test'),
                'registry host must be added to noProxyHosts',
            );
        },
    );
});

void test('getWorkerRuntimeConfig rewrites npm registry references only for no-proxy derivation', () => {
    withNpmrc('registry=https://registry.example.test/npm/shared/\n', (npmrcPath) => {
        const config = createAppConfig({
            llmRuntimeNpmrcPath: npmrcPath,
            llmRuntimeNpmRegistryRewriteFrom: 'https://registry.example.test/npm/shared/',
            llmRuntimeNpmRegistryRewriteTo: 'https://registry.npmjs.org/',
            llmRuntimeNoProxyHosts: [],
        });
        const runtime = getWorkerRuntimeConfig(config);
        assert.deepEqual(runtime.noProxyHosts, ['registry.npmjs.org']);
        assert.equal('npmrcContent' in runtime, false);
    });
});

void test('rewriteNpmRegistryReferences covers default https port variants in lockfiles', () => {
    const lockResolved = 'https://registry.example.test:443/npm/shared/agent-base/-/agent-base-7.1.4.tgz';
    assert.equal(
        rewriteNpmRegistryReferences(
            lockResolved,
            'https://registry.example.test/npm/shared/',
            'https://registry.npmjs.org/',
        ),
        'https://registry.npmjs.org/agent-base/-/agent-base-7.1.4.tgz',
    );
});

void test('getWorkerRuntimeConfig merges configured and derived hosts without duplicates', () => {
    withNpmrc('registry=https://registry.example.test/npm/\n# comment\nalways-auth=true\n', (npmrcPath) => {
        const config = createAppConfig({
            llmRuntimeNpmrcPath: npmrcPath,
            llmRuntimeNoProxyHosts: ['registry.example.test', 'cache.internal'],
        });
        const runtime = getWorkerRuntimeConfig(config);
        assert.deepEqual(
            [...runtime.noProxyHosts].sort(),
            ['cache.internal', 'registry.example.test'],
        );
    });
});

void test('getWorkerRuntimeConfig ignores non-url registry values', () => {
    withNpmrc('registry=not-a-url\n', (npmrcPath) => {
        const config = createAppConfig({
            llmRuntimeNpmrcPath: npmrcPath,
            llmRuntimeNoProxyHosts: [],
        });
        const runtime = getWorkerRuntimeConfig(config);
        assert.deepEqual(runtime.noProxyHosts, []);
    });
});

void test('getWorkerRuntimeConfig includes configured external MCP servers', () => {
    const config = createAppConfig({
        mcpServers: [{
            name: 'jira_remote',
            url: 'https://mcp.example.com/mcp',
            transport: 'http',
            authorization: {type: 'oauth', provider: 'jira'},
        }],
    });
    const runtime = getWorkerRuntimeConfig(config);
    assert.deepEqual(runtime.mcpServers, [{
        name: 'jira_remote',
        url: 'https://mcp.example.com/mcp',
        transport: 'http',
        authorization: {type: 'oauth', provider: 'jira'},
    }]);
});
