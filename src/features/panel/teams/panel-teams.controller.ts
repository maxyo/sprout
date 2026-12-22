import {Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Req, UseGuards} from '@nestjs/common';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import {PanelTeamsService} from './panel-teams.service';
import {PanelTeamCreateSchema, PanelTeamMemberPathSchema, PanelTeamMemberUpdateSchema, PanelTeamPathSchema, PanelTeamUpdateSchema} from './panel-teams.contracts';

@Controller('api/panel/teams')
@UseGuards(PanelAdminGuard)
export class PanelTeamsController {
    constructor(private readonly teams: PanelTeamsService) {}
    @Get() list(@Req() request: PanelRequest) { return this.teams.list(requirePanelPrincipal(request).userId); }
    @Post() @HttpCode(200) create(@Req() request: PanelRequest, @Body() body: unknown) { return this.teams.create(requirePanelPrincipal(request).userId, PanelTeamCreateSchema.parse(body)); }
    @Get(':teamId') get(@Req() request: PanelRequest, @Param() params: unknown) { return this.teams.get(requirePanelPrincipal(request).userId, PanelTeamPathSchema.parse(params).teamId); }
    @Patch(':teamId') update(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) { return this.teams.update(requirePanelPrincipal(request).userId, PanelTeamPathSchema.parse(params).teamId, PanelTeamUpdateSchema.parse(body)); }
    @Get(':teamId/members') members(@Req() request: PanelRequest, @Param() params: unknown) { return this.teams.members(requirePanelPrincipal(request).userId, PanelTeamPathSchema.parse(params).teamId); }
    @Put(':teamId/members/:userId') member(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) {
        const path = PanelTeamMemberPathSchema.parse(params);
        return this.teams.updateMember(requirePanelPrincipal(request).userId, path.teamId, path.userId, PanelTeamMemberUpdateSchema.parse(body));
    }
}
