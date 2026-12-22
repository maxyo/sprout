import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError, type SproutToolContext} from '@sprout/sdk';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
    z,
} from '@sprout/sdk/package';
import {CallResultSchema, RESERVED_HEADER_NAMES, type CallResult} from '../contracts/http-call';
import {
    HttpTargetConfigSchema,
    HttpTargetCredentialSchema,
    type HttpTargetConfig,
    type HttpTargetCredential,
} from '../contracts/http-target';

const REPORTABLE_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
    'content-type',
    'content-length',
    'content-encoding',
    'location',
    'retry-after',
    'cache-control',
    'etag',
    'last-modified',
    'x-request-id',
    'x-correlation-id',
    'x-trace-id',
    'ratelimit-limit',
    'ratelimit-remaining',
    'ratelimit-reset',
]);

export type HttpCallRequest = Readonly<{
    operationKey: string;
    operationId: string | null;
    contractDigest: string;
    method: string;
    url: string;
    query: Readonly<Record<string, readonly string[]>>;
    headers: Readonly<Record<string, string>>;
    body?: string;
    intent: string;
    maxResponseBytes: number;
    timeoutMs: number;
}>;

const HTTP_TOKEN_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;

@Injectable()
export class HttpTargetService {
    resolveInvocation(context: SproutToolContext): Readonly<{
        config: HttpTargetConfig;
        credential: HttpTargetCredential;
    }> {
        const invocation = context.integration;
        if (invocation === undefined || invocation.provider !== 'http-target') {
            throw new Error('An HTTP target call requires an exact http-target binding.');
        }
        return {
            config: HttpTargetConfigSchema.parse(invocation.config),
            credential: HttpTargetCredentialSchema.parse(invocation.credential),
        };
    }

    async call(
        rawRequest: HttpCallRequest,
        context: SproutToolContext,
        options: Readonly<{allowStateChange: boolean}>,
    ): Promise<CallResult> {
        const {config, credential} = this.resolveInvocation(context);
        const request = normalizeHttpCallRequest(rawRequest);
        const startedAt = Date.now();
        if (!isUnderTarget(config.targetUrl, request.url)) {
            return this.blocked(request, startedAt, 'Request escaped the configured target URL.');
        }

        const requestDigest = digestOf({
            request,
            authHeaderName: 'Authorization',
            authScheme: 'bearer',
        });
        let response: z.output<typeof SproutIntegrationHttpResponseSchema>;
        try {
            response = SproutIntegrationHttpResponseSchema.parse(
                await context.host.invoke({
                    capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                    operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                    input: SproutIntegrationHttpRequestSchema.parse({
                        url: withQuery(request.url, request.query),
                        method: request.method,
                        headers: {
                            ...request.headers,
                            Authorization: `Bearer ${credential.accessToken}`,
                        },
                        ...(request.body === undefined || request.body === ''
                            ? {}
                            : {body: request.body}),
                        timeoutMs: Math.min(request.timeoutMs, config.httpTimeoutMs),
                    }),
                }),
            );
        } catch (error) {
            return this.failed(
                request,
                requestDigest,
                startedAt,
                error,
                options.allowStateChange,
            );
        }

        const snippet = response.body.slice(0, request.maxResponseBytes);
        return CallResultSchema.parse({
            operationKey: request.operationKey,
            operationId: request.operationId,
            contractDigest: request.contractDigest,
            requestDigest,
            request: describeRequest(request),
            response: {
                status: response.status,
                headers: reportableHeaders(response.headers),
                setCookieCount: countSetCookie(response.headers),
                bodyBytes: Buffer.byteLength(response.body, 'utf8'),
                bodySha256: sha256(response.body),
                bodySnippet: snippet,
                bodyTruncated: snippet.length < response.body.length,
            },
            outcome: 'responded',
            detail: null,
            durationMs: Date.now() - startedAt,
        });
    }

    private blocked(
        request: HttpCallRequest,
        startedAt: number,
        detail: string,
    ): CallResult {
        return CallResultSchema.parse({
            operationKey: request.operationKey,
            operationId: request.operationId,
            contractDigest: request.contractDigest,
            requestDigest: digestOf(request),
            request: describeRequest(request),
            response: null,
            outcome: 'blocked_by_policy',
            detail,
            durationMs: Date.now() - startedAt,
        });
    }

