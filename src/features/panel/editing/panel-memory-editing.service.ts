import {randomUUID} from 'node:crypto';
import {BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException} from '@nestjs/common';
import {DataSource, Like} from 'typeorm';
import {z} from 'zod';
import {TeamService} from '../../identity/users/team.service';
import {MemoryService} from '../../memory/memory.service';
import {MemoryAccessDeniedError, MemoryHistoryUnavailableError, MemoryRequestError, MemoryUnavailableError} from '../../memory/memory.contracts';
import {withAdministratorMemoryContext} from '../../memory/memory-administrator-context';
import {PanelMemoryMutationSchema, PanelMemoryMutationResultSchema, PanelMemoryQuerySchema, PanelMemoryResponseSchema, PanelMemoryDetailQuerySchema, PanelMemoryDetailSchema, PanelMemoryAuditSchema} from './panel-editing.contracts';
import {PanelEditAuditEntity} from './panel-editing.entities';
import {editAudit} from './panel-workflow-editing.service';

@Injectable()
export class PanelMemoryEditingService {
    constructor(private readonly memory: MemoryService, private readonly teams: TeamService, private readonly dataSource: DataSource) {}

    async list(input: z.infer<typeof PanelMemoryQuerySchema>, actorUserId: string) {
        if (input.asOf !== undefined && input.query) throw new BadRequestException('Recorded snapshots cannot be combined with search.');
        await this.teams.require(input.teamId);
        const context = {userId: actorUserId, teamId: input.teamId};
        return withAdministratorMemoryContext({actorUserId, teamId: input.teamId, auditId: randomUUID()}, async () => {
            const request = {limit: input.limit, ...(input.entity === undefined ? {} : {entities: [input.entity]}), ...(input.asOf === undefined ? {} : {asOf: input.asOf})};
            const items = input.query && input.asOf === undefined
                ? await this.memory.search({...request, query: input.query}, context)
                : await this.memory.list(request, context);
            const catalog = input.includeCatalog === 'true' ? await this.memory.describe(context) : null;
            return PanelMemoryResponseSchema.parse(JSON.parse(JSON.stringify({items, catalog})));
        }).catch(rethrowPanelMemoryError);
    }

    async detail(input: z.infer<typeof PanelMemoryDetailQuerySchema>, actorUserId: string) {
        await this.teams.require(input.teamId);
        const context = {userId: actorUserId, teamId: input.teamId};
        return withAdministratorMemoryContext({actorUserId, teamId: input.teamId, auditId: randomUUID()}, async () => {
            const node = (await this.memory.get({entity: input.entity, ids: [input.id]}, context)).at(0);
            const neighbors = node === undefined ? [] : await this.memory.neighbors({entity: input.entity, id: input.id, limit: 101}, context);
            return PanelMemoryDetailSchema.parse({node: node ?? null, neighbors: neighbors.slice(0, 100), neighborLimit: 100, truncated: neighbors.length > 100});
        }).catch(rethrowPanelMemoryError);
    }

    async audit(teamId: string) {
        await this.teams.require(teamId);
        const items = await this.dataSource.getRepository(PanelEditAuditEntity).find({where: {teamId, operation: Like('memory.%')}, order: {createdAt: 'DESC'}, take: 100});
        return PanelMemoryAuditSchema.parse({items: items.map((item) => ({id: item.id, actorUserId: item.actorUserId, operation: item.operation,
            target: item.target, status: item.status, createdAt: item.createdAt.toISOString(), completedAt: item.completedAt?.toISOString() ?? null}))});
    }

    async mutate(body: z.infer<typeof PanelMemoryMutationSchema>, actorUserId: string) {
        const input = PanelMemoryMutationSchema.parse(body);
        await this.teams.require(input.teamId);
        const audit = editAudit(actorUserId, input.teamId, `memory.${input.operation}`,
            'id' in input.input ? `${input.input.entity}:${input.input.id}` : 'batch', input);
        audit.status = 'pending';
        audit.completedAt = null;
        await this.dataSource.getRepository(PanelEditAuditEntity).save(audit);
        const context = {userId: actorUserId, teamId: input.teamId};
        let applied = false;
        try {
            const result = await withAdministratorMemoryContext({actorUserId, teamId: input.teamId, auditId: audit.id,
                ...('expectedVersion' in input.input ? {expectedVersion: input.input.expectedVersion} : {})}, async () => {
                switch (input.operation) {
                    case 'correct': return this.memory.correct(input.input, context);
                    case 'forget': return this.memory.forget(input.input, context);
                    case 'remember': return this.memory.remember(input.input, context);
                    case 'adopt': return this.memory.adoptAsAdministrator(input.input, context);
                }
            });
            applied = true;
            await this.dataSource.getRepository(PanelEditAuditEntity).update({id: audit.id}, {status: 'completed', completedAt: new Date()});
            return PanelMemoryMutationResultSchema.parse({auditId: audit.id, result: JSON.parse(JSON.stringify(result)) as unknown});
        } catch (error) {
            await this.dataSource.getRepository(PanelEditAuditEntity).update({id: audit.id}, {status: applied ? 'recovery_required' : 'failed', completedAt: new Date()});
            rethrowPanelMemoryError(error);
        }
    }
}

function rethrowPanelMemoryError(error: unknown): never {
    if (error instanceof MemoryRequestError && error.message.includes('version changed')) throw new ConflictException(error.message);
    if (error instanceof MemoryRequestError) throw new BadRequestException(error.message);
    if (error instanceof MemoryAccessDeniedError) throw new ForbiddenException(error.message);
    if (error instanceof MemoryHistoryUnavailableError) throw new ConflictException('Записанная история памяти отключена.');
    if (error instanceof MemoryUnavailableError) throw new ServiceUnavailableException('Память временно недоступна.');
    throw error;
}
