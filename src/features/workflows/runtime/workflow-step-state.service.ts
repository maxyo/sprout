import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import {z} from 'zod';
import {JsonPayloadInspectionLimitError} from '../../../shared/contracts/json-text-page';
import {
    WorkflowStepStateEntity,
    type WorkflowStepStateStatus,
} from '../entities/workflow-step-state.entity';
import {
    redactWorkflowSensitive,
    redactWorkflowSensitiveString,
} from './workflow-redaction';

/**
 * What the step's own result says, beyond whether its attempt finished.
 *
 * A step that skipped its body, or whose mutation is known not to have applied, or whose mutation
 * outcome stayed unknown, is still recorded `completed`: the engine handed that outcome to the
 * workflow through `onFailure: return` instead of failing the run. Without naming it, three
 * different results are indistinguishable from a plain success.
 */
export type WorkflowStepStateOutcome =
    | 'applied'
    | 'not_applied'
    | 'recovery_required'
    | 'skipped';

export type WorkflowStepStateSnapshot = {
    stepAttemptId: number;
    stepId: string;
    stepType: string;
    attempt: number;
    status: WorkflowStepStateStatus;
    outcome: WorkflowStepStateOutcome | null;
    input?: unknown;
    output?: unknown;
    error: string | null;
    durationMs: number | null;
    startedAt: Date;
    completedAt: Date | null;
    finishedAt: Date | null;
    idempotencyKey: string;
    metadata: unknown;
};

export type WorkflowStepExecutionSnapshot = WorkflowStepStateSnapshot & {
    stepAttemptIds: number[];
};

export type WorkflowStepStateReadOptions = {
    includeInput?: boolean;
    includeOutput?: boolean;
};

export type WorkflowRunScopeStepState = {
    stepId: string;
    stepType: string;
    attempt: number;
    status: WorkflowStepStateStatus;
    outcome: WorkflowStepStateOutcome | null;
    error: string | null;
    durationMs: number | null;
    startedAt: Date;
    finishedAt: Date | null;
};

export type WorkflowRunScopeStepStates = {
    stateScope: string;
    steps: WorkflowRunScopeStepState[];
};

const DEFAULT_READ_OPTIONS: Required<WorkflowStepStateReadOptions> = {
    includeInput: false,
    includeOutput: true,
};

@Injectable()
export class WorkflowStepStateService {
    constructor(
        @InjectRepository(WorkflowStepStateEntity)
        private readonly states: Repository<WorkflowStepStateEntity>,
    ) {}

    async listLatestForRun(
        workflowRunId: string,
        workflowName: string,
        options: WorkflowStepStateReadOptions = DEFAULT_READ_OPTIONS,
    ): Promise<WorkflowStepStateSnapshot[]> {
        const rows = await this.states.find({
            where: {workflowRunId, workflowName},
            order: {stepId: 'ASC', attempt: 'DESC'},
        });
        const latest = new Map<string, WorkflowStepStateSnapshot>();
        for (const row of rows) {
            if (latest.has(row.stepId)) continue;
            latest.set(row.stepId, snapshotFromEntity(row, options));
        }
        return [...latest.values()];
    }

    /**
     * Latest attempt of every step across every state scope of one run.
     *
     * Inline child workflows execute under the same `workflowRunId` but a different
     * `workflowName` — the state scope, shaped `<definitionName>@<hash>` — and a `forEach` yields
     * one scope per item. So a single run is a set of observed scopes, not one flat step list,
     * and this read must not filter by `workflowName`.
     *
     * Outputs are never read: the report renders statuses, not step results. Metadata is read for
     * the outcome alone and never leaves this method — only the derived enum does, so a session
     * pointer or an action reference cannot reach a channel through the report.
     */
    async listExecutionsForRunScopes(
        workflowRunId: string,
        options: {maxRows?: number; elapsedAt?: Date} = {},
    ): Promise<WorkflowRunScopeStepStates[]> {
        return (await this.listExecutionPageForRunScopes(workflowRunId, options)).scopes;
    }

