import {Injectable} from '@nestjs/common';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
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
    RsvpEventInputSchema,
    UpdateEventInputSchema,
} from '../../contracts/mutation-contracts';
import {
    GetFreeBusyInputSchema,
    ListEventsInputSchema,
} from '../../contracts/read-contracts';
import {
    GoogleCalendarConfigSchema,
    GoogleCredentialSchema,
    type GoogleCalendarConfig,
    type GoogleCredential,
} from '../../contracts/google-integration-contracts';
import {
    GoogleAttendeeSchema,
    GoogleCalendarListResponseSchema,
    GoogleEventListResponseSchema,
    GoogleEventSchema,
    GoogleFreeBusyResponseSchema,
} from '../../contracts/google-api-contracts';

const GOOGLE_CALENDAR_API_PREFIX = '/calendar/v3';
const HTTP_PORT_MAX_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 8_000_000;
const READ_MAX_ATTEMPTS = 3;

class GoogleCalendarClient {
    public constructor(
        private readonly config: GoogleCalendarConfig,
        private readonly credential: GoogleCredential,
        private readonly context: SproutToolContext,
    ) {}

    public async listCalendars(maxResults = 50): Promise<readonly z.infer<typeof CalendarInfoSchema>[]> {
        const body = await this.requestJson(
            'GET',
            `${GOOGLE_CALENDAR_API_PREFIX}/users/me/calendarList`,
            {maxResults},
            undefined,
            GoogleCalendarListResponseSchema,
        );
        return (body.items ?? []).map((entry) => CalendarInfoSchema.parse({
            id: entry.id ?? '',
            summary: entry.summary ?? '',
            primary: entry.primary === true,
            timeZone: entry.timeZone ?? null,
        }));
    }

    public async listEvents(
        input: z.infer<typeof ListEventsInputSchema>,
    ): Promise<readonly z.infer<typeof CalendarEventSchema>[]> {
        const body = await this.requestJson(
            'GET',
            this.eventCollectionPath(input.calendarId ?? 'primary'),
            {
                timeMin: input.timeMin ?? new Date().toISOString(),
                timeMax: input.timeMax,
                maxResults: input.maxResults ?? 20,
                singleEvents: true,
                orderBy: 'startTime',
                q: input.query,
            },
            undefined,
            GoogleEventListResponseSchema,
        );
        return (body.items ?? []).map(toCalendarEvent);
    }

    public async getEvent(
        calendarId: string,
        eventId: string,
        allowNotFound = false,
    ): Promise<z.infer<typeof CalendarEventSchema> | null> {
        const response = await this.request(
            'GET',
            `${this.eventCollectionPath(calendarId)}/${encodeURIComponent(eventId)}`,
        );
        if (allowNotFound && response.status === 404) return null;
        this.assertSuccessful(response.status);
        return toCalendarEvent(this.parseJson(response.body, GoogleEventSchema));
    }

    public async createEvent(
        input: z.infer<typeof CreateEventInputSchema>,
        deterministicEventId: string,
        idempotencyKey: string,
    ): Promise<z.infer<typeof CreateEventOutputSchema>> {
        const body = await this.requestJson(
            'POST',
            this.eventCollectionPath(input.calendarId ?? 'primary'),
            {sendUpdates: 'all'},
            {
                id: deterministicEventId,
                summary: input.summary,
                description: input.description,
                location: input.location,
                start: {dateTime: input.startDateTime, timeZone: input.timeZone},
                end: {dateTime: input.endDateTime, timeZone: input.timeZone},
                attendees: input.attendees?.map((email) => ({email})),
            },
            GoogleEventSchema,
            idempotencyKey,
        );
        return CreateEventOutputSchema.parse({
            ok: true,
            eventId: body.id ?? deterministicEventId,
            htmlLink: body.htmlLink ?? null,
        });
    }

    public async updateEvent(
        input: z.infer<typeof UpdateEventInputSchema>,
        idempotencyKey: string,
    ): Promise<void> {
        const patch: Record<string, unknown> = {};
        if (input.summary !== undefined) patch.summary = input.summary;
        if (input.description !== undefined) patch.description = input.description;
        if (input.location !== undefined) patch.location = input.location;
        if (input.startDateTime !== undefined) {
            patch.start = {dateTime: input.startDateTime, timeZone: input.timeZone};
        }
        if (input.endDateTime !== undefined) {
            patch.end = {dateTime: input.endDateTime, timeZone: input.timeZone};
        }
        if (input.timeZone !== undefined && input.startDateTime === undefined) {
            patch.start = {timeZone: input.timeZone};
        }
        if (input.timeZone !== undefined && input.endDateTime === undefined) {
            patch.end = {timeZone: input.timeZone};
        }
        await this.requestJson(
            'PATCH',
            `${this.eventCollectionPath(input.calendarId ?? 'primary')}/${encodeURIComponent(input.eventId)}`,
            {sendUpdates: 'all'},
            patch,
            GoogleEventSchema,
            idempotencyKey,
        );
    }

