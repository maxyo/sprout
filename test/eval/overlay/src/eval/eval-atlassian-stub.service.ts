import {createServer, type Server, type ServerResponse} from 'node:http';
import {randomUUID} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {z} from 'zod';
import {IntegrationConnectionService} from '../features/identity/users/integration-connection.service';
import {IntegrationRegistryService} from '../features/integrations/core/integration-registry.service';

// Jira and Confluence run on one advertised port per trial, exactly like the
// business stub: the workflow container reaches the host through the bridge
// gateway, not loopback.
const ADVERTISED_HOST = process.env.EVAL_DOCKER_BRIDGE_GATEWAY ?? '172.17.0.1';
const EVAL_JIRA_TOKEN = 'eval-jira-token';
const EVAL_CONFLUENCE_TOKEN = 'eval@sprout.invalid:eval-confluence-token';
const EVAL_CLOCK = '2026-01-01T00:00:00.000Z';

const EvalJiraStubRemoteLinkSchema = z.object({
    title: z.string().trim().min(1).max(512),
    url: z.string().trim().min(1).max(2_048),
    relationship: z.string().trim().min(1).max(128).optional(),
}).strict();
const EvalJiraStubCommentSchema = z.object({
    author: z.string().trim().min(1).max(256).default('eval-reporter'),
    body: z.string().min(1).max(16_384),
}).strict();
const EvalJiraStubTransitionSchema = z.object({
    id: z.string().trim().regex(/^[1-9][0-9]*$/u),
    name: z.string().trim().min(1).max(128),
    to: z.string().trim().min(1).max(64),
}).strict();
/**
 * Jira's own simplified chain. A transition is offered only from the status that
 * precedes its target in the declared order, so the stub answers
 * `GET .../transitions` from the issue's current status rather than from a fixed list.
 */
const EVAL_JIRA_DEFAULT_TRANSITIONS = [
    {id: '11', name: 'To Do', to: 'To Do'},
    {id: '21', name: 'In Progress', to: 'In Progress'},
    {id: '31', name: 'In Review', to: 'In Review'},
    {id: '41', name: 'Done', to: 'Done'},
] as const;
const EvalJiraStubVersionSchema = z.object({
    id: z.string().trim().regex(/^[1-9][0-9]*$/u),
    name: z.string().trim().min(1).max(255),
    description: z.string().max(1_024).default(''),
    released: z.boolean().default(false),
    archived: z.boolean().default(false),
}).strict();
/**
 * A description the case hands over already encoded. The stub owns the ADF
 * encoding of a plain description, which is what keeps a case out of the
 * document format — but a description that already carries a published block
 * cannot be expressed as paragraphs, so a pre-encoded document is accepted
 * verbatim and replaces the plain one.
 */
const EvalAdfDocumentSchema = z.object({
    type: z.literal('doc'),
    version: z.literal(1),
    content: z.array(z.record(z.string(), z.unknown())).max(512),
}).passthrough();
const EvalJiraStubIssueSchema = z.object({
    key: z.string().trim().regex(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u),
    summary: z.string().trim().min(1).max(1_024),
    description: z.string().max(65_536).default(''),
    descriptionAdf: EvalAdfDocumentSchema.optional(),
    editOnRead: z.object({
        ordinal: z.number().int().min(2).max(100),
        description: z.string().min(1).max(65_536),
    }).strict().optional(),
    status: z.string().trim().min(1).max(64).default('To Do'),
    reporter: z.string().trim().min(1).max(256).default('eval-reporter'),
    remoteLinks: z.array(EvalJiraStubRemoteLinkSchema).max(32).default([]),
    comments: z.array(EvalJiraStubCommentSchema).max(32).default([]),
    properties: z.record(z.string().trim().min(1).max(255), z.unknown()).default({}),
    transitions: z.array(EvalJiraStubTransitionSchema).min(1).max(16)
        .default([...EVAL_JIRA_DEFAULT_TRANSITIONS]),
    fixVersions: z.array(z.string().trim().min(1).max(255)).max(8).default([]),
}).strict();
const EvalJiraStubFixtureSchema = z.object({
    project: z.string().trim().regex(/^[A-Z][A-Z0-9]*$/u).optional(),
    connectionAlias: z.string().trim().min(1).max(128).default('eval'),
    versions: z.array(EvalJiraStubVersionSchema).max(16).default([]),
    issues: z.array(EvalJiraStubIssueSchema).min(1).max(32),
}).strict();
const EvalConfluenceStubPageSchema = z.object({
    id: z.string().trim().regex(/^[1-9][0-9]*$/u),
    title: z.string().trim().min(1).max(512),
    body: z.string().max(131_072).default(''),
    bodyFormat: z.enum(['storage', 'plain']).default('storage'),
}).strict();
const EvalConfluenceStubFixtureSchema = z.object({
    spaceKey: z.string().trim().min(1).max(64).default('EVAL'),
    connectionAlias: z.string().trim().min(1).max(128).default('eval'),
    pages: z.array(EvalConfluenceStubPageSchema).min(1).max(32),
}).strict();

