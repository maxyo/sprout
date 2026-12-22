import {IntegrationInvocationService} from '../../integrations/audit/integration-invocation.service';
import {
    BadRequestException,
    Injectable,
    Optional,
    NotFoundException,
    PayloadTooLargeException,
    UnauthorizedException,
    UnprocessableEntityException,
} from '@nestjs/common';
import {
    IntegrationProviderIdSchema,
    IntegrationConnectionRefSchema,
    type SproutTrigger,
    type SproutWebhook,
} from '@sprout/sdk';
import {z} from 'zod';
import type {LoadedPackageDescriptor} from '../catalog/package-module-loader';
import type {TriggerIngestResult} from '../../triggers';
import {ScheduledWorkflowService} from '../../schedules/scheduled-workflow.service';
import {
    PackageRuntimeBridgeService,
    type WebhookConnectionIdentity,
} from './package-runtime-bridge.service';
import {
    IntegrationConnectionService,
} from '../../identity/users/integration-connection.service';

const MAX_WEBHOOK_BODY_BYTES = 1_048_576;
const MAX_WEBHOOK_HEADER_COUNT = 128;
const MAX_WEBHOOK_HEADER_NAME_BYTES = 256;
const MAX_WEBHOOK_HEADER_VALUE_BYTES = 8_192;
const MAX_WEBHOOK_HEADER_TOTAL_BYTES = 32_768;

const TriggerEventIdSchema = z.string().trim().min(1).max(240);

export type PackageWebhookDispatchResult = Readonly<{
    packageName: string;
    webhookId: string;
    events: readonly TriggerIngestResult[];
}>;

export type PackageWebhookIngestResult = Readonly<{
    provider: string;
    webhooks: readonly PackageWebhookDispatchResult[];
}>;

type PackageWebhookFailureKind = 'auth' | 'invalid' | 'unsupported';

type PlannedTriggerEvent = Readonly<{
    provider: string;
    type: string;
    eventId: string;
    correlationKey: string;
    payload: Record<string, unknown>;
}>;

type PlannedWebhookDispatch = Readonly<{
    webhook: LoadedPackageDescriptor<SproutWebhook>;
    events: readonly PlannedTriggerEvent[];
}>;

@Injectable()
export class PackageWebhookHostService {
    public constructor(
        private readonly bridge: PackageRuntimeBridgeService,
        private readonly schedules: ScheduledWorkflowService,
        private readonly connections: IntegrationConnectionService,
        @Optional() private readonly invocationHistory?: IntegrationInvocationService,
    ) {}

    // A delivery names the connection it belongs to in its path, so the secret used
    // to verify it is the one that connection holds.
    private async resolveWebhookConnection(
        provider: string,
        connectionRefInput: string,
    ): Promise<WebhookConnectionIdentity> {
        const connectionRef = IntegrationConnectionRefSchema.parse(connectionRefInput);
        const config = await this.connections.findWebhookConnectionConfig(
            provider,
            connectionRef,
        );
        if (config === null) {
            throw new NotFoundException('Webhook connection is not available.');
        }
        return {connectionRef, config};
    }

    async ingest(
        providerInput: string,
        connectionRefInput: string,
        headersInput: unknown,
        bodyInput: unknown,
    ): Promise<PackageWebhookIngestResult> {
        const provider = IntegrationProviderIdSchema.parse(providerInput);
        const connection = await this.resolveWebhookConnection(provider, connectionRefInput);
        const headers = normalizeHeaders(headersInput);
        const body = normalizeBody(bodyInput);
        const webhooks = this.bridge.activeWebhookDescriptors(provider);
        if (webhooks.length === 0) {
            throw new NotFoundException('Webhook provider is not enabled.');
        }
        const triggers = this.bridge.activeTriggerDescriptors(provider);
        if (triggers.length === 0) {
            throw new NotFoundException('Webhook provider is not enabled.');
        }

        const evidence = await this.invocationHistory?.connectionEvidence(connection.connectionRef);
        if (this.invocationHistory && !evidence) throw new NotFoundException('Webhook connection is not available.');
        const planned: PlannedWebhookDispatch[] = [];
        const failures = new Set<PackageWebhookFailureKind>();

        for (const webhook of webhooks) {
            let normalized: unknown;
            try {
                const verify = () => Promise.resolve(webhook.descriptor.verifyAndNormalize(
                    {headers, body},
                    this.bridge.webhookContext(
                        webhook,
                        new AbortController().signal,
                        connection,
                    ),
                ));
                normalized = this.invocationHistory && evidence
                    ? await this.invocationHistory.invoke({operation: `${provider}.webhook.${webhook.descriptor.id}`, source: 'service',
                        connections: [evidence.connection], attribution: {teamId: evidence.teamId}}, verify)
                    : await verify();
            } catch (error) {
                failures.add(classifyWebhookFailure(error));
                continue;
            }

            const events = this.planWebhookEvents(
                provider,
                webhook,
                triggers,
                normalized,
            );
            if (events !== null) {
                planned.push({webhook, events});
            } else {
                failures.add('unsupported');
            }
        }

        if (planned.length === 0) {
            if (failures.has('auth')) {
                throw new UnauthorizedException('Webhook authentication failed.');
            }
            if (failures.has('invalid')) {
                throw new BadRequestException('Webhook request is invalid.');
            }
            throw new UnprocessableEntityException('Webhook event is unsupported.');
        }

        const accepted: PackageWebhookDispatchResult[] = [];
        for (const dispatch of planned) {
            const events: TriggerIngestResult[] = [];
            for (const event of dispatch.events) {
                events.push(await this.schedules.ingestExternalEvent({
                    ...event,
                    receivedAt: new Date(),
                }));
            }
            accepted.push({
                packageName: dispatch.webhook.packageName,
                webhookId: dispatch.webhook.descriptor.id,
                events,
            });
        }
        return {provider, webhooks: accepted};
    }

