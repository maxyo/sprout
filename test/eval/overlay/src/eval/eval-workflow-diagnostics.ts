import {DataSource} from 'typeorm';
import {z} from 'zod';
import {UserEntity} from '../features/identity/users/user.entity';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';
import {WorkflowRunRelationEntity} from '../features/workflows/entities/workflow-engine-state.entities';
import {WorkflowStepStateEntity} from '../features/workflows/entities/workflow-step-state.entity';
import {WorkflowToolExecutionSchema} from '../features/workflows/engine/compiler';
import {workflowRunUserId} from '../features/workflows/engine/state/state-common';
import {readStepStateOutcome} from '../features/workflows/runtime/workflow-step-state.service';
import {redactWorkflowSensitive, WORKFLOW_REDACTED_VALUE} from '../features/workflows/runtime/workflow-redaction';
import {
    EvalStepExecutionDiagnosticSchema, EvalWorkflowDiagnosticsRequestSchema, EvalWorkflowDiagnosticsSchema,
    type EvalStepExecutionDiagnostic, type EvalWorkflowDiagnostics, type EvalWorkflowDiagnosticsRequest,
} from './eval-workflow-diagnostics.schemas';

const MAX_DIAGNOSTICS_BYTES = 32 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const CAPTURE_MS = 2000;
const CACHE_TTL_MS = 60 * 60 * 1000;
type DiagnosticBudget = {missing(reason: string): void; truncate(reason: string): void; value(value: unknown, label: string): unknown};
const MetadataSchema = z.object({
    toolExecution: z.unknown().optional(),
    handledFailure: z.object({message: z.string()}).passthrough().nullable().optional(),
}).passthrough();

export function stepDiagnostics(row: Pick<WorkflowStepStateEntity, 'id' | 'metadataJson' | 'error'>, budget: DiagnosticBudget): {
    execution: EvalStepExecutionDiagnostic | null; error: string | null;
} {
    let execution: EvalStepExecutionDiagnostic | null = null;
    let error = row.error ?? null;
    if (row.metadataJson != null) {
        if (Buffer.byteLength(row.metadataJson, 'utf8') > MAX_METADATA_BYTES) {
            budget.truncate(`diagnostic_metadata_limit:${row.id}`);
        } else {
            try {
                const metadata = MetadataSchema.parse(JSON.parse(row.metadataJson) as unknown);
                error ??= metadata.handledFailure?.message ?? null;
                if (metadata.toolExecution != null) {
                    const parsed = WorkflowToolExecutionSchema.safeParse(metadata.toolExecution);
                    if (!parsed.success) budget.missing(`step_execution_invalid:${row.id}`);
                    else {
                        const current = parsed.data;
                        execution = EvalStepExecutionDiagnosticSchema.nullable().parse(budget.value({
                            ...current,
                            failure: current.failure == null ? null : {
                                code: boundedDiagnosticText(current.failure.code, 128, budget, `step_failure_code:${row.id}`),
                                message: boundedDiagnosticText(current.failure.message, 1500, budget, `step_failure_message:${row.id}`),
                            },
                            recovery: current.recovery === null ? null : {authoritativeLookup: current.recovery.authoritativeLookup === null
                                ? null : boundedDiagnosticText(current.recovery.authoritativeLookup, 4096, budget, `step_recovery_lookup:${row.id}`)},
                        }, `step_execution:${row.id}`));
                    }
                }
            } catch { budget.missing(`step_diagnostics_invalid:${row.id}`); }
        }
    }
    return {execution, error: diagnosticError(error, budget, `step_error:${row.id}`)};
}

function diagnosticError(error: string | null, budget: DiagnosticBudget, label: string): string | null {
    if (error === null) return null;
    return z.string().nullable().parse(budget.value(boundedDiagnosticText(error, 1500, budget, label), label));
}

function boundedDiagnosticText(value: string, limit: number, budget: DiagnosticBudget, label: string): string {
    const safe = String(redactWorkflowSensitive(value));
    if (safe.length > limit) budget.truncate(`${label}:length`);
    const marker = safe.lastIndexOf(WORKFLOW_REDACTED_VALUE, limit - 1);
    const end = marker >= 0 && marker + WORKFLOW_REDACTED_VALUE.length > limit ? marker : limit;
    return safe.slice(0, end);
}

