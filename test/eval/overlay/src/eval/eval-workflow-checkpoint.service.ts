import {Injectable} from '@nestjs/common';
import {DataSource, In} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../features/workflows/entities/workflow-step-state.entity';
import {WorkflowQuestionSetEntity, WorkflowRunRelationEntity} from '../features/workflows/entities/workflow-engine-state.entities';
import {WaitRequestEntity} from '../features/workflows/entities/wait-request.entity';
import {workflowRunUserId} from '../features/workflows/engine/state/state-common';
import {readStepStateOutcome, WorkflowStepStateService} from '../features/workflows/runtime/workflow-step-state.service';
import {
    EvalCheckpointQuestionSchema, EvalWorkflowCheckpointObservationSchema, EvalWorkflowCheckpointSpecSchema,
    type EvalWorkflowCheckpointSpec, type EvalWorkflowCheckpointObservation, type EvalWorkflowCheckpointCleanup,
} from './eval-workflow-checkpoint.schemas';

const PendingSchema = z.object({
    kind: z.literal('question_set'), questionSetId: z.uuid(), questionSetRevision: z.number().int().positive(),
    waitRequestIds: z.array(z.uuid()).min(1).max(32),
    questions: z.array(EvalCheckpointQuestionSchema).min(1).max(32),
});
const QuestionsSchema = z.object({questions: z.array(EvalCheckpointQuestionSchema).min(1).max(32)});

@Injectable()
export class EvalWorkflowCheckpointService {
    constructor(private readonly database: DataSource, private readonly stepStates: WorkflowStepStateService) {}

