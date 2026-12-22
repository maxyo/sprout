import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import type {
    SproutHostCapabilityRequest,
    SproutMutationToolContext,
    SproutToolContext,
} from '@sprout/sdk';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    isSproutWorkflowFailureError,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
} from '@sprout/sdk';
import {SproutPackageModule} from '../src/main';

const PACKAGE_ROOT = path.resolve(__dirname, '..');

void test('Confluence keeps provider implementation outside its public contracts barrel', () => {
    assert.equal(
        readFileSync(
            path.join(PACKAGE_ROOT, 'src', 'contracts', 'index.ts'),
            'utf8',
        ).trim(),
        "export * from './planning.schemas';\nexport * from './schemas';",
    );
    assert.equal(
        existsSync(path.join(
            PACKAGE_ROOT,
            'src',
            'contracts',
            'contribution.ts',
        )),
        false,
    );
    for (const file of [
        'action.service.ts',
        'index.ts',
        'pages.ts',
        'properties.ts',
        'content.ts',
    ]) {
        assert.equal(
            existsSync(path.join(PACKAGE_ROOT, 'src', 'actions', file)),
            false,
            file,
        );
    }
    assert.equal(
        existsSync(path.join(
            PACKAGE_ROOT,
            'src',
            'functions',
            'confluence-mutation-functions.service.ts',
        )),
        false,
    );
    for (const file of ['context.ts', 'client.ts', 'integration.ts']) {
        assert.equal(
            existsSync(path.join(PACKAGE_ROOT, 'src', 'integrations', file)),
            true,
            file,
        );
        assert.equal(
            existsSync(path.join(PACKAGE_ROOT, 'src', 'contracts', file)),
            false,
            file,
        );
    }
});

const READ_TOOL_IDS = [
    'fetch_confluence_planning_documents',
    'get_confluence_blog_post',
    'get_confluence_comment',
    'get_confluence_page',
    'get_confluence_space_root_page',
    'get_confluence_task',
    'get_current_confluence_user',
    'get_label_content',
    'get_page_ancestors',
    'get_page_attachments',
    'get_page_children',
    'get_page_descendants',
    'get_page_footer_comments',
    'get_page_history',
    'get_page_inline_comments',
    'get_page_labels',
    'get_page_likes',
    'get_page_operations',
    'get_page_properties',
    'get_page_property',
    'get_page_views',
    'get_space_info',
    'list_confluence_blog_posts',
    'list_confluence_pages',
    'list_confluence_spaces',
    'search_confluence',
    'search_confluence_cql',
    'search_confluence_tasks',
    'validate_mermaid_diagrams',
] as const;

const READ_TOOL_ORDER = [
    'fetch_confluence_planning_documents',
    'search_confluence',
    'get_confluence_page',
    'list_confluence_spaces',
    'search_confluence_cql',
    'get_page_children',
    'get_page_history',
    'get_page_labels',
    'get_page_attachments',
    'get_space_info',
    'get_confluence_space_root_page',
    'get_current_confluence_user',
    'get_page_views',
    'get_label_content',
    'list_confluence_pages',
    'get_page_ancestors',
    'get_page_descendants',
    'get_page_operations',
    'get_page_likes',
    'get_page_properties',
    'get_page_property',
    'list_confluence_blog_posts',
    'get_confluence_blog_post',
    'search_confluence_tasks',
    'get_confluence_task',
    'get_page_footer_comments',
    'get_page_inline_comments',
    'get_confluence_comment',
    'validate_mermaid_diagrams',
] as const;

const MUTATION_TOOL_ORDER = [
    'create_confluence_space',
    'create_confluence_page',
    'update_confluence_page',
    'add_page_label',
    'remove_page_label',
    'add_page_comment',
    'delete_confluence_page',
    'move_confluence_page',
    'create_page_property',
    'update_page_property',
    'delete_page_property',
    'create_confluence_blog_post',
    'update_confluence_blog_post',
    'delete_confluence_blog_post',
    'update_confluence_task_status',
    'update_confluence_comment',
    'delete_confluence_comment',
    'publish_task_analysis_page',
] as const;

const WORKFLOW_ONLY_TOOL_IDS = ['publish_task_analysis_page'] as const;

const CRITICAL_TOOL_IDS = [
    'delete_confluence_blog_post',
    'delete_confluence_comment',
    'delete_confluence_page',
    'delete_page_property',
    'move_confluence_page',
] as const;

