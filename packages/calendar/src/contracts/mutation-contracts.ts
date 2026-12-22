import {z} from '@sprout/sdk/package';
import {
    AttendeeEmailSchema,
    CalendarIdSchema,
    EndDateTimeSchema,
    EventDescriptionSchema,
    EventIdSchema,
    EventLocationSchema,
    EventSummarySchema,
    StartDateTimeSchema,
    TimeZoneSchema,
} from './event-models';

const CreateEventInputSchema = z.object({
    summary: EventSummarySchema,
    startDateTime: StartDateTimeSchema,
    endDateTime: EndDateTimeSchema,
    description: EventDescriptionSchema.optional(),
    location: EventLocationSchema.optional(),
    attendees: z.array(AttendeeEmailSchema).optional(),
    calendarId: CalendarIdSchema.optional(),
    timeZone: TimeZoneSchema.optional(),
}).strict();

const UpdateEventInputSchema = z.object({
    eventId: EventIdSchema,
    calendarId: CalendarIdSchema.optional(),
    summary: EventSummarySchema.optional(),
    description: EventDescriptionSchema.optional(),
    location: EventLocationSchema.optional(),
    startDateTime: StartDateTimeSchema.optional(),
    endDateTime: EndDateTimeSchema.optional(),
    timeZone: TimeZoneSchema.optional(),
}).strict().superRefine((value, context) => {
    if (
        value.summary === undefined
        && value.description === undefined
        && value.location === undefined
        && value.startDateTime === undefined
        && value.endDateTime === undefined
        && value.timeZone === undefined
    ) {
        context.addIssue({
            code: 'custom',
            message: 'At least one event field must be updated.',
        });
    }
});

const DeleteEventInputSchema = z.object({
    eventId: EventIdSchema,
    calendarId: CalendarIdSchema.optional(),
}).strict();

const RsvpEventInputSchema = z.object({
    eventId: EventIdSchema,
    response: z.enum(['accepted', 'declined', 'tentative']),
    calendarId: CalendarIdSchema.optional(),
}).strict();

const CreateEventOutputSchema = z.object({
    ok: z.literal(true),
    eventId: z.string(),
    htmlLink: z.string().nullable(),
}).strict();

const MutationMessageOutputSchema = z.object({
    ok: z.literal(true),
    message: z.string(),
}).strict();

export {
    CreateEventInputSchema,
    CreateEventOutputSchema,
    DeleteEventInputSchema,
    MutationMessageOutputSchema,
    RsvpEventInputSchema,
    UpdateEventInputSchema,
};