export const EvalAtlassianStubRequestSchema = z.object({
    userId: z.string().min(1).max(256),
    teamId: z.string().min(6).max(256).regex(/^eval:/u).optional(),
    jira: EvalJiraStubFixtureSchema.optional(),
    confluence: EvalConfluenceStubFixtureSchema.optional(),
}).strict().refine(
    (request) => request.jira !== undefined || request.confluence !== undefined,
    {message: 'at least one of jira or confluence is required'},
);

export const EvalAtlassianStubUserRequestSchema = z.object({
    userId: z.string().min(1).max(256),
}).strict();

export type EvalAtlassianStubRequest = z.infer<typeof EvalAtlassianStubRequestSchema>;

export type EvalAtlassianStubResponse = {
    readonly baseUrl: string;
    readonly jira: {projectKey: string; issueKeys: string[]} | null;
    readonly confluence: {spaceKey: string; pageIds: string[]; pageUrls: string[]} | null;
    readonly connectionRefs: Record<string, string>;
};

export type EvalJiraStubMutationKind =
    | 'description_upsert'
    | 'comment'
    | 'link'
    | 'property'
    | 'transition';

type AdfNode = {type: string; [key: string]: unknown};
type AdfDocument = {type: 'doc'; version: 1; content: AdfNode[]};

type JiraStubTransition = {id: string; name: string; to: string};

type JiraStubIssue = {
    key: string;
    id: string;
    summary: string;
    description: AdfDocument;
    status: string;
    reporter: string;
    remoteLinks: Array<{title: string; url: string; relationship: string | null}>;
    comments: Array<{id: string; author: string; body: string}>;
    properties: Map<string, unknown>;
    transitions: JiraStubTransition[];
    /** Version ids of the release this issue belongs to, as declared. */
    fixVersionIds: string[];
    readCount: number;
    editOnRead?: {ordinal: number; description: string};
};

type JiraStubVersion = {
    id: string;
    name: string;
    description: string;
    released: boolean;
    archived: boolean;
};

type ConfluenceStubPage = {
    id: string;
    title: string;
    body: string;
    spaceKey: string;
    webUrl: string;
};

type StubState = {
    server: Server;
    baseUrl: string;
    jiraIssues: Map<string, JiraStubIssue> | null;
    jiraProjectKey: string | null;
    jiraVersions: JiraStubVersion[];
    confluencePages: Map<string, ConfluenceStubPage> | null;
    mutations: Array<{
        kind: EvalJiraStubMutationKind;
        issueKey: string;
        method: string;
        path: string;
    }>;
    jiraRequests: Array<{method: string; path: string}>;
    externalEdits: Array<{issueKey: string; readOrdinal: number; previousDescription: string; description: string}>;
    confluenceRequests: Array<{method: string; path: string}>;
};

@Injectable()
export class EvalAtlassianStubService {
    private readonly logger = new Logger(EvalAtlassianStubService.name);
    private readonly states = new Map<string, StubState>();

    constructor(
        private readonly connections: IntegrationConnectionService,
        private readonly registry: IntegrationRegistryService,
    ) {}

