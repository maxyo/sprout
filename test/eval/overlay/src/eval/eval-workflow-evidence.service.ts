import {Injectable} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {AppConfig} from '../platform/config/app.config';
import {RunEntity} from '../platform/persistence/entities/run.entity';
import {UserEntity} from '../features/identity/users/user.entity';
import {MemoryService} from '../features/memory/memory.service';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';
import {WorkflowRunRelationEntity} from '../features/workflows/entities/workflow-engine-state.entities';
import {WorkflowStepStateEntity} from '../features/workflows/entities/workflow-step-state.entity';
import {WorkflowStepStateService, readStepStateOutcome} from '../features/workflows/runtime/workflow-step-state.service';
import {WorkflowEngineExecutableSnapshotSchema} from '../features/workflows/engine/workflow-engine-launch.service';
import {workflowRunUserId} from '../features/workflows/engine/state/state-common';
import {redactWorkflowSensitive} from '../features/workflows/runtime/workflow-redaction';
import {EvalWorkflowDiagnosticsCollector, stepDiagnostics} from './eval-workflow-diagnostics';
import type {EvalWorkflowDiagnostics, EvalWorkflowDiagnosticsRequest} from './eval-workflow-diagnostics.schemas';
import {
    EvalWorkflowEvidenceRequestSchema,
    EvalWorkflowEvidenceResponseSchema,
    type EvalWorkflowEvidenceRequest,
    type EvalWorkflowEvidenceResponse,
} from './eval-workflow-evidence.schemas';

const MAX_TREE_RUNS = 64;
const MAX_AGENT_RUNS = 256;
const MAX_STEP_ROWS = 4096;
const MAX_PROJECTED_STEPS = 512;
const MAX_VALUE_BYTES = 32 * 1024;
const MAX_EVIDENCE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MemoryToolNames = new Set(['memory_recall', 'memory_remember']);
type Snapshot = z.infer<typeof WorkflowEngineExecutableSnapshotSchema>;
type Evidence = EvalWorkflowEvidenceResponse;
type CapturedRun = {run: WorkflowRunEntity; snapshot: Snapshot | null; steps: WorkflowStepStateEntity[]};

@Injectable()
export class EvalWorkflowEvidenceService {
    private readonly diagnostics: EvalWorkflowDiagnosticsCollector;
    constructor(
        private readonly database: DataSource,
        private readonly memory: MemoryService,
        private readonly stepStates: WorkflowStepStateService,
        private readonly config: AppConfig,
    ) { this.diagnostics = new EvalWorkflowDiagnosticsCollector(database); }

    captureDiagnostics(request: EvalWorkflowDiagnosticsRequest, phase: 'before_cleanup' | 'terminal'): Promise<void> {
        return this.diagnostics.capture(request, phase);
    }

    getDiagnostics(request: EvalWorkflowDiagnosticsRequest): Promise<EvalWorkflowDiagnostics> {
        return this.diagnostics.get(request);
    }