function readIntegrationAgentToolIds(): Set<string> {
    const source = readFileSync(
        path.join(PACKAGE_ROOT, 'agents', 'confluence-master.yaml'),
        'utf8',
    );
    const toolsBlock = source.match(/^tools:\n((?: {2}- .+\n)+)/mu)?.[1];
    assert.ok(toolsBlock, 'confluence-master tools block');
    return new Set(Array.from(
        toolsBlock.matchAll(/^ {2}- (.+)$/gmu),
        (match) => match[1] ?? '',
    ));
}

function createRegistries() {
    assert.ok(testingModule);
    const moduleRef = testingModule;
    const contribution = collectSproutPackageModuleContribution(
        SproutPackageModule,
        readSproutPackageModuleDescriptorProviders(SproutPackageModule).map(
            (providerClass) => moduleRef.get(providerClass, {strict: false}),
        ),
    ).contribution;
    return {
        integrations: new Map(contribution.integrations.map((descriptor) => [
            descriptor.id,
            {descriptor},
        ] as const)),
        tools: new Map(contribution.tools.map((descriptor) => [
            descriptor.id,
            {descriptor},
        ] as const)),
    };
}

type ConfluenceRegistries = ReturnType<typeof createRegistries>;

let cachedRegistries: ConfluenceRegistries | undefined;
let testingModule: TestingModule | undefined;

before(async () => {
    testingModule = await Test.createTestingModule({
        imports: [SproutPackageModule],
    }).compile();
    await testingModule.init();
    cachedRegistries = createRegistries();
});

after(async () => {
    await testingModule?.close();
});

function registries(): ConfluenceRegistries {
    assert.ok(cachedRegistries);
    return cachedRegistries;
}

function readTool(id: string) {
    const descriptor = registries().tools.get(id)?.descriptor;
    assert.ok(descriptor, id);
    if (descriptor.effect !== 'read') {
        throw new Error(`Expected read Tool "${id}".`);
    }
    return descriptor;
}

function response(status: number, body: unknown): unknown {
    return {
        status,
        headers: {'content-type': 'application/json'},
        body: body === null ? '' : JSON.stringify(body),
    };
}

function plain(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value)) as unknown;
}

function handlerContext(
    invoke: (request: SproutHostCapabilityRequest) => Promise<unknown>,
): SproutToolContext {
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
            ref: 'connection-1',
            packageName: '@sprout/confluence',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'config-1',
        },
    } as const;
    return {
        signal: new AbortController().signal,
        host: {invoke},
        package: {
            name: '@sprout/confluence',
            version: '1.0.0',
            configRevision: 'config-1',
        },
        integration,
        origin: {
            kind: 'workflow',
            runId: 'run-confluence',
            stepId: 'step-confluence',
            workflow: {
                name: 'package-test',
                catalogSnapshotId: 'catalog-1',
                stepAttemptId: 'attempt-1',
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
            artifactDigest: 'artifact-1',
            configRevision: 'config-1',
        },
    };
}

function mutationContext(
    invoke: (request: SproutHostCapabilityRequest) => Promise<unknown>,
    idempotencyKey = 'confluence-tool-key',
): SproutMutationToolContext {
    return {
        ...handlerContext(invoke),
        action: {
            idempotencyKey,
            actionSetId: 'action-set-1',
            actionId: 'action-1',
            approvalLevel: 'normal',
        },
    };
}

void test('Confluence integration agent exposes every package tool', () => {
    const granted = readIntegrationAgentToolIds();
    for (const toolId of [...READ_TOOL_ORDER, ...MUTATION_TOOL_ORDER]) {
        const workflowOnly = (WORKFLOW_ONLY_TOOL_IDS as readonly string[]).includes(toolId);
        assert.equal(granted.has(toolId), !workflowOnly, `${toolId} agent availability`);
    }
});

