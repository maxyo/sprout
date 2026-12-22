import {z} from '@sprout/sdk/package';

const nonEmptyTrimmedString = (message: string): z.ZodString =>
    z.string().trim().min(1, message);

const CalendarIdSchema = nonEmptyTrimmedString('Calendar ID must not be empty.');
const EventIdSchema = nonEmptyTrimmedString('Event ID must not be empty.');
const SearchTextSchema = nonEmptyTrimmedString('Search text must not be empty.');
const StartDateTimeSchema = nonEmptyTrimmedString('Start time must not be empty.');
const EndDateTimeSchema = nonEmptyTrimmedString('End time must not be empty.');
const TimeMinSchema = nonEmptyTrimmedString('Time range start must not be empty.');
const TimeMaxSchema = nonEmptyTrimmedString('Time range end must not be empty.');
const EventSummarySchema = nonEmptyTrimmedString('Event title must not be empty.');
const EventDescriptionSchema = nonEmptyTrimmedString('Event description must not be empty.');
const EventLocationSchema = nonEmptyTrimmedString('Event location must not be empty.');
const AttendeeEmailSchema = nonEmptyTrimmedString('Attendee email must not be empty.');
const TimeZoneSchema = nonEmptyTrimmedString('Timezone must not be empty.');

const CalendarAttendeeSchema = z.object({
    email: z.string(),
    responseStatus: z.string().nullable(),
}).strict();

const CalendarEventSchema = z.object({
    id: z.string(),
    summary: z.string().nullable(),
    description: z.string().nullable(),
    location: z.string().nullable(),
    start: z.string().nullable(),
    end: z.string().nullable(),
    startTimeZone: z.string().nullable().optional(),
    endTimeZone: z.string().nullable().optional(),
    status: z.string().nullable(),
    htmlLink: z.string().nullable(),
    organizer: z.string().nullable(),
    attendees: z.array(CalendarAttendeeSchema),
    isAllDay: z.boolean(),
}).strict();

const CalendarInfoSchema = z.object({
    id: z.string(),
    summary: z.string(),
    primary: z.boolean(),
    timeZone: z.string().nullable(),
}).strict();

const FreeBusySlotSchema = z.object({
    start: z.string(),
    end: z.string(),
}).strict();

export {
    AttendeeEmailSchema,
    CalendarEventSchema,
    CalendarIdSchema,
    CalendarInfoSchema,
    EndDateTimeSchema,
    EventDescriptionSchema,
    EventIdSchema,
    EventLocationSchema,
    EventSummarySchema,
    FreeBusySlotSchema,
    SearchTextSchema,
    StartDateTimeSchema,
    TimeMaxSchema,
    TimeMinSchema,
    TimeZoneSchema,
};
