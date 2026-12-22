import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import type {Type} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import type {SproutNestModuleClass, SproutToolContext} from '@sprout/sdk';
import {
    collectSproutPackageModuleContribution,
    readSproutPackageModuleDescriptorProviders,
} from '@sprout/sdk';

const requireCjs = createRequire(__filename);

void test('the built CommonJS package loads and invokes the ESM Confluence SDK', async () => {
    const loaded = requireCjs('../dist/main.cjs') as unknown;
    assert.ok(isRecord(loaded));
    assert.equal(typeof loaded.SproutPackageModule, 'function');
    const moduleClass = loaded.SproutPackageModule as Type<object>
        & SproutNestModuleClass;
    const app = await NestFactory.createApplicationContext(moduleClass, {logger: false});
    try {
        const contribution = collectSproutPackageModuleContribution(
            moduleClass,
            readSproutPackageModuleDescriptorProviders(moduleClass).map(
                (providerClass) => app.get(providerClass, {strict: false}),
            ),
        ).contribution;
        const operations = contribution.tools.find(
            ({id}) => id === 'get_page_operations',
        );
        assert.ok(operations);
        if (operations.effect !== 'read') {
            throw new Error('get_page_operations must be a read Tool.');
        }
        const integration = {
            provider: 'confluence',
            config: {
                baseUrl: 'https://example.atlassian.net',
                httpTimeoutMs: 30_000,
            },
            credential: {
                authType: 'pat_basic',
                accessToken: 'user@example.com:api-token',
                refreshToken: null,
                expiresAt: null,
                accountId: 'user@example.com',
                scopes: null,
            },
            connection: {
                ref: 'cjs-package-smoke',
                packageName: '@sprout/confluence',
                packageVersion: '1.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'cjs-package-smoke',
            },
        } as const;
        const context: SproutToolContext = {
            signal: new AbortController().signal,
            host: {
                invoke: async () => ({
                    status: 200,
                    headers: {'content-type': 'application/json'},
                    body: JSON.stringify({operations: []}),
                }),
            },
            package: {
                name: '@sprout/confluence',
                version: '1.0.0',
                configRevision: 'cjs-package-smoke',
            },
            integration,
            origin: {
                kind: 'workflow',
                runId: 'cjs-package-smoke',
                stepId: 'get-page-operations',
                workflow: {
                    name: 'cjs-package-smoke',
                    catalogSnapshotId: 'cjs-package-smoke',
                    stepAttemptId: 'cjs-package-smoke',
                    runStartedAt: null,
                },
            },
            caller: {},
            integrations: new Map([
                ['confluence', {id: 'confluence', invocation: integration}],
            ]),
            packageSnapshot: {
                name: '@sprout/confluence',
                version: '1.0.0',
                artifactDigest: 'cjs-package-smoke',
                configRevision: 'cjs-package-smoke',
            },
        };
        assert.deepEqual(await operations.handler({pageId: '1001'}, context), {
            operations: [],
        });
    } finally {
        await app.close();
    }
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
