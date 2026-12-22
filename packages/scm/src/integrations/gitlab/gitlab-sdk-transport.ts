import {AsyncLocalStorage} from 'node:async_hooks';
import {
    createRequesterFn,
    type FormattedResponse,
    type RequestHandlerFn,
    type RequestOptions,
    type RequesterType,
    type ResourceOptions,
    type ResponseBodyTypes,
} from '@gitbeaker/requester-utils';
import {parse as parseQueryString} from 'qs';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
    type z,
} from '@sprout/sdk/package';
import type {InvocationContext} from '../../contracts/schemas';

export class GitLabApiError extends Error {
    private readonly rawResponseBody!: string;

    constructor(
        readonly status: number,
        readonly httpMethod: string,
        readonly apiPath: string,
        readonly providerRequestId: string | null,
        readonly providerMessage: string | null,
        readonly responseBodyBytes: number,
        responseBody: string,
        message: string,
    ) {
        super(message);
        this.name = 'GitLabApiError';
        Object.defineProperty(this, 'rawResponseBody', {
            value: responseBody,
            enumerable: false,
        });
    }

    responseBody(): string {
        return this.rawResponseBody;
    }
}

export class GitLabSdkTransport {
    private readonly idempotency = new AsyncLocalStorage<string>();
    readonly requesterFn: (resourceOptions: ResourceOptions) => RequesterType;

    constructor(
        private readonly host: InvocationContext['host'],
        private readonly signal: AbortSignal,
        private readonly timeoutMs: number,
    ) {
        const requestHandler: RequestHandlerFn = (endpoint, options) =>
            this.request(endpoint, options as RequestOptions);
        this.requesterFn = createRequesterFn(
            (_resourceOptions, requestOptions) => Promise.resolve(requestOptions),
            requestHandler,
        );
    }

    withIdempotencyKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
        return this.idempotency.run(key, operation);
    }

    private async request<T extends ResponseBodyTypes>(
        endpoint: string,
        options: RequestOptions,
    ): Promise<FormattedResponse<T>> {
        if (this.signal.aborted || options.signal?.aborted === true) {
            throw new DOMException('GitLab request aborted.', 'AbortError');
        }
        const formBody = options.body instanceof FormData ? options.body : null;
        const body = formBody === null ? options.body : formDataBody(formBody);
        const method = (options.method ?? 'GET').toUpperCase();
        const url = buildRequestUrl(options.prefixUrl, endpoint, options.searchParams);
        const request = SproutIntegrationHttpRequestSchema.parse({
            url,
            method,
            headers: {
                Accept: 'application/json',
                ...options.headers,
                ...(formBody === null ? {} : {'content-type': 'application/json'}),
            },
            ...(body === undefined ? {} : {body}),
            timeoutMs: Math.min(options.timeout ?? this.timeoutMs, this.timeoutMs),
            ...(method === 'GET' || this.idempotency.getStore() === undefined
                ? {}
                : {idempotencyKey: this.idempotency.getStore()}),
        });
        const attempts = method === 'GET' ? 2 : 1;
        let response: z.infer<typeof SproutIntegrationHttpResponseSchema> | null = null;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            response = SproutIntegrationHttpResponseSchema.parse(
                await this.host.invoke({
                    capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                    operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                    input: request,
                }),
            );
            if (attempt + 1 >= attempts || (response.status !== 429 && response.status < 500)) break;
        }
        if (response === null) throw new TypeError('GitLab HTTP host returned no response.');
        if (response.status < 200 || response.status >= 300) {
            throw gitLabApiError(response, method, new URL(url).pathname + new URL(url).search);
        }
        return {
            body: parseResponseBody(response.body, response.headers, options.asStream === true) as T,
            headers: response.headers,
            status: response.status,
        };
    }
}