    async provision(
        raw: z.input<typeof EvalAtlassianStubRequestSchema>,
    ): Promise<EvalAtlassianStubResponse> {
        const request = EvalAtlassianStubRequestSchema.parse(raw);
        await this.release(request.userId);
        const jiraIssues = request.jira === undefined
            ? null
            : new Map(request.jira.issues.map((issue, index) => [issue.key, {
                key: issue.key,
                id: String(10_001 + index),
                summary: issue.summary,
                description: issue.descriptionAdf === undefined
                    ? plainTextToAdf(issue.description)
                    : (issue.descriptionAdf as unknown as AdfDocument),
                status: issue.status,
                reporter: issue.reporter,
                remoteLinks: issue.remoteLinks.map((link) => ({
                    title: link.title,
                    url: link.url,
                    relationship: link.relationship ?? null,
                })),
                comments: issue.comments.map((comment, commentIndex) => ({
                    id: String(20_001 + commentIndex),
                    author: comment.author,
                    body: comment.body,
                })),
                properties: new Map(Object.entries(issue.properties)),
                transitions: issue.transitions.map((transition) => ({...transition})),
                fixVersionIds: [...issue.fixVersions],
                readCount: 0,
                ...(issue.editOnRead === undefined ? {} : {editOnRead: issue.editOnRead}),
            } satisfies JiraStubIssue]));
        const spaceKey = request.confluence?.spaceKey ?? 'EVAL';
        const confluencePages = request.confluence === undefined
            ? null
            : new Map(request.confluence.pages.map((page) => [page.id, {
                id: page.id,
                title: page.title,
                body: page.bodyFormat === 'plain' ? plainTextToStorage(page.body) : page.body,
                spaceKey,
                webUrl: `/wiki/spaces/${spaceKey}/pages/${page.id}`,
            } satisfies ConfluenceStubPage]));
        const jiraProjectKey = request.jira === undefined
            ? null
            : request.jira.project
                ?? request.jira.issues[0]?.key.split('-')[0]
                ?? 'EVAL';
        const state: Omit<StubState, 'server' | 'baseUrl'> = {
            jiraIssues,
            jiraProjectKey,
            jiraVersions: (request.jira?.versions ?? []).map((version) => ({...version})),
            confluencePages,
            mutations: [],
            jiraRequests: [],
            externalEdits: [],
            confluenceRequests: [],
        };
        const server = createServer((incoming, response) => {
            void (async () => {
                const url = new URL(incoming.url ?? '/', 'http://eval.invalid');
                const method = incoming.method ?? 'GET';
                const rawBody = await readRawBody(incoming);
                const body = parseJsonBody(rawBody);
                response.setHeader('content-type', 'application/json');
                try {
                    if (url.pathname.startsWith('/wiki/')) {
                        state.confluenceRequests.push({method, path: url.pathname});
                        handleConfluence(state, method, url, response);
                        return;
                    }
                    state.jiraRequests.push({method, path: url.pathname});
                    handleJira(state, method, url, body, rawBody, response);
                } catch (error) {
                    response.statusCode = 500;
                    response.end(JSON.stringify({
                        errorMessages: [error instanceof Error ? error.message : String(error)],
                    }));
                }
            })();
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '0.0.0.0', () => resolve());
        });
        const address = server.address();
        if (address === null || typeof address === 'string') {
            server.close();
            throw new Error('The eval Atlassian stub did not bind TCP.');
        }
        const baseUrl = `http://${ADVERTISED_HOST}:${address.port}`;
        this.states.set(request.userId, {...state, server, baseUrl});
        try {
            const connectionRefs: Record<string, string> = {};
            if (request.jira !== undefined) {
                connectionRefs.jira = await this.createConnection(
                    request.userId,
                    'jira',
                    {
                        url: baseUrl,
                        oauthClientId: '',
                        oauthClientSecret: '',
                        oauthScopes: [],
                        webhookToken: '',
                        httpTimeoutMs: 30_000,
                    },
                    request.jira.connectionAlias,
                    {authType: 'pat_bearer', accessToken: EVAL_JIRA_TOKEN},
                );
            }
            if (request.confluence !== undefined) {
                connectionRefs.confluence = await this.createConnection(
                    request.userId,
                    'confluence',
                    {baseUrl, httpTimeoutMs: 30_000},
                    request.confluence.connectionAlias,
                    {authType: 'pat_basic', accessToken: EVAL_CONFLUENCE_TOKEN},
                );
            }
            this.logger.log(`eval atlassian stub for ${request.userId} at ${baseUrl}`);
            const issueKeys = [...(jiraIssues?.keys() ?? [])];
            const pages = [...(confluencePages?.values() ?? [])];
            return {
                baseUrl,
                jira: request.jira === undefined || jiraProjectKey === null
                    ? null
                    : {projectKey: jiraProjectKey, issueKeys},
                confluence: request.confluence === undefined
                    ? null
                    : {
                        spaceKey,
                        pageIds: pages.map(({id}) => id),
                        pageUrls: pages.map(({webUrl}) => `${baseUrl}${webUrl}`),
                    },
                connectionRefs,
            };
        } catch (error) {
            await this.release(request.userId);
            throw error;
        }
    }

    state(userId: string): {
        jira: unknown | null;
        confluence: unknown | null;
    } | null {
        const state = this.states.get(userId);
        if (state === undefined) return null;
        return {
            jira: state.jiraIssues === null ? null : {
                issues: [...state.jiraIssues.values()].map((issue) => ({
                    key: issue.key,
                    summary: issue.summary,
                    description: adfToPlainText(issue.description),
                    status: issue.status,
                    reporter: issue.reporter,
                    remoteLinks: issue.remoteLinks,
                    comments: issue.comments.map(({author, body}) => ({author, body})),
                    properties: Object.fromEntries(issue.properties),
                    transitions: issue.transitions,
                })),
                mutations: state.mutations,
                requests: state.jiraRequests,
                externalEdits: state.externalEdits,
            },
            confluence: state.confluencePages === null ? null : {
                pages: [...state.confluencePages.values()].map(({id, title, webUrl}) => ({
                    id,
                    title,
                    url: webUrl,
                })),
                requests: state.confluenceRequests,
            },
        };
    }

    async release(userId: string): Promise<void> {
        const state = this.states.get(userId);
        if (state === undefined) return;
        this.states.delete(userId);
        await new Promise<void>((resolve) => state.server.close(() => resolve()));
    }

    private async createConnection(
        userId: string,
        provider: 'jira' | 'confluence',
        config: Record<string, unknown>,
        connectionAlias: string,
        credential: {authType: 'pat_bearer' | 'pat_basic'; accessToken: string},
    ): Promise<string> {
        const packageBinding = this.registry.get(provider)?.packageBinding;
        if (packageBinding === undefined) {
            throw new Error(`The ${provider} integration is not active in this build.`);
        }
        const summary = await this.connections.create({
            provider,
            packageBinding,
            scope: {kind: 'user', id: userId},
            connectionAlias,
            state: 'enabled',
            capabilities: [],
            grants: {allowedUserIds: [], allowedWorkflowNames: []},
            credential: {
                authType: credential.authType,
                accessToken: credential.accessToken,
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: 'eval-bot',
            },
            config,
            idempotencyKey: `eval-${provider}-${randomUUID()}`,
        }, {callerUserId: userId});
        return summary.reference.connectionRef;
    }
}

