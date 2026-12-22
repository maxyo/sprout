import {Injectable, type OnModuleInit} from '@nestjs/common';
import {Agent, ProxyAgent, type Dispatcher} from 'undici';
import {z} from 'zod';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
    type SproutIntegrationHttpRequest,
    type SproutIntegrationHttpResponse,
} from '@sprout/sdk';
import {AppConfig} from '../../../platform/config/app.config';
import {createProxyDispatcher} from '../../../shared/utils/http-proxy';
import {
    PackageHostCapabilityError,
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityAdapter,
    type PackageHostCapabilityInvocation,
} from './package-host-capability-registry.service';

export const INTEGRATION_HTTP_HOST_CAPABILITY = SPROUT_INTEGRATION_HTTP_CAPABILITY;
export const INTEGRATION_HTTP_REQUEST_OPERATION = SPROUT_INTEGRATION_HTTP_OPERATION;

const MAX_REQUEST_BYTES = 1_048_576;
const MAX_RESPONSE_BYTES = 4_194_304;

export const IntegrationHttpRequestSchema = SproutIntegrationHttpRequestSchema;
export const IntegrationHttpResponseSchema = SproutIntegrationHttpResponseSchema;
export type IntegrationHttpRequest = SproutIntegrationHttpRequest;
export type IntegrationHttpResponse = SproutIntegrationHttpResponse;

@Injectable()
export class IntegrationHttpHostCapabilityService
implements PackageHostCapabilityAdapter, OnModuleInit {
    readonly capability = INTEGRATION_HTTP_HOST_CAPABILITY;
    readonly contextAccess = {integration: true} as const;
    private readonly proxyDispatcher: Dispatcher | undefined;
    private readonly proxyUrl: string | undefined;

    public constructor(
        private readonly registry: PackageHostCapabilityRegistry,
        config: AppConfig,
    ) {
        this.proxyDispatcher = createProxyDispatcher(config.proxyUrl);
        this.proxyUrl = config.proxyUrl.trim() || undefined;
    }

    onModuleInit(): void {
        this.registry.register(this);
    }

    async invoke(invocation: PackageHostCapabilityInvocation): Promise<unknown> {
        if (invocation.operation !== INTEGRATION_HTTP_REQUEST_OPERATION) {
            throw new PackageHostCapabilityError(
                'operation_unsupported',
                `Package host capability "${this.capability}" does not support `
                + `operation "${invocation.operation}".`,
            );
        }
        const request = parseRequest(invocation.input);
        const integration = invocation.integration;
        if (integration === undefined) {
            throw new PackageHostCapabilityError(
                'invocation_invalid',
                'Integration HTTP invocation requires validated integration config.',
            );
        }
        const url = buildRequestUrl(request);
        assertAllowedOrigin(url, integration.config);
        const requestBody = encodeRequestBody(request);
        const headers = buildHeaders(request);
        const ca = z.string().min(64).max(65536)
            .regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/u)
            .optional().safeParse(integration.config.httpCaCertificate);
        if (!ca.success) {
            throw new PackageHostCapabilityError('invocation_invalid', 'Invalid integration HTTP CA certificate.');
        }
        let connectionDispatcher: Dispatcher | undefined;
        try {
            if (ca.data !== undefined) {
                connectionDispatcher = this.proxyUrl === undefined
                    ? new Agent({connect: {ca: ca.data, rejectUnauthorized: true}})
                    : new ProxyAgent({uri: this.proxyUrl, requestTls: {ca: ca.data, rejectUnauthorized: true}});
            }
            return await this.fetchOnce(
                request,
                url,
                headers,
                requestBody,
                invocation.signal,
                connectionDispatcher ?? this.proxyDispatcher,
            );
        } catch (error) {
            if (invocation.signal.aborted) {
                throw new PackageHostCapabilityError(
                    'request_aborted',
                    'Integration HTTP request was aborted.',
                );
            }
            if (error instanceof PackageHostCapabilityError) throw error;
            throw new PackageHostCapabilityError(
                'request_failed',
                'Integration HTTP request failed.',
            );
        } finally {
            await connectionDispatcher?.destroy();
        }
    }

    private async fetchOnce(
        request: IntegrationHttpRequest,
        url: URL,
        headers: Headers,
        body: string | undefined,
        invocationSignal: AbortSignal,
        dispatcher: Dispatcher | undefined,
    ): Promise<IntegrationHttpResponse> {
        const timeoutSignal = AbortSignal.timeout(request.timeoutMs);
        const signal = AbortSignal.any([invocationSignal, timeoutSignal]);
        const response = await fetch(url, {
            method: request.method,
            headers,
            ...(body === undefined ? {} : {body}),
            redirect: 'manual',
            signal,
            ...(dispatcher === undefined ? {} : {dispatcher}),
        } as RequestInit & {dispatcher?: Dispatcher});
        const bodyText = await readBoundedResponseBody(response, MAX_RESPONSE_BYTES);
        return IntegrationHttpResponseSchema.parse({
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: bodyText,
        });
    }
}

