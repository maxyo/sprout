import {BadRequestException, ConflictException, Injectable, NotFoundException} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {TeamAccessService} from '../../identity/users/team-access.service';
import {IntegrationConnectionService, IntegrationConnectionServiceError} from '../../identity/users/integration-connection.service';
import {IntegrationConnectionRepositoryError, type InternalIntegrationConnectionRecord} from '../../identity/users/integration-connection.repository';
import {IntegrationCredentialService} from '../../identity/auth/integration-credential.service';
import {IntegrationRegistryService, IntegrationSetupService} from '../../integrations/core';
import {IntegrationInvocationService, InvocationHistoryQuerySchema} from '../../integrations/audit/integration-invocation.service';
import {PanelSetupBodySchema, PanelSetupFormSchema} from '../operations/panel-operations.contracts';
import * as c from './panel-connections.contracts';

@Injectable()
export class PanelConnectionsService {
    private readonly preparations = new Map<string, {actorUserId: string; teamId: string; provider: string; expiresAt: number}>();
    constructor(
        private readonly access: TeamAccessService,
        private readonly connections: IntegrationConnectionService,
        private readonly credentials: IntegrationCredentialService,
        private readonly setup: IntegrationSetupService,
        private readonly registry: IntegrationRegistryService,
        private readonly history: IntegrationInvocationService,
        private readonly dataSource: DataSource,
    ) {}

    async list(actorUserId: string, teamId: string) {
        const actor = await this.access.requireTeam(actorUserId, teamId);
        const rows = await this.connections.listTeamMetadata(teamId, connectionAccess(actor));
        return {items: rows.map(summary), total: rows.length};
    }

    async update(actorUserId: string, teamId: string, connectionRef: string, body: z.infer<typeof c.TeamConnectionPatchSchema>) {
        const actor = await this.access.requireTeam(actorUserId, teamId, 'manage');
        const existing = await this.findManaged(actor, teamId, connectionRef);
        const {expectedUpdatedAt, ...changes} = body;
        if (changes.config) {
            const schema = this.registry.get(existing.provider)?.configSchema;
            if (!schema || !schema.safeParse(changes.config).success) throw new BadRequestException('Invalid provider configuration.');
        }
        return this.conflict(async () => summary(await this.connections.update(
            {provider: existing.provider, scope: existing.scope, connectionRef}, new Date(expectedUpdatedAt), changes, connectionAccess(actor),
        )));
    }

    async remove(actorUserId: string, teamId: string, connectionRef: string, expectedUpdatedAt: string) {
        const actor = await this.access.requireTeam(actorUserId, teamId, 'manage');
        const existing = await this.findManaged(actor, teamId, connectionRef);
        await this.conflict(() => this.connections.remove({provider: existing.provider, scope: existing.scope, connectionRef}, connectionAccess(actor), new Date(expectedUpdatedAt)));
        return {ok: true as const};
    }

    async providers(actorUserId: string, teamId: string) {
        await this.access.requireTeam(actorUserId, teamId, 'manage');
        const items = [...this.setup.listSetupTargets(true)];
        return {items, total: items.length};
    }

    async form(actorUserId: string, teamId: string, provider: string) {
        await this.access.requireTeam(actorUserId, teamId, 'manage');
        return safeForm(this.setup.describeForm(provider, true));
    }

    async prepare(actorUserId: string, teamId: string, provider: string, body: z.infer<typeof PanelSetupBodySchema>) {
        await this.access.requireTeam(actorUserId, teamId, 'manage');
        const form = await this.setup.prepareForm(provider, new Map(Object.entries(body.values)));
        for (const [id, preparation] of this.preparations) if (preparation.expiresAt < Date.now()) this.preparations.delete(id);
        if (form.preparationId) this.preparations.set(form.preparationId, {actorUserId, teamId, provider, expiresAt: Date.now() + 15 * 60 * 1_000});
        return safeForm(form);
    }

