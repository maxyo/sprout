import {BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards} from '@nestjs/common';
import {z} from 'zod';
import {JsonTextPageSchema} from '../../../shared/contracts/json-text-page';
import {WorkflowRunStepDetailsSchema} from '../../channels/core/workflow-run-report';
import {PanelGlobalAdminGuard} from '../auth/panel-global-admin.guard';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {PanelOkSchema} from '../auth/panel-auth.contracts';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import * as c from './panel-operations.contracts';
import {PanelOperationsService} from './panel-operations.service';

export function panelInput<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
    const result = schema.safeParse(value);
    if (!result.success) throw new BadRequestException({code: 'invalid_request', message: 'Check the request fields.', fields: result.error.issues.map((issue) => ({path: issue.path.join('.'), message: issue.message}))});
    return result.data;
}

@Controller('api/panel')
@UseGuards(PanelAdminGuard)
export class PanelOperationsController {
    constructor(private readonly operations: PanelOperationsService) {}

    @Get('tool-calls')
    async toolCalls(@Req() request: PanelRequest, @Query() query: unknown) { return c.PanelToolCallsResponseSchema.parse(await this.operations.listToolCalls(requirePanelPrincipal(request), panelInput(c.PanelToolCallQuerySchema, query))); }

    @Get('workflows')
    async workflows(@Req() request: PanelRequest, @Query() query: unknown) {
        return c.PanelWorkflowsResponseSchema.parse(await this.operations.listWorkflows(requirePanelPrincipal(request), panelInput(c.PanelWorkflowQuerySchema, query)));
    }

    @Get('workflows/:name')
    async workflow(@Req() request: PanelRequest, @Param() params: unknown) {
        return c.PanelWorkflowDetailsSchema.parse(await this.operations.getWorkflow(requirePanelPrincipal(request), panelInput(c.PanelWorkflowParamsSchema, params).name));
    }

    @Get('runs')
    async runs(@Req() request: PanelRequest, @Query() query: unknown) { return c.PanelRunsResponseSchema.parse(await this.operations.listRuns(requirePanelPrincipal(request), panelInput(c.PanelRunQuerySchema, query))); }

