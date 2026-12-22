import {PanelMemoryHistoryController} from './analytics/panel-memory-history.controller';
import {MemoryModule} from '../memory/memory.module';
import {Module} from '@nestjs/common';
import {ApiTokenPricingService} from '../agents/llm/api-token-pricing.service';
import {PanelAuthModule} from './panel-auth.module';
import {PanelAnalyticsController} from './analytics/panel-analytics.controller';
import {PanelAnalyticsService} from './analytics/panel-analytics.service';
import {PanelAnalyticsMaintenanceService} from './analytics/panel-analytics-maintenance.service';

@Module({
    imports: [PanelAuthModule, MemoryModule],
    controllers: [PanelAnalyticsController, PanelMemoryHistoryController],
    providers: [PanelAnalyticsService, PanelAnalyticsMaintenanceService, ApiTokenPricingService],
    exports: [PanelAnalyticsService],
})
export class PanelAnalyticsModule {}
