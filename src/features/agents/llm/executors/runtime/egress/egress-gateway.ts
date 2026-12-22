import {
    createServer as createHttpServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import {connect as netConnect, isIPv4, type Socket} from 'node:net';
import {lookup as dnsLookup} from 'node:dns/promises';
import {unlinkSync} from 'node:fs';
import {
    matchesEgressAllowList,
    normalizeEgressRules,
    type EgressRule,
} from './egress-policy.schema';

// This string is load-bearing: `classifyRuntimeFailure` in the CLI executor buckets a run as
// `network_denied` by matching it, and the agent-facing text tells the model what to do next.
export const EGRESS_DENIED_PREFIX = 'network access denied';
const EGRESS_REQUEST_TOOL = 'request_network_access';

const DEFAULT_MAX_CONNECTIONS = 64;
const CONNECT_TIMEOUT_MS = 30_000;

export type EgressDecision = {
    runId: string;
    host: string;
    port: number;
    allowed: boolean;
    reason: 'allowed' | 'not_in_allow_list' | 'private_address' | 'unresolvable' | 'capacity';
};

export type EgressGatewayOptions = {
    runId: string;
    socketPath: string;
    rules: readonly EgressRule[];
    upstreamProxyUrl?: string | null;
    maxConnections?: number;
    onDecision?: (decision: EgressDecision) => void;
};

// The gateway runs inside the application's network namespace, so it can reach loopback, the
// container network, and cluster-internal addresses that no agent should ever touch. Those are
// denied unconditionally — an allow-list entry cannot re-enable them, and a hostname that
// resolves into one of these ranges is rejected after resolution too (DNS rebinding).
function isForbiddenAddress(ip: string): boolean {
    if (!isIPv4(ip)) return true;
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
}

function parseAuthority(value: string, fallbackPort: number): {host: string; port: number} | null {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed)
        ?? /^([^:]+)(?::(\d+))?$/.exec(trimmed);
    if (!match) return null;
    const host = match[1].toLowerCase();
    const port = match[2] ? Number(match[2]) : fallbackPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {host, port};
}

export class EgressGateway {
    private readonly server: Server;
    private readonly tunnels = new Set<Socket>();
    private readonly maxConnections: number;
    private rules: EgressRule[];
    private closed = false;

    constructor(private readonly options: EgressGatewayOptions) {
        this.rules = normalizeEgressRules(options.rules);
        this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
        this.server = createHttpServer();
        this.server.on('connect', (request, clientSocket, head) => {
            void this.handleConnect(request, clientSocket as Socket, head);
        });
        this.server.on('request', (request, response) => {
            void this.handlePlainRequest(request, response);
        });
        this.server.on('clientError', (_error, socket) => {
            socket.destroy();
        });
    }

    listen(): Promise<void> {
        return new Promise((resolve, reject) => {
            const onError = (error: Error) => { reject(error); };
            this.server.once('error', onError);
            this.server.listen(this.options.socketPath, () => {
                this.server.removeListener('error', onError);
                resolve();
            });
        });
    }

    // Approval-driven expansion. The grant only ever grows within a run and is discarded with it;
    // forbidden address ranges stay forbidden because they are enforced after resolution.
    expand(rules: readonly EgressRule[]): void {
        this.rules = normalizeEgressRules([...this.rules, ...rules]);
    }

    get allowList(): readonly EgressRule[] {
        return this.rules;
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        for (const socket of this.tunnels) socket.destroy();
        this.tunnels.clear();
        await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
        try {
            unlinkSync(this.options.socketPath);
        } catch {
        }
    }

