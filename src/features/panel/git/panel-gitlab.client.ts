import {z} from 'zod';

const CommitSchema = z.string().regex(/^[a-f0-9]{40,64}$/u);
export const GitLabBranchSchema = z.object({name: z.string(), commit: z.object({id: CommitSchema})});
export const GitLabCommitSchema = z.object({id: CommitSchema, parent_ids: z.array(CommitSchema), message: z.string()});
export const GitLabFileSchema = z.object({file_path: z.string(), encoding: z.literal('base64'), content: z.string(), size: z.number().int().nonnegative(), last_commit_id: CommitSchema});
export const GitLabMergeRequestSchema = z.object({iid: z.number().int().positive(), source_branch: z.string(), target_branch: z.string(), description: z.string().nullable(), web_url: z.url(), sha: CommitSchema.nullable()});
const CredentialSchema = z.object({authType: z.enum(['oauth', 'pat_bearer', 'pat_basic']), accessToken: z.string().min(1)});
const ConfigSchema = z.object({baseUrl: z.url(), requestTimeoutMs: z.number().int().min(1).max(120_000).optional()});

export class PanelGitRemoteError extends Error {
    constructor(readonly status: number | null) { super(status === null ? 'GitLab request did not return a confirmed result.' : `GitLab rejected the request (HTTP ${status}).`); }
}

export class PanelGitLabClient {
    private readonly baseUrl: URL;
    private readonly headers: Record<string, string>;
    private readonly timeoutMs: number;
    constructor(config: unknown, credential: unknown, private readonly repository: string) {
        const parsed = ConfigSchema.parse(config);
        this.baseUrl = new URL(parsed.baseUrl);
        if (!['http:', 'https:'].includes(this.baseUrl.protocol) || this.baseUrl.username || this.baseUrl.password || this.baseUrl.search || this.baseUrl.hash) throw new Error('GitLab connection URL is invalid.');
        const auth = CredentialSchema.parse(credential);
        this.headers = auth.authType === 'oauth' ? {Authorization: `Bearer ${auth.accessToken}`} : {'PRIVATE-TOKEN': auth.accessToken};
        this.timeoutMs = Math.min(parsed.requestTimeoutMs ?? 30_000, 30_000);
    }

    branch(branch: string) { return this.json(`repository/branches/${encodeURIComponent(branch)}`, GitLabBranchSchema, true); }
    commit(sha: string) { return this.json(`repository/commits/${encodeURIComponent(sha)}`, GitLabCommitSchema); }
    file(filePath: string, ref: string) { return this.json(`repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`, GitLabFileSchema); }
    diff(sha: string) { return this.json(`repository/commits/${encodeURIComponent(sha)}/diff?per_page=2`, z.array(z.object({old_path: z.string(), new_path: z.string(), new_file: z.boolean(), renamed_file: z.boolean(), deleted_file: z.boolean()})).max(2)); }
    mergeRequests(branch: string, baseRef: string) { return this.json(`merge_requests?scope=all&state=all&source_branch=${encodeURIComponent(branch)}&target_branch=${encodeURIComponent(baseRef)}&per_page=100`, z.array(GitLabMergeRequestSchema).max(100)); }
    async archive(sha: string): Promise<Buffer> { return this.request(`repository/archive.tar.gz?sha=${encodeURIComponent(sha)}`, 'GET', undefined, 64 * 1024 * 1024); }
    createCommit(input: {branch: string; sourceCommit: string; filePath: string; lastCommitId: string; yaml: string; message: string}) {
        return this.json('repository/commits', GitLabCommitSchema, false, {
            branch: input.branch, start_sha: input.sourceCommit, commit_message: input.message, force: false,
            actions: [{action: 'update', file_path: input.filePath, content: input.yaml, encoding: 'text', last_commit_id: input.lastCommitId}],
        });
    }
    createMergeRequest(input: {branch: string; baseRef: string; title: string; description: string}) {
        return this.json('merge_requests', GitLabMergeRequestSchema, false, {source_branch: input.branch, target_branch: input.baseRef, title: input.title, description: input.description, remove_source_branch: true});
    }

    safeMergeRequestUrl(value: string): string {
        const url = new URL(value);
        if (url.origin !== this.baseUrl.origin || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error('GitLab returned an unexpected merge request URL.');
        return url.toString();
    }

    private json<T extends z.ZodType>(route: string, schema: T, missing: true): Promise<z.output<T> | null>;
    private json<T extends z.ZodType>(route: string, schema: T, missing?: false, body?: unknown): Promise<z.output<T>>;
    private async json<T extends z.ZodType>(route: string, schema: T, missing = false, body?: unknown): Promise<z.output<T> | null> {
        try {
            const response = await this.request(route, body === undefined ? 'GET' : 'POST', body, 2 * 1024 * 1024);
            return schema.parse(JSON.parse(response.toString('utf8')));
        } catch (error) {
            if (missing && error instanceof PanelGitRemoteError && error.status === 404) return null;
            if (error instanceof PanelGitRemoteError) throw error;
            throw new PanelGitRemoteError(null);
        }
    }

    private async request(route: string, method: 'GET' | 'POST', body: unknown, maxBytes: number): Promise<Buffer> {
        const url = new URL(`${this.baseUrl.toString().replace(/\/$/u, '')}/api/v4/projects/${encodeURIComponent(this.repository)}/${route}`);
        try {
            const response = await fetch(url, {method, headers: {...this.headers, Accept: 'application/json', ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
                ...(body === undefined ? {} : {body: JSON.stringify(body)}), redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs)});
            if (!response.ok) { await response.body?.cancel(); throw new PanelGitRemoteError(response.status); }
            if (Number(response.headers.get('content-length') ?? 0) > maxBytes) { await response.body?.cancel(); throw new PanelGitRemoteError(null); }
            const reader = response.body?.getReader();
            if (reader === undefined) throw new PanelGitRemoteError(null);
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
                for (;;) {
                    const next = await reader.read();
                    if (next.done) break;
                    size += next.value.byteLength;
                    if (size > maxBytes) throw new PanelGitRemoteError(null);
                    chunks.push(next.value);
                }
            } finally { await reader.cancel().catch(() => undefined); }
            return Buffer.concat(chunks);
        } catch (error) {
            if (error instanceof PanelGitRemoteError) throw error;
            throw new PanelGitRemoteError(null);
        }
    }
}
