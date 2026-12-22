import {Injectable} from '@nestjs/common';
import {z} from '@sprout/sdk/package';
import {isRecord} from '../../domain/review-hashing';
import {WebhookContext} from '../../contracts/schemas';
import {GitLabIntegrationConfigSchema} from './schema-gitlab';

export const GITLAB_TRIGGER_TYPES = [
    'scm.merge_request.created',
    'scm.merge_request.updated',
    'scm.merge_request.merged',
    'scm.pipeline.finished',
    'scm.pipeline.failed',
    'scm.branch.pushed',
    'scm.tag.pushed',
    'scm.commit.pushed',
    'scm.review.requested',
    'scm.review.commented',
] as const;

export const GitLabTriggerTypeSchema = z.enum(GITLAB_TRIGGER_TYPES);
export const NullableStringSchema = z.string().nullable();
export const NullableIdSchema = z.union([z.string(), z.number()]).nullable();
export const NormalizedGitLabPayloadSchema = z.object({
    provider: z.literal('gitlab'),
    event: z.object({
        kind: NullableStringSchema,
        name: NullableStringSchema,
        action: NullableStringSchema,
        status: NullableStringSchema,
        header: NullableStringSchema,
    }).strict(),
    project: z.object({
        id: NullableIdSchema,
        pathWithNamespace: NullableStringSchema,
        name: NullableStringSchema,
        webUrl: NullableStringSchema,
    }).strict(),
    repository: NullableStringSchema,
    ref: NullableStringSchema,
    branch: NullableStringSchema,
    tag: NullableStringSchema,
    before: NullableStringSchema,
    after: NullableStringSchema,
    checkoutSha: NullableStringSchema,
    commit: z.object({
        sha: NullableStringSchema,
        title: NullableStringSchema,
        message: NullableStringSchema,
        authorName: NullableStringSchema,
        webUrl: NullableStringSchema,
    }).strict(),
    commits: z.array(z.record(z.string(), z.unknown())).max(10_000),
    totalCommitsCount: z.number().finite().nullable(),
    mergeRequest: z.object({
        id: NullableIdSchema,
        iid: NullableIdSchema,
        title: NullableStringSchema,
        sourceBranch: NullableStringSchema,
        targetBranch: NullableStringSchema,
        state: NullableStringSchema,
        status: NullableStringSchema,
        action: NullableStringSchema,
        labels: z.array(z.string()).max(1000),
        draft: z.boolean().nullable(),
        webUrl: NullableStringSchema,
        authorUsername: NullableStringSchema,
        reviewers: z.array(z.string()).max(1000),
        reviewRequested: z.boolean(),
    }).strict(),
    pipeline: z.object({
        id: NullableIdSchema,
        status: NullableStringSchema,
        ref: NullableStringSchema,
        sha: NullableStringSchema,
        webUrl: NullableStringSchema,
        finished: z.boolean(),
    }).strict(),
    note: z.object({
        id: NullableIdSchema,
        body: NullableStringSchema,
        noteableType: NullableStringSchema,
        commitId: NullableStringSchema,
        mergeRequestIid: NullableIdSchema,
        webUrl: NullableStringSchema,
    }).strict(),
    actor: z.object({
        id: NullableIdSchema,
        username: NullableStringSchema,
        name: NullableStringSchema,
    }).strict(),
}).strict();

export const NormalizedGitLabEventSchema = z.object({
    provider: z.literal('gitlab'),
    type: GitLabTriggerTypeSchema,
    eventId: z.string().min(1).max(240),
    correlationKey: z.string().min(1).max(240),
    occurredAt: z.iso.datetime({offset: true}).optional(),
    headers: z.record(z.string(), z.string()),
    payload: NormalizedGitLabPayloadSchema,
}).strict();

export type NormalizedGitLabPayload =
    z.infer<typeof NormalizedGitLabPayloadSchema>;
export type NormalizedGitLabEvent = z.infer<typeof NormalizedGitLabEventSchema>;

