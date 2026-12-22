import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {isSproutWorkflowFailureError, type SproutToolContext} from '@sprout/sdk';
import {OpenApiProbeInputSchema, OpenApiRequestInputSchema} from '../src/contracts/openapi';
import {HttpTargetConfigSchema} from '../src/contracts/http-target';
import {HttpTargetService} from '../src/integrations/http-target.service';
import {OpenApiCatalogService} from '../src/integrations/openapi-catalog.service';
import {HttpTargetIntegrationProvider} from '../src/integrations/http-target-integration.provider';
import {QaReportService} from '../src/tools/qa-report-tool.group';
import {QaSessionService} from '../src/tools/qa-session-tool.group';

const SWAGGER_URL = 'https://staging.example.test/openapi.yaml';
const TARGET_URL = 'https://staging.example.test/api';

const OPENAPI_DOCUMENT = `
openapi: 3.0.3
info:
  title: Orders API
  version: "2026-08-12"
components:
  parameters:
    OrderId:
      name: orderId
      in: path
      required: true
      schema:
        type: string
    TraceId:
      name: traceId
      in: header
      required: false
      schema:
        type: string
  schemas:
    CreateOrder:
      type: object
      additionalProperties: false
      properties:
        id:
          type: string
        items:
          type: array
          items:
            type: string
      required: [id]
paths:
  /orders/{orderId}:
    parameters:
      - $ref: '#/components/parameters/OrderId'
    get:
      operationId: getOrder
      summary: Get one order
      description: Read one order by id.
      tags: [orders]
      parameters:
        - name: expand
          in: query
          required: false
          style: form
          explode: true
          schema:
            type: array
            items:
              type: string
        - $ref: '#/components/parameters/TraceId'
      responses:
        '200':
          description: ok
  /orders:
    post:
      operationId: createOrder
      summary: Create order
      description: Create one order.
      tags: [orders]
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/CreateOrder'
      responses:
        '201':
          description: created
`;

type HttpInvocation = Readonly<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
}>;

function config(overrides: Record<string, unknown> = {}) {
    return HttpTargetConfigSchema.parse({
        label: 'staging / order-api',
        environment: 'staging',
        swaggerUrl: SWAGGER_URL,
        targetUrl: TARGET_URL,
        httpTimeoutMs: 15_000,
        ...overrides,
    });
}

function workflowContext(
    response: {status: number; headers?: Record<string, string>; body?: string} | Error,
    invoked: HttpInvocation[] = [],
): SproutToolContext {
    return {
        origin: {kind: 'workflow', runId: 'run-1', stepId: 'http'},
        caller: {},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/qa',
            version: '1.0.0',
            artifactDigest: `sha256:${'0'.repeat(64)}`,
            configRevision: `sha256:${'1'.repeat(64)}`,
        },
        runId: 'run-1',
        stepId: 'http',
        workflow: {
            name: 'manual-test',
            catalogSnapshotId: 'catalog-test',
            stepAttemptId: 'http',
            runStartedAt: '2026-08-13T00:00:00.000Z',
        },
        package: {
            name: '@sprout/qa',
            version: '1.0.0',
            configRevision: `sha256:${'1'.repeat(64)}`,
        },
        integration: {
            provider: 'http-target',
            config: config(),
            credential: {
                authType: 'pat_bearer',
                accessToken: 'super-secret-token',
                refreshToken: null,
                expiresAt: null,
                accountId: null,
                scopes: null,
            },
        },
        host: {
            invoke: ({input}: {input: unknown}) => {
                invoked.push(input as HttpInvocation);
                if (response instanceof Error) return Promise.reject(response);
                return Promise.resolve({
                    status: response.status,
                    headers: response.headers ?? {},
                    body: response.body ?? '',
                });
            },
        },
        signal: new AbortController().signal,
    } as unknown as SproutToolContext;
}