void test('Confluence descriptor collector exposes one canonical tool surface', () => {
    assert.deepEqual(readSproutNestPackage(SproutPackageModule)?.metadata, {
        apiVersion: 1,
        name: '@sprout/confluence',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [{name: '@sprout/core', range: '^3.0.0'}],
        agents: {directory: 'agents'},
    });
    const providers = readSproutPackageModuleDescriptorProviders(SproutPackageModule);
    assert.deepEqual(providers.map(({name}) => name), [
        'ConfluenceIntegrationProvider',
        'ConfluenceReadToolProvider',
        'ConfluenceMutationToolProvider',
    ]);
    const artifact = collectSproutPackageModuleArtifactContribution(SproutPackageModule);
    assert.deepEqual(
        artifact.contribution.contracts.map(({id}) => id),
        ['sprout://contracts/confluence-planning-documents'],
    );
    assert.deepEqual(
        artifact.contribution.requiredHostCapabilities,
        ['integration.http'],
    );
    const loaded = registries();
    assert.deepEqual(
        [...loaded.tools.keys()],
        [...READ_TOOL_ORDER, ...MUTATION_TOOL_ORDER],
    );
    for (const {descriptor} of loaded.tools.values()) {
        assert.deepEqual(descriptor.integrationIds, ['confluence'], descriptor.id);
        assert.deepEqual(
            descriptor.surfaces,
            (WORKFLOW_ONLY_TOOL_IDS as readonly string[]).includes(descriptor.id)
                ? ['workflow']
                : ['agent', 'workflow'],
            descriptor.id,
        );
    }

    const readOnlyIds = [...loaded.tools.values()]
        .filter(({descriptor}) => descriptor.effect === 'read')
        .map(({descriptor}) => descriptor.id)
        .sort();
    assert.deepEqual(readOnlyIds, [...READ_TOOL_IDS].sort());

    const mutationTools = [...loaded.tools.values()]
        .map(({descriptor}) => descriptor)
        .filter(({effect}) => effect === 'mutation');
    assert.equal(mutationTools.length, 18);
    assert.equal('actions' in artifact.contribution, false);
    const critical = mutationTools
        .filter(({approvalFloor}) => approvalFloor === 'critical')
        .map(({id}) => id)
        .sort();
    assert.deepEqual(critical, [...CRITICAL_TOOL_IDS].sort());
    assert.equal(
        mutationTools.filter(({approvalFloor}) => approvalFloor === 'normal').length,
        13,
    );
    const nonIdempotent = [...loaded.tools.values()]
        .map(({descriptor}) => descriptor)
        .filter(({idempotent}) => !idempotent)
        .map(({id}) => id)
        .sort();
    assert.deepEqual(nonIdempotent, [
        'add_page_comment',
        'create_confluence_blog_post',
        'create_confluence_space',
        'create_page_property',
        'move_confluence_page',
    ]);
});

void test('Confluence integration owns baseUrl validation and strict email/token PAT semantics', async () => {
    const loadedIntegration = registries().integrations.get('confluence');
    assert.ok(loadedIntegration);
    const integration = loadedIntegration.descriptor;
    assert.equal(integration.label, 'Confluence');
    assert.equal(integration.order, 30);
    assert.deepEqual(plain(integration.capabilities), {pat: true});
    assert.deepEqual(integration.configSecretFields, []);
    assert.deepEqual(integration.credentialSecretFields, ['accessToken']);

    assert.equal(integration.config.safeParse({
        baseUrl: 'https://example.atlassian.net',
        httpTimeoutMs: 600_000,
    }).success, true);
    for (const invalid of [
        {url: 'https://example.atlassian.net'},
        {baseUrl: 'https://user:secret@example.atlassian.net'},
        {baseUrl: 'https://example.atlassian.net/wiki'},
        {baseUrl: 'https://example.atlassian.net?token=secret'},
    ]) {
        assert.equal(integration.config.safeParse(invalid).success, false);
    }

    const connectorContext = {
        signal: new AbortController().signal,
        host: {invoke: async () => null},
        integration: {
            provider: 'confluence',
            config: {baseUrl: 'https://example.atlassian.net', httpTimeoutMs: 30_000},
        },
    };
    assert.equal(await integration.connector.isPatAvailable?.(connectorContext), true);
    const hints = await integration.connector.getPatHints?.(connectorContext);
    assert.equal(hints?.requiresEmail, true);
    const validatePat = integration.connector.validatePat;
    assert.ok(validatePat);
    const credential = await validatePat(
        '  user@example.com : api-token  ',
        connectorContext,
    );
    assert.deepEqual(plain(credential), {
        authType: 'pat_basic',
        accessToken: 'user@example.com:api-token',
        refreshToken: null,
        expiresAt: null,
        scopes: null,
        accountId: 'user@example.com',
    });
    await assert.rejects(
        async () => validatePat('not-a-token', connectorContext),
        /Ожидается `email:token`/u,
    );
});