    async collect(raw: EvalWorkflowEvidenceRequest): Promise<Evidence> {
        const request = EvalWorkflowEvidenceRequestSchema.parse(raw);
        const user = await this.database.getRepository(UserEntity).findOneBy({userId: request.userId});
        if (user?.teamId !== request.teamId) throw new Error('Eval evidence principal does not own this team.');
        const evidence: Evidence = {
            rootRunId: request.runId, complete: true, truncated: false, missing: [],
            runs: [], agents: [], modelDecisions: [], steps: [],
            memory: {entries: [], truncated: false}, workspaces: [],
        };
        const budget = new EvidenceBudget(evidence);
        const queue = [{id: request.runId, parent: null as string | null}];
        const visited = new Set<string>();
        const capturedRuns = new Map<string, CapturedRun>();
        const stepsById = new Map<number, WorkflowStepStateEntity>();
        let stepCount = 0;
        while (queue.length > 0) {
            const next = queue.shift();
            if (next === undefined) break;
            if (visited.has(next.id)) {
                budget.missing('run_tree_duplicate');
                continue;
            }
            if (visited.size >= MAX_TREE_RUNS) {
                budget.truncate('run_tree_limit');
                break;
            }
            visited.add(next.id);
            const run = await this.database.getRepository(WorkflowRunEntity).findOneBy({id: next.id});
            if (run === null || workflowRunUserId(run) !== request.userId
                || (run.scope === 'team' && run.direction !== request.teamId)) {
                throw new Error('Eval evidence run tree contains an inaccessible run.');
            }
            evidence.runs.push({
                runId: run.id, parentRunId: next.parent, workflowName: run.workflowName,
                status: run.status, startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt),
            });
            if (!['completed', 'failed', 'cancelled', 'recovery_required'].includes(run.status)) {
                budget.missing(`run_not_terminal:${run.id}`);
            }
            const relations = await this.database.getRepository(WorkflowRunRelationEntity).find({
                where: {parentWorkflowRunId: run.id}, order: {createdAt: 'ASC', id: 'ASC'}, take: MAX_TREE_RUNS + 1,
            });
            if (relations.length > MAX_TREE_RUNS) budget.truncate('child_relation_limit');
            for (const relation of relations.slice(0, MAX_TREE_RUNS)) {
                queue.push({id: relation.childWorkflowRunId, parent: run.id});
            }
            const snapshot = parseSnapshot(run.executableSnapshotJson);
            const captured = {run, snapshot, steps: [] as WorkflowStepStateEntity[]};
            capturedRuns.set(run.id, captured);
            if (snapshot === null) {
                budget.missing(`snapshot_unavailable:${run.id}`);
                continue;
            }
            const rows = await this.database.getRepository(WorkflowStepStateEntity).find({
                select: {id: true, workflowRunId: true, workflowName: true, stepId: true,
                    stepType: true, attempt: true, status: true, startedAt: true, finishedAt: true, metadataJson: true, error: true},
                where: {workflowRunId: run.id}, order: {id: 'ASC'}, take: MAX_STEP_ROWS - stepCount + 1,
            });
            const allowedRows = rows.slice(0, Math.max(0, MAX_STEP_ROWS - stepCount));
            if (allowedRows.length < rows.length) budget.truncate('step_row_limit');
            stepCount += allowedRows.length;
            captured.steps = allowedRows;
            for (const row of allowedRows) {
                if (row.workflowRunId !== run.id || stepsById.has(row.id)) {
                    throw new Error('Eval evidence step identity differs from its validated workflow owner.');
                }
                stepsById.set(row.id, row);
            }
        }
        for (const {run} of capturedRuns.values()) {
            await this.collectAgents(run, capturedRuns, stepsById, request.teamId, evidence, budget);
        }
        for (const {snapshot, steps} of capturedRuns.values()) {
            if (snapshot === null) continue;
            for (const row of steps) await this.collectStep(request, row, snapshot, evidence, budget);
        }
        for (const selector of request.steps.filter(({required}) => required)) {
            if (!evidence.steps.some((step) => step.workflowName === selector.workflowName && step.stepId === selector.stepId
                && step.status === 'completed' && step.outcome !== 'skipped')) {
                budget.missing(`step_missing:${selector.workflowName}:${selector.stepId}`);
            }
        }
        if (request.workspace !== undefined && evidence.workspaces.length === 0) budget.missing('workspace_missing');
        await this.collectMemory(request, evidence, budget);
        const finalUser = await this.database.getRepository(UserEntity).findOneBy({userId: request.userId});
        if (finalUser?.teamId !== request.teamId) throw new Error('Eval evidence principal changed team during collection.');
        evidence.complete = !evidence.truncated && evidence.missing.length === 0;
        return EvalWorkflowEvidenceResponseSchema.parse(evidence);
    }

    private async collectAgents(
        run: WorkflowRunEntity, capturedRuns: ReadonlyMap<string, CapturedRun>,
        steps: ReadonlyMap<number, WorkflowStepStateEntity>, expectedTeamId: string,
        evidence: Evidence, budget: EvidenceBudget,
    ): Promise<void> {
        const remaining = MAX_AGENT_RUNS - evidence.agents.length;
        const agents = await this.database.getRepository(RunEntity).find({
            select: {id: true, agent: true, workflowRunId: true, workflowName: true, workflowNodeId: true,
                workflowStepAttemptId: true, principalUserId: true, teamId: true,
                provider: true, model: true, reasoningEffort: true, mode: true, status: true,
                inputTokens: true, cachedInputTokens: true, outputTokens: true},
            where: {workflowRunId: run.id}, order: {id: 'ASC'}, take: remaining + 1,
        });
        if (agents.length > remaining) budget.truncate('agent_run_limit');
        for (const agent of agents.slice(0, remaining)) {
            if (agent.principalUserId !== workflowRunUserId(run) || agent.teamId !== expectedTeamId) {
                throw new Error('Eval evidence agent principal differs from workflow principal.');
            }
            if (agent.workflowRunId !== run.id) {
                throw new Error('Eval evidence agent trace differs from its queried workflow.');
            }
            const step = agent.workflowStepAttemptId === null ? undefined : steps.get(agent.workflowStepAttemptId);
            const owner = step === undefined ? undefined : capturedRuns.get(step.workflowRunId);
            if (step !== undefined && (owner === undefined
                || (agent.workflowRunId !== evidence.rootRunId && agent.workflowRunId !== step.workflowRunId))) {
                throw new Error('Eval evidence agent step does not belong to its root or owning workflow.');
            }
            const workflowName = step === undefined ? null : definitionName(step.workflowName);
            evidence.agents.push({
                runId: agent.id, workflowRunId: step?.workflowRunId ?? run.id,
                traceWorkflowRunId: agent.workflowRunId, workflowName,
                stateScope: step?.workflowName ?? null, stepId: step?.stepId ?? null,
                stepAttemptId: agent.workflowStepAttemptId, agent: agent.agent,
                provider: agent.provider, model: agent.model, reasoningEffort: agent.reasoningEffort,
                runtimeMode: agent.mode, status: agent.status, inputTokens: agent.inputTokens,
                cachedInputTokens: agent.cachedInputTokens, outputTokens: agent.outputTokens,
            });
            if (step === undefined) {
                budget.missing(`agent_step_missing:${agent.id}`);
                continue;
            }
            const snapshot = owner?.snapshot;
            if (snapshot == null) {
                budget.missing(`agent_snapshot_missing:${agent.id}`);
                continue;
            }
            const decisions = snapshot.modelDecisions.filter((decision) =>
                decision.workflowName === workflowName && decision.stepId === step.stepId);
            const decision = decisions[0];
            if (decisions.length !== 1 || decision === undefined) {
                budget.missing(`agent_decision_missing:${agent.id}`);
                continue;
            }
            if (evidence.modelDecisions.some((item) => item.workflowRunId === step.workflowRunId
                && item.workflowName === workflowName && item.stepId === step.stepId)) continue;
            const node = snapshot.definitions.find(({name}) => name === workflowName)
                ?.graph.nodes.find(({id}) => id === step.stepId);
            const selection = node !== undefined && 'agent' in node.definition ? node.definition.llm : undefined;
            evidence.modelDecisions.push({
                workflowRunId: step.workflowRunId, workflowName: decision.workflowName, stepId: decision.stepId,
                agent: decision.agentName, provider: decision.provider, model: decision.model,
                reasoningEffort: decision.reasoningEffort, runtimeMode: decision.runtimeMode,
                profile: selection !== undefined && 'profile' in selection ? selection.profile
                    : profileFromAgent(snapshot, decision.workflowName, decision.agentName),
                independenceGroupId: decision.independenceGroupId, agentConfigDigest: decision.agentConfigDigest,
            });
        }
    }

    private async collectStep(
        request: EvalWorkflowEvidenceRequest, row: WorkflowStepStateEntity,
        snapshot: Snapshot, evidence: Evidence, budget: EvidenceBudget,
    ): Promise<void> {
        const workflowName = definitionName(row.workflowName);
        const outcome = readStepStateOutcome(row.metadataJson ?? null);
        const node = snapshot.definitions.find(({name}) => name === workflowName)
            ?.graph.nodes.find(({id}) => id === row.stepId);
        if (node === undefined) {
            budget.missing(`step_definition_missing:${row.id}`);
            return;
        }
        const toolName = 'tool' in node.definition ? node.definition.tool : null;
        const isMemoryTool = toolName !== null && MemoryToolNames.has(toolName);
        const selectors = request.steps.filter((selector) =>
            selector.workflowName === workflowName && selector.stepId === row.stepId);
        const workspaceSelected = request.workspace !== undefined
            && (request.workspace.workflowName === workflowName || request.workspace.workflowNames?.includes(workflowName) === true)
            && request.workspace.stepId === row.stepId;
        const hasMemoryInput = 'agent' in node.definition && node.definition.with !== undefined
            && Object.prototype.hasOwnProperty.call(node.definition.with, 'memoryContext');
        const agentExecuted = evidence.agents.some(({stepAttemptId}) => stepAttemptId === row.id);
        const needsDiagnostics = ['failed', 'waiting'].includes(row.status)
            || outcome === 'not_applied' || outcome === 'recovery_required';
        if (!isMemoryTool && !hasMemoryInput && !agentExecuted && selectors.length === 0 && !workspaceSelected && !needsDiagnostics) return;
        if (evidence.steps.length >= MAX_PROJECTED_STEPS) {
            budget.truncate('projected_step_limit');
            return;
        }
        const inputPaths = selectors.flatMap(({inputFields}) => inputFields);
        const outputPaths = selectors.flatMap(({outputFields}) => outputFields);
        if (hasMemoryInput) inputPaths.push('memoryContext');
        if (toolName === 'memory_recall') {
            inputPaths.push('query', 'entities', 'filter', 'limit', 'includeRelations');
            outputPaths.push('hits', 'hitCount', 'relations', 'contextJson', 'omitted', 'lifecycleMarkers');
        }
        if (toolName === 'memory_remember') {
            inputPaths.push('candidates');
            outputPaths.push('entries', 'relations', 'memoryDefinitionDigest');
        }
        const [input, output] = await Promise.all([
            inputPaths.length === 0 ? Promise.resolve(null) : this.readStepValue(row, 'input', budget),
            outputPaths.length === 0 && !workspaceSelected ? Promise.resolve(null) : this.readStepValue(row, 'output', budget),
        ]);
        if (row.status === 'completed' && outcome !== 'skipped' && isMemoryTool) {
            for (const field of toolName === 'memory_recall' ? ['hits', 'contextJson', 'hitCount'] : ['entries', 'relations']) {
                if (atPath(output, field) === undefined) budget.missing(`memory_output_missing:${row.id}:${field}`);
            }
        }
        for (const selector of selectors.filter(({required}) => required && row.status === 'completed' && outcome !== 'skipped')) {
            for (const field of selector.inputFields) {
                if (atPath(input, field) === undefined) budget.missing(`required_input_missing:${row.id}:${field}`);
            }
            for (const field of selector.outputFields) {
                if (atPath(output, field) === undefined) budget.missing(`required_output_missing:${row.id}:${field}`);
            }
        }
        if (agentExecuted && hasMemoryInput && input === null) budget.missing(`agent_memory_input_missing:${row.id}`);
        evidence.steps.push({
            workflowRunId: row.workflowRunId, workflowName, stateScope: row.workflowName,
            stepId: row.stepId, stepAttemptId: row.id, attempt: row.attempt,
            status: row.status, kind: row.stepType, toolName, outcome,
            ...stepDiagnostics(row, budget),
            startedAt: row.startedAt.toISOString(), finishedAt: iso(row.finishedAt),
            input: budget.project(input, inputPaths, `step_input:${row.id}`),
            output: budget.project(output, outputPaths, `step_output:${row.id}`),
        });
        if (workspaceSelected && row.status === 'completed' && outcome !== 'skipped') {
            const value = request.workspace?.outputPath === undefined
                ? output : atPath(output, request.workspace.outputPath);
            const workspace = WorkspaceValueSchema.safeParse(value);
            if (!workspace.success) {
                budget.missing(`workspace_invalid:${row.id}`);
            } else if (workspace.data.storage.owner.id !== row.workflowRunId) {
                budget.missing(`workspace_owner_mismatch:${row.id}`);
            } else if (evidence.workspaces.length >= 64) {
                budget.truncate('workspace_limit');
            } else {
                evidence.workspaces.push({
                    workflowRunId: row.workflowRunId, workflowName, stateScope: row.workflowName,
                    stepId: row.stepId, stepAttemptId: row.id,
                    startedAt: row.startedAt.toISOString(), finishedAt: iso(row.finishedAt),
                    storage: workspace.data.storage, path: workspace.data.path,
                    observation: budget.value(atPath(value, 'meta.observation') ?? null, `workspace_observation:${row.id}`),
                });
            }
        }
    }

    private async readStepValue(row: WorkflowStepStateEntity, field: 'input' | 'output', budget: EvidenceBudget): Promise<unknown> {
        try {
            const payload = await this.stepStates.getPayloadForStep(row.workflowRunId, row.workflowName, row.stepId, field, row.id);
            if (payload === null && row.status === 'completed') budget.missing(`step_${field}_missing:${row.id}`);
            return payload?.value ?? null;
        } catch {
            budget.missing(`step_${field}_unavailable:${row.id}`);
            return null;
        }
    }

    private async collectMemory(request: EvalWorkflowEvidenceRequest, evidence: Evidence, budget: EvidenceBudget): Promise<void> {
        const limit = Math.min(this.config.memorySearchMaxResults, 200);
        for (const entity of [...new Set(request.memoryEntities)]) {
            try {
                const nodes = await this.memory.listForWorkflow({entities: [entity], limit}, {
                    origin: {kind: 'workflow', workflowName: evidence.runs[0]?.workflowName ?? 'eval',
                        runId: request.runId, stepId: 'eval-evidence'},
                    userId: request.userId, teamId: request.teamId,
                });
                if (nodes.length >= limit) {
                    evidence.memory.truncated = true;
                    budget.truncate(`memory_limit:${entity}`);
                }
                for (const node of nodes) {
                    if (evidence.memory.entries.length >= 200) {
                        evidence.memory.truncated = true;
                        budget.truncate('memory_total_limit');
                        break;
                    }
                    evidence.memory.entries.push({
                        entity: node.entity, id: node.id,
                        data: budget.value(node.data, `memory_data:${entity}:${node.id}`),
                        system: budget.value(node.system, `memory_system:${entity}:${node.id}`),
                        createdAt: isoRequired(node.createdAt), updatedAt: isoRequired(node.updatedAt),
                    });
                }
            } catch {
                budget.missing(`memory_unavailable:${entity}`);
            }
        }
    }
}