    @Get('runs/:id')
    async run(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        return c.PanelRunDetailsSchema.parse(await this.operations.getRun(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelRunDetailQuerySchema, query)));
    }

    @Get('runs/:id/payload')
    async runPayload(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        return JsonTextPageSchema.parse(await this.operations.runPayload(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelPayloadQuerySchema, query)));
    }

    @Get('runs/:id/steps/:stepId/payload')
    async stepPayload(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        const {id, stepId} = panelInput(c.PanelStepParamsSchema, params);
        return JsonTextPageSchema.parse(await this.operations.stepPayload(requirePanelPrincipal(request), id, stepId, panelInput(c.PanelStepPayloadQuerySchema, query)));
    }

    @Get('tool-calls/:id/payload')
    async toolPayload(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        return JsonTextPageSchema.parse(await this.operations.toolPayload(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelToolPayloadQuerySchema, query)));
    }

    @Get('runs/:id/steps/:stepId')
    async step(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        const {id, stepId} = panelInput(c.PanelStepParamsSchema, params);
        return WorkflowRunStepDetailsSchema.parse(await this.operations.getStep(requirePanelPrincipal(request), id, stepId, panelInput(c.PanelStepQuerySchema, query).stateScope));
    }

    @Post('runs') @HttpCode(200)
    async launch(@Req() request: PanelRequest, @Body() body: unknown) {
        return c.PanelLaunchResponseSchema.parse(await this.operations.launch(requirePanelPrincipal(request), panelInput(c.PanelLaunchBodySchema, body)));
    }

    @Post('runs/:id/cancel') @HttpCode(200)
    async cancel(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        await this.operations.cancel(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelRunCancelBodySchema, body));
        return PanelOkSchema.parse({ok: true});
    }

    @Get('runs/:id/questions')
    async questions(@Req() request: PanelRequest, @Param() params: unknown) {
        return c.PanelQuestionsResponseSchema.parse(await this.operations.questions(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id));
    }

    @Post('runs/:id/answers') @HttpCode(200)
    async answers(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        return c.PanelActionMessageSchema.parse(await this.operations.answer(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelAnswersBodySchema, body)));
    }

    @Get('approvals')
    async approvals(@Req() request: PanelRequest, @Query() query: unknown) {
        return c.PanelApprovalsResponseSchema.parse(await this.operations.listApprovals(requirePanelPrincipal(request), panelInput(c.PanelApprovalQuerySchema, query)));
    }

    @Get('approvals/:id')
    async approval(@Req() request: PanelRequest, @Param() params: unknown) {
        return c.PanelApprovalSchema.parse(await this.operations.getApproval(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id));
    }

    @Post('approvals/:id/decisions') @HttpCode(200)
    async decision(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        return c.PanelDecisionResponseSchema.parse(await this.operations.decide(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelDecisionBodySchema, body)));
    }

    @Get('schedules')
    async schedules(@Req() request: PanelRequest, @Query() query: unknown) {
        return c.PanelSchedulesResponseSchema.parse(await this.operations.listSchedules(requirePanelPrincipal(request), panelInput(c.PanelScheduleQuerySchema, query)));
    }

    @Get('schedules/:id')
    async schedule(@Req() request: PanelRequest, @Param() params: unknown) {
        return c.PanelScheduleDetailSchema.parse(await this.operations.getSchedule(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id));
    }

    @Post('schedules') @HttpCode(200)
    async createSchedule(@Req() request: PanelRequest, @Body() body: unknown) {
        return c.PanelScheduleSchema.parse(await this.operations.createSchedule(requirePanelPrincipal(request), panelInput(c.PanelScheduleCreateBodySchema, body)));
    }

    @Patch('schedules/:id')
    async scheduleStatus(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        return c.PanelScheduleSchema.parse(await this.operations.setScheduleStatus(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id, panelInput(c.PanelSchedulePatchBodySchema, body).status));
    }

    @Delete('schedules/:id')
    async deleteSchedule(@Req() request: PanelRequest, @Param() params: unknown) {
        await this.operations.deleteSchedule(requirePanelPrincipal(request), panelInput(c.PanelIdParamsSchema, params).id);
        return PanelOkSchema.parse({ok: true});
    }

    @Get('connections')
    async connections(@Req() request: PanelRequest) { return c.PanelConnectionsResponseSchema.parse(await this.operations.listConnections(requirePanelPrincipal(request))); }

    @Post('connections/disconnect') @HttpCode(200)
    async disconnect(@Req() request: PanelRequest, @Body() body: unknown) {
        await this.operations.disconnect(requirePanelPrincipal(request), panelInput(c.PanelConnectionRemoveBodySchema, body));
        return PanelOkSchema.parse({ok: true});
    }

    @Get('profile')
    profile(@Req() request: PanelRequest) { return this.operations.profile(requirePanelPrincipal(request)); }

    @Patch('profile')
    async updateProfile(@Req() request: PanelRequest, @Body() body: unknown) {
        return this.operations.updateProfile(requirePanelPrincipal(request), panelInput(c.PanelProfilePatchBodySchema, body));
    }

    @Get('users')
    async users(@Req() request: PanelRequest, @Query() query: unknown) { return c.PanelUsersResponseSchema.parse(await this.operations.listUsers(requirePanelPrincipal(request), panelInput(c.PanelPaginationSchema, query))); }

    @Get('connection-providers')
    providers() { return c.PanelProvidersResponseSchema.parse(this.operations.listConnectionProviders()); }

    @Get('connection-providers/:provider')
    connectionForm(@Param() params: unknown) { return this.operations.connectionForm(panelInput(c.PanelProviderParamsSchema, params).provider); }

    @Post('connection-providers/:provider/prepare') @HttpCode(200)
    async prepareConnection(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        return this.operations.prepareConnection(requirePanelPrincipal(request), panelInput(c.PanelProviderParamsSchema, params).provider, panelInput(c.PanelSetupBodySchema, body));
    }

    @Post('connection-providers/:provider/connect') @HttpCode(200)
    async connectProvider(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        return c.PanelConnectionResultSchema.parse(await this.operations.connectProvider(requirePanelPrincipal(request), panelInput(c.PanelProviderParamsSchema, params).provider, panelInput(c.PanelSetupBodySchema, body)));
    }

    @Get('diagnostics')
    @UseGuards(PanelGlobalAdminGuard)
    async diagnostics() { return c.PanelDiagnosticsSchema.parse(await this.operations.diagnostics()); }
}
