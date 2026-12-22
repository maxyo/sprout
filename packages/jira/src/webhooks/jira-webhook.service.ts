import {createHash, timingSafeEqual} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {
    Trigger,
    Webhook,
} from '@sprout/sdk/package';
import {
    asRecord,
    extractAdfText,
    readNumber,
    readNumberOrString,
    readString,
    readStringArray,
    recordArray,
} from '../domain/jira-value.utils';
import {JsonRecordSchema} from '../contracts/common';
import type {JsonRecord} from '../contracts/common';
import {
    JiraConfigSchema,
    type JiraConfig,
    type JiraWebhookInvocationContext,
} from '../contracts/integration.schemas';
import {
    NormalizedJiraEventSchema,
    jiraTriggerEventSchema,
    type JiraNamedRef,
    type JiraNormalizedWebhookEvent,
    type JiraNormalizedWebhookPayload,
    type JiraTriggerType,
    type JiraWebhookChange,
    type JiraWebhookHeaders,
    type JiraWebhookHeadersInput,
    type JiraWebhookRequest,
} from '../contracts/webhook.schemas';
import {normalizeUser} from '../integrations/jira-client.service';

const SENSITIVE_HEADER_NAMES = new Set(['authorization', 'x-jira-webhook-token']);

function isPresent<T>(value: T | null | undefined): value is T {
    return value !== null && value !== undefined;
}

function normalizeWebhookHeaders(headers: JiraWebhookHeadersInput | null | undefined): JiraWebhookHeaders {
    const normalized: JiraWebhookHeaders = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
        if (typeof value === 'string') normalized[key.toLocaleLowerCase()] = value;
        else if (Array.isArray(value)) {
            normalized[key.toLocaleLowerCase()] = value.filter((item) => typeof item === 'string')
                .join(',');
        }
    }
    return normalized;
}

function sanitizeWebhookHeaders(headers: JiraWebhookHeaders): JiraWebhookHeaders {
    const sanitized: JiraWebhookHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
        if (!SENSITIVE_HEADER_NAMES.has(key.toLocaleLowerCase())) {
            sanitized[key] = value;
        }
    }
    return sanitized;
}

function bearerToken(value: string | null | undefined): string | null {
    if (!value) return null;
    return /^Bearer\s+(.+)$/iu.exec(value.trim())?.[1] ?? null;
}

function safeTokenEquals(actual: string, expected: string): boolean {
    const actualBytes = Buffer.from(actual);
    const expectedBytes = Buffer.from(expected);
    return actualBytes.length === expectedBytes.length
        && timingSafeEqual(actualBytes, expectedBytes);
}

function normalizeNamedRef(value: unknown): JiraNamedRef {
    const source = asRecord(value);
    return {
        id: readString(source.id),
        key: readString(source.key),
        name: readString(source.name),
    };
}

function normalizeChange(value: unknown): JiraWebhookChange {
    const source = asRecord(value);
    return {
        field: readString(source.field) ?? readString(source.fieldId) ?? '',
        from: readString(source.from),
        fromString: readString(source.fromString),
        to: readString(source.to),
        toString: readString(source['toString']),
    };
}

function normalizeWebhookPayload(payload: JsonRecord): JiraNormalizedWebhookPayload {
    const issue = asRecord(payload.issue);
    const fields = asRecord(issue.fields);
    const comment = asRecord(payload.comment);
    const user = asRecord(payload.user);
    const sprint = asRecord(payload.sprint);
    const board = asRecord(payload.board);
    const changelog = asRecord(payload.changelog);
    return {
        provider: 'jira',
        event: {
            webhookEvent: readString(payload.webhookEvent),
            issueEventTypeName: readString(payload.issue_event_type_name),
            type: readString(payload.eventType) ?? readString(payload.event_type),
        },
        issue: {
            id: readString(issue.id),
            key: readString(issue.key),
            self: readString(issue.self),
            summary: readString(fields.summary),
            project: normalizeNamedRef(fields.project),
            status: normalizeNamedRef(fields.status),
            priority: normalizeNamedRef(fields.priority),
            labels: readStringArray(fields.labels),
            assignee: normalizeUser(fields.assignee),
            reporter: normalizeUser(fields.reporter),
        },
        comment: {
            id: readString(comment.id),
            body: extractAdfText(comment.body),
            authorAccountId: readString(asRecord(comment.author).accountId),
        },
        actor: normalizeUser(user),
        changes: recordArray(changelog.items).map(normalizeChange)
            .filter((item) => item.field.length > 0),
        sprint: {
            id: readNumberOrString(sprint.id ?? payload.sprintId),
            name: readString(sprint.name ?? payload.sprintName),
            state: readString(sprint.state ?? payload.sprintState),
            boardId: readNumberOrString(
                sprint.boardId ?? sprint.originBoardId ?? payload.boardId,
            ),
        },
        board: {
            id: readNumberOrString(board.id ?? payload.boardId),
            name: readString(board.name ?? payload.boardName),
            type: readString(board.type ?? payload.boardType),
        },
    };
}