    // Absolute-form plain HTTP (`GET http://host/path`). Clients that honour HTTP_PROXY send
    // this instead of CONNECT for http:// URLs, so refusing it outright would break them.
    private async handlePlainRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let target: URL;
        try {
            target = new URL(request.url ?? '');
        } catch {
            this.writeDenial(response, 'unknown', 0, 'not_in_allow_list');
            return;
        }
        if (target.protocol !== 'http:') {
            this.writeDenial(response, target.hostname || 'unknown', 0, 'not_in_allow_list');
            return;
        }
        const host = target.hostname.toLowerCase();
        const port = Number(target.port || 80);
        if (!matchesEgressAllowList(this.rules, host, port)) {
            this.writeDenial(response, host, port, 'not_in_allow_list');
            return;
        }
        let upstream: Socket;
        try {
            this.assertTargetNotForbidden(host);
            upstream = this.options.upstreamProxyUrl
                ? await this.dialUpstreamProxy()
                : await this.openSocket(await this.resolveAllowedAddress(host), port);
        } catch (error) {
            const reason = error instanceof EgressAddressError ? error.reason : 'unresolvable';
            this.writeDenial(response, host, port, reason);
            return;
        }
        this.record(host, port, true, 'allowed');
        this.tunnels.add(upstream);
        upstream.once('close', () => { this.tunnels.delete(upstream); });
        // With an upstream proxy the request line stays absolute-form, otherwise it must be
        // rewritten to origin-form for the target server.
        const requestTarget = this.options.upstreamProxyUrl ? target.href : `${target.pathname}${target.search}`;
        const headers = Object.entries(request.headers)
            .filter(([key]) => key.toLowerCase() !== 'proxy-connection')
            .flatMap(([key, value]) => (Array.isArray(value) ? value.map((item) => [key, item]) : [[key, value ?? '']]))
            .map(([key, value]) => `${key}: ${value}\r\n`)
            .join('');
        upstream.write(`${request.method ?? 'GET'} ${requestTarget} HTTP/1.1\r\n${headers}\r\n`);
        request.pipe(upstream);
        const raw = response.socket;
        if (!raw) {
            upstream.destroy();
            return;
        }
        response.detachSocket(raw);
        upstream.pipe(raw);
        raw.once('close', () => { upstream.destroy(); });
        upstream.once('error', () => { raw.destroy(); });
    }

    private writeDenial(
        response: ServerResponse,
        host: string,
        port: number,
        reason: EgressDecision['reason'],
    ): void {
        this.record(host, port, false, reason);
        response.writeHead(403, {'content-type': 'text/plain', connection: 'close'});
        response.end(this.denialMessage(host, port));
    }

    private denialMessage(host: string, port: number): string {
        return `${EGRESS_DENIED_PREFIX}: ${host}:${port}.`
            + ` This runtime allows egress only to an explicit host allow list.`
            + ` If this host is genuinely required, call the ${EGRESS_REQUEST_TOOL} tool to ask for it.`;
    }

    private record(host: string, port: number, allowed: boolean, reason: EgressDecision['reason']): void {
        this.options.onDecision?.({runId: this.options.runId, host, port, allowed, reason});
    }

    private refuse(clientSocket: Socket, host: string, port: number, reason: EgressDecision['reason']): void {
        this.record(host, port, false, reason);
        const body = this.denialMessage(host, port);
        clientSocket.end(
            `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n`
            + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
        );
    }

    private async handleConnect(request: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
        const target = parseAuthority(request.url ?? '', 443);
        if (!target) {
            this.refuse(clientSocket, 'unknown', 0, 'not_in_allow_list');
            return;
        }
        const {host, port} = target;
        if (this.tunnels.size >= this.maxConnections) {
            this.refuse(clientSocket, host, port, 'capacity');
            return;
        }
        if (!matchesEgressAllowList(this.rules, host, port)) {
            this.refuse(clientSocket, host, port, 'not_in_allow_list');
            return;
        }
        let upstream: Socket;
        try {
            this.assertTargetNotForbidden(host);
            upstream = this.options.upstreamProxyUrl
                ? await this.dialThroughUpstream(host, port)
                : await this.dialDirect(host, port);
        } catch (error) {
            const reason = error instanceof EgressAddressError ? error.reason : 'unresolvable';
            this.refuse(clientSocket, host, port, reason);
            return;
        }
        this.record(host, port, true, 'allowed');
        this.tunnels.add(upstream);
        const teardown = () => {
            this.tunnels.delete(upstream);
            upstream.destroy();
            clientSocket.destroy();
        };
        upstream.on('error', teardown);
        upstream.on('close', teardown);
        clientSocket.on('error', teardown);
        clientSocket.on('close', teardown);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
    }

    /**
     * Rejects a forbidden literal before the dial strategy is chosen.
     *
     * `resolveAllowedAddress` runs only on the direct path, so with an upstream proxy configured
     * the unconditional ban on loopback, link-local, RFC1918 and CGNAT was not enforced at all: an
     * allow-list entry naming `169.254.169.254` reached it through the proxy. Hostnames still
     * belong to the upstream, which owns resolution on that path.
     */
    private assertTargetNotForbidden(host: string): void {
        if (isIPv4(host) && isForbiddenAddress(host)) {
            throw new EgressAddressError('private_address');
        }
    }

    private async dialDirect(host: string, port: number): Promise<Socket> {
        const address = await this.resolveAllowedAddress(host);
        return await this.openSocket(address, port);
    }

    // With a corporate proxy configured the gateway does not resolve the host at all: the
    // upstream owns resolution and egress. The allow-list check has already happened, and the
    // upstream is a trusted, operator-configured endpoint rather than an agent-supplied one.
    private dialUpstreamProxy(): Promise<Socket> {
        const upstreamUrl = new URL(this.options.upstreamProxyUrl ?? '');
        const upstreamPort = Number(upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80));
        return this.openSocket(upstreamUrl.hostname, upstreamPort);
    }

    private async dialThroughUpstream(host: string, port: number): Promise<Socket> {
        const upstreamUrl = new URL(this.options.upstreamProxyUrl ?? '');
        const socket = await this.dialUpstreamProxy();
        const credentials = upstreamUrl.username
            ? `proxy-authorization: Basic ${Buffer.from(
                `${decodeURIComponent(upstreamUrl.username)}:${decodeURIComponent(upstreamUrl.password)}`,
            ).toString('base64')}\r\n`
            : '';
        socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nhost: ${host}:${port}\r\n${credentials}\r\n`);
        await new Promise<void>((resolve, reject) => {
            let buffered = '';
            const onData = (chunk: Buffer) => {
                buffered += chunk.toString('latin1');
                const end = buffered.indexOf('\r\n\r\n');
                if (end < 0) {
                    if (buffered.length > 16384) fail(new Error('upstream proxy sent an oversized response'));
                    return;
                }
                const status = /^HTTP\/1\.[01] (\d{3})/.exec(buffered);
                if (!status || status[1] !== '200') {
                    fail(new Error(`upstream proxy refused CONNECT with status ${status?.[1] ?? 'unknown'}`));
                    return;
                }
                const remainder = Buffer.from(buffered.slice(end + 4), 'latin1');
                socket.removeListener('data', onData);
                socket.removeListener('error', fail);
                // Removing the last `data` listener does not stop the flow, so pause before
                // unshifting or bytes that arrive before `.pipe()` are dropped on the floor.
                socket.pause();
                if (remainder.length > 0) socket.unshift(remainder);
                resolve();
            };
            const fail = (error: Error) => {
                socket.removeListener('data', onData);
                socket.removeListener('error', fail);
                socket.destroy();
                reject(error);
            };
            socket.on('data', onData);
            socket.once('error', fail);
        });
        return socket;
    }

    private async resolveAllowedAddress(host: string): Promise<string> {
        if (isIPv4(host)) {
            if (isForbiddenAddress(host)) throw new EgressAddressError('private_address');
            return host;
        }
        let address: string;
        try {
            ({address} = await dnsLookup(host, {family: 4}));
        } catch {
            throw new EgressAddressError('unresolvable');
        }
        if (isForbiddenAddress(address)) throw new EgressAddressError('private_address');
        return address;
    }

    private openSocket(address: string, port: number): Promise<Socket> {
        return new Promise((resolve, reject) => {
            const socket = netConnect({host: address, port});
            socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
                socket.destroy();
                reject(new Error('egress connect timed out'));
            });
            socket.once('connect', () => {
                socket.setTimeout(0);
                resolve(socket);
            });
            socket.once('error', (error) => { reject(error); });
        });
    }
}

class EgressAddressError extends Error {
    constructor(readonly reason: EgressDecision['reason']) {
        super(`egress address rejected: ${reason}`);
    }
}