void test('read tool uses the bounded integration HTTP port with Basic auth and mapping', async () => {
    const calls: SproutHostCapabilityRequest[] = [];
    let attempt = 0;
    const context = handlerContext(async (request) => {
        calls.push(request);
        attempt += 1;
        if (attempt === 1) return response(503, {message: 'temporarily unavailable'});
        return response(200, {
            results: [{
                content: {
                    id: '1001',
                    title: 'Architecture',
                    type: 'page',
                    status: 'current',
                    space: {
                        key: 'ENG',
                        name: 'Engineering',
                        type: 'global',
                        status: 'current',
                        _expandable: {},
                        _links: {},
                    },
                },
                title: 'Architecture',
                url: '/wiki/spaces/ENG/pages/1001',
                excerpt: 'Matched architecture',
                lastModified: '2026-07-29T00:00:00.000Z',
                breadcrumbs: [],
                entityType: 'content',
                iconCssClass: 'icon-page',
            }],
            start: 0,
            limit: 10,
            size: 1,
            totalSize: 1,
            cqlQuery: 'text ~ "runtime \\"boundary\\"" AND space = "ENG" AND type = page',
            searchDuration: 1,
            _links: {},
        });
    });
    const tool = readTool('search_confluence');
    const output = await tool.handler({
        query: 'runtime "boundary"',
        spaceKey: 'ENG',
        maxResults: 10,
    }, context);
    assert.deepEqual(output, {
        pages: [{
            id: '1001',
            title: 'Architecture',
            spaceKey: 'ENG',
            webUrl: '/wiki/spaces/ENG/pages/1001',
            excerpt: 'Matched architecture',
            lastModified: '2026-07-29T00:00:00.000Z',
            lastModifiedBy: null,
        }],
    });
    assert.equal(calls.length, 2);
    for (const call of calls) {
        assert.equal(call.capability, 'integration.http');
        assert.equal(call.operation, 'request');
        assert.ok(typeof call.input === 'object' && call.input !== null);
        const request = call.input as Record<string, unknown>;
        assert.equal(request.method, 'GET');
        const authorization = Object.entries(
            request.headers as Record<string, string>,
        ).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        assert.equal(
            authorization,
            `Basic ${Buffer.from('user@example.com:api-token').toString('base64')}`,
        );
        const url = new URL(String(request.url));
        assert.equal(url.origin, 'https://example.atlassian.net');
        assert.equal(url.pathname, '/wiki/rest/api/search');
        assert.equal(url.searchParams.get('limit'), '10');
        assert.equal(
            url.searchParams.get('cql'),
            'text ~ "runtime \\"boundary\\"" AND space = "ENG" AND type = page',
        );
    }
    assert.equal(JSON.stringify(output).includes('api-token'), false);
});

void test('page children preserves fail-closed pagination evidence', async () => {
    const tool = readTool('get_page_children');
    const valid = await tool.handler(
        {pageId: '1000', maxResults: 25},
        handlerContext(async () => response(200, {
            results: [{
                id: '1002',
                status: 'current',
                title: 'Child',
                spaceId: '10',
                childPosition: 0,
            }],
            _links: {next: '/children?cursor=next'},
        })),
    );
    assert.deepEqual(valid, {
        children: [{
            id: '1002',
            title: 'Child',
            spaceKey: null,
            webUrl: null,
            excerpt: null,
            lastModified: null,
            lastModifiedBy: null,
        }],
        hasNextPage: true,
        paginationEvidence: 'next_page',
        potentiallyTruncated: true,
        resultLimit: 25,
    });

    const invalid = await tool.handler(
        {pageId: '1000', maxResults: 25},
        handlerContext(async () => response(200, {
            _links: {},
        })),
    );
    assert.deepEqual(invalid, {
        children: [],
        hasNextPage: null,
        paginationEvidence: 'invalid',
        potentiallyTruncated: true,
        resultLimit: 25,
    });
});