export class EvalWorkflowDiagnosticsCollector {
    private readonly cache = new Map<string, {expiresAt: number; value: EvalWorkflowDiagnostics}>();
    constructor(private readonly database: DataSource) {}

    async capture(raw: EvalWorkflowDiagnosticsRequest, phase: 'before_cleanup' | 'terminal'): Promise<void> {
        const request = EvalWorkflowDiagnosticsRequestSchema.parse(raw);
        const key = `${request.userId}:${request.runId}`;
        this.prune();
        if (this.cache.get(key)?.value.phase === 'before_cleanup') return;
        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const collected = this.collect(request, phase, controller.signal);
        const incomplete = (reason: string): EvalWorkflowDiagnostics => ({rootRunId: request.runId,
            capturedAt: new Date().toISOString(), phase, complete: false, truncated: false,
            missing: [reason], runs: [], steps: []});
        try {
            const value = await Promise.race([collected, new Promise<null>((resolve) => {
                timer = setTimeout(() => {controller.abort(); resolve(null);}, CAPTURE_MS);
            })]);
            this.cache.set(key, {expiresAt: Date.now() + CACHE_TTL_MS, value: value ?? incomplete('diagnostics_capture_timeout')});
        } catch {
            this.cache.set(key, {expiresAt: Date.now() + CACHE_TTL_MS, value: incomplete('diagnostics_capture_failed')});
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            this.prune();
        }
    }

    async get(raw: EvalWorkflowDiagnosticsRequest): Promise<EvalWorkflowDiagnostics> {
        const request = EvalWorkflowDiagnosticsRequestSchema.parse(raw);
        this.prune();
        const cached = this.cache.get(`${request.userId}:${request.runId}`);
        if (cached !== undefined) {
            const user = await this.principal(request);
            for (const runId of new Set([request.runId, ...cached.value.runs.map(run => run.runId)])) {
                await this.ownedRun(runId, request.userId, user.teamId);
            }
            if ((await this.principal(request)).teamId !== user.teamId) throw new Error('Eval diagnostics principal changed team.');
            return EvalWorkflowDiagnosticsSchema.parse(cached.value);
        }
        return this.collect(request, 'requested');
    }

    private prune(): void {
        for (const [key, value] of this.cache) if (value.expiresAt <= Date.now()) this.cache.delete(key);
        while (this.cache.size > 128) {
            const key = this.cache.keys().next().value;
            if (key === undefined) break;
            this.cache.delete(key);
        }
    }

    private async principal(request: EvalWorkflowDiagnosticsRequest): Promise<UserEntity> {
        const user = await this.database.getRepository(UserEntity).findOneBy({userId: request.userId});
        if (user === null) throw new Error('Eval diagnostics principal is unavailable.');
        return user;
    }

    private async ownedRun(runId: string, userId: string, teamId: string | null): Promise<WorkflowRunEntity> {
        const run = await this.database.getRepository(WorkflowRunEntity).findOneBy({id: runId});
        if (run === null || workflowRunUserId(run) !== userId || (run.scope === 'team' && run.direction !== teamId)) {
            throw new Error('Eval diagnostics run is inaccessible.');
        }
        return run;
    }

