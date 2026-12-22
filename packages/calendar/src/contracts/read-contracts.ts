import {z} from '@sprout/sdk/package';
import {
    CalendarEventSchema,
    CalendarIdSchema,
    CalendarInfoSchema,
    EventIdSchema,
    FreeBusySlotSchema,
    SearchTextSchema,
    TimeMaxSchema,
    TimeMinSchema,
} from './event-models';

const ListCalendarsInputSchema = z.object({}).strict();
const ListCalendarsOutputSchema = z.object({
    calendars: z.array(CalendarInfoSchema),
}).strict();

const ListEventsInputSchema = z.object({
    calendarId: CalendarIdSchema.optional(),
    timeMin: TimeMinSchema.optional(),
    timeMax: TimeMaxSchema.optional(),
    maxResults: z.number().int().min(1).max(50).optional(),
    query: SearchTextSchema.optional(),
}).strict();

const ListEventsOutputSchema = z.object({
    events: z.array(CalendarEventSchema),
}).strict();

const GetEventInputSchema = z.object({
    calendarId: CalendarIdSchema.optional(),
    eventId: EventIdSchema,
}).strict();

const SearchEventsInputSchema = z.object({
    query: SearchTextSchema,
    calendarId: CalendarIdSchema.optional(),
    timeMin: TimeMinSchema.optional(),
    timeMax: TimeMaxSchema.optional(),
    maxResults: z.number().int().min(1).max(50).optional(),
}).strict();

const GetFreeBusyInputSchema = z.object({
    timeMin: TimeMinSchema,
    timeMax: TimeMaxSchema,
    calendarIds: z.array(CalendarIdSchema)
        .min(1, 'At least one calendar ID is required.')
        .optional(),
}).strict();

const GetFreeBusyOutputSchema = z.object({
    busySlots: z.record(z.string(), z.array(FreeBusySlotSchema)),
}).strict();

export {
    GetEventInputSchema,
    GetFreeBusyInputSchema,
    GetFreeBusyOutputSchema,
    ListCalendarsInputSchema,
    ListCalendarsOutputSchema,
    ListEventsInputSchema,
    ListEventsOutputSchema,
    SearchEventsInputSchema,
};