    public async deleteEvent(
        calendarId: string,
        eventId: string,
        idempotencyKey: string,
    ): Promise<void> {
        const response = await this.request(
            'DELETE',
            `${this.eventCollectionPath(calendarId)}/${encodeURIComponent(eventId)}`,
            {sendUpdates: 'all'},
            undefined,
            idempotencyKey,
        );
        if (response.status !== 404) this.assertSuccessful(response.status);
    }

    public async currentEmail(): Promise<string> {
        const calendars = await this.listCalendars(1);
        const primary = calendars.find((calendar) => calendar.primary);
        if (!primary?.id) {
            throw new Error('Google Calendar primary account identity is unavailable.');
        }
        return primary.id;
    }

    public async rawEventAttendees(
        calendarId: string,
        eventId: string,
    ): Promise<readonly z.infer<typeof GoogleAttendeeSchema>[]> {
        const body = await this.requestJson(
            'GET',
            `${this.eventCollectionPath(calendarId)}/${encodeURIComponent(eventId)}`,
            undefined,
            undefined,
            GoogleEventSchema,
        );
        return body.attendees ?? [];
    }

    public async rsvpEvent(
        calendarId: string,
        eventId: string,
        attendees: readonly z.infer<typeof GoogleAttendeeSchema>[],
        idempotencyKey: string,
    ): Promise<void> {
        await this.requestJson(
            'PATCH',
            `${this.eventCollectionPath(calendarId)}/${encodeURIComponent(eventId)}`,
            {sendUpdates: 'all'},
            {attendees},
            GoogleEventSchema,
            idempotencyKey,
        );
    }

    public async getFreeBusy(
        input: z.infer<typeof GetFreeBusyInputSchema>,
    ): Promise<Record<string, readonly z.infer<typeof FreeBusySlotSchema>[]>> {
        const calendarIds = input.calendarIds ?? ['primary'];
        const body = await this.requestJson(
            'POST',
            `${GOOGLE_CALENDAR_API_PREFIX}/freeBusy`,
            undefined,
            {
                timeMin: input.timeMin,
                timeMax: input.timeMax,
                items: calendarIds.map((id) => ({id})),
            },
            GoogleFreeBusyResponseSchema,
        );
        return Object.fromEntries(calendarIds.map((id) => [
            id,
            (body.calendars?.[id]?.busy ?? []).map((slot) =>
                FreeBusySlotSchema.parse({
                    start: slot.start ?? '',
                    end: slot.end ?? '',
                })
            ),
        ]));
    }

    private eventCollectionPath(calendarId: string): string {
        return `${GOOGLE_CALENDAR_API_PREFIX}/calendars/${encodeURIComponent(calendarId)}/events`;
    }

    private async requestJson<T>(
        method: 'GET' | 'POST' | 'PATCH',
        path: string,
        query: Readonly<Record<string, string | number | boolean | undefined>> | undefined,
        body: unknown,
        schema: z.ZodType<T>,
        idempotencyKey?: string,
    ): Promise<T> {
        const response = await this.request(method, path, query, body, idempotencyKey);
        this.assertSuccessful(response.status);
        return this.parseJson(response.body, schema);
    }

    private async request(
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
        path: string,
        query?: Readonly<Record<string, string | number | boolean | undefined>>,
        body?: unknown,
        idempotencyKey?: string,
    ): Promise<z.infer<typeof SproutIntegrationHttpResponseSchema>> {
        const url = new URL(path, this.config.apiBaseUrl);
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined) url.searchParams.set(key, String(value));
        }
        const request = SproutIntegrationHttpRequestSchema.parse({
            url: url.toString(),
            method,
            headers: {
                accept: 'application/json',
                authorization: `Bearer ${this.credential.accessToken}`,
                ...(body === undefined ? {} : {'content-type': 'application/json'}),
            },
            ...(body === undefined ? {} : {body: JSON.stringify(body)}),
            timeoutMs: Math.min(this.config.httpTimeoutMs, HTTP_PORT_MAX_TIMEOUT_MS),
            ...(idempotencyKey === undefined ? {} : {idempotencyKey}),
        });
        const attempts = method === 'GET' ? READ_MAX_ATTEMPTS : 1;
        let lastError: unknown;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            try {
                const raw = await this.context.host.invoke({
                    capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                    operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                    input: request,
                });
                const response = SproutIntegrationHttpResponseSchema.parse(raw);
                if (
                    method === 'GET'
                    && isRetryableStatus(response.status)
                    && attempt < attempts
                ) {
                    await abortableDelay(100 * (2 ** (attempt - 1)), this.context.signal);
                    continue;
                }
                return response;
            } catch (error) {
                lastError = error;
                if (attempt >= attempts || this.context.signal.aborted) break;
                await abortableDelay(100 * (2 ** (attempt - 1)), this.context.signal);
            }
        }
        throw new Error(
            `Required host capability "${SPROUT_INTEGRATION_HTTP_CAPABILITY}" failed.`,
            {cause: lastError},
        );
    }

    private parseJson<T>(body: string, schema: z.ZodType<T>): T {
        if (body.length > MAX_RESPONSE_BYTES) {
            throw new Error('Google Calendar response exceeds package bounds.');
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(body) as unknown;
        } catch (error) {
            throw new Error('Google Calendar returned malformed JSON.', {cause: error});
        }
        return schema.parse(parsed);
    }

    private assertSuccessful(status: number): void {
        if (status >= 200 && status < 300) return;
        throw new Error(`Google Calendar API returned HTTP ${status}.`);
    }
}

