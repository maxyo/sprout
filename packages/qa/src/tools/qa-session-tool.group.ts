import {Injectable} from '@nestjs/common';
import {
    Tool,
    type SproutToolContext,
} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {
    QaCollectJournalInputSchema,
    QaRunJournalSchema,
    type QaRecordedCall,
} from '../contracts/journal';
import {
    ManualTestInputSchema,
    QaTestCharterSchema,
    type QaCheck,
} from '../contracts/session';
import {HttpTargetService} from '../integrations/http-target.service';
import {OpenApiCatalogService} from '../integrations/openapi-catalog.service';

const TRACE_CAPABILITY = 'trace.toolCalls';

const PROBE_TOOL = 'openapi_probe';
const REQUEST_TOOL = 'openapi_request';
const HTTP_TOOLS: ReadonlySet<string> = new Set([PROBE_TOOL, REQUEST_TOOL]);

const TraceToolCallsOutputSchema = z.object({
    entries: z.array(z.object({
        sequence: z.number().int(),
        agentName: z.string(),
        toolName: z.string(),
        status: z.string(),
        durationMs: z.number().int().nullable(),
        params: z.unknown(),
        parsedParams: z.boolean(),
        response: z.unknown(),
        parsedResponse: z.boolean(),
    })),
    totalCount: z.number().int(),
    truncated: z.boolean(),
    settled: z.boolean(),
});

const TraceAgentActionsOutputSchema = z.object({
    entries: z.array(z.object({
        toolKind: z.string().nullable(),
        toolName: z.string().nullable(),
        kind: z.string(),
        isError: z.boolean().nullable(),
    })),
    truncated: z.boolean(),
});

/** The subset of a recorded tool argument object this package reads back. */
const RecordedParamsSchema = z.object({
    intent: z.string().default(''),
}).loose();

const RecordedResultSchema = z.object({
    operationKey: z.string(),
    operationId: z.string().nullable(),
    contractDigest: z.string(),
    requestDigest: z.string(),
    outcome: z.string(),
    request: z.object({
        method: z.string(),
        url: z.string(),
        query: z.record(z.string(), z.array(z.string())),
        headers: z.record(z.string(), z.string()),
        body: z.string(),
        intent: z.string(),
        authHeaderName: z.string().max(64).nullable(),
        authScheme: z.literal('bearer'),
    }).loose(),
    response: z.object({
        status: z.number().int(),
        bodySnippet: z.string(),
        bodyBytes: z.number().int(),
    }).nullable(),
});

@Injectable()
export class QaSessionService {
    constructor(
        private readonly http: HttpTargetService,
        private readonly openapi: OpenApiCatalogService,
    ) {}

