import {
    EvalFormationDrainResponseSchema,
    EvalFormationByJobResponseSchema,
    EvalFormationResponseSchema,
    EvalRunResponseSchema,
    EvalConversationReplayResponseSchema,
    EvalConversationAuthorsProvisionResponseSchema,
    EvalMemoryQueryResponseSchema,
    EvalTraceSchema,
    type CredentialSeed,
    type EvalFormationDrainResponse,
    type EvalFormationByJobResponse,
    type EvalFormationResponse,
    type EvalMemoryEntry,
    type EvalRunResponse,
    type EvalConversationReplayResponse,
    type EvalConversationAuthorsProvisionResponse,
    type EvalTrace,
} from './contracts';

export type SproutRunRequest = {
    agentName: string;
    prompt: string;
    observedAt?: string;
    provider: 'codex' | 'claude';
    runtimeMode: 'configured' | 'agent';
    credentialKind: CredentialSeed['credentialKind'];
    principal: {userId: string; teamId: string};
    sessionKey: string;
};

export type SproutReplayTurnRequest = {
    agentName: string;
    sourceType?: string;
    provider: 'codex' | 'claude';
    runtimeMode: 'configured';
    credentialKind: CredentialSeed['credentialKind'];
    principal: {userId: string; teamId?: string};
    sessionKey: string;
    sourceSessionId: string;
    turnId: string;
    completion: {
        mode: 'importedAssistant' | 'generateAssistant';
    };
    channel: {
        kind: 'dm';
        provider: 'slack';
        channelId: string;
    };
    sourceContinuationId?: string | null;
    messages: Array<{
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
            provider: 'slack';
            externalId: string;
        }>;
    }>;
};

export type SproutFormationDrainRequest = {
    teamId: string;
    passes: ReadonlyArray<'consolidation' | 'formation'>;
    now: string;
    timeoutMs?: number;
};

export class HttpSproutClient {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;
    private readonly authorization: string;

    constructor(
        baseUrl: string,
        timeoutMs: number,
        authorizationToken: string,
    ) {
        if (!/^[A-Za-z0-9_-]{43,128}$/u.test(authorizationToken)) {
            throw new Error('Sprout eval client requires a valid per-run control token');
        }
        this.baseUrl = baseUrl;
        this.timeoutMs = timeoutMs;
        this.authorization = `Bearer ${authorizationToken}`;
    }

    async seedCredentials(seed: CredentialSeed): Promise<void> {
        await this.postJson('/eval/credentials', seed);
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
        const response = await this.fetchWithTimeout(`/eval/trace/${runId}`, {method: 'GET'});
        return EvalTraceSchema.parse(await readJsonResponse(response));
    }

    async formation(sourceRunId: number): Promise<EvalFormationResponse> {
        const response = await this.fetchWithTimeout(
            `/eval/formation/${String(sourceRunId)}`,
            {method: 'GET'},
        );
        return EvalFormationResponseSchema.parse(await readJsonResponse(response));
    }

    async formationJob(jobId: string): Promise<EvalFormationByJobResponse> {
        const response = await this.fetchWithTimeout(formationJobPath(jobId), {method: 'GET'});
        return EvalFormationByJobResponseSchema.parse(await readJsonResponse(response));
    }

    async drainFormation(
        request: SproutFormationDrainRequest,
    ): Promise<EvalFormationDrainResponse> {
        return EvalFormationDrainResponseSchema.parse(
            await this.postJson('/eval/formation/drain', request),
        );
    }

    async memoryEntries(request: {
        principal: {userId: string; teamId: string};
        agentName: string;
    }): Promise<EvalMemoryEntry[]> {
        const response = EvalMemoryQueryResponseSchema.parse(await this.postJson(
            '/eval/memory/query',
            {...request, limit: 200, complete: true},
        ));
        if (response.truncated) {
            throw new Error('Eval memory snapshot reached its configured result ceiling');
        }
        return response.entries;
    }

    async tokenMetrics(): Promise<{
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        incompleteReports: number;
    }> {
        const response = await this.fetchWithTimeout('/metrics', {method: 'GET'});
        const exposition = await response.text();
        const totals = {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            incompleteReports: 0,
        };
        const pattern = /^memory_formation_tokens_total\{([^}]*)\}\s+([0-9.eE+-]+)$/gmu;
        for (const match of exposition.matchAll(pattern)) {
            const type = /(?:^|,)type="(input|cached_input|output)"(?:,|$)/u.exec(match[1] ?? '')?.[1];
            const value = Number(match[2]);
            if (type === undefined) continue;
            if (!Number.isFinite(value) || value < 0) continue;
            if (type === 'input') totals.inputTokens += value;
            else if (type === 'cached_input') totals.cachedInputTokens += value;
            else totals.outputTokens += value;
        }
        const incompletePattern = /^memory_formation_token_usage_incomplete_total\{[^}]*\}\s+([0-9.eE+-]+)$/gmu;
        for (const match of exposition.matchAll(incompletePattern)) {
            const value = Number(match[1]);
            if (Number.isFinite(value) && value >= 0) totals.incompleteReports += value;
        }
        return totals;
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
        return readJsonResponse(response);
    }

    private async fetchWithTimeout(pathname: string, init: RequestInit): Promise<Response> {
        const signal = AbortSignal.timeout(this.timeoutMs);
        const headers = new Headers(init.headers);
        headers.set('authorization', this.authorization);
        const response = await fetch(new URL(pathname, this.baseUrl), {...init, headers, signal});
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 4_000);
            throw new Error(`${init.method ?? 'GET'} ${pathname} returned ${response.status}: ${detail}`);
        }
        return response;
    }
}

export type SproutClient = Pick<
    HttpSproutClient,
    | 'seedCredentials'
    | 'run'
    | 'replayTurn'
    | 'provisionConversationAuthors'
    | 'trace'
    | 'formationJob'
    | 'drainFormation'
    | 'memoryEntries'
    | 'tokenMetrics'
>;

function formationJobPath(jobId: string): string {
    return `/eval/formation/job/${encodeURIComponent(jobId)}`;
}

async function readJsonResponse(response: Response): Promise<unknown> {
    const text = await response.text();
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw new Error(`Sprout returned non-JSON response: ${text.slice(0, 1_000)}`);
    }
}