function baseIssueTriggerType(payload: JiraNormalizedWebhookPayload): JiraTriggerType | null {
    const webhookEvent = (payload.event.webhookEvent ?? '').toLocaleLowerCase();
    const issueEvent = (payload.event.issueEventTypeName ?? '').toLocaleLowerCase();
    if (webhookEvent.includes('comment') || issueEvent.includes('comment')) {
        return 'jira.issue.commented';
    }
    if (webhookEvent.includes('issue_created') || issueEvent === 'issue_created') {
        return 'jira.issue.created';
    }
    if (webhookEvent.includes('issue_updated') || issueEvent === 'issue_updated') {
        return 'jira.issue.updated';
    }
    return null;
}

function changedIssueTriggerTypes(payload: JiraNormalizedWebhookPayload): JiraTriggerType[] {
    const types = new Set<JiraTriggerType>();
    for (const change of payload.changes) {
        switch (change.field.toLocaleLowerCase()) {
            case 'status':
                types.add('jira.issue.status_changed');
                types.add('jira.issue.transitioned');
                break;
            case 'priority':
                types.add('jira.issue.priority_changed');
                break;
            case 'labels':
                types.add('jira.issue.labels_changed');
                break;
            case 'assignee':
                types.add('jira.issue.assigned');
                break;
            default:
                break;
        }
    }
    return [...types];
}

function agileTriggerType(payload: JiraNormalizedWebhookPayload): JiraTriggerType | null {
    const value = `${payload.event.webhookEvent ?? ''} ${payload.event.type ?? ''}`
        .toLocaleLowerCase();
    const entity = value.includes('sprint') || payload.sprint.id !== null
        ? 'sprint'
        : value.includes('board') || payload.board.id !== null ? 'board' : null;
    if (!entity) return null;
    if (value.includes('created')) return `jira.${entity}.created`;
    if (value.includes('deleted')) return `jira.${entity}.deleted`;
    if (entity === 'sprint' && value.includes('started')) return 'jira.sprint.started';
    if (entity === 'sprint' && value.includes('closed')) return 'jira.sprint.closed';
    return `jira.${entity}.updated`;
}