@Injectable()
export class GitLabWebhookService {
    verifyAndNormalize(
        request: Readonly<{
            headers: Readonly<
                Record<string, string | readonly string[] | undefined>
            >;
            body: Uint8Array;
        }>,
        context: WebhookContext,
    ): readonly NormalizedGitLabEvent[] {
    if (context.integration?.provider !== 'gitlab') {
        throw new TypeError(
            'GitLab webhook requires one invocation-local GitLab binding.',
        );
    }
    const config = GitLabIntegrationConfigSchema.parse(
        context.integration.config,
    );
    if (config.webhookToken === undefined) {
        throw new TypeError(
            'GitLab webhook is disabled because webhookToken is not configured.',
        );
    }
    const headers = normalizeWebhookHeaders(request.headers);
    if (!constantTimeStringsEqual(
        headers['x-gitlab-token'] ?? '',
        config.webhookToken,
    )) {
        throw new TypeError('GitLab webhook authentication failed.');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(
            new TextDecoder('utf-8', {fatal: true}).decode(request.body),
        ) as unknown;
    } catch {
        throw new TypeError('GitLab webhook body must be valid UTF-8 JSON.');
    }
    const payload = z.record(z.string(), z.unknown()).parse(parsed);
    return normalizeGitLabWebhook(headers, payload);
    }
}

export function normalizeGitLabWebhook(
    headers: Record<string, string>,
    payload: Record<string, unknown>,
): readonly NormalizedGitLabEvent[] {
    const normalized = normalizeGitLabPayload(headers, payload);
    const kind = normalized.event.kind ?? normalized.event.header ?? '';
    if (kind === 'push' || normalized.event.header === 'Push Hook') {
        const events: NormalizedGitLabEvent[] = [];
        if (normalized.branch !== null) {
            events.push(buildGitLabEvent(
                'scm.branch.pushed',
                headers,
                payload,
                normalized,
                gitLabEventId(headers, normalized, 'branch'),
            ));
        }
        if (normalized.commits.length > 0) {
            events.push(buildGitLabEvent(
                'scm.commit.pushed',
                headers,
                payload,
                normalized,
                gitLabEventId(headers, normalized, 'commit'),
            ));
        }
        return events;
    }
    if (kind === 'tag_push' || normalized.event.header === 'Tag Push Hook') {
        return [buildGitLabEvent(
            'scm.tag.pushed',
            headers,
            payload,
            normalized,
            gitLabEventId(headers, normalized, 'tag'),
        )];
    }
    if (
        kind === 'merge_request'
        || normalized.event.header === 'Merge Request Hook'
    ) {
        const type = normalized.mergeRequest.reviewRequested
            ? 'scm.review.requested' as const
            : normalized.mergeRequest.action === 'open'
                ? 'scm.merge_request.created' as const
                : normalized.mergeRequest.action === 'update'
                    ? 'scm.merge_request.updated' as const
                    : normalized.mergeRequest.action === 'merge'
                        ? 'scm.merge_request.merged' as const
                        : null;
        return type === null ? [] : [buildGitLabEvent(
            type,
            headers,
            payload,
            normalized,
            gitLabEventId(headers, normalized, 'mr'),
        )];
    }
    if (kind === 'pipeline' || normalized.event.header === 'Pipeline Hook') {
        const type = normalized.pipeline.status === 'failed'
            ? 'scm.pipeline.failed' as const
            : normalized.pipeline.finished
                ? 'scm.pipeline.finished' as const
                : null;
        return type === null ? [] : [buildGitLabEvent(
            type,
            headers,
            payload,
            normalized,
            gitLabEventId(headers, normalized, 'pipeline'),
        )];
    }
    if (kind === 'note' || normalized.event.header === 'Note Hook') {
        return normalized.note.noteableType !== 'MergeRequest'
            ? []
            : [buildGitLabEvent(
                'scm.review.commented',
                headers,
                payload,
                normalized,
                gitLabEventId(headers, normalized, 'note'),
            )];
    }
    return [];
}