    private failed(
        request: HttpCallRequest,
        requestDigest: string,
        startedAt: number,
        error: unknown,
        allowStateChange: boolean,
    ): CallResult {
        const detail = error instanceof Error ? error.message : String(error);
        if (allowStateChange) {
            throw new SproutWorkflowFailureError(
                `State-changing request ${request.operationKey} did not reach a definite outcome: ${detail}`,
                {
                    kind: 'external_transient',
                    code: 'qa.http_outcome_unknown',
                    retryable: false,
                    sideEffectState: 'ambiguous',
                },
                error,
            );
        }
        return CallResultSchema.parse({
            operationKey: request.operationKey,
            operationId: request.operationId,
            contractDigest: request.contractDigest,
            requestDigest,
            request: describeRequest(request),
            response: null,
            outcome: classifyFailure(detail),
            detail: detail.slice(0, 2_000),
            durationMs: Date.now() - startedAt,
        });
    }
}

export function normalizeHttpCallRequest(request: HttpCallRequest): HttpCallRequest {
    const query: Record<string, string[]> = {};
    for (const [rawKey, rawValues] of Object.entries(request.query)) {
        const key = rawKey.trim();
        if (key.length === 0) throw new TypeError('Query parameter names must not be empty.');
        if (Object.prototype.hasOwnProperty.call(query, key)) {
            throw new TypeError(`Query parameter names collide after normalization: ${key}`);
        }
        query[key] = rawValues.map((value) => wellFormed(value));
    }

    const headers: Record<string, string> = {};
    const seenHeaders = new Set<string>();
    for (const [rawName, value] of Object.entries(request.headers)) {
        const name = rawName.trim();
        const lowerName = name.toLowerCase();
        if (!HTTP_TOKEN_PATTERN.test(name)) throw new TypeError(`Invalid HTTP header: ${rawName}`);
        if (RESERVED_HEADER_NAMES.has(lowerName)) continue;
        if (seenHeaders.has(lowerName)) {
            throw new TypeError(`HTTP header names collide after normalization: ${name}`);
        }
        seenHeaders.add(lowerName);
        headers[name] = value;
    }
    return {...request, query, headers};
}

function describeRequest(request: HttpCallRequest): Record<string, unknown> {
    const body = request.body ?? '';
    return {
        method: request.method,
        url: request.url,
        query: request.query,
        headers: request.headers,
        body,
        intent: request.intent,
        authHeaderName: 'Authorization',
        authScheme: 'bearer',
        queryKeys: Object.keys(request.query).sort(),
        headerNames: Object.keys(request.headers).sort(),
        bodyBytes: Buffer.byteLength(body, 'utf8'),
        bodySha256: sha256(body),
        idempotencyKeyHeaderSent: false,
    };
}

function isUnderTarget(targetUrl: string, requestUrl: string): boolean {
    const target = new URL(targetUrl).toString().replace(/\/$/u, '');
    const request = new URL(requestUrl).toString().replace(/\/$/u, '');
    return request === target || request.startsWith(`${target}/`);
}

function classifyFailure(detail: string): 'timeout' | 'response_too_large' | 'transport_error' {
    const lowered = detail.toLowerCase();
    if (lowered.includes('too large')) return 'response_too_large';
    if (lowered.includes('timeout') || lowered.includes('timed out')) return 'timeout';
    return 'transport_error';
}

export function withQuery(
    url: string,
    query: Readonly<Record<string, readonly string[]>>,
): string {
    const search = new URLSearchParams();
    for (const key of Object.keys(query).sort()) {
        for (const value of query[key] ?? []) search.append(key, value);
    }
    const serialized = search.toString();
    return serialized.length === 0 ? url : `${url}?${serialized}`;
}

function reportableHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
    return Object.fromEntries(Object.entries(headers)
        .filter(([name]) => REPORTABLE_RESPONSE_HEADERS.has(name.toLowerCase()))
        .map(([name, value]) => [name.toLowerCase(), value]));
}

function countSetCookie(headers: Readonly<Record<string, string>>): number {
    return Object.keys(headers).filter((name) => name.toLowerCase() === 'set-cookie').length;
}

function wellFormed(value: string): string {
    return new URLSearchParams([['value', value]]).get('value') ?? '';
}

export function stableJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    return `{${Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
        .join(',')}}`;
}

export function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

export function digestOf(value: unknown): string {
    return sha256(stableJson(value));
}
