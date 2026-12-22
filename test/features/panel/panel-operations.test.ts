import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {BadRequestException, ConflictException, ForbiddenException, NotFoundException, PayloadTooLargeException} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {GUARDS_METADATA} from '@nestjs/common/constants';
import {PanelOperationsService, panelManagedWorkflowRef, panelRetainedRunGraph} from '../../../src/features/panel/operations/panel-operations.service';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {PanelLaunchBodySchema, PanelProfilePatchBodySchema, PanelScheduleCreateBodySchema, PanelScheduleQuerySchema, PanelWorkflowQuerySchema, PanelToolCallQuerySchema, PanelToolPayloadQuerySchema, PanelRunQuerySchema} from '../../../src/features/panel/operations/panel-operations.contracts';
import {JsonTextRangeSchema} from '../../../src/shared/contracts/json-text-page';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {PanelEditAuditEntity} from '../../../src/features/panel/editing/panel-editing.entities';
import {WorkflowActionSetEntity, WorkflowResultOutboxEntity, WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {WorkflowActionJournalEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowEngineStateConflictError} from '../../../src/features/workflows/engine/state/state-common';
import {WorkflowActionReconciliationWorkerService} from '../../../src/features/workflows/engine/runtime/workflow-action-reconciliation-worker.service';
import {PanelOperationsController} from '../../../src/features/panel/operations/panel-operations.controller';
import {PanelAdminGuard} from '../../../src/features/panel/auth/panel-admin.guard';
import {ToolCallLogEntity} from '../../../src/platform/persistence/entities/tool-call-log.entity';
import {RunEntity} from '../../../src/platform/persistence/entities/run.entity';
import {PanelConversationTurnEntity} from '../../../src/features/panel/analytics/panel-usage.entity';
import type {PanelBotPrincipal, PanelPrincipal} from '../../../src/features/panel/auth/panel-auth.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {WorkflowEngineLaunchError, WorkflowEngineLaunchService} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';
import {WorkflowRunReportViewService} from '../../../src/features/channels/core/workflow-run-report-view.service';
import {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import {ApprovalService, type ApprovalRequestView} from '../../../src/features/approvals/approval.service';
import {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import {ScheduledWorkflowEntity} from '../../../src/features/schedules/entities/scheduled-workflow.entity';
import {serializeScheduleDefinition, type ScheduleDefinition} from '../../../src/features/schedules/schedule-definition';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {IntegrationRegistryService} from '../../../src/features/integrations/core/integration-registry.service';
import {IntegrationSetupService} from '../../../src/features/integrations/core/integration-setup.service';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {HealthService} from '../../../src/platform/health/health.service';
import {ApplicationInfoService} from '../../../src/features/diagnostics/application-info.service';

function principal(): PanelBotPrincipal {
    const user = Object.assign(new UserEntity(), {userId: 'admin', teamId: 'core', role: 'admin' as const, name: 'Operator', active: true, revision: 1});
    const context = {channel: 'slack' as const, userId: user.userId, externalUserId: 'U123', channelId: 'D123', threadId: null, tenantId: 'T123', isDirectMessage: true};
    return {user, userId: user.userId, teamId: user.teamId, channel: 'slack', externalUserId: 'U123', sessionId: randomUUID(), expiresAt: new Date(Date.now() + 60_000), csrfToken: 'csrf', destination: {channel: 'slack', context}, authMethod: 'magic_link', sessionCreatedAt: new Date()};
}

async function fixture(actor: PanelPrincipal, approval?: ApprovalRequestView, schedule?: ScheduledWorkflowEntity, database?: DataSource) {
    const launches: unknown[] = [];
    const decisions: unknown[][] = [];
    const connected: unknown[][] = [];
    const scheduleReads: unknown[][] = [];
    const preparationId = randomUUID();
    const form = {provider: 'gitlab', label: 'GitLab', stage: 'bootstrap', instructions: null, fields: [{path: 'credential.accessToken', label: 'Token', type: 'string', secret: true, required: true, description: null, options: [], defaultValue: 'stored-secret'}]};
    const module = await Test.createTestingModule({providers: [
        PanelOperationsService,
        {provide: DataSource, useValue: database ?? {getRepository: (entity: unknown) => ({
            findOne: async () => null,
            findOneBy: async (where: {id?: string; userId?: string}) => {
                if (entity === UserEntity) return where.userId === actor.userId ? actor.user : null;
                if (entity === WaitRequestEntity && where.id === (approval?.id ?? 'approval')) return {
                    id: where.id, workflowRunId: approval?.workflowRunId ?? 'run', rootWorkflowRunId: approval?.rootWorkflowRunId ?? 'run',
                };
                if (entity === WorkflowRunEntity && where.id === 'run') return catalogWorkflowRunFixture({id: 'run', direction: actor.teamId});
                return null;
            },
        })}},
        {provide: WorkflowCatalogRegistryService, useValue: {}},
        {provide: WorkflowEngineLaunchService, useValue: {launch: (input: unknown) => {launches.push(input); return Promise.resolve({envelope: {runId: 'run-1', status: 'queued'}}); }}},
        {provide: WorkflowRunService, useValue: {canAccess: WorkflowRunService.prototype.canAccess,
            cancelAccessibleRun: () => Promise.resolve({ok: false, error: 'not_running'})}},
        {provide: WorkflowRunReportViewService, useValue: {}},
        {provide: WorkflowInteractionService, useValue: {}},
        {provide: ApprovalService, useValue: {getRequest: () => Promise.resolve(approval ?? 'forbidden'), resolve: (...args: unknown[]) => {decisions.push(args); return Promise.resolve('resolved'); }}},
        {provide: ScheduledWorkflowService, useValue: {
            getForUser: (...args: unknown[]) => {scheduleReads.push(args); return Promise.resolve(schedule === undefined ? null : {schedule, lastRun: null});},
            searchForUser: (...args: unknown[]) => {scheduleReads.push(args); return Promise.resolve({rows: schedule === undefined ? [] : [{schedule, lastRun: null}], total: schedule === undefined ? 0 : 1});},
        }},
        {provide: TeamService, useValue: {}},
        {provide: IntegrationConnectionService, useValue: {listOwnedForProvider: () => Promise.resolve([])}},
        {provide: IntegrationRegistryService, useValue: {}},
        {provide: IntegrationSetupService, useValue: {describeForm: () => form, prepareForm: () => Promise.resolve({...form, stage: 'prepared', preparationId}), readPreparedSubmission: () => ({config: {}, credential: {kind: 'pat', token: 'new-secret'}, connectionAlias: 'primary'})}},
        {provide: IntegrationCredentialService, useValue: {connect: (...args: unknown[]) => {connected.push(args); return Promise.resolve({kind: 'connected', accountId: null}); }}},
        {provide: HealthService, useValue: {}},
        {provide: ApplicationInfoService, useValue: {}},
    ]}).compile();
    return {service: module.get(PanelOperationsService), module, launches, decisions, connected, actor, preparationId, scheduleReads};
}

void test('panel launch binds actor, DM and idempotency rather than accepting client authority', async (t) => {
    const actor = principal();
    const {service, module, launches} = await fixture(actor);
    t.after(() => module.close());
    const key = randomUUID();
    const input = {workflowName: 'research-repository', inputs: {question: 'Explain the code'}, idempotencyKey: key};
    assert.equal(PanelLaunchBodySchema.safeParse({...input, userId: 'other'}).success, false);
    assert.equal(PanelLaunchBodySchema.safeParse({...input, destination: {channelId: 'other'}}).success, false);
    const result = await service.launch(actor, input);
    assert.deepEqual(result, {runId: 'run-1', status: 'queued'});
    assert.deepEqual(launches[0], {workflowName: input.workflowName, userId: actor.userId, teamId: actor.teamId, inputs: input.inputs, integrationConnections: undefined, destination: actor.destination, resultDelivery: 'channel', realtimeReport: true, idempotencyScope: 'panel', idempotencyKey: key});
    await assert.rejects(service.cancel(actor, 'finished-run'), ConflictException);
});

void test('password-only sessions launch without fabricated channel identity and reject delivery-bound actions', async (t) => {
    const actor: PanelPrincipal = {...principal(), authMethod: 'password', destination: null, channel: null, externalUserId: null};
    const {service, module, launches, decisions} = await fixture(actor);
    t.after(() => module.close());
    await service.launch(actor, {workflowName: 'review', inputs: {}, idempotencyKey: randomUUID()});
    assert.deepEqual(launches[0], {workflowName: 'review', userId: actor.userId, teamId: actor.teamId, inputs: {}, integrationConnections: undefined, destination: null, resultDelivery: 'none', realtimeReport: false, idempotencyScope: 'panel', idempotencyKey: (launches[0] as {idempotencyKey: string}).idempotencyKey});
    const requiresBot = (error: unknown) => error instanceof ConflictException && typeof error.getResponse() === 'object' && JSON.stringify(error.getResponse()).includes('requires_bot_context');
    await assert.rejects(service.answer(actor, 'run', {questionSetId: 'q', questionSetRevision: 1, answers: {}}), requiresBot);
    await assert.rejects(service.decide(actor, 'approval', {decision: 'approve', idempotencyKey: randomUUID()}), requiresBot);
    await assert.rejects(service.createSchedule(actor, {name: 'review', workflowName: 'review', scope: 'personal', scheduleKind: 'cron', cronExpression: '* * * * *', timezone: 'UTC', inputs: {}}), requiresBot);
    assert.equal(decisions.length, 0);
});

void test('panel explains unavailable question delivery and preserves unexpected launch failures', async (t) => {
    const actor = principal();
    const {service, module} = await fixture(actor);
    t.after(() => module.close());
    const launcher = module.get(WorkflowEngineLaunchService);
    const input = {workflowName: 'jira-develop', inputs: {issueKey: 'ACME-5897'}, idempotencyKey: randomUUID()};
    launcher.launch = async () => {throw new WorkflowEngineLaunchError('question_delivery_unavailable', 'Internal destination detail');};
    await assert.rejects(service.launch(actor, input), (error: unknown) => {
        assert.ok(error instanceof BadRequestException);
        assert.equal(error.getStatus(), 400);
        const body = error.getResponse();
        assert.equal(typeof body, 'object');
        assert.match(JSON.stringify(body), /question_delivery_unavailable/u);
        assert.match(JSON.stringify(body), /\$panel/u);
        assert.doesNotMatch(JSON.stringify(body), /Internal destination detail/u);
        return true;
    });
    launcher.launch = async () => {throw new WorkflowEngineLaunchError('integration_credentials_unavailable', 'Private connection detail');};
    await assert.rejects(service.launch(actor, input), (error: unknown) => {
        assert.ok(error instanceof BadRequestException);
        assert.match(JSON.stringify(error.getResponse()), /integration_credentials_unavailable/u);
        assert.doesNotMatch(JSON.stringify(error.getResponse()), /Private connection detail/u);
        return true;
    });
    const unexpected = new Error('unexpected');
    launcher.launch = async () => {throw unexpected;};
    await assert.rejects(service.launch(actor, input), error => error === unexpected);
});

void test('panel workflow discovery explicitly includes the administrator team managed versions', async (t) => {
    const actor = principal();
    const {module, service} = await fixture(actor);
    t.after(() => module.close());
    const scopes: unknown[] = [];
    module.get(WorkflowCatalogRegistryService).listActiveWorkflows = async (scope) => {scopes.push(scope); return [];};
    assert.deepEqual(await service.listWorkflows(actor, PanelWorkflowQuerySchema.parse({})), {items: [], total: 0});
    assert.deepEqual(scopes, [{managedTeamId: actor.teamId}]);
});

void test('managed catalog summaries expose typed editor references only for managed definitions', () => {
    const id = randomUUID();
    assert.deepEqual(panelManagedWorkflowRef({managedTeamId: 'core', catalogSnapshotId: `managed:${id}:3`}), {id, version: 3});
    assert.equal(panelManagedWorkflowRef({catalogSnapshotId: `managed:${id}:3`}), null);
    assert.throws(() => panelManagedWorkflowRef({managedTeamId: 'core', catalogSnapshotId: 'snapshot-package'}), ConflictException);
});

void test('admin role never overrides approval responder or conversation constraints', async (t) => {
    const actor = principal();
    const forbidden = await fixture(actor);
    t.after(() => forbidden.module.close());
    await assert.rejects(forbidden.service.decide(actor, 'approval', {decision: 'approve', idempotencyKey: randomUUID()}), ForbiddenException);
    assert.equal(forbidden.decisions.length, 0);
    const view: ApprovalRequestView = {id: 'approval', status: 'active', originKind: 'workflow', workflowRunId: 'run', rootWorkflowRunId: 'run', approvalLevel: 'normal', workflowName: 'workflow', workflowSource: 'catalog', requester: null, approverConstraints: null, display: {token: 'should-redact'}, deliveryReference: {channel: 'slack', context: {...actor.destination.context, channelId: 'different'}}, expiresAt: null};
    const wrongChat = await fixture(actor, view);
    t.after(() => wrongChat.module.close());
    assert.equal((await wrongChat.service.getApproval(actor, view.id)).canResolve, false);
    await assert.rejects(wrongChat.service.decide(actor, view.id, {decision: 'approve', idempotencyKey: randomUUID()}), ForbiddenException);
    assert.equal(wrongChat.decisions.length, 0);
    for (const context of [
        {...actor.destination.context, userId: 'another-user'},
        {...actor.destination.context, externalUserId: 'another-external-user'},
        {...actor.destination.context, isDirectMessage: false},
        {...actor.destination.context, channel: 'telegram'},
    ]) {
        const denied = await fixture(actor, {...view, deliveryReference: {channel: 'slack', context, prompt: {messageTs: '123.456'}}});
        t.after(() => denied.module.close());
        assert.equal((await denied.service.getApproval(actor, view.id)).canResolve, false);
        await assert.rejects(denied.service.decide(actor, view.id, {decision: 'approve', idempotencyKey: randomUUID()}), ForbiddenException);
        assert.equal(denied.decisions.length, 0);
    }
    const allowed = await fixture(actor, {...view, deliveryReference: {...actor.destination, prompt: {messageTs: '123.456', responseUrl: null}, presentation: 'workflow_report', workflowReportRunId: 'run'}});
    t.after(() => allowed.module.close());
    assert.equal((await allowed.service.getApproval(actor, view.id)).canResolve, true);
    await allowed.service.decide(actor, view.id, {decision: 'approve', idempotencyKey: randomUUID()});
    assert.equal(allowed.decisions.length, 1);
    assert.deepEqual(allowed.decisions[0][2], {userId: actor.userId, externalUserId: actor.externalUserId, channel: actor.channel, teamId: actor.teamId, roles: ['admin']});
});

void test('connection forms never expose secret defaults and preparations belong to their browser session', async (t) => {
    const actor = principal();
    const {service, module, connected} = await fixture(actor);
    t.after(() => module.close());
    assert.equal(service.connectionForm('gitlab').fields[0].defaultValue, null);
    const form = await service.prepareConnection(actor, 'gitlab', {values: {url: 'https://gitlab.example'}});
    assert.ok(form.preparationId);
    const body = {preparationId: form.preparationId, values: {'credential.accessToken': 'new-secret'}};
    await assert.rejects(service.connectProvider({...actor, sessionId: randomUUID()}, 'gitlab', body), ForbiddenException);
    assert.equal(connected.length, 0);
    await service.connectProvider(actor, 'gitlab', body);
    assert.equal(connected[0][0], actor.userId);
    await assert.rejects(service.connectProvider(actor, 'gitlab', body), ForbiddenException);
});

void test('reconnecting a credential cannot silently retain a different server configuration', async (t) => {
    const actor = principal();
    const {service, module, connected} = await fixture(actor);
    t.after(() => module.close());
    t.mock.method(module.get(IntegrationConnectionService), 'listOwnedForProvider', () => Promise.resolve([{config: {baseUrl: 'https://original.example'}}]));
    const form = await service.prepareConnection(actor, 'gitlab', {values: {}});
    await assert.rejects(service.connectProvider(actor, 'gitlab', {preparationId: form.preparationId, values: {'credential.accessToken': 'new-secret'}}));
    assert.equal(connected.length, 0);
});

void test('admin forms reject identity mutations and incompatible schedule source fields', () => {
    assert.equal(PanelProfilePatchBodySchema.safeParse({role: 'admin', userId: 'other'}).success, false);
    assert.equal(PanelProfilePatchBodySchema.safeParse({teamId: 'another-team'}).success, false);
    const base = {name: 'Review', workflowName: 'review', scope: 'personal', inputs: {}, timezone: 'UTC'};
    for (const schedule of [
        {scheduleKind: 'cron', cronExpression: '0 9 * * *'},
        {scheduleKind: 'once', runAt: '2030-01-01T00:00:00.000Z'},
        {scheduleKind: 'interval', intervalSeconds: 60},
        {scheduleKind: 'external_trigger', trigger: {provider: 'gitlab', type: 'merge_request.opened'}},
        {scheduleKind: 'workflow_event', trigger: {provider: 'workflow', type: 'workflow.run.completed'}},
    ]) assert.equal(PanelScheduleCreateBodySchema.safeParse({...base, ...schedule}).success, true);
    assert.equal(PanelScheduleCreateBodySchema.safeParse({...base, scheduleKind: 'once', runAt: '2030-01-01T00:00:00.000Z', cronExpression: '* * * * *'}).success, false);
    assert.equal(PanelScheduleCreateBodySchema.safeParse({...base, scheduleKind: 'workflow_event', trigger: {provider: 'gitlab', type: 'workflow.run.completed'}}).success, false);
});

void test('schedule detail preserves each supported timing and event condition through a safe clone contract', async (t) => {
    const actor = principal();
    const startAt = '2030-01-01T09:00:00.000Z';
    const event = {filters: [{path: 'project', op: 'equals', value: 'sprout'}], inputMapping: {issue: {path: 'payload.issue'}}, retryPolicy: null, credentials: null, dryRun: true, audit: null, metadata: {}};
    const sources: ScheduleDefinition['source'][] = [
        {kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Nicosia'},
        {kind: 'once', runAt: startAt, requestedDelaySeconds: null},
        {kind: 'interval', intervalSeconds: 120, startAt, timezone: 'Asia/Nicosia'},
        {kind: 'event', provider: 'gitlab', type: 'merge_request.opened'},
        {kind: 'event', provider: 'workflow', type: 'workflow.run.completed'},
    ];
    for (const source of sources) {
        const definition: ScheduleDefinition = {version: 1, source, action: {kind: 'workflow', workflowName: 'review', inputs: {project: 'sprout', nested: {enabled: true}}, event: source.kind === 'event' ? event : null}, output: {mode: 'none'}};
        const row = scheduleRow(definition);
        const {service, module, scheduleReads} = await fixture(actor, undefined, row);
        t.after(() => module.close());
        const result = await service.getSchedule(actor, row.id);
        assert.equal(result.copyUnavailableReason, null);
        assert.ok(result.definition);
        assert.deepEqual(result.definition.inputs, definition.action.kind === 'workflow' ? definition.action.inputs : {});
        if (result.definition.scheduleKind === 'external_trigger' || result.definition.scheduleKind === 'workflow_event') {
            assert.deepEqual(result.definition.trigger.filters, event.filters);
            assert.deepEqual(result.definition.trigger.inputMapping, event.inputMapping);
            assert.equal(result.definition.trigger.dryRun, true);
        }
        if (result.definition.scheduleKind === 'once') assert.equal(result.definition.runAt, startAt);
        if (result.definition.scheduleKind === 'interval') assert.equal(result.definition.startAt, startAt);
        assert.deepEqual(scheduleReads[0], [actor.userId, row.id]);
        const query = PanelScheduleQuerySchema.parse({workflowName: 'review'});
        await service.listSchedules(actor, query);
        assert.deepEqual(scheduleReads[1], [actor.userId, query]);
    }
});

void test('schedule clone excludes secrets and internal notification actions, preserving original access control', async (t) => {
    const actor = principal();
    const missing = await fixture(actor);
    t.after(() => missing.module.close());
    await assert.rejects(missing.service.getSchedule(actor, 'someone-elses-schedule'), NotFoundException);
    const secret = 'private-password';
    const row = scheduleRow({version: 1, source: {kind: 'cron', expression: '0 9 * * *', timezone: 'UTC'}, action: {kind: 'workflow', workflowName: 'review', inputs: {password: secret}, event: null}, output: {mode: 'none'}});
    const context = await fixture(actor, undefined, row);
    t.after(() => context.module.close());
    const result = await context.service.getSchedule(actor, row.id);
    assert.equal(result.definition, null);
    assert.ok(result.copyUnavailableReason);
    assert.equal(JSON.stringify(result).includes(secret), false);
    row.definitionJson = serializeScheduleDefinition({version: 1, source: {kind: 'event', provider: 'workflow', type: 'workflow.run.completed'}, action: {kind: 'notification', message: 'Finished'}, output: {mode: 'none'}});
    assert.equal((await context.service.getSchedule(actor, row.id)).definition, null);
});

void test('historical run graph uses only its exact retained and digest-verified executable', () => {
    const graph = compileWorkflowDsl({dslVersion: 3, name: 'historical', inputSchema: {type: 'object'}, outputSchema: {type: 'object'},
        agents: {}, steps: {first: {value: {status: 'ready'}}, second: {after: ['first'], value: {status: 'done'}}}, returns: {}});
    const run = {workflowName: graph.name, catalogSnapshotId: 'retained-catalog', launchExecutableDigest: graph.graphDigest,
        executableSnapshotJson: JSON.stringify({contractId: 'sprout://contracts/workflow-executable-snapshot', catalogSnapshotId: 'retained-catalog', graph})};
    assert.deepEqual(panelRetainedRunGraph(run)?.steps.map(({id, dependencies}) => ({id, dependencies})), [{id: 'first', dependencies: []}, {id: 'second', dependencies: ['first']}]);
    assert.equal(panelRetainedRunGraph({...run, executableSnapshotJson: '{}'}), null);
    assert.equal(panelRetainedRunGraph({...run, catalogSnapshotId: 'current-catalog'}), null);
    assert.equal(panelRetainedRunGraph({...run, launchExecutableDigest: 'sha256:changed'}), null);
    assert.equal(panelRetainedRunGraph({...run, executableSnapshotJson: run.executableSnapshotJson.replace('ready', 'tampered')}), null);
});

void test('tool history retains the admin guard and filters exact session, conversation and run relationships', async (t) => {
    const guards: unknown = Reflect.getMetadata(GUARDS_METADATA, PanelOperationsController);
    assert.ok(Array.isArray(guards) && guards.includes(PanelAdminGuard));
    assert.equal(PanelToolCallQuerySchema.safeParse({agentRunId: '1 OR 1=1'}).success, false);
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: true,
        entities: [ToolCallLogEntity, RunEntity, PanelConversationTurnEntity]}).initialize();
    t.after(() => database.destroy());
    const {service, module} = await fixture(principal(), undefined, undefined, database);
    t.after(() => module.close());
    const runs = await database.getRepository(RunEntity).save([
        {agent: 'worker', mode: 'agent' as const, status: 'completed', sessionId: 'session-one', workflowRunId: 'workflow-one'},
        {agent: 'worker', mode: 'agent' as const, status: 'completed', sessionId: 'session-two', workflowRunId: 'workflow-two'},
    ]);
    await database.getRepository(PanelConversationTurnEntity).save({id: randomUUID(), conversationId: 'conversation-one', channel: 'slack', channelId: 'C1', userId: 'admin', teamId: 'core', kind: 'message', status: 'completed', stage: 'done', attempts: 1, agentRunId: runs[0].id, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000)});
    await database.getRepository(ToolCallLogEntity).save([
        {runId: runs[0].id, workflowRunId: null, agentName: 'worker', toolName: 'first', status: 'success', params: JSON.stringify({accessToken: 'private-input', nested: {password: 'hidden'}, safe: 'retained'}), response: JSON.stringify({credentials: {password: 'private-response'}, result: 'ok'}), errorMessage: 'Authorization: Bearer abcdefghijkl12345'},
        {runId: runs[1].id, workflowRunId: 'workflow-two', agentName: 'worker', toolName: 'second', status: 'failure', response: 'x'.repeat(70_000)},
        {runId: null, workflowRunId: 'workflow-direct', agentName: 'workflow', toolName: 'direct', status: 'success', params: 'x'.repeat(1_048_577)},
    ]);
    for (const query of [{sessionId: 'session-one'}, {conversationId: 'conversation-one'}, {workflowRunId: 'workflow-one'}, {agentRunId: runs[0].id}]) {
        const result = await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse(query));
        assert.equal(result.total, 1); assert.equal(result.items[0].toolName, 'first');
        assert.ok(result.items[0].paramsJson?.includes('retained'));
        assert.equal(JSON.stringify(result).includes('private-input'), false);
        assert.equal(JSON.stringify(result).includes('private-response'), false);
        assert.equal(JSON.stringify(result).includes('hidden'), false);
        assert.equal(JSON.stringify(result).includes('abcdefghijkl12345'), false);
    }
    assert.equal((await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse({sessionId: 'session-one', workflowRunId: 'workflow-two'}))).total, 0);
    assert.equal((await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse({conversationId: 'conversation-one', sessionId: 'session-two'}))).total, 0);
    const large = (await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse({workflowRunId: 'workflow-direct'}))).items[0];
    assert.equal(large.paramsJson, null);
    assert.equal(large.paramsBytes, 1_048_577);
    assert.equal(large.paramsOmitted, true);
    const all = await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse({limit: 1, offset: 1}));
    assert.equal(all.total, 3); assert.equal(all.items.length, 1); assert.ok((all.items[0].responseJson?.length ?? 0) <= 64_002);
    const first = (await service.listToolCalls(principal(), PanelToolCallQuerySchema.parse({sessionId: 'session-one'}))).items[0];
    const page = await service.toolPayload(principal(), String(first.id), PanelToolPayloadQuerySchema.parse({field: 'params', pointer: '/safe'}));
    assert.equal(JSON.parse(page.text), 'retained');
    const redacted = await service.toolPayload(principal(), String(first.id), PanelToolPayloadQuerySchema.parse({field: 'params', pointer: '/accessToken'}));
    assert.doesNotMatch(redacted.text, /private-input/u);
    const largePage = await service.toolPayload(principal(), String(large.id), PanelToolPayloadQuerySchema.parse({field: 'params', limitBytes: 1_000}));
    assert.equal(largePage.totalBytes, 1_048_579);
    assert.equal(largePage.nextOffset, 1_000);
    assert.ok(Buffer.byteLength(largePage.text) <= 1_000);
    await database.getRepository(ToolCallLogEntity).update(large.id, {params: 'changed'});
    await assert.rejects(service.toolPayload(principal(), String(large.id), PanelToolPayloadQuerySchema.parse({field: 'params', offset: largePage.nextOffset, digest: largePage.digest})), /changed/u);
});

