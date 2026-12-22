import {BadRequestException, Controller, Get, Param, Query, Req, UseGuards} from '@nestjs/common';
import {z} from 'zod';
import {scopePanelQuery} from '../panel-access';
import {requirePanelPrincipal, type PanelRequest} from '../auth/panel-auth.service';
import {PanelAdminGuard} from '../auth/panel-admin.guard';
import {
    PanelAnalyticsQuerySchema, PanelAnalyticsTimeseriesQuerySchema,
    PanelAnalyticsBreakdownQuerySchema, PanelWorkflowDailyQuerySchema,
} from './panel-analytics.contracts';
import {PanelAnalyticsService} from './panel-analytics.service';

@Controller('api/panel/analytics')
@UseGuards(PanelAdminGuard)
export class PanelAnalyticsController {
    constructor(private readonly analytics: PanelAnalyticsService) {}

    @Get('workflows/daily')
    daily(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.workflowDaily(scopePanelQuery(requirePanelPrincipal(request), parse(PanelWorkflowDailyQuerySchema, query))); }

    @Get('summary')
    summary(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.summary(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query))); }

    @Get('timeseries')
    timeseries(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.timeseries(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsTimeseriesQuerySchema, query))); }

    @Get('breakdown')
    breakdown(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.breakdown(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsBreakdownQuerySchema, query))); }

    @Get('usage')
    usage(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.usage(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query))); }

    @Get('errors')
    errors(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.errors(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query))); }

    @Get('workflows/:workflowName/stats')
    workflowStats(@Param('workflowName') name: string, @Query() query: unknown, @Req() request: PanelRequest) {
        return this.analytics.summary({...scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query)), workflowName: identifier(name)});
    }

    @Get('workflows/:workflowName/steps')
    workflowSteps(@Param('workflowName') name: string, @Query() query: unknown, @Req() request: PanelRequest) {
        return this.analytics.steps({...scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query)), workflowName: identifier(name)});
    }

    @Get('workflows/:workflowName/errors')
    workflowErrors(@Param('workflowName') name: string, @Query() query: unknown, @Req() request: PanelRequest) {
        return this.analytics.errors({...scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query)), workflowName: identifier(name)});
    }

    @Get('threads')
    threads(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.threads(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query))); }

    @Get('threads/:id')
    thread(@Param('id') id: string, @Query() query: unknown, @Req() request: PanelRequest) {
        return this.analytics.thread(identifier(id), scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query)));
    }

    @Get('sessions')
    sessions(@Query() query: unknown, @Req() request: PanelRequest) { return this.analytics.sessions(scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query))); }

    @Get('sessions/:id')
    session(@Param('id') id: string, @Query() query: unknown, @Req() request: PanelRequest) {
        return this.analytics.session(identifier(id), scopePanelQuery(requirePanelPrincipal(request), parse(PanelAnalyticsQuerySchema, query)));
    }
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
    const result = schema.safeParse(value);
    if (!result.success) throw new BadRequestException({code: 'invalid_analytics_query', message: 'Некорректные параметры аналитики.', fields: result.error.issues.map((issue) => ({path: issue.path.join('.'), message: issue.message}))});
    return result.data;
}

function identifier(value: string): string {
    return parse(z.string().min(1).max(1024), value);
}