function parseRequest(input: unknown): IntegrationHttpRequest {
    const parsed = SproutIntegrationHttpRequestSchema.safeParse(input);
    if (!parsed.success) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP request is invalid: '
            + parsed.error.issues.map((issue) =>
                `${issue.path.join('.') || '<root>'}: ${issue.message}`
            ).join('; '),
        );
    }
    return parsed.data;
}

function buildRequestUrl(request: IntegrationHttpRequest): URL {
    let url: URL;
    try {
        url = new URL(request.url);
    } catch {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP URL is invalid.',
        );
    }
    if (
        !['http:', 'https:'].includes(url.protocol)
        || url.username.length > 0
        || url.password.length > 0
        || url.hash.length > 0
    ) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP URL is outside the supported boundary.',
        );
    }
    if (url.toString().length > 8_192) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP URL exceeds the maximum length.',
        );
    }
    return url;
}

function assertAllowedOrigin(
    requestUrl: URL,
    config: Readonly<Record<string, unknown>>,
): void {
    const allowedOrigins = collectHttpOrigins(config);
    if (!allowedOrigins.has(requestUrl.origin)) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP destination is not allowed by validated package config.',
        );
    }
}

function collectHttpOrigins(value: unknown): ReadonlySet<string> {
    const origins = new Set<string>();
    const queue: Array<{value: unknown; depth: number}> = [{value, depth: 0}];
    let visited = 0;
    while (queue.length > 0 && visited < 2_048) {
        const next = queue.shift();
        if (next === undefined) break;
        visited++;
        if (next.depth > 12) continue;
        if (typeof next.value === 'string') {
            if (next.value.length > 8_192) continue;
            try {
                const url = new URL(next.value);
                if (
                    ['http:', 'https:'].includes(url.protocol)
                    && url.username.length === 0
                    && url.password.length === 0
                ) {
                    origins.add(url.origin);
                }
            } catch {
                continue;
            }
            continue;
        }
        if (Array.isArray(next.value)) {
            for (const item of next.value) {
                queue.push({value: item, depth: next.depth + 1});
            }
            continue;
        }
        if (isRecord(next.value)) {
            for (const item of Object.values(next.value)) {
                queue.push({value: item, depth: next.depth + 1});
            }
        }
    }
    return origins;
}

function encodeRequestBody(request: IntegrationHttpRequest): string | undefined {
    if (request.body === undefined) return undefined;
    if (Buffer.byteLength(request.body, 'utf8') > MAX_REQUEST_BYTES) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Integration HTTP request body exceeds the maximum size.',
        );
    }
    return request.body;
}

function buildHeaders(
    request: IntegrationHttpRequest,
): Headers {
    const headers = new Headers(request.headers);
    if (request.idempotencyKey !== undefined && !headers.has('idempotency-key')) {
        headers.set('idempotency-key', request.idempotencyKey);
    }
    return headers;
}

async function readBoundedResponseBody(
    response: Response,
    maxBytes: number,
): Promise<string> {
    if (response.body === null) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxBytes) {
            await reader.cancel();
            throw new PackageHostCapabilityError(
                'response_too_large',
                'Integration HTTP response exceeds the maximum size.',
            );
        }
        chunks.push(chunk.value);
    }
    const body = Buffer.concat(chunks.map((chunk) =>
        Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    ));
    return body.toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
