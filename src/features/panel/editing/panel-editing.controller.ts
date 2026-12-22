import {Body, Controller, Get, NotFoundException, HttpCode, Param, Patch, Post, Query, Req, UseGuards} from '@nestjs/common';
import {assertPanelTeamAccess} from '../panel-access';
import {WorkflowEngineLaunchService} from '../../workflows/engine/workflow-engine-launch.service';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import {
    PanelDocumentIdSchema, PanelDraftBodySchema, PanelDraftUpdateSchema, PanelMemoryMutationSchema,
    PanelMemoryQuerySchema, PanelPackageSourceQuerySchema, PanelPublishBodySchema, PanelTeamQuerySchema,
    PanelVersionParamsSchema, PanelMemoryDetailQuerySchema,
} from './panel-editing.contracts';
import {PanelWorkflowEditingService} from './panel-workflow-editing.service';
import {PanelMemoryEditingService} from './panel-memory-editing.service';

@Controller('api/panel')
@UseGuards(PanelAdminGuard)
export class PanelEditingController {
    constructor(private readonly workflows: PanelWorkflowEditingService, private readonly memory: PanelMemoryEditingService, private readonly launcher: WorkflowEngineLaunchService) {}

    @Get('editor/source')
    async source(@Query() query: unknown, @Req() request: PanelRequest) {
        const principal = requirePanelPrincipal(request);
        const name = PanelPackageSourceQuerySchema.parse(query).name;
        const access = await this.launcher.checkWorkflowAccess({workflowName: name, userId: principal.userId, teamId: principal.teamId});
        if (access.status !== 'allowed') throw new NotFoundException('Workflow not found.');
        return this.workflows.source(name);
    }

    @Get('editor/drafts')
    list(@Query() query: unknown, @Req() request: PanelRequest) {
        const {teamId} = PanelTeamQuerySchema.parse(query);
        assertPanelTeamAccess(requirePanelPrincipal(request), teamId);
        return this.workflows.list(teamId);
    }

    @Post('editor/drafts') @HttpCode(200)
    create(@Body() body: unknown, @Req() request: PanelRequest) {
        const input = PanelDraftBodySchema.parse(body);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return this.workflows.create(input, requirePanelPrincipal(request).userId);
    }

    @Get('editor/drafts/:id')
    async get(@Param() params: unknown, @Req() request: PanelRequest) {
        const id = PanelDocumentIdSchema.parse(params).id;
        await this.authorizeDraft(request, id);
        return this.workflows.get(id);
    }

    @Patch('editor/drafts/:id')
    async update(@Param() params: unknown, @Body() body: unknown, @Req() request: PanelRequest) {
        await this.authorizeDraft(request, PanelDocumentIdSchema.parse(params).id);
        return this.workflows.update(PanelDocumentIdSchema.parse(params).id, PanelDraftUpdateSchema.parse(body), requirePanelPrincipal(request).userId);
    }

    @Post('editor/drafts/:id/validate') @HttpCode(200)
    async validate(@Param() params: unknown, @Req() request: PanelRequest) {
        await this.authorizeDraft(request, PanelDocumentIdSchema.parse(params).id);
        return this.workflows.validate(PanelDocumentIdSchema.parse(params).id, requirePanelPrincipal(request).userId);
    }

    @Post('editor/drafts/:id/publish') @HttpCode(200)
    async publish(@Param() params: unknown, @Body() body: unknown, @Req() request: PanelRequest) {
        await this.authorizeDraft(request, PanelDocumentIdSchema.parse(params).id);
        return this.workflows.publish(PanelDocumentIdSchema.parse(params).id, PanelPublishBodySchema.parse(body).expectedRevision, requirePanelPrincipal(request).userId);
    }

    @Get('editor/drafts/:id/versions')
    async versions(@Param() params: unknown, @Req() request: PanelRequest) {
        const id = PanelDocumentIdSchema.parse(params).id;
        await this.authorizeDraft(request, id);
        return this.workflows.versions(id);
    }

    @Post('editor/drafts/:id/versions/:version/activate') @HttpCode(200)
    async activate(@Param() params: unknown, @Body() body: unknown, @Req() request: PanelRequest) {
        const parsed = PanelVersionParamsSchema.parse(params);
        await this.authorizeDraft(request, parsed.id);
        return this.workflows.activate(parsed.id, parsed.version, PanelPublishBodySchema.parse(body).expectedRevision, requirePanelPrincipal(request).userId);
    }

    @Get('memory')
    listMemory(@Query() query: unknown, @Req() request: PanelRequest) {
        const input = PanelMemoryQuerySchema.parse(query);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return this.memory.list(input, requirePanelPrincipal(request).userId);
    }

    @Post('memory') @HttpCode(200)
    mutateMemory(@Body() body: unknown, @Req() request: PanelRequest) {
        const input = PanelMemoryMutationSchema.parse(body);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return this.memory.mutate(input, requirePanelPrincipal(request).userId);
    }

    @Get('memory/detail')
    memoryDetail(@Query() query: unknown, @Req() request: PanelRequest) {
        const input = PanelMemoryDetailQuerySchema.parse(query);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return this.memory.detail(input, requirePanelPrincipal(request).userId);
    }

    @Get('memory/audit')
    memoryAudit(@Query() query: unknown, @Req() request: PanelRequest) {
        const {teamId} = PanelTeamQuerySchema.parse(query);
        assertPanelTeamAccess(requirePanelPrincipal(request), teamId);
        return this.memory.audit(teamId);
    }

    private async authorizeDraft(request: PanelRequest, id: string): Promise<void> {
        const draft = await this.workflows.getDraft(id);
        assertPanelTeamAccess(requirePanelPrincipal(request), draft.teamId);
    }
}
