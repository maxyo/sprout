import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError, type SproutToolContext} from '@sprout/sdk';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY, SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema, SproutIntegrationHttpResponseSchema,
    type SproutIntegrationConnectorContext, z,
} from '@sprout/sdk/package';
import {
    RabbitMqConfigSchema, RabbitMqCredentialSchema, RabbitMqOutputSchema,
    RabbitMqRequestInputSchema,
} from './contracts';

type Config = z.output<typeof RabbitMqConfigSchema>;
type Credential = z.output<typeof RabbitMqCredentialSchema>;
type Request = z.output<typeof RabbitMqRequestInputSchema>;
type Host = SproutToolContext['host'];

export function redactRabbitMqResponse(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redactRabbitMqResponse);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        /password|secret|token|authorization|credential|uri|url/i.test(key)
            ? '[REDACTED]' : redactRabbitMqResponse(item),
    ]));
}

@Injectable()
export class RabbitMqClient {
    async invoke(input: unknown, context: SproutToolContext, mutation: boolean) {
        const request = RabbitMqRequestInputSchema.parse(input);
        let decodedPath = request.path;
        for (let i = 0; i < 4; i += 1) decodedPath = decodeURIComponent(decodedPath);
        if (!mutation && (request.method !== 'GET'
            || decodedPath.replace(/\/{2,}/gu, '/').startsWith('/api/aliveness-test'))) {
            throw new Error('This endpoint requires rabbitmq_request and approval.');
        }
        if (context.integration?.provider !== 'rabbitmq') {
            throw new Error('RabbitMQ requires an authorized connection binding.');
        }
        const config = RabbitMqConfigSchema.parse(context.integration.config);
        const credential = RabbitMqCredentialSchema.parse(context.integration.credential);
        return this.request(request, config, credential, context.host, mutation);
    }

    async validate(input: unknown, context: SproutIntegrationConnectorContext<Config>) {
        const credential = RabbitMqCredentialSchema.parse(input);
        const result = await this.request({method: 'GET', path: '/api/whoami', query: {}},
            RabbitMqConfigSchema.parse(context.integration.config), credential, context.host, false);
        z.object({name: z.string().min(1)}).parse(JSON.parse(result.data) as unknown);
        return credential;
    }

    private async request(request: Request, config: Config, credential: Credential, host: Host, mutation: boolean) {
        const url = new URL(request.path, new URL(config.url).origin);
        for (const [key, value] of Object.entries(request.query)) url.searchParams.set(key, value);
        let response: z.output<typeof SproutIntegrationHttpResponseSchema>;
        let responseStatus: number | undefined;
        try {
            response = SproutIntegrationHttpResponseSchema.parse(await host.invoke({
                capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                input: SproutIntegrationHttpRequestSchema.parse({
                    url: url.toString(), method: request.method,
                    headers: {
                        Accept: 'application/json',
                        Authorization: `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`,
                        ...(request.body === undefined ? {} : {'Content-Type': 'application/json'}),
                    },
                    ...(request.body === undefined ? {} : {body: JSON.stringify(request.body)}),
                    timeoutMs: config.httpTimeoutMs,
                }),
            }));
            responseStatus = response.status;
            if (response.status < 200 || response.status >= 300) {
                throw new Error(`RabbitMQ API returned HTTP ${response.status}.`);
            }
        } catch (error) {
            if (mutation) throw new SproutWorkflowFailureError(
                `RabbitMQ request outcome is unconfirmed${responseStatus === undefined ? '' : ` (HTTP ${responseStatus})`}. Inspect the resource before retrying.`, {
                    kind: 'unsafe_side_effect', code: responseStatus === undefined ? 'rabbitmq.outcome_unknown' : `rabbitmq.http_${responseStatus}`,
                    retryable: false, sideEffectState: 'ambiguous',
                });
            throw error;
        }
        let data = '';
        if (response.body.length > 0) {
            try { data = JSON.stringify(redactRabbitMqResponse(JSON.parse(response.body) as unknown)); }
            catch { data = '[Non-JSON response omitted]'; }
        }
        const bytes = Buffer.from(data);
        return RabbitMqOutputSchema.parse({
            status: response.status, defaultVhost: config.defaultVhost,
            data: bytes.length > config.maxResultBytes ? bytes.subarray(0, config.maxResultBytes).toString('utf8') : data,
            truncated: bytes.length > config.maxResultBytes,
        });
    }
}
