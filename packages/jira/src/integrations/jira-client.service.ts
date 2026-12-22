import {Injectable} from '@nestjs/common';
import {createRequire} from 'node:module';
import type {Version3Client as JiraVersion3Client} from 'jira.js' with {"resolution-mode": "import"};
import type {Version2Client as JiraVersion2Client} from 'jira.js' with {"resolution-mode": "import"};
import type {AgileClient as JiraAgileClient} from 'jira.js' with {"resolution-mode": "import"};
import type {SproutIntegrationConnectorContext} from '@sprout/sdk/package';
import type {
    JiraInvocationContext,
    JiraIssueComment,
    JiraIssueSummary,
    JiraTransition,
    JiraUserSummary,
    JsonRecord,
} from '../contracts/common';
import {readErrorStatus} from '../contracts/common';
import {
    asRecord,
    extractAdfText,
    readString,
    readStringArray,
    recordArray,
} from '../domain/jira-value.utils';
import {
    JiraConfigSchema,
    JiraCredentialSchema,
    type JiraConfig,
    type JiraCredential,
} from '../contracts/integration.schemas';
import {createJiraSdkAdapter} from './jira-sdk-transport';

const JiraVersion3ClientConstructor = (
    createRequire(__filename)('jira.js') as Readonly<{
        Version3Client: new (config: Readonly<{
            host: string;
            authentication:
                | {basic: {email: string; apiToken: string}}
                | {oauth2: {accessToken: string}};
            baseRequestConfig: Readonly<{
                adapter: ReturnType<typeof createJiraSdkAdapter>;
            }>;
        }>) => JiraVersion3Client;
    }>
).Version3Client;

const JiraVersion2ClientConstructor = (
    createRequire(__filename)('jira.js') as Readonly<{
        Version2Client: new (config: Readonly<{
            host: string;
            authentication:
                | {basic: {email: string; apiToken: string}}
                | {oauth2: {accessToken: string}};
            baseRequestConfig: Readonly<{
                adapter: ReturnType<typeof createJiraSdkAdapter>;
            }>;
        }>) => JiraVersion2Client;
    }>
).Version2Client;

const JiraAgileClientConstructor = (
    createRequire(__filename)('jira.js') as Readonly<{
        AgileClient: new (config: Readonly<{
            host: string;
            authentication:
                | {basic: {email: string; apiToken: string}}
                | {oauth2: {accessToken: string}};
            baseRequestConfig: Readonly<{
                adapter: ReturnType<typeof createJiraSdkAdapter>;
            }>;
        }>) => JiraAgileClient;
    }>
).AgileClient;

const SEARCH_FIELDS = [
    'summary',
    'status',
    'project',
    'issuetype',
    'priority',
    'assignee',
    'reporter',
    'labels',
    'components',
    'fixVersions',
    'resolution',
    'created',
    'updated',
    'duedate',
    'description',
    'attachment',
    'parent',
    'subtasks',
    'issuelinks',
    'watches',
    'votes',
];

export function trimTrailingSlash(value: string): string {
    return value.replace(/\/+$/u, '');
}

function extractName(value: unknown): string | null {
    const source = asRecord(value);
    return readString(source.name);
}

export function normalizeUser(value: unknown): JiraUserSummary {
    const source = asRecord(value);
    return {
        accountId: readString(source.accountId),
        name: readString(source.name),
        displayName: readString(source.displayName),
    };
}

