import {z} from '@sprout/sdk/package';

const GoogleAttendeeSchema = z.object({
    email: z.string().optional(),
    responseStatus: z.string().optional(),
}).loose();

const GoogleEventDateSchema = z.object({
    date: z.string().optional(),
    dateTime: z.string().optional(),
    timeZone: z.string().optional(),
}).loose();

const GoogleEventSchema = z.object({
    id: z.string().optional(),
    summary: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    start: GoogleEventDateSchema.nullable().optional(),
    end: GoogleEventDateSchema.nullable().optional(),
    status: z.string().nullable().optional(),
    htmlLink: z.string().nullable().optional(),
    organizer: z.object({email: z.string().nullable().optional()}).loose().nullable().optional(),
    attendees: z.array(GoogleAttendeeSchema).optional(),
}).loose();

const GoogleCalendarListEntrySchema = z.object({
    id: z.string().optional(),
    summary: z.string().optional(),
    primary: z.boolean().optional(),
    timeZone: z.string().nullable().optional(),
}).loose();

const GoogleEventListResponseSchema = z.object({
    items: z.array(GoogleEventSchema).optional(),
}).loose();

const GoogleCalendarListResponseSchema = z.object({
    items: z.array(GoogleCalendarListEntrySchema).optional(),
}).loose();

const GoogleFreeBusyResponseSchema = z.object({
    calendars: z.record(
        z.string(),
        z.object({
            busy: z.array(z.object({
                start: z.string().optional(),
                end: z.string().optional(),
            }).loose()).optional(),
        }).loose(),
    ).optional(),
}).loose();

export {
    GoogleAttendeeSchema,
    GoogleCalendarListResponseSchema,
    GoogleEventListResponseSchema,
    GoogleEventSchema,
    GoogleFreeBusyResponseSchema,
};