void test('label content and operations follow the confluence.js response envelopes', async () => {
    const labelContent = readTool('get_label_content');
    const pages = await labelContent.handler(
        {label: 'architecture', maxResults: 10},
        handlerContext(async (request) => {
            const input = request.input as Record<string, unknown>;
            const url = new URL(String(input.url));
            assert.equal(url.pathname, '/wiki/rest/api/label');
            assert.equal(url.searchParams.get('name'), 'architecture');
            return response(200, {
                label: {
                    prefix: 'global',
                    name: 'architecture',
                    id: 'label-1',
                    label: 'architecture',
                },
                associatedContents: {
                    results: [
                        {contentType: 'page', contentId: 1001, title: 'Architecture'},
                        {contentType: 'blogpost', contentId: 1002, title: 'News'},
                    ],
                    start: 0,
                    limit: 10,
                    size: 2,
                },
            });
        }),
    );
    assert.deepEqual(pages, {
        pages: [{
            id: '1001',
            title: 'Architecture',
            spaceKey: null,
            webUrl: null,
            excerpt: null,
            lastModified: null,
            lastModifiedBy: null,
        }],
    });

    const operations = readTool('get_page_operations');
    assert.deepEqual(await operations.handler(
        {pageId: '1001'},
        handlerContext(async () => response(200, {
            operations: [{operation: 'update', targetType: 'page'}],
        })),
    ), {
        operations: [{operation: 'update', targetType: 'page'}],
    });
});

void test('v2 resource IDs are rejected before SDK path interpolation', async () => {
    const operations = readTool('get_page_operations');
    let calls = 0;
    await assert.rejects(
        async () => await operations.handler(
            {pageId: 'not/a/content-id'},
            handlerContext(async () => {
                calls += 1;
                return response(200, {operations: []});
            }),
        ),
        /must contain only digits/u,
    );
    assert.equal(calls, 0);
});

void test('space root lookup uses the exact root-depth endpoint', async () => {
    const tool = readTool('get_confluence_space_root_page');
    const paths: string[] = [];
    const result = await tool.handler(
        {spaceKey: 'ENG'},
        handlerContext(async (request) => {
            const input = request.input as Record<string, unknown>;
            const url = new URL(String(input.url));
            paths.push(url.pathname);
            if (url.pathname.endsWith('/spaces')) {
                assert.equal(url.searchParams.get('keys'), 'ENG');
                return response(200, {
                    results: [{id: '10', key: 'ENG', name: 'Engineering'}],
                });
            }
            assert.equal(url.pathname, '/wiki/api/v2/spaces/10/pages');
            assert.equal(url.searchParams.get('depth'), 'root');
            assert.equal(url.searchParams.get('limit'), '1');
            return response(200, {
                results: [{
                    id: '1001',
                    status: 'current',
                    title: 'Architecture',
                    spaceId: '10',
                    parentId: null,
                }],
                _links: {},
            });
        }),
    );
    assert.deepEqual(result, {
        spaceKey: 'ENG',
        pageId: '1001',
        source: 'root_page',
    });
    assert.deepEqual(paths, [
        '/wiki/api/v2/spaces',
        '/wiki/api/v2/spaces/10/pages',
    ]);
});

void test('createPage uses the durable SHA-256 marker and reuses its exact result', async () => {
    const loadedTool = registries().tools.get('create_confluence_page');
    assert.ok(loadedTool);
    const tool = loadedTool.descriptor;
    const idempotencyKey = 'create-page-tool-key';
    const marker = '<!-- sprout:idempotency='
        + createHash('sha256').update(idempotencyKey).digest('hex')
        + ' -->';
    const input = {
        spaceKey: 'ENG',
        title: 'Package architecture',
        body: '<p>Body</p>',
        parentId: '999',
    };
    const calls: SproutHostCapabilityRequest[] = [];
    const result = await tool.handler(input, mutationContext(async (request) => {
        calls.push(request);
        const hostInput = request.input as Record<string, unknown>;
        if (hostInput.method === 'GET') {
            const pathname = new URL(String(hostInput.url)).pathname;
            return pathname.endsWith('/spaces')
                ? response(200, {results: [{id: '10', key: 'ENG'}]})
                : response(200, {results: []});
        }
        return response(200, {
            id: '1003',
            _links: {webui: '/wiki/pages/1003'},
        });
    }, idempotencyKey));
    assert.deepEqual(result, {
        ok: true,
        id: '1003',
        webUrl: '/wiki/pages/1003',
    });
    assert.equal(calls.length, 3);
    const post = calls[2]?.input as Record<string, unknown>;
    assert.equal(post.method, 'POST');
    assert.equal(post.idempotencyKey, idempotencyKey);
    const body = JSON.parse(String(post.body)) as {
        body: {value: string};
    };
    assert.equal(body.body.value, '<p>Body</p>\n' + marker);

    let replayCalls = 0;
    const replay = await tool.handler(input, mutationContext(async (request) => {
        replayCalls += 1;
        const hostInput = request.input as Record<string, unknown>;
        assert.equal(hostInput.method, 'GET');
        if (new URL(String(hostInput.url)).pathname.endsWith('/spaces')) {
            return response(200, {results: [{id: '10', key: 'ENG'}]});
        }
        return response(200, {
            results: [{
                id: '1003',
                body: {storage: {value: '<p>Body</p>\n' + marker}},
                _links: {webui: '/wiki/pages/1003'},
            }],
        });
    }, idempotencyKey));
    assert.deepEqual(replay, result);
    assert.equal(replayCalls, 2);
});