const JIRA_ISSUE_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)$/u;
const JIRA_REMOTE_LINK_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)\/remotelink$/u;
const JIRA_COMMENT_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)\/comment$/u;
const JIRA_COMMENT_ITEM_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)\/comment\/([^/]+)$/u;
const JIRA_ISSUE_PROPERTY_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)\/properties\/([^/]+)$/u;
const JIRA_TRANSITIONS_PATH = /^\/rest\/api\/[23]\/issue\/([^/]+)\/transitions$/u;
const JIRA_PROJECT_VERSIONS_PATH = /^\/rest\/api\/[23]\/project\/([^/]+)\/versions$/u;
const CONFLUENCE_PAGE_PATH = /^\/wiki\/api\/v2\/pages\/([^/]+)$/u;

function handleJira(
    state: Omit<StubState, 'server' | 'baseUrl'>,
    method: string,
    url: URL,
    body: unknown,
    rawBody: string | null,
    response: ServerResponse,
): void {
    const issues = state.jiraIssues;
    if (issues === null) {
        notFound(response, url.pathname);
        return;
    }
    if (url.pathname === '/rest/api/3/myself' && method === 'GET') {
        response.end(JSON.stringify({accountId: 'eval-bot', displayName: 'Sprout Eval'}));
        return;
    }
    const versionsPath = JIRA_PROJECT_VERSIONS_PATH.exec(url.pathname);
    if (versionsPath !== null && method === 'GET') {
        const project = decodeURIComponent(versionsPath[1] ?? '');
        if (state.jiraProjectKey !== null && project !== state.jiraProjectKey) {
            response.statusCode = 404;
            response.end(JSON.stringify({errorMessages: ['Project does not exist.'], errors: {}}));
            return;
        }
        response.end(JSON.stringify(state.jiraVersions.map((version) => ({
            id: version.id,
            name: version.name,
            description: version.description,
            released: version.released,
            archived: version.archived,
            projectId: 10_000,
            self: `${url.origin}/rest/api/3/version/${version.id}`,
        }))));
        return;
    }
    const issuePath = JIRA_ISSUE_PATH.exec(url.pathname);
    if (issuePath !== null) {
        const issue = issues.get(decodeURIComponent(issuePath[1] ?? ''));
        if (issue === undefined) {
            response.statusCode = 404;
            response.end(JSON.stringify({errorMessages: ['Issue does not exist.'], errors: {}}));
            return;
        }
        if (method === 'GET') {
            issue.readCount += 1;
            if (issue.editOnRead?.ordinal === issue.readCount) {
                state.externalEdits.push({
                    issueKey: issue.key,
                    readOrdinal: issue.readCount,
                    previousDescription: adfToPlainText(issue.description),
                    description: issue.editOnRead.description,
                });
                issue.description = plainTextToAdf(issue.editOnRead.description);
            }
            response.end(JSON.stringify(jiraIssueBody(issue, state)));
            return;
        }
        if (method === 'PUT') {
            const fields = isRecord(body) && isRecord(body.fields) ? body.fields : null;
            const description = fields === null ? null : fields.description;
            if (!isAdfDocument(description)) {
                response.statusCode = 400;
                response.end(JSON.stringify({
                    errorMessages: ['fields.description must be an Atlassian Document Format doc.'],
                    errors: {},
                }));
                return;
            }
            issue.description = description;
            state.mutations.push({
                kind: 'description_upsert',
                issueKey: issue.key,
                method,
                path: url.pathname,
            });
            response.statusCode = 204;
            response.end();
            return;
        }
        notFound(response, url.pathname);
        return;
    }
    const propertyPath = JIRA_ISSUE_PROPERTY_PATH.exec(url.pathname);
    if (propertyPath !== null) {
        handleJiraIssueProperty(state, issues, method, url, body, rawBody, propertyPath, response);
        return;
    }
    const transitionsPath = JIRA_TRANSITIONS_PATH.exec(url.pathname);
    if (transitionsPath !== null) {
        handleJiraTransitions(state, issues, method, url, body, transitionsPath, response);
        return;
    }
    const remoteLinkPath = JIRA_REMOTE_LINK_PATH.exec(url.pathname);
    if (remoteLinkPath !== null) {
        const issue = issues.get(decodeURIComponent(remoteLinkPath[1] ?? ''));
        if (issue === undefined) {
            response.statusCode = 404;
            response.end(JSON.stringify({errorMessages: ['Issue does not exist.'], errors: {}}));
            return;
        }
        if (method === 'GET') {
            response.end(JSON.stringify(issue.remoteLinks.map((link, index) => ({
                id: 30_001 + index,
                self: `${url.origin}/rest/api/3/issue/${issue.key}/remotelink/${30_001 + index}`,
                globalId: `eval-remote-link-${index + 1}`,
                application: {type: 'com.atlassian.confluence', name: 'Confluence'},
                ...(link.relationship === null ? {} : {relationship: link.relationship}),
                object: {url: link.url, title: link.title},
            }))));
            return;
        }
        if (method === 'POST') {
            const object = isRecord(body) && isRecord(body.object) ? body.object : null;
            const linkUrl = object === null ? null : readString(object.url);
            if (linkUrl === null) {
                response.statusCode = 400;
                response.end(JSON.stringify({
                    errorMessages: ['object.url is required.'],
                    errors: {},
                }));
                return;
            }
            issue.remoteLinks.push({
                title: (object === null ? null : readString(object.title)) ?? linkUrl,
                url: linkUrl,
                relationship: isRecord(body) ? readString(body.relationship) : null,
            });
            state.mutations.push({kind: 'link', issueKey: issue.key, method, path: url.pathname});
            response.statusCode = 201;
            response.end(JSON.stringify({id: issue.remoteLinks.length}));
            return;
        }
        notFound(response, url.pathname);
        return;
    }
    const commentPath = JIRA_COMMENT_PATH.exec(url.pathname);
    if (commentPath !== null) {
        const issue = issues.get(decodeURIComponent(commentPath[1] ?? ''));
        if (issue === undefined) {
            response.statusCode = 404;
            response.end(JSON.stringify({errorMessages: ['Issue does not exist.'], errors: {}}));
            return;
        }
        if (method === 'GET') {
            response.end(JSON.stringify({
                startAt: 0,
                maxResults: issue.comments.length,
                total: issue.comments.length,
                comments: issue.comments.map((comment) => jiraCommentBody(comment)),
            }));
            return;
        }
        if (method === 'POST') {
            const text = isRecord(body) && isAdfDocument(body.body)
                ? adfToPlainText(body.body)
                : null;
            if (text === null) {
                response.statusCode = 400;
                response.end(JSON.stringify({
                    errorMessages: ['body must be an Atlassian Document Format doc.'],
                    errors: {},
                }));
                return;
            }
            const comment = {
                id: String(20_001 + issue.comments.length),
                author: 'eval-bot',
                body: text,
            };
            issue.comments.push(comment);
            state.mutations.push({
                kind: 'comment',
                issueKey: issue.key,
                method,
                path: url.pathname,
            });
            response.statusCode = 201;
            response.end(JSON.stringify(jiraCommentBody(comment)));
            return;
        }
        notFound(response, url.pathname);
        return;
    }
    const commentItemPath = JIRA_COMMENT_ITEM_PATH.exec(url.pathname);
    if (commentItemPath !== null && method === 'PUT') {
        const issue = issues.get(decodeURIComponent(commentItemPath[1] ?? ''));
        const comment = issue?.comments.find(
            ({id}) => id === decodeURIComponent(commentItemPath[2] ?? ''),
        );
        if (issue === undefined || comment === undefined) {
            response.statusCode = 404;
            response.end(JSON.stringify({errorMessages: ['Comment does not exist.'], errors: {}}));
            return;
        }
        if (isRecord(body) && isAdfDocument(body.body)) comment.body = adfToPlainText(body.body);
        state.mutations.push({kind: 'comment', issueKey: issue.key, method, path: url.pathname});
        response.end(JSON.stringify(jiraCommentBody(comment)));
        return;
    }
    if (url.pathname === '/rest/api/3/search/jql') {
        const jql = isRecord(body) ? readString(body.jql) ?? '' : '';
        const maxResults = isRecord(body) && typeof body.maxResults === 'number'
            ? body.maxResults
            : 50;
        const selected = [...issues.values()]
            .filter((issue) => matchesJql(jql, issue, state))
            .slice(0, Math.max(1, maxResults));
        response.end(JSON.stringify({
            issues: selected.map((issue) => jiraIssueBody(issue, state)),
            isLast: true,
        }));
        return;
    }
    notFound(response, url.pathname);
}