    async listExecutionPageForRunScopes(
        workflowRunId: string,
        options: {maxRows?: number; elapsedAt?: Date} = {},
    ): Promise<{scopes: WorkflowRunScopeStepStates[]; truncated: boolean}> {
        const limit = z.number().int().min(1).max(10_000).parse(options.maxRows ?? 2_000);
        const result: unknown = await this.states.query(`
            WITH executions AS (
                SELECT workflowName, stepId, MAX(attempt) AS latestAttempt,
                    MIN(startedAt) AS startedAt,
                    SUM(CASE WHEN status <> 'waiting' THEN 1 ELSE 0 END) AS completedAttempts
                FROM workflow_step_states WHERE workflowRunId = ?
                GROUP BY workflowName, stepId
            )
            SELECT state.workflowName, state.stepId, state.stepType, state.status,
                executions.startedAt, state.finishedAt,
                executions.completedAttempts + CASE WHEN state.status = 'waiting' THEN 1 ELSE 0 END AS attempt,
                substr(state.error, 1, 2000) AS error,
                CASE WHEN json_valid(state.metadataJson) THEN
                    CASE WHEN json_extract(state.metadataJson, '$.toolExecution.state') IN ('applied', 'not_applied', 'recovery_required')
                        THEN json_extract(state.metadataJson, '$.toolExecution.state')
                        WHEN json_extract(state.metadataJson, '$.skipped') = 1 THEN 'skipped' END
                END AS outcome
            FROM executions JOIN workflow_step_states state
                ON state.workflowRunId = ? AND state.workflowName = executions.workflowName
                AND state.stepId = executions.stepId AND state.attempt = executions.latestAttempt
            ORDER BY state.workflowName ASC, state.stepId ASC LIMIT ?`, [workflowRunId, workflowRunId, limit + 1]);
        const rows = z.array(ExecutionSummaryRowSchema).parse(result);
        const scopes = new Map<string, WorkflowRunScopeStepState[]>();
        for (const row of rows.slice(0, limit)) {
            const terminal = row.status === 'completed' || row.status === 'failed';
            const finishedAt = terminal ? row.finishedAt : null;
            const steps = scopes.get(row.workflowName) ?? [];
            steps.push({stepId: row.stepId, stepType: row.stepType, status: row.status, outcome: row.outcome,
                attempt: row.attempt, startedAt: row.startedAt, finishedAt,
                error: row.error === null ? null : redactWorkflowSensitiveString(row.error),
                durationMs: Math.max(0, (finishedAt ?? options.elapsedAt ?? new Date()).getTime() - row.startedAt.getTime())});
            scopes.set(row.workflowName, steps);
        }
        return {scopes: [...scopes].map(([stateScope, steps]) => ({stateScope, steps})), truncated: rows.length > limit};
    }

    async getPayloadForStep(workflowRunId: string, workflowName: string, stepId: string, field: 'input' | 'output', attemptId?: number): Promise<{value: unknown} | null> {
        const column = field === 'input' ? 'inputJson' : 'outputJson';
        const result: unknown = await this.states.query(`SELECT length(CAST("${column}" AS BLOB)) AS bytes,
            CASE WHEN length(CAST("${column}" AS BLOB)) <= 16777216 THEN "${column}" ELSE NULL END AS payload
            FROM workflow_step_states WHERE workflowRunId = ? AND workflowName = ? AND stepId = ? ${attemptId === undefined ? '' : 'AND id = ?'}
            ORDER BY attempt DESC, id DESC LIMIT 1`, [workflowRunId, workflowName, stepId, ...(attemptId === undefined ? [] : [attemptId])]);
        const row = z.array(z.object({bytes: z.number().nullable(), payload: z.string().nullable()})).parse(result).at(0);
        if (row === undefined) return null;
        if ((row.bytes ?? 0) > 16_777_216) throw new JsonPayloadInspectionLimitError(row.bytes ?? 0);
        return {value: redactWorkflowSensitive(decodeStoredJson(row.payload))};
    }

    async getExecutionForStep(
        workflowRunId: string,
        workflowName: string,
        stepId: string,
        options: WorkflowStepStateReadOptions & {elapsedAt?: Date} = DEFAULT_READ_OPTIONS,
    ): Promise<WorkflowStepExecutionSnapshot | null> {
        const rows = await this.states.find({
            select: {id: true, attempt: true, status: true, startedAt: true, finishedAt: true},
            where: {workflowRunId, workflowName, stepId},
            order: {attempt: 'ASC', id: 'ASC'},
        });
        if (rows.length === 0) return null;
        const latest = rows.at(-1);
        if (latest === undefined) return null;
        const timing = executionTiming(rows, options.elapsedAt);
        const state = await this.states.findOneOrFail({where: {id: latest.id}, select: {
            id: true, stepId: true, stepType: true, attempt: true, status: true, error: true, durationMs: true,
            startedAt: true, finishedAt: true, idempotencyKey: true, metadataJson: true,
        }});
        const payload = async (field: 'input' | 'output') => {
            try { return (await this.getPayloadForStep(workflowRunId, workflowName, stepId, field, state.id))?.value; }
            catch (error) { if (error instanceof JsonPayloadInspectionLimitError) return error.summary(); throw error; }
        };
        return {
            ...snapshotFromEntity(state, {includeInput: false, includeOutput: false}),
            ...((options.includeInput ?? DEFAULT_READ_OPTIONS.includeInput) ? {input: await payload('input')} : {}),
            ...((options.includeOutput ?? DEFAULT_READ_OPTIONS.includeOutput) ? {output: await payload('output')} : {}),
            ...timing,
            completedAt: timing.finishedAt,
            stepAttemptIds: rows.map(({id}) => id),
        };
    }