    private planWebhookEvents(
        provider: string,
        webhook: LoadedPackageDescriptor<SproutWebhook>,
        triggers: readonly LoadedPackageDescriptor<SproutTrigger>[],
        normalized: unknown,
    ): readonly PlannedTriggerEvent[] | null {
        const planned: PlannedTriggerEvent[] = [];
        for (const event of normalizeWebhookEvents(normalized)) {
            let matched = false;
            for (const trigger of triggers) {
                const parsed = trigger.descriptor.event.safeParse(event);
                if (!parsed.success) continue;
                matched = true;
                const eventId = TriggerEventIdSchema.parse(
                    trigger.descriptor.idempotencyKey(parsed.data),
                );
                planned.push({
                    provider,
                    type: trigger.descriptor.id,
                    eventId,
                    correlationKey: `${webhook.descriptor.id}:${trigger.descriptor.id}:${eventId}`,
                    payload: publicEventPayload(parsed.data),
                });
            }
            if (!matched) {
                return null;
            }
        }
        return planned.length > 0 ? planned : null;
    }
}

function normalizeHeaders(
    input: unknown,
): Readonly<Record<string, string | readonly string[] | undefined>> {
    if (!isRecord(input)) {
        throw new BadRequestException('Webhook request is invalid.');
    }
    const entries = Object.entries(input);
    if (entries.length > MAX_WEBHOOK_HEADER_COUNT) {
        throw new BadRequestException('Webhook request is invalid.');
    }
    let totalBytes = 0;
    const normalized = new Map<string, string[]>();
    for (const [rawKey, rawValue] of entries) {
        const key = rawKey.trim().toLowerCase();
        if (key.length === 0 || Buffer.byteLength(key, 'utf8') > MAX_WEBHOOK_HEADER_NAME_BYTES) {
            throw new BadRequestException('Webhook request is invalid.');
        }
        const values = normalizeHeaderValues(rawValue);
        totalBytes += Buffer.byteLength(key, 'utf8');
        for (const value of values) {
            const size = Buffer.byteLength(value, 'utf8');
            if (size > MAX_WEBHOOK_HEADER_VALUE_BYTES) {
                throw new BadRequestException('Webhook request is invalid.');
            }
            totalBytes += size;
        }
        if (totalBytes > MAX_WEBHOOK_HEADER_TOTAL_BYTES) {
            throw new BadRequestException('Webhook request is invalid.');
        }
        normalized.set(key, [...(normalized.get(key) ?? []), ...values]);
    }
    return Object.freeze(Object.fromEntries(
        [...normalized.entries()].map(([key, values]) => [
            key,
            values.length <= 1 ? values[0] : Object.freeze([...values]),
        ]),
    ));
}

function normalizeHeaderValues(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value) && value.every((candidate) => typeof candidate === 'string')) {
        return [...value];
    }
    if (value === undefined) return [];
    throw new BadRequestException('Webhook request is invalid.');
}

function normalizeBody(body: unknown): Uint8Array {
    if (!(body instanceof Uint8Array)) {
        throw new BadRequestException('Webhook request is invalid.');
    }
    if (body.byteLength > MAX_WEBHOOK_BODY_BYTES) {
        throw new PayloadTooLargeException('Webhook request is too large.');
    }
    return body;
}

function normalizeWebhookEvents(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [value];
}

function publicEventPayload(value: unknown): Record<string, unknown> {
    if (isRecord(value)) {
        const payload = {...value};
        delete payload.headers;
        delete payload.auth;
        return payload;
    }
    throw new BadRequestException('Webhook request is invalid.');
}

function classifyWebhookFailure(error: unknown): PackageWebhookFailureKind {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (['auth', 'unauthor', 'forbidden', 'signature', 'token'].some((token) => message.includes(token))) {
        return 'auth';
    }
    if (['json', 'body', 'payload', 'header', 'schema', 'utf-8', 'required', 'invalid'].some((token) => message.includes(token))) {
        return 'invalid';
    }
    return 'unsupported';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
