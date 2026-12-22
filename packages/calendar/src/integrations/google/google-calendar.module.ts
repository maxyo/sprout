import {Module} from '@nestjs/common';
import {CalendarToolGroup} from './calendar-tool.group';
import {GoogleCalendarClientFactory} from './google-calendar.client';
import {GoogleCalendarService} from './google-calendar.service';
import {GoogleIntegrationProvider} from './google-integration.provider';

@Module({
    providers: [
        GoogleCalendarClientFactory,
        GoogleCalendarService,
        GoogleIntegrationProvider,
        CalendarToolGroup,
    ],
    exports: [GoogleCalendarService],
})
export class GoogleCalendarModule {}