async function loadCatalog(
    service = new OpenApiCatalogService(),
    body = OPENAPI_DOCUMENT,
) {
    const requests: HttpInvocation[] = [];
    const catalog = await service.load(config(), {
        invoke: async ({input}) => {
            requests.push(input as HttpInvocation);
            return {
                status: 200,
                headers: {'content-type': 'application/yaml'},
                body,
            };
        },
    });
    return {catalog, requests, service};
}

void test('OpenAPI catalog loads internal refs and supports search/get', async () => {
    const {catalog, requests, service} = await loadCatalog();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, SWAGGER_URL);
    assert.equal(catalog.title, 'Orders API');
    assert.equal(catalog.version, '2026-08-12');
    assert.equal(catalog.operations.length, 2);
    assert.match(catalog.digest, /^sha256:[0-9a-f]{64}$/u);

    const search = service.search(catalog, 'create order', 5);
    assert.deepEqual(search.matches.map(({operationKey}) => operationKey), ['POST /orders']);

    const operation = service.operation(catalog, 'GET /orders/{orderId}');
    assert.equal(operation.operationId, 'getOrder');
    assert.deepEqual(
        operation.parameters.map(({name, in: location}) => `${location}:${name}`),
        ['path:orderId', 'query:expand', 'header:traceId'],
    );
});

void test('catalog tolerates required false emitted inside schema objects', async () => {
    const document = OPENAPI_DOCUMENT.replace(
        'items:\n            type: string',
        'items:\n            required: false\n            type: string',
    );
    const {catalog, service} = await loadCatalog(new OpenApiCatalogService(), document);
    const operation = service.operation(catalog, 'POST /orders');
    assert.deepEqual(
        operation.requestBody?.content['application/json'],
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                id: {type: 'string'},
                items: {type: 'array', items: {type: 'string'}},
            },
            required: ['id'],
        },
    );
});

void test('staged setup derives target, environment and bearer hints from OpenAPI', async () => {
    const document = OPENAPI_DOCUMENT
        .replace('components:', `servers:\n  - url: https://orders.staging.example.test/api\ncomponents:`)
        .replace('  parameters:', `  securitySchemes:\n    serviceToken:\n      type: http\n      scheme: bearer\n      bearerFormat: JWT\n  parameters:`);
    const provider = new HttpTargetIntegrationProvider(new OpenApiCatalogService());
    const prepared = await provider.prepareSetup(
        {swaggerUrl: SWAGGER_URL},
        {
            signal: new AbortController().signal,
            integration: {provider: 'http-target', config: {swaggerUrl: SWAGGER_URL}},
            host: {
                invoke: async () => ({
                    status: 200,
                    headers: {'content-type': 'application/yaml'},
                    body: document,
                }),
            },
        },
    );
    assert.equal(prepared.connectionAlias, 'Orders API');
    assert.deepEqual(prepared.editableConfigPaths, ['environment']);
    assert.deepEqual(prepared.config, {
        label: 'Orders API',
        environment: 'staging',
        swaggerUrl: SWAGGER_URL,
        targetUrl: 'https://orders.staging.example.test/api',
        httpTimeoutMs: 15_000,
    });
    assert.equal(prepared.patHints?.tokenPlaceholder, '<JWT token>');
});

void test('catalog rejects unsupported versions, external refs and circular refs', async () => {
    await assert.rejects(
        () => loadCatalog(new OpenApiCatalogService(), OPENAPI_DOCUMENT.replace(
            'openapi: 3.0.3',
            'openapi: 2.0.0',
        )),
        /Invalid Swagger\/OpenAPI document/u,
    );
    await assert.rejects(
        () => loadCatalog(new OpenApiCatalogService(), OPENAPI_DOCUMENT.replace(
            "$ref: '#/components/schemas/CreateOrder'",
            "$ref: 'https://schemas.example.test/create-order.yaml'",
        )),
        /external \$ref/u,
    );
    const circular = OPENAPI_DOCUMENT.replace(
        'type: object\n      additionalProperties: false',
        "$ref: '#/components/schemas/CreateOrder'",
    );
    await assert.rejects(
        () => loadCatalog(new OpenApiCatalogService(), circular),
        /Invalid Swagger\/OpenAPI document|circular \$ref/u,
    );
});

