import {Injectable} from '@nestjs/common';
import {
    SproutWorkflowFailureError,
    Tool,
    type SproutMutationToolContext,
    type SproutToolContext,
} from '@sprout/sdk';
import {GOOGLE_INTEGRATION_IDS} from './google-integration.provider';
import {
    CalendarEventSchema,
    CreateEventInputSchema,
    CreateEventOutputSchema,
    DeleteEventInputSchema,
    GetEventInputSchema,
    GetFreeBusyInputSchema,
    GetFreeBusyOutputSchema,
    ListCalendarsInputSchema,
    ListCalendarsOutputSchema,
    ListEventsInputSchema,
    ListEventsOutputSchema,
    MutationMessageOutputSchema,
    RsvpEventInputSchema,
    SearchEventsInputSchema,
    UpdateEventInputSchema,
} from '../../contracts';
import {
    attendeeHasResponse,
    deterministicGoogleEventId,
    eventMatchesCreate,
    eventMatchesUpdate,
    updateAttendees,
} from './google-calendar.client';
import {GoogleCalendarService} from './google-calendar.service';

function rejectKnownMutation(code: string, message: string): never {
    throw new SproutWorkflowFailureError(message, {
        kind: 'external_terminal',
        code,
        retryable: false,
        sideEffectState: 'none',
    });
}

@Injectable()
export class CalendarToolGroup {
    public constructor(
        private readonly calendar: GoogleCalendarService,
    ) {}

    @Tool({
        name: 'list_calendars',
        description: "List the user's Google Calendar calendars.",
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListCalendarsInputSchema,
        output: ListCalendarsOutputSchema,
    })
    public async listCalendars(
        _input: unknown,
        context: SproutToolContext,
    ) {
        return ListCalendarsOutputSchema.parse({
            calendars: await this.calendar.listCalendars(context),
        });
    }

    @Tool({
        name: 'list_events',
        description: 'List upcoming calendar events. Filter by date range or search query.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListEventsInputSchema,
        output: ListEventsOutputSchema,
    })
    public async listEvents(
        rawInput: unknown,
        context: SproutToolContext,
    ) {
        const input = ListEventsInputSchema.parse(rawInput);
        return ListEventsOutputSchema.parse({
            events: await this.calendar.listEvents(context, input),
        });
    }

    @Tool({
        name: 'get_event',
        description: 'Get details of a specific calendar event.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetEventInputSchema,
        output: CalendarEventSchema,
    })
    public async getEvent(
        rawInput: unknown,
        context: SproutToolContext,
    ) {
        const input = GetEventInputSchema.parse(rawInput);
        const event = await this.calendar.getEvent(
            context,
            input.calendarId ?? 'primary',
            input.eventId,
        );
        if (event === null) throw new Error('Google Calendar event is unavailable.');
        return event;
    }

    @Tool({
        name: 'search_events',
        description: 'Search calendar events by text query across a date range.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SearchEventsInputSchema,
        output: ListEventsOutputSchema,
    })
    public async searchEvents(
        rawInput: unknown,
        context: SproutToolContext,
    ) {
        const input = SearchEventsInputSchema.parse(rawInput);
        return ListEventsOutputSchema.parse({
            events: await this.calendar.listEvents(context, input),
        });
    }

    @Tool({
        name: 'get_free_busy',
        description: 'Check free/busy status for a time range. Returns busy slots.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetFreeBusyInputSchema,
        output: GetFreeBusyOutputSchema,
    })
    public async getFreeBusy(
        rawInput: unknown,
        context: SproutToolContext,
    ) {
        const input = GetFreeBusyInputSchema.parse(rawInput);
        return GetFreeBusyOutputSchema.parse({
            busySlots: await this.calendar.getFreeBusy(context, input),
        });
    }

