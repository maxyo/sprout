import 'reflect-metadata';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Request} from 'express';
import {Test} from '@nestjs/testing';
import {ExecutionContextHost} from '@nestjs/core/helpers/execution-context-host';
import {ForbiddenException, NotFoundException} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {UserService} from '../../../src/features/identity/users/user.service';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {PanelAuthService, PANEL_SESSION_COOKIE, type PanelRequest} from '../../../src/features/panel/auth/panel-auth.service';
import {PanelPasswordService} from '../../../src/features/panel/auth/panel-password.service';
import {PanelPasswordHasher} from '../../../src/features/panel/auth/panel-password-hasher';
import {PanelGlobalAdminGuard} from '../../../src/features/panel/auth/panel-admin.guard';
import {PanelOperationsController} from '../../../src/features/panel/operations/panel-operations.controller';
import {PanelOperationsService} from '../../../src/features/panel/operations/panel-operations.service';
import {PanelAnalyticsController} from '../../../src/features/panel/analytics/panel-analytics.controller';
import {PanelAnalyticsService} from '../../../src/features/panel/analytics/panel-analytics.service';
import {PanelEditingController} from '../../../src/features/panel/editing/panel-editing.controller';
import {PanelWorkflowEditingService} from '../../../src/features/panel/editing/panel-workflow-editing.service';
import {PanelMemoryEditingService} from '../../../src/features/panel/editing/panel-memory-editing.service';
import {PanelEditAuditEntity} from '../../../src/features/panel/editing/panel-editing.entities';
import {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {WorkflowEngineLaunchService} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {DynamicWorkflowCompilerService} from '../../../src/features/workflows/dynamic/dynamic-workflow-compiler.service';
import {WorkflowRunReportViewService} from '../../../src/features/channels/core/workflow-run-report-view.service';
import {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {IntegrationRegistryService} from '../../../src/features/integrations/core/integration-registry.service';
import {IntegrationSetupService} from '../../../src/features/integrations/core/integration-setup.service';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {InstalledSproutPackageRegistry} from '../../../src/features/integrations/packages';
import {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import {HealthService} from '../../../src/platform/health/health.service';
import {ApplicationInfoService} from '../../../src/features/diagnostics/application-info.service';
import {MemoryService} from '../../../src/features/memory/memory.service';
import {RunEntity} from '../../../src/platform/persistence/entities/run.entity';
import {PanelSessionRecordEntity} from '../../../src/features/panel/analytics/panel-usage.entity';
import {createApprovalTestMetrics} from '../approvals/approval-test-metrics';
import {ToolCallLogEntity} from '../../../src/platform/persistence/entities/tool-call-log.entity';
import {createAppConfig} from '../../helpers/config.helper';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';

async function fixture() {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES, migrations: [databaseMigrationGlob()], migrationsRun: true, synchronize: false}).initialize();
    await db.getRepository(TeamEntity).insert([{teamId: 'alpha', name: 'Alpha'}, {teamId: 'beta', name: 'Beta'}]);
    for (const team of ['alpha', 'beta']) {
        for (const role of ['admin', 'owner', 'user'] as const) {
            const userId = `${role}-${team}`;
            await db.getRepository(UserEntity).insert({userId, teamId: team, role});
            await db.getRepository(UserIdentityEntity).insert({userId, channel: 'slack', externalId: userId});
        }
    }
    const teams = new TeamService(db.getRepository(TeamEntity)); await teams.onModuleInit();
    const users = new UserService(db.getRepository(UserEntity), createAppConfig(), new UserIdentityService(db.getRepository(UserIdentityEntity)), teams);
    const auth = new PanelAuthService(createAppConfig({panelEnabled: true, panelPublicUrl: 'http://localhost:3100'}), db, users, new PanelPasswordService(db, new PanelPasswordHasher()));
    const workflows = new WorkflowRunService(db.getRepository(WorkflowRunEntity));
    const approvals = new ApprovalService(db, createApprovalTestMetrics());
    const memoryCalls: unknown[] = [];
    const module = await Test.createTestingModule({providers: [
        PanelOperationsService, PanelWorkflowEditingService, PanelMemoryEditingService,
        {provide: ApprovalService, useValue: approvals},
        {provide: DataSource, useValue: db}, {provide: TeamService, useValue: teams}, {provide: WorkflowRunService, useValue: workflows},
        {provide: MemoryService, useValue: {correct: async (input: unknown, context: unknown) => {memoryCalls.push({input, context}); return {changed: true};}}},
        ...[WorkflowCatalogRegistryService, WorkflowEngineLaunchService, WorkflowRunReportViewService, WorkflowInteractionService, ScheduledWorkflowService, IntegrationConnectionService, IntegrationRegistryService, IntegrationSetupService, IntegrationCredentialService, HealthService, ApplicationInfoService, DynamicWorkflowCompilerService, InstalledSproutPackageRegistry, AgentConfigService].map((provide) => ({provide, useValue: {}})),
    ]}).compile();
    const operations = new PanelOperationsController(module.get(PanelOperationsService));
    const editing = new PanelEditingController(module.get(PanelWorkflowEditingService), module.get(PanelMemoryEditingService), module.get(WorkflowEngineLaunchService));
    const analytics = new PanelAnalyticsController(new PanelAnalyticsService(db));
    const tokens = new Map<string, string>();
    async function request(userId: string): Promise<PanelRequest> {
        let token = tokens.get(userId);
        if (token === undefined) {
            const url = new URL(await auth.issueLoginLink({channel: 'slack', userId, externalUserId: userId, channelId: `D-${userId}`, tenantId: 'workspace', threadId: null, isDirectMessage: true}));
            const loginToken = new URLSearchParams(url.hash.slice(1)).get('token'); assert.ok(loginToken);
            token = (await auth.exchange(loginToken)).token; tokens.set(userId, token);
        }
        const headers: Record<string, string> = {cookie: `${PANEL_SESSION_COOKIE}=${token}`};
        const req = {method: 'GET', get: (key: string) => headers[key.toLowerCase()]} as Request;
        return Object.assign(req, {panelPrincipal: await auth.authenticate(req)});
    }
    async function run(teamId: string, scope: 'personal' | 'team' = 'personal') {
        return db.getRepository(WorkflowRunEntity).save(db.getRepository(WorkflowRunEntity).create(catalogWorkflowRunFixture({id: randomUUID(), scope, ownerUserId: scope === 'personal' ? `user-${teamId}` : null, createdByUserId: `user-${teamId}`, direction: scope === 'team' ? teamId : null, attributionTeamId: teamId, outputsJson: JSON.stringify({team: teamId, confidential: 'retained output'})})));
    }
    return {db, module, request, run, operations, editing, analytics, workflows, auth, memoryCalls, approvals};
}

void test('DB-authenticated three-role two-team matrix scopes run lists, outputs and analytics', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const alpha = await f.run('alpha'); const beta = await f.run('beta');
    for (const team of ['alpha', 'beta']) for (const role of ['admin', 'owner', 'user']) {
        const request = await f.request(`${role}-${team}`);
        const directory = await f.operations.users(request, {});
        assert.equal(directory.total, role === 'admin' ? 6 : 3);
        assert.ok(directory.items.some((member) => member.role === 'owner'));
        const list = await f.operations.runs(request, {});
        assert.deepEqual(list.items.map((run) => run.id).sort(), (role === 'admin' ? [alpha.id, beta.id] : [team === 'alpha' ? alpha.id : beta.id]).sort());
        for (const target of [alpha, beta]) {
            if (role === 'admin' || target.attributionTeamId === team) {
                const payload = await f.operations.runPayload(request, {id: target.id}, {});
                assert.ok(JSON.stringify(payload).includes('retained output'));
            } else await assert.rejects(f.operations.runPayload(request, {id: target.id}, {}), NotFoundException);
        }
        if (role !== 'admin') {
            await assert.rejects(f.operations.runs(request, {teamId: team === 'alpha' ? 'beta' : 'alpha'}), ForbiddenException);
            assert.throws(() => f.analytics.summary({teamId: team === 'alpha' ? 'beta' : 'alpha'}, request), ForbiddenException);
        }
        assert.equal((await f.analytics.summary({}, request)).workflows.total, role === 'admin' ? 2 : 1);
        const guard = new PanelGlobalAdminGuard(f.auth);
        if (role === 'admin') assert.equal(await guard.canActivate(new ExecutionContextHost([request])), true);
        else await assert.rejects(guard.canActivate(new ExecutionContextHost([request])), ForbiddenException);
    }
});