const WorkspaceValueSchema = z.object({
    storage: z.object({name: z.string().min(1).max(256), owner: z.object({kind: z.literal('workflow'), id: z.uuid()}).strip()}).strip(),
    path: z.string().min(1).max(1024),
}).strip();

export class EvidenceBudget {
    private bytes = 0;
    constructor(private readonly evidence: Evidence) {}
    missing(reason: string): void {
        if (this.evidence.missing.length < 512 && !this.evidence.missing.includes(reason)) this.evidence.missing.push(reason.slice(0, 512));
        this.evidence.complete = false;
    }
    truncate(reason: string): void {
        this.evidence.truncated = true;
        this.missing(reason);
    }
    value(value: unknown, label: string): unknown {
        const safe = redactWorkflowSensitive(value);
        const bytes = Buffer.byteLength(JSON.stringify(safe) ?? 'null', 'utf8');
        if (bytes > MAX_VALUE_BYTES || this.bytes + bytes > MAX_EVIDENCE_BYTES) {
            this.truncate(`payload_limit:${label}`);
            return null;
        }
        this.bytes += bytes;
        return safe;
    }
    project(value: unknown, fields: readonly string[], label: string): Record<string, unknown> | null {
        if (value === null || value === undefined || fields.length === 0) return null;
        const result: Record<string, unknown> = {};
        for (const field of new Set(fields)) {
            const found = atPath(value, field);
            if (found !== undefined) result[field] = this.value(found, `${label}:${field}`);
        }
        return result;
    }
}

export function atPath(value: unknown, path: string): unknown {
    let current = value;
    for (const segment of path.split('.')) {
        if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
        current = (current as Record<string, unknown>)[segment];
    }
    return current;
}

function parseSnapshot(value: string): Snapshot | null {
    if (Buffer.byteLength(value, 'utf8') > MAX_SNAPSHOT_BYTES) return null;
    try {
        const result = WorkflowEngineExecutableSnapshotSchema.safeParse(JSON.parse(value) as unknown);
        return result.success ? result.data : null;
    } catch { return null; }
}

function profileFromAgent(snapshot: Snapshot, workflowName: string, agentName: string): string | null {
    const agent = snapshot.agentSnapshots.find((entry) => entry.workflowName === workflowName && entry.name === agentName);
    const profile = atPath(agent?.config, 'llm.profile');
    return typeof profile === 'string' ? profile : null;
}

function definitionName(scope: string): string { return scope.split('@', 1)[0] ?? scope; }
function iso(value: Date | null): string | null { return value?.toISOString() ?? null; }
function isoRequired(value: Date | string): string { return typeof value === 'string' ? value : value.toISOString(); }