    private async collect(request: EvalWorkflowDiagnosticsRequest, phase: EvalWorkflowDiagnostics['phase'], signal?: AbortSignal): Promise<EvalWorkflowDiagnostics> {
        const user = await this.principal(request);
        const value: EvalWorkflowDiagnostics = {rootRunId: request.runId, capturedAt: new Date().toISOString(), phase,
            complete: true, truncated: false, missing: [], runs: [], steps: []};
        const budget = new DiagnosticsBudget(value);
        const queue = [{id: request.runId, parent: null as string | null}];
        const visited = new Set<string>();
        let remainingRows = 4096;
        while (queue.length > 0) {
            if (signal?.aborted) throw new Error('Eval diagnostic collection aborted.');
            const next = queue.shift();
            if (next === undefined) break;
            if (visited.has(next.id)) { budget.missing('run_tree_duplicate'); continue; }
            if (visited.size >= 64) { budget.truncate('run_tree_limit'); break; }
            visited.add(next.id);
            const run = await this.ownedRun(next.id, request.userId, user.teamId);
            if (signal?.aborted) throw new Error('Eval diagnostic collection aborted.');
            value.runs.push({runId: run.id, parentRunId: next.parent, workflowName: run.workflowName, status: run.status,
                startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null,
                error: diagnosticError(run.error ?? null, budget, `run_error:${run.id}`)});
            const relations = await this.database.getRepository(WorkflowRunRelationEntity).find({
                where: {parentWorkflowRunId: run.id}, order: {createdAt: 'ASC', id: 'ASC'}, take: 65,
            });
            if (relations.length > 64) budget.truncate('child_relation_limit');
            for (const relation of relations.slice(0, 64)) queue.push({id: relation.childWorkflowRunId, parent: run.id});
            const rows = await this.database.getRepository(WorkflowStepStateEntity).find({
                select: {id: true, workflowRunId: true, workflowName: true, stepId: true, stepType: true,
                    attempt: true, status: true, startedAt: true, finishedAt: true, metadataJson: true, error: true},
                where: {workflowRunId: run.id}, order: {id: 'DESC'}, take: remainingRows + 1,
            });
            if (rows.length > remainingRows) budget.truncate('step_row_limit');
            const selected = rows.slice(0, remainingRows);
            remainingRows -= selected.length;
            for (const row of selected) {
                if (row.workflowRunId !== run.id) throw new Error('Eval diagnostics step owner differs from run.');
                const metadataOversized = row.metadataJson != null && Buffer.byteLength(row.metadataJson, 'utf8') > MAX_METADATA_BYTES;
                if (metadataOversized) budget.truncate(`diagnostic_metadata_limit:${row.id}`);
                const outcome = metadataOversized ? null : readStepStateOutcome(row.metadataJson);
                if (!['failed', 'waiting', 'started'].includes(row.status) && !['not_applied', 'recovery_required'].includes(outcome ?? '')) continue;
                if (value.steps.length >= 128) { budget.truncate('problem_step_limit'); break; }
                value.steps.push({workflowRunId: run.id, workflowName: row.workflowName.split('@', 1)[0] ?? row.workflowName,
                    stateScope: row.workflowName, stepId: row.stepId, stepAttemptId: row.id, attempt: row.attempt,
                    status: row.status, kind: row.stepType, outcome, startedAt: row.startedAt.toISOString(),
                    finishedAt: row.finishedAt?.toISOString() ?? null, ...stepDiagnostics(row, budget)});
                budget.trim();
            }
            budget.trim();
        }
        if (signal?.aborted) throw new Error('Eval diagnostic collection aborted.');
        const finalUser = await this.principal(request);
        if (finalUser.teamId !== user.teamId) throw new Error('Eval diagnostics principal changed team.');
        value.complete = value.missing.length === 0 && !value.truncated;
        return EvalWorkflowDiagnosticsSchema.parse(value);
    }
}

class DiagnosticsBudget implements DiagnosticBudget {
    constructor(private readonly result: EvalWorkflowDiagnostics) {}
    missing(reason: string): void {
        if (this.result.missing.length < 128 && !this.result.missing.includes(reason)) this.result.missing.push(reason.slice(0, 256));
        this.result.complete = false;
    }
    truncate(reason: string): void { this.result.truncated = true; this.missing(reason); }
    value(value: unknown): unknown { return redactWorkflowSensitive(value); }
    trim(): void {
        if (Buffer.byteLength(JSON.stringify(this.result), 'utf8') <= MAX_DIAGNOSTICS_BYTES) return;
        this.truncate('diagnostics_byte_limit');
        while (Buffer.byteLength(JSON.stringify(this.result), 'utf8') > MAX_DIAGNOSTICS_BYTES) {
            if (this.result.steps.length > 0) this.result.steps.pop();
            else if (this.result.runs.length > 1) this.result.runs.pop();
            else break;
        }
    }
}