void test('OpenAPI prepareCall resolves path/query/header/body against the contract', async () => {
    const {catalog, service} = await loadCatalog();
    const probe = service.prepareCall(
        config(),
        catalog,
        OpenApiProbeInputSchema.parse({
            operationKey: 'GET /orders/{orderId}',
            contractDigest: catalog.digest,
            path: {orderId: 'ord-1'},
            query: {expand: ['items', 'events']},
            headers: {traceId: 'trace-1'},
            intent: 'read one order',
        }),
        false,
    );
    assert.equal(probe.url, `${TARGET_URL}/orders/ord-1`);
    assert.deepEqual(probe.query, {expand: ['items', 'events']});
    assert.deepEqual(probe.headers, {traceId: 'trace-1'});

    const request = service.prepareCall(
        config(),
        catalog,
        OpenApiRequestInputSchema.parse({
            operationKey: 'POST /orders',
            contractDigest: catalog.digest,
            body: {id: 'ord-2', items: ['sku-1']},
            intent: 'create one order',
        }),
        true,
    );
    assert.equal(request.method, 'POST');
    assert.equal(request.url, `${TARGET_URL}/orders`);
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.body, JSON.stringify({id: 'ord-2', items: ['sku-1']}));
});

void test('HTTP calls add bearer auth and record the canonical request', async () => {
    const openapi = new OpenApiCatalogService();
    const http = new HttpTargetService();
    const {catalog} = await loadCatalog(openapi);
    const prepared = openapi.prepareCall(
        config(),
        catalog,
        OpenApiProbeInputSchema.parse({
            operationKey: 'GET /orders/{orderId}',
            contractDigest: catalog.digest,
            path: {orderId: 'ord-3'},
            query: {expand: ['items']},
            headers: {traceId: 'trace-2'},
            intent: 'inspect one order',
            maxResponseBytes: 512,
        }),
        false,
    );
    const invoked: HttpInvocation[] = [];
    const result = await http.call(
        prepared,
        workflowContext({status: 200, body: '{"id":"ord-3","ok":true}'}, invoked),
        {allowStateChange: false},
    );

    assert.equal(invoked.length, 1);
    assert.equal(invoked[0]?.url, `${TARGET_URL}/orders/ord-3?expand=items`);
    assert.equal(invoked[0]?.headers.Authorization, 'Bearer super-secret-token');
    assert.equal(invoked[0]?.headers.traceId, 'trace-2');
    assert.equal(result.request.url, `${TARGET_URL}/orders/ord-3`);
    assert.deepEqual(result.request.query, {expand: ['items']});
    assert.deepEqual(result.request.headers, {traceId: 'trace-2'});
    assert.equal(result.request.authHeaderName, 'Authorization');
    assert.equal(result.request.authScheme, 'bearer');
    assert.equal(result.response?.bodyTruncated, false);
});

void test('HTTP calls block target escapes before dispatch', async () => {
    const result = await new HttpTargetService().call(
        {
            operationKey: 'GET /orders/{orderId}',
            operationId: 'getOrder',
            contractDigest: `sha256:${'a'.repeat(64)}`,
            method: 'GET',
            url: 'https://elsewhere.example.test/api/orders/ord-4',
            query: {},
            headers: {},
            intent: 'escape the target',
            maxResponseBytes: 1_024,
            timeoutMs: 5_000,
        },
        workflowContext({status: 200}, []),
        {allowStateChange: false},
    );
    assert.equal(result.outcome, 'blocked_by_policy');
    assert.equal(result.response, null);
});

void test('OpenAPI paths cannot traverse outside the target base path', async () => {
    const traversalDocument = OPENAPI_DOCUMENT.replace(
        '  /orders:',
        '  /../admin:',
    );
    const {catalog, service} = await loadCatalog(
        new OpenApiCatalogService(),
        traversalDocument,
    );
    assert.throws(() => service.prepareCall(
        config(),
        catalog,
        OpenApiRequestInputSchema.parse({
            operationKey: 'POST /../admin',
            contractDigest: catalog.digest,
            body: {id: 'ord-escape'},
            intent: 'must remain under target',
        }),
        true,
    ), /escapes the configured target URL/u);
});