    /**
     * Turns the caller's task, plan and granted access into the charter the
     * tester works from. Every check is traceable to something the caller
     * stated — an acceptance criterion, a plan step, or an explicit focus — so
     * the tester is never asked to settle something nobody asked for.
     */
    @Tool({
        name: 'qa_plan_session',
        description: 'Build a bounded manual-test charter from a task, plan and the integrations granted to the run.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        integrationIds: ['http-target'],
        input: ManualTestInputSchema,
        output: QaTestCharterSchema,
    })
    async planSession(
        rawInput: unknown,
        context: SproutToolContext,
    ): Promise<z.infer<typeof QaTestCharterSchema>> {
        const input = ManualTestInputSchema.parse(rawInput);
        const target = input.integrations.find(({provider}) => provider === 'http-target');
        if (target === undefined) {
            throw new TypeError('qa_plan_session requires an http-target integration.');
        }
        const task = input.task as {
            title?: unknown;
            acceptanceCriteria?: readonly {id?: unknown; description?: unknown}[];
        };
        const plan = input.plan as {steps?: readonly {id?: unknown; title?: unknown}[]} | null;
        const code = input.integrations.find(({provider}) => provider === 'gitlab');
        const {config} = this.http.resolveInvocation(context);
        const catalog = await this.openapi.load(config, context.host);

        const checks: QaCheck[] = [
            ...(task.acceptanceCriteria ?? []).map((criterion, index) => ({
                id: typeof criterion.id === 'string' ? criterion.id : `criterion-${index}`,
                statement: textOrEmpty(criterion.description).slice(0, 2_000),
                source: 'acceptance_criterion' as const,
            })),
            ...(plan?.steps ?? []).map((step, index) => ({
                id: typeof step.id === 'string' ? step.id : `step-${index}`,
                statement: `Behaviour introduced by plan step: ${textOrEmpty(step.title)}`
                    .slice(0, 2_000),
                source: 'plan_step' as const,
            })),
            ...input.focus.map((statement, index) => ({
                id: `focus-${index}`,
                statement,
                source: 'caller_focus' as const,
            })),
        ].filter(({statement}) => statement.trim().length > 0).slice(0, 64);

        return QaTestCharterSchema.parse({
            task: input.task,
            plan: input.plan,
            targetLabel: target.purpose.slice(0, 128) || 'system under test',
            swaggerUrl: config.swaggerUrl,
            targetUrl: config.targetUrl,
            contractDigest: catalog.digest,
            operationCount: catalog.operations.length,
            checks,
            // The workspace exists whenever a code integration was granted; the
            // tester is told so it does not go looking for files that are absent.
            workspacePopulated: code !== undefined,
            limits: input.limits,
            access: input.integrations,
            code: {
                repository: code?.repository ?? '',
                baseRef: code === undefined || code.baseRef === '' ? null : code.baseRef,
                // A read-only checkout still needs a branch name for the
                // checkout spec; nothing is ever pushed to it.
                branchName: 'sprout/manual-test-read',
            },
        });
    }