void test('run lists and summary projections exclude persisted payloads in SQL and payload pages preserve access checks', async (t) => {
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: true, entities: [WorkflowRunEntity, WorkflowRunRelationEntity]}).initialize();
    t.after(() => database.destroy());
    const actor = principal();
    const {service, module} = await fixture(actor, undefined, undefined, database);
    t.after(() => module.close());
    const value = {body: '🌱'.repeat(20_000), password: 'do-not-expose'};
    await database.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({id: 'large-run', outputsJson: JSON.stringify(value)}));
    const queries: string[] = [];
    database.logger.logQuery = sql => {queries.push(sql);};
    const access = module.get(WorkflowRunService);
    access.canAccess = () => true;
    access.canInspectFullOutput = () => true;
    const list = await service.listRuns(principal(), PanelRunQuerySchema.parse({limit: 2}));
    assert.equal(list.total, 1);
    const detail = await service.getRun(actor, 'large-run', {projection: 'summary'});
    assert.equal(detail.outputJson, null);
    assert.equal(detail.graph, null);
    assert.equal(detail.report, null);
    assert.ok(queries.length > 0);
    for (const sql of queries) assert.doesNotMatch(sql, /outputsJson|executableSnapshotJson|callerContextJson|connectionBindingsJson|resultEnvelopeJson/u);
    const page = await service.runPayload(actor, 'large-run', JsonTextRangeSchema.parse({pointer: '/body', limitBytes: 256}));
    assert.ok(page.nextOffset !== null);
    assert.ok(Buffer.byteLength(page.text) <= 256);
    const secret = await service.runPayload(actor, 'large-run', JsonTextRangeSchema.parse({pointer: '/password'}));
    assert.doesNotMatch(secret.text, /do-not-expose/u);
    access.canInspectFullOutput = () => false;
    await assert.rejects(service.runPayload(actor, 'large-run', JsonTextRangeSchema.parse({})), NotFoundException);
    access.canAccess = () => false;
    await assert.rejects(service.getRun(actor, 'large-run', {projection: 'summary'}), NotFoundException);
    access.canAccess = () => true;
    access.canInspectFullOutput = () => true;
    module.get(WorkflowRunReportViewService).build = async () => null;
    await database.query("UPDATE workflow_runs SET outputsJson = printf('%.*c', 16777217, 120) WHERE id = ?", ['large-run']);
    await assert.rejects(service.runPayload(actor, 'large-run', JsonTextRangeSchema.parse({})), PayloadTooLargeException);
    const oversized = await service.getRun(actor, 'large-run');
    assert.deepEqual(JSON.parse(oversized.outputJson ?? ''), {$sproutPayloadUnavailable: {reason: 'size_limit', totalBytes: 16_777_217, limitBytes: 16_777_216}});
});