void test('state-changing transport failures stay outcome-uncertain', async () => {
    const openapi = new OpenApiCatalogService();
    const {catalog} = await loadCatalog(openapi);
    const prepared = openapi.prepareCall(
        config(),
        catalog,
        OpenApiRequestInputSchema.parse({
            operationKey: 'POST /orders',
            contractDigest: catalog.digest,
            body: {id: 'ord-5'},
            intent: 'create order',
        }),
        true,
    );
    await assert.rejects(
        () => new HttpTargetService().call(
            prepared,
            workflowContext(new Error('socket hang up')),
            {allowStateChange: true},
        ),
        (error: unknown) => isSproutWorkflowFailureError(error)
            && error.workflowFailure.code === 'qa.http_outcome_unknown'
            && error.workflowFailure.sideEffectState === 'ambiguous',
    );
});

void test('journal extraction and Postman export stay aligned with OpenAPI calls', async () => {
    const openapi = new OpenApiCatalogService();
    const http = new HttpTargetService();
    const session = new QaSessionService(http, openapi);
    const {catalog} = await loadCatalog(openapi);
    const prepared = openapi.prepareCall(
        config(),
        catalog,
        OpenApiProbeInputSchema.parse({
            operationKey: 'GET /orders/{orderId}',
            contractDigest: catalog.digest,
            path: {orderId: 'ord-6'},
            headers: {traceId: 'trace-3'},
            intent: 'replayable order read',
        }),
        false,
    );
    const response = await http.call(
        prepared,
        workflowContext({status: 200, body: '{"id":"ord-6"}'}),
        {allowStateChange: false},
    );
    const journal = await session.collectJournal(
        {claimedRequestCount: 1, settleMs: 0, limit: 10},
        {
            origin: {kind: 'workflow', runId: 'run-1', stepId: 'journal'},
            caller: {},
            integrations: new Map(),
            packageSnapshot: {
                name: '@sprout/qa',
                version: '1.0.0',
                artifactDigest: `sha256:${'0'.repeat(64)}`,
                configRevision: `sha256:${'1'.repeat(64)}`,
            },
            runId: 'run-1',
            stepId: 'journal',
            workflow: {
                name: 'manual-test',
                catalogSnapshotId: 'catalog-test',
                stepAttemptId: 'journal',
                runStartedAt: '2026-08-13T00:00:00.000Z',
            },
            package: {
                name: '@sprout/qa',
                version: '1.0.0',
                configRevision: `sha256:${'1'.repeat(64)}`,
            },
            host: {
                invoke: async ({operation}: {operation: string}) => operation === 'listToolCalls'
                    ? {
                        entries: [{
                            sequence: 0,
                            agentName: 'api-tester',
                            toolName: 'openapi_probe',
                            status: 'success',
                            durationMs: 1,
                            params: {intent: 'replayable order read'},
                            parsedParams: true,
                            response,
                            parsedResponse: true,
                        }],
                        totalCount: 1,
                        truncated: false,
                        settled: true,
                    }
                    : {entries: [], truncated: false},
            },
            signal: new AbortController().signal,
        } as unknown as SproutToolContext,
    );
    assert.equal(journal.httpCalls.length, 1);
    assert.equal(journal.httpCalls[0]?.operationKey, 'GET /orders/{orderId}');
    assert.deepEqual(journal.httpCalls[0]?.headers, {traceId: 'trace-3'});

    const exported = new QaReportService().buildPostmanCollection({
        journal,
        targetLabel: 'staging / order-api',
        targetUrl: TARGET_URL,
    });
    assert.match(exported.collection ?? '', /"key":"baseUrl","type":"string","value":"https:\/\/staging\.example\.test\/api"/u);
    assert.match(exported.collection ?? '', /"type":"bearer"/u);
    assert.equal(exported.collection?.includes('super-secret-token'), false);
});