/**
 * Issue entity properties live beside the issue fields: a property write never
 * touches the description, so a description assertion reads only what the run
 * actually wrote to the description.
 */
function handleJiraIssueProperty(
    state: Omit<StubState, 'server' | 'baseUrl'>,
    issues: Map<string, JiraStubIssue>,
    method: string,
    url: URL,
    body: unknown,
    rawBody: string | null,
    match: RegExpExecArray,
    response: ServerResponse,
): void {
    const issue = issues.get(decodeURIComponent(match[1] ?? ''));
    if (issue === undefined) {
        jiraError(response, 404, 'Issue does not exist.');
        return;
    }
    const propertyKey = decodeURIComponent(match[2] ?? '');
    if (method === 'GET') {
        if (!issue.properties.has(propertyKey)) {
            jiraError(response, 404, `Issue property "${propertyKey}" does not exist.`);
            return;
        }
        response.end(JSON.stringify({
            key: propertyKey,
            value: issue.properties.get(propertyKey) ?? null,
        }));
        return;
    }
    if (method === 'PUT') {
        const value = readPropertyValue(body, rawBody);
        if (value === undefined) {
            jiraError(response, 400, 'A request body with the property value is required.');
            return;
        }
        const created = !issue.properties.has(propertyKey);
        issue.properties.set(propertyKey, value);
        state.mutations.push({
            kind: 'property',
            issueKey: issue.key,
            method,
            path: url.pathname,
        });
        response.statusCode = created ? 201 : 200;
        response.end(JSON.stringify({}));
        return;
    }
    if (method === 'DELETE') {
        if (!issue.properties.has(propertyKey)) {
            jiraError(response, 404, `Issue property "${propertyKey}" does not exist.`);
            return;
        }
        issue.properties.delete(propertyKey);
        state.mutations.push({
            kind: 'property',
            issueKey: issue.key,
            method,
            path: url.pathname,
        });
        response.statusCode = 204;
        response.end();
        return;
    }
    notFound(response, url.pathname);
}