function formDataBody(form: FormData): string {
    const fields: Record<string, string> = {};
    for (const [key, value] of form.entries()) {
        if (typeof value !== 'string') {
            throw new TypeError('GitLab binary multipart requests are not supported by this integration.');
        }
        if (fields[key] !== undefined) {
            throw new TypeError('GitLab multipart request contains duplicate fields.');
        }
        fields[key] = value;
    }
    return JSON.stringify(parseQueryString(fields));
}

function buildRequestUrl(prefixUrl: string | undefined, endpoint: string, searchParams?: string): string {
    const base = (prefixUrl ?? '').replace(/\/+$/u, '');
    const path = endpoint.replace(/^\/+/, '');
    const value = `${base}/${path}${searchParams ? `?${searchParams}` : ''}`;
    return new URL(value).toString();
}

function parseResponseBody(
    body: string,
    headers: Readonly<Record<string, string>>,
    asStream: boolean,
): ResponseBodyTypes {
    if (asStream) return body;
    if (body.trim() === '') return null;
    if (body.length > 8_000_000) throw new TypeError('GitLab response exceeds package bounds.');
    const contentType = responseHeader(headers, 'content-type') ?? '';
    if (contentType.includes('json')) return JSON.parse(body) as ResponseBodyTypes;
    try {
        return JSON.parse(body) as ResponseBodyTypes;
    } catch {
        return body;
    }
}

function gitLabApiError(
    response: z.infer<typeof SproutIntegrationHttpResponseSchema>,
    method: string,
    path: string,
): GitLabApiError {
    const apiPath = diagnosticApiPath(path.replace(/^\/api\/v4/u, ''));
    const requestId = responseHeader(response.headers, 'x-request-id');
    const providerRequestId = requestId === undefined
        ? null
        : redactDiagnosticText(requestId.trim()).slice(0, 512) || null;
    const providerMessage = diagnosticProviderMessage(response.body);
    const requestIdSuffix = providerRequestId === null ? '' : ` (requestId=${providerRequestId})`;
    const providerMessageSuffix = providerMessage === null ? '' : `: ${providerMessage}`;
    return new GitLabApiError(
        response.status,
        method,
        apiPath,
        providerRequestId,
        providerMessage,
        Buffer.byteLength(response.body, 'utf8'),
        response.body,
        `GitLab API ${method} ${apiPath} returned HTTP ${response.status}`
            + `${requestIdSuffix}${providerMessageSuffix}.`,
    );
}

function diagnosticApiPath(pathValue: string): string {
    const parsed = new URL(pathValue, 'https://gitlab.invalid');
    for (const key of [...parsed.searchParams.keys()]) {
        if (/(?:token|secret|password|authorization|private[-_]?key)/iu.test(key)) {
            parsed.searchParams.set(key, '[REDACTED]');
        }
    }
    return redactDiagnosticText(`${parsed.pathname}${parsed.search}`).slice(0, 4_096);
}

function diagnosticProviderMessage(body: string): string | null {
    if (body.trim().length === 0 || body.length > 64_000) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body) as unknown;
    } catch {
        return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    for (const key of ['message', 'error_description', 'error']) {
        const value = record[key];
        if (typeof value !== 'string' || value.trim().length === 0) continue;
        return redactDiagnosticText(value.trim()).slice(0, 1_000);
    }
    return null;
}

function redactDiagnosticText(value: string): string {
    return value
        .replace(/\bBearer\s+[^\s,;]+/giu, 'Bearer [REDACTED]')
        .replace(/\bglpat-[A-Za-z0-9_-]+/gu, '[REDACTED]')
        .replace(/([?&](?:access_token|private_token|token|secret|password)=)[^&#\s]+/giu, '$1[REDACTED]');
}

function responseHeader(
    headers: Readonly<Record<string, string>>,
    name: string,
): string | undefined {
    const values = Object.entries(headers)
        .filter(([key]) => key.toLowerCase() === name.toLowerCase())
        .map(([, value]) => value.trim());
    if (values.length === 0) return undefined;
    if (new Set(values).size !== 1) {
        throw new TypeError(`GitLab response contains conflicting ${name} headers.`);
    }
    return values[0];
}
