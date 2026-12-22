import type {V1Client, V2Client} from 'confluence.js' with {"resolution-mode": "import"};
import type {Client, SendRequestOptions} from 'confluence.js/core' with {"resolution-mode": "import"};
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
} from '@sprout/sdk/package';
import type {ConfluenceConfig, ConfluenceCredential, PackageContext} from './context';

type ConfluenceHttpMethod =
    | 'GET'
    | 'HEAD'
    | 'POST'
    | 'PUT'
    | 'PATCH'
    | 'DELETE'
    | 'OPTIONS';

type ConfluenceSdkModule = Readonly<{
    createV1Client(client: Client): V1Client;
    createV2Client(client: Client): V2Client;
}>;

// eslint-disable-next-line @typescript-eslint/no-implied-eval -- keeps native import() intact in CommonJS consumers
const importEsmModule = Function(
    'specifier',
    'return import(specifier)',
) as (specifier: string) => Promise<unknown>;

let confluenceSdkModule: Promise<ConfluenceSdkModule> | undefined;

export class ConfluenceHttpError extends Error {
    public constructor(public readonly status: number) {
        super(`Confluence request failed with HTTP status ${status}.`);
        this.name = 'ConfluenceHttpError';
    }
}

function requestUrl(
    baseUrl: string,
    path: string,
    searchParams: Readonly<Record<string, unknown>> | undefined,
): string {
    const url = new URL(path, `${baseUrl.replace(/\/+$/u, '')}/`);
    for (const [key, value] of Object.entries(searchParams ?? {})) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
            for (const item of value) {
                url.searchParams.append(key, serializeSearchParam(item));
            }
        } else {
            url.searchParams.set(key, serializeSearchParam(value));
        }
    }
    return url.toString();
}

function serializeSearchParam(value: unknown): string {
    if (
        typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
        || typeof value === 'bigint'
    ) {
        return String(value);
    }
    return JSON.stringify(value) ?? '';
}

function requestBody(body: unknown): string | undefined {
    if (body === undefined || body === null) return undefined;
    if (typeof body === 'string') return body;
    if (Buffer.isBuffer(body)) return body.toString('utf8');
    return JSON.stringify(body);
}

function waitForRetry(signal: AbortSignal, attempt: number): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('Confluence request was aborted.'));
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new Error('Confluence request was aborted.'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, Math.min(25 * (2 ** (attempt - 1)), 100));
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

function isConfluenceSdkModule(value: unknown): value is ConfluenceSdkModule {
    return value !== null
        && typeof value === 'object'
        && 'createV1Client' in value
        && typeof value.createV1Client === 'function'
        && 'createV2Client' in value
        && typeof value.createV2Client === 'function';
}

async function loadConfluenceSdkModule(): Promise<ConfluenceSdkModule> {
    const loaded = await importEsmModule('confluence.js');
    if (!isConfluenceSdkModule(loaded)) {
        throw new Error('confluence.js did not expose the expected client factories.');
    }
    return loaded;
}

export async function createConfluenceSdkClients(
    context: PackageContext,
    config: ConfluenceConfig,
    credential: ConfluenceCredential,
): Promise<Readonly<{v1: V1Client; v2: V2Client}>> {
    const transport = createConfluenceSdkClient(context, config, credential);
    confluenceSdkModule ??= loadConfluenceSdkModule();
    const {createV1Client, createV2Client} = await confluenceSdkModule;
    return {
        v1: createV1Client(transport),
        v2: createV2Client(transport),
    };
}

export function createConfluenceSdkClient(
    context: PackageContext,
    config: ConfluenceConfig,
    credential: ConfluenceCredential,
): Client {
    const separator = credential.accessToken.indexOf(':');
    if (separator <= 0 || separator === credential.accessToken.length - 1) {
        throw new Error('Confluence credential must contain email and API token.');
    }
    const authorization = `Basic ${Buffer.from(credential.accessToken, 'utf8').toString('base64')}`;
    return {
        async sendRequest<T>(options: SendRequestOptions<T>): Promise<T> {
            if (!context.host || typeof context.host.invoke !== 'function') {
                throw new Error(
                    `Required host capability "${SPROUT_INTEGRATION_HTTP_CAPABILITY}" is unavailable.`,
                );
            }
            const method: ConfluenceHttpMethod = options.method ?? 'GET';
            const url = requestUrl(config.baseUrl, options.url, options.searchParams);
            const body = requestBody(options.body);
            const idempotencyKey = 'action' in context
                ? context.action.idempotencyKey
                : undefined;
            const hostRequest = SproutIntegrationHttpRequestSchema.parse({
                url,
                method,
                headers: {
                    Accept: 'application/json',
                    Authorization: authorization,
                    ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
                    ...(options.headers ?? {}),
                },
                ...(body === undefined ? {} : {body}),
                timeoutMs: Math.min(config.httpTimeoutMs, 120_000),
                ...(idempotencyKey !== undefined
                    && idempotencyKey.trim().length > 0
                    && method !== 'GET'
                    ? {idempotencyKey}
                    : {}),
            });
            const maxAttempts = method === 'GET' ? 3 : 1;
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                let rawResponse: unknown;
                try {
                    rawResponse = await context.host.invoke({
                        capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                        operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                        input: hostRequest,
                    });
                } catch {
                    if (attempt < maxAttempts) {
                        await waitForRetry(context.signal, attempt);
                        continue;
                    }
                    throw new Error(
                        `Host capability "${SPROUT_INTEGRATION_HTTP_CAPABILITY}" failed `
                        + 'a Confluence request.',
                    );
                }
                const parsedResponse = SproutIntegrationHttpResponseSchema.safeParse(rawResponse);
                if (!parsedResponse.success) {
                    throw new Error(
                        `Host capability "${SPROUT_INTEGRATION_HTTP_CAPABILITY}" returned `
                        + 'an invalid Confluence HTTP response.',
                    );
                }
                const response = parsedResponse.data;
                if (
                    (response.status === 408
                        || response.status === 429
                        || response.status >= 500)
                    && attempt < maxAttempts
                ) {
                    await waitForRetry(context.signal, attempt);
                    continue;
                }
                if (response.status < 200 || response.status >= 300) {
                    throw new ConfluenceHttpError(response.status);
                }
                let data: unknown = null;
                if (response.body !== '') {
                    try {
                        data = JSON.parse(response.body) as unknown;
                    } catch {
                        throw new Error('Confluence returned a malformed JSON response.');
                    }
                }
                return options.schema === undefined ? data as T : options.schema.parse(data);
            }
            throw new ConfluenceHttpError(503);
        },
    };
}
