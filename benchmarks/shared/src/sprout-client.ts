import {
    BenchChannelEventResponseSchema,
    BenchDrainResponseSchema,
    BenchFaultsResponseSchema,
    BenchSeedResponseSchema,
    BenchSnapshotResponseSchema,
    EvalConversationReplayResponseSchema,
    EvalConversationAuthorsProvisionResponseSchema,
    EvalFormationResponseSchema,
    EvalFormationDrainResponseSchema,
    EvalMemoryQueryResponseSchema,
    EvalRunResponseSchema,
    EvalTraceSchema,
    type BenchChannelEventResponse,
    type BenchDrainResponse,
    type BenchFaultsResponse,
    type BenchPrincipal,
    type BenchSeedResponse,
    type BenchSnapshotResponse,
    type EvalConversationReplayResponse,
    type EvalConversationAuthorsProvisionResponse,
    type EvalFormationResponse,
    type EvalFormationDrainResponse,
    type EvalMemoryQueryResponse,
    type EvalRunResponse,
    type EvalTrace,
} from './sprout-contracts';
import type {CredentialSeed} from './credentials';

export type SproutRunRequest = {
    agentName: string;
    prompt: string;
    observedAt?: string;
    provider: 'codex';
    runtimeMode: 'configured' | 'agent';
    credentialKind: 'openai_api_key';
    principal: BenchPrincipal;
    sessionKey: string;
    sourceContinuationId?: string;
};

export type SproutReplayTurnRequest = {
    agentName: string;
    sourceType?: string;
    provider: 'codex';
    runtimeMode: 'configured';
    credentialKind: 'openai_api_key';
    principal: {userId: string; teamId?: string};
    sessionKey: string;
    sourceSessionId: string;
    turnId: string;
    completion: Readonly<{
        mode: 'importedAssistant' | 'generateAssistant';
    }>;
    sourceContinuationId?: string | null;
    priorMessages?: ReadonlyArray<{
        messageId: string;
        role: 'user' | 'assistant';
        authorUserId?: string;
        content: string;
        observedAt: string;
        sessionNumber: number;
        messageNumber: number;
    }>;
    messages: ReadonlyArray<{
        messageId: string;
        role: 'user' | 'assistant';
        authorUserId?: string;
        content: string;
        observedAt: string;
        sessionNumber: number;
        messageNumber: number;
    }>;
};

export type SproutConversationAuthorsProvisionRequest = {
    authors: ReadonlyArray<{
        userId: string;
        teamId: string;
        displayName: string | null;
        timezone: string | null;
        admin: boolean;
        identities: ReadonlyArray<{
            provider: 'slack' | 'telegram' | 'jira' | 'webhook' | 'internal';
            externalId: string;
        }>;
    }>;
};

export type BenchSeedRequest = {
    principal: BenchPrincipal;
    agentName?: string;
    batch: {
        id: string;
        nodes: readonly unknown[];
        relations: readonly unknown[];
        tombstones: readonly unknown[];
    };
};

export type BenchSnapshotRequest = {
    principal: BenchPrincipal;
    entities?: readonly string[];
    recordedAsOf?: string;
};

export type BenchDrainRequest = {
    passes: ReadonlyArray<'admission' | 'consolidation' | 'formation' | 'retention'>;
    now?: string;
    sourceRunId?: number;
    timeoutMs?: number;
};

export type EvalFormationDrainRequest = {
    teamId: string;
    passes: ReadonlyArray<'consolidation' | 'formation'>;
    now: string;
    timeoutMs?: number;
};

export type BenchFaultsRequest = {
    embedding?: {
        mode: 'healthy' | 'fail' | 'timeout';
        failuresRemaining?: number | null;
        latencyMs?: number;
    };
    memoryDatabase?: {mode: 'healthy' | 'unavailable'};
};

export type BenchChannelEventRequest = {
    principal: BenchPrincipal;
    agentName: string;
    sessionKey: string;
    sourceSessionId: string;
    turnId: string;
    sessionNumber: number;
    sourceContinuationId?: string;
    channel: {
        kind: 'dm' | 'channel' | 'thread';
        provider: 'slack' | 'telegram' | 'jira' | 'webhook';
        channelId: string;
        threadId?: string;
    };
    priorMessages?: ReadonlyArray<{
        id: string;
        role: 'user' | 'assistant';
        authorUserId?: string;
        content: string;
        observedAt: string;
        messageNumber: number;
    }>;
    messages: ReadonlyArray<{
        id: string;
        role: 'user' | 'assistant';
        authorUserId?: string;
        content: string;
        observedAt: string;
        messageNumber: number;
    }>;
};

export type MemoryQueryRequest = {
    principal: BenchPrincipal;
    agentName: string;
    entities?: readonly string[];
    limit?: number;
    complete?: boolean;
};

