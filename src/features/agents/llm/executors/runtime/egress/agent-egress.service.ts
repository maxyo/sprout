import {Logger} from '@nestjs/common';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {WorkerRuntimeConfig} from '../../../../../../shared/contracts/app.types';
import {
    CONTAINER_EGRESS_DIR,
    CONTAINER_EGRESS_PROXY_PORT,
    CONTAINER_EGRESS_SOCKET_PATH,
    CONTAINER_WORKER_GID,
    CONTAINER_WORKER_UID,
    EGRESS_SUBDIR,
    MCP_BRIDGE_TRAVERSABLE_DIR_MODE,
} from '../constants';
import {
    assertUnixSocketPathWithinLimit,
    chmodSafe,
    safeRemovePath,
    setBridgePermissions,
} from '../helpers';
import {
    ISOLATED_EGRESS_NETWORK_ARGS,
    OPEN_EGRESS_NETWORK_ARGS,
    type AgentEgressBackend,
    type AgentEgressGrant,
    type AgentEgressRequest,
} from './egress-backend';
import {EgressGateway, type EgressDecision} from './egress-gateway';
import {grantAllows, type AgentEgressRegistry} from './agent-egress.registry';
import {normalizeEgressRules, type EgressRule} from './egress-policy.schema';
import {
    resolveInfrastructureEgressEndpoints,
    resolveProviderEgressEndpoints,
} from './provider-endpoints';

const PROXY_URL = `http://127.0.0.1:${CONTAINER_EGRESS_PROXY_PORT}`;

// A restricted container never reaches anything directly, so the only meaningful bypass entry
// is its own loopback — where the forwarder listens.
const RESTRICTED_NO_PROXY = 'localhost,127.0.0.1';

const EGRESS_SOCKET_FILE = 'egress.sock';

export class AgentEgressService implements AgentEgressBackend {
    private readonly logger = new Logger(AgentEgressService.name);

    constructor(
        private readonly runtime: WorkerRuntimeConfig,
        private readonly registry?: AgentEgressRegistry,
    ) {}

    async provision(request: AgentEgressRequest): Promise<AgentEgressGrant> {
        if (request.network.mode === 'open') return this.openGrant();
        if (request.network.mode === 'none') return this.isolatedGrant();
        return await this.restrictedGrant(request, request.network);
    }

    // Today's behaviour, byte-identical: a bridge NIC plus whatever proxy the operator configured.
    private openGrant(): AgentEgressGrant {
        const env: Record<string, string> = {};
        if (this.runtime.proxyUrl) {
            env.HTTPS_PROXY = this.runtime.proxyUrl;
            env.HTTP_PROXY = this.runtime.proxyUrl;
        }
        return {
            mode: 'open',
            networkArgs: OPEN_EGRESS_NETWORK_ARGS,
            mountArgs: [],
            env,
            allowList: [],
            expand: () => { /* an open grant has nothing to widen */ },
            release: () => Promise.resolve(),
        };
    }

    private isolatedGrant(): AgentEgressGrant {
        return {
            mode: 'none',
            networkArgs: ISOLATED_EGRESS_NETWORK_ARGS,
            mountArgs: [],
            env: {},
            allowList: [],
            expand: () => { /* an open grant has nothing to widen */ },
            release: () => Promise.resolve(),
        };
    }

