import {Injectable} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {UserService} from '../features/identity/users/user.service';
import {TeamService} from '../features/identity/users/team.service';
import {MemoryService} from '../features/memory/memory.service';
import {MemoryCandidateBatchEnvelopeSchema} from '../features/memory/memory-candidate';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';
import {
    EvalWorkflowMemoryFixtureRequestSchema,
    EvalWorkflowMemoryFixtureResponseSchema,
    type EvalWorkflowMemoryFixtureRequest,
    type EvalWorkflowMemoryFixtureResponse,
} from './eval-workflow-memory-fixture.schemas';

@Injectable()
export class EvalWorkflowMemoryFixtureService {
    constructor(
        private readonly memory: MemoryService,
        private readonly users: UserService,
        private readonly teams: TeamService,
        private readonly database: DataSource,
    ) {}

    async provision(raw: EvalWorkflowMemoryFixtureRequest): Promise<EvalWorkflowMemoryFixtureResponse> {
        const request = EvalWorkflowMemoryFixtureRequestSchema.parse(raw);
        const existing = await this.users.findByUserId(request.userId);
        if (existing !== null && existing.teamId !== request.teamId) {
            throw new Error('Memory fixture principal does not own the requested eval team.');
        }
        const launched = await this.database.getRepository(WorkflowRunEntity).findOne({
            select: {id: true},
            where: [{id: request.runId}, {ownerUserId: request.userId}, {createdByUserId: request.userId}],
        });
        if (launched !== null) throw new Error('Memory fixtures must be provisioned before the principal starts a workflow.');
        await this.teams.ensureSystemTeam(request.teamId);
        const principal = await this.users.getOrCreateCanonical(request.userId, undefined, request.teamId);
        if (principal.teamId !== request.teamId) throw new Error('Memory fixture principal changed team.');
        const batch = MemoryCandidateBatchEnvelopeSchema.parse({candidates: request.seed.candidates});
        const result = await this.memory.rememberForWorkflow({
            ...batch,
            ...(request.seed.intent === undefined ? {} : {intent: request.seed.intent}),
        }, {
            userId: request.userId, teamId: request.teamId,
            origin: {kind: 'workflow', workflowName: 'eval-memory-fixture', runId: request.runId, stepId: 'seed'},
            idempotencyKey: `eval-memory-fixture:${request.runId}`,
        });
        return EvalWorkflowMemoryFixtureResponseSchema.parse({
            kind: 'workflow_memory_fixture', runId: request.runId, userId: request.userId, teamId: request.teamId,
            memoryDefinitionDigest: result.memoryDefinitionDigest,
            entries: result.entries.map(({entity, id, action}) => ({entity, id, action})),
        });
    }
}