export function normalizeGitLabPayload(
    headers: Record<string, string>,
    payload: Record<string, unknown>,
): NormalizedGitLabPayload {
    const attributes = webhookRecord(payload.object_attributes);
    const project = webhookRecord(payload.project);
    const repositoryRecord = webhookRecord(payload.repository);
    const repository = webhookString(project.path_with_namespace)
        ?? webhookString(payload.project_path)
        ?? webhookString(repositoryRecord.homepage)
            ?.replace(/^https?:\/\/[^/]+\//u, '')
        ?? null;
    const ref = webhookString(payload.ref) ?? webhookString(attributes.ref);
    const labels = webhookLabels(payload.labels ?? attributes.labels);
    const commits = webhookRecordArray(payload.commits);
    const commit = webhookRecord(commits.at(-1) ?? payload.commit);
    const action = webhookString(attributes.action);
    const state = webhookString(attributes.state);
    const pipelineStatus = webhookString(attributes.status)
        ?? webhookString(payload.status);
    return NormalizedGitLabPayloadSchema.parse({
        provider: 'gitlab',
        event: {
            kind: webhookString(payload.object_kind),
            name: webhookString(payload.event_name)
                ?? webhookString(payload.event_type),
            action,
            status: pipelineStatus,
            header: headers['x-gitlab-event'] ?? null,
        },
        project: {
            id: webhookId(project.id) ?? webhookId(payload.project_id),
            pathWithNamespace: repository,
            name: webhookString(project.name),
            webUrl: webhookString(project.web_url)
                ?? webhookString(repositoryRecord.homepage),
        },
        repository,
        ref,
        branch: ref?.startsWith('refs/heads/') === true
            ? ref.slice('refs/heads/'.length)
            : webhookString(attributes.source_branch),
        tag: ref?.startsWith('refs/tags/') === true
            ? ref.slice('refs/tags/'.length)
            : null,
        before: webhookString(payload.before),
        after: webhookString(payload.after),
        checkoutSha: webhookString(payload.checkout_sha),
        commit: {
            sha: webhookString(commit.id)
                ?? webhookString(payload.checkout_sha)
                ?? webhookString(payload.after),
            title: webhookString(commit.title),
            message: webhookString(commit.message),
            authorName: webhookString(webhookRecord(commit.author).name),
            webUrl: webhookString(commit.url),
        },
        commits,
        totalCommitsCount: webhookNumber(payload.total_commits_count),
        mergeRequest: {
            id: webhookId(attributes.id),
            iid: webhookId(attributes.iid),
            title: webhookString(attributes.title),
            sourceBranch: webhookString(attributes.source_branch),
            targetBranch: webhookString(attributes.target_branch),
            state,
            status: state,
            action,
            labels,
            draft: webhookBoolean(attributes.draft),
            webUrl: webhookString(attributes.url),
            authorUsername: webhookString(
                webhookRecord(attributes.author ?? payload.user).username,
            ),
            reviewers: webhookRecordArray(payload.reviewers)
                .map((reviewer) => webhookString(reviewer.username))
                .filter((candidate): candidate is string =>
                    candidate !== null
                ),
            reviewRequested: hasWebhookReviewRequest(payload.changes),
        },
        pipeline: {
            id: webhookId(attributes.id),
            status: pipelineStatus,
            ref: webhookString(attributes.ref),
            sha: webhookString(attributes.sha),
            webUrl: webhookString(attributes.url),
            finished: [
                'success',
                'skipped',
                'canceled',
            ].includes(pipelineStatus ?? ''),
        },
        note: {
            id: webhookId(attributes.id),
            body: webhookString(attributes.note),
            noteableType: webhookString(attributes.noteable_type),
            commitId: webhookString(attributes.commit_id),
            mergeRequestIid: webhookId(
                webhookRecord(payload.merge_request).iid,
            ),
            webUrl: webhookString(attributes.url),
        },
        actor: {
            id: webhookId(webhookRecord(payload.user).id)
                ?? webhookId(payload.user_id),
            username: webhookString(webhookRecord(payload.user).username)
                ?? webhookString(payload.user_username),
            name: webhookString(webhookRecord(payload.user).name)
                ?? webhookString(payload.user_name),
        },
    });
}

export function buildGitLabEvent(
    type: z.infer<typeof GitLabTriggerTypeSchema>,
    headers: Record<string, string>,
    rawPayload: Record<string, unknown>,
    payload: NormalizedGitLabPayload,
    eventId: string,
): NormalizedGitLabEvent {
    const occurredAt = gitLabOccurredAt(rawPayload);
    return NormalizedGitLabEventSchema.parse({
        provider: 'gitlab',
        type,
        eventId,
        correlationKey: `${type}:${eventId}`,
        ...(occurredAt === null ? {} : {occurredAt}),
        headers: sanitizeWebhookHeaders(headers),
        payload,
    });
}

export function gitLabEventId(
    headers: Record<string, string>,
    payload: NormalizedGitLabPayload,
    suffix: 'mr' | 'pipeline' | 'note' | 'branch' | 'commit' | 'tag',
): string {
    const headerId = headers['x-gitlab-event-uuid']
        ?? headers['x-gitlab-webhook-uuid'];
    if (headerId !== undefined && headerId.length > 0) {
        return `${headerId}:${suffix}`;
    }
    const project = payload.project.id
        ?? payload.repository
        ?? 'unknown-project';
    if (suffix === 'mr') {
        return `mr:${project}:`
            + `${payload.mergeRequest.iid ?? payload.mergeRequest.id ?? 'unknown'}:`
            + `${payload.mergeRequest.action ?? 'event'}:`
            + `${payload.mergeRequest.state ?? 'unknown'}`;
    }
    if (suffix === 'pipeline') {
        return `pipeline:${project}:`
            + `${payload.pipeline.id ?? payload.commit.sha ?? 'unknown'}:`
            + `${payload.pipeline.status ?? 'unknown'}`;
    }
    if (suffix === 'note') {
        return `note:${project}:`
            + `${payload.note.id ?? payload.note.webUrl ?? 'unknown'}`;
    }
    return `${suffix}:${project}:${payload.ref ?? 'unknown-ref'}:`
        + `${payload.before ?? 'unknown-before'}:`
        + `${payload.after ?? payload.commit.sha ?? 'unknown-after'}`;
}

export function gitLabOccurredAt(
    payload: Record<string, unknown>,
): string | null {
    const attributes = webhookRecord(payload.object_attributes);
    const commits = webhookRecordArray(payload.commits);
    const candidates = [
        webhookString(attributes.updated_at),
        webhookString(attributes.created_at),
        webhookString(payload.created_at),
        webhookString(webhookRecord(commits.at(-1)).timestamp),
    ];
    for (const candidate of candidates) {
        if (candidate === null) continue;
        const timestamp = new Date(candidate);
        if (!Number.isNaN(timestamp.getTime())) return timestamp.toISOString();
    }
    return null;
}

export function normalizeWebhookHeaders(
    headers: Readonly<
        Record<string, string | readonly string[] | undefined>
    >,
): Record<string, string> {
    const normalized: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        normalized[key.toLowerCase()] = typeof value === 'string'
            ? value
            : value.join(',');
    }
    return normalized;
}

