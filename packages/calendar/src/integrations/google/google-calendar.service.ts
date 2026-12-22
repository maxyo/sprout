import {Injectable} from '@nestjs/common';
import {
    z,
    type SproutToolContext,
} from '@sprout/sdk/package';
import {
    CalendarEventSchema,
    CalendarInfoSchema,
    FreeBusySlotSchema,
} from '../../contracts/event-models';
import {
    CreateEventInputSchema,
    CreateEventOutputSchema,
    UpdateEventInputSchema,
} from '../../contracts/mutation-contracts';
import {
    GetFreeBusyInputSchema,
    ListEventsInputSchema,
} from '../../contracts/read-contracts';
import {GoogleAttendeeSchema} from '../../contracts/google-api-contracts';
import {GoogleCalendarClientFactory} from './google-calendar.client';

@Injectable()
export class GoogleCalendarService {
    public constructor(
        private readonly clients: GoogleCalendarClientFactory,
    ) {}

    public listCalendars(
        context: SproutToolContext,
        maxResults = 50,
    ): Promise<readonly z.infer<typeof CalendarInfoSchema>[]> {
        return this.clients.create(context).listCalendars(maxResults);
    }

    public listEvents(
        context: SproutToolContext,
        input: z.infer<typeof ListEventsInputSchema>,
    ): Promise<readonly z.infer<typeof CalendarEventSchema>[]> {
        return this.clients.create(context).listEvents(input);
    }

    public getEvent(
        context: SproutToolContext,
        calendarId: string,
        eventId: string,
        allowNotFound = false,
    ): Promise<z.infer<typeof CalendarEventSchema> | null> {
        return this.clients.create(context).getEvent(
            calendarId,
            eventId,
            allowNotFound,
        );
    }

    public createEvent(
        context: SproutToolContext,
        input: z.infer<typeof CreateEventInputSchema>,
        deterministicEventId: string,
        idempotencyKey: string,
    ): Promise<z.infer<typeof CreateEventOutputSchema>> {
        return this.clients.create(context).createEvent(
            input,
            deterministicEventId,
            idempotencyKey,
        );
    }

    public updateEvent(
        context: SproutToolContext,
        input: z.infer<typeof UpdateEventInputSchema>,
        idempotencyKey: string,
    ): Promise<void> {
        return this.clients.create(context).updateEvent(input, idempotencyKey);
    }

    public deleteEvent(
        context: SproutToolContext,
        calendarId: string,
        eventId: string,
        idempotencyKey: string,
    ): Promise<void> {
        return this.clients.create(context).deleteEvent(
            calendarId,
            eventId,
            idempotencyKey,
        );
    }

    public currentEmail(context: SproutToolContext): Promise<string> {
        return this.clients.create(context).currentEmail();
    }

    public rawEventAttendees(
        context: SproutToolContext,
        calendarId: string,
        eventId: string,
    ): Promise<readonly z.infer<typeof GoogleAttendeeSchema>[]> {
        return this.clients.create(context).rawEventAttendees(
            calendarId,
            eventId,
        );
    }

    public rsvpEvent(
        context: SproutToolContext,
        calendarId: string,
        eventId: string,
        attendees: readonly z.infer<typeof GoogleAttendeeSchema>[],
        idempotencyKey: string,
    ): Promise<void> {
        return this.clients.create(context).rsvpEvent(
            calendarId,
            eventId,
            attendees,
            idempotencyKey,
        );
    }

    public getFreeBusy(
        context: SproutToolContext,
        input: z.infer<typeof GetFreeBusyInputSchema>,
    ): Promise<Record<string, readonly z.infer<typeof FreeBusySlotSchema>[]>> {
        return this.clients.create(context).getFreeBusy(input);
    }

}