function invocation(context: SproutToolContext): {
    config: GoogleCalendarConfig;
    credential: GoogleCredential;
} {
    if (context.integration?.provider !== 'google') {
        throw new Error('Google Calendar requires an invocation-local google connection.');
    }
    return {
        config: GoogleCalendarConfigSchema.parse(context.integration.config),
        credential: GoogleCredentialSchema.parse(context.integration.credential),
    };
}

@Injectable()
class GoogleCalendarClientFactory {
    public create(context: SproutToolContext): GoogleCalendarClient {
        const bound = invocation(context);
        return new GoogleCalendarClient(bound.config, bound.credential, context);
    }
}

function toCalendarEvent(raw: z.infer<typeof GoogleEventSchema>): z.infer<typeof CalendarEventSchema> {
    const start = raw.start ?? undefined;
    return CalendarEventSchema.parse({
        id: raw.id ?? '',
        summary: raw.summary ?? null,
        description: raw.description ?? null,
        location: raw.location ?? null,
        start: start?.dateTime ?? start?.date ?? null,
        end: raw.end?.dateTime ?? raw.end?.date ?? null,
        ...(start?.timeZone === undefined ? {} : {startTimeZone: start.timeZone}),
        ...(raw.end?.timeZone === undefined ? {} : {endTimeZone: raw.end.timeZone}),
        status: raw.status ?? null,
        htmlLink: raw.htmlLink ?? null,
        organizer: raw.organizer?.email ?? null,
        attendees: (raw.attendees ?? []).map((attendee) => ({
            email: attendee.email ?? '',
            responseStatus: attendee.responseStatus ?? null,
        })),
        isAllDay: Boolean(start?.date && !start.dateTime),
    });
}

async function deterministicGoogleEventId(idempotencyKey: string): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(idempotencyKey),
    );
    const hex = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    return `sprout${hex}`;
}

function eventMatchesUpdate(
    event: z.infer<typeof CalendarEventSchema>,
    request: z.infer<typeof UpdateEventInputSchema>,
): boolean {
    return (
        (request.summary === undefined || event.summary === request.summary)
        && (request.description === undefined || event.description === request.description)
        && (request.location === undefined || event.location === request.location)
        && (request.startDateTime === undefined || event.start === request.startDateTime)
        && (request.endDateTime === undefined || event.end === request.endDateTime)
        && (request.timeZone === undefined
            || (event.startTimeZone === request.timeZone
                && event.endTimeZone === request.timeZone))
    );
}

function eventMatchesCreate(
    event: z.infer<typeof CalendarEventSchema>,
    request: z.infer<typeof CreateEventInputSchema>,
): boolean {
    return (
        event.summary === request.summary
        && event.start === request.startDateTime
        && event.end === request.endDateTime
        && (request.description === undefined || event.description === request.description)
        && (request.location === undefined || event.location === request.location)
    );
}

function attendeeHasResponse(
    attendees: readonly z.infer<typeof GoogleAttendeeSchema>[],
    email: string,
    response: z.infer<typeof RsvpEventInputSchema>['response'],
): boolean {
    return attendees.some((attendee) =>
        attendee.email === email && attendee.responseStatus === response
    );
}

function updateAttendees(
    attendees: readonly z.infer<typeof GoogleAttendeeSchema>[],
    email: string,
    response: z.infer<typeof RsvpEventInputSchema>['response'],
): readonly z.infer<typeof GoogleAttendeeSchema>[] {
    let matched = false;
    const updated = attendees.map((attendee) => {
        if (attendee.email !== email) return attendee;
        matched = true;
        return {...attendee, responseStatus: response};
    });
    if (!matched) {
        throw new Error('Current Google account is not an attendee of this event.');
    }
    return updated;
}

function isRetryableStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
}

async function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
    const abortError = (): Error => signal.reason instanceof Error
        ? signal.reason
        : new Error('Google Calendar request was aborted.');
    if (signal.aborted) throw abortError();
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(abortError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

export {
    attendeeHasResponse,
    deterministicGoogleEventId,
    eventMatchesCreate,
    eventMatchesUpdate,
    GoogleCalendarClientFactory,
    updateAttendees,
};