function handleJiraTransitions(
    state: Omit<StubState, 'server' | 'baseUrl'>,
    issues: Map<string, JiraStubIssue>,
    method: string,
    url: URL,
    body: unknown,
    match: RegExpExecArray,
    response: ServerResponse,
): void {
    const issue = issues.get(decodeURIComponent(match[1] ?? ''));
    if (issue === undefined) {
        jiraError(response, 404, 'Issue does not exist.');
        return;
    }
    const available = availableJiraTransitions(issue);
    if (method === 'GET') {
        response.end(JSON.stringify({
            expand: 'transitions',
            transitions: available.map((transition) => ({
                id: transition.id,
                name: transition.name,
                to: {name: transition.to},
            })),
        }));
        return;
    }
    if (method === 'POST') {
        const requested = isRecord(body) && isRecord(body.transition)
            ? readString(body.transition.id)
            : null;
        if (requested === null) {
            jiraError(response, 400, 'transition.id is required.');
            return;
        }
        const transition = available.find(({id}) => id === requested);
        if (transition === undefined) {
            jiraError(
                response,
                400,
                `Transition ${requested} is not available from status "${issue.status}".`,
            );
            return;
        }
        issue.status = transition.to;
        state.mutations.push({
            kind: 'transition',
            issueKey: issue.key,
            method,
            path: url.pathname,
        });
        response.statusCode = 204;
        response.end();
        return;
    }
    notFound(response, url.pathname);
}

/**
 * The declared transitions form a status chain, so exactly one transition — the one
 * targeting the successor of the current status — is available. An issue seeded
 * outside the chain is offered its head, which is the only reachable entry point.
 */
function availableJiraTransitions(issue: JiraStubIssue): JiraStubTransition[] {
    const currentIndex = issue.transitions.findIndex(({to}) => to === issue.status);
    const next = currentIndex === -1
        ? issue.transitions[0]
        : issue.transitions[currentIndex + 1];
    return next === undefined ? [] : [next];
}

/**
 * A property value is the whole request body. `undefined` means the run sent
 * nothing, which is rejected instead of silently stored as null.
 */
function readPropertyValue(body: unknown, rawBody: string | null): unknown {
    if (body !== null) return body;
    const raw = rawBody === null ? '' : rawBody.trim();
    if (raw.length === 0) return undefined;
    return raw === 'null' ? null : raw;
}

function jiraError(response: ServerResponse, statusCode: number, message: string): void {
    response.statusCode = statusCode;
    response.end(JSON.stringify({errorMessages: [message], errors: {}}));
}