    @Tool({
        name: 'create_event',
        description: 'Create a new calendar event. Sends invitations to attendees.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: CreateEventInputSchema,
        output: CreateEventOutputSchema,
        approvalFloor: 'normal',
    })
    public async createEvent(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = CreateEventInputSchema.parse(rawInput);
        const calendarId = input.calendarId ?? 'primary';
        const idempotencyKey = context.action.idempotencyKey;
        const deterministicEventId = await deterministicGoogleEventId(idempotencyKey);
        const observed = await this.calendar.getEvent(
            context,
            calendarId,
            deterministicEventId,
            true,
        );
        if (observed !== null) {
            if (!eventMatchesCreate(observed, input)) {
                rejectKnownMutation(
                    'calendar.idempotency_conflict',
                    'Google Calendar tool idempotency key is bound to a different event.',
                );
            }
            return CreateEventOutputSchema.parse({
                ok: true,
                eventId: observed.id,
                htmlLink: observed.htmlLink,
            });
        }
        return CreateEventOutputSchema.parse(await this.calendar.createEvent(
            context,
            input,
            deterministicEventId,
            idempotencyKey,
        ));
    }

    @Tool({
        name: 'update_event',
        description: 'Update an existing calendar event.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: UpdateEventInputSchema,
        output: MutationMessageOutputSchema,
        approvalFloor: 'normal',
    })
    public async updateEvent(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = UpdateEventInputSchema.parse(rawInput);
        const calendarId = input.calendarId ?? 'primary';
        const observed = await this.calendar.getEvent(
            context,
            calendarId,
            input.eventId,
            true,
        );
        if (observed === null) {
            rejectKnownMutation(
                'calendar.event_not_found',
                'Google Calendar event is unavailable.',
            );
        }
        if (!eventMatchesUpdate(observed, input)) {
            await this.calendar.updateEvent(
                context,
                input,
                context.action.idempotencyKey,
            );
        }
        return MutationMessageOutputSchema.parse({
            ok: true,
            message: `Event ${input.eventId} updated.`,
        });
    }

    @Tool({
        name: 'delete_event',
        description: 'Delete a calendar event. Sends cancellation to attendees.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: DeleteEventInputSchema,
        output: MutationMessageOutputSchema,
        approvalFloor: 'critical',
    })
    public async deleteEvent(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = DeleteEventInputSchema.parse(rawInput);
        const calendarId = input.calendarId ?? 'primary';
        const observed = await this.calendar.getEvent(
            context,
            calendarId,
            input.eventId,
            true,
        );
        if (observed !== null) {
            await this.calendar.deleteEvent(
                context,
                calendarId,
                input.eventId,
                context.action.idempotencyKey,
            );
        }
        return MutationMessageOutputSchema.parse({
            ok: true,
            message: `Event ${input.eventId} deleted.`,
        });
    }

    @Tool({
        name: 'rsvp_event',
        description: 'Accept, decline, or tentatively accept a calendar event invitation.',
        integrationIds: GOOGLE_INTEGRATION_IDS,
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: RsvpEventInputSchema,
        output: MutationMessageOutputSchema,
        approvalFloor: 'normal',
    })
    public async rsvpEvent(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = RsvpEventInputSchema.parse(rawInput);
        const calendarId = input.calendarId ?? 'primary';
        const [observed, currentEmail, attendees] = await Promise.all([
            this.calendar.getEvent(context, calendarId, input.eventId, true),
            this.calendar.currentEmail(context),
            this.calendar.rawEventAttendees(context, calendarId, input.eventId),
        ]);
        if (observed === null) {
            rejectKnownMutation(
                'calendar.event_not_found',
                'Google Calendar event is unavailable.',
            );
        }
        if (!attendees.some((attendee) => attendee.email === currentEmail)) {
            rejectKnownMutation(
                'calendar.current_user_not_attendee',
                'Current Google account is not an attendee of this event.',
            );
        }
        if (!attendeeHasResponse(attendees, currentEmail, input.response)) {
            await this.calendar.rsvpEvent(
                context,
                calendarId,
                input.eventId,
                updateAttendees(attendees, currentEmail, input.response),
                context.action.idempotencyKey,
            );
        }
        return MutationMessageOutputSchema.parse({
            ok: true,
            message: `RSVP ${input.response} for event ${input.eventId}.`,
        });
    }
}