void test('createPage transient preflight failure is retryable and never dispatches', async () => {
    const loadedTool = registries().tools.get('create_confluence_page');
    assert.ok(loadedTool);
    const tool = loadedTool.descriptor;
    const methods: string[] = [];
    await assert.rejects(
        async () => await tool.handler({
            spaceKey: 'ENG',
            title: 'Package architecture',
            body: '<p>Body</p>',
        }, mutationContext(async (request) => {
            const hostInput = request.input as Record<string, unknown>;
            methods.push(String(hostInput.method));
            const pathname = new URL(String(hostInput.url)).pathname;
            return pathname.endsWith('/spaces')
                ? response(200, {results: [{id: '10', key: 'ENG'}]})
                : response(503, {message: 'temporarily unavailable'});
        })),
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), true);
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'external_transient',
                code: 'confluence.create_page_precondition_failed',
                retryable: true,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.deepEqual(methods, ['GET', 'GET', 'GET', 'GET']);
});

void test('updatePage surfaces an uncertain call and a later invocation resolves by pre-read', async () => {
    const loadedTool = registries().tools.get('update_confluence_page');
    assert.ok(loadedTool);
    const tool = loadedTool.descriptor;
    const input = {
        pageId: '1001',
        title: 'After',
        body: '<p>After</p>',
        version: 4,
    };
    const firstMethods: string[] = [];
    await assert.rejects(
        async () => {
            await tool.handler(input, mutationContext(async (request) => {
                const hostInput = request.input as Record<string, unknown>;
                firstMethods.push(String(hostInput.method));
                if (hostInput.method === 'GET') {
                    return response(200, {
                        id: '1001',
                        title: 'Before',
                        body: {storage: {value: '<p>Before</p>'}},
                        space: {key: 'ENG'},
                        version: {number: 3},
                    });
                }
                assert.deepEqual(JSON.parse(String(hostInput.body)), {
                    id: '1001',
                    status: 'current',
                    title: 'After',
                    body: {value: '<p>After</p>', representation: 'storage'},
                    version: {number: 4},
                });
                throw new Error('connection reset after provider accepted request');
            }));
        },
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), false);
            return error instanceof Error
                && /failed a Confluence request/u.test(error.message);
        },
    );
    assert.deepEqual(firstMethods, ['GET', 'PUT']);

    const retryMethods: string[] = [];
    const resolved = await tool.handler(input, mutationContext(async (request) => {
        const hostInput = request.input as Record<string, unknown>;
        retryMethods.push(String(hostInput.method));
        return response(200, {
            id: '1001',
            title: 'After',
            body: {storage: {value: '<p>After</p>'}},
            space: {key: 'ENG'},
            version: {number: 4},
        });
    }));
    assert.deepEqual(resolved, {
        ok: true,
        message: 'Page 1001 updated to version 4.',
        conflict: false,
    });
    assert.deepEqual(retryMethods, ['GET']);
});

