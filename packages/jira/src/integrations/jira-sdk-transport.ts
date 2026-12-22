import axios, {
    AxiosError,
    AxiosHeaders,
    type AxiosAdapter,
    type AxiosResponse,
    type InternalAxiosRequestConfig,
} from 'axios';
import type {z} from '@sprout/sdk/package';
import {
    HTTP_CAPABILITY,
    HTTP_OPERATION,
    HttpResponseSchema,
    type JiraConfig,
} from '../contracts/integration.schemas';

type JiraSdkTransportContext = Readonly<{
    signal: AbortSignal;
    host: Readonly<{
        invoke(request: Readonly<{
            capability: string;
            operation: string;
            input: unknown;
        }>): Promise<unknown>;
    }>;
}>;

type JiraHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

function normalizeMethod(value: string | undefined): JiraHttpMethod {
    const method = (value ?? 'GET').toUpperCase();
    if (
        method === 'GET'
        || method === 'HEAD'
        || method === 'POST'
        || method === 'PUT'
        || method === 'PATCH'
        || method === 'DELETE'
        || method === 'OPTIONS'
    ) {
        return method;
    }
    throw new Error(`Jira.js produced unsupported HTTP method "${method}".`);
}

function normalizeHeaders(config: InternalAxiosRequestConfig): Record<string, string> {
    const headers = AxiosHeaders.from(config.headers).toJSON(true);
    return Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
            name,
            Array.isArray(value) ? value.join(', ') : String(value),
        ]),
    );
}

function requestBody(data: unknown): string | undefined {
    if (data === undefined || data === null) return undefined;
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    return JSON.stringify(data);
}

function delayWithSignal(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('Jira invocation was aborted.'));
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(resolve, milliseconds);
        signal.addEventListener('abort', () => {
            clearTimeout(timeout);
            reject(new Error('Jira invocation was aborted.'));
        }, {once: true});
    });
}

async function invokeHttp(
    context: JiraSdkTransportContext,
    input: Readonly<{
        url: string;
        method: JiraHttpMethod;
        headers: Readonly<Record<string, string>>;
        body?: string;
        timeoutMs: number;
        idempotencyKey?: string;
    }>,
): Promise<z.infer<typeof HttpResponseSchema>> {
    if (!context.host || typeof context.host.invoke !== 'function') {
        throw new Error('Jira package requires the integration.http host capability.');
    }
    return HttpResponseSchema.parse(await context.host.invoke({
        capability: HTTP_CAPABILITY,
        operation: HTTP_OPERATION,
        input,
    }));
}

function failedResponseError(
    config: InternalAxiosRequestConfig,
    response: AxiosResponse<unknown>,
): AxiosError {
    const code = response.status >= 500
        ? AxiosError.ERR_BAD_RESPONSE
        : AxiosError.ERR_BAD_REQUEST;
    const details = jiraErrorDetails(response.data);
    return new AxiosError(
        `Jira API returned HTTP ${response.status}${details === null ? '.' : `: ${details}`}`,
        code,
        config,
        undefined,
        response,
    );
}

function jiraErrorDetails(value: unknown): string | null {
    let parsed: unknown = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value) as unknown;
        } catch {
            return null;
        }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const messages = Array.isArray(record.errorMessages)
        ? record.errorMessages.filter((item): item is string => typeof item === 'string')
        : [];
    const fieldErrors = record.errors !== null
        && typeof record.errors === 'object'
        && !Array.isArray(record.errors)
        ? Object.entries(record.errors as Record<string, unknown>)
            .flatMap(([field, error]) => typeof error === 'string' ? [`${field}: ${error}`] : [])
        : [];
    const details = [...messages, ...fieldErrors]
        .map((message) => message.replace(/\s+/gu, ' ').trim())
        .filter((message) => message.length > 0)
        .join('; ');
    if (details.length === 0) return null;
    return details.length <= 1_024 ? details : `${details.slice(0, 1_023)}…`;
}

export function createJiraSdkAdapter(
    context: JiraSdkTransportContext,
    config: JiraConfig,
    options: Readonly<{idempotencyKey?: string; maxAttempts: number}>,
): AxiosAdapter {
    return async (requestConfig) => {
        const method = normalizeMethod(requestConfig.method);
        const url = axios.getUri(requestConfig);
        const body = requestBody(requestConfig.data);
        for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
            const hostResponse = await invokeHttp(context, {
                url,
                method,
                headers: normalizeHeaders(requestConfig),
                ...(body === undefined ? {} : {body}),
                timeoutMs: config.httpTimeoutMs,
                ...(options.idempotencyKey === undefined
                    ? {}
                    : {idempotencyKey: options.idempotencyKey}),
            });
            const response: AxiosResponse<unknown> = {
                data: hostResponse.body === '' ? null : hostResponse.body,
                status: hostResponse.status,
                statusText: String(hostResponse.status),
                headers: AxiosHeaders.from(hostResponse.headers),
                config: requestConfig,
            };
            const validateStatus = requestConfig.validateStatus
                ?? ((status: number) => status >= 200 && status < 300);
            if (validateStatus(response.status)) return response;
            if (
                attempt < options.maxAttempts
                && method === 'GET'
                && [408, 425, 429, 500, 502, 503, 504].includes(response.status)
            ) {
                await delayWithSignal(attempt * 100, context.signal);
                continue;
            }
            throw failedResponseError(requestConfig, response);
        }
        throw new Error(`Jira request retry exhausted for ${method} ${url}.`);
    };
}