    async getLatestForStep(
        workflowRunId: string,
        workflowName: string,
        stepId: string,
        options: WorkflowStepStateReadOptions = DEFAULT_READ_OPTIONS,
    ): Promise<WorkflowStepStateSnapshot | null> {
        const row = await this.states.findOne({
            where: {workflowRunId, workflowName, stepId},
            order: {attempt: 'DESC'},
        });
        return row === null ? null : snapshotFromEntity(row, options);
    }
}

function executionTiming(
    rows: readonly WorkflowStepStateEntity[],
    elapsedAt = new Date(),
): Pick<WorkflowRunScopeStepState, 'attempt' | 'durationMs' | 'startedAt' | 'finishedAt'> {
    const ordered = [...rows].sort(compareAttempts);
    const first = ordered[0];
    const latest = ordered.at(-1);
    if (latest === undefined) {
        throw new Error('Workflow step execution has no attempts.');
    }
    const terminal = latest.status === 'completed' || latest.status === 'failed';
    const finishedAt = terminal ? latest.finishedAt : null;
    const durationEnd = finishedAt ?? elapsedAt;
    const completedAttempts = ordered.filter(({status}) => status !== 'waiting').length;
    return {
        attempt: completedAttempts + (latest.status === 'waiting' ? 1 : 0),
        durationMs: Math.max(0, durationEnd.getTime() - first.startedAt.getTime()),
        startedAt: first.startedAt,
        finishedAt,
    };
}

function compareAttempts(
    left: Pick<WorkflowStepStateEntity, 'attempt' | 'id'>,
    right: Pick<WorkflowStepStateEntity, 'attempt' | 'id'>,
): number {
    return left.attempt - right.attempt || left.id - right.id;
}

function snapshotFromEntity(
    row: WorkflowStepStateEntity,
    options: WorkflowStepStateReadOptions,
): WorkflowStepStateSnapshot {
    const includeOutput = options.includeOutput ?? DEFAULT_READ_OPTIONS.includeOutput;
    const includeInput = options.includeInput ?? DEFAULT_READ_OPTIONS.includeInput;
    return {
        stepAttemptId: row.id,
        stepId: row.stepId,
        stepType: row.stepType,
        attempt: row.attempt,
        status: row.status,
        outcome: readStepStateOutcome(row.metadataJson),
        ...(includeInput
            ? {
                input: redactWorkflowSensitive(decodeStoredJson(row.inputJson)),
            }
            : {}),
        ...(includeOutput
            ? {
                output: redactWorkflowSensitive(decodeStoredJson(row.outputJson)),
            }
            : {}),
        error: row.error === null ? null : redactWorkflowSensitiveString(row.error),
        durationMs: row.durationMs,
        startedAt: row.startedAt,
        completedAt: row.finishedAt,
        finishedAt: row.finishedAt,
        idempotencyKey: row.idempotencyKey,
        metadata: redactWorkflowSensitive(decodeStoredJson(row.metadataJson)),
    };
}

/**
 * Read model over the outcome-bearing part of stored step metadata.
 *
 * Deliberately tolerant: the writer is `StoredStepMetadataSchema` in the executor, rows predate
 * fields, and an unrecognised state must degrade to "nothing extra to say" rather than reject the
 * whole row and take the step out of the report.
 */
const StepOutcomeMetadataSchema = z.object({
    skipped: z.boolean().optional(),
    toolExecution: z.object({state: z.string().min(1)}).loose().nullable().optional(),
}).loose();

export function readStepStateOutcome(
    metadataJson: string | null,
): WorkflowStepStateOutcome | null {
    const parsed = StepOutcomeMetadataSchema.safeParse(decodeStoredJson(metadataJson));
    if (!parsed.success) return null;
    const state = parsed.data.toolExecution?.state;
    if (state === 'applied' || state === 'not_applied' || state === 'recovery_required') {
        return state;
    }
    return parsed.data.skipped === true ? 'skipped' : null;
}

function decodeStoredJson(value: string | null): unknown {
    if (value === null) return null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return null;
    }
}

const SqliteDateSchema = z.preprocess((value) => typeof value === 'string'
    ? new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z') : value, z.date());
const ExecutionSummaryRowSchema = z.object({
    workflowName: z.string(), stepId: z.string(), stepType: z.string(),
    status: z.enum(['started', 'waiting', 'completed', 'failed']),
    outcome: z.enum(['applied', 'not_applied', 'recovery_required', 'skipped']).nullable(),
    attempt: z.number().int().positive(), startedAt: SqliteDateSchema, finishedAt: SqliteDateSchema.nullable(),
    error: z.string().nullable(),
});