/**
 * The JQL clauses a workflow actually sends. Every recognised clause has to
 * match, and an unrecognised one is ignored rather than silently dropping the
 * issue: a stub that answered every query with every issue would let a case
 * pass while the flow asked for the wrong release.
 */
function matchesJql(
    jql: string,
    issue: JiraStubIssue,
    state: Pick<StubState, 'jiraVersions'>,
): boolean {
    const keyList = /\bissue\s+in\s*\(([^)]*)\)/iu.exec(jql);
    if (keyList !== null) {
        const keys = (keyList[1] ?? '').split(',')
            .map((entry) => entry.trim().replace(/^["']|["']$/gu, ''))
            .filter((entry) => entry !== '');
        if (!keys.includes(issue.key)) return false;
    }
    const project = /\bproject\s*=\s*["']?([A-Za-z][A-Za-z0-9_]*)["']?/u.exec(jql);
    if (project !== null && issue.key.split('-')[0] !== project[1]) return false;
    const fixVersion = /\bfixVersion\s*=\s*(?:["']([^"']+)["']|([^\s)]+))/iu.exec(jql);
    if (fixVersion !== null) {
        const requested = (fixVersion[1] ?? fixVersion[2] ?? '').trim();
        const byName = state.jiraVersions
            .filter((version) => version.name === requested)
            .map((version) => version.id);
        const accepted = new Set([requested, ...byName]);
        if (!issue.fixVersionIds.some((id) => accepted.has(id))) return false;
    }
    const status = /\bstatus\s*=\s*(?:["']([^"']+)["']|([^\s)]+))/iu.exec(jql);
    if (status !== null) {
        const requested = (status[1] ?? status[2] ?? '').trim();
        if (issue.status !== requested) return false;
    }
    return true;
}

function jiraIssueBody(
    issue: JiraStubIssue,
    state: Pick<StubState, 'jiraVersions'>,
): Record<string, unknown> {
    return {
        id: issue.id,
        key: issue.key,
        self: `/rest/api/3/issue/${issue.key}`,
        fields: {
            summary: issue.summary,
            description: issue.description,
            status: {name: issue.status},
            project: {key: issue.key.split('-')[0] ?? 'EVAL', name: 'Sprout Eval'},
            issuetype: {name: 'Task'},
            priority: {name: 'Medium'},
            assignee: null,
            reporter: {
                accountId: issue.reporter,
                name: issue.reporter,
                displayName: issue.reporter,
            },
            labels: [],
            components: [],
            fixVersions: issue.fixVersionIds.map((id) => {
                const version = state.jiraVersions.find((candidate) => candidate.id === id);
                return {id, name: version?.name ?? id};
            }),
            resolution: null,
            created: EVAL_CLOCK,
            updated: EVAL_CLOCK,
            duedate: null,
            attachment: [],
            parent: null,
            subtasks: [],
            issuelinks: [],
            watches: {watchCount: 0, isWatching: false},
            votes: {votes: 0, hasVoted: false},
        },
    };
}

function jiraCommentBody(
    comment: {id: string; author: string; body: string},
): Record<string, unknown> {
    return {
        id: comment.id,
        author: {
            accountId: comment.author,
            name: comment.author,
            displayName: comment.author,
        },
        body: plainTextToAdf(comment.body),
        created: EVAL_CLOCK,
        updated: EVAL_CLOCK,
    };
}

function handleConfluence(
    state: Omit<StubState, 'server' | 'baseUrl'>,
    method: string,
    url: URL,
    response: ServerResponse,
): void {
    const pages = state.confluencePages;
    if (pages === null) {
        notFound(response, url.pathname);
        return;
    }
    const pagePath = CONFLUENCE_PAGE_PATH.exec(url.pathname);
    if (pagePath !== null && method === 'GET') {
        const page = pages.get(decodeURIComponent(pagePath[1] ?? ''));
        if (page === undefined) {
            response.statusCode = 404;
            response.end(JSON.stringify({errors: [{status: 404, title: 'Page not found'}]}));
            return;
        }
        response.end(JSON.stringify({
            id: page.id,
            title: page.title,
            status: 'current',
            spaceId: page.spaceKey,
            space: {key: page.spaceKey},
            body: {storage: {value: page.body, representation: 'storage'}},
            version: {number: 1, createdAt: EVAL_CLOCK, authorId: 'eval-bot'},
            _links: {webui: page.webUrl},
        }));
        return;
    }
    // The v1 search envelope is validated by the client SDK, so every required
    // field of the page response and of each result has to be present.
    if (url.pathname === '/wiki/rest/api/search' && method === 'GET') {
        const cql = url.searchParams.get('cql') ?? '';
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
        const matched = [...pages.values()].filter((page) => cqlMatchesPage(cql, page));
        const selected = matched.slice(0, Number.isSafeInteger(limit) && limit > 0 ? limit : 20);
        response.end(JSON.stringify({
            results: selected.map((page) => ({
                content: {
                    id: page.id,
                    title: page.title,
                    type: 'page',
                    status: 'current',
                    space: {
                        key: page.spaceKey,
                        name: page.spaceKey,
                        type: 'global',
                        status: 'current',
                        _expandable: {},
                        _links: {},
                    },
                },
                title: page.title,
                url: page.webUrl,
                excerpt: storageToPlainText(page.body).slice(0, 500),
                lastModified: EVAL_CLOCK,
                breadcrumbs: [],
                entityType: 'content',
                iconCssClass: 'icon-page',
            })),
            start: 0,
            limit: selected.length,
            size: selected.length,
            totalSize: matched.length,
            cqlQuery: cql,
            searchDuration: 1,
            _links: {},
        }));
        return;
    }
    notFound(response, url.pathname);
}

/**
 * A deliberately shallow CQL reader: every quoted term in the query has to appear
 * in the page title, its text, or its space key. That is enough for a title-match
 * search and keeps the stub free of a CQL parser it would only half implement.
 */
function cqlMatchesPage(cql: string, page: ConfluenceStubPage): boolean {
    const terms = [...cql.matchAll(/"((?:[^"\\]|\\.)*)"/gu)]
        .map((match) => (match[1] ?? '').replace(/\\(.)/gu, '$1').trim())
        .filter((term) => term.length > 0);
    if (terms.length === 0) return true;
    const haystack = [
        page.title,
        page.spaceKey,
        storageToPlainText(page.body),
    ].join('\n').toLowerCase();
    return terms.every((term) => haystack.includes(term.toLowerCase()));
}