function normalizeIssue(
    issue: unknown,
    baseUrl: string,
    options?: Readonly<{includeDescriptionDocument?: boolean}>,
): JiraIssueSummary {
    const source = asRecord(issue);
    const fields = asRecord(source.fields);
    const key = readString(source.key);
    return {
        ...(options?.includeDescriptionDocument === true
            ? {descriptionDocument: fields.description ?? null}
            : {}),
        key,
        id: readString(source.id),
        self: readString(source.self),
        webUrl: key ? `${trimTrailingSlash(baseUrl)}/browse/${encodeURIComponent(key)}` : null,
        summary: fields.summary ?? null,
        status: extractName(fields.status),
        project: extractName(fields.project),
        issuetype: extractName(fields.issuetype),
        priority: extractName(fields.priority),
        assignee: normalizeUser(fields.assignee),
        reporter: normalizeUser(fields.reporter),
        creator: normalizeUser(fields.creator),
        labels: readStringArray(fields.labels),
        components: recordArray(fields.components)
            .map(extractName)
            .filter((value): value is string => value !== null),
        fixVersions: recordArray(fields.fixVersions)
            .map(extractName)
            .filter((value): value is string => value !== null),
        resolution: extractName(fields.resolution),
        created: fields.created ?? null,
        updated: fields.updated ?? null,
        duedate: fields.duedate ?? null,
        description: extractAdfText(fields.description),
        parent: fields.parent ? {key: readString(asRecord(fields.parent).key)} : null,
        subtasks: recordArray(fields.subtasks).map((subtask) => ({
            key: readString(subtask.key),
            summary: asRecord(subtask.fields).summary ?? null,
        })),
        issuelinks: recordArray(fields.issuelinks),
        attachments: recordArray(fields.attachment),
        watches: asRecord(fields.watches),
        votes: asRecord(fields.votes),
    };
}

export function normalizeComment(comment: unknown): JiraIssueComment {
    const source = asRecord(comment);
    const author = normalizeUser(source.author);
    return {
        id: readString(source.id),
        text: extractAdfText(source.body),
        createdAt: readString(source.created) ?? '',
        updatedAt: readString(source.updated),
        author: author.displayName ?? author.name ?? 'unknown',
        authorAccountId: author.accountId,
    };
}

@Injectable()
export class JiraClientService {
    public requireInvocation(context: JiraInvocationContext): {
        config: JiraConfig;
        credential: JiraCredential;
    } {
        if (
            !context
            || !context.integration
            || context.integration.provider !== 'jira'
        ) {
            throw new Error(
                'Jira package invocation requires an immutable Jira connection binding.',
            );
        }
        return {
            config: JiraConfigSchema.parse(context.integration.config),
            credential: JiraCredentialSchema.parse(context.integration.credential),
        };
    }

    public async connectorCurrentUser(
        context: SproutIntegrationConnectorContext<JiraConfig>,
        config: JiraConfig,
        credential: JiraCredential,
        apiVersion: 2 | 3,
    ): Promise<unknown> {
        const options = {
            host: trimTrailingSlash(config.url),
            authentication: jiraSdkAuthentication(credential),
            baseRequestConfig: {
                adapter: createJiraSdkAdapter(context, config, {maxAttempts: 1}),
            },
        };
        return apiVersion === 2
            ? new JiraVersion2ClientConstructor(options).myself.getCurrentUser()
            : new JiraVersion3ClientConstructor(options).myself.getCurrentUser();
    }

    /**
     * `includeDescriptionDocument` adds the raw description ADF, which the same
     * response already carries. It is opt-in because the whole summary is
     * handed to agents by the read tools, in batches of up to fifty, and a
     * second copy of every description as JSON is cost nobody there asked for.
     */
    public async getIssue(
        context: JiraInvocationContext,
        issueKey: string,
        options?: Readonly<{includeDescriptionDocument?: boolean}>,
    ): Promise<JiraIssueSummary> {
        const payload = await (await this.sdk(context)).issues.getIssue({
            issueIdOrKey: issueKey,
            fields: SEARCH_FIELDS,
        });
        const {config} = this.requireInvocation(context);
        return normalizeIssue(payload, config.url, options);
    }

    public async getComments(
        context: JiraInvocationContext,
        issueKey: string,
    ): Promise<JsonRecord[]> {
        const payload = asRecord(await (await this.sdk(context)).issueComments.getComments({
            issueIdOrKey: issueKey,
            maxResults: 100,
        }));
        return recordArray(payload.comments);
    }

    public normalizeComment(comment: unknown): JiraIssueComment {
        return normalizeComment(comment);
    }

    public async getTransitions(
        context: JiraInvocationContext,
        issueKey: string,
    ): Promise<JiraTransition[]> {
        const payload = asRecord(await (await this.sdk(context)).issues.getTransitions({
            issueIdOrKey: issueKey,
        }));
        return recordArray(payload.transitions).map((transition) => ({
            id: readString(transition.id) ?? '',
            name: readString(transition.name) ?? '',
            toStatus: readString(asRecord(transition.to).name),
            description: readString(transition.description) ?? '',
        })).filter((transition) => transition.id && transition.name);
    }