void test('known updatePage precondition reports no side effect without dispatch', async () => {
    const loadedTool = registries().tools.get('update_confluence_page');
    assert.ok(loadedTool);
    const tool = loadedTool.descriptor;
    const methods: string[] = [];
    await assert.rejects(
        async () => await tool.handler({
            pageId: '9999',
            title: 'After',
            body: '<p>After</p>',
            version: 2,
        }, mutationContext(async (request) => {
            const hostInput = request.input as Record<string, unknown>;
            methods.push(String(hostInput.method));
            return response(404, {message: 'not found'});
        })),
        (error: unknown) => {
            assert.equal(
                isSproutWorkflowFailureError(error),
                true,
                error instanceof Error
                    ? `${error.name}: ${error.message}`
                    : String(error),
            );
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'external_terminal',
                code: 'confluence.page_not_found',
                retryable: false,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.deepEqual(methods, ['GET']);
});

void test('createSpace accepts the v1 numeric ID after an empty v2 lookup', async () => {
    const tool = registries().tools.get('create_confluence_space')?.descriptor;
    assert.ok(tool);
    const methods: string[] = [];
    const created = await tool.handler({
        key: 'OPS',
        name: 'Operations',
        description: 'Runbooks',
    }, mutationContext(async (request) => {
        const input = request.input as Record<string, unknown>;
        methods.push(String(input.method));
        if (input.method === 'GET') {
            return response(200, {results: [], _links: {}});
        }
        assert.deepEqual(JSON.parse(String(input.body)), {
            key: 'OPS',
            name: 'Operations',
            description: {
                plain: {value: 'Runbooks', representation: 'plain'},
            },
        });
        return response(200, {
            id: 10,
            key: 'OPS',
            name: 'Operations',
            type: 'global',
            status: 'current',
            _expandable: {},
            _links: {webui: '/wiki/spaces/OPS'},
        });
    }));
    assert.deepEqual(created, {
        ok: true,
        id: '10',
        key: 'OPS',
        name: 'Operations',
        type: 'global',
        webUrl: '/wiki/spaces/OPS',
        description: null,
        homepageId: null,
    });
    assert.deepEqual(methods, ['GET', 'POST']);
});

void test('SDK mutation bodies carry IDs and slash labels use the query endpoint', async () => {
    const loaded = registries();
    const updateBlogPost = loaded.tools.get(
        'update_confluence_blog_post',
    )?.descriptor;
    assert.ok(updateBlogPost);
    const blogMethods: string[] = [];
    assert.deepEqual(await updateBlogPost.handler({
        blogPostId: '2001',
        title: 'After',
        body: '<p>After</p>',
        version: 2,
        status: 'draft',
        message: 'Updated by Sprout',
    }, mutationContext(async (request) => {
        const input = request.input as Record<string, unknown>;
        blogMethods.push(String(input.method));
        if (input.method === 'GET') {
            return response(200, {
                id: '2001',
                status: 'current',
                title: 'Before',
                body: {storage: {value: '<p>Before</p>'}},
                version: {number: 1},
            });
        }
        assert.deepEqual(JSON.parse(String(input.body)), {
            id: '2001',
            status: 'draft',
            title: 'After',
            body: {representation: 'storage', value: '<p>After</p>'},
            version: {number: 2, message: 'Updated by Sprout'},
        });
        return response(200, {id: '2001'});
    })), {
        ok: true,
        message: 'Blog post 2001 updated to version 2.',
    });
    assert.deepEqual(blogMethods, ['GET', 'PUT']);

    const removeLabel = loaded.tools.get(
        'remove_page_label',
    )?.descriptor;
    assert.ok(removeLabel);
    const labelPaths: string[] = [];
    assert.deepEqual(await removeLabel.handler(
        {pageId: '1001', label: 'team/platform'},
        mutationContext(async (request) => {
            const input = request.input as Record<string, unknown>;
            const url = new URL(String(input.url));
            labelPaths.push(url.pathname);
            if (input.method === 'GET') {
                return response(200, {
                    results: [{
                        id: 'label-1',
                        name: 'team/platform',
                        prefix: 'global',
                    }],
                    _links: {},
                });
            }
            assert.equal(input.method, 'DELETE');
            assert.equal(url.pathname, '/wiki/rest/api/content/1001/label');
            assert.equal(url.searchParams.get('name'), 'team/platform');
            return response(204, null);
        }),
    ), {ok: true, message: 'Label "team/platform" removed.'});
    assert.deepEqual(labelPaths, [
        '/wiki/api/v2/pages/1001/labels',
        '/wiki/rest/api/content/1001/label',
    ]);
});

void test('strict create tools reject pre-existing resources without dispatch', async () => {
    const loaded = registries();
    const createSpace = loaded.tools.get('create_confluence_space')?.descriptor;
    assert.ok(createSpace);
    const spaceMethods: string[] = [];
    await assert.rejects(
        async () => await createSpace.handler({
            key: 'ENG',
            name: 'Engineering',
        }, mutationContext(async (request) => {
            const hostInput = request.input as Record<string, unknown>;
            spaceMethods.push(String(hostInput.method));
            return response(200, {results: [{id: '10', key: 'ENG', name: 'Engineering'}]});
        })),
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), true);
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'external_terminal',
                code: 'confluence.space_conflict',
                retryable: false,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.deepEqual(spaceMethods, ['GET']);

    const createProperty = loaded.tools.get(
        'create_page_property',
    )?.descriptor;
    assert.ok(createProperty);
    const propertyMethods: string[] = [];
    await assert.rejects(
        async () => await createProperty.handler({
            pageId: '1001',
            key: 'sprout.state',
            value: {status: 'ready'},
        }, mutationContext(async (request) => {
            const hostInput = request.input as Record<string, unknown>;
            propertyMethods.push(String(hostInput.method));
            return response(200, {
                results: [{
                    id: '3001',
                    key: 'sprout.state',
                    value: {status: 'ready'},
                }],
                _links: {},
            });
        })),
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), true);
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'external_terminal',
                code: 'confluence.page_property_precondition_failed',
                retryable: false,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.deepEqual(propertyMethods, ['GET']);
});

