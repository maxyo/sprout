import {Injectable, Logger} from '@nestjs/common';
import type {McpToolContext} from '../../mcp/contracts/mcp-tool.types';
import type {MemoryCandidate} from '../memory-candidate';
import {isMemoryContentSafe} from '../memory-privacy';
import type {MemoryEntryIntent, MemorySaveResult} from '../memory.contracts';
import {MemoryService} from '../memory.service';
import {MemoryProjectionMetricsService} from './memory-projection.metrics';
import type {MemoryProjectionListener} from './memory-projection.contracts';

/**
 * The single door every projected entry goes through.
 *
 * It exists so that three invariants are enforced in one place instead of four
 * listeners each getting them right:
 *
 * - **`sourceKind` is always `projection`.** The engine stamps it in the
 *   dedicated projection write path and refuses to take it from the request.
 *   A listener cannot mint `agent_explicit` provenance because a listener never
 *   chooses the source kind.
 * - **A failed projection never fails what triggered it.** Everything is caught,
 *   logged once at warn, and counted. A run that finished must not be reported
 *   as failed because the graph was busy.
 * - **The write lands in an authoritative team graph.** A run without a team is skipped here
 *   rather than turned into an access-denied error in the log.
 *
 * `rememberForProjection` is used rather than `remember` because these callers
 * have no agent: `policyFor` would resolve the missing-policy default and deny
 * everything. It is used rather than `rememberForFormation` because that path
 * stamps `formation_auto`, which is the curator's provenance and carries the
 * curator's rules — an event tap is not an inference and must not claim to be.
 */
@Injectable()
export class MemoryProjectionWriterService {
    private readonly logger = new Logger(MemoryProjectionWriterService.name);

    constructor(
        private readonly memory: MemoryService,
        private readonly metrics: MemoryProjectionMetricsService,
    ) {}

    /**
     * Whether a projection derived from this run can be owned by anyone.
     *
     * Checked before the work of building candidates, so a run that cannot be
     * written is cheap rather than merely harmless.
     */
    static canWrite(source: MemoryProjectionSource): boolean {
        return source.teamId !== null && source.teamId.length > 0;
    }

    /**
     * Runs one projection so that nothing it does can reach the emitter.
     *
     * `write` already swallows a failed write; this covers everything around it
     * — reading a source row, building a candidate, a contract that changed
     * shape — so a listener body never needs its own try/catch and can never be
     * written without one.
     */
    async guard(
        listener: MemoryProjectionListener,
        runId: string,
        task: () => Promise<void>,
    ): Promise<void> {
        try {
            await task();
        } catch (error) {
            this.metrics.recordWrite({listener, outcome: 'failure'});
            this.logger.warn(
                `Memory projection "${listener}" aborted for run ${runId}: ${toMessage(error)}`,
            );
        }
    }

    async write(request: MemoryProjectionWrite): Promise<readonly MemorySaveResult[]> {
        if (request.candidates.length === 0) return [];
        if (request.candidates.some((candidate) => !isMemoryContentSafe(candidate))) {
            this.metrics.recordSkipped(request.listener, 'unsafe_content');
            return [];
        }
        if (!MemoryProjectionWriterService.canWrite(request.source)) {
            this.metrics.recordSkipped(request.listener, 'no_team');
            return [];
        }
        try {
            const result = await this.memory.rememberForProjection(
                {
                    candidates: request.candidates,
                    intent: request.intent,
                },
                projectionContext(request.source),
            );
            this.metrics.recordWrite({listener: request.listener, outcome: 'success'});
            this.metrics.recordEntries(request.listener, result.historyStatus === 'available'
                ? result.entries.map((entry) => ({...entry, action: 'found'})) : result.entries);
            return result.entries;
        } catch (error) {
            this.metrics.recordWrite({listener: request.listener, outcome: 'failure'});
            this.logger.warn(
                `Memory projection "${request.listener}" failed for run `
                + `${request.source.runId}: ${toMessage(error)}`,
            );
            return [];
        }
    }
}

/**
 * The run a projection hangs off. Every tap in this directory is driven by a
 * workflow run terminal event, so every projected entry has one of these and
 * inherits its ownership from it.
 */
export type MemoryProjectionSource = Readonly<{
    workflowName: string;
    runId: string;
    /** Names the tap inside the run, so provenance says which one wrote it. */
    stepId: string;
    userId: string | null;
    teamId: string | null;
}>;

export type MemoryProjectionWrite = Readonly<{
    listener: MemoryProjectionListener;
    source: MemoryProjectionSource;
    candidates: readonly MemoryCandidate[];
    /**
     * Claims about the batch. `trustTier` is `observed` throughout this
     * directory: the system saw these things happen, nobody asserted them.
     */
    intent?: MemoryEntryIntent;
}>;

function projectionContext(source: MemoryProjectionSource): McpToolContext {
    return {
        origin: {
            kind: 'workflow',
            workflowName: source.workflowName,
            runId: source.runId,
            stepId: source.stepId,
        },
        workflowName: source.workflowName,
        workflowRun: {id: source.runId, workflowName: source.workflowName, nodeId: source.stepId},
        // Makes the write a *retry* of itself when the same terminal event is
        // delivered twice. It is also the identity of keyless event/assertion
        // nodes and of edges, so neither needs a synthetic semantic key.
        idempotencyKey: `memory-projection:${source.stepId}:${source.runId}`,
        ...(source.userId === null ? {} : {userId: source.userId}),
        ...(source.teamId === null ? {} : {teamId: source.teamId}),
    };
}

function toMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