    public async search(
        context: JiraInvocationContext,
        jql: string,
        maxResults?: number,
    ): Promise<JiraIssueSummary[]> {
        const payload = asRecord(await (await this.sdk(context)).issueSearch
            .searchForIssuesUsingJqlEnhancedSearchPost({
                jql,
                fields: SEARCH_FIELDS,
                maxResults: maxResults ?? 20,
            }));
        const {config} = this.requireInvocation(context);
        return recordArray(payload.issues)
            .map((issue) => normalizeIssue(issue, config.url));
    }

    public async getRemoteLinks(
        context: JiraInvocationContext,
        issueKey: string,
        globalId?: string,
    ): Promise<JsonRecord[]> {
        try {
            return recordArray(await (await this.sdk(context)).issueRemoteLinks.getRemoteIssueLinks({
                issueIdOrKey: issueKey,
                ...(globalId === undefined ? {} : {globalId}),
            }));
        } catch (error) {
            if (readErrorStatus(error) === 404) return [];
            throw error;
        }
    }

    public normalizeUser(value: unknown): JiraUserSummary {
        return normalizeUser(value);
    }

    /**
     * One issue property value, or `null` when the issue carries none.
     *
     * A missing property is a 404 on this route, which is an answer rather than
     * a failure: nothing has been stored yet. Every other status stays an error,
     * so a permission problem is never read as "no plan".
     */
    public async getIssueProperty(
        context: JiraInvocationContext,
        issueKey: string,
        propertyKey: string,
    ): Promise<unknown> {
        try {
            const payload = asRecord(await (await this.sdk(context)).issueProperties
                .getIssueProperty({issueIdOrKey: issueKey, propertyKey}));
            return payload.value ?? null;
        } catch (error) {
            if (readErrorStatus(error) === 404) return null;
            throw error;
        }
    }

    public async setIssueProperty(
        context: JiraInvocationContext,
        issueKey: string,
        propertyKey: string,
        propertyValue: unknown,
        idempotencyKey?: string,
    ): Promise<void> {
        await (await this.sdk(context, {
            ...(idempotencyKey === undefined ? {} : {idempotencyKey}),
        })).issueProperties.setIssueProperty({
            issueIdOrKey: issueKey,
            propertyKey,
            propertyValue,
        });
    }

    public sdk(
        context: JiraInvocationContext,
        options: Readonly<{idempotencyKey?: string; maxAttempts?: number}> = {},
    ): Promise<JiraVersion3Client> {
        const {config, credential} = this.requireInvocation(context);
        const authentication = jiraSdkAuthentication(credential);
        return Promise.resolve(new JiraVersion3ClientConstructor({
            host: trimTrailingSlash(config.url),
            authentication,
            baseRequestConfig: {
                adapter: createJiraSdkAdapter(context, config, {
                    idempotencyKey: options.idempotencyKey,
                    maxAttempts: options.maxAttempts ?? 3,
                }),
            },
        }));
    }

    public agileSdk(
        context: JiraInvocationContext,
        options: Readonly<{idempotencyKey?: string; maxAttempts?: number}> = {},
    ): Promise<JiraAgileClient> {
        const {config, credential} = this.requireInvocation(context);
        return Promise.resolve(new JiraAgileClientConstructor({
            host: trimTrailingSlash(config.url),
            authentication: jiraSdkAuthentication(credential),
            baseRequestConfig: {
                adapter: createJiraSdkAdapter(context, config, {
                    idempotencyKey: options.idempotencyKey,
                    maxAttempts: options.maxAttempts ?? 3,
                }),
            },
        }));
    }

}

function jiraSdkAuthentication(credential: JiraCredential):
    | {basic: {email: string; apiToken: string}}
    | {oauth2: {accessToken: string}} {
    if (credential.authType !== 'pat_basic') {
        return {oauth2: {accessToken: credential.accessToken}};
    }
    const separator = credential.accessToken.indexOf(':');
    if (separator <= 0 || separator === credential.accessToken.length - 1) {
        throw new Error('Jira pat_basic credential must contain email and API token.');
    }
    return {
        basic: {
            email: credential.accessToken.slice(0, separator),
            apiToken: credential.accessToken.slice(separator + 1),
        },
    };
}