void test('personal author history survives transfer without sharing old history with new teammates', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const personal = await f.run('alpha'); const teamRun = await f.run('alpha', 'team');
    await f.request('user-alpha');
    await f.db.getRepository(UserEntity).update({userId: 'user-alpha'}, {teamId: 'beta'});
    const author = await f.request('user-alpha');
    assert.equal(author.panelPrincipal?.teamId, 'beta');
    await f.operations.runPayload(author, {id: personal.id}, {});
    await assert.rejects(f.operations.runPayload(author, {id: teamRun.id}, {}), NotFoundException);
    await assert.rejects(f.operations.runPayload(await f.request('owner-beta'), {id: personal.id}, {}), NotFoundException);
    await f.operations.runPayload(await f.request('owner-alpha'), {id: personal.id}, {});
    const list = await f.operations.runs(author, {});
    assert.deepEqual(list.items.map((run) => run.id), [personal.id]);
    await f.db.getRepository(UserEntity).update({userId: 'user-alpha'}, {active: false});
    await assert.rejects(f.request('user-alpha'), ForbiddenException);
    const revoked = await f.db.getRepository(UserEntity).findOneByOrFail({userId: 'user-alpha'});
    assert.equal(f.workflows.canInspectFullOutput(revoked, personal), false);
});