function webhookOccurredAt(payload: JsonRecord): string | null {
    const timestamp = readNumber(payload.timestamp);
    const date = timestamp !== null
        ? new Date(timestamp)
        : new Date(readString(payload.created) ?? readString(payload.updated) ?? '');
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function webhookEventId(
    headers: JiraWebhookHeaders,
    payload: JiraNormalizedWebhookPayload,
    type: JiraTriggerType,
): string {
    const headerId = headers['x-atlassian-webhook-identifier']
        ?? headers['x-jira-webhook-id']
        ?? headers['x-request-id'];
    if (headerId) return `${headerId}:${type}`;
    const changeIdentity = payload.changes.map((change) =>
        `${change.field}:${change.fromString ?? ''}:${change.toString ?? ''}`).join('|');
    const semanticIdentity = [
        payload.issue.id,
        payload.issue.key,
        payload.sprint.id,
        payload.board.id,
        payload.comment.id,
        payload.event.webhookEvent,
        payload.event.issueEventTypeName,
        changeIdentity,
        type,
    ].filter((part) => part !== null && part !== '').join(':');
    return semanticIdentity || createHash('sha256')
        .update(JSON.stringify(payload))
        .update(type)
        .digest('hex');
}

function normalizeWebhookEvents(
    headers: JiraWebhookHeaders,
    rawPayload: JsonRecord,
): JiraNormalizedWebhookEvent[] {
    const payload = normalizeWebhookPayload(rawPayload);
    const types = [...new Set([
        baseIssueTriggerType(payload),
        ...changedIssueTriggerTypes(payload),
        agileTriggerType(payload),
    ].filter(isPresent))];
    const sanitizedHeaders = sanitizeWebhookHeaders(headers);
    const occurredAt = webhookOccurredAt(rawPayload);
    return types.map((type): JiraNormalizedWebhookEvent => {
        const eventId = webhookEventId(headers, payload, type);
        return NormalizedJiraEventSchema.parse({
            provider: 'jira',
            type,
            eventId,
            correlationKey: `${type}:${eventId}`,
            occurredAt,
            headers: sanitizedHeaders,
            payload,
        });
    });
}

function triggerIdempotencyKey(event: JiraNormalizedWebhookEvent): string {
    return event.eventId;
}

@Injectable()
export class JiraWebhookAdapter {
    private requireContext(context: JiraWebhookInvocationContext): JiraConfig {
        if (!context.integration || context.integration.provider !== 'jira') {
            throw new Error('Jira webhook invocation requires validated Jira package config.');
        }
        return JiraConfigSchema.parse(context.integration.config);
    }

    public verifyAndNormalize(
        request: JiraWebhookRequest,
        context: JiraWebhookInvocationContext,
    ): readonly JiraNormalizedWebhookEvent[] {
        const config = this.requireContext(context);
        if (!config.webhookToken) {
            throw new Error('Jira webhook token is not configured.');
        }
        const headers = normalizeWebhookHeaders(request.headers);
        const token = headers['x-jira-webhook-token']
            ?? bearerToken(headers.authorization)
            ?? '';
        if (!safeTokenEquals(token, config.webhookToken)) {
            throw new Error('Jira webhook authentication failed.');
        }
        let payload: JsonRecord;
        try {
            payload = JsonRecordSchema.parse(
                JSON.parse(new TextDecoder().decode(request.body)),
            );
        } catch {
            throw new Error('Jira webhook body must be a JSON object.');
        }
        return normalizeWebhookEvents(headers, payload);
    }

    public idempotencyKey(
        event: JiraNormalizedWebhookEvent,
    ): string {
        return triggerIdempotencyKey(event);
    }
}

@Injectable()
export class JiraWebhookService {
    public constructor(private readonly adapter: JiraWebhookAdapter) {}

    @Webhook({
        id: 'jira.webhook',
        provider: 'jira',
        event: NormalizedJiraEventSchema,
    })
    verifyAndNormalize(
        request: JiraWebhookRequest,
        context: JiraWebhookInvocationContext,
    ): readonly JiraNormalizedWebhookEvent[] {
        return this.adapter.verifyAndNormalize(request, context);
    }

    @Trigger({
        id: 'jira.issue.created',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.created'),
    })
    issueCreated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.updated',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.updated'),
    })
    issueUpdated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.transitioned',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.transitioned'),
    })
    issueTransitioned(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.commented',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.commented'),
    })
    issueCommented(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.assigned',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.assigned'),
    })
    issueAssigned(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.priority_changed',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.priority_changed'),
    })
    issuePriorityChanged(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.status_changed',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.status_changed'),
    })
    issueStatusChanged(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.issue.labels_changed',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.issue.labels_changed'),
    })
    issueLabelsChanged(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.sprint.created',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.sprint.created'),
    })
    sprintCreated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.sprint.updated',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.sprint.updated'),
    })
    sprintUpdated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.sprint.deleted',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.sprint.deleted'),
    })
    sprintDeleted(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.sprint.started',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.sprint.started'),
    })
    sprintStarted(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.sprint.closed',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.sprint.closed'),
    })
    sprintClosed(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.board.created',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.board.created'),
    })
    boardCreated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.board.updated',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.board.updated'),
    })
    boardUpdated(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }

    @Trigger({
        id: 'jira.board.deleted',
        provider: 'jira',
        event: jiraTriggerEventSchema('jira.board.deleted'),
    })
    boardDeleted(event: JiraNormalizedWebhookEvent): string {
        return this.adapter.idempotencyKey(event);
    }
}