    async observe(rootRunId: string, userId: string, raw: EvalWorkflowCheckpointSpec): Promise<EvalWorkflowCheckpointObservation | null> {
        const spec = EvalWorkflowCheckpointSpecSchema.parse(raw);
        const queue = [{id: rootRunId, parent: null as string | null}];
        const rows = new Map<string, WorkflowRunEntity>();
        const runs: EvalWorkflowCheckpointObservation['runs'] = [];
        while (queue.length > 0) {
            const next = queue.shift();
            if (next === undefined) break;
            if (rows.size >= 64 || rows.has(next.id)) throw new Error('Checkpoint run tree exceeds bounds or repeats a run.');
            const run = await this.database.getRepository(WorkflowRunEntity).findOneBy({id: next.id});
            if (run === null || workflowRunUserId(run) !== userId) throw new Error('Checkpoint run tree contains an inaccessible run.');
            if (next.parent === null && run.status !== 'waiting') return null;
            if (['failed', 'cancelled', 'recovery_required', 'cancelling'].includes(run.status)) return null;
            rows.set(run.id, run);
            runs.push({runId: run.id, parentRunId: next.parent, workflowName: run.workflowName, status: run.status});
            const relations = await this.database.getRepository(WorkflowRunRelationEntity).find({
                where: {parentWorkflowRunId: run.id}, order: {createdAt: 'ASC', id: 'ASC'}, take: 65,
            });
            if (relations.length > 64) throw new Error('Checkpoint child relation limit exceeded.');
            for (const relation of relations) queue.push({id: relation.childWorkflowRunId, parent: run.id});
        }
        const matches: EvalWorkflowCheckpointObservation['pending'][] = [];
        for (const run of rows.values()) {
            if (run.status !== 'waiting' || run.workflowName !== spec.workflowName) continue;
            const parsed = PendingSchema.safeParse(parseJson(run.pendingPromptJson));
            if (!parsed.success) continue;
            const pending = parsed.data;
            const set = await this.database.getRepository(WorkflowQuestionSetEntity).findOneBy({id: pending.questionSetId});
            if (set === null || set.workflowRunId !== run.id || set.stepId !== spec.stepId
                || set.revision !== pending.questionSetRevision || set.status !== 'open'
                || set.answeredAt !== null || set.canonicalAnswerSetJson !== null || set.canonicalAnswerDigest !== null
                || (set.expiresAt !== null && set.expiresAt.getTime() <= Date.now())) continue;
            const persisted = QuestionsSchema.safeParse(parseJson(set.questionsJson));
            if (!persisted.success || JSON.stringify(persisted.data.questions) !== JSON.stringify(pending.questions)) continue;
            const step = await this.database.getRepository(WorkflowStepStateEntity).findOne({
                where: {workflowRunId: run.id, workflowName: spec.workflowName, stepId: spec.stepId}, order: {id: 'DESC'},
            });
            if (step === null || step.status !== 'waiting' || step.stepType !== 'questionSet'
                || step.waitRequestId === null || !pending.waitRequestIds.includes(step.waitRequestId)) continue;
            const waits = await this.database.getRepository(WaitRequestEntity).find({where: {id: In(pending.waitRequestIds)}});
            if (new Set(pending.waitRequestIds).size !== pending.waitRequestIds.length
                || waits.length !== pending.waitRequestIds.length || waits.some((wait) =>
                    wait.workflowRunId !== run.id || wait.workflowName !== spec.workflowName || wait.stepId !== spec.stepId
                    || wait.type !== 'question' || wait.subjectKind !== 'question_set' || wait.status !== 'active'
                    || (wait.expiresAt !== null && wait.expiresAt.getTime() <= Date.now()))) continue;
            matches.push({workflowRunId: run.id, workflowName: spec.workflowName, stepId: spec.stepId,
                stepType: 'questionSet', stepAttemptId: step.id, questionSetId: set.id, revision: set.revision,
                status: 'open', waitRequestIds: pending.waitRequestIds, questions: pending.questions});
        }
        if (matches.length === 0) return null;
        const pending = matches[0];
        if (matches.length !== 1 || pending === undefined) throw new Error('Checkpoint question set is ambiguous.');
        const captures: EvalWorkflowCheckpointObservation['captures'] = {};
        for (const selector of spec.captures) {
            const owners = [...rows.values()].filter((run) => run.workflowName === selector.workflowName).map(({id}) => id);
            const candidates = owners.length === 0 ? [] : await this.database.getRepository(WorkflowStepStateEntity).find({
                where: {workflowRunId: In(owners), workflowName: selector.workflowName, stepId: selector.stepId, status: 'completed'},
                order: {startedAt: 'ASC', id: 'ASC'}, take: 257,
            });
            if (candidates.length > 256) throw new Error(`Checkpoint capture ${selector.name} exceeds attempt limit.`);
            const executed = candidates.filter((row) => readStepStateOutcome(row.metadataJson) !== 'skipped');
            const selected = selector.occurrence === 'first' ? executed[0] : executed[executed.length - 1];
            if (selected === undefined) throw new Error(`Checkpoint capture ${selector.name} has no completed executed step.`);
            const payload = await this.stepStates.getPayloadForStep(selected.workflowRunId, selected.workflowName,
                selected.stepId, 'output', selected.id);
            if (payload === null) throw new Error(`Checkpoint capture ${selector.name} has no persisted output.`);
            captures[selector.name] = {workflowRunId: selected.workflowRunId, workflowName: selector.workflowName,
                stepId: selected.stepId, stepAttemptId: selected.id, startedAt: selected.startedAt.toISOString(),
                output: z.json().parse(payload.value)};
        }
        return EvalWorkflowCheckpointObservationSchema.parse({kind: spec.kind, observedAt: new Date().toISOString(),
            rootRunId, runs, pending, captures});
    }

    async cleanupState(observation: EvalWorkflowCheckpointObservation): Promise<EvalWorkflowCheckpointCleanup> {
        const runs: EvalWorkflowCheckpointCleanup['runs'] = [];
        for (const {runId} of observation.runs) {
            const run = await this.database.getRepository(WorkflowRunEntity).findOneBy({id: runId});
            runs.push({runId, status: run?.status ?? null});
        }
        const rootStatus = runs.find(({runId}) => runId === observation.rootRunId)?.status ?? null;
        const ok = rootStatus === 'cancelled' && runs.every(({status}) => status === 'cancelled' || status === 'completed');
        return {requested: true, ok, rootStatus, runs, error: ok ? null : 'Checkpoint cleanup has not cancelled every active run.'};
    }
}

function parseJson(source: string | null): unknown {
    if (source === null || Buffer.byteLength(source, 'utf8') > 128 * 1024) return null;
    try { return JSON.parse(source) as unknown; } catch { return null; }
}