void test('ordinary members edit shared drafts and memory; tampered teams and draft IDs are denied', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const user = await f.request('user-alpha'); const other = await f.request('user-beta');
    const draft = await f.editing.create({teamId: 'alpha', name: 'shared-workflow', yaml: 'name: shared-workflow', origin: {type: 'managed'}}, user);
    const foreign = await f.editing.create({teamId: 'beta', name: 'foreign-workflow', yaml: 'name: foreign-workflow', origin: {type: 'managed'}}, other);
    const updated = await f.editing.update({id: draft.id}, {name: draft.name, yaml: 'name: updated', expectedRevision: 1}, user);
    assert.equal(updated.revision, 2);
    await assert.rejects(f.editing.get({id: foreign.id}, user), ForbiddenException);
    await assert.rejects(f.editing.update({id: foreign.id}, {name: foreign.name, yaml: 'tampered', expectedRevision: 1}, user), ForbiddenException);
    assert.throws(() => f.editing.create({teamId: 'beta', name: 'tampered', yaml: 'x'}, user), ForbiddenException);
    const mutation = {operation: 'correct', teamId: 'alpha', input: {entity: 'Note', id: 'note-1', expectedVersion: 1, data: {title: 'Updated'}, reason: 'changed'}};
    await f.editing.mutateMemory(mutation, user);
    assert.equal(f.memoryCalls.length, 1);
    assert.throws(() => f.editing.mutateMemory({...mutation, teamId: 'beta'}, user), ForbiddenException);
    assert.equal(f.memoryCalls.length, 1);
    const audit = await f.db.getRepository(PanelEditAuditEntity).findOneByOrFail({operation: 'memory.correct'});
    assert.equal(audit.actorUserId, 'user-alpha'); assert.equal(audit.teamId, 'alpha');
});

void test('session detail independently scopes run messages when a provider session spans teams', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const now = new Date();
    await f.db.getRepository(PanelSessionRecordEntity).insert({id: 'shared-provider-session', provider: 'codex', model: 'test', runtimeMode: 'api', usage: 'agent', agent: 'assistant', userId: 'user-alpha', teamId: 'alpha', createdAt: now, expiresAt: new Date(now.getTime() + 60_000), retainedUntil: new Date(now.getTime() + 86_400_000)});
    for (const teamId of ['alpha', 'beta']) await f.db.getRepository(RunEntity).insert({agent: 'assistant', mode: 'direct', status: 'completed', sessionId: 'shared-provider-session', principalUserId: `user-${teamId}`, teamId, prompt: `${teamId}-private-prompt`, response: `${teamId}-private-response`, createdAt: now});
    const response = await f.analytics.session('shared-provider-session', {}, await f.request('user-alpha'));
    assert.ok(JSON.stringify(response).includes('alpha-private-prompt'));
    assert.equal(JSON.stringify(response).includes('beta-private'), false);
    assert.equal(response.total, 1);
    await assert.rejects(f.analytics.session('shared-provider-session', {}, await f.request('user-beta')), NotFoundException);
});