export class SproutHttpClient {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;

    constructor(options: {baseUrl: string; timeoutMs: number}) {
        this.baseUrl = options.baseUrl;
        this.timeoutMs = options.timeoutMs;
    }

    async seedCredentials(seed: CredentialSeed): Promise<void> {
        await this.postJson('/eval/credentials', {
            provider: 'codex',
            runtimeMode: 'configured',
            credentialKind: 'openai_api_key',
            accessToken: seed.accessToken,
        });
    }

    async run(request: SproutRunRequest): Promise<EvalRunResponse> {
        return EvalRunResponseSchema.parse(await this.postJson('/eval/run', request));
    }

    async replayTurn(request: SproutReplayTurnRequest): Promise<EvalConversationReplayResponse> {
        return EvalConversationReplayResponseSchema.parse(
            await this.postJson('/eval/conversation/replay', request),
        );
    }

    async provisionConversationAuthors(
        request: SproutConversationAuthorsProvisionRequest,
    ): Promise<EvalConversationAuthorsProvisionResponse> {
        return EvalConversationAuthorsProvisionResponseSchema.parse(
            await this.postJson('/eval/conversation/authors', request),
        );
    }

    async trace(runId: number): Promise<EvalTrace> {
        return EvalTraceSchema.parse(await this.getJson(`/eval/trace/${String(runId)}`));
    }

    async formation(sourceRunId: number): Promise<EvalFormationResponse> {
        return EvalFormationResponseSchema.parse(
            await this.getJson(`/eval/formation/${String(sourceRunId)}`),
        );
    }

    async drainFormation(
        request: EvalFormationDrainRequest,
    ): Promise<EvalFormationDrainResponse> {
        return EvalFormationDrainResponseSchema.parse(
            await this.postJson('/eval/formation/drain', request),
        );
    }

    async memoryQuery(request: MemoryQueryRequest): Promise<EvalMemoryQueryResponse> {
        return EvalMemoryQueryResponseSchema.parse(
            await this.postJson('/eval/memory/query', request),
        );
    }

    async metrics(): Promise<string> {
        const response = await this.fetchWithTimeout('/metrics', {method: 'GET'});
        return response.text();
    }

    async benchSeed(request: BenchSeedRequest): Promise<BenchSeedResponse> {
        return BenchSeedResponseSchema.parse(await this.postJson('/bench/memory/seed', request));
    }

    async benchSnapshot(request: BenchSnapshotRequest): Promise<BenchSnapshotResponse> {
        const query = new URLSearchParams({
            userId: request.principal.userId,
            teamId: request.principal.teamId,
        });
        if (request.entities !== undefined && request.entities.length > 0) {
            query.set('entities', request.entities.join(','));
        }
        if (request.recordedAsOf !== undefined) query.set('recordedAsOf', request.recordedAsOf);
        return BenchSnapshotResponseSchema.parse(
            await this.getJson(`/bench/memory/snapshot?${query.toString()}`),
        );
    }

    async benchDrain(request: BenchDrainRequest): Promise<BenchDrainResponse> {
        return BenchDrainResponseSchema.parse(
            await this.postJson('/bench/formation/drain', request),
        );
    }

    async benchFaults(request: BenchFaultsRequest): Promise<BenchFaultsResponse> {
        return BenchFaultsResponseSchema.parse(await this.postJson('/bench/faults', request));
    }

    async benchChannelEvent(
        request: BenchChannelEventRequest,
    ): Promise<BenchChannelEventResponse> {
        return BenchChannelEventResponseSchema.parse(
            await this.postJson('/bench/channel/event', request),
        );
    }

    private async postJson(pathname: string, body: unknown): Promise<unknown> {
        const response = await this.fetchWithTimeout(pathname, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-eval-request-timeout-ms': String(this.timeoutMs),
            },
            body: JSON.stringify(body),
        });
        return readJsonResponse(response, 'POST', pathname);
    }

    private async getJson(pathname: string): Promise<unknown> {
        const response = await this.fetchWithTimeout(pathname, {method: 'GET'});
        return readJsonResponse(response, 'GET', pathname);
    }

    private async fetchWithTimeout(pathname: string, init: RequestInit): Promise<Response> {
        const response = await fetch(new URL(pathname, this.baseUrl), {
            ...init,
            signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 4_000);
            throw new Error(
                `${init.method ?? 'GET'} ${pathname} returned ${String(response.status)}: ${detail}`,
            );
        }
        return response;
    }
}

async function readJsonResponse(
    response: Response,
    method: string,
    pathname: string,
): Promise<unknown> {
    const text = await response.text();
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw new Error(
            `${method} ${pathname} returned non-JSON response: ${text.slice(0, 1_000)}`,
        );
    }
}