    /**
     * Reads back what the run's agents actually did.
     *
     * The run is supplied by the engine to the host capability, not by this
     * function and not by the model, so this cannot be pointed at another run.
     * Everything it reports is what the platform recorded — the tester's own
     * account is compared against it, never substituted for it.
     */
    @Tool({
        name: 'qa_collect_journal',
        description: 'Read the current manual-test run journal and reconcile its recorded HTTP calls with the tester claim.',
        // Not idempotent: the journal keeps growing while the run is alive, so
        // two calls legitimately differ.
        effect: 'read',
        idempotent: false,
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: ['manual-test']},
        input: QaCollectJournalInputSchema,
        output: QaRunJournalSchema,
    })
    async collectJournal(
        rawInput: unknown,
        context: SproutToolContext,
    ): Promise<z.infer<typeof QaRunJournalSchema>> {
        if (context.origin.kind !== 'workflow') {
            throw new TypeError('qa_collect_journal is available only inside a workflow run.');
        }
        const input = QaCollectJournalInputSchema.parse(rawInput);
        const toolCalls = TraceToolCallsOutputSchema.parse(
            await context.host.invoke({
                capability: TRACE_CAPABILITY,
                operation: 'listToolCalls',
                input: {limit: input.limit, settleMs: input.settleMs},
            }),
        );
        const agentActions = TraceAgentActionsOutputSchema.parse(
            await context.host.invoke({
                capability: TRACE_CAPABILITY,
                operation: 'listAgentActions',
                input: {limit: 1_000, settleMs: 0},
            }),
        );

        const httpCalls: QaRecordedCall[] = [];
        const otherToolCalls: {
            sequence: number;
            agentName: string;
            toolName: string;
            status: string;
        }[] = [];
        let unparseableRecords = 0;

        for (const entry of toolCalls.entries) {
            if (!HTTP_TOOLS.has(entry.toolName)) {
                otherToolCalls.push({
                    sequence: entry.sequence,
                    agentName: entry.agentName,
                    toolName: entry.toolName,
                    status: entry.status,
                });
                continue;
            }
            const params = entry.parsedParams
                ? RecordedParamsSchema.safeParse(entry.params)
                : null;
            const result = entry.parsedResponse
                ? RecordedResultSchema.safeParse(entry.response)
                : null;
            // Either half being unreadable makes the call unciteable: without
            // the arguments it cannot be reproduced, and without the result it
            // has no digest a finding could reference.
            const unparseable = params === null
                || !params.success
                || result === null
                || !result.success;
            if (unparseable) unparseableRecords += 1;
            const request = result?.success === true
                ? result.data.request
                : params?.success === true
                    ? {
                        method: '',
                        url: '',
                        query: {},
                        headers: {},
                        body: '',
                        intent: params.data.intent,
                    }
                    : null;
            const response = result?.success === true ? result.data : null;
            httpCalls.push({
                sequence: entry.sequence,
                // Taken from the recorded result, because that is the value the
                // tester saw and therefore the only one it can cite. Recomputing
                // it from the recorded arguments would not match: the arguments
                // are journalled as the model supplied them, before the schema
                // fills in its defaults.
                requestDigest: response?.requestDigest ?? '',
                operationKey: response?.operationKey ?? '',
                operationId: response?.operationId ?? null,
                contractDigest: response?.contractDigest ?? null,
                agentName: entry.agentName,
                toolName: entry.toolName,
                stateChanging: entry.toolName === REQUEST_TOOL,
                method: request?.method ?? '',
                url: request?.url ?? '',
                query: request?.query ?? {},
                headers: request?.headers ?? {},
                body: request?.body ?? '',
                intent: request?.intent ?? '',
                authHeaderName: response?.request.authHeaderName ?? null,
                authScheme: response?.request.authScheme,
                status: entry.status,
                responseStatus: response?.response?.status ?? null,
                responseBodySnippet: response?.response?.bodySnippet ?? '',
                responseBodyBytes: response?.response?.bodyBytes ?? null,
                outcome: response?.outcome ?? '',
                durationMs: entry.durationMs,
                unparseable,
            });
        }

        const containerTools = summarizeContainerTools(agentActions.entries);
        const recordedRequestCount = httpCalls.length;
        const notes: string[] = [];
        if (!toolCalls.settled) {
            notes.push('The tool-call journal was still growing when it was read; '
                + 'a request sent at the very end may be missing.');
        }
        if (toolCalls.truncated) {
            notes.push('The tool-call list was truncated by its own bound; '
                + 'not every recorded call is listed.');
        }
        if (unparseableRecords > 0) {
            notes.push(`${unparseableRecords} recorded request(s) could not be read back `
                + 'and are counted but not reproduced.');
        }
        if (recordedRequestCount !== input.claimedRequestCount) {
            notes.push(`The tester reported ${input.claimedRequestCount} request(s) while `
                + `${recordedRequestCount} were recorded.`);
        }

        return QaRunJournalSchema.parse({
            httpCalls,
            otherToolCalls,
            containerTools,
            integrity: {
                settled: toolCalls.settled,
                complete: toolCalls.settled
                    && !toolCalls.truncated
                    && recordedRequestCount === input.claimedRequestCount,
                recordedRequestCount,
                claimedRequestCount: input.claimedRequestCount,
                unparseableRecords,
                listTruncated: toolCalls.truncated || agentActions.truncated,
                notes: notes.slice(0, 20),
            },
        });
    }
}

function textOrEmpty(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function summarizeContainerTools(
    entries: readonly {
        toolKind: string | null;
        toolName: string | null;
        kind: string;
        isError: boolean | null;
    }[],
): {toolName: string; calls: number; errors: number}[] {
    const byName = new Map<string, {calls: number; errors: number}>();
    for (const entry of entries) {
        if (entry.kind !== 'tool_call_completed') continue;
        const toolName = entry.toolName ?? 'unknown';
        const current = byName.get(toolName) ?? {calls: 0, errors: 0};
        byName.set(toolName, {
            calls: current.calls + 1,
            errors: current.errors + (entry.isError === true ? 1 : 0),
        });
    }
    return [...byName.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .slice(0, 64)
        .map(([toolName, counts]) => ({toolName, ...counts}));
}
