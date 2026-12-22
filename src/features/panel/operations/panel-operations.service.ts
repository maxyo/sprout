import {workflowRunTeamId} from '../../workflows/runtime/workflow-run-access';
import {BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, PayloadTooLargeException} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {boundedJsonText, jsonTextPage, JsonPayloadInspectionLimitError, type JsonTextRangeSchema} from '../../../shared/contracts/json-text-page';
import {WorkflowCatalogRegistryService, type WorkflowCatalogItem} from '../../workflows/catalog/workflow-catalog-registry.service';
import {WorkflowEngineLaunchError, WorkflowEngineLaunchService} from '../../workflows/engine/workflow-engine-launch.service';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {WorkflowRunRelationEntity} from '../../workflows/entities/workflow-engine-state.entities';
import {WaitRequestEntity} from '../../workflows/entities/wait-request.entity';
import {WorkflowRunService} from '../../workflows/runtime/workflow-run.service';
import {stableSha256} from '../../workflows/engine/common';
import {CompiledWorkflowGraphSchema} from '../../workflows/engine/compiler';
import {redactWorkflowSensitive, redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {WorkflowRunReportViewService} from '../../channels/core/workflow-run-report-view.service';
import {WorkflowInteractionService} from '../../channels/core/workflow-interaction.service';
import {WorkflowChannelDeliveryDestinationSchema} from '../../channels/core/workflow-question-delivery';
import {ApprovalService, type ApprovalRequestView} from '../../approvals/approval.service';
import type {ApprovalActor} from '../../approvals/approval-contracts';
import {ScheduledWorkflowService, type ScheduledWorkflowCreateInput} from '../../schedules/scheduled-workflow.service';
import {ScheduledWorkflowEntity} from '../../schedules/entities/scheduled-workflow.entity';
import {parseScheduleDefinitionJson} from '../../schedules/schedule-definition';
import {UserEntity} from '../../identity/users/user.entity';
import {TeamService} from '../../identity/users/team.service';
import {IntegrationConnectionService} from '../../identity/users/integration-connection.service';
import {isDeclaredConnectionRef} from '../../integrations/core/declared-integration-connections.schema';
import {IntegrationRegistryService} from '../../integrations/core/integration-registry.service';
import {IntegrationSetupService, type IntegrationSetupForm} from '../../integrations/core/integration-setup.service';
import {IntegrationCredentialService} from '../../identity/auth/integration-credential.service';
import {HealthService} from '../../../platform/health/health.service';
import {ApplicationInfoService} from '../../diagnostics/application-info.service';
import {ToolCallLogEntity} from '../../../platform/persistence/entities/tool-call-log.entity';
import {requirePanelBotContext, type PanelPrincipal} from '../auth/panel-auth.service';
import {PanelEditAuditEntity, PanelWorkflowDraftEntity} from '../editing/panel-editing.entities';
import {editAudit} from '../editing/panel-workflow-editing.service';
import {WorkflowEngineStateConflictError} from '../../workflows/engine/state/state-common';
import {WorkflowResultEnvelopeSchema, WorkflowRecoveryDescriptorSchema} from '../../workflows/engine/result-envelope';
import {scopePanelQuery} from '../panel-access';
import {PanelRunCancelBodySchema, PanelRecoveryResolutionSchema} from './panel-operations.contracts';
import {
    PanelApprovalSchema, PanelAnswersBodySchema, PanelConnectionRemoveBodySchema, PanelDecisionBodySchema,
    PanelLaunchBodySchema, PanelPaginationSchema, PanelProfilePatchBodySchema, PanelProfileSchema,
    PanelRunQuerySchema, PanelRunSchema, PanelScheduleCreateBodySchema, PanelScheduleQuerySchema,
    PanelScheduleSchema, PanelWorkflowQuerySchema, PanelWorkflowSchema, PanelWorkflowManagedRefSchema,
    PanelSetupBodySchema, PanelSetupFormSchema,
    PanelToolCallQuerySchema, PanelToolCallSchema, PanelRunDetailQuerySchema, PanelStepPayloadQuerySchema, PanelToolPayloadQuerySchema,
} from './panel-operations.contracts';

@Injectable()
export class PanelOperationsService {
    private readonly preparations = new Map<string, {sessionId: string; provider: string; expiresAt: number}>();
    constructor(
        private readonly dataSource: DataSource,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly launcher: WorkflowEngineLaunchService,
        private readonly workflowRuns: WorkflowRunService,
        private readonly reports: WorkflowRunReportViewService,
        private readonly interaction: WorkflowInteractionService,
        private readonly approvals: ApprovalService,
        private readonly schedules: ScheduledWorkflowService,
        private readonly teams: TeamService,
        private readonly connections: IntegrationConnectionService,
        private readonly integrations: IntegrationRegistryService,
        private readonly setup: IntegrationSetupService,
        private readonly credentials: IntegrationCredentialService,
        private readonly health: HealthService,
        private readonly applicationInfo: ApplicationInfoService,
    ) {}

    async listWorkflows(principal: PanelPrincipal, query: z.infer<typeof PanelWorkflowQuerySchema>) {
        const all = await this.catalog.listActiveWorkflows({managedTeamId: principal.teamId});
        const needle = query.search?.trim().toLowerCase();
        const visible: WorkflowCatalogItem[] = [];
        for (const workflow of all) {
            if (needle && !`${workflow.name} ${workflow.description ?? ''}`.toLowerCase().includes(needle)) continue;
            const access = await this.launcher.checkWorkflowAccess({workflowName: workflow.name, userId: principal.userId, teamId: principal.teamId});
            if (access.status === 'allowed') visible.push(workflow);
        }
        const items = await Promise.all(visible.slice(query.offset, query.offset + query.limit).map((workflow) => this.workflowSummary(principal, workflow)));
        return {items, total: visible.length};
    }

    async getWorkflow(principal: PanelPrincipal, name: string) {
        const access = await this.launcher.checkWorkflowAccess({workflowName: name, userId: principal.userId, teamId: principal.teamId});
        const workflow = access.status === 'allowed' ? await this.catalog.getActiveWorkflow(name) : null;
        if (workflow === null) throw new NotFoundException('Workflow not found.');
        return {...await this.workflowSummary(principal, workflow), steps: workflow.compiledGraph.nodes.map((node) => ({id: node.id, kind: node.kind, dependencies: [...node.dependencies], effectKinds: [...node.effectKinds]}))};
    }

    async listRuns(principal: PanelPrincipal, query: z.infer<typeof PanelRunQuerySchema>) {
        const explicitTeam = query.teamId !== undefined;
        query = scopePanelQuery(principal, query);
        const builder = this.dataSource.getRepository(WorkflowRunEntity).createQueryBuilder('run')
            .select(PANEL_RUN_COLUMNS.map(column => `run.${column}`))
            .orderBy('run.createdAt', 'DESC').addOrderBy('run.id', 'DESC').take(query.limit).skip(query.offset);
        if (query.includeChildren !== 'true') builder.andWhere('NOT EXISTS (SELECT 1 FROM workflow_run_relations relation WHERE relation.childWorkflowRunId = run.id)');
        if (query.status) builder.andWhere('run.status = :status', {status: query.status});
        if (query.workflowName) builder.andWhere('run.workflowName = :workflowName', {workflowName: query.workflowName});
        if (query.teamId) builder.andWhere(!explicitTeam && principal.user.role !== 'admin'
            ? '(COALESCE(run.attributionTeamId, run.direction) = :teamId OR (run.scope = :personalScope AND (run.createdByUserId = :actorId OR run.ownerUserId = :actorId)))'
            : 'COALESCE(run.attributionTeamId, run.direction) = :teamId', {teamId: query.teamId, actorId: principal.userId, personalScope: 'personal'});
        if (query.userId) builder.andWhere('run.createdByUserId = :userId', {userId: query.userId});
        if (query.from) builder.andWhere('run.createdAt >= :from', {from: new Date(query.from)});
        if (query.to) builder.andWhere('run.createdAt < :to', {to: new Date(query.to)});
        const [rows, total] = await builder.getManyAndCount();
        return {items: rows.map(panelRunSummary), total};
    }

    async listToolCalls(principal: PanelPrincipal, query: z.infer<typeof PanelToolCallQuerySchema>) {
        const builder = this.dataSource.getRepository(ToolCallLogEntity).createQueryBuilder('call')
            .select(PANEL_TOOL_COLUMNS.map(column => `call.${column}`))
            .addSelect(`CASE WHEN length(CAST(call.params AS BLOB)) <= 16000 THEN call.params ELSE NULL END`, 'call_params')
            .addSelect(`CASE WHEN length(CAST(call.response AS BLOB)) <= 16000 THEN call.response ELSE NULL END`, 'call_response')
            .addSelect('length(CAST(call.params AS BLOB))', 'paramsBytes')
            .addSelect('length(CAST(call.response AS BLOB))', 'responseBytes')
            .orderBy('call.createdAt', 'DESC').addOrderBy('call.id', 'DESC').take(query.limit).skip(query.offset);
        if (principal.user.role !== 'admin') builder.andWhere(PANEL_TOOL_TEAM_SQL, {panelTeamId: principal.teamId, panelUserId: principal.userId});
        if (query.agentRunId !== undefined) builder.andWhere('call.runId = :agentRunId', {agentRunId: query.agentRunId});
        if (query.workflowRunId !== undefined) builder.andWhere('(call.workflowRunId = :workflowRunId OR EXISTS (SELECT 1 FROM runs agent_run WHERE agent_run.id = call.runId AND agent_run.workflowRunId = :workflowRunId))', {workflowRunId: query.workflowRunId});
        if (query.sessionId !== undefined) builder.andWhere('EXISTS (SELECT 1 FROM runs agent_run WHERE agent_run.id = call.runId AND agent_run.sessionId = :sessionId)', {sessionId: query.sessionId});
        if (query.conversationId !== undefined) builder.andWhere('EXISTS (SELECT 1 FROM panel_conversation_turns turn WHERE turn.agentRunId = call.runId AND turn.conversationId = :conversationId)', {conversationId: query.conversationId});
        const [{entities: rows, raw}, total] = await Promise.all([builder.getRawAndEntities(), builder.getCount()]);
        return {items: rows.map((row, index) => {
            const {params, response, ...sizes} = ToolPayloadSizesSchema.parse(raw[index]);
            return PanelToolCallSchema.parse({id: row.id, agentRunId: row.runId, workflowRunId: row.workflowRunId,
            agentName: row.agentName, toolName: row.toolName, executionPhase: row.executionPhase, rootWorkflowName: row.rootWorkflowName, executingWorkflowName: row.executingWorkflowName,
            status: row.status, ...sizes, paramsOmitted: (sizes.paramsBytes ?? 0) > 16_000, responseOmitted: (sizes.responseBytes ?? 0) > 16_000,
            paramsJson: safeToolPayload(params), responseJson: safeToolPayload(response), errorType: row.errorType,
            errorCode: row.errorCode, errorMessage: row.errorMessage === null ? null : redactWorkflowSensitiveString(row.errorMessage).slice(0, 2_000),
            durationMs: row.durationMs === null ? null : Math.max(0, row.durationMs), createdAt: row.createdAt.toISOString()});}), total};
    }

    async getRun(principal: PanelPrincipal, id: string, query: z.infer<typeof PanelRunDetailQuerySchema> = {projection: 'all'}) {
        const graphRequested = query.projection === 'all' || query.projection === 'graph';
        const builder = this.dataSource.getRepository(WorkflowRunEntity).createQueryBuilder('run')
            .select(PANEL_RUN_COLUMNS.map(column => `run.${column}`)).where('run.id = :id', {id});
        if (graphRequested) builder.addSelect(['run.catalogSnapshotId', 'run.launchExecutableDigest', 'run.executableSnapshotJson']);
        const row = await builder.getOne();
        if (row === null || !this.workflowRuns.canAccess(principal.user, row)) throw new NotFoundException('Workflow run not found.');
        const report = query.projection === 'all' || query.projection === 'report'
            ? await this.reports.build({workflowRunId: id, requesterUserId: principal.userId}) : null;
        const output = query.projection === 'all' && this.workflowRuns.canInspectFullOutput(principal.user, row)
            ? await this.readStoredPayload('workflow_runs', 'outputsJson', id).catch((error: unknown) => {
                if (error instanceof JsonPayloadInspectionLimitError) return error.summary();
                throw error;
            }) : null;
        return {run: panelRunSummary(row), report, outputJson: output === null ? null : safeJson(output),
            graph: graphRequested ? panelRetainedRunGraph(row) : null};
    }

    async runPayload(principal: PanelPrincipal, id: string, range: z.infer<typeof JsonTextRangeSchema>) {
        const row = await this.dataSource.getRepository(WorkflowRunEntity).createQueryBuilder('run')
            .select(PANEL_RUN_COLUMNS.map(column => `run.${column}`)).where('run.id = :id', {id}).getOne();
        if (row === null || !this.workflowRuns.canAccess(principal.user, row)
            || !this.workflowRuns.canInspectFullOutput(principal.user, row)) throw new NotFoundException('Workflow output not found.');
        return panelReadPayloadPage(() => this.readStoredPayload('workflow_runs', 'outputsJson', id), range);
    }

    async stepPayload(principal: PanelPrincipal, id: string, stepId: string, query: z.infer<typeof PanelStepPayloadQuerySchema>) {
        return panelReadPayloadPage(async () => {
            const output = await this.reports.buildStepPayload({workflowRunId: id, requesterUserId: principal.userId,
                stateScope: query.stateScope, stepId, field: query.field});
            if (output === null) throw new NotFoundException('Workflow step not found.');
            return output.value;
        }, query);
    }

    async toolPayload(principal: PanelPrincipal, id: string, query: z.infer<typeof PanelToolPayloadQuerySchema>) {
        const key = z.coerce.number().int().positive().safeParse(id);
        if (!key.success) throw new NotFoundException('Tool call not found.');
        const builder = this.dataSource.getRepository(ToolCallLogEntity).createQueryBuilder('call').where('call.id = :id', {id: key.data});
        if (principal.user.role !== 'admin') builder.andWhere(PANEL_TOOL_TEAM_SQL, {panelTeamId: principal.teamId, panelUserId: principal.userId});
        if (!await builder.getExists()) throw new NotFoundException('Tool call not found.');
        return panelReadPayloadPage(() => this.readStoredPayload('tool_call_logs', query.field, key.data), query);
    }

    private async readStoredPayload(table: 'workflow_runs' | 'tool_call_logs', field: 'outputsJson' | 'params' | 'response', id: string | number) {
        const result: unknown = await this.dataSource.query(`SELECT length(CAST("${field}" AS BLOB)) AS bytes,
            CASE WHEN length(CAST("${field}" AS BLOB)) <= 16777216 THEN "${field}" ELSE NULL END AS payload
            FROM "${table}" WHERE id = ?`, [id]);
        const row = z.array(z.object({bytes: z.number().nullable(), payload: z.string().nullable()})).parse(result).at(0);
        if (row === undefined) throw new NotFoundException('Saved payload not found.');
        if ((row.bytes ?? 0) > 16_777_216) throw new JsonPayloadInspectionLimitError(row.bytes ?? 0);
        if (row.payload === null) return null;
        let value: unknown;
        try { value = JSON.parse(row.payload) as unknown; }
        catch { value = row.payload; }
        return redactWorkflowSensitive(value);
    }

    async getStep(principal: PanelPrincipal, id: string, stepId: string, stateScope: string) {
        const result = await this.reports.buildStepDetails({workflowRunId: id, requesterUserId: principal.userId, stateScope, stepId});
        if (result === null) throw new NotFoundException('Workflow step not found.');
        return result;
    }

    async launch(principal: PanelPrincipal, input: z.infer<typeof PanelLaunchBodySchema>) {
        const result = await this.launcher.launch({
            workflowName: input.workflowName, userId: principal.userId, teamId: principal.teamId, inputs: input.inputs,
            integrationConnections: input.integrationConnections, destination: principal.destination, resultDelivery: principal.destination === null ? 'none' : 'channel', realtimeReport: principal.destination !== null,
            idempotencyScope: 'panel', idempotencyKey: input.idempotencyKey,
        }).catch((error: unknown) => {
            if (error instanceof WorkflowEngineLaunchError && error.code === 'question_delivery_unavailable') {
                throw new BadRequestException({code: error.code, message: 'Для вопросов workflow нужен доступный канал бота. Войдите в панель по ссылке из личного сообщения боту ($panel в Slack или /panel в Telegram).'});
            }
            if (error instanceof WorkflowEngineLaunchError && error.code === 'integration_credentials_unavailable') {
                throw new BadRequestException({code: error.code, message: 'Подключение недоступно для этого пользователя или workflow. Проверьте выбор подключения и права команды.'});
            }
            throw error;
        });
        return {runId: result.envelope.runId, status: result.envelope.status};
    }

    async cancel(principal: PanelPrincipal, id: string, input: z.infer<typeof PanelRunCancelBodySchema> = {}): Promise<void> {
        const recovery = await this.dataSource.getRepository(WorkflowRunEntity).findOne({where: {id}, select: {id: true, status: true}});
        if (recovery?.status === 'recovery_required') {
            if (principal.user.role !== 'admin') throw new ForbiddenException('Only an administrator can stop unresolved recovery.');
            if (input.recoveryResolution === undefined) throw new BadRequestException('Stopping unresolved recovery requires an explicit reason and preserves the unknown external outcome.');
            const resolution = PanelRecoveryResolutionSchema.parse(input.recoveryResolution);
            await this.dataSource.transaction(async manager => {
                const rows: unknown = await manager.query(`SELECT status, executionEpoch, completionSequence,
                    CASE WHEN length(CAST(resultEnvelopeJson AS BLOB)) <= 32000 THEN resultEnvelopeJson ELSE NULL END AS resultEnvelopeJson,
                    CASE WHEN length(CAST(recoveryJson AS BLOB)) <= 32000 THEN recoveryJson ELSE NULL END AS recoveryJson
                    FROM workflow_runs WHERE id = ?`, [id]);
                const previous = z.array(z.object({status: z.string(), executionEpoch: z.number(), completionSequence: z.number(),
                    resultEnvelopeJson: z.string().nullable(), recoveryJson: z.string().nullable()})).parse(rows).at(0);
                if (previous === undefined || previous.resultEnvelopeJson === null || previous.recoveryJson === null) throw new ConflictException('The saved recovery evidence is unavailable or exceeds the inspection limit.');
                if (previous.status !== 'recovery_required') throw new ConflictException('Recovery changed before cancellation.');
                const details = RecoveryCancellationAuditSchema.parse({reason: 'operator_stopped_unresolved_recovery',
                    resolution: redactWorkflowSensitive(resolution),
                    previousExecutionEpoch: previous.executionEpoch, previousCompletionSequence: previous.completionSequence,
                    previousEnvelope: JSON.parse(previous.resultEnvelopeJson) as unknown,
                    previousRecovery: JSON.parse(previous.recoveryJson) as unknown,
                    previousParentRelation: JSON.parse(JSON.stringify(await manager.getRepository(WorkflowRunRelationEntity)
                        .findOneBy({childWorkflowRunId: id}))) as unknown});
                if (Buffer.byteLength(JSON.stringify(details)) > 32_000) throw new BadRequestException('Recovery evidence exceeds the 32 000 byte audit limit.');
                const audit = editAudit(principal.userId, principal.teamId, 'workflow.recovery.cancel', id, details);
                audit.detailsJson = JSON.stringify(details);
                audit.status = 'pending'; audit.completedAt = null;
                await manager.save(PanelEditAuditEntity, audit);
                await this.workflowRuns.cancelRecoveryRunWithManager(manager, principal.user, id);
                await manager.update(PanelEditAuditEntity, {id: audit.id}, {status: 'completed', completedAt: new Date()});
            }).catch((error: unknown) => {
                if (error instanceof WorkflowEngineStateConflictError) throw new ConflictException(error.message);
                throw error;
            });
            return;
        }
        const result = await this.workflowRuns.cancelAccessibleRun(principal.user, id);
        if (!result.ok) {
            if (result.error === 'not_found') throw new NotFoundException('Workflow run not found.');
            throw new ConflictException('The run can no longer be cancelled.');
        }
    }

    async questions(principal: PanelPrincipal, id: string) {
        if (!await this.isOwnDmRun(principal, id)) return {status: 'not_responder' as const};
        return this.interaction.getPendingQuestionSet(principal.userId, id);
    }

    async answer(principal: PanelPrincipal, id: string, input: z.infer<typeof PanelAnswersBodySchema>) {
        requirePanelBotContext(principal);
        if (!await this.isOwnDmRun(principal, id)) throw new ForbiddenException('Answer this request in its original conversation.');
        const result = await this.interaction.submitQuestionSetAnswers({userId: principal.userId, workflowRunId: id, ...input});
        if (!result.ok) throw new ConflictException(result.error);
        return result;
    }

    async listApprovals(principal: PanelPrincipal, query: {limit: number; offset: number; status?: string}) {
        const builder = this.dataSource.getRepository(WaitRequestEntity).createQueryBuilder('wait')
            .where('wait.type = :type', {type: 'approval'}).orderBy('wait.createdAt', 'DESC').addOrderBy('wait.id', 'DESC')
            .take(query.limit).skip(query.offset);
        if (principal.user.role !== 'admin') builder.andWhere('EXISTS (SELECT 1 FROM workflow_runs workflow WHERE workflow.id = wait.workflowRunId AND COALESCE(workflow.attributionTeamId, workflow.direction) = :panelTeamId)', {panelTeamId: principal.teamId});
        if (query.status) builder.andWhere('wait.status = :status', {status: query.status});
        const [rows, total] = await builder.getManyAndCount();
        const items = await Promise.all(rows.map(async (row) => {
            const view = await this.approvals.getRequest(row.id, panelApprovalActor(principal));
            if (view === 'forbidden' || view === null) return PanelApprovalSchema.parse({id: row.id, workflowName: row.workflowName, workflowRunId: row.rootWorkflowRunId ?? row.workflowRunId, status: row.status, level: row.approvalLevel, expiresAt: row.expiresAt?.toISOString() ?? null, displayJson: 'Approval details require the designated approver.', canResolve: false});
            return approvalView(principal, view);
        }));
        return {items, total};
    }

    async getApproval(principal: PanelPrincipal, id: string) {
        const view = await this.authorizedApproval(principal, id);
        return approvalView(principal, view);
    }

    async decide(principal: PanelPrincipal, id: string, input: z.infer<typeof PanelDecisionBodySchema>) {
        requirePanelBotContext(principal);
        const view = await this.authorizedApproval(principal, id);
        if (!approvalInPrincipalDm(principal, view)) throw new ForbiddenException('Resolve this approval in its original conversation.');
        const outcome = await this.approvals.resolve(id, input.decision, panelApprovalActor(principal), `panel:${principal.userId}:${input.idempotencyKey}`, input.comment === undefined ? undefined : {comment: input.comment});
        if (outcome === 'forbidden') throw new ForbiddenException('You are not an authorized approver.');
        if (outcome === 'inactive' || outcome === 'expired') throw new ConflictException(`Approval is ${outcome}.`);
        return {outcome};
    }

    async listSchedules(principal: PanelPrincipal, query: z.infer<typeof PanelScheduleQuerySchema>) {
        const result = await this.schedules.searchForUser(principal.userId, query);
        return {items: result.rows.map(({schedule}) => panelScheduleSummary(schedule)), total: result.total};
    }

    async createSchedule(principal: PanelPrincipal, input: z.infer<typeof PanelScheduleCreateBodySchema>) {
        requirePanelBotContext(principal);
        const access = await this.launcher.checkWorkflowAccess({workflowName: input.workflowName, userId: principal.userId, teamId: principal.teamId});
        if (access.status !== 'allowed') throw new ForbiddenException('Workflow is not available to your team.');
        const common = {name: input.name, workflowName: input.workflowName, scope: input.scope, timezone: input.timezone, inputs: input.inputs, output: {mode: 'channel' as const, chat: principal.destination.context, realtimeReport: true}};
        const schedule: ScheduledWorkflowCreateInput = input.scheduleKind === 'once'
            ? {...common, scheduleKind: 'once', runAt: new Date(input.runAt)}
            : input.scheduleKind === 'interval'
                ? {...common, scheduleKind: 'interval', intervalSeconds: input.intervalSeconds, ...(input.startAt === undefined ? {} : {startAt: new Date(input.startAt)})}
                : input.scheduleKind === 'cron'
                    ? {...common, scheduleKind: 'cron', cronExpression: input.cronExpression}
                    : {...common, scheduleKind: input.scheduleKind, trigger: input.trigger};
        const result = await this.schedules.create(principal.userId, schedule, principal.destination.context);
        return panelScheduleSummary(result);
    }

    async getSchedule(principal: PanelPrincipal, id: string) {
        const result = await this.schedules.getForUser(principal.userId, id);
        if (result === null) throw new NotFoundException('Schedule not found.');
        const schedule = panelScheduleSummary(result.schedule);
        const stored = parseScheduleDefinitionJson(result.schedule.definitionJson);
        const unavailable = (reason: string) => ({schedule, definition: null, copyUnavailableReason: reason});
        if (stored.action.kind !== 'workflow') return unavailable('Системные уведомления и задания ассистента не копируются как workflow.');
        const event = stored.action.event;
        if (event !== null && (event.credentials !== null || event.audit !== null || Object.keys(event.metadata).length > 0)) {
            return unavailable('Расписание содержит служебные настройки события. Создайте новое расписание с явными параметрами.');
        }
        const common = {name: schedule.name, workflowName: stored.action.workflowName, scope: schedule.scope, timezone: schedule.timezone, inputs: stored.action.inputs};
        const source = stored.source;
        const candidate = source.kind === 'once' ? {...common, scheduleKind: 'once', runAt: source.runAt}
            : source.kind === 'cron' ? {...common, timezone: source.timezone, scheduleKind: 'cron', cronExpression: source.expression}
                : source.kind === 'interval' ? {...common, timezone: source.timezone, scheduleKind: 'interval', intervalSeconds: source.intervalSeconds, ...(source.startAt === null ? {} : {startAt: source.startAt})}
                    : {...common, scheduleKind: source.provider === 'workflow' ? 'workflow_event' : 'external_trigger', trigger: {provider: source.provider, type: source.type, ...(event === null ? {} : {filters: event.filters, inputMapping: event.inputMapping, dryRun: event.dryRun, ...(event.retryPolicy === null ? {} : {retryPolicy: event.retryPolicy})})}};
        const redacted = redactWorkflowSensitive(candidate);
        if (JSON.stringify(redacted) !== JSON.stringify(candidate)) return unavailable('Параметры содержат секретные значения и не могут быть скопированы через панель.');
        const parsed = PanelScheduleCreateBodySchema.safeParse(redacted);
        if (!parsed.success) return unavailable('Сохранённый формат расписания не поддерживает копирование через панель.');
        return {schedule, definition: parsed.data, copyUnavailableReason: null};
    }

    async setScheduleStatus(principal: PanelPrincipal, id: string, status: 'active' | 'paused') {
        const result = await this.schedules.setStatus(principal.userId, id, status);
        if (!result.ok) {
            if (result.error === 'forbidden') throw new ForbiddenException('You cannot manage this schedule.');
            if (result.error === 'not_found') throw new NotFoundException('Schedule not found.');
            throw new ConflictException('This schedule is disabled.');
        }
        return panelScheduleSummary(result.schedule);
    }

    async deleteSchedule(principal: PanelPrincipal, id: string): Promise<void> {
        const result = await this.schedules.delete(principal.userId, id);
        if (!result.ok) {
            if (result.error === 'forbidden') throw new ForbiddenException('You cannot manage this schedule.');
            throw new NotFoundException('Schedule not found.');
        }
    }

    async listConnections(principal: PanelPrincipal) {
        const access = {callerUserId: principal.userId, callerTeamId: principal.teamId};
        const own = await this.connections.listOwnedActiveForUser(principal.userId, access);
        const team = (await Promise.all(this.integrations.listProviderIds().map((provider) => this.connections.listOwnedForProvider({kind: 'team', id: principal.teamId}, provider, access)))).flat();
        const rows = [...own, ...team];
        return {items: rows.map((row) => ({ref: row.reference.connectionRef, alias: row.connectionAlias, provider: row.reference.provider, scope: row.reference.scope.kind, state: row.state, declared: isDeclaredConnectionRef(row.reference.connectionRef), canDisconnect: row.reference.scope.kind === 'user' && row.reference.scope.id === principal.userId})), total: rows.length};
    }

    async disconnect(principal: PanelPrincipal, input: z.infer<typeof PanelConnectionRemoveBodySchema>): Promise<void> {
        await this.connections.remove({provider: input.provider, connectionRef: input.connectionRef, scope: {kind: 'user', id: principal.userId}}, {callerUserId: principal.userId, callerTeamId: principal.teamId});
    }

    profile(principal: PanelPrincipal) { return PanelProfileSchema.parse(principal.user); }

    async updateProfile(principal: PanelPrincipal, input: z.infer<typeof PanelProfilePatchBodySchema>) {
        if (Object.keys(input).length === 0) throw new BadRequestException('No preferences were supplied.');
        await this.dataSource.getRepository(UserEntity).update({userId: principal.userId}, input);
        const user = await this.dataSource.getRepository(UserEntity).findOneBy({userId: principal.userId});
        if (user === null) throw new NotFoundException('User not found.');
        return PanelProfileSchema.parse(user);
    }

    async listUsers(principal: PanelPrincipal, query: z.infer<typeof PanelPaginationSchema>) {
        const [users, total] = await this.dataSource.getRepository(UserEntity).findAndCount({where: principal.user.role === 'admin' ? {} : {teamId: principal.teamId}, order: {createdAt: 'DESC', userId: 'ASC'}, skip: query.offset, take: query.limit});
        return {items: users.map((user) => ({userId: user.userId, name: user.name, teamId: user.teamId, role: user.role, createdAt: user.createdAt.toISOString()})), total};
    }

    async listTeams(principal: PanelPrincipal) { const items = (await this.teams.list()).filter(team => principal.user.role === 'admin' || team.teamId === principal.teamId).map(({teamId, name}) => ({teamId, name})); return {items, total: items.length}; }

    listConnectionProviders() { const items = [...this.setup.listSetupTargets()]; return {items, total: items.length}; }

    connectionForm(provider: string) { return safeSetupForm(this.setup.describeForm(provider)); }

    async prepareConnection(principal: PanelPrincipal, provider: string, input: z.infer<typeof PanelSetupBodySchema>) {
        if (input.preparationId !== undefined) throw new BadRequestException('Start preparation with the initial setup form.');
        for (const [id, entry] of this.preparations) if (entry.expiresAt <= Date.now()) this.preparations.delete(id);
        let form: IntegrationSetupForm;
        try { form = await this.setup.prepareForm(provider, new Map(Object.entries(input.values))); }
        catch { throw new BadRequestException('The provider could not prepare this connection. Check the setup fields.'); }
        if (form.preparationId === undefined) throw new BadRequestException('The provider returned an incomplete preparation.');
        this.preparations.set(form.preparationId, {sessionId: principal.sessionId, provider, expiresAt: Date.now() + 15 * 60_000});
        return safeSetupForm(form);
    }

    async connectProvider(principal: PanelPrincipal, provider: string, input: z.infer<typeof PanelSetupBodySchema>) {
        const answers = new Map(Object.entries(input.values));
        if (input.preparationId !== undefined) {
            const entry = this.preparations.get(input.preparationId);
            if (entry === undefined || entry.sessionId !== principal.sessionId || entry.provider !== provider || entry.expiresAt <= Date.now()) throw new ForbiddenException('This setup has expired or belongs to another session.');
            this.preparations.delete(input.preparationId);
        } else if (this.setup.describeForm(provider).stage === 'bootstrap') {
            throw new BadRequestException('Prepare this provider before connecting.');
        }
        try {
            const submission = input.preparationId === undefined
                ? this.setup.readSubmission(provider, answers)
                : this.setup.readPreparedSubmission(provider, input.preparationId, answers);
            const existing = await this.connections.listOwnedForProvider({kind: 'user', id: principal.userId}, provider, {callerUserId: principal.userId, callerTeamId: principal.teamId});
            if (existing.some((connection) => stableSha256(connection.config) !== stableSha256(submission.config))) throw new BadRequestException('Disconnect the existing connection before changing its server configuration.');
            return await this.credentials.connect(principal.userId, provider, submission.config, submission.credential, submission.connectionAlias);
        } catch {
            throw new BadRequestException('The connection could not be saved. Check the provider fields, credentials and existing connection alias.');
        }
    }

    async diagnostics() { return {application: this.applicationInfo.snapshot(), ...await this.health.diagnosticSnapshot()}; }

    private async workflowSummary(principal: PanelPrincipal, workflow: WorkflowCatalogItem) {
        const availability = await this.launcher.checkAvailability({workflowName: workflow.name, userId: principal.userId, teamId: principal.teamId});
        const managedRef = panelManagedWorkflowRef(workflow);
        const draft = managedRef === null ? null : await this.dataSource.getRepository(PanelWorkflowDraftEntity).findOneBy({id: managedRef.id});
        return PanelWorkflowSchema.parse({name: workflow.name, displayName: draft?.name ?? workflow.displayName ?? null, managedRef, description: workflow.description, goal: workflow.goal, packageName: workflow.packageName, packageVersion: workflow.packageVersion, graphDigest: workflow.graphDigest, inputSchema: workflow.inputSchema, outputSchema: workflow.outputSchema, canRun: availability.canRun, unavailableReason: availability.canRun ? null : availability.reasonCode});
    }

    private async isOwnDmRun(principal: PanelPrincipal, id: string): Promise<boolean> {
        if (principal.destination === null) return false;
        const run = await this.dataSource.getRepository(WorkflowRunEntity).findOneBy({id});
        return run !== null && run.launchIsDirectMessage && run.launchChannel === principal.channel
            && run.launchChannelId === principal.destination.context.channelId && run.launchExternalUserId === principal.externalUserId
            && run.createdByUserId === principal.userId;
    }

    private async authorizedApproval(principal: PanelPrincipal, id: string): Promise<ApprovalRequestView> {
        const wait = await this.dataSource.getRepository(WaitRequestEntity).findOneBy({id});
        if (wait === null) throw new NotFoundException('Approval not found.');
        const workflowRunId = wait.workflowRunId ?? wait.rootWorkflowRunId;
        if (workflowRunId !== null) {
            const run = await this.dataSource.getRepository(WorkflowRunEntity).findOneBy({id: workflowRunId});
            if (run === null || !this.workflowRuns.canAccess(principal.user, run)) throw new NotFoundException('Approval not found.');
        }
        const view = await this.approvals.getRequest(id, panelApprovalActor(principal));
        if (view === null) throw new NotFoundException('Approval not found.');
        if (view === 'forbidden') throw new ForbiddenException('You are not an authorized approver.');
        return view;
    }
}

export function panelRunSummary(run: WorkflowRunEntity) {
    return PanelRunSchema.parse({id: run.id, workflowName: run.workflowName, displayName: run.workflowDisplayName, description: run.workflowDescription, status: run.status, scope: run.scope, teamId: workflowRunTeamId(run), createdByUserId: run.createdByUserId, source: run.workflowSource, channel: run.launchChannel, createdAt: run.createdAt.toISOString(), startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null, durationMs: run.startedAt === null ? null : Math.max(0, (run.finishedAt ?? new Date()).getTime() - run.startedAt.getTime()), error: run.error === null ? null : redactWorkflowSensitiveString(run.error).slice(0, 2_000)});
}

const RetainedGraphProjectionSchema = z.object({contractId: z.literal('sprout://contracts/workflow-executable-snapshot'), catalogSnapshotId: z.string(), graph: CompiledWorkflowGraphSchema});

export function panelRetainedRunGraph(run: Pick<WorkflowRunEntity, 'workflowName' | 'catalogSnapshotId' | 'launchExecutableDigest' | 'executableSnapshotJson'>) {
    try {
        const snapshot = RetainedGraphProjectionSchema.parse(JSON.parse(run.executableSnapshotJson));
        const {graphDigest, ...body} = snapshot.graph;
        if (snapshot.catalogSnapshotId !== run.catalogSnapshotId || snapshot.graph.name !== run.workflowName
            || graphDigest !== run.launchExecutableDigest || stableSha256(body) !== graphDigest) return null;
        return {workflowName: snapshot.graph.name, graphDigest, catalogSnapshotId: snapshot.catalogSnapshotId,
            steps: snapshot.graph.nodes.map((node) => ({id: node.id, kind: node.kind, dependencies: [...node.dependencies], effectKinds: [...node.effectKinds]}))};
    } catch { return null; }
}

export function panelManagedWorkflowRef(workflow: Pick<WorkflowCatalogItem, 'managedTeamId' | 'catalogSnapshotId'>) {
    if (workflow.managedTeamId === undefined) return null;
    const match = /^managed:([^:]+):([1-9][0-9]*)$/u.exec(workflow.catalogSnapshotId);
    if (match === null) throw new ConflictException('Managed workflow has an invalid retained version reference.');
    return PanelWorkflowManagedRefSchema.parse({id: match[1], version: Number(match[2])});
}

function panelScheduleSummary(row: ScheduledWorkflowEntity) {
    return PanelScheduleSchema.parse({id: row.id, name: row.name, workflowName: row.workflowName, scope: row.scope, status: row.status, scheduleKind: row.scheduleKind, cronExpression: row.cronExpression, timezone: row.timezone, intervalSeconds: row.intervalSeconds, failureCount: row.failureCount, createdAt: row.createdAt.toISOString(), nextRunAt: row.nextRunAt?.toISOString() ?? null, lastRunAt: row.lastRunAt?.toISOString() ?? null, disabledReason: row.disabledReason === null ? null : redactWorkflowSensitiveString(row.disabledReason)});
}

export function panelApprovalActor(principal: PanelPrincipal): ApprovalActor {
    return {userId: principal.userId, ...(principal.externalUserId === null ? {} : {externalUserId: principal.externalUserId}), ...(principal.channel === null ? {} : {channel: principal.channel}), teamId: principal.teamId, roles: [principal.user.role]};
}

export function approvalInPrincipalDm(principal: PanelPrincipal, view: ApprovalRequestView): boolean {
    if (principal.destination === null) return false;
    const parsed = WorkflowChannelDeliveryDestinationSchema.strip().safeParse(view.deliveryReference);
    if (!parsed.success) return false;
    const destination = parsed.data;
    return destination.channel === principal.channel && destination.context.isDirectMessage
        && destination.context.channelId === principal.destination.context.channelId
        && destination.context.userId === principal.userId && destination.context.externalUserId === principal.externalUserId;
}

function approvalView(principal: PanelPrincipal, view: ApprovalRequestView) {
    return PanelApprovalSchema.parse({id: view.id, workflowName: view.workflowName, workflowRunId: view.rootWorkflowRunId ?? view.workflowRunId, status: view.status, level: view.approvalLevel, expiresAt: view.expiresAt?.toISOString() ?? null, displayJson: safeJson(view.display), canResolve: view.status === 'active' && (view.expiresAt === null || view.expiresAt > new Date()) && approvalInPrincipalDm(principal, view)});
}

function safeJson(value: unknown): string {
    return boundedJsonText(redactWorkflowSensitive(value ?? null));
}

function panelPayloadPage(value: unknown, range: z.infer<typeof JsonTextRangeSchema>) {
    try { return jsonTextPage(value, {offset: range.offset, limitBytes: range.limitBytes, pointer: range.pointer, digest: range.digest}); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid JSON payload range.'); }
}

async function panelReadPayloadPage(read: () => Promise<unknown>, range: z.infer<typeof JsonTextRangeSchema>) {
    try { return panelPayloadPage(await read(), range); }
    catch (error) {
        if (error instanceof JsonPayloadInspectionLimitError) throw new PayloadTooLargeException({code: 'payload_too_large', message: error.message, totalBytes: error.totalBytes, limitBytes: error.limitBytes});
        throw error;
    }
}

function safeToolPayload(value: string | null): string | null {
    if (value === null) return null;
    if (value.length > 1_048_576) return '[Payload exceeds the display limit]';
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { return boundedJsonText(redactWorkflowSensitiveString(value)); }
    try { return safeJson(parsed); }
    catch { return '[Payload could not be displayed safely]'; }
}

function safeSetupForm(form: IntegrationSetupForm) {
    return PanelSetupFormSchema.parse({...form, fields: form.fields.map((field) => ({...field, defaultValue: field.secret ? null : field.defaultValue ?? null}))});
}

const PANEL_RUN_COLUMNS = ['id', 'workflowName', 'workflowDisplayName', 'workflowDescription', 'status', 'scope',
    'ownerUserId', 'direction', 'attributionTeamId', 'createdByUserId', 'workflowSource', 'launchChannel', 'createdAt', 'startedAt', 'finishedAt', 'error'] as const;
const PANEL_TOOL_COLUMNS = ['id', 'runId', 'workflowRunId', 'agentName', 'toolName', 'executionPhase', 'rootWorkflowName',
    'executingWorkflowName', 'status', 'errorType', 'errorCode', 'errorMessage', 'durationMs', 'createdAt'] as const;
const ToolPayloadSizesSchema = z.object({paramsBytes: z.number().int().nonnegative().nullable(), responseBytes: z.number().int().nonnegative().nullable(),
    call_params: z.string().nullable(), call_response: z.string().nullable()}).transform(({call_params, call_response, ...sizes}) => ({...sizes, params: call_params, response: call_response}));
const RecoveryCancellationAuditSchema = z.object({reason: z.literal('operator_stopped_unresolved_recovery'),
    resolution: PanelRecoveryResolutionSchema,
    previousExecutionEpoch: z.number().int().nonnegative(), previousCompletionSequence: z.number().int().positive(),
    previousEnvelope: WorkflowResultEnvelopeSchema.refine(envelope => envelope.status === 'recovery_required'),
    previousRecovery: WorkflowRecoveryDescriptorSchema,
    previousParentRelation: z.record(z.string(), z.json()).nullable()}).strict();

const PANEL_TOOL_TEAM_SQL = `(EXISTS (
    SELECT 1 FROM workflow_runs workflow
    WHERE workflow.id = COALESCE(call.workflowRunId, (SELECT agent_run.workflowRunId FROM runs agent_run WHERE agent_run.id = call.runId))
    AND (COALESCE(workflow.attributionTeamId, workflow.direction) = :panelTeamId
        OR (workflow.scope = 'personal' AND (workflow.createdByUserId = :panelUserId OR workflow.ownerUserId = :panelUserId)))
) OR (call.workflowRunId IS NULL AND EXISTS (
    SELECT 1 FROM runs agent_run WHERE agent_run.id = call.runId AND agent_run.workflowRunId IS NULL AND agent_run.teamId = :panelTeamId
)))`;