void test('administrator recovery cancellation is migrated, atomic, fenced and preserves ambiguous evidence without dispatch', async (t) => {
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()], migrationsRun: true}).initialize();
    t.after(() => database.destroy());
    const actor = principal();
    const {service, module} = await fixture(actor, undefined, undefined, database);
    t.after(() => module.close());
    const repo = database.getRepository(WorkflowRunEntity);
    const real = new WorkflowRunService(repo);
    const runtime = module.get(WorkflowRunService);
    runtime.cancelRecoveryRunWithManager = real.cancelRecoveryRunWithManager.bind(real);
    runtime.cancelAccessibleRun = real.cancelAccessibleRun.bind(real);
    const id = 'recovery-to-close';
    const at = new Date('2026-09-08T12:00:00Z');
    const recovery = {reason: 'Partial review publication', actionId: 'invoke', reconciliationRequired: true, authoritativeLookup: null};
    const envelope = {runId: id, status: 'recovery_required', output: null,
        error: {code: 'external_action_ambiguous', category: 'provider', message: 'Partial review publication', stepId: 'publication', actionId: 'invoke'}, recovery,
        runtimeMetadata: {catalogSnapshotHash: `sha256:${'a'.repeat(64)}`, workflowGraphHash: `sha256:${'b'.repeat(64)}`, executionEpoch: 2, createdAt: at.toISOString(), startedAt: at.toISOString(), finishedAt: at.toISOString(), durationMs: 0}};
    await repo.save(catalogWorkflowRunFixture({id, status: 'recovery_required', executionEpoch: 4, completionSequence: 1,
        startedAt: at, finishedAt: at, lockExpiresAt: at, resultEnvelopeJson: JSON.stringify(envelope), recoveryJson: JSON.stringify(recovery), error: 'Partial review publication'}));
    const journal = await database.getRepository(WorkflowActionJournalEntity).save({id: randomUUID(), workflowRunId: id,
        executionEpoch: 4, leaseToken: 'lease', stepPathJson: '["publication"]', actionName: 'post_pull_request_review_comments',
        subjectDigest: 'subject', risk: 'mutating', status: 'reconciled', resultJson: '{"outcome":"ambiguous"}', reconciliationJson: '{"state":"settled","outcome":"ambiguous"}'});
    const action = await database.getRepository(WorkflowActionSetEntity).save({id: randomUUID(), workflowRunId: id, stepId: 'publication', ownerKey: 'publication',
        actionDigest: 'digest', approvalLevel: 'none', requestBytesJson: '{}', guardsJson: '[]', status: 'ambiguous', executionEpoch: 4, leaseToken: 'lease', knownContinuationAttempts: 1});
    const outbox = await database.getRepository(WorkflowResultOutboxEntity).save({workflowRunId: id, completionSequence: 1,
        destinationJson: '{}', envelopeJson: JSON.stringify(envelope), status: 'published', publishedAt: at});
    const input = {recoveryResolution: {reason: 'Close abandoned partial review; do not publish its tail.', evidence: [{source: 'GitLab', reference: 'card-bot!162', summary: '20 planned; exact first 6 published and resolved; 14 unpublished.'}]}};
    await assert.rejects(service.cancel(actor, id), BadRequestException);
    const unprivileged = {...actor, user: {...actor.user, role: 'user' as const}};
    await assert.rejects(service.cancel(unprivileged, id, input), ForbiddenException);
    assert.equal((await real.cancelAccessibleRun(actor.user, id)).ok, false);
    const before = await repo.findOneByOrFail({id});
    await service.cancel(actor, id, input);
    const after = await repo.findOneByOrFail({id});
    assert.equal(after.status, 'cancelled'); assert.equal(after.executionEpoch, 5); assert.equal(after.completionSequence, 2);
    assert.notEqual(after.leaseToken, before.leaseToken); assert.ok(after.cancellationRequestedAt); assert.equal(after.recoveryJson, null);
    assert.equal(JSON.parse(after.resultEnvelopeJson).error.code, 'operator_cancelled_recovery');
    const audits = await database.getRepository(PanelEditAuditEntity).find();
    assert.equal(audits.length, 1); assert.equal(audits[0].actorUserId, actor.userId); assert.equal(audits[0].status, 'completed');
    assert.deepEqual(JSON.parse(audits[0].detailsJson ?? '').previousEnvelope, envelope);
    assert.deepEqual(JSON.parse(audits[0].detailsJson ?? '').previousRecovery, recovery);
    assert.deepEqual(JSON.parse(audits[0].detailsJson ?? '').resolution, input.recoveryResolution);
    assert.deepEqual({...await database.getRepository(WorkflowActionJournalEntity).findOneByOrFail({id: journal.id})}, journal);
    assert.deepEqual({...await database.getRepository(WorkflowActionSetEntity).findOneByOrFail({id: action.id})}, action);
    assert.deepEqual((await database.getRepository(WorkflowResultOutboxEntity).find()).map(row => ({...row})), [outbox]);
    assert.deepEqual(await new WorkflowActionReconciliationWorkerService(database, {} as never).pollOnce(), {status: 'idle'});
    await service.cancel(actor, id, input);
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);
    for (const invalidLease of ['2099-01-01T00:00:00.000Z', 'not-a-date']) {
        const leaseId = `lease-${invalidLease}`;
        await repo.save(catalogWorkflowRunFixture({...before, id: leaseId,
            resultEnvelopeJson: JSON.stringify({...envelope, runId: leaseId})}));
        await database.query('UPDATE workflow_runs SET lockExpiresAt = ? WHERE id = ?', [invalidLease, leaseId]);
        await assert.rejects(service.cancel(actor, leaseId, input), /expired.*lease/u);
        assert.equal((await repo.findOneByOrFail({id: leaseId})).status, 'recovery_required');
        assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);
    }
    const leaseRaceId = 'lease-reacquired-before-cancel-update';
    await repo.save(catalogWorkflowRunFixture({...before, id: leaseRaceId,
        resultEnvelopeJson: JSON.stringify({...envelope, runId: leaseRaceId})}));
    runtime.cancelRecoveryRunWithManager = async (manager, user, runId) => {
        const transactionalRepo = manager.getRepository(WorkflowRunEntity);
        const findOneBy = transactionalRepo.findOneBy.bind(transactionalRepo);
        transactionalRepo.findOneBy = async where => {
            const observed = await findOneBy(where);
            await manager.query('UPDATE workflow_runs SET lockExpiresAt = ? WHERE id = ?',
                ['2099-01-01T00:00:00.000Z', runId]);
            return observed;
        };
        try { await real.cancelRecoveryRunWithManager(manager, user, runId); }
        finally { transactionalRepo.findOneBy = findOneBy; }
    };
    await assert.rejects(service.cancel(actor, leaseRaceId, input), /changed before cancellation/u);
    assert.equal((await repo.findOneByOrFail({id: leaseRaceId})).status, 'recovery_required');
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);
    runtime.cancelRecoveryRunWithManager = real.cancelRecoveryRunWithManager.bind(real);
    const raceId = 'changed-recovery';
    await repo.save(catalogWorkflowRunFixture({...before, id: raceId, resultEnvelopeJson: JSON.stringify({...envelope, runId: raceId})}));
    runtime.cancelRecoveryRunWithManager = async () => {throw new WorkflowEngineStateConflictError('Changed recovery fence');};
    await assert.rejects(service.cancel(actor, raceId, input), ConflictException);
    assert.equal((await repo.findOneByOrFail({id: raceId})).status, 'recovery_required');
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);
    runtime.cancelRecoveryRunWithManager = real.cancelRecoveryRunWithManager.bind(real);
    await repo.update(raceId, {status: 'running', recoveryJson: null, error: null, finishedAt: null, lockExpiresAt: new Date(Date.now() + 60_000)});
    await repo.save(catalogWorkflowRunFixture({id: 'active-child', executionEpoch: 1}));
    await database.getRepository(WorkflowRunRelationEntity).save({id: randomUUID(), parentWorkflowRunId: raceId, childWorkflowRunId: 'active-child',
        stepId: 'child', parentExecutionEpoch: 4, childExecutionEpoch: 1, status: 'active'});
    await repo.update(raceId, {status: 'recovery_required', recoveryJson: JSON.stringify(recovery), error: 'Partial review publication', finishedAt: at, lockExpiresAt: at});
    await assert.rejects(service.cancel(actor, raceId, input), /child/u);
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);

    const parentId = 'abandoned-recovery-parent';
    const childId = 'abandoned-recovery-child';
    const childEnvelope = {...envelope, runId: childId, runtimeMetadata: {...envelope.runtimeMetadata, executionEpoch: 4}};
    for (const treeId of [parentId, childId]) {
        await repo.save(catalogWorkflowRunFixture({id: treeId, executionEpoch: 4,
            lockExpiresAt: new Date(Date.now() + 60_000)}));
    }
    const relationRepo = database.getRepository(WorkflowRunRelationEntity);
    const relation = await relationRepo.save({id: randomUUID(), parentWorkflowRunId: parentId, childWorkflowRunId: childId,
        stepId: 'research', parentExecutionEpoch: 4, childExecutionEpoch: 4, status: 'active'});
    for (const treeId of [parentId, childId]) {
        await repo.update(treeId, {status: 'recovery_required', completionSequence: 1, startedAt: at, finishedAt: at,
            lockExpiresAt: at, resultEnvelopeJson: JSON.stringify(treeId === childId ? childEnvelope : {...envelope, runId: treeId}),
            recoveryJson: JSON.stringify(recovery), error: 'Partial review publication'});
    }
    await relationRepo.update(relation.id, {status: 'recovery_required',
        terminalStatus: 'recovery_required', terminalCompletionSequence: 1,
        terminalResultDigest: stableSha256(childEnvelope), terminalAt: at});
    const originalRelation = await relationRepo.findOneByOrFail({id: relation.id});
    await repo.update(childId, {executionEpoch: 6, executionPhase: 'recovery_verification'});
    await assert.rejects(service.cancel(actor, childId, input), /parent recovery first/u);
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 1);
    await service.cancel(actor, parentId, input);
    await repo.update(childId, {resultEnvelopeJson: JSON.stringify({...childEnvelope, error: {...childEnvelope.error, message: 'changed'}})});
    await assert.rejects(service.cancel(actor, childId, input), /exact recovery attestation/u);
    assert.equal((await repo.findOneByOrFail({id: childId})).status, 'recovery_required');
    await repo.update(childId, {resultEnvelopeJson: JSON.stringify(childEnvelope)});
    await service.cancel(actor, childId, input);
    const cancelledChild = await repo.findOneByOrFail({id: childId});
    const cancelledRelation = await relationRepo.findOneByOrFail({id: relation.id});
    assert.equal(cancelledChild.status, 'cancelled');
    assert.equal(cancelledChild.executionEpoch, 7);
    assert.deepEqual(cancelledRelation, originalRelation);
    const childAudit = await database.getRepository(PanelEditAuditEntity).findOneByOrFail({target: childId});
    assert.deepEqual(JSON.parse(childAudit.detailsJson ?? '').previousParentRelation, JSON.parse(JSON.stringify(originalRelation)));
    assert.equal(await database.getRepository(PanelEditAuditEntity).count(), 3);
    assert.deepEqual((await database.getRepository(WorkflowResultOutboxEntity).find()).map(row => ({...row})), [outbox]);
});

function scheduleRow(definition: ScheduleDefinition): ScheduledWorkflowEntity {
    const source = definition.source;
    return Object.assign(new ScheduledWorkflowEntity(), {
        id: randomUUID(), name: 'Review', workflowName: 'review', scope: 'personal' as const, status: 'active' as const,
        scheduleKind: source.kind === 'event' ? source.provider === 'workflow' ? 'workflow_event' as const : 'external_trigger' as const : source.kind,
        cronExpression: source.kind === 'cron' ? source.expression : '', timezone: 'Asia/Nicosia',
        intervalSeconds: source.kind === 'interval' ? source.intervalSeconds : null,
        nextRunAt: null, lastRunAt: null, createdAt: new Date(), failureCount: 0, disabledReason: null,
        definitionJson: serializeScheduleDefinition(definition),
    });
}
