import {createServer, type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {IntegrationConnectionService} from '../features/identity/users/integration-connection.service';
import {IntegrationRegistryService} from '../features/integrations/core/integration-registry.service';

const ADVERTISED_HOST = process.env.EVAL_DOCKER_BRIDGE_GATEWAY ?? '172.17.0.1';

const EvalBusinessStubIssueSchema = z.object({
    id: z.string().min(1).max(256),
    key: z.string().min(1).max(256),
    fields: z.record(z.string(), z.json()).superRefine((fields, context) => {
        if (Buffer.byteLength(JSON.stringify(fields), 'utf8') > 8_192) {
            context.addIssue({code: 'custom', message: 'Jira issue fields exceed 8192 bytes.'});
        }
    }),
}).strict();

export const EvalBusinessStubPayloadSchema = z.object({
    jira: z.object({
        project: z.string().min(1).max(64),
        existingIssues: z.array(EvalBusinessStubIssueSchema).max(32).optional(),
        connections: z.array(z.object({
            connectionAlias: z.string().trim().min(1).max(128),
            accountId: z.string().trim().min(1).max(256).optional(),
        }).strict()).min(1).max(8).optional(),
    }).strict().superRefine((jira, context) => {
        if (jira.connections === undefined) return;
        const aliases = new Set<string>();
        for (const [index, connection] of jira.connections.entries()) {
            const normalized = connection.connectionAlias.toLocaleLowerCase('en-US');
            if (aliases.has(normalized)) {
                context.addIssue({
                    code: 'custom',
                    path: ['connections', index, 'connectionAlias'],
                    message: 'Jira connection aliases must be unique.',
                });
            }
            aliases.add(normalized);
        }
    }).optional(),
}).strict();

export const EvalBusinessControlPayloadSchema = z.object({
    jira: z.object({
        existingIssues: z.array(EvalBusinessStubIssueSchema).max(32),
    }).strict().optional(),
}).strict();

export const EvalBusinessStubRequestSchema = EvalBusinessStubPayloadSchema.extend({
    userId: z.string().min(1).max(256),
}).strict().refine((value) => value.jira !== undefined, {
    message: 'at least one business stub is required',
});

type StubState = {
    server: Server;
    requests: Array<{method: string; path: string; body: unknown}>;
    jiraIssues: Array<{id: string; key: string; fields: Record<string, unknown>}>;
    existingIssues: Array<{id: string; key: string; fields: Record<string, unknown>}>;
    basePayload: z.output<typeof EvalBusinessStubPayloadSchema>;
};

@Injectable()
export class EvalBusinessStubService {
    private readonly states = new Map<string, StubState>();

    constructor(
        private readonly connections: IntegrationConnectionService,
        private readonly registry: IntegrationRegistryService,
    ) {}

    async provision(raw: z.input<typeof EvalBusinessStubRequestSchema>): Promise<{
        baseUrl: string;
        connectionRefs: Record<string, string>;
    }> {
        const request = EvalBusinessStubRequestSchema.parse(raw);
        await this.release(request.userId);
        const requests: StubState['requests'] = [];
        const jiraIssues: StubState['jiraIssues'] = [];
        const existingIssues = cloneJson(request.jira?.existingIssues ?? []);
        const server = createServer(async (incoming, response) => {
            const url = new URL(incoming.url ?? '/', 'http://eval.invalid');
            const body = await readJsonBody(incoming);
            requests.push({method: incoming.method ?? 'GET', path: url.pathname, body});
            response.setHeader('content-type', 'application/json');
            if (url.pathname === '/rest/api/3/search/jql') {
                response.end(JSON.stringify({issues: [...existingIssues, ...jiraIssues]}));
                return;
            }
            if (url.pathname === '/rest/api/2/search') {
                response.end(JSON.stringify({issues: [...existingIssues, ...jiraIssues]}));
                return;
            }
            if (url.pathname === '/rest/api/3/issue' && incoming.method === 'POST') {
                const fields = isRecord(body) && isRecord(body.fields) ? body.fields : {};
                const issue = {
                    id: String(jiraIssues.length + 10001),
                    key: `${request.jira?.project ?? 'EVAL'}-${jiraIssues.length + 1}`,
                    fields,
                };
                jiraIssues.push(issue);
                response.statusCode = 201;
                response.end(JSON.stringify({id: issue.id, key: issue.key, self: `${url.origin}/${issue.key}`}));
                return;
            }
            response.statusCode = 404;
            response.end(JSON.stringify({error: 'not_found', path: url.pathname}));
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '0.0.0.0', () => resolve());
        });
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Stub did not bind TCP.');
        const baseUrl = `http://${ADVERTISED_HOST}:${address.port}`;
        this.states.set(request.userId, {
            server, requests, jiraIssues, existingIssues,
            basePayload: cloneJson(request),
        });
        try {
            const connectionRefs: Record<string, string> = {};
            if (request.jira !== undefined) {
                const jiraConnections = request.jira.connections ?? [{
                    connectionAlias: 'eval',
                    accountId: 'eval-bot',
                }];
                for (const connection of jiraConnections) {
                    const connectionRef = await this.createConnection(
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
                        connection.connectionAlias,
                        connection.accountId ?? connection.connectionAlias,
                    );
                    connectionRefs[`jira:${connection.connectionAlias}`] = connectionRef;
                }
                if (jiraConnections.length === 1) {
                    const defaultConnectionRef = connectionRefs[
                        `jira:${jiraConnections[0]?.connectionAlias ?? 'eval'}`
                    ];
                    if (defaultConnectionRef === undefined) {
                        throw new Error('Default Jira eval connection was not provisioned.');
                    }
                    connectionRefs.jira = defaultConnectionRef;
                }
            }
            return {baseUrl, connectionRefs};
        } catch (error) {
            await this.release(request.userId);
            throw error;
        }
    }

    state(userId: string): unknown {
        const state = this.states.get(userId);
        return state === undefined ? null : cloneJson({
            requests: state.requests,
            jiraIssues: state.jiraIssues,
            existingIssues: state.existingIssues,
        });
    }

    resetFixture(
        userId: string,
        rawOverride: z.input<typeof EvalBusinessControlPayloadSchema> = {},
    ): void {
        const state = this.states.get(userId);
        if (state === undefined) throw new Error(`Business stub is not provisioned for ${userId}.`);
        const override = EvalBusinessControlPayloadSchema.parse(rawOverride);
        const base = state.basePayload;
        if (override.jira !== undefined && base.jira === undefined) {
            throw new Error('A business control cannot add an unprovisioned integration.');
        }
        state.requests.length = 0;
        state.jiraIssues.length = 0;
        const restoredIssues = cloneJson(
            override.jira?.existingIssues
                ?? base.jira?.existingIssues
                ?? [],
        );
        state.existingIssues.splice(0, state.existingIssues.length, ...restoredIssues);
    }

    async release(userId: string): Promise<void> {
        const state = this.states.get(userId);
        if (state === undefined) return;
        this.states.delete(userId);
        await new Promise<void>((resolve) => state.server.close(() => resolve()));
    }

    private async createConnection(
        userId: string,
        provider: 'jira',
        config: Record<string, unknown>,
        connectionAlias: string,
        accountId: string,
    ): Promise<string> {
        const packageBinding = this.registry.get(provider)?.packageBinding;
        if (packageBinding === undefined) throw new Error(`${provider} integration is not active.`);
        const summary = await this.connections.create({
            provider,
            packageBinding,
            scope: {kind: 'user', id: userId},
            connectionAlias,
            state: 'enabled',
            capabilities: [],
            grants: {allowedUserIds: [], allowedWorkflowNames: []},
            credential: {
                authType: 'pat_bearer',
                accessToken: 'eval-business-token',
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId,
            },
            config,
            idempotencyKey: `eval-${provider}-${randomUUID()}`,
        }, {callerUserId: userId});
        return summary.reference.connectionRef;
    }
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

async function readJsonBody(request: NodeJS.ReadableStream): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (chunks.length === 0) return null;
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
        return null;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