    async connect(actorUserId: string, teamId: string, provider: string, body: z.infer<typeof c.TeamConnectionSetupSchema>) {
        const actor = await this.access.requireTeam(actorUserId, teamId, 'manage');
        if (body.connectionRef) {
            const existing = await this.findManaged(actor, teamId, body.connectionRef);
            if (existing.provider !== provider) throw new NotFoundException('Connection not found.');
        }
        const answers = new Map(Object.entries(body.values));
        if (body.preparationId) {
            const preparation = this.preparations.get(body.preparationId);
            if (!preparation || preparation.actorUserId !== actorUserId || preparation.teamId !== teamId || preparation.provider !== provider || preparation.expiresAt < Date.now()) {
                throw new BadRequestException('Connection setup expired or belongs to another actor or team.');
            }
            this.preparations.delete(body.preparationId);
        }
        const submission = body.preparationId
            ? this.setup.readPreparedSubmission(provider, body.preparationId, answers)
            : this.setup.readSubmission(provider, answers, {}, true);
        return this.conflict(() => this.credentials.connectTeam(actorUserId, provider, submission.config, submission.credential, {
            teamId, connectionAlias: submission.connectionAlias, capabilities: body.capabilities, grants: body.grants,
            ...(body.connectionRef ? {connectionRef: body.connectionRef, expectedUpdatedAt: body.expectedUpdatedAt} : {}),
        }, `panel:${body.idempotencyKey}`));
    }

    async invocations(actorUserId: string, teamId: string, query: z.infer<typeof InvocationHistoryQuerySchema>) {
        await this.access.requireTeam(actorUserId, teamId);
        return this.history.list(teamId, query);
    }

    async changes(actorUserId: string, teamId: string, query: z.infer<typeof InvocationHistoryQuerySchema>) {
        await this.access.requireTeam(actorUserId, teamId);
        const where = ['teamId = ?']; const parameters: (string | number)[] = [teamId];
        for (const key of ['connectionRef', 'provider', 'actorUserId'] as const) if (query[key]) { where.push(`${key} = ?`); parameters.push(query[key]); }
        if (query.from) { where.push('createdAt >= ?'); parameters.push(query.from); }
        if (query.to) { where.push('createdAt < ?'); parameters.push(query.to); }
        const rawCount: unknown = await this.dataSource.query(`SELECT count(*) AS total FROM integration_connection_changes WHERE ${where.join(' AND ')}`, parameters);
        const rows: unknown = await this.dataSource.query(`SELECT * FROM integration_connection_changes WHERE ${where.join(' AND ')} ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`, [...parameters, query.limit, query.offset]);
        const items = z.array(z.record(z.string(), z.unknown())).parse(rows).map(row => c.TeamConnectionChangeSchema.parse({...row, changedFields: JSON.parse(z.string().parse(row.changedFieldsJson)) as unknown}));
        return {items, total: z.array(z.object({total: z.number()})).parse(rawCount)[0]?.total ?? 0};
    }

    private async findManaged(actor: Awaited<ReturnType<TeamAccessService['requireUser']>>, teamId: string, connectionRef: string) {
        const rows = await this.connections.listManaged({kind: 'team', id: teamId}, connectionAccess(actor));
        const existing = rows.find(row => row.connectionRef === connectionRef);
        if (!existing) throw new NotFoundException('Connection not found.');
        return existing;
    }

    private async conflict<T>(execute: () => Promise<T>): Promise<T> {
        try { return await execute(); } catch (error) {
            if (error instanceof IntegrationConnectionServiceError || error instanceof IntegrationConnectionRepositoryError) {
                if (error.code === 'connection_conflict' || error.code === 'connection_unavailable') throw new ConflictException('Connection changed. Reload before editing.');
            }
            throw error;
        }
    }
}

function connectionAccess(actor: Awaited<ReturnType<TeamAccessService['requireUser']>>) {
    return {callerUserId: actor.userId, callerTeamId: actor.teamId, callerRole: actor.role, isGlobalAdmin: actor.role === 'admin'};
}
function summary(record: InternalIntegrationConnectionRecord) {
    return c.TeamConnectionSchema.parse({connectionRef: record.connectionRef, connectionAlias: record.normalizedAlias, provider: record.provider,
        teamId: record.scope.id, state: record.state, capabilities: record.capabilities, grants: record.grants, packageBinding: record.packageBinding,
        updatedAt: record.updatedAt.toISOString(), createdAt: record.createdAt.toISOString()});
}
function safeForm(form: ReturnType<IntegrationSetupService['describeForm']>) {
    return PanelSetupFormSchema.parse({...form, fields: form.fields.map(field => ({...field, defaultValue: field.secret ? null : field.defaultValue ?? null}))});
}
