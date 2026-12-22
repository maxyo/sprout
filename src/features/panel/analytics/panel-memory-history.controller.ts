import {Controller, Get, Param, Query, Req, UseGuards} from '@nestjs/common';
import {MemoryHistoryService} from '../../memory/history/memory-history.service';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import {assertPanelTeamAccess} from '../panel-access';
import {panelInput} from '../operations/panel-operations.controller';
import * as c from './panel-memory-history.contracts';

@Controller('api/panel')
@UseGuards(PanelAdminGuard)
export class PanelMemoryHistoryController {
    constructor(private readonly history: MemoryHistoryService) {}

    @Get('memory/formation-history')
    async formation(@Req() request: PanelRequest, @Query() query: unknown) {
        const input = panelInput(c.PanelMemoryFormationQuerySchema, query);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return c.PanelMemoryFormationSchema.parse(await this.history.listFormationStates(input));
    }

    @Get('memory/history')
    async events(@Req() request: PanelRequest, @Query() query: unknown) {
        const input = panelInput(c.PanelMemoryHistoryQuerySchema, query);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return c.PanelMemoryHistorySchema.parse(await this.history.listEvents(input));
    }

    @Get('memory/snapshots/:snapshotId')
    async snapshot(@Req() request: PanelRequest, @Param() params: unknown, @Query() query: unknown) {
        const {teamId} = panelInput(c.PanelMemorySnapshotQuerySchema, query);
        assertPanelTeamAccess(requirePanelPrincipal(request), teamId);
        const {snapshotId} = panelInput(c.PanelMemorySnapshotPathSchema, params);
        return c.PanelMemorySnapshotSchema.parse(await this.history.getSnapshot(teamId, snapshotId));
    }

    @Get('analytics/memory/daily')
    async daily(@Req() request: PanelRequest, @Query() query: unknown) {
        const input = panelInput(c.PanelMemoryDailyQuerySchema, query);
        assertPanelTeamAccess(requirePanelPrincipal(request), input.teamId);
        return c.PanelMemoryDailySchema.parse(await this.history.daily(input));
    }
}