export const SENSITIVE_WEBHOOK_HEADERS = new Set([
    'authorization',
    'cookie',
    'proxy-authorization',
    'set-cookie',
    'x-gitlab-token',
    'x-hub-signature',
    'x-hub-signature-256',
    'x-signature',
]);

export function sanitizeWebhookHeaders(
    headers: Readonly<Record<string, string>>,
): Record<string, string> {
    return Object.fromEntries(
        Object.entries(headers).filter(([key]) =>
            !SENSITIVE_WEBHOOK_HEADERS.has(key.toLowerCase())
        ),
    );
}

export function constantTimeStringsEqual(actual: string, expected: string): boolean {
    const actualBytes = new TextEncoder().encode(actual);
    const expectedBytes = new TextEncoder().encode(expected);
    const length = Math.max(actualBytes.length, expectedBytes.length);
    let difference = actualBytes.length ^ expectedBytes.length;
    for (let index = 0; index < length; index += 1) {
        difference |= (actualBytes[index] ?? 0)
            ^ (expectedBytes[index] ?? 0);
    }
    return difference === 0;
}

export function webhookRecord(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

export function webhookRecordArray(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.map(webhookRecord) : [];
}

export function webhookString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

export function webhookNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function webhookId(value: unknown): string | number | null {
    return webhookNumber(value) ?? webhookString(value);
}

export function webhookBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

export function webhookLabels(value: unknown): string[] {
    return Array.isArray(value)
        ? value.map((candidate) =>
            typeof candidate === 'string'
                ? webhookString(candidate)
                : webhookString(webhookRecord(candidate).title)
                    ?? webhookString(webhookRecord(candidate).name)
        ).filter((candidate): candidate is string => candidate !== null)
        : [];
}

export function hasWebhookReviewRequest(value: unknown): boolean {
    const reviewers: unknown = webhookRecord(value).reviewers;
    if (!Array.isArray(reviewers) || reviewers.length < 2) return false;
    const current: unknown = reviewers[1];
    return Array.isArray(current)
        && current.some((reviewer) =>
            webhookRecord(reviewer).re_requested === true
        );
}