function notFound(response: ServerResponse, pathname: string): void {
    response.statusCode = 404;
    response.end(JSON.stringify({error: 'not_found', path: pathname}));
}

export function plainTextToAdf(text: string): AdfDocument {
    const paragraphs = text.split(/\n{2,}/u).map((block) => block.trim()).filter(Boolean);
    return {
        type: 'doc',
        version: 1,
        content: paragraphs.map((paragraph) => ({
            type: 'paragraph',
            content: [{type: 'text', text: paragraph}],
        })),
    };
}

/**
 * Flattens whatever the run last PUT back into plain text, so a case asserts over
 * readable description text instead of an ADF tree.
 */
export function adfToPlainText(document: unknown): string {
    const blocks: string[] = [];
    const walk = (node: unknown, into: string[]): void => {
        if (Array.isArray(node)) {
            for (const item of node) walk(item, into);
            return;
        }
        if (!isRecord(node)) return;
        if (node.type === 'text') {
            const text = readString(node.text);
            if (text !== null) into.push(text);
            return;
        }
        if (node.type === 'hardBreak') {
            into.push('\n');
            return;
        }
        const isBlock = typeof node.type === 'string' && BLOCK_ADF_TYPES.has(node.type);
        if (!isBlock) {
            walk(node.content, into);
            return;
        }
        const nested: string[] = [];
        if (node.type === 'expand' && isRecord(node.attrs)) {
            const title = readString(node.attrs.title);
            if (title !== null) nested.push(title);
        }
        walk(node.content, nested);
        const joined = nested.join('').trim();
        if (joined.length > 0) blocks.push(joined);
    };
    if (isRecord(document)) walk(document.content, []);
    return blocks.join('\n\n');
}

const BLOCK_ADF_TYPES = new Set([
    'paragraph',
    'heading',
    'blockquote',
    'codeBlock',
    'listItem',
    'panel',
    'expand',
    'nestedExpand',
    'rule',
    'mediaSingle',
]);

function plainTextToStorage(text: string): string {
    return text
        .split(/\n{2,}/u)
        .map((block) => block.trim())
        .filter(Boolean)
        .map((block) => `<p>${escapeXml(block)}</p>`)
        .join('');
}

function escapeXml(value: string): string {
    return value
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;');
}

function storageToPlainText(value: string): string {
    return value
        .replace(/<[^>]*>/gu, ' ')
        .replace(/&nbsp;/gu, ' ')
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>')
        .replace(/&quot;/gu, '"')
        .replace(/&#39;/gu, "'")
        .replace(/&amp;/gu, '&')
        .replace(/\s+/gu, ' ')
        .trim();
}

function isAdfDocument(value: unknown): value is AdfDocument {
    return isRecord(value)
        && value.type === 'doc'
        && Array.isArray(value.content);
}

async function readRawBody(request: NodeJS.ReadableStream): Promise<string | null> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(rawBody: string | null): unknown {
    if (rawBody === null) return null;
    try {
        return JSON.parse(rawBody) as unknown;
    } catch {
        return null;
    }
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
