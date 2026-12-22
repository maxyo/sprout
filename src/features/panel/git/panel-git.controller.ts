import {Body, Controller, Get, HttpCode, Param, Post, Put, Req, UseGuards} from '@nestjs/common';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {type PanelRequest, requirePanelPrincipal} from '../auth/panel-auth.service';
import {PanelGitDraftParamsSchema, PanelGitMappingBodySchema, PanelGitMappingParamsSchema, PanelGitPublicationParamsSchema, PanelGitPublishBodySchema, panelGitOperations} from './panel-git.contracts';
import {PanelGitService} from './panel-git.service';

@Controller('api/panel/git')
@UseGuards(PanelAdminGuard)
export class PanelGitController {
    constructor(private readonly git: PanelGitService) {}
    @Get('mappings/:packageName')
    async mapping(@Req() request: PanelRequest, @Param() params: unknown) { return panelGitOperations[0].response.parse(await this.git.getMapping(requirePanelPrincipal(request), PanelGitMappingParamsSchema.parse(params).packageName)); }
    @Put('mappings/:packageName')
    async saveMapping(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) { return panelGitOperations[1].response.parse(await this.git.saveMapping(requirePanelPrincipal(request), PanelGitMappingParamsSchema.parse(params).packageName, PanelGitMappingBodySchema.parse(body))); }
    @Get('drafts/:draftId/publications')
    async list(@Req() request: PanelRequest, @Param() params: unknown) { return panelGitOperations[2].response.parse(await this.git.list(requirePanelPrincipal(request), PanelGitDraftParamsSchema.parse(params).draftId)); }
    @Post('drafts/:draftId/publications') @HttpCode(200)
    async publish(@Req() request: PanelRequest, @Param() params: unknown, @Body() body: unknown) { return panelGitOperations[3].response.parse(await this.git.publish(requirePanelPrincipal(request), PanelGitDraftParamsSchema.parse(params).draftId, PanelGitPublishBodySchema.parse(body))); }
    @Get('publications/:id')
    async get(@Req() request: PanelRequest, @Param() params: unknown) { return panelGitOperations[4].response.parse(await this.git.get(requirePanelPrincipal(request), PanelGitPublicationParamsSchema.parse(params).id)); }
    @Post('publications/:id/reconcile') @HttpCode(200)
    async reconcile(@Req() request: PanelRequest, @Param() params: unknown) { return panelGitOperations[5].response.parse(await this.git.reconcile(requirePanelPrincipal(request), PanelGitPublicationParamsSchema.parse(params).id)); }
}