void test('tampered approval and tool IDs cannot expose a foreign team after author transfer', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const personal = await f.run('alpha'); const teamRun = await f.run('alpha', 'team');
    const approvals: string[] = [];
    for (const run of [personal, teamRun]) {
        const authorization = await f.approvals.authorize({originKind: 'workflow', level: 'normal', subject: {kind: 'tool', key: run.id, actionName: 'read-team', args: {}, capabilityDigest: 'cap', policyDigest: 'policy', workflowRunId: run.id}, policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']}, requester: {userId: 'user-alpha'}, approverConstraints: {userIds: ['user-alpha'], requireRequesterMatch: true}, display: {confidential: 'approval contents'}});
        assert.equal(authorization.authorized, false);
        if (authorization.authorized) throw new Error('Expected approval wait.');
        approvals.push(authorization.waitRequestId);
    }
    const tool = await f.db.getRepository(ToolCallLogEntity).save({workflowRunId: teamRun.id, agentName: 'fixture', toolName: 'secret-tool', status: 'success', params: '{"private":"alpha"}', response: '{"private":"alpha-response"}'});
    const alpha = await f.request('user-alpha');
    assert.ok(JSON.stringify(await f.operations.approval(alpha, {id: approvals[1]})).includes('approval contents'));
    const beta = await f.request('user-beta');
    assert.equal((await f.operations.toolCalls(beta, {workflowRunId: teamRun.id})).total, 0);
    await assert.rejects(f.operations.toolPayload(beta, {id: String(tool.id)}, {field: 'response'}), NotFoundException);
    await f.db.getRepository(UserEntity).update({userId: 'user-alpha'}, {teamId: 'beta'});
    const transferred = await f.request('user-alpha');
    await assert.rejects(f.operations.approval(transferred, {id: approvals[1]}), NotFoundException);
    const teamApprovalId = approvals[1]; assert.ok(teamApprovalId);
    assert.equal(await f.approvals.getRequest(teamApprovalId, {userId: 'user-alpha', externalUserId: 'user-alpha', channel: 'slack', teamId: 'alpha'}), 'forbidden');
    assert.equal(await f.approvals.resolve(teamApprovalId, 'approve', {userId: 'user-alpha', externalUserId: 'user-alpha', channel: 'slack', teamId: 'alpha'}, 'transferred-channel-callback'), 'forbidden');
    assert.ok(JSON.stringify(await f.operations.approval(transferred, {id: approvals[0]})).includes('approval contents'));
    await assert.rejects(f.operations.toolPayload(transferred, {id: String(tool.id)}, {field: 'params'}), NotFoundException);
});

void test('workflow tool history prefers immutable workflow team over an agent team and preserves personal author access', async (t) => {
    const f = await fixture(); t.after(async () => {await f.module.close(); await f.db.destroy();});
    const workflow = await f.run('alpha');
    const agent = await f.db.getRepository(RunEntity).save({agent: 'fixture', mode: 'direct', status: 'completed', teamId: 'beta', workflowRunId: workflow.id, principalUserId: 'user-alpha'});
    const calls = [];
    for (const workflowRunId of [workflow.id, null]) calls.push(await f.db.getRepository(ToolCallLogEntity).save({runId: agent.id, workflowRunId, agentName: 'fixture', toolName: 'private-tool', status: 'success', params: '{"private":"original-team"}', response: '{"result":"original-team"}'}));
    const other = await f.request('user-beta');
    assert.equal((await f.operations.toolCalls(other, {agentRunId: agent.id})).total, 0);
    for (const call of calls) await assert.rejects(f.operations.toolPayload(other, {id: String(call.id)}, {field: 'params'}), NotFoundException);
    const oldTeam = await f.request('owner-alpha');
    assert.equal((await f.operations.toolCalls(oldTeam, {workflowRunId: workflow.id})).total, 2);
    await f.db.getRepository(UserEntity).update({userId: 'user-alpha'}, {teamId: 'beta'});
    const author = await f.request('user-alpha');
    assert.equal((await f.operations.toolCalls(author, {workflowRunId: workflow.id})).total, 2);
    for (const call of calls) assert.ok(JSON.stringify(await f.operations.toolPayload(author, {id: String(call.id)}, {field: 'response'})).includes('original-team'));
});