void test('repeat-safe mutations short-circuit from current Confluence state', async () => {
    const loaded = registries();

    const label = loaded.tools.get('add_page_label')?.descriptor;
    assert.ok(label);
    let labelReads = 0;
    assert.deepEqual(await label.handler(
        {pageId: '1001', label: 'architecture'},
        mutationContext(async (request) => {
            labelReads += 1;
            assert.equal((request.input as Record<string, unknown>).method, 'GET');
            return response(200, {
                results: [{name: 'architecture', prefix: 'global'}],
                _links: {self: '/labels'},
            });
        }),
    ), {ok: true, message: 'Label "architecture" added.'});
    assert.equal(labelReads, 1);

    const task = loaded.tools.get('update_confluence_task_status')?.descriptor;
    assert.ok(task);
    let taskReads = 0;
    assert.deepEqual(await task.handler(
        {taskId: '2001', status: 'complete'},
        mutationContext(async (request) => {
            taskReads += 1;
            assert.equal((request.input as Record<string, unknown>).method, 'GET');
            return response(200, {id: '2001', status: 'complete'});
        }),
    ), {ok: true, message: 'Task 2001 marked complete.'});
    assert.equal(taskReads, 1);

    const deletePage = loaded.tools.get('delete_confluence_page')?.descriptor;
    assert.ok(deletePage);
    let deleteReads = 0;
    assert.deepEqual(await deletePage.handler(
        {pageId: '1001'},
        mutationContext(async (request) => {
            deleteReads += 1;
            assert.equal((request.input as Record<string, unknown>).method, 'GET');
            return response(404, {message: 'not found'});
        }),
    ), {ok: true, message: 'Page 1001 deleted.'});
    assert.equal(deleteReads, 1);

    const property = loaded.tools.get(
        'update_page_property',
    )?.descriptor;
    assert.ok(property);
    let propertyReads = 0;
    const propertyResult = await property.handler({
        pageId: '1001',
        propertyId: '3001',
        key: 'sprout.state',
        value: {status: 'ready'},
        version: 2,
    }, mutationContext(async (request) => {
        propertyReads += 1;
        assert.equal((request.input as Record<string, unknown>).method, 'GET');
        return response(200, {
            id: '3001',
            key: 'sprout.state',
            value: {status: 'ready'},
            version: {number: 2, message: null},
        });
    }));
    assert.deepEqual(plain(propertyResult), {
        ok: true,
        property: {
            id: '3001',
            key: 'sprout.state',
            value: {status: 'ready'},
            versionNumber: 2,
            versionMessage: null,
        },
    });
    assert.equal(propertyReads, 2);
});

void test('non-idempotent mutation tool dispatches once', async () => {
    const loaded = registries();
    const comment = loaded.tools.get('add_page_comment')?.descriptor;
    assert.ok(comment);
    const calls: SproutHostCapabilityRequest[] = [];
    assert.deepEqual(await comment.handler(
        {pageId: '1001', body: '<p>Reviewed</p>'},
        mutationContext(async (request) => {
            calls.push(request);
            return response(200, {id: '4001'});
        }, 'comment-tool-key'),
    ), {ok: true, commentId: '4001'});
    assert.equal(calls.length, 1);
    const post = calls[0]?.input as Record<string, unknown>;
    assert.equal(post.method, 'POST');
    assert.equal(post.idempotencyKey, 'comment-tool-key');

    const loadedTool = loaded.tools.get('delete_confluence_page');
    assert.ok(loadedTool);
    const tool = loadedTool.descriptor;
    let toolCalls = 0;
    assert.deepEqual(await tool.handler(
        {pageId: '1001'},
        mutationContext(async () => {
            toolCalls += 1;
            return response(404, {message: 'not found'});
        }),
    ), {ok: true, message: 'Page 1001 deleted.'});
    assert.equal(toolCalls, 1);
});