    private async restrictedGrant(
        request: AgentEgressRequest,
        network: Extract<AgentEgressRequest['network'], {mode: 'restricted'}>,
    ): Promise<AgentEgressGrant> {
        const rules = this.assembleAllowList(request, network);
        const hostDir = this.createRunDir();
        const socketPath = path.join(hostDir, EGRESS_SOCKET_FILE);
        const gateway = new EgressGateway({
            runId: request.runId,
            socketPath,
            rules,
            upstreamProxyUrl: this.runtime.proxyUrl || null,
            maxConnections: this.runtime.egressMaxConnections,
            onDecision: (decision) => { this.onDecision(decision, request.onDecision); },
        });
        try {
            await gateway.listen();
            setBridgePermissions(hostDir, socketPath, {
                uid: CONTAINER_WORKER_UID,
                gid: CONTAINER_WORKER_GID,
            }, {runDirOwner: 'app'});
        } catch (error) {
            await gateway.close();
            safeRemovePath(hostDir, true);
            throw error;
        }
        this.registry?.register({
            runId: request.runId,
            policy: network,
            expand: (extra) => { gateway.expand(extra); },
            allows: grantAllows(() => gateway.allowList),
        });
        let released = false;
        return {
            mode: 'restricted',
            // No NIC at all: the kernel, not a firewall rule, is what makes egress impossible.
            networkArgs: ISOLATED_EGRESS_NETWORK_ARGS,
            mountArgs: ['-v', `${hostDir}:${CONTAINER_EGRESS_DIR}`],
            env: {
                HTTPS_PROXY: PROXY_URL,
                HTTP_PROXY: PROXY_URL,
                https_proxy: PROXY_URL,
                http_proxy: PROXY_URL,
                NO_PROXY: RESTRICTED_NO_PROXY,
                no_proxy: RESTRICTED_NO_PROXY,
                SPROUT_EGRESS_SOCKET: CONTAINER_EGRESS_SOCKET_PATH,
                SPROUT_EGRESS_PORT: String(CONTAINER_EGRESS_PROXY_PORT),
            },
            get allowList() {
                return gateway.allowList;
            },
            expand: (extra) => { gateway.expand(extra); },
            release: async () => {
                if (released) return;
                released = true;
                this.registry?.unregister(request.runId);
                await gateway.close();
                safeRemovePath(hostDir, true);
            },
        };
    }

    private assembleAllowList(
        request: AgentEgressRequest,
        network: Extract<AgentEgressRequest['network'], {mode: 'restricted'}>,
    ): EgressRule[] {
        const rules: EgressRule[] = [...network.allow];
        if (network.providerEndpoints) {
            rules.push(...resolveProviderEgressEndpoints(request.provider, {
                codexApiBaseUrl: this.runtime.codexApiBaseUrl,
                overrides: this.runtime.egressProviderEndpoints,
            }));
        }
        if (network.infrastructureEndpoints) {
            rules.push(...resolveInfrastructureEgressEndpoints(this.runtime));
        }
        return normalizeEgressRules(rules);
    }

    // The directory is named by a short random token and never by the run id: `sun_path` caps a
    // unix socket path at 108 bytes, and run ids are long enough (`workflow:<name>:<uuid>`) to
    // blow that budget on a realistic sessions directory. Same reasoning as the MCP bridge.
    private createRunDir(): string {
        const root = path.resolve(this.runtime.sessionsDir, EGRESS_SUBDIR);
        mkdirSync(root, {recursive: true, mode: MCP_BRIDGE_TRAVERSABLE_DIR_MODE});
        chmodSafe(root, MCP_BRIDGE_TRAVERSABLE_DIR_MODE);
        const hostDir = path.join(root, randomUUID().replace(/-/g, '').slice(0, 16));
        const socketPath = path.join(hostDir, EGRESS_SOCKET_FILE);
        assertUnixSocketPathWithinLimit(socketPath, 'Restricted egress gateway');
        mkdirSync(hostDir, {recursive: true, mode: MCP_BRIDGE_TRAVERSABLE_DIR_MODE});
        chmodSafe(hostDir, MCP_BRIDGE_TRAVERSABLE_DIR_MODE);
        return hostDir;
    }

    private onDecision(decision: EgressDecision, forward?: (decision: EgressDecision) => void): void {
        if (!decision.allowed) {
            this.logger.warn(
                `egress denied run=${decision.runId} host=${decision.host}:${decision.port} reason=${decision.reason}`,
            );
        }
        forward?.(decision);
    }
}
