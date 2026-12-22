import {Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards} from '@nestjs/common';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import {panelInput} from '../operations/panel-operations.controller';
import {PanelConnectionResultSchema, PanelSetupBodySchema, PanelSetupFormSchema, PanelProvidersResponseSchema} from '../operations/panel-operations.contracts';
import {PanelOkSchema} from '../auth/panel-auth.contracts';
import {InvocationHistoryQuerySchema} from '../../integrations/audit/integration-invocation.service';
import {PanelConnectionsService} from './panel-connections.service';
import * as c from './panel-connections.contracts';

@Controller('api/panel/teams')
@UseGuards(PanelAdminGuard)
export class PanelConnectionsController {
    constructor(private readonly connections: PanelConnectionsService) {}

    @Get(':teamId/connection-providers')
    async providers(@Req() request: PanelRequest, @Param() raw: unknown) {
        return PanelProvidersResponseSchema.parse(await this.connections.providers(requirePanelPrincipal(request).user.userId, panelInput(c.TeamConnectionParamsSchema, raw).teamId));
    }

    @Get(':teamId/connections')
    async list(@Req() request: PanelRequest, @Param() raw: unknown) {
        return c.TeamConnectionsResponseSchema.parse(await this.connections.list(requirePanelPrincipal(request).user.userId, panelInput(c.TeamConnectionParamsSchema, raw).teamId));
    }
    @Patch(':teamId/connections/:connectionRef')
    async update(@Req() request: PanelRequest, @Param() raw: unknown, @Body() body: unknown) {
        const params = panelInput(c.TeamConnectionRefParamsSchema, raw);
        return c.TeamConnectionSchema.parse(await this.connections.update(requirePanelPrincipal(request).user.userId, params.teamId, params.connectionRef, panelInput(c.TeamConnectionPatchSchema, body)));
    }
    @Delete(':teamId/connections/:connectionRef')
    async remove(@Req() request: PanelRequest, @Param() raw: unknown, @Body() body: unknown) {
        const params = panelInput(c.TeamConnectionRefParamsSchema, raw);
        return PanelOkSchema.parse(await this.connections.remove(requirePanelPrincipal(request).user.userId, params.teamId, params.connectionRef, panelInput(c.TeamConnectionVersionSchema, body).expectedUpdatedAt));
    }
    @Get(':teamId/connection-providers/:provider')
    async form(@Req() request: PanelRequest, @Param() raw: unknown) {
        const params = panelInput(c.TeamConnectionProviderParamsSchema, raw);
        return PanelSetupFormSchema.parse(await this.connections.form(requirePanelPrincipal(request).user.userId, params.teamId, params.provider));
    }
    @Post(':teamId/connection-providers/:provider/prepare') @HttpCode(200)
    async prepare(@Req() request: PanelRequest, @Param() raw: unknown, @Body() body: unknown) {
        const params = panelInput(c.TeamConnectionProviderParamsSchema, raw);
        return PanelSetupFormSchema.parse(await this.connections.prepare(requirePanelPrincipal(request).user.userId, params.teamId, params.provider, panelInput(PanelSetupBodySchema, body)));
    }
    @Post(':teamId/connection-providers/:provider/connect') @HttpCode(200)
    async connect(@Req() request: PanelRequest, @Param() raw: unknown, @Body() body: unknown) {
        const params = panelInput(c.TeamConnectionProviderParamsSchema, raw);
        return PanelConnectionResultSchema.parse(await this.connections.connect(requirePanelPrincipal(request).user.userId, params.teamId, params.provider, panelInput(c.TeamConnectionSetupSchema, body)));
    }
    @Get(':teamId/connection-history')
    async history(@Req() request: PanelRequest, @Param() raw: unknown, @Query() query: unknown) {
        return c.TeamConnectionHistorySchema.parse(await this.connections.invocations(requirePanelPrincipal(request).user.userId, panelInput(c.TeamConnectionParamsSchema, raw).teamId, panelInput(InvocationHistoryQuerySchema, query)));
    }
    @Get(':teamId/connection-changes')
    async changes(@Req() request: PanelRequest, @Param() raw: unknown, @Query() query: unknown) {
        return c.TeamConnectionChangesSchema.parse(await this.connections.changes(requirePanelPrincipal(request).user.userId, panelInput(c.TeamConnectionParamsSchema, raw).teamId, panelInput(InvocationHistoryQuerySchema, query)));
    }
}
