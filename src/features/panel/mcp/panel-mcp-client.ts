import {readFile} from 'node:fs/promises';
import {z} from 'zod';

export const PanelMcpSessionSchema = z.object({
    baseUrl: z.url().refine((value) => {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
            && !url.search && !url.hash && ['/', ''].includes(url.pathname);
    }),
    cookie: z.string().min(1).refine((value) => !/[\r\n]/u.test(value)),
    csrfToken: z.string().min(1),
    expiresAt: z.iso.datetime(),
}).strict();

export const PanelMcpReadPathSchema = z.string().min(1).max(2048).refine((value) => {
    if (!/^\/[a-zA-Z0-9][a-zA-Z0-9_/%.-]*$/u.test(value)) return false;
    let path = value;
    for (let i = 0; i < 4; i += 1) {
        if (path.split('/').some((segment) => segment === '.' || segment === '..')
            || path.toLowerCase().startsWith('/auth') || path.includes('\\') || path.includes('//')) return false;
        try {
            const decoded = decodeURIComponent(path);
            if (decoded === path) return true;
            path = decoded;
        } catch { return false; }
    }
    return false;
}, 'Use a relative panel API path; authentication endpoints and traversal are not available.');

export class PanelMcpClient {
    constructor(private readonly sessionFile: string) {}

    async request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, query: Record<string, string> = {}) {
        PanelMcpReadPathSchema.parse(path);
        const parsed = PanelMcpSessionSchema.safeParse(JSON.parse(await readFile(this.sessionFile, 'utf8')) as unknown);
        if (!parsed.success) throw new Error('Invalid private Sprout MCP session file.');
        const session = parsed.data;
        if (Date.parse(session.expiresAt) <= Date.now()) {
            throw new Error('Sprout panel session expired. Exchange a fresh panel login link and update the private MCP session file.');
        }
        const url = new URL(`/api/panel${path}`, session.baseUrl);
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        let response: Response;
        try {
            response = await fetch(url, {
                method, redirect: 'manual', signal: AbortSignal.timeout(45000),
                headers: {Origin: new URL(session.baseUrl).origin, Cookie: session.cookie,
                    'x-panel-csrf': session.csrfToken, 'Content-Type': 'application/json'},
                ...(body === undefined ? {} : {body: JSON.stringify(body)}),
            });
        } catch {
            throw new Error(method === 'GET' ? 'Sprout panel connection failed.'
                : 'Sprout panel request outcome is unknown. Inspect state before retrying.');
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`Sprout panel returned HTTP ${response.status}. No automatic retry was performed.`);
        }
        const reader = response.body?.getReader();
        if (reader === undefined) return {};
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
            for (;;) {
                const {done, value} = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > 4194304) throw new Error('Sprout panel response exceeds 4 MiB. Narrow the query.');
                chunks.push(value);
            }
        } finally { await reader.cancel(); }
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
        catch { throw new Error('Sprout panel returned invalid JSON.'); }
    }
}
