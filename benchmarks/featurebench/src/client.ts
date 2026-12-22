import {z} from 'zod';
import {request} from 'undici';
import {
    AgentRunTraceSchema,
    type BenchmarkConfig,
    type StageAgentRun,
    type StageRecord,
    type TokenUsage,
} from './contracts';
import type {CredentialSeed} from './credentials';

const RuntimeMetadataSchema = z.object({
    durationMs: z.number().int().nonnegative().nullable(),
}).passthrough();

const AgentRunSchema = z.object({
    runId: z.number().int().positive(),
    agent: z.string().min(1),
    workflowNodeId: z.string().nullable(),
    requestedRuntimeMode: z.enum(['direct', 'agent']),
    actualRuntimeMode: z.enum(['direct', 'agent']).nullable(),
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    cachedInputStatus: z.enum(['unavailable', 'unsupported', 'zero', 'actual']).nullable(),
    cachedInputSource: z.string().nullable(),
    promptMetadata: z.unknown().nullable(),
}).passthrough();

const WorkflowResponseSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('launch_error'),
        workflowName: z.string(),
        error: z.object({code: z.string(), message: z.string()}).passthrough(),
        agentRuns: z.array(AgentRunSchema),
        agentRunsTruncated: z.boolean(),
    }).passthrough(),
    z.object({
        kind: z.literal('terminal'),
        workflowName: z.string(),
        workflowConfigId: z.string().min(1),
        catalogSnapshotId: z.string().min(1),
        catalogSnapshotHash: z.string().min(1),
        workflowGraphHash: z.string().min(1),
        envelope: z.object({
            runId: z.uuid(),
            status: z.enum(['completed', 'failed', 'cancelled', 'recovery_required']),
            output: z.unknown(),
            error: z.object({message: z.string()}).passthrough().nullable(),
            runtimeMetadata: RuntimeMetadataSchema,
        }).passthrough(),
        agentRuns: z.array(AgentRunSchema),
        agentRunsTruncated: z.boolean(),
    }).passthrough(),
]);

const GitLabResponseSchema = z.object({
    baseUrl: z.url(),
    projectPath: z.string().min(1),
    mergeRequestIid: z.number().int().positive().nullable(),
    baseSha: z.string().min(1),
    headSha: z.string().min(1),
    connectionRef: z.string().min(1),
}).strict();
export type GitLabStub = z.infer<typeof GitLabResponseSchema>;

export class FeatureBenchSproutClient {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;
    private readonly credential: BenchmarkConfig['sprout'];

    constructor(
        baseUrl: string,
        timeoutMs: number,
        credential: BenchmarkConfig['sprout'],
    ) {
        this.baseUrl = baseUrl;
        this.timeoutMs = timeoutMs;
        this.credential = credential;
    }

    async seedCredentials(seed: CredentialSeed): Promise<void> {
        await this.post('/eval/credentials', seed);
    }

    async provisionGitLab(input: {
        fixture: string;
        patch?: string;
        userId: string;
        scenario: Record<string, unknown>;
    }): Promise<GitLabStub> {
        return GitLabResponseSchema.parse(await this.post('/eval/gitlab-stub', input));
    }

    async releaseGitLab(userId: string): Promise<void> {
        await this.post('/eval/gitlab-stub/release', {userId});
    }

    async workflow(input: {
        userId: string;
        workflowName: string;
        inputs: Record<string, unknown>;
    }): Promise<StageRecord> {
        const response = WorkflowResponseSchema.parse(await this.post('/eval/workflow', {
            userId: input.userId,
            workflowName: input.workflowName,
            inputs: input.inputs,
            ...this.credential,
            approvals: {default: 'approve'},
        }));
        const tokens = sumTokens(response.agentRuns);
        const agentRuns = await this.attachTraces(response.agentRuns);
        if (response.kind === 'launch_error') {
            return {
                workflow: input.workflowName,
                status: 'launch_error',
                output: null,
                error: `${response.error.code}: ${response.error.message}`,
                durationMs: null,
                tokens,
                workflowRunId: null,
                workflowConfigId: null,
                catalogSnapshotId: null,
                catalogSnapshotHash: null,
                workflowGraphHash: null,
                agentRuns,
                agentRunsTruncated: response.agentRunsTruncated,
            };
        }
        const identity = {
            workflowRunId: response.envelope.runId,
            workflowConfigId: response.workflowConfigId,
            catalogSnapshotId: response.catalogSnapshotId,
            catalogSnapshotHash: response.catalogSnapshotHash,
            workflowGraphHash: response.workflowGraphHash,
            agentRuns,
            agentRunsTruncated: response.agentRunsTruncated,
        };
        if (response.envelope.status !== 'completed') {
            return {
                workflow: input.workflowName,
                status: 'failed',
                output: null,
                error: response.envelope.error?.message ?? response.envelope.status,
                durationMs: response.envelope.runtimeMetadata.durationMs,
                tokens,
                ...identity,
            };
        }
        return {
            workflow: input.workflowName,
            status: 'completed',
            output: response.envelope.output,
            error: null,
            durationMs: response.envelope.runtimeMetadata.durationMs,
            tokens,
            ...identity,
        };
    }

    private async attachTraces(
        runs: Array<z.infer<typeof AgentRunSchema>>,
    ): Promise<StageAgentRun[]> {
        return Promise.all(runs.map(async (run) => {
            try {
                const trace = AgentRunTraceSchema.parse(await this.get(`/eval/trace/${run.runId}`));
                return {...run, trace, traceError: null};
            } catch (error) {
                return {...run, trace: null, traceError: errorDetail(error)};
            }
        }));
    }

    private async post(pathname: string, body: unknown): Promise<unknown> {
        return this.requestJson('POST', pathname, body);
    }

    private async get(pathname: string): Promise<unknown> {
        return this.requestJson('GET', pathname);
    }

    private async requestJson(
        method: 'GET' | 'POST',
        pathname: string,
        body?: unknown,
    ): Promise<unknown> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        timer.unref();
        let statusCode: number;
        let text: string;
        try {
            const response = await request(new URL(pathname, this.baseUrl), {
                method,
                headers: {
                    'content-type': 'application/json',
                    'x-eval-request-timeout-ms': String(this.timeoutMs),
                },
                ...(method === 'POST' ? {body: JSON.stringify(body)} : {}),
                bodyTimeout: this.timeoutMs,
                headersTimeout: this.timeoutMs,
                signal: controller.signal,
            });
            statusCode = response.statusCode;
            text = await response.body.text();
        } catch (error) {
            throw new Error(`${method} ${pathname} failed: ${errorDetail(error)}`, {cause: error});
        } finally {
            clearTimeout(timer);
        }
        if (statusCode < 200 || statusCode >= 300) {
            throw new Error(`${method} ${pathname} returned ${statusCode}: ${text.slice(0, 4_000)}`);
        }
        try {
            return JSON.parse(text) as unknown;
        } catch {
            throw new Error(`${method} ${pathname} returned invalid JSON`);
        }
    }
}

function errorDetail(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const cause = error.cause;
    if (cause instanceof Error && cause.message !== error.message) {
        return `${error.message}; cause=${cause.message}`;
    }
    return error.message;
}

function sumTokens(runs: z.infer<typeof AgentRunSchema>[]): TokenUsage {
    return runs.reduce<TokenUsage>((sum, run) => ({
        inputTokens: sum.inputTokens + (run.inputTokens ?? 0),
        cachedInputTokens: sum.cachedInputTokens + (run.cachedInputTokens ?? 0),
        outputTokens: sum.outputTokens + (run.outputTokens ?? 0),
    }), {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0});
}
